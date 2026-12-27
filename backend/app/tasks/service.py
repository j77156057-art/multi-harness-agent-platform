"""Scheduler-side operations the REST layer exposes (MVP-08).

Everything here resolves the next status through MVP-03's transition table and
appends an allowlisted R10 §37.7 event; nothing derives a status by hand.

Scope note: this module deliberately stops where a later MVP begins. Verify
(MVP-06), worktree/publish (MVP-05) and merge (MVP-07) are not implemented here.
The one exception is :meth:`SchedulerService.record_verify_passed`, which exists
so the review path can be reached and tested before MVP-06 lands. It performs
the real ``verifying -> awaiting_review`` transition but produces **no
verification receipt**, and R10 §16 requires a receipt before a reviewer may
claim. It is therefore a test/scaffolding hook, is not exposed over HTTP, and
its docstring says so.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from app.adapter.registry import HarnessRegistry
from app.budget.service import (
    committed_buckets,
    raise_incidents,
    settle_attempt,
    task_budget,
    usage_tokens,
)
from app.claim.guarded_write import guarded_write
from app.claim.transitions import apply_transition
from app.config import settings
from app.db.connection import Database
from app.db.sequence import next_global_seq
from app.events.store import EventRecord, EventStore
from app.git.diff import PATCH_LIMIT_BYTES, compute_task_diff
from app.git.repo import CanonicalRepo
from app.git.worktree import WorktreeManager
from app.group_roster import harness_allowed_in_group
from app.lease.service import iso, parse_iso, release_lease
from app.plan.validator import PlanError, PlanSpec, PlanValidator, TaskSpec
from app.review_kinds import with_finding_kinds
from app.security.scan import MESSAGE_CODE, SECURITY_CODE, SecretScanBlocked, scan_for_block
from app.spec import EventKind, TaskStatus
from app.usage.cli_reported import record_reported_usage


class NotFound(LookupError):
    """The addressed resource does not exist."""


class Conflict(RuntimeError):
    """The request is valid but the current state forbids it.

    ``code`` names the specific wire code from docs/prep/MVP-08/error-codes.md (internal design doc, not in this repo);
    without one the API layer falls back to a generic ``request.conflict``.
    """

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        self.code = code


class InvalidInput(ValueError):
    """The request body itself is malformed."""


#: 平台助手在登记表里的两个身份：``office-admin`` 是 AdminService 的模型通道身份，
#: ``office-assistant`` 是真正登记/领活的 worker 身份（与 office/src/harness-roles.js
#: 同一口径）。二者都不是项目成员，也不该出现在成员表里。
_PLATFORM_ASSISTANT_HARNESS_IDS = frozenset({"office-admin", "office-assistant"})


def _hidden_member_ids() -> set[str]:
    """成员/项目读取时过滤掉的身份：平台助手 + 配置的管理员主体。

    这些身份可能在任务历史里留过 owner/assigned/reviewer 记录（034/035 的回填也会
    把它们带进来），但成员表只表达「执行成员」；管理员与平台助手由各自的入口管理。
    """
    configured = getattr(settings, "admin_subjects", frozenset())
    return set(_PLATFORM_ASSISTANT_HARNESS_IDS) | {str(item) for item in configured}


def _now() -> str:
    return datetime.now(UTC).isoformat()


#: 07 现场：四条 ``task_attempts`` 停在 ``in_progress``，而任务已经 escalated /
#: abandoned。attempt 的状态是投影，owner 阶段结束时平台必须自己收口，
#: 不能等 harness 回来汇报（它已经不回来了）。``task_attempts.status`` 是自由
#: 文本（001_initial.sql 没有枚举），所以这几个值不需要迁移。
#:
#: ``reconciled`` 专供 ``sweep_attempt_reconcile``：任务早就进入终态/停泊态，
#: attempt 却还开着，这是绕过状态机留下的漏账。它既不是正常完成（merged），
#: 也不是 owner 自己放弃（abandoned），单独一个值才查得出来。
CLOSED_ATTEMPT_STATUSES = frozenset(
    {"abandoned", "escalated", "failed", "released", "merged", "cancelled", "reconciled"}
)

#: 收口**只**认这两个「还没结束」的状态。``claimed`` 是必须收的那一类：
#: 领取成功但 provision 失败时，attempt 停在 ``claimed``，``start_task`` 从未
#: 执行，于是永远不是 ``in_progress``。2026-11-06 的 ``seq 2562`` 就是这样——
#: release 事件落盘、任务回到 ready，attempt 行却停在 ``claimed``、
#: ``closed_at``/``close_reason`` 全空，事后无法回答「这次 attempt 什么时候、
#: 为什么结束」。``verifying`` 不在名单里：那是提交后的在途状态，归状态机
#: （:func:`finish_attempt`）在任务离开 verifying 时收口；reconcile 拿不到
#: verify 的结论，不能替它写。2026-11-05 那 8 条卡在 verifying 的 attempt
#: 恰恰是因为当时没有任何路径替它收口 —— 根因和修法见 ``finish_attempt``。
OPEN_ATTEMPT_STATUSES = ("claimed", "in_progress")


def close_attempt(
    conn: sqlite3.Connection,
    *,
    attempt_id: str | None,
    status: str,
    reason: str,
    now: datetime | None = None,
    head_commit: str | None = None,
    include_verifying: bool = False,
) -> bool:
    """Close an attempt that has not ended yet; idempotent by design.

    ``WHERE status IN ('claimed', 'in_progress')`` is the concurrency guard:
    two sweepers (or a sweep and a worker) may race to close the same attempt,
    and only one transition should land. Both statuses are still "open" -- a
    claimed attempt that never got provisioned has no ``in_progress`` phase at
    all, which is exactly the 2026-11-06 ``seq 2562`` release (event landed,
    row left at ``claimed``). ``closed_at`` / ``close_reason`` keep the "when"
    and "why" on the row itself -- ``task_events`` has a fixed allowlist, so
    this closes the row without inventing an unregistered event name.

    ``include_verifying`` is for the reconcile sweep only. A task that has
    already left ``verifying`` for a terminal/parked state can never use that
    attempt again, so leaving it open helps nobody; the ordinary callers keep
    the narrower guard because they cannot know the verify verdict.
    """
    if not attempt_id:
        return False
    if status not in CLOSED_ATTEMPT_STATUSES:
        raise ValueError(f"unknown closed attempt status: {status}")
    moment = now or datetime.now(UTC)
    open_statuses = TRANSITION_ATTEMPT_STATUSES if include_verifying else OPEN_ATTEMPT_STATUSES
    placeholders = ", ".join(["?"] * len(open_statuses))
    cursor = conn.execute(
        "UPDATE task_attempts SET status = ?, head_commit = COALESCE(?, head_commit),"
        " closed_at = ?, close_reason = ?"
        f" WHERE attempt_id = ? AND status IN ({placeholders})",
        (status, head_commit, iso(moment), reason, attempt_id, *open_statuses),
    )
    if cursor.rowcount != 1:
        return False
    conn.execute(
        "UPDATE tasks SET updated_at = ?"
        " WHERE task_id = (SELECT task_id FROM task_attempts WHERE attempt_id = ?)",
        (iso(moment), attempt_id),
    )
    return True


#: 状态机收口认的「attempt 还没结束」名单。比 :data:`OPEN_ATTEMPT_STATUSES`
#: 多一个 ``verifying``：那个常量属于 reconcile 的契约，故意不替在途提交收口；
#: 状态机这边相反 —— 任务一旦离开 ``verifying``（verify 通过、判失败、超时
#: 升级），这次提交就已有结论，必须在这里落 ``closed_at``。2026-11-05 的 8 条
#: attempt 就是停在这个缝里：任务已到 awaiting_review/approved，attempt 还是
#: ``verifying`` 且 ``closed_at`` 为空，之后没有任何路径会再碰它。
TRANSITION_ATTEMPT_STATUSES = ("claimed", "in_progress", "verifying")


def finish_attempt(
    conn: sqlite3.Connection,
    *,
    attempt_id: str | None,
    status: str,
    reason: str,
    now: datetime | None = None,
) -> bool:
    """Close an attempt because the task state machine left its owning state.

    这是状态机唯一的收口入口（:func:`app.claim.transitions.apply_transition`
    调用）。与 :func:`close_attempt` 的分工：

    * ``close_attempt`` 是 reconcile/sweep 的兜底，只碰 ``claimed`` /
      ``in_progress``，绝不替在途的 ``verifying`` 写结论；
    * ``finish_attempt`` 只在任务已经完成状态迁移之后调用，因此可以把
      ``verifying`` 一并收口 —— 那时 verify 的结论已经落盘（passed / failed /
      timeout），attempt 不可能再被使用。

    Idempotent: the conditional UPDATE matches only a row that is still open.
    """
    if not attempt_id:
        return False
    if status not in CLOSED_ATTEMPT_STATUSES:
        raise ValueError(f"unknown closed attempt status: {status}")
    moment = now or datetime.now(UTC)
    placeholders = ", ".join(["?"] * len(TRANSITION_ATTEMPT_STATUSES))
    cursor = conn.execute(
        "UPDATE task_attempts SET status = ?, closed_at = ?, close_reason = ?"
        f" WHERE attempt_id = ? AND closed_at IS NULL"
        f" AND status IN ({placeholders})",
        (status, iso(moment), reason, attempt_id, *TRANSITION_ATTEMPT_STATUSES),
    )
    if cursor.rowcount != 1:
        return False
    conn.execute(
        "UPDATE tasks SET updated_at = ?"
        " WHERE task_id = (SELECT task_id FROM task_attempts WHERE attempt_id = ?)",
        (iso(moment), attempt_id),
    )
    return True


#: R10 §10: the ``split`` edge's current states (``child_created`` is a pseudo
#: state, so the parent status is unchanged by the edge itself).
_SPLIT_PARENT_STATES = frozenset({TaskStatus.IN_PROGRESS, TaskStatus.BLOCKED})


def _payload_hash(value: object) -> str:
    return "sha256:" + hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _canonical(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


# 定向消息的签名（R10 §19）：带这个 ref 的消息只给发送方与收件方看。
DIRECT_REF = "direct"

# 「这条要改目标」的签名（R10 §19）：成员窗口提出目标要改时带上它。
# 目标归群主，成员只能**提**；管理员听见之后把话带给群主（R10-fix-22）。
GOAL_CHANGE_REF = "goal-change"

# 「有窗口中途加入这个项目」的签名（R10 §19）：办公室加人时带上它，
# 管理员据此知道，并把还在等人领的活改派给新来的窗口（R10-fix-23）。
ADD_MEMBER_REF = "add-member"
#: 机器可读的那一半："add-member-json:{harness_id}".
ADD_MEMBER_JSON_REF = "add-member-json:"

# 「这条是平台助手替某人转达给管理员的」的签名（R10 §19 的延伸）。
#
# 助手**不能**冒用人的身份发消息：消息的作者必须等于令牌主体（API 层的
# bind_declared）。所以「代用户转达」诚实的做法是：**这条消息的作者是助手**，
# 另外用这个签名记着它替谁转的。管理员据此把回话送给**那个人**，而不是送给
# 助手自己（否则这句话就掉在助手的私聊里了，人看不见）。
ASSISTANT_RELAY_REF = "assistant-relay"
#: The machine-readable half: "assistant-relay-json:{asker_id}".
ASSISTANT_RELAY_JSON_REF = "assistant-relay-json:"


def _normalise_refs(refs: list[str] | None) -> list[str]:
    """Validate the message refs array (openapi post_message / Message schema).

    The HTTP layer enforces ``list[str]`` via pydantic, but the service is also
    called directly by tests and future in-process writers, so the shape is
    checked here as well. A reference names something, so blank entries are
    rejected rather than stored. Order and content are otherwise preserved.
    """
    if refs is None:
        return []
    if not isinstance(refs, list) or not all(isinstance(ref, str) for ref in refs):
        raise InvalidInput("refs must be an array of strings")
    if any(not ref.strip() for ref in refs):
        raise InvalidInput("refs entries must not be blank")
    return list(refs)


def _hash(value: object) -> str:
    return "sha256:" + hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _dependency_output_names(plan: PlanSpec, task: TaskSpec) -> dict[str, str | None]:
    """Persist the single exact output contract carried by each dependency edge."""
    specs = {item.task_id: item for item in plan.tasks}
    output_names: dict[str, str | None] = {}
    for upstream_id in task.depends_on:
        upstream = specs[upstream_id]
        matches = {
            str(consume.get("output"))
            for consume in task.consumes
            if consume.get("task") in (None, upstream_id)
            and any(
                consume.get("output") == output.get("name")
                and consume.get("type") == output.get("type")
                and consume.get("schema_version") == output.get("schema_version")
                for output in upstream.outputs
            )
        }
        if len(matches) > 1:
            raise InvalidInput(
                f"task {task.task_id} consumes multiple outputs from {upstream_id};"
                " task_dependencies.output_name supports one"
            )
        output_names[upstream_id] = next(iter(matches), None)
    return output_names


def _findings_json(findings: list[dict[str, object]]) -> str | None:
    """The findings payload ``findings_hash`` anchors.

    ``None`` for an empty list keeps "no findings" distinguishable from "not
    yet recorded" the same way the hash column already does.
    """
    return json.dumps(findings, ensure_ascii=False, sort_keys=True) if findings else None


def _reviewer_provider(
    conn: sqlite3.Connection, *, reviewer_harness_id: str, reviewer_kind: str
) -> str:
    """The registry's provider for this reviewer -- not a self-declaration.

    Both insert paths used to write the literal ``"unknown"``, which made every
    harness review indistinguishable in the audit trail even though the
    registry knew the provider: the live administrator review
    ``rv-1fb66923834e4b4eb0ec10fa1db8f209`` (office-admin, qoder) was recorded
    as ``unknown``. The query runs on the caller's connection because both call
    sites are inside a write transaction.
    """
    if reviewer_kind == "human":
        return "human"
    row = conn.execute(
        "SELECT provider FROM harnesses" " WHERE harness_id = ? AND removed_at IS NULL",
        (reviewer_harness_id,),
    ).fetchone()
    if row is None or not row["provider"]:
        return "unknown"
    return str(row["provider"])


@dataclass(frozen=True, slots=True)
class PlanOutcome:
    plan_id: str
    snapshot_id: str
    plan_hash: str
    ready: tuple[str, ...]
    waiting: tuple[str, ...]
    #: 校验器看得见、但**不该由平台拍板**的内容问题（见 `plan/validator.py`
    #: 的 `_acceptance_scope_warnings`）。方案照存，这些提示随结果回给人。
    warnings: tuple[str, ...] = ()


class SchedulerService:
    """Project/group/plan/task lifecycle, work transitions and group chat."""

    def __init__(self, database: Database) -> None:
        self.database = database
        self.store = EventStore(database)

    # ------------------------------------------------------------- creation

    @staticmethod
    def _insert_project(conn: sqlite3.Connection, *, project_id: str, name: str, now: str) -> None:
        exists = conn.execute(
            "SELECT 1 FROM projects WHERE project_id = ?", (project_id,)
        ).fetchone()
        if exists is not None:
            raise Conflict(f"project {project_id} already exists")
        conn.execute(
            "INSERT INTO projects(project_id, name, created_at) VALUES (?, ?, ?)",
            (project_id, name, now),
        )
        # R10 §21 makes integration_health the merge queue's stop-the-line signal.
        conn.execute(
            "INSERT OR IGNORE INTO integration_health(project_id, status,"
            " integration_commit, updated_seq) VALUES (?, 'green', NULL, NULL)",
            (project_id,),
        )

    @staticmethod
    def _insert_group(
        conn: sqlite3.Connection, *, group_id: str, project_id: str, name: str, now: str
    ) -> None:
        parent = conn.execute(
            "SELECT 1 FROM projects WHERE project_id = ?", (project_id,)
        ).fetchone()
        if parent is None:
            raise NotFound(f"unknown project: {project_id}")
        exists = conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone()
        if exists is not None:
            raise Conflict(f"group {group_id} already exists")
        conn.execute(
            "INSERT INTO groups(group_id, project_id, name, created_at) VALUES (?, ?, ?, ?)",
            (group_id, project_id, name, now),
        )

    def create_project(self, *, project_id: str, name: str) -> dict[str, object]:
        now = _now()
        with self.database.transaction() as conn:
            self._insert_project(conn, project_id=project_id, name=name, now=now)
        return {"project_id": project_id, "name": name, "created_at": now}

    def add_group_member(
        self, *, group_id: str, harness_id: str, role: str = "member", added_by: str | None = None
    ) -> dict[str, object]:
        """把一个窗口记成这个群的成员（幂等）。空项目也能有成员，换浏览器不丢。

        有成员表的群会把它当作准入名册：新领活、评审 claim/submit 与 owner 心跳/
        提交都要求窗口在册（管理员窗口和人类评审豁免）。空名册的老项目不限制。
        ``role`` 目前只是名册标签；管理员权力仍由 AP_ADMIN_SUBJECTS + token 策略决定。
        移出成员阻止其下一次受保护动作，但不会杀掉已起的 worker —— 仍需停 worker。
        """
        harness = str(harness_id or "").strip()
        if not harness or len(harness) > 120:
            raise InvalidInput("harness_id must be a non-empty id (<= 120 chars)")
        if role not in ("member", "admin"):
            raise InvalidInput(f"unknown member role: {role}")
        now = _now()
        with self.database.transaction() as conn:
            if (
                conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone()
                is None
            ):
                raise NotFound(f"unknown group: {group_id}")
            conn.execute(
                "INSERT INTO group_members(group_id, harness_id, role, added_at, added_by)"
                " VALUES (?, ?, ?, ?, ?)"
                " ON CONFLICT(group_id, harness_id) DO UPDATE SET"
                " role = excluded.role",
                (group_id, harness, role, now, added_by),
            )
        return {"group_id": group_id, "harness_id": harness, "role": role, "added_at": now}

    def remove_group_member(self, *, group_id: str, harness_id: str) -> dict[str, object]:
        with self.database.transaction() as conn:
            if (
                conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone()
                is None
            ):
                raise NotFound(f"unknown group: {group_id}")
            cursor = conn.execute(
                "DELETE FROM group_members WHERE group_id = ? AND harness_id = ?",
                (group_id, str(harness_id or "").strip()),
            )
        return {"group_id": group_id, "harness_id": harness_id, "removed": cursor.rowcount > 0}

    def list_group_members(self, *, group_id: str) -> list[dict[str, object]]:
        if self.database.read("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)) == []:
            raise NotFound(f"unknown group: {group_id}")
        rows = self.database.read(
            "SELECT group_id, harness_id, role, added_at, added_by FROM group_members"
            " WHERE group_id = ? ORDER BY harness_id",
            (group_id,),
        )
        hidden = _hidden_member_ids()
        return [dict(row) for row in rows if str(row["harness_id"]) not in hidden]

    def create_group(self, *, group_id: str, project_id: str, name: str) -> dict[str, object]:
        now = _now()
        with self.database.transaction() as conn:
            self._insert_group(conn, group_id=group_id, project_id=project_id, name=name, now=now)
        return {"group_id": group_id, "project_id": project_id, "name": name}

    def request_project_creation(
        self,
        *,
        project_id: str,
        project_name: str,
        group_id: str,
        group_name: str,
        source_group_id: str,
        purpose: str,
        scope: str,
        expected_output: str,
        requested_by_type: str,
        requested_by_id: str,
    ) -> dict[str, object]:
        """只登记授权申请，不创建项目或群。"""
        request_id = f"PCR-{uuid.uuid4().hex}"
        now = _now()
        with self.database.transaction() as conn:
            source = conn.execute(
                "SELECT 1 FROM groups WHERE group_id = ?", (source_group_id,)
            ).fetchone()
            if source is None:
                raise NotFound(f"unknown source group: {source_group_id}")
            pending = conn.execute(
                "SELECT 1 FROM project_creation_requests WHERE status = 'pending'"
                " AND (project_id = ? OR group_id = ?)",
                (project_id, group_id),
            ).fetchone()
            if pending is not None:
                raise Conflict("an equivalent project creation request is already pending")
            if conn.execute(
                "SELECT 1 FROM projects WHERE project_id = ?", (project_id,)
            ).fetchone():
                raise Conflict(f"project {project_id} already exists")
            if conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone():
                raise Conflict(f"group {group_id} already exists")
            conn.execute(
                "INSERT INTO project_creation_requests("
                "request_id, project_id, project_name, group_id, group_name, source_group_id,"
                " purpose, scope, expected_output, requested_by_type, requested_by_id,"
                " status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
                (
                    request_id,
                    project_id,
                    project_name,
                    group_id,
                    group_name,
                    source_group_id,
                    purpose,
                    scope,
                    expected_output,
                    requested_by_type,
                    requested_by_id,
                    now,
                ),
            )
        return self.get_project_creation_request(request_id)

    def _request_with_revision(self, row: sqlite3.Row | dict[str, object]) -> dict[str, object]:
        result = dict(row)
        revisions = self.database.read(
            "SELECT * FROM project_creation_request_revisions WHERE request_id = ?",
            (result["request_id"],),
        )
        result["original"] = None
        result["revision"] = None
        if revisions:
            revision = revisions[0]
            result["original"] = {
                "project_id": revision["original_project_id"],
                "project_name": revision["original_project_name"],
                "group_id": revision["original_group_id"],
                "group_name": revision["original_group_name"],
            }
            result["revision"] = {
                "project_id": revision["final_project_id"],
                "project_name": revision["final_project_name"],
                "group_id": revision["final_group_id"],
                "group_name": revision["final_group_name"],
                "reason": revision["reason"],
                "revised_by_type": revision["revised_by_type"],
                "revised_by_id": revision["revised_by_id"],
                "created_at": revision["created_at"],
            }
        return result

    def get_project_creation_request(self, request_id: str) -> dict[str, object]:
        rows = self.database.read(
            "SELECT * FROM project_creation_requests WHERE request_id = ?", (request_id,)
        )
        if not rows:
            raise NotFound(f"unknown project creation request: {request_id}")
        return self._request_with_revision(rows[0])

    def list_project_creation_requests(self, *, status: str = "") -> list[dict[str, object]]:
        if status:
            rows = self.database.read(
                "SELECT * FROM project_creation_requests WHERE status = ?"
                " ORDER BY created_at DESC, request_id DESC",
                (status,),
            )
        else:
            rows = self.database.read(
                "SELECT * FROM project_creation_requests"
                " ORDER BY created_at DESC, request_id DESC"
            )
        return [self._request_with_revision(row) for row in rows]

    def _apply_request_revision(
        self,
        conn: sqlite3.Connection,
        row: sqlite3.Row,
        *,
        revisions: dict[str, str] | None,
        decided_by_type: str,
        decided_by_id: str,
        reason: str,
        now: str,
        check_ids: bool = False,
    ) -> None:
        """只在 pending 内修订；原值与最终值同事务留档。

        ``check_ids`` 只由批准路径打开：写入任何修订/项目/群之前，先用最终
        project_id/group_id 对照既有资源与其他 pending 申请查重；冲突时抛
        Conflict（409），整个事务回滚，申请保持 pending 且不写修订行。拒绝
        不创建资源，仍保持原有行为不做 ID 查重。
        """
        final, changed = self._validated_request_revision(row, revisions=revisions, reason=reason)
        if check_ids:
            self._assert_project_creation_ids_available(
                conn,
                request_id=str(row["request_id"]),
                project_id=final["project_id"],
                group_id=final["group_id"],
            )
        if not changed:
            return
        conn.execute(
            "INSERT INTO project_creation_request_revisions("
            "revision_id, request_id, original_project_id, original_project_name,"
            " original_group_id, original_group_name, final_project_id, final_project_name,"
            " final_group_id, final_group_name, reason, revised_by_type, revised_by_id, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                f"REV-{uuid.uuid4().hex}",
                row["request_id"],
                row["project_id"],
                row["project_name"],
                row["group_id"],
                row["group_name"],
                final["project_id"],
                final["project_name"],
                final["group_id"],
                final["group_name"],
                reason.strip(),
                decided_by_type,
                decided_by_id,
                now,
            ),
        )
        conn.execute(
            "UPDATE project_creation_requests SET project_id = ?, project_name = ?,"
            " group_id = ?, group_name = ? WHERE request_id = ? AND status = 'pending'",
            (
                final["project_id"],
                final["project_name"],
                final["group_id"],
                final["group_name"],
                row["request_id"],
            ),
        )

    def _validated_request_revision(
        self,
        row: sqlite3.Row | dict[str, object],
        *,
        revisions: dict[str, str] | None,
        reason: str,
    ) -> tuple[dict[str, str], bool]:
        """校验修订输入并给出最终字段；不写库，批准与拒绝共用同一套规则。"""
        changes = revisions or {}
        final = {
            field: str(changes[field] if field in changes else row[field]).strip()
            for field in ("project_id", "project_name", "group_id", "group_name")
        }
        if any(not value or len(value) > 120 for value in final.values()):
            raise InvalidInput("project and group ids/names must be 1..120 characters")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", final["project_id"]):
            raise InvalidInput("invalid project id")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", final["group_id"]):
            raise InvalidInput("invalid group id")
        changed = any(final[field] != str(row[field]) for field in final)
        if changed and not reason.strip():
            raise InvalidInput("a revision reason is required")
        return final, changed

    @staticmethod
    def _assert_project_creation_ids_available(
        conn: sqlite3.Connection,
        *,
        request_id: str,
        project_id: str,
        group_id: str,
    ) -> None:
        """批准前核对最终 ID：不得撞既有项目/群或另一条 pending 申请。

        错误码稳定区分 project/group，消息说明撞的是哪个 ID 以及是已存在还是
        被另一条待审批申请占用。查询排除本申请，避免把自身当成冲突。
        """
        if conn.execute("SELECT 1 FROM projects WHERE project_id = ?", (project_id,)).fetchone():
            raise Conflict(f"project {project_id} already exists", code="project.id_conflict")
        if conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone():
            raise Conflict(f"group {group_id} already exists", code="group.id_conflict")
        for kind, candidate in (("project", project_id), ("group", group_id)):
            pending = conn.execute(
                "SELECT request_id FROM project_creation_requests"
                " WHERE status = 'pending' AND request_id <> ?"
                " AND (project_id = ? OR group_id = ?)"
                " ORDER BY created_at, request_id LIMIT 1",
                (request_id, candidate, candidate),
            ).fetchone()
            if pending is not None:
                raise Conflict(
                    f"{kind} {candidate} is already claimed by pending project creation"
                    f" request {pending['request_id']}",
                    code=f"{kind}.id_conflict",
                )

    def approve_project_creation(
        self,
        *,
        request_id: str,
        decided_by_type: str,
        decided_by_id: str,
        reason: str = "",
        revisions: dict[str, str] | None = None,
    ) -> dict[str, object]:
        """人工批准后，在同一事务里创建项目、主群并留下审批事实。"""
        now = _now()
        with self.database.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM project_creation_requests WHERE request_id = ?", (request_id,)
            ).fetchone()
            if row is None:
                raise NotFound(f"unknown project creation request: {request_id}")
            if row["status"] != "pending":
                raise Conflict(f"project creation request is {row['status']}")
            self._apply_request_revision(
                conn,
                row,
                revisions=revisions,
                decided_by_type=decided_by_type,
                decided_by_id=decided_by_id,
                reason=reason,
                now=now,
                check_ids=True,
            )
            row = conn.execute(
                "SELECT * FROM project_creation_requests WHERE request_id = ?", (request_id,)
            ).fetchone()
            project_id = str(row["project_id"])
            group_id = str(row["group_id"])
            try:
                self._insert_project(
                    conn,
                    project_id=project_id,
                    name=str(row["project_name"]),
                    now=now,
                )
            except sqlite3.IntegrityError as exc:
                # 前置查重与 BEGIN IMMEDIATE 已覆盖正常路径；若唯一/外键约束仍在
                # INSERT 触发，映射为 ID 冲突 409，事务由上下文整体回滚。
                raise Conflict(
                    f"project {project_id} already exists", code="project.id_conflict"
                ) from exc
            try:
                self._insert_group(
                    conn,
                    group_id=group_id,
                    project_id=project_id,
                    name=str(row["group_name"]),
                    now=now,
                )
            except sqlite3.IntegrityError as exc:
                raise Conflict(
                    f"group {group_id} already exists", code="group.id_conflict"
                ) from exc
            conn.execute(
                "UPDATE project_creation_requests SET status = 'approved',"
                " decided_by_type = ?, decided_by_id = ?, decided_at = ?, decision_reason = ?"
                " WHERE request_id = ?",
                (decided_by_type, decided_by_id, now, reason.strip(), request_id),
            )
        return self.get_project_creation_request(request_id)

    def reject_project_creation(
        self,
        *,
        request_id: str,
        decided_by_type: str,
        decided_by_id: str,
        reason: str,
        revisions: dict[str, str] | None = None,
    ) -> dict[str, object]:
        cleaned = reason.strip()
        if not cleaned:
            raise InvalidInput("a rejection reason is required")
        now = _now()
        with self.database.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM project_creation_requests WHERE request_id = ?",
                (request_id,),
            ).fetchone()
            if row is None:
                raise NotFound(f"unknown project creation request: {request_id}")
            if row["status"] != "pending":
                raise Conflict(f"project creation request is {row['status']}")
            self._apply_request_revision(
                conn,
                row,
                revisions=revisions,
                decided_by_type=decided_by_type,
                decided_by_id=decided_by_id,
                reason=cleaned,
                now=now,
            )
            conn.execute(
                "UPDATE project_creation_requests SET status = 'rejected',"
                " decided_by_type = ?, decided_by_id = ?, decided_at = ?, decision_reason = ?"
                " WHERE request_id = ?",
                (decided_by_type, decided_by_id, now, cleaned, request_id),
            )
        return self.get_project_creation_request(request_id)

    def create_plan(
        self, *, plan_id: str, group_id: str, snapshot: dict[str, object]
    ) -> PlanOutcome:
        """Store a plan draft. Tasks materialise only on human approval."""
        with self.database.transaction() as conn:
            group = conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone()
            if group is None:
                raise NotFound(f"unknown group: {group_id}")
            exists = conn.execute("SELECT 1 FROM plans WHERE plan_id = ?", (plan_id,)).fetchone()
            if exists is not None:
                raise Conflict(f"plan {plan_id} already exists")

            snapshot_id, plan_hash, warnings = self._store_plan(
                conn, plan_id=plan_id, group_id=group_id, raw=snapshot
            )
        return PlanOutcome(
            plan_id=plan_id,
            snapshot_id=snapshot_id,
            plan_hash=plan_hash,
            ready=(),
            waiting=(),
            warnings=warnings,
        )

    def _store_plan(
        self,
        conn: sqlite3.Connection,
        *,
        plan_id: str,
        group_id: str,
        raw: dict[str, object],
    ) -> tuple[str, str, tuple[str, ...]]:
        """Validate and store a plan snapshot, materialising its tasks in draft.

        Shared by ``create_plan`` and ``split_task`` (a split hands its children
        to the same plan-approval path -- R10 §10's only ``draft -> ready``
        entry). The caller owns the transaction and the group/plan-id checks.
        Returns ``(snapshot_id, plan_hash, warnings)``; warnings are内容层面的
        提示，不拦方案（见 ``PlanValidator``）。"""
        raw = dict(raw)
        raw.setdefault("plan_id", plan_id)
        try:
            spec = PlanSpec.from_mapping(raw)
        except (TypeError, ValueError) as exc:
            raise InvalidInput(f"plan snapshot is malformed: {exc}") from exc
        validation = PlanValidator().validate(spec)
        if not validation.ok:
            raise InvalidInput("; ".join(validation.errors))
        for item in raw.get("tasks", ()):
            targets = item.get("assigned_harness_ids", [])
            if not isinstance(targets, list) or any(
                not isinstance(x, str) or not x for x in targets
            ):
                raise InvalidInput("assigned_harness_ids must be a list of identifiers")
            if item.get("require_human_assign", False) and not targets:
                raise InvalidInput("human assignment requires a target Harness")
            for target in targets:
                member = conn.execute(
                    "SELECT * FROM harnesses" " WHERE harness_id = ? AND removed_at IS NULL",
                    (target,),
                ).fetchone()
                if member is None or not member["registration_version"]:
                    raise InvalidInput("assigned Harness has no registration")
                required = set(item.get("capabilities", []))
                if not required.issubset(json.loads(member["capabilities_json"])):
                    raise InvalidInput("assigned Harness lacks required capabilities")

        snapshot_id = f"snap-{uuid.uuid4().hex}"
        plan_hash = _hash(raw)
        now = _now()
        conn.execute(
            "INSERT INTO plans(plan_id, group_id, status, plan_hash, created_at)"
            " VALUES (?, ?, 'draft', ?, ?)",
            (plan_id, group_id, plan_hash, now),
        )
        conn.execute(
            "INSERT INTO plan_snapshots(snapshot_id, plan_id, snapshot_hash,"
            " content_json, created_at) VALUES (?, ?, ?, ?, ?)",
            (snapshot_id, plan_id, plan_hash, _canonical(raw), now),
        )
        # Tasks exist from the moment the plan is published, in `draft`.
        # R10 §10 gives `draft` both an approve and a reject edge, so a plan
        # rejected before approval still has state to move.
        for task in spec.tasks:
            if conn.execute("SELECT 1 FROM tasks WHERE task_id = ?", (task.task_id,)).fetchone():
                raise Conflict("task id already exists")
            self._materialise_task(
                conn,
                task_id=task.task_id,
                group_id=group_id,
                snapshot_id=snapshot_id,
                depends_on=list(task.depends_on),
                output_names=_dependency_output_names(spec, task),
            )
            item = next(x for x in raw["tasks"] if str(x.get("id", "")).strip() == task.task_id)
            conn.execute(
                "UPDATE tasks SET assigned_harness_ids_json = ?, require_human_assign = ? WHERE task_id = ?",
                (
                    _canonical(item.get("assigned_harness_ids", [])),
                    int(bool(item.get("require_human_assign", False))),
                    task.task_id,
                ),
            )
        return snapshot_id, plan_hash, validation.warnings

    # ---------------------------------------------------------------- plans

    def revise_plan(self, *, plan_id: str, snapshot: dict[str, object]) -> PlanOutcome:
        """A **new snapshot** of a draft plan: the revision after the circulation.

        The tasks keep their ids -- they are the same tasks, better specified --
        and they point at the new snapshot, so the workers see the revision.
        The plan stays a **draft**: the human still has the final word, and
        nothing can be claimed before that.

        (A plan's own approval reads the newest snapshot, so a revision is
        exactly "the plan changed"; the tasks' own ``plan_snapshot_id`` has to
        follow, or the workers would keep reading the old specification.)
        """
        with self.database.transaction() as conn:
            plan = conn.execute("SELECT * FROM plans WHERE plan_id = ?", (plan_id,)).fetchone()
            if plan is None:
                raise NotFound(f"unknown plan: {plan_id}")
            if str(plan["status"]) != "draft":
                raise Conflict(f"plan {plan_id} is {plan['status']}, not draft")
            raw = dict(snapshot)
            raw.setdefault("plan_id", plan_id)
            try:
                spec = PlanSpec.from_mapping(raw)
            except (TypeError, ValueError) as exc:
                raise InvalidInput(f"plan snapshot is malformed: {exc}") from exc
            validation = PlanValidator().validate(spec)
            if not validation.ok:
                raise InvalidInput("; ".join(validation.errors))
            for item in raw.get("tasks", ()):
                targets = item.get("assigned_harness_ids", [])
                for target in targets:
                    member = conn.execute(
                        "SELECT * FROM harnesses" " WHERE harness_id = ? AND removed_at IS NULL",
                        (target,),
                    ).fetchone()
                    if member is None or not member["registration_version"]:
                        raise InvalidInput("assigned Harness has no registration")
            snapshot_id = f"snap-{uuid.uuid4().hex}"
            plan_hash = _hash(raw)
            now = _now()
            conn.execute(
                "INSERT INTO plan_snapshots(snapshot_id, plan_id, snapshot_hash,"
                " content_json, created_at) VALUES (?, ?, ?, ?, ?)",
                (snapshot_id, plan_id, plan_hash, _canonical(raw), now),
            )
            conn.execute("UPDATE plans SET plan_hash = ? WHERE plan_id = ?", (plan_hash, plan_id))
            for item in raw.get("tasks", ()):
                task_id = str(item.get("id", "")).strip()
                row = conn.execute(
                    "SELECT status FROM tasks WHERE task_id = ?", (task_id,)
                ).fetchone()
                if row is None:
                    raise Conflict(f"task {task_id} is not part of plan {plan_id}")
                if str(row["status"]) != TaskStatus.DRAFT.value:
                    raise Conflict(f"task {task_id} is {row['status']}, not draft")
                conn.execute(
                    "UPDATE tasks SET plan_snapshot_id = ?, assigned_harness_ids_json = ?,"
                    " require_human_assign = ? WHERE task_id = ?",
                    (
                        snapshot_id,
                        _canonical(item.get("assigned_harness_ids", [])),
                        int(bool(item.get("require_human_assign", False))),
                        task_id,
                    ),
                )
                task_spec = next(item for item in spec.tasks if item.task_id == task_id)
                for upstream_id, output_name in _dependency_output_names(spec, task_spec).items():
                    conn.execute(
                        "UPDATE task_dependencies SET output_name = ?"
                        " WHERE parent_task_id = ? AND child_task_id = ?",
                        (output_name, task_id, upstream_id),
                    )
        return PlanOutcome(
            plan_id=plan_id,
            snapshot_id=snapshot_id,
            plan_hash=plan_hash,
            ready=(),
            waiting=(),
            warnings=validation.warnings,
        )

    def approve_plan(
        self,
        *,
        plan_id: str,
        decided_by: str,
        decided_by_type: str = "human",
        scope_override: list[dict[str, object]] | None = None,
    ) -> PlanOutcome:
        """Approve a plan. Tasks move to ready, or ready_waiting_deps.

        The server picks the edge: R10 §10 has separate events for "approved with
        everything merged" and "approved with an unmet upstream", so clients must
        not choose one.

        ``decided_by_type`` is the *real* subject type of the decision maker. It
        must not be defaulted to ``human`` when the caller is an administrator
        harness: the audit trail would then say a human approved a plan that a
        harness actually approved.

        ``scope_override`` is non-empty only when the caller deliberately opened
        the out-of-contract escape hatch; it is written into every approval
        event payload so the bypass stays visible in ``task_events``. The gate
        itself lives in the HTTP layer (``plan.scope_out_of_contract``); keeping
        it there means an approved plan never silently carries the violation.
        """
        with self.database.transaction() as conn:
            plan = conn.execute("SELECT * FROM plans WHERE plan_id = ?", (plan_id,)).fetchone()
            if plan is None:
                raise NotFound(f"unknown plan: {plan_id}")
            if str(plan["status"]) != "draft":
                raise Conflict(f"plan {plan_id} is {plan['status']}, not draft")
            snapshot = conn.execute(
                "SELECT * FROM plan_snapshots WHERE plan_id = ? ORDER BY created_at DESC LIMIT 1",
                (plan_id,),
            ).fetchone()
            if snapshot is None:
                raise Conflict(f"plan {plan_id} has no snapshot")
            raw = json.loads(str(snapshot["content_json"]))

            ready: list[str] = []
            waiting: list[str] = []
            for item in raw.get("tasks", ()):
                task_id = str(item.get("id", "")).strip()
                if not task_id:
                    raise InvalidInput("every task needs an id")
                depends_on = [str(dep) for dep in item.get("depends_on", ())]
                row = conn.execute(
                    "SELECT status FROM tasks WHERE task_id = ?", (task_id,)
                ).fetchone()
                if row is None:
                    raise Conflict(f"task {task_id} was never materialised from its plan")
                if str(row["status"]) != TaskStatus.DRAFT.value:
                    raise Conflict(f"task {task_id} is {row['status']}, not draft")
                event = self._approve_one(
                    conn,
                    task_id=task_id,
                    depends_on=depends_on,
                    decided_by=decided_by,
                    decided_by_type=decided_by_type,
                    scope_override=scope_override,
                )
                if event is EventKind.PLAN_APPROVE:
                    ready.append(task_id)
                else:
                    waiting.append(task_id)

            conn.execute("UPDATE plans SET status = 'approved' WHERE plan_id = ?", (plan_id,))
        return PlanOutcome(
            plan_id=plan_id,
            snapshot_id=str(snapshot["snapshot_id"]),
            plan_hash=str(plan["plan_hash"]),
            ready=tuple(ready),
            waiting=tuple(waiting),
        )

    def _materialise_task(
        self,
        conn: sqlite3.Connection,
        *,
        task_id: str,
        group_id: str,
        snapshot_id: str,
        depends_on: list[str],
        output_names: dict[str, str | None],
    ) -> None:
        now = _now()
        existing = conn.execute("SELECT 1 FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        if existing is None:
            conn.execute(
                "INSERT INTO tasks(task_id, group_id, plan_snapshot_id, status,"
                " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                (task_id, group_id, snapshot_id, TaskStatus.DRAFT.value, now, now),
            )
        for upstream in depends_on:
            parent = conn.execute("SELECT 1 FROM tasks WHERE task_id = ?", (upstream,)).fetchone()
            if parent is None:
                raise InvalidInput(f"task {task_id} depends on unknown task {upstream}")
            # R10 §10 (L587): parent_task_id is the WAITING task -- "父任务依赖
            # 子任务"; the child column carries the upstream it waits for. This
            # direction is what every reader (the dependency sweeps) assumes;
            # split-closure fixed this insert, which had it inverted and untested.
            conn.execute(
                "INSERT OR IGNORE INTO task_dependencies(parent_task_id, child_task_id,"
                " relation, output_name) VALUES (?, ?, 'depends_on', ?)",
                (task_id, upstream, output_names[upstream]),
            )

    def _approve_one(
        self,
        conn: sqlite3.Connection,
        *,
        task_id: str,
        depends_on: list[str],
        decided_by: str,
        decided_by_type: str = "human",
        scope_override: list[dict[str, object]] | None = None,
    ) -> EventKind:
        unmet: list[str] = []
        for upstream in depends_on:
            row = conn.execute("SELECT status FROM tasks WHERE task_id = ?", (upstream,)).fetchone()
            if row is None or str(row["status"]) != TaskStatus.MERGED.value:
                unmet.append(upstream)
        event = EventKind.PLAN_APPROVE_DEPENDENCY_PENDING if unmet else EventKind.PLAN_APPROVE
        payload: dict[str, object] = {"plan_dependencies_unmet": unmet}
        if scope_override:
            # 逃生口的持久痕迹：批准事件本身就带着"哪些路径是契约外放行的"。
            # 不新增事件名，也不改 allowlist。
            payload["scope_override"] = list(scope_override)
        record = self.store.append(
            event_name=event.value,
            aggregate_type="task",
            aggregate_id=task_id,
            actor_type=decided_by_type,
            actor_id=decided_by,
            payload=payload,
            connection=conn,
        )
        apply_transition(
            conn,
            task_id=task_id,
            current=TaskStatus.DRAFT,
            event=event,
            state_seq=record.seq,
        )
        return event

    def reject_plan(
        self,
        *,
        plan_id: str,
        decided_by: str,
        reason: str,
        decided_by_type: str = "human",
    ) -> list[str]:
        """Reject a plan. ``decided_by_type`` is the real subject type (see
        :meth:`approve_plan`): an administrator harness must not be recorded as
        a human."""
        with self.database.transaction() as conn:
            plan = conn.execute("SELECT * FROM plans WHERE plan_id = ?", (plan_id,)).fetchone()
            if plan is None:
                raise NotFound(f"unknown plan: {plan_id}")
            snapshot = conn.execute(
                "SELECT content_json FROM plan_snapshots WHERE plan_id = ?"
                " ORDER BY created_at DESC LIMIT 1",
                (plan_id,),
            ).fetchone()
            if snapshot is None:
                raise Conflict(f"plan {plan_id} has no snapshot")
            raw = json.loads(str(snapshot["content_json"]))
            rejected: list[str] = []
            for item in raw.get("tasks", ()):
                task_id = str(item.get("id", "")).strip()
                row = conn.execute(
                    "SELECT status FROM tasks WHERE task_id = ?", (task_id,)
                ).fetchone()
                if row is None or str(row["status"]) != TaskStatus.DRAFT.value:
                    continue
                record = self.store.append(
                    event_name=EventKind.PLAN_REJECT.value,
                    aggregate_type="task",
                    aggregate_id=task_id,
                    actor_type=decided_by_type,
                    actor_id=decided_by,
                    payload={"reason": reason},
                    connection=conn,
                )
                apply_transition(
                    conn,
                    task_id=task_id,
                    current=TaskStatus.DRAFT,
                    event=EventKind.PLAN_REJECT,
                    state_seq=record.seq,
                )
                rejected.append(task_id)
            conn.execute("UPDATE plans SET status = 'rejected' WHERE plan_id = ?", (plan_id,))
        return rejected

    # ------------------------------------------------------------ work paths

    def _record_reported_usage(self, *, task_id: str, attempt_id: str) -> None:
        """这一轮成员 CLI 用了多少 token（它自己报的那部分）。

        成员用**自带模型**跑的活，平台不在那条链路上，所以用量得**从 CLI 的原始
        输出里解析**（平台的数据目录里就有每个 attempt 的输出，办公室的「它最后
        说了什么」读的就是它）。

        解析不出来就是**没有** —— 不写 0。记账失败（磁盘满、路径不对）也不该让
        这一轮失败：用量是观测，不是成败。
        """
        try:
            record_reported_usage(
                data_dir=settings.data_dir,
                task_id=task_id,
                attempt_id=attempt_id,
                harness_id=self._attempt_owner(attempt_id),
            )
        except (OSError, ValueError):
            return

    def _attempt_owner(self, attempt_id: str) -> str:
        rows = self.database.read(
            "SELECT owner FROM task_attempts WHERE attempt_id = ?", (attempt_id,)
        )
        return str(rows[0]["owner"]) if rows and rows[0]["owner"] else "unknown"

    def _record_secret_scan_blocked(
        self,
        *,
        surface: str,
        scan_id: str,
        findings: list,
        aggregate_type: str,
        aggregate_id: str,
        actor_type: str,
        actor_id: str,
        task_id: str | None = None,
        attempt_id: str | None = None,
    ) -> int:
        """Record the §17 security event. Never carries the matched value."""
        payload: dict[str, object] = {
            "scan_id": scan_id,
            "surface": surface,
            "findings": [finding.as_json() for finding in findings],
        }
        if task_id is not None:
            payload["task_id"] = task_id
        if attempt_id is not None:
            payload["attempt_id"] = attempt_id
        record = self.store.append(
            event_name="secret_scan_blocked",
            aggregate_type=aggregate_type,
            aggregate_id=aggregate_id,
            actor_type=actor_type,
            actor_id=actor_id,
            payload=payload,
        )
        return record.seq

    def submit_result(
        self,
        *,
        task_id: str,
        attempt_id: str,
        fencing_epoch: int,
        completion: dict[str, object],
    ) -> EventRecord:
        """``in_progress -> verifying`` and release the owner lease (R10 §13)."""
        blocked = scan_for_block(completion, surface="completion")
        if blocked is not None:
            scan_id, findings = blocked
            seq = self._record_secret_scan_blocked(
                surface="completion",
                scan_id=scan_id,
                findings=findings,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=self._attempt_owner(attempt_id),
                task_id=task_id,
                attempt_id=attempt_id,
            )
            raise SecretScanBlocked(
                code=SECURITY_CODE,
                scan_id=scan_id,
                rule_name=findings[0].rule_name,
                event_seq=seq,
                task_id=task_id,
            )
        with self.database.transaction() as conn:
            guard = self._guard_owner(conn, task_id, attempt_id, fencing_epoch)
            if guard.status is not TaskStatus.IN_PROGRESS:
                raise Conflict(
                    f"{task_id} is {guard.status.value}; submit_result needs in_progress"
                )
            if not completion.get("commit"):
                raise InvalidInput("completion.commit is required")
            # 验收记录先落盘（同一事务）：评审 receipt 与看板都从这里读，
            # 不再只靠交付轨迹里的 completion 自述。
            acceptance = completion.get("acceptance")
            if isinstance(acceptance, dict):
                from app.acceptance.receipts import record_acceptance

                completion = dict(completion)
                completion["acceptance"] = {
                    **acceptance,
                    "receipt": record_acceptance(
                        conn,
                        task_id=task_id,
                        attempt_id=attempt_id,
                        commit=str(completion["commit"]),
                        record=acceptance,
                    ),
                }
            record = self.store.append(
                event_name=EventKind.SUBMIT_RESULT.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=guard.owner or "",
                payload={"attempt_id": attempt_id, "completion": completion},
                connection=conn,
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=guard.status,
                event=EventKind.SUBMIT_RESULT,
                expected_epoch=fencing_epoch,
                # R10 §13 releases only the *lease* on submit. The attempt stays
                # current: verify, review and the Merge Gate all key off it
                # (`receipt.attempt_id`), so clearing it would orphan the very
                # artefacts the rest of the chain is about.
                extra_sets={"owner": None},
                state_seq=record.seq,
            )
            release_lease(conn, task_id=task_id, attempt_id=attempt_id, reason="submit_result")
            conn.execute(
                "UPDATE task_attempts SET status = ?, head_commit = ? WHERE attempt_id = ?",
                (TaskStatus.VERIFYING.value, str(completion["commit"]), attempt_id),
            )
            # budget-guard: settle the attempt's hold in the same transaction.
            # Reported usage becomes the actual; an unreported one stays NULL
            # (the policy layer counts it at the hold amount -- never a zero).
            moment = datetime.now(UTC)
            if settle_attempt(
                conn,
                task_id=task_id,
                attempt_id=attempt_id,
                actual_tokens=usage_tokens(completion),
                now=moment,
            ):
                raise_incidents(conn, task_id=task_id, now=moment)
        # 账记在事务外：读文件、解析、落账都不该占着数据库的事务。
        self._record_reported_usage(task_id=task_id, attempt_id=attempt_id)
        return record

    def request_help(
        self, *, task_id: str, attempt_id: str, fencing_epoch: int, reason: str
    ) -> dict[str, object]:
        """R10 §10 ``in_progress -> needs_help``; mints the ``help_id`` the guard names.

        R10's guard is "owner lease valid and **help_id created**" -- until
        adapter-verbs v1 minted no id, so accept/reject had nothing to validate
        against. The id rides the event payload: there is no ``help_artifacts``
        table in this repository (declared gap, adapter-verbs card).
        """
        help_id = f"help-{uuid.uuid4().hex}"
        result = self._owner_transition(
            task_id=task_id,
            attempt_id=attempt_id,
            fencing_epoch=fencing_epoch,
            event=EventKind.REQUEST_HELP,
            allowed=TaskStatus.IN_PROGRESS,
            payload={"reason": reason, "help_id": help_id},
            keep_owner=True,
        )
        return {**result, "help_id": help_id}

    def accept_help(self, *, task_id: str, help_id: str, collaborator: str) -> dict[str, object]:
        return self._help_vote(
            task_id=task_id,
            help_id=help_id,
            collaborator=collaborator,
            event=EventKind.HELP_ACCEPTED,
        )

    def reject_help(self, *, task_id: str, help_id: str, collaborator: str) -> dict[str, object]:
        return self._help_vote(
            task_id=task_id,
            help_id=help_id,
            collaborator=collaborator,
            event=EventKind.HELP_REJECTED,
        )

    def resolve_help(self, *, task_id: str, help_id: str, collaborator: str) -> dict[str, object]:
        """R10 §10 ``needs_help -> in_progress`` (``help_resolved``).

        The caller is deliberately **not** the owner: the guard is "a
        collaborator closes the request", and the solver may be any member of
        the group. Two hard checks keep it honest:

        * the task is in ``needs_help`` (restated in the conditional UPDATE,
          so a concurrent close loses instead of overwriting);
        * ``help_id`` names the task's most recent help request -- a stale id
          from an older round is a conflict, not a no-op.

        The owner/attempt stay untouched (the owner kept the lease through
        ``needs_help``); only the status and ``updated_at`` move.
        """
        with self.database.transaction() as conn:
            task = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if task is None:
                raise NotFound(f"unknown task: {task_id}")
            status = TaskStatus(str(task["status"]))
            if status is not TaskStatus.NEEDS_HELP:
                raise Conflict(
                    f"{task_id} is {status.value}; {EventKind.HELP_RESOLVED.value} needs needs_help"
                )
            row = conn.execute(
                "SELECT payload_json FROM task_events"
                " WHERE aggregate_id = ? AND event_name = ? ORDER BY seq DESC LIMIT 1",
                (task_id, EventKind.REQUEST_HELP.value),
            ).fetchone()
            payload = {} if row is None else json.loads(str(row["payload_json"]))
            if payload.get("help_id") != help_id:
                raise Conflict(f"{task_id} has no open help request {help_id}")
            record = self.store.append(
                event_name=EventKind.HELP_RESOLVED.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=collaborator,
                payload={"help_id": help_id, "collaborator": collaborator},
                connection=conn,
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=status,
                event=EventKind.HELP_RESOLVED,
                expected_epoch=int(task["current_epoch"]),
                extra_sets={"updated_at": iso(datetime.now(UTC))},
                state_seq=record.seq,
            )
            return {
                "task_id": task_id,
                "help_id": help_id,
                "event": EventKind.HELP_RESOLVED.value,
                "seq": record.seq,
            }

    def _help_vote(
        self, *, task_id: str, help_id: str, collaborator: str, event: EventKind
    ) -> dict[str, object]:
        """The ``needs_help`` self loops (R10 L453-L455), collaborator side.

        The guard is "collaborator accepted/rejected with scoped task context":
        v1 has no auth layer, so the collaborator is an explicit parameter
        recorded in the event, and the hard check is that ``help_id`` is the id
        of the task's most recent help request. Per R10-fix-11 these self loops
        write no owner/attempt fields and do not advance ``state_changed_seq``.
        The spec's richer side effects (a collaborator worktree/lease on
        accept; an owner reminder on reject) have no carrier in this
        repository -- declared gaps, not faked.
        """
        with self.database.transaction() as conn:
            task = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if task is None:
                raise NotFound(f"unknown task: {task_id}")
            status = TaskStatus(str(task["status"]))
            if status is not TaskStatus.NEEDS_HELP:
                raise Conflict(f"{task_id} is {status.value}; {event.value} needs needs_help")
            row = conn.execute(
                "SELECT payload_json FROM task_events"
                " WHERE aggregate_id = ? AND event_name = ? ORDER BY seq DESC LIMIT 1",
                (task_id, EventKind.REQUEST_HELP.value),
            ).fetchone()
            payload = {} if row is None else json.loads(str(row["payload_json"]))
            if payload.get("help_id") != help_id:
                raise Conflict(f"{task_id} has no open help request {help_id}")
            record = self.store.append(
                event_name=event.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=collaborator,
                payload={"help_id": help_id, "collaborator": collaborator},
                connection=conn,
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=status,
                event=event,
                expected_epoch=int(task["current_epoch"]),
                extra_sets={},
                state_seq=record.seq,
            )
            return {
                "task_id": task_id,
                "help_id": help_id,
                "event": event.value,
                "seq": record.seq,
            }

    def report_blocked(
        self, *, task_id: str, attempt_id: str, fencing_epoch: int, blocker_ref: str
    ) -> dict[str, object]:
        return self._owner_transition(
            task_id=task_id,
            attempt_id=attempt_id,
            fencing_epoch=fencing_epoch,
            event=EventKind.DEPENDENCY_MISSING,
            allowed=TaskStatus.IN_PROGRESS,
            payload={"blocker_ref": blocker_ref},
            keep_owner=True,
        )

    def release(
        self, *, task_id: str, attempt_id: str, fencing_epoch: int, reason: str
    ) -> dict[str, object]:
        return self._owner_transition(
            task_id=task_id,
            attempt_id=attempt_id,
            fencing_epoch=fencing_epoch,
            event=EventKind.RELEASE,
            allowed=None,
            payload={"reason": reason},
            keep_owner=False,
            release_lease_too=True,
        )

    def abandon(
        self,
        *,
        task_id: str,
        attempt_id: str,
        fencing_epoch: int,
        reason: str,
        acceptance: dict[str, object] | None = None,
    ) -> dict[str, object]:
        payload: dict[str, object] = {"reason": reason}
        if acceptance is not None:
            # 结构化验收记录随 abandon 事件一起落盘：事件轨迹里能直接读到
            # 退回次数、每轮缺项和 attempt 终态。
            payload["acceptance"] = acceptance
        return self._owner_transition(
            task_id=task_id,
            attempt_id=attempt_id,
            fencing_epoch=fencing_epoch,
            event=EventKind.ABANDON,
            allowed=None,
            payload=payload,
            keep_owner=False,
            release_lease_too=True,
        )

    def split_task(
        self,
        *,
        task_id: str,
        child_specs: list[dict[str, object]],
        idempotency_key: str,
        attempt_id: str,
        fencing_epoch: int,
    ) -> dict[str, object]:
        """R10 §10 ``split``: child drafts + a draft child plan; parent -> blocked.

        ``split`` lands on the pseudo state ``child_created`` -- the edge
        itself does not change the parent's status -- so this method appends
        that event without ``apply_transition`` and then walks
        ``split_parent_blocked`` (the edge that enters ``blocked``) when the
        parent was ``in_progress``; a split from ``blocked`` leaves the status
        alone.

        The children are materialised through the same plan path as any other
        task: a draft ``plans`` row + snapshot is created in this transaction,
        the children carry its ``plan_snapshot_id``, and a human approves it
        to move them ``draft -> ready`` (R10 §10's only entry into ready).
        Idempotency follows the publish pattern: the first result is stored
        under ``(operation, idempotency_key)`` and a replay returns it with no
        new plan, child rows, or events.

        Budget guard (budget-guard card): when the parent task enforces a token
        budget (its plan snapshot declares ``budget_tokens > 0``), the budgets
        the child specs declare must fit inside the parent's **unused** budget
        (limit minus committed tokens) -- R10 L679's "继承未使用预算" as the
        smallest decidable rule. Children keep their own declared budgets
        (auto-allocation is out of scope); parents without an enforced budget
        are not checked (backward compatible). The ``all_children_merged``
        wake-up lives in ``sweep_dependencies`` (split-closure).
        """
        if not child_specs:
            raise Conflict("split needs at least one child spec")
        child_ids: list[str] = []
        for spec in child_specs:
            if not isinstance(spec, dict) or not str(spec.get("id") or "").strip():
                raise Conflict("every child spec needs a non-empty id")
            child_ids.append(str(spec["id"]))
        if len(set(child_ids)) != len(child_ids):
            raise Conflict("child ids must be unique within one split request")
        if task_id in child_ids:
            raise Conflict(f"{task_id} cannot be its own child")

        with self.database.transaction() as conn:
            replay = self._split_replay(conn, idempotency_key)
            if replay is not None:
                return replay
            guard = guarded_write(
                conn,
                task_id=task_id,
                fencing_epoch=fencing_epoch,
                attempt_id=attempt_id,
                allowed_statuses=_SPLIT_PARENT_STATES,
            )
            for child_id in child_ids:
                if conn.execute("SELECT 1 FROM tasks WHERE task_id = ?", (child_id,)).fetchone():
                    raise Conflict(f"child task already exists: {child_id}")
            parent = conn.execute(
                "SELECT group_id, current_epoch FROM tasks WHERE task_id = ?", (task_id,)
            ).fetchone()
            parent_limit = task_budget(conn, task_id)
            if parent_limit is not None:
                children_budget = 0
                for spec in child_specs:
                    try:
                        declared = int(spec.get("budget_tokens", 0) or 0)
                    except (TypeError, ValueError):
                        raise Conflict(
                            f"child {spec.get('id')} budget_tokens is not a number"
                        ) from None
                    if declared < 0:
                        raise Conflict(f"child {spec.get('id')} budget_tokens is negative")
                    children_budget += declared
                remaining = parent_limit - committed_buckets(conn, task_id).committed
                if children_budget > remaining:
                    raise Conflict(
                        f"split children budget {children_budget} exceeds parent"
                        f" {task_id} remaining {remaining}"
                    )
            child_plan_id = f"plan-split-{uuid.uuid4().hex}"
            child_snapshot_id, _child_plan_hash, _child_warnings = self._store_plan(
                conn,
                plan_id=child_plan_id,
                group_id=str(parent["group_id"]),
                raw={"plan_version": "v1", "tasks": child_specs},
            )
            for child_id in child_ids:
                # The split semantics of this edge is "parent depends on
                # child" (R10 §10 L530): the waiting task goes in the parent
                # column, the child in the child column.
                conn.execute(
                    "INSERT INTO task_dependencies(parent_task_id, child_task_id, relation)"
                    " VALUES (?, ?, 'depends_on')",
                    (task_id, child_id),
                )
            split_record = self.store.append(
                event_name=EventKind.SPLIT.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=guard.owner or "unknown",
                payload={
                    "attempt_id": attempt_id,
                    "child_ids": child_ids,
                    "child_specs": child_specs,
                    "child_plan_id": child_plan_id,
                    "child_snapshot_id": child_snapshot_id,
                    "idempotency_key": idempotency_key,
                },
                connection=conn,
            )
            seq = split_record.seq
            parent_status = guard.status
            if parent_status is TaskStatus.IN_PROGRESS:
                blocked_record = self.store.append(
                    event_name=EventKind.SPLIT_PARENT_BLOCKED.value,
                    aggregate_type="task",
                    aggregate_id=task_id,
                    actor_type="harness",
                    actor_id=guard.owner or "unknown",
                    payload={"child_ids": child_ids},
                    connection=conn,
                )
                apply_transition(
                    conn,
                    task_id=task_id,
                    current=TaskStatus.IN_PROGRESS,
                    event=EventKind.SPLIT_PARENT_BLOCKED,
                    expected_epoch=int(parent["current_epoch"]),
                    # R10 §10's wake edge says "清除 waiting_since" on the way
                    # out, so the wait clock starts on the way in.
                    extra_sets={"waiting_since": _now()},
                    state_seq=blocked_record.seq,
                )
                seq = blocked_record.seq
            result = {
                "task_id": task_id,
                "child_ids": child_ids,
                "child_plan_id": child_plan_id,
                "child_snapshot_id": child_snapshot_id,
                "parent_status": (
                    TaskStatus.BLOCKED.value
                    if parent_status is TaskStatus.IN_PROGRESS
                    else parent_status.value
                ),
                "seq": seq,
                "replayed": False,
            }
            conn.execute(
                "INSERT INTO command_idempotency(operation, idempotency_key, payload_hash,"
                " first_result_json, created_seq) VALUES ('split_task', ?, ?, ?, NULL)",
                (idempotency_key, _payload_hash(child_specs), _canonical(result)),
            )
            return result

    @staticmethod
    def _split_replay(conn: sqlite3.Connection, idempotency_key: str) -> dict[str, object] | None:
        row = conn.execute(
            "SELECT first_result_json FROM command_idempotency"
            " WHERE operation = 'split_task' AND idempotency_key = ?",
            (idempotency_key,),
        ).fetchone()
        if row is None or row["first_result_json"] is None:
            return None
        stored: dict[str, object] = json.loads(str(row["first_result_json"]))
        stored["replayed"] = True
        return stored

    def _owner_transition(
        self,
        *,
        task_id: str,
        attempt_id: str,
        fencing_epoch: int,
        event: EventKind,
        allowed: TaskStatus | None,
        payload: dict[str, object],
        keep_owner: bool,
        release_lease_too: bool = False,
    ) -> dict[str, object]:
        with self.database.transaction() as conn:
            guard = self._guard_owner(conn, task_id, attempt_id, fencing_epoch)
            if allowed is not None and guard.status is not allowed:
                raise Conflict(
                    f"{task_id} is {guard.status.value}; {event.value} needs {allowed.value}"
                )
            acceptance = payload.get("acceptance")
            if isinstance(acceptance, dict):
                # 验收放弃的记录与状态迁移同一事务落盘；事件 payload 里也带
                # receipt_id，事后从事件接口能直接追到完整缺项。
                from app.acceptance.receipts import record_acceptance

                rounds = acceptance.get("rounds") or []
                commit = str((rounds[-1] or {}).get("commit") or "") if rounds else ""
                payload = {
                    **payload,
                    "acceptance": {
                        **acceptance,
                        "receipt": record_acceptance(
                            conn,
                            task_id=task_id,
                            attempt_id=attempt_id,
                            commit=commit or "unknown",
                            record=acceptance,
                        ),
                    },
                }
            record = self.store.append(
                event_name=event.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                # Ownerless states (changes_requested) have a legal release
                # edge in R10 §10 but no owner to name; v1 has no auth layer,
                # so the actor is recorded as unknown rather than empty.
                actor_id=guard.owner or "unknown",
                payload=dict(payload, attempt_id=attempt_id),
                connection=conn,
            )
            # needs_help / blocked keep both owner and current attempt: R10 §10
            # moves only the status on those edges. (There is no tasks.attempt_id
            # column to write either.)
            moment = datetime.now(UTC)
            extra: dict[str, object] = (
                {} if keep_owner else {"owner": None, "current_attempt_id": None}
            )
            extra["updated_at"] = iso(moment)
            # 关闭原因写**人给的那句话**（release/abandon 的 payload.reason），
            # 不再只写事件名。2026-11-05 的 pi 事后只能看到
            # close_reason="release"，得再翻三份日志才知道是
            # relay_cli_cannot_use_tools；原因本身就是这条账的一部分。
            # 收口动作本身在 apply_transition 里统一做（见
            # ``app.claim.transitions`` 的终态清单），这里只把人的原话递过去。
            stated = payload.get("reason")
            apply_transition(
                conn,
                task_id=task_id,
                current=guard.status,
                event=event,
                expected_epoch=fencing_epoch,
                extra_sets=extra,
                state_seq=record.seq,
                attempt_close_reason=str(stated).strip() if stated else None,
            )
            if release_lease_too:
                release_lease(conn, task_id=task_id, attempt_id=attempt_id, reason=event.value)
        # 这一轮也消耗了 token（放回队列、放弃都不是「没跑」）：记上。
        self._record_reported_usage(task_id=task_id, attempt_id=attempt_id)
        return {"task_id": task_id, "event": event.value, "seq": record.seq}

    # ---------------------------------------------------------------- review

    def _assert_review_policy(
        self,
        conn: sqlite3.Connection,
        *,
        task: sqlite3.Row,
        owner: str,
        reviewer: str,
        reviewer_kind: str,
    ) -> dict[str, object]:
        """R10 §21 review_policy enforcement (rules-tighten, drill F5).

        ``cross_provider`` is the only policy v1 produces; anything else is
        refused rather than interpreted -- no second policy model is invented
        here (a new value needs its own card). Both sides must be known to the
        human-maintained registry: a self-declared reviewer cannot be *proven*
        cross-provider, and self-report is not authorization (R10 §6, the same
        stance as probe's degraded path). Self-review is checked before this,
        so its specific code keeps winning.

        Same provider is refused **unless a human opened the channel for this
        task** (``task_decisions`` scope ``review_same_provider``). That is not
        a policy change: ``review_policy`` stays ``cross_provider``, the grant
        covers one task, and it is one person's recorded decision rather than a
        reviewer excusing itself. The returned relation is stamped on the review
        row (``provider_confirmed_by`` / ``provider_override_decision_id``) so a
        same-provider verdict can never read as a cross-provider one.
        """
        policy = str(task["review_policy"])
        if policy != "cross_provider":
            raise Conflict(
                f"review policy {policy!r} is not implemented",
                code="review.policy_unknown",
            )
        relation: dict[str, object] = {
            "cross_provider": None,
            "decision_id": None,
            "confirmed_by": None,
        }
        if reviewer_kind == "human":
            return relation
        if reviewer_kind != "harness":
            raise Conflict("unknown reviewer kind", code="review.reviewer_unknown")
        registry = HarnessRegistry(self.database)
        owner_row = registry.current(owner)
        reviewer_row = registry.current(reviewer)
        if owner_row is None or reviewer_row is None:
            unknown = owner if owner_row is None else reviewer
            raise Conflict(
                f"harness {unknown!r} is not in the registry;"
                " cross-provider review needs both providers known",
                code="review.provider_unknown",
            )
        if str(owner_row["provider"]) != str(reviewer_row["provider"]):
            return dict(relation, cross_provider=True)
        waiver = conn.execute(
            "SELECT decision_id, actor FROM task_decisions"
            " WHERE task_id = ? AND scope = 'review_same_provider'"
            "   AND superseded_by IS NULL ORDER BY rowid DESC LIMIT 1",
            (str(task["task_id"]),),
        ).fetchone()
        if waiver is None:
            raise Conflict(
                f"reviewer provider {reviewer_row['provider']!r} equals the owner's;"
                " cross_provider review is required",
                code="review.cross_provider_required",
            )
        return {
            "cross_provider": False,
            "decision_id": str(waiver["decision_id"]),
            "confirmed_by": str(waiver["actor"]),
        }

    @staticmethod
    def _acceptance_contract_ids(
        conn: sqlite3.Connection, *, task_id: str, snapshot_id: str | None
    ) -> set[str]:
        """Read the immutable acceptance contract attached to a task."""
        if not snapshot_id:
            return set()
        row = conn.execute(
            "SELECT content_json FROM plan_snapshots WHERE snapshot_id = ?", (snapshot_id,)
        ).fetchone()
        if row is None:
            return set()
        try:
            snapshot = json.loads(str(row["content_json"]))
        except (TypeError, ValueError):
            return set()
        for item in snapshot.get("tasks", ()) if isinstance(snapshot, dict) else ():
            if not isinstance(item, dict) or str(item.get("id") or "").strip() != task_id:
                continue
            acceptance = item.get("acceptance", ())
            if not isinstance(acceptance, list):
                return set()
            return {
                str(contract.get("id")).strip()
                for contract in acceptance
                if isinstance(contract, dict) and str(contract.get("id") or "").strip()
            }
        return set()

    def _assert_review_contract(
        self,
        conn: sqlite3.Connection,
        *,
        task: sqlite3.Row,
        findings: list[dict[str, object]],
    ) -> None:
        """Require an approve finding for every acceptance contract item."""
        required = self._acceptance_contract_ids(
            conn,
            task_id=str(task["task_id"]),
            snapshot_id=str(task["plan_snapshot_id"] or "") or None,
        )
        if not required:
            return
        covered: set[str] = set()
        unknown: set[str] = set()
        for finding in findings:
            contract_id = str(finding.get("contract_id") or "").strip()
            if not contract_id:
                continue
            if contract_id not in required:
                unknown.add(contract_id)
            covered.add(contract_id)
        if unknown:
            raise Conflict(
                f"findings reference unknown acceptance contracts: {sorted(unknown)}",
                code="review.contract_unknown",
            )
        missing = sorted(required - covered)
        if missing:
            raise Conflict(
                f"approve must address every acceptance contract; missing: {missing}",
                code="review.contract_missing",
            )

    def review_claim(
        self,
        *,
        task_id: str,
        attempt_id: str,
        reviewer_harness_id: str,
        review_id: str | None = None,
        lease_seconds: int | None = None,
        reviewer_kind: str = "harness",
    ) -> dict[str, object]:
        """R10 §21 ``review.claim``: take the review lease for one attempt.

        The review lease is independent of the development lease (R10 §13): the
        developer's lease is released at submit, and the reviewer holds its own
        for 20 minutes by default. Claiming twice for the same reviewer returns
        the existing lease instead of minting a second one, so a retried claim
        cannot leave two reviewers believing they own the same review.

        Only the task's current attempt is reviewable: a superseded attempt may
        still exist with its receipt, but approving it would strand the task in
        ``approved`` while the merge gate insists on the current attempt.
        """
        with self.database.transaction() as conn:
            task = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if task is None:
                raise NotFound(f"unknown task: {task_id}")
            current_attempt = str(task["current_attempt_id"] or "")
            if current_attempt != attempt_id:
                raise Conflict(
                    f"attempt {attempt_id} is not the current attempt for {task_id}"
                    f" (current: {current_attempt or 'none'})",
                    code="review.attempt_not_current",
                )
            status = TaskStatus(str(task["status"]))
            if status is not TaskStatus.AWAITING_REVIEW:
                raise Conflict(
                    f"{task_id} is {status.value}; review needs awaiting_review",
                    code="review.requires_verify_receipt",
                )
            attempt = conn.execute(
                "SELECT owner FROM task_attempts WHERE attempt_id = ?", (attempt_id,)
            ).fetchone()
            if attempt is None:
                raise NotFound(f"unknown attempt: {attempt_id}")
            owner = str(attempt["owner"])
            # In MVP the development owner *is* the harness id (MVP-04 sets
            # tasks.owner to harness_id), so this one comparison covers both
            # "the owner reviews itself" and "the same harness reviews itself".
            if reviewer_kind == "harness" and reviewer_harness_id == owner:
                raise Conflict(
                    "a reviewer must not review its own attempt",
                    code="review.self_review_forbidden",
                )
            if reviewer_kind == "harness" and not harness_allowed_in_group(
                conn,
                group_id=str(task["group_id"]),
                harness_id=reviewer_harness_id,
            ):
                raise Conflict(
                    f"reviewer {reviewer_harness_id} is not a member of this group",
                    code="review.not_in_group",
                )
            relation = self._assert_review_policy(
                conn,
                task=task,
                owner=owner,
                reviewer=reviewer_harness_id,
                reviewer_kind=reviewer_kind,
            )

            # A previous claim for this (task, attempt, reviewer) is always
            # taken over, never re-inserted: the unique key is
            # (task, attempt, reviewer, review_revision), so a second INSERT for
            # the same tuple looks like a duplicate revision. A live lease is
            # reused as-is; every other row falls through to the receipt check
            # and is revived below.
            prior = conn.execute(
                "SELECT * FROM reviews WHERE task_id = ? AND attempt_id = ?"
                " AND reviewer_harness_id = ? ORDER BY review_revision DESC LIMIT 1",
                (task_id, attempt_id, reviewer_harness_id),
            ).fetchone()
            if (
                prior is not None
                and str(prior["status"]) == "claimed"
                and prior["lease_until"] is not None
                and parse_iso(str(prior["lease_until"])) > datetime.now(UTC)
            ):
                return {
                    "review_id": str(prior["review_id"]),
                    "reviewed_commit": prior["reviewed_commit"],
                    "lease_until": prior["lease_until"],
                    "reused": True,
                }

            receipt = conn.execute(
                'SELECT "commit" FROM verification_receipts WHERE task_id = ? AND attempt_id = ?'
                " AND failure_reason IS NULL ORDER BY rowid DESC LIMIT 1",
                (task_id, attempt_id),
            ).fetchone()
            if receipt is None:
                raise Conflict(
                    "no passing receipt to review",
                    code="review.requires_verify_receipt",
                )
            moment = datetime.now(UTC)
            reviewed_commit = str(receipt["commit"])
            lease_until = iso(
                moment + timedelta(seconds=lease_seconds or settings.review_lease_seconds)
            )
            if prior is not None:
                if str(prior["status"]) not in {"claimed", "expired"}:
                    raise Conflict(
                        f"{task_id} already has a {prior['status']} review for"
                        f" {attempt_id} by {reviewer_harness_id}",
                        code="review.already_decided",
                    )
                # A claim whose lease ran out is revived instead of re-inserted.
                # The lease sweep marks the row ``expired`` so that "the next
                # reviewer claim starts clean" (its own docstring); that only
                # works if the next claim takes the same row -- and therefore
                # the same review_revision -- again.
                conn.execute(
                    "UPDATE reviews SET status = 'claimed', lease_until = ?,"
                    " reviewed_commit = ?, fencing_epoch = ?, verdict = NULL,"
                    " findings_hash = NULL, findings_json = NULL, completed_seq = NULL,"
                    " provider_confirmed_by = ?, provider_override_decision_id = ?"
                    " WHERE review_id = ?",
                    (
                        lease_until,
                        reviewed_commit,
                        int(task["current_epoch"]),
                        relation["confirmed_by"],
                        relation["decision_id"],
                        str(prior["review_id"]),
                    ),
                )
                return {
                    "review_id": str(prior["review_id"]),
                    "reviewed_commit": reviewed_commit,
                    "lease_until": lease_until,
                    "reused": True,
                }

            new_id = review_id or f"rv-{uuid.uuid4().hex}"
            conn.execute(
                "INSERT INTO reviews(review_id, task_id, attempt_id, reviewer_harness_id,"
                " reviewer_provider, status, lease_until, fencing_epoch, reviewed_commit,"
                " verdict, findings_hash, review_revision, created_seq,"
                " provider_confirmed_by, provider_override_decision_id)"
                " VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, NULL, NULL, 1, NULL, ?, ?)",
                (
                    new_id,
                    task_id,
                    attempt_id,
                    reviewer_harness_id,
                    _reviewer_provider(
                        conn,
                        reviewer_harness_id=reviewer_harness_id,
                        reviewer_kind=reviewer_kind,
                    ),
                    lease_until,
                    int(task["current_epoch"]),
                    reviewed_commit,
                    relation["confirmed_by"],
                    relation["decision_id"],
                ),
            )
            return {
                "review_id": new_id,
                "reviewed_commit": reviewed_commit,
                "lease_until": lease_until,
                "reused": False,
            }

    def submit_review(
        self,
        *,
        task_id: str,
        attempt_id: str,
        reviewer_harness_id: str,
        verdict: str,
        reviewed_commit: str,
        review_revision: int,
        findings: list[dict[str, object]],
        review_id: str | None = None,
        reviewer_kind: str = "harness",
        require_lease: bool = False,
    ) -> dict[str, object]:
        """Record a reviewer verdict.

        Self-review is refused here as well as in the API layer (R10 §21): the
        reviewer must not be the attempt owner and must not share its harness.
        An expired review lease is refused rather than silently accepted.
        ``review_id`` is optional: when given, the caller must hold a live
        lease from ``review_claim``; when omitted the verdict is recorded
        unleased. R10 §21's flow is claim-then-submit, so the unleased path is
        an MVP simplification rather than the intended one.

        A retry of an already-completed review with the same payload returns the
        recorded result instead of tripping the state gate; a different payload
        under the same review tuple is ``review.idempotency_conflict``.

        The full Merge Gate cross-assertions live in ``app.merge.gate``; this
        method records the verdict and applies its two R10 §10 edges.
        """
        if verdict not in {"approve", "request_changes"}:
            raise InvalidInput("verdict must be approve or request_changes")
        # 意见没写类别时补一个说得通的（批准 → 已核对、满足验收）：人审走的是这条路，
        # 不补的话人点"批准"写的那句「我核过了」会被下游读成 `defect`（见 review_kinds）。
        findings = with_finding_kinds(list(findings), verdict=verdict)
        blocked = scan_for_block(findings, surface="findings")
        if blocked is not None:
            scan_id, scan_findings = blocked
            seq = self._record_secret_scan_blocked(
                surface="findings",
                scan_id=scan_id,
                findings=scan_findings,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type=reviewer_kind,
                actor_id=reviewer_harness_id or "unknown",
                task_id=task_id,
                attempt_id=attempt_id,
            )
            raise SecretScanBlocked(
                code=SECURITY_CODE,
                scan_id=scan_id,
                rule_name=scan_findings[0].rule_name,
                event_seq=seq,
                task_id=task_id,
            )
        with self.database.transaction() as conn:
            task = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            if task is None:
                raise NotFound(f"unknown task: {task_id}")
            # A retry of an already-completed review returns the original outcome
            # without touching task state. The task may since have moved on (approved,
            # sent back, even reworked), so this runs before the status / current-attempt
            # gates. A different payload under the same review tuple is a conflict.
            existing = conn.execute(
                "SELECT * FROM reviews WHERE task_id = ? AND attempt_id = ?"
                " AND reviewer_harness_id = ? AND review_revision = ?",
                (task_id, attempt_id, reviewer_harness_id, review_revision),
            ).fetchone()
            if existing is not None and str(existing["status"]) == "completed":
                stored_id = str(existing["review_id"])
                stored_verdict = str(existing["verdict"])
                same_request = (
                    (review_id is None or str(review_id) == stored_id)
                    and stored_verdict == verdict
                    and str(existing["reviewed_commit"]) == reviewed_commit
                    and existing["findings_json"] == _findings_json(findings)
                )
                if not same_request:
                    raise Conflict(
                        "this review is already completed with a different request;"
                        " retry the original request or inspect the recorded review",
                        code="review.idempotency_conflict",
                    )
                exhausted = False
                if stored_verdict == "request_changes":
                    for row in conn.execute(
                        "SELECT payload_json FROM task_events WHERE aggregate_type = 'task'"
                        " AND aggregate_id = ? AND event_name = ?",
                        (task_id, EventKind.REVIEW_ROUND_EXHAUSTED.value),
                    ):
                        try:
                            payload = json.loads(str(row["payload_json"]))
                        except (TypeError, ValueError):
                            continue
                        if str(payload.get("review_id") or "") == stored_id:
                            exhausted = True
                            break
                return {
                    "review_id": stored_id,
                    "task_id": task_id,
                    "verdict": stored_verdict,
                    "event": (
                        EventKind.APPROVE.value
                        if stored_verdict == "approve"
                        else EventKind.REQUEST_CHANGES.value
                    ),
                    "seq": existing["completed_seq"],
                    "replayed": True,
                    "review_rounds_exhausted": exhausted,
                    "next": (
                        TaskStatus.ESCALATED.value
                        if exhausted
                        else (
                            TaskStatus.APPROVED.value
                            if stored_verdict == "approve"
                            else TaskStatus.CHANGES_REQUESTED.value
                        )
                    ),
                }
            current_attempt = str(task["current_attempt_id"] or "")
            if current_attempt != attempt_id:
                raise Conflict(
                    f"attempt {attempt_id} is not the current attempt for {task_id}"
                    f" (current: {current_attempt or 'none'})",
                    code="review.attempt_not_current",
                )
            status = TaskStatus(str(task["status"]))
            if status is not TaskStatus.AWAITING_REVIEW:
                raise Conflict(
                    f"{task_id} is {status.value}; review needs awaiting_review",
                    code="review.requires_verify_receipt",
                )
            if reviewer_kind == "harness" and not harness_allowed_in_group(
                conn,
                group_id=str(task["group_id"]),
                harness_id=reviewer_harness_id,
            ):
                raise Conflict(
                    f"reviewer {reviewer_harness_id} is not a member of this group",
                    code="review.not_in_group",
                )
            if verdict == "approve":
                self._assert_review_contract(conn, task=task, findings=findings)
            attempt = conn.execute(
                "SELECT owner FROM task_attempts WHERE attempt_id = ?", (attempt_id,)
            ).fetchone()
            if attempt is None:
                raise NotFound(f"unknown attempt: {attempt_id}")
            if reviewer_kind == "harness" and str(attempt["owner"]) == reviewer_harness_id:
                raise Conflict(
                    "a reviewer must not review its own attempt",
                    code="review.self_review_forbidden",
                )
            relation = self._assert_review_policy(
                conn,
                task=task,
                owner=str(attempt["owner"]),
                reviewer=reviewer_harness_id,
                reviewer_kind=reviewer_kind,
            )
            held = (
                conn.execute(
                    "SELECT * FROM reviews WHERE review_id = ? AND reviewer_harness_id = ?",
                    (review_id, reviewer_harness_id),
                ).fetchone()
                if review_id is not None
                else None
            )
            if require_lease and (held is None or str(held["status"]) != "claimed"):
                raise Conflict("a live review lease is required", code="review.lease_required")
            if (
                held is not None
                and str(held["status"]) == "claimed"
                and str(held["reviewed_commit"]) != reviewed_commit
            ):
                raise Conflict(
                    "reviewed commit differs from the claimed commit",
                    code="review.commit_mismatch",
                )
            if held is not None and held["status"] == "claimed":
                deadline = held["lease_until"]
                if deadline is not None and parse_iso(str(deadline)) <= datetime.now(UTC):
                    raise Conflict("the review lease has expired", code="review.lease_expired")

            # R10 §21's flow is claim-then-submit. ``review_claim`` already
            # created the row in status 'claimed', so submitting the verdict
            # completes that row rather than inserting a second one -- the
            # unique key (task, attempt, reviewer, revision) cannot tell a
            # claimed row awaiting its verdict from a finished review, so a
            # second insert would look like a duplicate revision.
            if existing is not None:
                review_id = str(existing["review_id"])
                conn.execute(
                    "UPDATE reviews SET status = 'completed', verdict = ?, findings_hash = ?,"
                    " findings_json = ?, reviewed_commit = ?, fencing_epoch = ?,"
                    " provider_confirmed_by = ?, provider_override_decision_id = ?"
                    " WHERE review_id = ?",
                    (
                        verdict,
                        _hash(findings),
                        _findings_json(findings),
                        reviewed_commit,
                        int(task["current_epoch"]),
                        relation["confirmed_by"],
                        relation["decision_id"],
                        review_id,
                    ),
                )
            else:
                review_id = review_id or f"rv-{uuid.uuid4().hex}"
                conn.execute(
                    "INSERT INTO reviews(review_id, task_id, attempt_id, reviewer_harness_id,"
                    " reviewer_provider, status, fencing_epoch, reviewed_commit, verdict,"
                    " findings_hash, findings_json, review_revision, created_seq,"
                    " provider_confirmed_by, provider_override_decision_id)"
                    " VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
                    (
                        review_id,
                        task_id,
                        attempt_id,
                        reviewer_harness_id,
                        _reviewer_provider(
                            conn,
                            reviewer_harness_id=reviewer_harness_id,
                            reviewer_kind=reviewer_kind,
                        ),
                        int(task["current_epoch"]),
                        reviewed_commit,
                        verdict,
                        _hash(findings),
                        _findings_json(findings),
                        review_revision,
                        relation["confirmed_by"],
                        relation["decision_id"],
                    ),
                )
            event = EventKind.APPROVE if verdict == "approve" else EventKind.REQUEST_CHANGES
            exhausted = False
            if event is EventKind.REQUEST_CHANGES:
                round_no = int(task["review_round"]) + 1
                # 返修轮次用完了：**不拒收这次评审**，也不假装还能再返修。
                #
                # 以前这里直接 409（`review.round_exhausted`），后果是评审方的结论
                # 根本落不下来 —— 平台把一个已经做出的判断挡在门外，还要求人自己
                # 去猜发生了什么。轮次是预算，用完了该做的是**停下来问人**：结论照
                # 记，任务转 escalated（R10 §10 的 `review_round_exhausted` 边），
                # 人从「需要你处理」里决定继续、换人还是收兵。
                exhausted = round_no > settings.max_review_rounds
                extra: dict[str, object] = {"review_round": round_no}
            else:
                extra = {"last_review_id": review_id}
            record = self.store.append(
                event_name=event.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type=reviewer_kind,
                actor_id=reviewer_harness_id,
                payload={
                    "review_id": review_id,
                    "reviewed_commit": reviewed_commit,
                    "review_revision": review_revision,
                    "findings_hash": _hash(findings),
                    # 同厂商审阅只在人开过通道时成立；把"谁开的"写进事件，
                    # 否则事后从事件流里看不出这次与跨厂商审阅的差别。
                    "provider_confirmed_by": relation["confirmed_by"],
                    "provider_override_decision_id": relation["decision_id"],
                },
                connection=conn,
            )
            # Anchor the review row to the event that completed it. The column
            # exists for exactly this and was never written, so "the latest
            # review for this task" had no defined order -- and the replay path
            # above returned ``completed_seq: null`` as its ``seq``.
            conn.execute(
                "UPDATE reviews SET completed_seq = ? WHERE review_id = ?",
                (record.seq, review_id),
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=status,
                event=event,
                expected_epoch=int(task["current_epoch"]),
                extra_sets=extra,
                state_seq=record.seq,
            )
            if exhausted:
                # 评审结论已经落库（上面），这里再做第二步：轮次用完 → 停线交给人。
                # 用规范里本来就有的 `review_round_exhausted` 边，不新造事件名。
                stop = self.store.append(
                    event_name=EventKind.REVIEW_ROUND_EXHAUSTED.value,
                    aggregate_type="task",
                    aggregate_id=task_id,
                    actor_type="scheduler",
                    actor_id="review-round-guard",
                    payload={
                        "review_id": review_id,
                        "review_round": int(extra["review_round"]),
                        "max_review_rounds": settings.max_review_rounds,
                    },
                    connection=conn,
                )
                apply_transition(
                    conn,
                    task_id=task_id,
                    current=TaskStatus.CHANGES_REQUESTED,
                    event=EventKind.REVIEW_ROUND_EXHAUSTED,
                    expected_epoch=int(task["current_epoch"]),
                    extra_sets={"waiting_since": _now()},
                    state_seq=stop.seq,
                )
            return {
                "review_id": review_id,
                "task_id": task_id,
                "verdict": verdict,
                "event": event.value,
                "seq": record.seq,
                # 轮次用完时把「下一步是人」说清楚，别让调用方以为还能再返修。
                "review_rounds_exhausted": exhausted,
                "next": (
                    "escalated"
                    if exhausted
                    else (
                        TaskStatus.APPROVED.value
                        if verdict == "approve"
                        else TaskStatus.CHANGES_REQUESTED.value
                    )
                ),
            }

    def start_task(
        self,
        *,
        task_id: str,
        attempt_id: str,
        fencing_epoch: int,
        group_short: str | None = None,
        worktrees: WorktreeManager | None = None,
    ) -> dict[str, object]:
        """``claimed -> in_progress``, provisioning the attempt worktree first.

        R10 §10 gates this edge on "worktree ready and lease valid". Until MVP-05
        this method only performed the transition, which is why the MVP-08 card
        called it scaffolding; now the worktree is actually created here, so the
        guard describes something real.

        ``group_short`` is a parameter rather than a lookup because the schema
        has no ``groups.group_short`` column (see the MVP-05 card's known
        issues); it defaults to the group id.
        """
        manager = worktrees or WorktreeManager(self.database, CanonicalRepo.from_settings())
        with self.database.transaction() as conn:
            guard = self._guard_owner(conn, task_id, attempt_id, fencing_epoch)
            if guard.status is not TaskStatus.CLAIMED:
                raise Conflict(f"{task_id} is {guard.status.value}; start needs claimed")
            task = conn.execute(
                "SELECT group_id, base_commit FROM tasks WHERE task_id = ?", (task_id,)
            ).fetchone()
            base_commit = task["base_commit"] or self._integration_head(conn, task_id)

        worktree = manager.provision(
            task_id=task_id,
            attempt_id=attempt_id,
            group_short=group_short or str(task["group_id"]),
            harness=guard.owner or "unknown",
            base_commit=base_commit or self.repo_head(manager),
        )

        with self.database.transaction() as conn:
            record = self.store.append(
                event_name=EventKind.START.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=guard.owner or "",
                payload={
                    "attempt_id": attempt_id,
                    "branch": worktree.branch,
                    "workspace_id": worktree.workspace_id,
                },
                connection=conn,
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=guard.status,
                event=EventKind.START,
                expected_epoch=fencing_epoch,
                state_seq=record.seq,
            )
            conn.execute(
                "UPDATE task_attempts SET status = ? WHERE attempt_id = ?",
                (TaskStatus.IN_PROGRESS.value, attempt_id),
            )
            return {
                "task_id": task_id,
                "attempt_id": attempt_id,
                "seq": record.seq,
                "branch": worktree.branch,
                "workspace_id": worktree.workspace_id,
                "worktree_path": str(worktree.path),
            }

    @staticmethod
    def repo_head(manager: WorktreeManager) -> str:
        """The canonical integration HEAD, used when a task froze no base."""
        head = manager.repo.ref_commit(manager.repo.integration_ref)
        if head is None:
            raise Conflict("the canonical repository has no integration HEAD")
        return head

    def declare_differential_not_applicable(
        self,
        *,
        task_id: str,
        attempt_id: str,
        fencing_epoch: int,
        reason: str,
        static_evidence: list[str],
    ) -> dict[str, object]:
        """R10 §16 step 5 / §10: ``verifying -> awaiting_human``.

        A pure refactor, doc-only or deletion task may declare that a baseline
        differential does not apply, but it must carry a reason and static
        evidence and it goes to a human. This is the forward edge R10-fix-03
        added; :meth:`resume_after_differential_review` is its reverse.
        """
        if not reason.strip():
            raise InvalidInput("differential: not_applicable requires a reason")
        if not static_evidence:
            raise InvalidInput("differential: not_applicable requires static evidence")
        with self.database.transaction() as conn:
            task = conn.execute(
                "SELECT status, current_epoch FROM tasks WHERE task_id = ?", (task_id,)
            ).fetchone()
            if task is None:
                raise NotFound(f"unknown task: {task_id}")
            status = TaskStatus(str(task["status"]))
            if status is not TaskStatus.VERIFYING:
                raise Conflict(f"{task_id} is {status.value}; need verifying")
            if fencing_epoch != int(task["current_epoch"]):
                raise Conflict("fencing epoch is stale", code="fencing.epoch_stale")
            record = self.store.append(
                event_name=EventKind.DIFFERENTIAL_NOT_APPLICABLE.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="harness",
                actor_id=attempt_id,
                payload={"reason": reason, "static_evidence": list(static_evidence)},
                connection=conn,
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=status,
                event=EventKind.DIFFERENTIAL_NOT_APPLICABLE,
                expected_epoch=fencing_epoch,
                state_seq=record.seq,
            )
            return {"task_id": task_id, "event": record.event_name, "seq": record.seq}

    def resume_after_differential_review(
        self, *, task_id: str, decided_by: str
    ) -> dict[str, object]:
        """``awaiting_human -> verifying`` once a human confirmed the declaration.

        Without this edge an ``awaiting_human`` task has no way back into
        verification, and the declaration becomes a dead end.
        """
        with self.database.transaction() as conn:
            task = conn.execute(
                "SELECT status, current_epoch FROM tasks WHERE task_id = ?", (task_id,)
            ).fetchone()
            if task is None:
                raise NotFound(f"unknown task: {task_id}")
            status = TaskStatus(str(task["status"]))
            if status is not TaskStatus.AWAITING_HUMAN:
                raise Conflict(f"{task_id} is {status.value}; need awaiting_human")
            record = self.store.append(
                event_name=EventKind.HUMAN_RESUME_VERIFY_NOT_APPLICABLE.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="human",
                actor_id=decided_by,
                payload={"decision": "confirmed differential:not_applicable"},
                connection=conn,
            )
            apply_transition(
                conn,
                task_id=task_id,
                current=status,
                event=EventKind.HUMAN_RESUME_VERIFY_NOT_APPLICABLE,
                expected_epoch=int(task["current_epoch"]),
                state_seq=record.seq,
            )
            return {"task_id": task_id, "event": record.event_name, "seq": record.seq}

    # -------------------------------------------------------------- messages

    def post_message(
        self,
        *,
        group_id: str,
        author_kind: str,
        author_id: str,
        body: str,
        mentions: list[str],
        task_id: str | None = None,
        refs: list[str] | None = None,
        direct: bool = False,
    ) -> dict[str, object]:
        if not body.strip():
            raise InvalidInput("body must not be empty")
        blocked = scan_for_block(body, surface="message")
        if blocked is not None:
            scan_id, scan_findings = blocked
            seq = self._record_secret_scan_blocked(
                surface="message",
                scan_id=scan_id,
                findings=scan_findings,
                aggregate_type="group",
                aggregate_id=group_id,
                actor_type=author_kind or "unknown",
                actor_id=author_id or "unknown",
                task_id=task_id,
            )
            raise SecretScanBlocked(
                code=MESSAGE_CODE,
                scan_id=scan_id,
                rule_name=scan_findings[0].rule_name,
                event_seq=seq,
            )
        normalised_refs = _normalise_refs(refs)
        if direct:
            # 定向消息（R10 §19）：收件人就是 mentions 里的那些窗口，但这条消息
            # 只能被发送方与收件方看到。“定向”这个词自己就是签名，不新增事件名。
            if not mentions:
                raise InvalidInput("direct message needs at least one recipient")
            normalised_refs = _normalise_refs([*normalised_refs, DIRECT_REF])
        with self.database.transaction() as conn:
            group = conn.execute("SELECT 1 FROM groups WHERE group_id = ?", (group_id,)).fetchone()
            if group is None:
                raise NotFound(f"unknown group: {group_id}")
            if task_id is not None:
                task = conn.execute("SELECT 1 FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
                if task is None:
                    raise NotFound(f"unknown task: {task_id}")
            # Messages share the global seq space with task_events (R10 §15/§19,
            # MVP-08 prep openapi): one ordering authority for read_context.
            seq = next_global_seq(conn)
            message_id = f"msg-{uuid.uuid4().hex}"
            conn.execute(
                "INSERT INTO task_messages(message_id, group_id, task_id, sender_type,"
                " sender_id, body, created_seq, created_at, refs)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    message_id,
                    group_id,
                    task_id,
                    author_kind,
                    author_id,
                    body,
                    seq,
                    _now(),
                    _canonical(normalised_refs),
                ),
            )
            for recipient in mentions:
                conn.execute(
                    "INSERT INTO message_deliveries(delivery_id, message_id, recipient_id,"
                    " status) VALUES (?, ?, ?, 'pending')",
                    (f"dl-{uuid.uuid4().hex}", message_id, recipient),
                )
        return {
            "message_id": message_id,
            "group_id": group_id,
            "task_id": task_id,
            "seq": seq,
            "mentions": list(mentions),
            "refs": normalised_refs,
        }

    def list_messages(
        self,
        group_id: str,
        *,
        since_seq: int = 0,
        limit: int = 100,
        viewer: str | None = None,
    ) -> list[dict]:
        # 可见性必须在 SQL 里过滤，不能先 LIMIT 再在 Python 里筛：否则定向
        # 消息会占掉页额，甚至一整页全被滤掉，`next_seq` 停在原地导致调用方
        # 游标卡死。口径不变（R10 §19）：非 direct 对整群可见；direct 只见
        # 发送方与收件方（viewer 为空则一条都看不到）。
        if viewer:
            visibility = (
                " AND (NOT EXISTS (SELECT 1 FROM json_each(task_messages.refs)"
                "                  WHERE value = ?)"
                "      OR sender_id = ?"
                "      OR EXISTS (SELECT 1 FROM message_deliveries d"
                "                 WHERE d.message_id = task_messages.message_id"
                "                   AND d.recipient_id = ?))"
            )
            visibility_args: tuple[object, ...] = (DIRECT_REF, viewer, viewer)
        else:
            visibility = (
                " AND NOT EXISTS (SELECT 1 FROM json_each(task_messages.refs)"
                "                 WHERE value = ?)"
            )
            visibility_args = (DIRECT_REF,)
        rows = self.database.read(
            "SELECT * FROM task_messages WHERE group_id = ? AND created_seq > ?"
            + visibility
            + " ORDER BY created_seq ASC LIMIT ?",
            (group_id, since_seq, *visibility_args, limit),
        )
        messages = [dict(row) for row in rows]
        messages = [m for m in messages if self._message_visible_to(m, viewer)]
        for message in messages:
            # refs is a JSON TEXT column (004); the wire contract wants an array,
            # and pre-004 rows default to '[]', never null.
            message["refs"] = json.loads(str(message["refs"]))
        # 收件人（R10 §19 的投递记录）：读面要带上它。
        #
        # 没有它，**两个私聊线程分不开**：发给助手的定向消息与助手回我的消息
        # 都只带 direct 签名，界面按「有没有 direct」挑，就把它俩和与管理员的
        # 私聊混成一锅（2026-10-29 的真实演练就是这样：管理员的回话和助手的
        # 回答出现在同一条线程里）。收件人是平台已经记下的事实，读出来即可。
        recipients: dict[str, list[str]] = {}
        ids = [str(m["message_id"]) for m in messages if m.get("message_id")]
        if ids:
            placeholders = ",".join("?" for _ in ids)
            for row in self.database.read(
                "SELECT message_id, recipient_id FROM message_deliveries"
                f" WHERE message_id IN ({placeholders})",
                tuple(ids),
            ):
                recipients.setdefault(str(row["message_id"]), []).append(str(row["recipient_id"]))
        for message in messages:
            message["recipients"] = recipients.get(str(message["message_id"]), [])
        return messages

    def _message_visible_to(self, message: dict[str, object], viewer: str | None) -> bool:
        """定向消息只能被发送方与收件方看到（R10 §19）。

        普通群消息对整群可见；带 direct 签名的那条只对两端可见。
        收件人从 message_deliveries 取（与 mention 同一套投递记录）。
        """
        try:
            refs = json.loads(str(message.get("refs") or "[]"))
        except (TypeError, ValueError):
            refs = []
        if DIRECT_REF not in refs:
            return True
        if not viewer:
            return False
        if str(message.get("sender_id") or "") == str(viewer):
            return True
        rows = self.database.read(
            "SELECT recipient_id FROM message_deliveries WHERE message_id = ?",
            (message.get("message_id"),),
        )
        return any(str(row["recipient_id"]) == str(viewer) for row in rows)

    # ----------------------------------------------------------------- reads

    def _add_task_title(self, task: dict[str, object]) -> dict[str, object]:
        """Project the human-facing title stored in the immutable plan snapshot.

        Task state is deliberately kept separate from plan content, but read
        consumers still need a stable label to distinguish tasks in a queue.
        """
        snapshot_id = task.get("plan_snapshot_id")
        if not snapshot_id:
            return task
        rows = self.database.read(
            "SELECT content_json FROM plan_snapshots WHERE snapshot_id = ?",
            (str(snapshot_id),),
        )
        if not rows:
            return task
        try:
            snapshot = json.loads(str(rows[0]["content_json"]))
        except (TypeError, ValueError, KeyError):
            return task
        specs = snapshot.get("tasks", []) if isinstance(snapshot, dict) else []
        spec = next(
            (
                item
                for item in specs
                if isinstance(item, dict) and item.get("id") == task.get("task_id")
            ),
            None,
        )
        if isinstance(spec, dict) and isinstance(spec.get("title"), str) and spec["title"].strip():
            task["title"] = spec["title"]
        # The lineage: which task this one takes over.  It lives in the
        # snapshot (the task's immutable contract), so it is read here rather
        # than guessed from a message.
        if isinstance(spec, dict):
            supersedes = spec.get("supersedes")
            if isinstance(supersedes, str) and supersedes.strip():
                task["supersedes"] = supersedes
        return task

    def get_task(self, task_id: str) -> dict[str, object]:
        rows = self.database.read("SELECT * FROM tasks WHERE task_id = ?", (task_id,))
        if not rows:
            raise NotFound(f"unknown task: {task_id}")
        task = self._add_task_title(dict(rows[0]))
        # 规格（工单/验收/路径）也在快照里：**人审核方案要看的正是这段**，
        # 只给标题等于让人拿着标题去审。
        spec = self._specs_for([task]).get(task_id)
        if spec is not None:
            task["spec"] = spec
        return task

    def _specs_for(self, tasks: list[dict]) -> dict[str, dict]:
        """The task specs, read in **one** query (same shape as the titles)."""
        snapshot_ids = {
            str(task.get("plan_snapshot_id")) for task in tasks if task.get("plan_snapshot_id")
        }
        if not snapshot_ids:
            return {}
        placeholders = ",".join("?" for _ in snapshot_ids)
        rows = self.database.read(
            f"SELECT snapshot_id, content_json FROM plan_snapshots"
            f" WHERE snapshot_id IN ({placeholders})",
            tuple(sorted(snapshot_ids)),
        )
        specs: dict[str, dict] = {}
        for row in rows:
            try:
                snapshot = json.loads(str(row["content_json"]))
            except ValueError:
                continue
            for item in snapshot.get("tasks", ()) or ():
                if isinstance(item, dict) and item.get("id"):
                    specs[str(item["id"])] = item
        return specs

    def diff_for_task(
        self,
        task_id: str,
        *,
        attempt_id: str | None = None,
        include_patch: bool = False,
        repo: CanonicalRepo | None = None,
        patch_max_bytes: int = PATCH_LIMIT_BYTES,
    ) -> dict[str, object]:
        """The task thread's diff reading (diff-message card; Buzz kind:40008).

        Read-only: the diff is computed from the canonical object store on
        demand. ``available: False`` with a reason is the honest answer for a
        task whose attempt has not published (or whose commits are gone) --
        never an invented empty diff. The patch rides only on request and is
        byte-bounded with an explicit ``truncated`` flag.
        """
        if not self.database.read("SELECT 1 FROM tasks WHERE task_id = ?", (task_id,)):
            raise NotFound(f"unknown task: {task_id}")
        attempt = self._diff_attempt(task_id, attempt_id=attempt_id)
        result: dict[str, object] = {
            "task_id": task_id,
            "attempt_id": attempt_id,
            "available": False,
            "reason": None,
            "base_commit": None,
            "head_commit": None,
            "branch": None,
            "files": [],
            "files_changed": 0,
            "insertions": 0,
            "deletions": 0,
            "patch": None,
            "truncated": False,
        }
        if attempt is None:
            result["reason"] = (
                "no attempt has published a commit"
                if attempt_id is None
                else "attempt has not published a commit"
            )
            return result
        base = attempt["base_commit"]
        head = attempt["head_commit"]
        result["attempt_id"] = str(attempt["attempt_id"])
        if head is None:
            result["reason"] = "attempt has not published a commit"
            return result
        if base is None:
            result["reason"] = "attempt has no frozen base commit"
            return result
        result["base_commit"] = str(base)
        result["head_commit"] = str(head)
        branch = self.database.read(
            "SELECT branch FROM workspaces WHERE attempt_id = ? ORDER BY rowid DESC LIMIT 1",
            (str(attempt["attempt_id"]),),
        )
        if branch:
            result["branch"] = str(branch[0]["branch"])
        canonical = repo if repo is not None else CanonicalRepo.from_settings()
        if not canonical.is_initialized():
            # 一个打不开的正式仓库不是"提交不在库里"——那句话自称知道提交的去向。
            # 这里连问都没问成，老实说"仓库没就位"，读者按"没有改动"对待，不 500。
            result["reason"] = "canonical repository is not initialized"
            return result
        if not canonical.has_object(str(base)) or not canonical.has_object(str(head)):
            result["reason"] = "commits are not in the canonical repository"
            return result
        result.update(
            compute_task_diff(
                canonical,
                base_commit=str(base),
                head_commit=str(head),
                include_patch=include_patch,
                patch_max_bytes=patch_max_bytes,
            )
        )
        result["available"] = True
        return result

    def _diff_attempt(self, task_id: str, *, attempt_id: str | None) -> dict | None:
        """The attempt a diff is asked for: named, or the best published one.

        Default resolution prefers the task's current attempt when it has
        published a commit, else the newest attempt that did -- the thread
        should keep showing the last real work after a merge.
        """
        if attempt_id is not None:
            rows = self.database.read(
                "SELECT * FROM task_attempts WHERE attempt_id = ? AND task_id = ?",
                (attempt_id, task_id),
            )
            if not rows:
                raise NotFound(f"unknown attempt: {attempt_id} for task {task_id}")
            return dict(rows[0])
        rows = self.database.read(
            "SELECT * FROM task_attempts WHERE task_id = ? AND head_commit IS NOT NULL"
            " ORDER BY (attempt_id = (SELECT current_attempt_id FROM tasks WHERE task_id = ?))"
            " DESC, attempt_no DESC LIMIT 1",
            (task_id, task_id),
        )
        return None if not rows else dict(rows[0])

    def list_tasks(self, group_id: str, *, status: str | None = None) -> list[dict]:
        # owner 是当前租约持有者，提交交付时会清空；executor 是实际做过当前/
        # 最近一轮的人，必须另取，不能把释放租约误报成“没有执行者”。
        projection = (
            "SELECT tasks.*, (SELECT ta.owner FROM task_attempts ta"
            " WHERE ta.task_id = tasks.task_id"
            " ORDER BY ta.attempt_no DESC LIMIT 1) AS executor,"
            # 黑板「已做多久」：**当前还没释放**的那次领取。任务一旦交出去
            # （提交/放弃/释放）claim 就带上 released_at，这里回 NULL，页面显示
            # 「—」——历史任务没有可算的计时起点，不能拿 0 分钟冒充。
            " (SELECT tc.claimed_at FROM task_claims tc"
            " WHERE tc.task_id = tasks.task_id AND tc.released_at IS NULL"
            " ORDER BY tc.claimed_at DESC LIMIT 1) AS claimed_at FROM tasks"
        )
        if status is None:
            rows = self.database.read(
                projection + " WHERE group_id = ? ORDER BY task_id", (group_id,)
            )
        else:
            rows = self.database.read(
                projection + " WHERE group_id = ? AND status = ? ORDER BY task_id",
                (group_id, status),
            )
        tasks = [dict(row) for row in rows]
        titles = self._titles_for(tasks)
        failures = self._last_failures(tasks)
        for task in tasks:
            fields = titles.get(str(task.get("task_id")))
            if fields:
                title = fields.get("title")
                if title:
                    task["title"] = title
                supersedes = fields.get("supersedes")
                if supersedes:
                    task["supersedes"] = supersedes
                # 项目归属走独立一格：标题是人的字，平台不往里塞东西。
                project_label = fields.get("project_label")
                if project_label:
                    task["project_label"] = project_label
                if fields.get("exclusive_paths"):
                    task["exclusive_paths"] = list(fields["exclusive_paths"])
            # Why the task fell over.  The office's「失败与接手」panel has to
            # say *why*, not just "abandoned": the reason is the last
            # abandon/release event, read in one query for the whole list.
            failure = failures.get(str(task.get("task_id")))
            if failure:
                task["last_failure"] = failure
        return tasks

    def group_stats(self, group_id: str) -> dict:
        """Per-harness facts for the capability report (read-only).

        Everything here comes from the write path's own records, not from a
        page's sampling: ``submit_result`` (actor = the owner who handed it
        in), ``request_changes`` (the review row names the attempt whose owner
        has to redo it), ``abandon``, ``task_claims`` (duration), and
        ``task_attempts`` (attempt rounds for the first-pass rate). A group
        with no tasks returns empty lists and zero totals -- never an error.
        """

        def rows(sql: str, params: tuple = ()) -> list[dict]:
            return [dict(row) for row in self.database.read(sql, params)]

        members: dict[str, dict] = {}

        def member(harness_id: str) -> dict:
            entry = members.get(harness_id)
            if entry is None:
                entry = members[harness_id] = {
                    "harness_id": harness_id,
                    "submissions": 0,
                    "reworks": 0,
                    "abandons": 0,
                    "merged": 0,
                    "first_pass": 0,
                    "durations": [],
                }
            return entry

        # 谁在这个群里出现过：做过某一轮的人，或交过/放弃过活的人。
        for row in rows(
            "SELECT DISTINCT ta.owner AS harness_id FROM task_attempts ta"
            " JOIN tasks t ON t.task_id = ta.task_id"
            " WHERE t.group_id = ? AND ta.owner IS NOT NULL AND ta.owner <> ''",
            (group_id,),
        ):
            member(str(row["harness_id"]))

        for row in rows(
            "SELECT e.actor_id AS harness_id, COUNT(*) AS n FROM task_events e"
            " JOIN tasks t ON t.task_id = e.aggregate_id"
            " WHERE t.group_id = ? AND e.event_name = 'submit_result'"
            " AND e.actor_id <> '' GROUP BY e.actor_id",
            (group_id,),
        ):
            member(str(row["harness_id"]))["submissions"] = int(row["n"])

        # 返工归属看**被退的那一轮是谁做的**：事件里的 actor 是评审方，拿它当
        # 「返工数」会把账记到评审人头上。reviews.attempt_id → task_attempts.owner
        # 才是要重做的人。
        for row in rows(
            "SELECT ta.owner AS harness_id, COUNT(*) AS n FROM task_events e"
            " JOIN tasks t ON t.task_id = e.aggregate_id"
            " JOIN reviews r ON r.review_id = json_extract(e.payload_json, '$.review_id')"
            " JOIN task_attempts ta ON ta.attempt_id = r.attempt_id"
            " WHERE t.group_id = ? AND e.event_name = 'request_changes'"
            " AND ta.owner IS NOT NULL AND ta.owner <> '' GROUP BY ta.owner",
            (group_id,),
        ):
            member(str(row["harness_id"]))["reworks"] = int(row["n"])

        for row in rows(
            "SELECT e.actor_id AS harness_id, COUNT(*) AS n FROM task_events e"
            " JOIN tasks t ON t.task_id = e.aggregate_id"
            " WHERE t.group_id = ? AND e.event_name = 'abandon'"
            " AND e.actor_id <> '' GROUP BY e.actor_id",
            (group_id,),
        ):
            member(str(row["harness_id"]))["abandons"] = int(row["n"])

        # 一次过：合入的活里第一轮就成的比例。轮次取 attempts 上的 attempt_no。
        for row in rows(
            "SELECT ta.owner AS harness_id, COUNT(*) AS merged,"
            " SUM(CASE WHEN ta.attempt_no = 1 THEN 1 ELSE 0 END) AS first_pass"
            " FROM tasks t JOIN task_attempts ta ON ta.attempt_id = t.current_attempt_id"
            " WHERE t.group_id = ? AND t.status = 'merged'"
            " AND ta.owner IS NOT NULL AND ta.owner <> '' GROUP BY ta.owner",
            (group_id,),
        ):
            entry = member(str(row["harness_id"]))
            entry["merged"] = int(row["merged"] or 0)
            entry["first_pass"] = int(row["first_pass"] or 0)

        # 耗时：一次领取从拿到到交出去。还没释放的 claim 不算（人还在做）。
        for row in rows(
            "SELECT ta.owner AS harness_id,"
            " (julianday(c.released_at) - julianday(c.claimed_at)) * 86400.0 AS seconds"
            " FROM task_claims c JOIN tasks t ON t.task_id = c.task_id"
            " JOIN task_attempts ta ON ta.attempt_id = c.attempt_id"
            " WHERE t.group_id = ? AND c.released_at IS NOT NULL"
            " AND c.claimed_at IS NOT NULL"
            " AND ta.owner IS NOT NULL AND ta.owner <> ''",
            (group_id,),
        ):
            member(str(row["harness_id"]))["durations"].append(float(row["seconds"]))

        totals = {
            "submissions": 0,
            "reworks": 0,
            "abandons": 0,
            "merged": 0,
            "first_pass": 0,
        }
        out: list[dict] = []
        for entry in members.values():
            durations = sorted(entry.pop("durations"))
            if durations:
                middle = len(durations) // 2
                median = (
                    durations[middle]
                    if len(durations) % 2
                    else (durations[middle - 1] + durations[middle]) / 2
                )
            else:
                median = None
            merged = entry["merged"]
            entry["first_pass_rate"] = entry["first_pass"] / merged if merged else None
            entry["median_duration_seconds"] = None if median is None else round(median, 1)
            for key in totals:
                totals[key] += int(entry[key])
            out.append(entry)
        out.sort(key=lambda item: (-item["submissions"], item["harness_id"]))
        return {"group_id": group_id, "harnesses": out, "totals": totals}

    def group_roster(self, group_id: str) -> dict:
        """The windows in this group, with what each one is doing right now.

        One place answers "who else is in this group, are they alive, and
        what are they working on".  The facts come from where they already
        live: the task ledger (who holds what), the harness registry (the
        registered name), and the presence table (is the process still up).

        The roster is a **read**: it grants nothing and decides nothing.
        Members are the windows that actually appear in this group's ledger
        (an owner, an assignee, an executor) -- a registry entry that never
        touched this group is not a member of it.
        """
        from app.adapter.presence import presence_snapshot

        tasks = self.list_tasks(group_id)
        registry = {
            str(row.get("harness_id") or ""): dict(row)
            # 连删掉的窗口一起取：它在本群干过活，名字还得叫得出来
            # （它只是不再在名册里 —— 那是另一件事）。
            for row in HarnessRegistry(self.database).listing(include_removed=True)
        }
        presence = presence_snapshot(self.database)

        members: dict[str, dict] = {}
        for task in tasks:
            owners = [str(task.get("owner") or ""), str(task.get("executor") or "")]
            try:
                assigned = json.loads(str(task.get("assigned_harness_ids_json") or "[]"))
            except ValueError:
                assigned = []
            owners.extend(str(item) for item in assigned if item)
            for harness_id in owners:
                if not harness_id:
                    continue
                entry = members.setdefault(
                    harness_id,
                    {
                        "harness_id": harness_id,
                        "name": harness_id,
                        "provider": None,
                        "is_admin": False,
                        "removed": False,
                        "live": False,
                        "last_seen_at": None,
                        "running_tasks": 0,
                        "current_task": None,
                        "last_task_status": None,
                        "last_task_title": None,
                    },
                )
                if str(task.get("owner") or "") == harness_id:
                    entry["current_task"] = {
                        "task_id": str(task.get("task_id") or ""),
                        "title": str(task.get("title") or ""),
                        "status": str(task.get("status") or ""),
                    }

        for harness_id, entry in members.items():
            registered = registry.get(harness_id)
            if registered:
                entry["name"] = str(registered.get("name") or harness_id)
                entry["removed"] = bool(registered.get("removed"))
                entry["provider"] = registered.get("provider")
                entry["is_admin"] = bool(registered.get("is_admin"))
                entry["running_tasks"] = int(registered.get("running_tasks") or 0)
            here = presence.get(harness_id) or {}
            entry["live"] = bool(here.get("live"))
            entry["last_seen_at"] = here.get("seen_at")
            if entry.get("current_task"):
                entry["last_task_status"] = entry["current_task"]["status"]
                entry["last_task_title"] = entry["current_task"]["title"]

        # A window that released its last task still has a history worth
        # showing ("it finished X"), so the newest task it touched is kept.
        for harness_id, entry in members.items():
            if entry.get("current_task"):
                continue
            recent = [
                task
                for task in tasks
                if str(task.get("executor") or "") == harness_id
                or str(task.get("owner") or "") == harness_id
            ]
            if recent:
                newest = max(recent, key=lambda task: str(task.get("updated_at") or ""))
                entry["last_task_status"] = str(newest.get("status") or "")
                entry["last_task_title"] = str(newest.get("title") or "")

        # 管理员是**角色**，不是"干过活的窗口"：它可能一条活都没领过
        # （刚上线、或这一轮还没派活给它），但群里问它的话就是发给它。所以
        # 名册里必须带上它 —— 否则"本群的管理员是谁"永远答不出来。
        admin_subjects = sorted(getattr(settings, "admin_subjects", ()) or ())
        for harness_id in admin_subjects:
            entry = members.get(harness_id)
            if entry is None:
                registered = registry.get(harness_id) or {}
                members[harness_id] = {
                    "harness_id": harness_id,
                    "name": str(registered.get("name") or harness_id),
                    "provider": registered.get("provider"),
                    "is_admin": True,
                    "live": bool((presence.get(harness_id) or {}).get("live")),
                    "last_seen_at": (presence.get(harness_id) or {}).get("seen_at"),
                    "running_tasks": int(registered.get("running_tasks") or 0),
                    "current_task": None,
                    "last_task_status": None,
                    "last_task_title": None,
                }
                continue
            entry["is_admin"] = True

        rows = [members[key] for key in sorted(members)]
        return {
            "group_id": group_id,
            "members": rows,
            "member_count": len(rows),
            "live_count": sum(1 for row in rows if row["live"]),
            "admin_harness_ids": sorted(row["harness_id"] for row in rows if row["is_admin"]),
        }

    def _last_failures(self, tasks: list[dict]) -> dict[str, dict]:
        """The newest failure/abandon reason per task, in one query."""
        ids = [str(task.get("task_id")) for task in tasks if task.get("task_id")]
        if not ids:
            return {}
        placeholders = ",".join("?" for _ in ids)
        rows = self.database.read(
            "SELECT aggregate_id, payload_json, created_at FROM task_events"
            f" WHERE event_name IN ('abandon', 'release')"
            f" AND aggregate_id IN ({placeholders}) ORDER BY seq DESC",
            tuple(ids),
        )
        out: dict[str, dict] = {}
        for row in rows:
            key = str(row["aggregate_id"])
            if key in out:
                continue
            try:
                payload = json.loads(str(row["payload_json"] or "{}"))
            except ValueError:
                payload = {}
            reason = str(payload.get("reason") or "") if isinstance(payload, dict) else ""
            out[key] = {"reason": reason, "at": str(row["created_at"] or "")}
        return out

    def _titles_for(self, tasks: list[dict]) -> dict[str, dict[str, str | None]]:
        """Titles (and lineage) for many tasks, read in **one** query.

        Reading them one by one cost one database connection per task (the
        read helper opens a connection per query), so a group of 44 tasks spent
        ~350 ms in the title projection alone -- and the office polls this list
        every few seconds. One query for every snapshot in play, then a dict.

        The **lineage** (``supersedes``) comes from the same snapshot and the
        same query: the snapshot is the task's immutable contract, and "this
        task takes over that one" is part of that contract -- so the office
        can show where a task came from without reading a second source.
        """
        snapshot_ids = {
            str(task.get("plan_snapshot_id")) for task in tasks if task.get("plan_snapshot_id")
        }
        if not snapshot_ids:
            return {}
        placeholders = ",".join("?" for _ in snapshot_ids)
        rows = self.database.read(
            f"SELECT snapshot_id, content_json FROM plan_snapshots"
            f" WHERE snapshot_id IN ({placeholders})",
            tuple(sorted(snapshot_ids)),
        )
        titles: dict[str, dict[str, object]] = {}
        for row in rows:
            try:
                snapshot = json.loads(str(row["content_json"]))
            except (TypeError, ValueError, KeyError):
                continue
            specs = snapshot.get("tasks", []) if isinstance(snapshot, dict) else []
            for spec in specs:
                if not isinstance(spec, dict):
                    continue
                task_id = spec.get("id")
                title = spec.get("title")
                if (
                    task_id
                    and isinstance(title, str)
                    and title.strip()
                    and str(task_id) not in titles
                ):
                    supersedes = spec.get("supersedes")
                    # 项目归属（人给的字，平台原样带回）。以前它藏在标题前缀里，
                    # 现在单独一格：办公室先读这一格，读不到才回退到老前缀。
                    project_label = spec.get("project_label")
                    titles[str(task_id)] = {
                        "title": title,
                        "supersedes": (
                            str(supersedes)
                            if isinstance(supersedes, str) and supersedes.strip()
                            else None
                        ),
                        "project_label": (
                            str(project_label).strip()
                            if isinstance(project_label, str) and project_label.strip()
                            else None
                        ),
                        "exclusive_paths": (
                            [str(path) for path in spec.get("exclusive_paths") or []]
                            if isinstance(spec.get("exclusive_paths"), list)
                            else []
                        ),
                    }
        return titles

    def list_projects(self, *, include_trashed: bool = False) -> list[dict]:
        """Every project, oldest first -- the frontend rail's top level.

        `include_trashed` 把回收站里的也带出来（带 `trashed_at`，界面自己算还剩几天）。
        默认不带：一个已经在回收站里的项目不该出现在"继续干活"的列表里。
        """
        columns = "project_id, name, created_at, trashed_at"
        rows = (
            self.database.read(f"SELECT {columns} FROM projects ORDER BY created_at, project_id")
            if include_trashed
            else self.database.read(
                f"SELECT {columns} FROM projects WHERE trashed_at IS NULL"
                " ORDER BY created_at, project_id"
            )
        )
        # 项目大厅以这里为事实源：每个项目带上它自己的群 id 与持久化成员，
        # 零任务的新项目也能被列出、被打开、成员不随浏览器缓存丢失。
        group_rows = self.database.read(
            "SELECT group_id, project_id FROM groups ORDER BY created_at, group_id"
        )
        groups_by_project: dict[str, list[str]] = {}
        for row in group_rows:
            groups_by_project.setdefault(str(row["project_id"]), []).append(str(row["group_id"]))
        member_rows = self.database.read(
            "SELECT group_id, harness_id FROM group_members ORDER BY harness_id"
        )
        hidden = _hidden_member_ids()
        members_by_group: dict[str, list[str]] = {}
        for row in member_rows:
            harness_id = str(row["harness_id"])
            if harness_id in hidden:
                continue
            members_by_group.setdefault(str(row["group_id"]), []).append(harness_id)
        result: list[dict] = []
        for row in rows:
            item = dict(row)
            group_ids = groups_by_project.get(str(item["project_id"]), [])
            merged: list[str] = []
            for group_id in group_ids:
                for harness_id in members_by_group.get(group_id, []):
                    if harness_id not in merged:
                        merged.append(harness_id)
            item["group_ids"] = group_ids
            item["group_id"] = group_ids[0] if group_ids else None
            item["members"] = sorted(merged)
            result.append(item)
        return result

    def rename_project(self, *, project_id: str, name: str) -> dict:
        """改名只改**给人看的那个名字**：id 不动，任务/群/事件/已合入的提交都不受影响。"""
        cleaned = str(name or "").strip()
        if not cleaned:
            raise InvalidInput("project name must not be empty")
        with self.database.transaction() as conn:
            row = conn.execute(
                "SELECT project_id FROM projects WHERE project_id = ?", (project_id,)
            ).fetchone()
            if row is None:
                raise NotFound(f"unknown project: {project_id}")
            conn.execute("UPDATE projects SET name = ? WHERE project_id = ?", (cleaned, project_id))
        return {"project_id": project_id, "name": cleaned}

    def trash_project(self, *, project_id: str) -> dict:
        """移除 = 进回收站，不是删除。

        为什么不是立刻删：一条项目背后有一堆已经发生过的事（任务、尝试、审核、合入）。
        点错一次就全没了，代价和收益完全不对等。所以先"从列表里拿走"，一周内可找回。
        """
        now = _now()
        with self.database.transaction() as conn:
            row = conn.execute(
                "SELECT trashed_at FROM projects WHERE project_id = ?", (project_id,)
            ).fetchone()
            if row is None:
                raise NotFound(f"unknown project: {project_id}")
            already = str(row["trashed_at"] or "")
            if not already:
                conn.execute(
                    "UPDATE projects SET trashed_at = ? WHERE project_id = ?", (now, project_id)
                )
        return {"project_id": project_id, "trashed_at": already or now}

    def restore_project(self, *, project_id: str) -> dict:
        """从回收站找回：只清那个时间戳，别的什么都没动过。"""
        with self.database.transaction() as conn:
            row = conn.execute(
                "SELECT trashed_at FROM projects WHERE project_id = ?", (project_id,)
            ).fetchone()
            if row is None:
                raise NotFound(f"unknown project: {project_id}")
            conn.execute(
                "UPDATE projects SET trashed_at = NULL WHERE project_id = ?", (project_id,)
            )
        return {"project_id": project_id, "restored": True}

    def list_groups(self, *, project_id: str | None = None) -> list[dict]:
        """Groups, optionally scoped to one project (frontend-rail read)."""
        if project_id is None:
            rows = self.database.read(
                "SELECT group_id, project_id, name, created_at FROM groups"
                " ORDER BY created_at, group_id"
            )
        else:
            rows = self.database.read(
                "SELECT group_id, project_id, name, created_at FROM groups"
                " WHERE project_id = ? ORDER BY created_at, group_id",
                (project_id,),
            )
        return [dict(row) for row in rows]

    def list_events(
        self, *, since_seq: int = 0, limit: int = 200, task_id: str | None = None
    ) -> list[EventRecord]:
        if task_id is None:
            events = list(self.store.iter_since(since_seq))
        else:
            events = [
                event for event in self.store.iter_since(since_seq) if event.aggregate_id == task_id
            ]
        return events[:limit]

    # --------------------------------------------------------------- helpers

    def _integration_head(self, conn: sqlite3.Connection, task_id: str) -> str | None:
        """The frozen integration commit recorded for this task's project."""
        row = conn.execute(
            "SELECT ih.integration_commit"
            "  FROM tasks t"
            "  JOIN groups g ON g.group_id = t.group_id"
            "  LEFT JOIN integration_health ih ON ih.project_id = g.project_id"
            " WHERE t.task_id = ?",
            (task_id,),
        ).fetchone()
        return None if row is None else row["integration_commit"]

    def _guard_owner(
        self, conn: sqlite3.Connection, task_id: str, attempt_id: str, fencing_epoch: int
    ):
        """Delegate to the single fencing entry point.

        Guard failures are deliberately not re-wrapped: ``errors._from_exception``
        maps each subclass to its own wire code, and collapsing them into a
        generic conflict would erase the difference between a stale epoch and a
        mismatched attempt.
        """
        return guarded_write(
            conn, task_id=task_id, fencing_epoch=fencing_epoch, attempt_id=attempt_id
        )


__all__ = [
    "Conflict",
    "InvalidInput",
    "NotFound",
    "PlanError",
    "PlanOutcome",
    "SchedulerService",
]
