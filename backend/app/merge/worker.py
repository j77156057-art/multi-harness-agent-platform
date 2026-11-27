"""Merge Worker: the only writer of the integration branch (R10 §21).

Two things this module is careful about:

* nothing is written to the integration branch until the gate passes. The gate
  runs first and every rejection happens before the first ``update-ref``, so a
  refused merge leaves no trace in the repository.
* a conflict is classified by *who can resolve it*, not by how it looks. A clash
  in files the task itself changed needs its owner (``merge_conflict_needs_owner``
  -> changes_requested); a clash in files it never touched is the integration
  moving under the branch, which the Merge Worker re-runs (``merge_conflict``
  -> approved). R10 §10 gives those two edges different ``next`` states, so a
  single "conflict" outcome would have to pick one and lose the distinction.

Revert recovery is deliberately mechanical: the tree assertion from §21 either
holds or the recovery is invalid and escalates, because "the revert did not
actually undo the merge" is not something a human should have to notice.
"""

from __future__ import annotations

import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.claim.transitions import apply_transition
from app.db.connection import Database
from app.events.store import EventStore
from app.git.repo import CanonicalRepo, GitError, run_git
from app.human.decisions import open_decision
from app.merge.gate import evaluate_merge_gate
from app.merge.outputs import insert_output_registrations, prepare_output_registrations
from app.spec import EventKind, TaskStatus
from app.verify.overlay import Overlay, OverlayError, OverlayManager
from app.verify.profile import VerifyPolicy, VerifyProfile
from app.verify.worker import CommandRunner, default_runner

HEALTH_GREEN = "green"
HEALTH_RED = "red"
HEALTH_RETESTING = "retesting"
HEALTH_ESCALATED = "escalated"


class MergeError(RuntimeError):
    """The merge could not be completed."""


#: 这台机器上 git 偶发写不了 ref（`fatal: couldn't set 'ORIG_HEAD'` /
#: `update_ref failed` / `cannot lock ref`）。与仓库好坏无关：隔一下再来就过。
#:
#: 判据只看「写 ref 失败」这一族，**不含**真正的合并冲突（那会带 unmerged 文件）。
_TRANSIENT_GIT_FAILURES = (
    "couldn't set",
    "update_ref failed",
    "cannot lock ref",
    "unable to write",
    "index.lock",
    "failed to write",
    "could not read from remote",
)


def _is_transient_git_failure(stderr: str) -> bool:
    text = (stderr or "").lower()
    return any(marker in text for marker in _TRANSIENT_GIT_FAILURES)


@dataclass(frozen=True, slots=True)
class MergeOutcome:
    status: str
    task_status: TaskStatus
    merge_commit: str | None
    event: str
    conflicts: tuple[str, ...] = ()
    revert_commit: str | None = None
    detail: str | None = None

    def as_json(self) -> dict[str, object]:
        return {
            "status": self.status,
            "task_status": self.task_status.value,
            "merge_commit": self.merge_commit,
            "revert_commit": self.revert_commit,
            "event": self.event,
            "conflicts": list(self.conflicts),
            "detail": self.detail,
        }


@dataclass(frozen=True, slots=True)
class HealthRecheck:
    """The result of re-running the integration profile at the canonical tip."""

    project_id: str
    status: str
    commit: str | None
    profile: str | None
    result: str
    detail: str | None = None
    applied: bool = False

    def as_json(self) -> dict[str, object]:
        return {
            "project_id": self.project_id,
            "status": self.status,
            "commit": self.commit,
            "profile": self.profile,
            "result": self.result,
            "detail": self.detail,
            "applied": self.applied,
        }


@dataclass(frozen=True, slots=True)
class IntegrationCheck:
    """One integration-check run: did it fail, and where did it run."""

    failure: str | None
    payload: dict[str, Any]


class MergeWorker:
    def __init__(
        self,
        database: Database,
        repo: CanonicalRepo,
        *,
        policy: VerifyPolicy | None = None,
        overlay_root: Path | None = None,
        runner: CommandRunner | None = None,
        policy_resolver: Callable[[Path], object] | None = None,
    ) -> None:
        self.database = database
        self.repo = repo
        self.policy = policy
        self.overlays = OverlayManager(repo, overlay_root)
        self.runner: CommandRunner = runner or default_runner
        self.store = EventStore(database)
        #: 用**目标工作树**重新解析 profile（见 ``RuntimePolicy.resolve_for_worktree``）。
        #: 传 None 时退回 ``policy``（单 profile 的旧路径，测试也在用）。
        self.policy_resolver = policy_resolver

    # ---------------------------------------------------------------- merge

    def merge(self, *, task_id: str, attempt_id: str, commit: str, branch: str) -> MergeOutcome:
        """一把锁 + 一次 CAS：两个合并不能同时从同一个 base 出发。

        锁是主防线（串行化，第二个人从第一个人写好的 base 出发）；CAS 是
        第二道防线（锁文件被绕过或被人手改 ref 时，update-ref 会拒绝而不是
        覆盖）。实测背景见 ``CanonicalRepo.merge_lock`` 的 docstring。
        """
        with self.repo.merge_lock():
            return self._merge_locked(
                task_id=task_id, attempt_id=attempt_id, commit=commit, branch=branch
            )

    def _merge_locked(
        self, *, task_id: str, attempt_id: str, commit: str, branch: str
    ) -> MergeOutcome:
        gate = evaluate_merge_gate(
            self.database,
            self.repo,
            task_id=task_id,
            attempt_id=attempt_id,
            commit=commit,
            branch=branch,
        )
        gate.raise_for_failures()  # nothing is written before this line

        self._transition(task_id, current=TaskStatus.APPROVED, event=EventKind.MERGE_START)
        integration = self.repo.ref_commit(self.repo.integration_ref)
        if integration is None:
            raise MergeError("canonical has no integration branch to merge into")

        try:
            overlay = self.overlays.create(commit=integration, job_id=f"merge-{task_id}")
        except OverlayError as exc:
            self._transition(task_id, current=TaskStatus.MERGING, event=EventKind.MERGE_CONFLICT)
            raise MergeError(f"could not prepare a merge tree: {exc}") from exc

        try:
            run_git("fetch", "--no-tags", str(self.repo.path), commit, cwd=overlay.path)
            merged = self._merge_with_retry(overlay, task_id=task_id, attempt_id=attempt_id)
            if merged.returncode != 0:
                # 重试用尽还是失败：先分清是**机器抖**还是**真冲突**。把 ref 写失败
                # 记成冲突是最坏的一种错 —— 任务被退回返工，人会以为交付物撞车了。
                if _is_transient_git_failure(merged.stderr):
                    raise MergeError(
                        "git could not write the merge ref on this machine"
                        f" (transient); nothing was merged: {merged.stderr.strip()[:200]}"
                    )
                return self._handle_conflict(
                    overlay, task_id=task_id, attempt_id=attempt_id, commit=commit
                )
            merge_commit = run_git("rev-parse", "HEAD", cwd=overlay.path).stdout.strip()
            self.repo.import_objects(overlay.path, merge_commit)
            registrations = prepare_output_registrations(
                self.database,
                self.repo,
                task_id=task_id,
                attempt_id=attempt_id,
                merge_commit=merge_commit,
            )
            self._record_intent("merge", task_id=task_id, idempotency_key=f"merge:{merge_commit}")
            self.repo.update_ref(
                self.repo.integration_ref, merge_commit, expected_old=integration
            )
            self._set_integration_commit(task_id, merge_commit)
            post_merge = self._run_integration_check(overlay, merge_commit)

            if post_merge.failure is None:
                self.overlays.recycle(overlay)
                self._transition(
                    task_id,
                    current=TaskStatus.MERGING,
                    event=EventKind.MERGE_SUCCESS,
                    payload=post_merge.payload,
                    after_event=(
                        lambda conn, seq: insert_output_registrations(
                            conn, registrations, merged_seq=seq
                        )
                        if registrations
                        else None
                    ),
                )
                return MergeOutcome(
                    status="merged",
                    task_status=TaskStatus.MERGED,
                    merge_commit=merge_commit,
                    event=EventKind.MERGE_SUCCESS.value,
                )
            return self._revert_recovery(
                overlay,
                task_id=task_id,
                merge_commit=merge_commit,
                reason=post_merge.failure,
                check_payload=post_merge.payload,
            )
        finally:
            if overlay.path.exists():
                self.overlays.recycle(overlay)

    def _merge_with_retry(
        self, overlay: Overlay, *, task_id: str, attempt_id: str, attempts: int = 10
    ):
        """`git merge` 在这台机器上偶发写不了 ref（实测：`couldn't set 'ORIG_HEAD'`）。

        这与仓库好坏无关：结构、磁盘、其它 ref 都正常，隔一下再来就过（`formal_worker`
        的提交、mergeguard 早就这么处理了）。不重试的后果很具体：merge 返回非 0、
        `--diff-filter=U` 又拿不到冲突文件，于是**一次机器抖动被记成"交付物撞车"**，
        任务被退回返工 —— 人会以为是自己改错了。

        所以只对"ref 写失败"这类瞬时错误重试；真冲突（有 unmerged 文件）不重试。
        """
        merged = run_git(
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            f"merge {task_id} attempt {attempt_id}",
            "FETCH_HEAD",
            cwd=overlay.path,
            check=False,
        )
        for _ in range(max(0, attempts - 1)):
            if merged.returncode == 0 or not _is_transient_git_failure(merged.stderr):
                return merged
            run_git("merge", "--abort", cwd=overlay.path, check=False)
            time.sleep(1.0)
            merged = run_git(
                "merge",
                "--no-ff",
                "--no-edit",
                "-m",
                f"merge {task_id} attempt {attempt_id}",
                "FETCH_HEAD",
                cwd=overlay.path,
                check=False,
            )
        return merged

    def _handle_conflict(
        self, overlay: Overlay, *, task_id: str, attempt_id: str, commit: str
    ) -> MergeOutcome:
        conflicts = tuple(
            line.strip()
            for line in run_git(
                "diff", "--name-only", "--diff-filter=U", cwd=overlay.path, check=False
            ).stdout.splitlines()
            if line.strip()
        )
        run_git("merge", "--abort", cwd=overlay.path, check=False)
        task = self.database.read("SELECT base_commit FROM tasks WHERE task_id = ?", (task_id,))[0]
        changed = {
            line.strip()
            for line in run_git(
                "diff",
                "--name-only",
                f"{task['base_commit']}..{commit}",
                cwd=overlay.path,
                check=False,
            ).stdout.splitlines()
            if line.strip()
        }
        owner_must_resolve = bool(conflicts) and set(conflicts) <= changed
        event = (
            EventKind.MERGE_CONFLICT_NEEDS_OWNER if owner_must_resolve else EventKind.MERGE_CONFLICT
        )
        # 冲突要说清楚**冲在哪些文件上**。事件原来只写一个空 payload —— 界面上
        # 只有「合并冲突（需人工决定）」四个字，主人不知道要看哪儿，也就无法裁决
        # （2026-10-29 的真实演练：两条工单都写同一个落点，冲突后只有主人自己
        # 从仓库里翻才知道是撞了路径）。
        conflict_files = list(conflicts)
        next_status = self._transition(
            task_id,
            current=TaskStatus.MERGING,
            event=event,
            payload={
                "conflicts": conflict_files,
                "conflict_scope": "own_files" if owner_must_resolve else "other_files",
                "detail": (
                    "冲突在任务自己的文件里："
                    + "、".join(conflict_files)
                    + "。这份落点已经有别的交付合进来了，要主人决定是覆盖还是改落点。"
                    if owner_must_resolve
                    else "冲突在别的任务的文件里：" + "、".join(conflict_files)
                ),
            },
        )
        if owner_must_resolve:
            # R10-fix-14：冲突落在自己的文件里时，**先把问题交给人**，不再直接
            # 把任务塞回 changes_requested。原因：两边都是真改动，谁该让步要人看着
            # 落点决定；平台替人拍这一下，最容易产出"改回来了又被冲突一次"的空转。
            # 人答完之后走 human.reopen → ready，由人挑执行方重新领。
            with self.database.transaction() as conn:
                open_decision(
                    conn,
                    task_id=task_id,
                    attempt_id=attempt_id,
                    actor="scheduler",
                    question=(
                        f"「{task_id}」的交付合不进去："
                        + "、".join(conflict_files[:3])
                        + " 这些文件在集成分支上已经有别的改动。要覆盖它、给它换落点，还是让人重做？"
                    ),
                    options=["覆盖集成分支上的这份", "给它换落点后重做", "取消这条活"],
                    scope="merge_conflict",
                )
        return MergeOutcome(
            status="conflict",
            task_status=next_status,
            merge_commit=None,
            event=event.value,
            conflicts=conflicts,
            detail="conflict is inside the task's own files; a person decides who reworks it"
            if owner_must_resolve
            else "conflict is outside the task's files",
        )

    # --------------------------------------------------------------- revert

    def _revert_recovery(
        self,
        overlay: Overlay,
        *,
        task_id: str,
        merge_commit: str,
        reason: str,
        check_payload: dict[str, Any] | None = None,
    ) -> MergeOutcome:
        """R10 §21: the only write allowed while integration_health is red."""
        self._set_health(task_id, HEALTH_RED)
        run_git("checkout", "--detach", merge_commit, cwd=overlay.path, check=False)
        reverted = run_git(
            "revert", "--no-edit", "-m", "1", merge_commit, cwd=overlay.path, check=False
        )
        if reverted.returncode != 0:
            run_git("revert", "--abort", cwd=overlay.path, check=False)
            self._transition(
                task_id,
                current=TaskStatus.MERGING,
                event=EventKind.MERGE_POST_COMMIT_FAILURE_ESCALATED,
                payload=check_payload,
            )
            return MergeOutcome(
                status="revert_failed",
                task_status=TaskStatus.ESCALATED,
                merge_commit=merge_commit,
                event=EventKind.MERGE_POST_COMMIT_FAILURE_ESCALATED.value,
                detail=f"revert could not be created: {reason}",
            )

        revert_commit = run_git("rev-parse", "HEAD", cwd=overlay.path).stdout.strip()
        problem = _revert_assertion_problem(overlay.path, merge_commit, revert_commit)
        if problem is not None:
            self._transition(
                task_id,
                current=TaskStatus.MERGING,
                event=EventKind.MERGE_POST_COMMIT_FAILURE_ESCALATED,
                payload=check_payload,
            )
            return MergeOutcome(
                status="revert_invalid",
                task_status=TaskStatus.ESCALATED,
                merge_commit=merge_commit,
                event=EventKind.MERGE_POST_COMMIT_FAILURE_ESCALATED.value,
                detail=problem,
            )

        self.repo.import_objects(overlay.path, revert_commit)
        self._record_intent(
            "revert_merge", task_id=task_id, idempotency_key=f"revert:{revert_commit}"
        )
        self.repo.update_ref(self.repo.integration_ref, revert_commit)
        self._set_integration_commit(task_id, revert_commit)
        self._append_event(
            "merge_reverted",
            task_id=task_id,
            payload={
                "reverted_commit": merge_commit,
                "revert_commit": revert_commit,
                **(check_payload or {}),
            },
        )

        self._set_health(task_id, HEALTH_RETESTING)
        still_failing = self._run_integration_check(overlay, revert_commit)
        if still_failing.failure is not None:
            self._set_health(task_id, HEALTH_ESCALATED)
            self._transition(
                task_id,
                current=TaskStatus.MERGING,
                event=EventKind.MERGE_POST_COMMIT_FAILURE_ESCALATED,
                payload=still_failing.payload,
            )
            return MergeOutcome(
                status="revert_red",
                task_status=TaskStatus.ESCALATED,
                merge_commit=merge_commit,
                revert_commit=revert_commit,
                event=EventKind.MERGE_POST_COMMIT_FAILURE_ESCALATED.value,
                detail="integration tests still fail after the revert",
            )

        self._set_health(task_id, HEALTH_GREEN)
        next_status = self._transition(
            task_id,
            current=TaskStatus.MERGING,
            event=EventKind.MERGE_POST_COMMIT_FAILURE,
            payload=check_payload,
        )
        return MergeOutcome(
            status="reverted",
            task_status=next_status,
            merge_commit=merge_commit,
            revert_commit=revert_commit,
            event=EventKind.MERGE_POST_COMMIT_FAILURE.value,
            detail=f"post-merge check failed: {reason}",
        )

    # ------------------------------------------------------------- internals

    def _run_integration_check(self, overlay: Overlay, commit: str) -> IntegrationCheck:
        """Run the integration profile at ``commit``, against the target tree.

        045e 落盘的 ``repo_source`` 是 ``null``：事后只能看到 ``revert_red``，
        分不清「仓库确实缺脚本」和「读错仓库」。现在这两个坐标都写进 payload：
        ``repo_source`` 是**这次检查的目标工作树**（永远不是平台仓库），
        ``execution_dir`` 是命令实际的工作目录；profile 究竟来自仓库自己的
        ``verify-profiles.json`` 还是平台兜底，由 ``profile_origin`` 说明。
        """
        payload: dict[str, Any] = {"execution_dir": str(overlay.path)}
        name: str | None = None
        profile: VerifyProfile | None = None
        if self.policy_resolver is not None:
            try:
                resolution = self.policy_resolver(overlay.path)
            except Exception as exc:  # noqa: BLE001 - an unusable policy is a failed check, not a crash
                payload.update(
                    {
                        "integration_profile": None,
                        "repo_source": str(overlay.path),
                        "profile_origin": "unresolved",
                    }
                )
                return IntegrationCheck(
                    failure=f"integration profile could not be resolved: {exc}", payload=payload
                )
            as_payload = getattr(resolution, "as_payload", None)
            if callable(as_payload):
                payload.update(as_payload())
            name = getattr(resolution, "name", None)
            profile = getattr(resolution, "profile", None)
        else:
            name, profile = self._integration_profile()
            payload.update(
                {
                    "integration_profile": name,
                    # 没有注入 resolver 的老调用方：仍然把“跑在哪棵树”写上，
                    # 不让 payload 退回 045e 那种 null —— 那正是看不出问题的地方。
                    "repo_source": str(overlay.path),
                    "policy_file": None,
                    "profile_origin": "policy",
                }
            )
        if profile is None:
            return IntegrationCheck(failure=None, payload=payload)
        run_git("checkout", "--detach", commit, cwd=overlay.path, check=False)
        result = self.runner(profile, overlay.path)
        payload.update(
            {
                "timed_out": bool(result.timed_out),
                "env_error": result.env_error,
                "exit_code": result.exit_code,
            }
        )
        if result.timed_out:
            return IntegrationCheck(failure="integration check timed out", payload=payload)
        if result.env_error is not None:
            return IntegrationCheck(
                failure=f"integration check could not run: {result.env_error}", payload=payload
            )
        if result.exit_code != 0:
            return IntegrationCheck(
                failure=f"integration check exited {result.exit_code}", payload=payload
            )
        return IntegrationCheck(failure=None, payload=payload)

    def _integration_profile(self) -> tuple[str | None, VerifyProfile | None]:
        """The one profile the merge gate runs, and its name.

        The merge policy is narrowed to the resolved integration profile (see
        ``RuntimePolicy.merge_policy``), so the first profile *is* the
        integration profile. Keeping the name next to the profile means the
        recheck reports which command it actually ran.
        """
        if self.policy is None:
            return None, None
        name = next(iter(self.policy.profiles), None)
        if name is None:
            return None, None
        return name, self.policy.profiles[name]

    def _set_health_for_project(self, project_id: str, status: str, *, commit: str | None) -> None:
        with self.database.transaction() as conn:
            conn.execute(
                "UPDATE integration_health SET status = ?,"
                " integration_commit = COALESCE(?, integration_commit), updated_seq = NULL"
                " WHERE project_id = ?",
                (status, commit, project_id),
            )

    # ----------------------------------------------------------- health recheck

    def recheck_integration_health(self, project_id: str, *, apply: bool = False) -> HealthRecheck:
        """Re-run the integration profile at the canonical tip.

        R10 §21 makes a non-green ``integration_health`` a stop-the-line for the
        whole merge queue of that project, and the only documented way back to
        green is a merge (or revert) round. A project whose integration profile
        was misconfigured therefore deadlocks: the queue is stopped *and* the
        only thing that could restart it is a merge the stop-the-line forbids.

        This is the operator-side way out, and it is deliberately narrow:

        * the check runs the *configured* integration profile at the current
          canonical tip -- the same command the merge gate would have run;
        * without ``apply`` nothing is written (a pure check);
        * with ``apply`` the projection is set to green **only** when the check
          passed; a failing check leaves the row exactly as it was.

        No event is written: ``integration_health`` is a projection, and §21
        gives it no event of its own.
        """
        rows = self.database.read(
            "SELECT status FROM integration_health WHERE project_id = ?", (project_id,)
        )
        if not rows:
            raise MergeError(f"no integration_health row for project {project_id}")
        status = str(rows[0]["status"])

        name, profile = self._integration_profile()
        if profile is None:
            raise MergeError(
                "no integration profile is configured; refusing to declare the queue healthy"
                " without running the check"
            )

        tip = self.repo.ref_commit(self.repo.integration_ref)
        if tip is None:
            raise MergeError("canonical has no integration branch to check")

        try:
            overlay = self.overlays.create(commit=tip, job_id=f"recheck-{project_id}")
        except OverlayError as exc:
            raise MergeError(f"could not prepare a recheck tree: {exc}") from exc
        try:
            check = self._run_integration_check(overlay, tip)
        finally:
            if overlay.path.exists():
                self.overlays.recycle(overlay)

        if check.failure is not None:
            return HealthRecheck(
                project_id=project_id,
                status=status,
                commit=tip,
                profile=name,
                result="failed",
                detail=check.failure,
                applied=False,
            )

        if apply:
            self._set_health_for_project(project_id, HEALTH_GREEN, commit=tip)
        return HealthRecheck(
            project_id=project_id,
            status=status,
            commit=tip,
            profile=name,
            result="passed",
            detail=None,
            applied=apply,
        )

    def _transition(
        self,
        task_id: str,
        *,
        current: TaskStatus,
        event: EventKind,
        payload: dict[str, Any] | None = None,
        after_event: Callable[[Any, int], None] | None = None,
    ) -> TaskStatus:
        with self.database.transaction() as conn:
            task = conn.execute(
                "SELECT current_epoch FROM tasks WHERE task_id = ?", (task_id,)
            ).fetchone()
            if task is None:
                raise MergeError(f"unknown task: {task_id}")
            record = self.store.append(
                event_name=event.value,
                aggregate_type="task",
                aggregate_id=task_id,
                actor_type="merge_worker",
                actor_id="merge-worker-1",
                payload=payload or {},
                connection=conn,
            )
            if after_event is not None:
                after_event(conn, record.seq)
            return apply_transition(
                conn,
                task_id=task_id,
                current=current,
                event=event,
                expected_epoch=int(task["current_epoch"]),
                state_seq=record.seq,
            )

    def _append_event(self, name: str, *, task_id: str, payload: dict) -> None:
        self.store.append(
            event_name=name,
            aggregate_type="task",
            aggregate_id=task_id,
            actor_type="merge_worker",
            actor_id="merge-worker-1",
            payload=payload,
        )

    def _record_intent(self, kind: str, *, task_id: str, idempotency_key: str) -> None:
        with self.database.transaction() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO side_effect_intents(intent_id, type, task_id, status,"
                " idempotency_key, fencing_epoch, created_seq)"
                " VALUES (?, ?, ?, 'done', ?, NULL, NULL)",
                (f"int-{uuid.uuid4().hex}", kind, task_id, idempotency_key),
            )

    def _set_integration_commit(self, task_id: str, commit: str) -> None:
        with self.database.transaction() as conn:
            conn.execute(
                "UPDATE integration_health SET integration_commit = ?, updated_seq = NULL"
                " WHERE project_id = (SELECT g.project_id FROM tasks t"
                "   JOIN groups g ON g.group_id = t.group_id WHERE t.task_id = ?)",
                (commit, task_id),
            )

    def _set_health(self, task_id: str, status: str) -> None:
        with self.database.transaction() as conn:
            conn.execute(
                "UPDATE integration_health SET status = ? WHERE project_id ="
                " (SELECT g.project_id FROM tasks t JOIN groups g ON g.group_id = t.group_id"
                "  WHERE t.task_id = ?)",
                (status, task_id),
            )


def _revert_assertion_problem(path: Path, merge_commit: str, revert_commit: str) -> str | None:
    """R10 §21's mechanical revert assertions.

    ``git revert -m 1`` restores the first parent's tree by construction, which is
    exactly why the assertion is worth making: if it ever fails, the revert is not
    the revert we think it is.
    """
    try:
        revert_tree = run_git("rev-parse", f"{revert_commit}^{{tree}}", cwd=path).stdout.strip()
        parent_tree = run_git("rev-parse", f"{merge_commit}^1^{{tree}}", cwd=path).stdout.strip()
        revert_parent = run_git("rev-parse", f"{revert_commit}^", cwd=path).stdout.strip()
        carried = run_git(
            "rev-list", "--count", f"{merge_commit}..{revert_commit}", cwd=path
        ).stdout.strip()
    except GitError as exc:  # pragma: no cover - defensive
        return f"could not read the revert: {exc}"
    if revert_tree != parent_tree:
        return "tree(revert_commit) != tree(first_parent(failed_merge_commit))"
    if revert_parent != merge_commit:
        return "the revert commit is not a direct child of the failed merge"
    if carried != "1":
        return f"the revert history carries {carried} commits beyond the revert itself"
    return None
