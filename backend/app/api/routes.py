"""MVP-08 REST routes.

Path naming follows R10 §7 / §21 so an Adapter maps verb to path tail with no
translation table (see docs/prep/MVP-08/README.md §2 -- internal design doc, not in this repo). Read endpoints answer from
the projections; the event stream is the incremental cursor.
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response

from app.adapter import cli_output, model_choice
from app.adapter.dispatch import dispatch, eligible_tasks
from app.adapter.harnesses.generic import declared_base_templates
from app.adapter.models import configured_model
from app.adapter.protocol import HarnessRegistration
from app.adapter.registry import HarnessRegistry, RegistrationConflict, capabilities_from
from app.admin.experience import ExperienceStore, ExperienceStoreError
from app.admin.injection import (
    confirmation_for,
    decide_experience,
    injection_enabled,
    injection_status,
    injections_for_task,
    set_injection_enabled,
)
from app.admin.service import (
    PLATFORM_ASSISTANT_HARNESS_ID,
    AdminService,
    task_category_for_spec,
)
from app.allocation.service import AllocationService
from app.api import schemas
from app.api.auth_deps import (
    Principal,
    _refuse,
    bearer_token,
    bind_branch_subject,
    bind_declared,
    bind_task_owner,
    require_for,
)
from app.api.errors import ApiError
from app.auth.tokens import (
    AmbiguousFingerprint,
    AuthTokenError,
    TokenInvalid,
    TokenService,
    read_credential_files,
)
from app.claim.service import ClaimRequest, ClaimService
from app.config import settings
from app.db.connection import Database
from app.git.publish import PublishProxy
from app.git.repo import CanonicalRepo
from app.human.service import HumanOpsService
from app.lease.service import renew_lease
from app.ledger.service import LedgerError, MemoryBookService, harness_in_group
from app.merge.worker import MergeWorker
from app.plan.consistency import ScopeViolation, goal_scope_violations, goal_scope_warnings
from app.review_doc import build_document
from app.runtime.driver import RuntimePolicyError, load_runtime_policy
from app.spec import TaskStatus
from app.tasks.service import NotFound, SchedulerService
from app.verify.profile import profile_entry_paths


def _guard(key: str):
    """Annotated dependency for one R10 §17 permission key.

    One factory for both faces: the allowed subject types come from
    ``auth.POLICY[key]``, so a route cannot drift from the matrix silently —
    an unregistered key refuses everything (``unknown_permission``).
    """
    return Annotated[Principal | None, Depends(require_for(key))]


def _database(request: Request) -> Database:
    return request.app.state.database


DatabaseDep = Annotated[Database, Depends(_database)]


def _scheduler(database: DatabaseDep) -> SchedulerService:
    return SchedulerService(database)


SchedulerDep = Annotated[SchedulerService, Depends(_scheduler)]


def _human(database: DatabaseDep) -> HumanOpsService:
    return HumanOpsService(database)


HumanDep = Annotated[HumanOpsService, Depends(_human)]


def _allocation(database: Database) -> AllocationService:
    """§39 分配与传阅服务。按请求构造：它只带 database 和一张不可变迁移表。"""
    return AllocationService(database)


management = APIRouter(tags=["management"])
adapter = APIRouter(prefix="/adapter", tags=["adapter"])
review = APIRouter(prefix="/review", tags=["review"])
human = APIRouter(prefix="/human", tags=["human"])
allocation = APIRouter(prefix="/allocation", tags=["allocation"])
read = APIRouter(tags=["read"])


# ------------------------------------------------------------- management


@management.post("/projects")
def create_project(
    body: schemas.CreateProject,
    service: SchedulerDep,
    _principal: _guard("project:create"),
) -> dict[str, Any]:
    return service.create_project(project_id=body.project_id, name=body.name)


@management.post("/projects/{project_id}/groups")
def create_group(
    project_id: str,
    body: schemas.CreateGroup,
    service: SchedulerDep,
    _principal: _guard("group:create"),
) -> dict[str, Any]:
    return service.create_group(group_id=body.group_id, project_id=project_id, name=body.name)


@management.post("/groups/{source_group_id}/project-creation-requests")
def request_project_creation(
    source_group_id: str,
    body: schemas.ProjectCreationApplication,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("project:request"),
) -> dict[str, Any]:
    """Agent 只能申请；真正创建仍需人类批准接口。"""
    bind_declared(
        principal, body.requested_by, key="project:request", database=database, request=request
    )
    if principal is not None and body.requested_kind != principal.subject_type:
        _refuse(
            database=database,
            request=request,
            principal=principal,
            key="project:request",
            reason="requested_kind_mismatch",
            status=403,
            code="auth.permission_denied",
        )
    row = service.request_project_creation(
        project_id=body.project_id.strip(),
        project_name=body.project_name.strip(),
        group_id=body.group_id.strip(),
        group_name=body.group_name.strip(),
        source_group_id=source_group_id,
        purpose=body.purpose.strip(),
        scope=body.scope.strip(),
        expected_output=body.expected_output.strip(),
        requested_by_type=principal.subject_type if principal else body.requested_kind,
        requested_by_id=body.requested_by,
    )
    return {"request": row}


@management.get("/project-creation-requests")
def list_project_creation_requests(
    service: SchedulerDep,
    _principal: _guard("project:request"),
    status: str = "",
) -> dict[str, Any]:
    return {"requests": service.list_project_creation_requests(status=status)}


@management.post("/project-creation-requests/{request_id}/approve")
def approve_project_creation(
    request_id: str,
    body: schemas.ProjectCreationDecision,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("project:create"),
    _group_create: _guard("group:create"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.decided_by, key="project:create", database=database, request=request
    )
    row = service.approve_project_creation(
        request_id=request_id,
        decided_by_type=_actor_type(principal),
        decided_by_id=body.decided_by,
        reason=body.reason,
        revisions=body.revisions(),
    )
    return {"request": row}


@management.post("/project-creation-requests/{request_id}/reject")
def reject_project_creation(
    request_id: str,
    body: schemas.ProjectCreationRejection,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("project:create"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.decided_by, key="project:create", database=database, request=request
    )
    row = service.reject_project_creation(
        request_id=request_id,
        decided_by_type=_actor_type(principal),
        decided_by_id=body.decided_by,
        reason=body.reason,
        revisions=body.revisions(),
    )
    return {"request": row}


@management.post("/projects/{project_id}/rename")
def rename_project(
    project_id: str,
    body: schemas.RenameProject,
    service: SchedulerDep,
    _principal: _guard("project:create"),
) -> dict[str, Any]:
    """改名只改**给人看的名字**：id 不动，任务、群、事件、已合入的提交都不受影响。

    为什么复用 `project:create` 这条权限：改的是一条项目的标签，与"能不能建项目"
    是同一档；不为它新开一条权限边。
    """
    return service.rename_project(project_id=project_id, name=body.name)


@management.post("/projects/{project_id}/trash")
def trash_project(
    project_id: str,
    service: SchedulerDep,
    _principal: _guard("project:create"),
) -> dict[str, Any]:
    """移除 = 进回收站（一周内可找回），不是删除。"""
    return service.trash_project(project_id=project_id)


@management.post("/projects/{project_id}/restore")
def restore_project(
    project_id: str,
    service: SchedulerDep,
    _principal: _guard("project:create"),
) -> dict[str, Any]:
    """从回收站找回。"""
    return service.restore_project(project_id=project_id)


@management.post("/groups/{group_id}/plans")
def create_plan(
    group_id: str,
    body: schemas.CreatePlan,
    service: SchedulerDep,
    _principal: _guard("plan:submit"),
) -> dict[str, Any]:
    outcome = service.create_plan(plan_id=body.plan_id, group_id=group_id, snapshot=body.snapshot)
    return {
        "plan_id": outcome.plan_id,
        "snapshot_id": outcome.snapshot_id,
        # 平台看得见、但不该替人拍的内容问题。方案已经存下了 —— 这些只是把
        # 「你可能想看一眼」交回给人，不是拒绝理由。
        "warnings": list(outcome.warnings),
        "plan_hash": outcome.plan_hash,
    }


def _plan_administrator(database: Any, plan_id: str) -> str:
    """Which administrator published this plan.

    The approval gate asks "can these targets take work?", and that question is
    **relative to the administrator of the plan**: a window is excluded when it
    shares the administrator's provider, because then the administrator could
    never review what it produced.

    The gate used to ask it as the **platform assistant** (``office-admin``,
    provider ``qoder``).  Any member from the qoder family was therefore
    declared unassignable no matter what the real administrator had chosen --
    the Qoder CLI CN window was refused for exactly this reason (2026-11-17
    真机走查实测：方案 targets 明明是活的、有凭据、能接工具，审批却回
    ``plan.targets_unavailable`` 且理由只有一句 ``not_assignable``).

    So: ask as the administrator who published the plan (the circulation round
    records it), and fall back to the platform assistant only when there is no
    such round.
    """
    rows = database.read(
        "SELECT opened_by FROM circulation_rounds WHERE plan_id = ?" " ORDER BY rowid DESC LIMIT 1",
        (plan_id,),
    )
    if rows:
        opened_by = str(rows[0]["opened_by"] or "").strip()
        if opened_by:
            return opened_by
    return PLATFORM_ASSISTANT_HARNESS_ID


def _plan_assignment_blocks(database: Any, plan_id: str) -> list[dict[str, Any]]:
    """哪些目标窗口现在接不了活，以及为什么。

    方案在 submit 阶段只是「存下来」；真正派活发生在 approve。如果目标窗口
    此刻 offline / 没凭证 / 满载，approve 之后任务会直接进 ready，然后卡在队列
    里等人发现 —— 这就是「可执行性」要在 approve 前校验的原因。

    只检查**显式写了** ``assigned_harness_ids`` 的任务：没写目标的活由分配轮次
    再选人，这里不该替它拍板。计划不存在/没有快照时返回空，让 ``approve_plan``
    自己抛它的 NotFound/Conflict。
    """
    rows = database.read(
        "SELECT content_json FROM plan_snapshots WHERE plan_id = ?"
        " ORDER BY created_at DESC LIMIT 1",
        (plan_id,),
    )
    if not rows:
        return []
    try:
        raw = json.loads(str(rows[0]["content_json"]))
    except (TypeError, ValueError):
        return []
    # 中立身份（平台助手）只用来回答「这个窗口自身可不可派」，不掺管理员的
    # provider 交叉评审；那个限制是管理员自己的事。**判身份要按这份方案的管理员**
    # （见 _plan_administrator），否则同厂商的合法执行者会被误判成不可派。
    admin = AdminService(database, harness_id=_plan_administrator(database, plan_id))
    # 判据就是派单用的同一个集合：``assignable_harnesses()``。原因取
    # ``unavailability_reasons()`` 只为了让人看懂是哪一种（它覆盖不到的情况
    # 退回 ``not_assignable``，而不是当成可派）。
    # 工作请求必带 read/edit/write 工具定义，所以候选窗口必须能接收工具定义：
    # CLI 档窗口在这里就被排除，而不是等 approver 点完、成员领了活、pool 层
    # 开流前才用 502 ``relay_cli_cannot_use_tools`` 拒掉（2026-11-05 pi）。
    assignable = set(admin.assignable_harnesses(needs_tools=True))
    blocked: list[dict[str, Any]] = []
    for item in raw.get("tasks") or ():
        if not isinstance(item, dict):
            continue
        task_id = str(item.get("id") or "")
        for target in item.get("assigned_harness_ids") or ():
            harness_id = str(target)
            if harness_id in assignable:
                continue
            reasons = list(admin.unavailability_reasons(harness_id))
            capability = admin.tool_capability_problem(harness_id)
            if capability is not None:
                reasons.append(capability)
            blocked.append(
                {
                    "task_id": task_id,
                    "harness_id": harness_id,
                    "reasons": reasons or ["not_assignable"],
                }
            )
    return blocked


def _plan_snapshot_tasks(database: Any, plan_id: str) -> list[dict[str, Any]]:
    rows = database.read(
        "SELECT content_json FROM plan_snapshots WHERE plan_id = ?"
        " ORDER BY created_at DESC LIMIT 1",
        (plan_id,),
    )
    if not rows:
        return []
    try:
        raw = json.loads(str(rows[0]["content_json"]))
    except (TypeError, ValueError):
        return []
    tasks = raw.get("tasks") if isinstance(raw, dict) else None
    return [item for item in tasks or () if isinstance(item, dict)]


def _plan_scope_warnings(database: Any, plan_id: str) -> list[str]:
    """goal 里提到、``exclusive_paths`` 里没写的路径（e16 的那类矛盾）。"""
    return goal_scope_warnings(_plan_snapshot_tasks(database, plan_id))


def _plan_scope_violations(database: Any, plan_id: str) -> list[ScopeViolation]:
    """approve 的拒绝依据：goal 要动、契约没写的写盘路径。"""
    return goal_scope_violations(_plan_snapshot_tasks(database, plan_id))


def _plan_profile_block(
    database: Any, plan_id: str, repo: CanonicalRepo | None
) -> dict[str, Any] | None:
    """approve 前先问一句：这份合并检查在被测仓库里跑得起来吗？

    045e 的代价是：模型干了半小时、合并写进 integration、闸门 ``exit 2``、
    再 revert。真正的问题在**开头**就能看见 —— 被测仓库里根本没有 profile
    要跑的那个入口文件（``backend/app/verify/docs_profile.py``）。命令没错，
    错的是让它在一棵没有这个脚本的树上跑。

    只做**入口文件存在性**检查，不执行 ``--help``/dry-run：那会在批准阶段
    运行被测仓库的代码，把一次静态判断变成一次有副作用的执行。
    """
    tasks = _plan_snapshot_tasks(database, plan_id)
    # 没有声明交付落点的老格式/夹具方案不在这里判：没有写范围，就没有"这个
    # 仓库该跑哪份检查"的契约可言（派单前的窗口检查仍然照常做）。
    if not any(item.get("exclusive_paths") for item in tasks):
        return None
    if repo is None:
        return None
    commit = repo.ref_commit(repo.integration_ref)
    if commit is None:
        # 仓库还是空的：没有可检查的 integration 树，等有内容再说。
        return None
    try:
        policy = load_runtime_policy(settings.runtime_policy_file, repo=repo)
    except RuntimePolicyError as exc:
        return {
            "profile": None,
            "repo": str(repo.path),
            "integration_commit": commit,
            "missing": [],
            "detail": f"runtime policy is unusable: {exc}",
        }
    name = policy.effective_integration_profile()
    profile = policy.verify.profiles.get(name) if name else None
    if profile is None:
        return None
    missing = [
        path
        for path in profile_entry_paths(profile)
        if repo.read_file(repo.integration_ref, path) is None
    ]
    if not missing:
        return None
    return {
        "profile": name,
        "repo": str(repo.path),
        "integration_commit": commit,
        "missing": missing,
        "detail": (
            f"integration profile {name!r} needs {', '.join(missing)} in the repository,"
            " but the integration tree does not contain it; the merge gate would fail"
            " after the work is done"
        ),
    }


@management.post("/plans/{plan_id}/approve")
def approve_plan(
    plan_id: str,
    body: schemas.PlanDecision,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("plan:approve"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.decided_by, key="plan:approve", database=database, request=request
    )
    blocked = _plan_assignment_blocks(database, plan_id)
    if blocked:
        # 拒绝**不**改计划状态：它仍是 draft，目标窗口补齐后直接再 approve 即可。
        # 不把人卡在「重新提交方案」上，也不替人做降级派单。
        summary = "; ".join(
            f"{item['task_id']}→{item['harness_id']}: {', '.join(item['reasons'])}"
            for item in blocked
        )
        raise ApiError(
            "plan.targets_unavailable",
            409,
            "plan not approved: assigned targets cannot take work",
            retryable=False,
            details={
                "plan_id": plan_id,
                "plan_status": "draft",
                "staged": True,
                "blocked": blocked,
                "summary": summary,
                "next": (
                    "补齐目标窗口（上线 / 配置凭证 / 等待空闲）后再次 approve；"
                    "方案仍是 draft，不需要重新提交。"
                    "若原因是「CLI 档模型接不了工具定义」，把该窗口改成自带模型"
                    "或一个能接受工具定义的池子模型，或者驳回方案让管理员重新细化"
                    "（管理员只会挑当前接得了活的窗口）"
                ),
            },
        )
    # 契约外路径必须拒绝。goal 说要改的文件不在 exclusive_paths 里，执行者
    # 只会在提交时被范围闸门拦下（e16：整轮重跑）——批准层是唯一能在开工前
    # 把这份自相矛盾摆平的地方。拒绝不改计划状态，补契约后重新 approve。
    # 先于仓库侧的 profile 检查：这是方案自身的问题，与仓库无关。
    violations = _plan_scope_violations(database, plan_id)
    if violations and not body.allow_out_of_contract_paths:
        denied = [item.path for item in violations]
        raise ApiError(
            "plan.scope_out_of_contract",
            409,
            "plan not approved: goal mentions paths outside exclusive_paths:"
            f" {', '.join(denied)}",
            retryable=False,
            details={
                "plan_id": plan_id,
                "plan_status": "draft",
                "violations": [item.as_dict() for item in violations],
                "denied_paths": denied,
                "summary": "; ".join(item.describe() for item in violations),
                "next": (
                    "把路径补进对应任务的 exclusive_paths 后重新 approve；"
                    "确需放行时在请求体加 allow_out_of_contract_paths=true，"
                    "放行清单会写进 plan.approve 事件的 scope_override"
                ),
            },
        )
    # 合并检查的入口在被测仓库里存不存在，必须**开工前**就回答。等到模型干完、
    # 合并进 integration 再 ``exit 2`` + revert，是在用半小时换一句早就知道的话。
    profile_block = _plan_profile_block(
        database, plan_id, getattr(request.app.state, "canonical_repo", None)
    )
    if profile_block:
        raise ApiError(
            "plan.profile_unrunnable",
            409,
            "plan not approved: the integration check cannot run in this repository",
            retryable=False,
            details={
                "plan_id": plan_id,
                "plan_status": "draft",
                "staged": True,
                **profile_block,
                "next": (
                    "在被测仓库的 integration 树里补上 profile 需要的入口文件，"
                    "或在仓库的 verify-profiles.json 里声明一个跑得起来的"
                    " integration_profile；方案仍是 draft，修好后再 approve"
                ),
            },
        )
    outcome = service.approve_plan(
        plan_id=plan_id,
        decided_by=body.decided_by,
        decided_by_type=_actor_type(principal),
        scope_override=(
            [item.as_dict() for item in violations] if body.allow_out_of_contract_paths else None
        ),
    )
    response: dict[str, Any] = {
        "plan_id": outcome.plan_id,
        "ready": list(outcome.ready),
        "waiting": list(outcome.waiting),
        # goal 提到、契约没写的路径：默认上面已经拒绝；这里回显的是"批准人
        # 打开逃生口放行了哪些"，空列表表示没有需要说明的偏离。
        "scope_warnings": _plan_scope_warnings(database, plan_id),
    }
    if violations and body.allow_out_of_contract_paths:
        # 只有真的用了逃生口才出现这个字段，未使用时响应形状保持不变。
        response["scope_override"] = {
            "applied": True,
            "paths": [item.path for item in violations],
            "violations": [item.as_dict() for item in violations],
        }
    return response


@management.get("/plans/{plan_id}/assignability")
def plan_assignability(
    plan_id: str,
    request: Request,
    database: DatabaseDep,
    _principal: _guard("plan:approve"),
) -> dict[str, Any]:
    """只读预检：目标窗口与合并检查现在能不能接活（approve 前的「暂存」路径）。

    approve 会拒绝，但拒绝不该让人以为方案坏了 —— 这里把同一份判断先摆出来，
    人可以先修窗口/补 profile、方案原样留在 draft，攒齐了再 approve。
    """
    rows = database.read("SELECT status FROM plans WHERE plan_id = ?", (plan_id,))
    if not rows:
        raise ApiError("resource.not_found", 404, f"unknown plan: {plan_id}")
    blocked = _plan_assignment_blocks(database, plan_id)
    profile_block = _plan_profile_block(
        database, plan_id, getattr(request.app.state, "canonical_repo", None)
    )
    # approve 现在会因为"契约外路径"拒绝，预检必须提前说同一句话，否则
    # `approvable: true` + 紧跟着 409 会让人以为预检坏了。
    violations = _plan_scope_violations(database, plan_id)
    response: dict[str, Any] = {
        "plan_id": plan_id,
        "plan_status": str(rows[0]["status"]),
        "approvable": not blocked and profile_block is None and not violations,
        "staged": True,
        "blocked": blocked,
        "profile": profile_block,
        "scope_warnings": _plan_scope_warnings(database, plan_id),
        "next": (
            "全部可派时调用 approve；否则先补齐离线 / 无凭证 / 满载的目标窗口，"
            "或补上合并检查需要的入口文件，或把 goal 要动的路径写进"
            " exclusive_paths"
        ),
    }
    if violations:
        response["scope"] = {
            "ok": False,
            "violations": [item.as_dict() for item in violations],
            "next": (
                "把路径补进 exclusive_paths 后重新预检；确需放行时 approve 带"
                " allow_out_of_contract_paths=true，放行会写进事件"
            ),
        }
    return response


@management.post("/plans/{plan_id}/reject")
def reject_plan(
    plan_id: str,
    body: schemas.PlanDecision,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("plan:reject"),
) -> dict[str, Any]:
    bind_declared(principal, body.decided_by, key="plan:reject", database=database, request=request)
    rejected = service.reject_plan(
        plan_id=plan_id,
        decided_by=body.decided_by,
        reason=body.reason or "",
        decided_by_type=_actor_type(principal),
    )
    return {"plan_id": plan_id, "rejected": rejected}


@management.post("/harnesses")
def register_harness(
    body: schemas.HarnessRegistrationRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("harness:register"),
) -> dict[str, Any]:
    """Register a Harness through the administrator face (R10 §6/§17).

    Runtime probes remain informational. Only this human-maintained registry
    authorises a Harness to claim work, and each registration version is kept
    so a task can recover the version pinned at Claim time.
    """
    bind_declared(
        principal,
        body.registered_by,
        key="harness:register",
        database=database,
        request=request,
    )
    registration = HarnessRegistration(
        harness_id=body.harness_id,
        name=body.name,
        provider=body.provider,
        adapter=body.adapter,
        adapter_version=body.adapter_version,
        capabilities=tuple(body.capabilities),
        max_parallel_tasks=body.max_parallel_tasks,
        status=body.status,
        registration_version=body.registration_version,
    )
    try:
        result = HarnessRegistry(database).register(registration, registered_by=body.registered_by)
    except RegistrationConflict as exc:
        raise ApiError("registration.conflict", 409, str(exc)) from exc
    return result


@management.delete("/harnesses/{harness_id}")
def unregister_harness(
    harness_id: str,
    database: DatabaseDep,
    request: Request,
    principal: _guard("harness:register"),
):
    """Remove a window the operator added themselves.

    Only **instance** windows can be removed (``<base>-member-<slot>`` /
    ``<base>-window-<slot>``).  A base harness *is* the CLI -- removing it
    would take the CLI away, so that is refused with a reason instead of a
    silent no-op.
    """
    try:
        result = HarnessRegistry(database).unregister(harness_id)
    except KeyError:
        raise ApiError("harness.not_found", 404, f"unknown harness: {harness_id}") from None
    except ValueError as exc:
        raise ApiError("harness.not_removable", 400, str(exc)) from exc
    return result


@management.get("/harnesses")
def list_harnesses(database: DatabaseDep, _principal: _guard("harness:register")):
    """The registry, plus the bases an operator declared.

    The declared bases (``adapters/cli.json``) are the ones the office
    registers windows for -- without them the office can only offer the
    handful of bases it knows by heart, and adding a new CLI would need a
    code change on the office side too.  Same route, same permission: no new
    endpoint, no new matrix row.
    """
    return {
        "harnesses": HarnessRegistry(database).listing(),
        "base_adapters": declared_base_templates(),
    }


@management.post("/groups/{group_id}/dispatch")
def formal_dispatch(
    group_id: str,
    body: schemas.FormalDispatchRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("plan:approve"),
):
    bind_declared(
        principal, body.decided_by, key="plan:approve", database=database, request=request
    )
    return dispatch(
        service,
        group_id=group_id,
        decided_by_type=_actor_type(principal),
        **body.model_dump(),
    )


# ----------------------------------------------------------------- adapter


@adapter.post("/admin/plan_draft")
def admin_plan_draft(
    body: schemas.PlanDraftRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("admin:refine"),
) -> dict[str, Any]:
    """The administrator's refined plan becomes a **draft** and a circulation round.

    This is the step the owner asked for: after the refinement, the plan is
    passed on for review (传阅) instead of being dispatched straight away.  The
    plan stays a draft, so **no task can be claimed** while the readers have
    not had their say.
    """
    bind_declared(principal, body.opened_by, key="admin:refine", database=database, request=request)
    plan_id = body.plan_id or ("plan-" + uuid.uuid4().hex[:16])
    snapshot = _plan_snapshot(body.title, body.goal, body.tasks)
    outcome = SchedulerService(database).create_plan(
        plan_id=plan_id, group_id=body.group_id, snapshot=snapshot
    )
    round_info = _allocation(database).open_circulation(
        group_id=body.group_id,
        plan_id=plan_id,
        plan_snapshot_id=outcome.snapshot_id,
        reviewer_harness_ids=list(body.reviewer_harness_ids),
        opened_by=body.opened_by,
    )
    return {
        "plan_id": plan_id,
        "snapshot_id": outcome.snapshot_id,
        "plan_hash": outcome.plan_hash,
        "circulation_id": round_info["circulation_id"],
        "round_no": round_info["round_no"],
        "state": round_info["state"],
    }


@adapter.post("/admin/plan_revise")
def admin_plan_revise(
    body: schemas.PlanRevisionRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("admin:refine"),
) -> dict[str, Any]:
    """The administrator folds the circulation comments into a **new snapshot**.

    The plan stays a draft: the human still has the final word.
    """
    bind_declared(
        principal, body.revised_by, key="admin:refine", database=database, request=request
    )
    title = _plan_title(database, body.plan_id)
    # The revision keeps the plan's **own** task ids, in order: a revision is
    # the same tasks, better specified.  A model that invents ids would
    # silently create new work, and the plan's tasks would no longer match.
    existing_ids = _plan_task_ids(database, body.plan_id)
    specs = []
    for index, spec in enumerate(body.tasks):
        item = dict(spec)
        if index < len(existing_ids):
            item["id"] = existing_ids[index]
        specs.append(item)
    snapshot = _plan_snapshot(title, body.goal, specs)
    outcome = SchedulerService(database).revise_plan(plan_id=body.plan_id, snapshot=snapshot)
    # 改版产生新快照后，**在途**的传阅轮必须跟着换绑（§39 硬规则 5 + 硬规则 1）：
    # 下一轮读草案的成员读的就是这一版；而"已完成的那轮传阅"要能证明最终被批准的
    # 那一版被传阅过。不换绑的话，硬门禁永远过不了 —— 传阅与派单会一起锁死。
    rebound = _allocation(database).rebind_open_circulation(
        plan_id=body.plan_id, snapshot_id=outcome.snapshot_id
    )
    return {
        "plan_id": body.plan_id,
        "snapshot_id": outcome.snapshot_id,
        "plan_hash": outcome.plan_hash,
        "rebound_circulations": rebound,
    }


def _plan_snapshot(title: str, goal: str, tasks: list[dict[str, object]]) -> dict[str, object]:
    """The plan snapshot the platform stores: the tasks with their windows."""
    items: list[dict[str, object]] = []
    for spec in tasks:
        task_id = str(spec.get("id") or "").strip() or ("FD-" + uuid.uuid4().hex[:16])
        targets = spec.get("assigned_harness_ids")
        if not targets:
            harness = str(spec.get("harness_id") or "").strip()
            targets = [harness] if harness else []
        acceptance = spec.get("acceptance")
        if isinstance(acceptance, str):
            acceptance = [{"id": "MVP-API-001", "check": "human", "description": acceptance}]
        elif not isinstance(acceptance, list) or not acceptance:
            acceptance = [
                {
                    "id": "MVP-API-001",
                    "check": "human",
                    "description": str(spec.get("acceptance") or "由人最终审核"),
                }
            ]
        items.append(
            {
                "id": task_id,
                "title": str(spec.get("title") or task_id),
                "goal": str(spec.get("goal") or goal),
                # The acceptance is a list of **contracts**, not a sentence: the
                # plan validator refuses anything else, and it is right to -- an
                # acceptance nobody can check is not an acceptance.
                "acceptance": acceptance,
                "capabilities": ["coding"],
                "exclusive_paths": [str(p) for p in (spec.get("exclusive_paths") or [])],
                "assigned_harness_ids": [str(t) for t in targets],
                "require_human_assign": bool(targets),
                "risk": "medium",
                "expected_duration_min": 30,
                "budget_tokens": 0,
                "verify_profile": "formal-artifact",
            }
        )
    return {
        "plan_version": "v1",
        "title": title,
        "goal": goal,
        "tasks": items,
        "registered_capabilities": ["coding"],
        "verify_profiles": ["formal-artifact"],
    }


def _plan_task_ids(database: Database, plan_id: str) -> list[str]:
    """The task ids of a plan's current snapshot, in order."""
    rows = database.read(
        "SELECT content_json FROM plan_snapshots WHERE plan_id = ?"
        " ORDER BY created_at DESC LIMIT 1",
        (plan_id,),
    )
    if not rows:
        return []
    try:
        raw = json.loads(str(rows[0]["content_json"] or "{}"))
    except ValueError:
        return []
    tasks = raw.get("tasks")
    if not isinstance(tasks, list):
        return []
    return [str(item.get("id")) for item in tasks if isinstance(item, dict) and item.get("id")]


def _plan_title(database: Database, plan_id: str) -> str:
    rows = database.read(
        "SELECT content_json FROM plan_snapshots WHERE plan_id = ?"
        " ORDER BY created_at DESC LIMIT 1",
        (plan_id,),
    )
    if not rows:
        return plan_id
    try:
        raw = json.loads(str(rows[0]["content_json"] or "{}"))
    except ValueError:
        return plan_id
    return str(raw.get("title") or plan_id)


@adapter.post("/probe")
def probe(
    body: schemas.ProbeRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("harness:probe"),
) -> dict[str, Any]:
    """R10 §7 ``probe()`` / §6 capability source.

    The self-report is recorded every time, but it does not become the effective
    capability set on its own. R10 §6: runtime self-report is for alarms and
    degradation, and may not by itself authorise a high-risk claim -- so a harness
    the human-maintained registry does not know comes back degraded with no
    effective capabilities, rather than being trusted because it said so.
    """
    bind_declared(
        principal, body.harness_id, key="harness:probe", database=database, request=request
    )
    registry = HarnessRegistry(database)
    registered = registry.current(body.harness_id)
    warnings: list[str] = []
    degraded = False
    if registered is None:
        degraded = True
        effective: list[str] = []
        warnings.append("harness is not in the human-maintained registry; self-report only")
    else:
        effective = list(capabilities_from(registered))
        missing = sorted(set(body.self_reported_capabilities) - set(effective))
        if missing:
            degraded = True
            warnings.append(f"self-reported capabilities not in the registry: {missing}")
    return registry.record_probe(
        harness_id=body.harness_id,
        reported_capabilities=list(body.self_reported_capabilities),
        effective_capabilities=effective,
        adapter_version=body.adapter_version,
        host_mode=body.host_mode,
        degraded=degraded,
        warnings=warnings,
    )


@adapter.post("/presence")
def report_presence(
    body: dict[str, Any],
    database: DatabaseDep,
    principal: _guard("harness:presence"),
) -> dict[str, Any]:
    """这个窗口的进程现在还在跑。

    登记表里的 ``status`` 是**注册那一刻**的声明，进程被关掉它也不会变 ——
    于是「N 个窗口在线」可能一个都没在跑。这里记的是**另一件事**：worker
    定期来说一声「我还在」，超时没来的算离线。

    只写观察面：不领活、不改任务归属、不发消息。
    """
    from app.adapter.presence import record_presence  # local import: keeps the cycle out

    if principal is None:
        raise ApiError("permission_denied", 403, "presence is reported by a harness")
    return record_presence(database, principal.subject_id, role=str(body.get("role") or ""))


@adapter.get("/capabilities")
def capabilities(
    database: DatabaseDep,
    harness_id: Annotated[str, Query()],
    request: Request,
    principal: _guard("harness:capabilities"),
) -> dict[str, Any]:
    """R10 §7 ``capabilities()``.

    Identity is an explicit parameter because v1 has no authentication layer yet;
    the card records that rather than pretending the caller is authenticated.
    """
    bind_declared(
        principal, harness_id, key="harness:capabilities", database=database, request=request
    )
    row = HarnessRegistry(database).current(harness_id)
    if row is None:
        raise NotFound(f"unknown harness: {harness_id}")
    return {
        "harness_id": harness_id,
        "provider": row["provider"],
        "adapter": row["adapter"],
        "status": row["status"],
        "registration_version": row["registration_version"],
        "capabilities": list(capabilities_from(row)),
    }


#: How long a failure still counts as "this window cannot work right now".
#: After that the failure is history: it is reported as a warning with its age
#: (the provider may have been fixed), but it no longer decides usability --
#: unless a *new* attempt fails, which starts the clock again.
AVAILABILITY_FRESH_FAILURE_MINUTES = 30.0


@adapter.get("/availability")
def availability(
    database: DatabaseDep,
    request: Request,
    principal: _guard("harness:register"),
) -> dict[str, Any]:
    """Who can work right now, and with which model.

    The office needs this to answer a human question after a failure: "the
    upstream died -- who takes over?". Three facts, each from where it actually
    lives:

    * **the model** is a deployment fact: the CLI reads its own config, and the
      platform holds no model credentials, so it reads the same config file and
      reports what it says (never a guess -- ``None`` when unreadable);
    * **whether it can act at all**: a window without a platform credential
      cannot claim a task, so it is not a candidate;
    * **whether it worked recently**: the platform saw the last attempt fail
      (provider error, missing binary, refused submission) and can say so
      instead of leaving the person to guess.

    Read-only; it writes no state and grants nothing.
    """
    registry = HarnessRegistry(database)
    listing = registry.listing()
    probes = {
        str(row["harness_id"]): dict(row)
        for row in database.read(
            "SELECT p.* FROM capability_probes p JOIN ("
            "  SELECT harness_id, MAX(rowid) AS latest FROM capability_probes GROUP BY harness_id"
            ") latest ON latest.latest = p.rowid"
        )
    }
    attempts = {
        str(row["owner"]): dict(row)
        for row in database.read(
            # 连上 tasks 取**任务**的状态：attempt 行不随任务收口往前走
            # （合入/放弃之后它仍停在 verifying / in_progress），只看 attempt
            # 会把一条早已结束的活说成「执行中」（2026-10-29 实测：窗口页对一条
            # 已放弃的活写「最近一次尝试 …（执行中）」）。
            "SELECT a.owner, a.task_id, a.attempt_id, a.status, a.created_at,"
            " t.status AS task_status FROM task_attempts a"
            " JOIN (SELECT owner, MAX(rowid) AS latest FROM task_attempts GROUP BY owner) latest"
            "  ON latest.latest = a.rowid"
            " LEFT JOIN tasks t ON t.task_id = a.task_id"
        )
    }
    failures: dict[str, str] = {}
    failure_seqs: dict[str, int] = {}
    failure_times: dict[str, str] = {}
    for row in database.read(
        "SELECT aggregate_id, payload_json, seq, created_at FROM task_events"
        " WHERE event_name IN ('abandon', 'release') ORDER BY seq DESC"
    ):
        # Newest first, and the first one wins.
        task_id = str(row["aggregate_id"])
        if task_id not in failures:
            failures[task_id] = str(row["payload_json"] or "")
            failure_seqs[task_id] = int(row["seq"])
            failure_times[task_id] = str(row["created_at"] or "")
    # A harness that delivered something *after* its last failure is working
    # again: the failure must not black-list it forever.
    successes: dict[str, int] = {}
    for row in database.read(
        "SELECT actor_id, MAX(seq) AS seq FROM task_events"
        " WHERE event_name = 'submit_result' GROUP BY actor_id"
    ):
        successes[str(row["actor_id"])] = int(row["seq"])
    entries: list[dict[str, Any]] = []
    evidence_dir = Path(database.path).parent / "formal-runs"
    # 在场（进程还在不在跑）：与注册状态是两件事。注册状态是**注册那一刻**的
    # 声明，进程被关掉它不会变 —— 拿它当「在线」会让界面报出假数字
    # （2026-10-29 实测：注册表 13 个，在跑的 worker 只有 7 个）。
    from app.adapter.presence import presence_snapshot  # local import: keeps the cycle out

    presence = presence_snapshot(database)
    for row in listing:
        harness_id = str(row["harness_id"])
        model = configured_model(harness_id)
        probe = probes.get(harness_id)
        attempt = attempts.get(harness_id)
        failure_reason = failures.get(str(attempt["task_id"])) if attempt else None
        # The failure *evidence* is the precise record (it names the error class
        # and whether the failure was retryable); the event reason is the
        # fallback for a failure recorded before the evidence existed.
        failure_detail: dict[str, Any] | None = None
        if attempt:
            try:
                failure_detail = json.loads(
                    (evidence_dir / f"{attempt['task_id']}.failure.json").read_text(
                        encoding="utf-8"
                    )
                )
            except (OSError, ValueError):
                failure_detail = None
        credential_count = int(row.get("credential_count") or 0)
        registered = bool(row.get("registration_version"))
        registered_status = str(row.get("status") or "")
        online = registered_status == "online"
        degraded = bool(probe["degraded"]) if probe else False
        here = presence.get(harness_id) or {}
        live = bool(here.get("live"))
        # 「在线」只认在场：进程没在跑，它就领不了活，也就不该算在线。
        effective_status = registered_status if live else "offline"
        # ``reasons`` carries a stable code plus a human-readable detail: the
        # office localises the code, and the detail keeps the exact fact.
        reasons: list[dict[str, str]] = []
        warnings: list[dict[str, str]] = []
        if not registered:
            reasons.append({"code": "not_registered", "detail": "not in the registry"})
        if not online:
            reasons.append(
                {"code": "offline", "detail": f"registration status: {row.get('status')}"}
            )
        if not live:
            # 进程不在跑 —— 这不是「窗口坏了」，是「没人起它」。说清楚是哪一种，
            # 人看到的是「要起 worker」，不是「这个窗口废了」。
            age = here.get("age_seconds")
            reasons.append(
                {
                    "code": "worker_not_running",
                    "detail": (
                        f"窗口进程不在运行（{int(age)} 秒前还在）"
                        if isinstance(age, int | float)
                        else "窗口进程不在运行"
                    ),
                }
            )
        if credential_count == 0:
            reasons.append({"code": "no_credential", "detail": "no platform credential"})
        if degraded:
            reasons.append(
                {"code": "self_reported_degraded", "detail": "the window reported degraded"}
            )
        recovered = False
        if attempt:
            last_failure_seq = failure_seqs.get(str(attempt["task_id"]))
            last_success_seq = successes.get(harness_id)
            if (
                last_failure_seq is not None
                and last_success_seq is not None
                and last_success_seq > last_failure_seq
            ):
                recovered = True
        # A failure is evidence about *that moment*. If nobody retried for a
        # while (no worker was running), it stops being evidence about **now**:
        # the provider may have been fixed since. So a stale failure is reported
        # as a warning with its age, and only a fresh one blocks the window.
        failure_age_minutes: float | None = None
        if attempt:
            failed_at = failure_times.get(str(attempt["task_id"]))
            if failed_at:
                try:
                    failed = datetime.fromisoformat(failed_at)
                    if failed.tzinfo is None:
                        failed = failed.replace(tzinfo=UTC)
                    failure_age_minutes = (datetime.now(UTC) - failed).total_seconds() / 60.0
                except ValueError:
                    failure_age_minutes = None
        failure_reason_text = ""
        if failure_detail and failure_detail.get("error_type"):
            failure_reason_text = (
                f"{failure_detail.get('error_type')}: "
                f"{str(failure_detail.get('retry_reason') or failure_detail.get('error') or '')[:120]}"
            )
        elif failure_reason and "retryable failure" in failure_reason:
            failure_reason_text = failure_reason[:140]
        stale_failure = (
            failure_reason_text
            and not recovered
            and failure_age_minutes is not None
            and failure_age_minutes > AVAILABILITY_FRESH_FAILURE_MINUTES
        )
        if failure_reason_text and not recovered and not stale_failure:
            # Only a failure that points at the **harness or its provider** says
            # this window cannot work now. A platform-side failure (a Git error,
            # a locked database) is the platform's problem, not the window's.
            if failure_detail is None or failure_detail.get("retryable") is True:
                reasons.append({"code": "last_attempt_failed", "detail": failure_reason_text})
        elif stale_failure:
            warnings.append(
                {
                    "code": "stale_last_failure",
                    "detail": f"{failure_reason_text}（{int(failure_age_minutes)} 分钟前，尚未复测）",
                }
            )
        entries.append(
            {
                "harness_id": harness_id,
                "provider": row.get("provider"),
                "adapter": row.get("adapter"),
                # 生效的在线状态：进程在跑才叫在线。
                "status": effective_status,
                # 注册时声明的状态（登记面）：进程停了它也不会变。
                "registered_status": registered_status,
                "live": live,
                "last_seen_at": here.get("seen_at"),
                "presence_age_seconds": here.get("age_seconds"),
                "registration_version": row.get("registration_version"),
                "credential_count": credential_count,
                "model": model["model"],
                "model_alias": model.get("model_alias"),
                "model_source": model["source"],
                # 人给这个窗口指定的模型来源（自带 / 额度池里的哪个模型），
                # 以及**人点头时那一档**（档位会变：免费额度改成收费之后，平台不再花它）。
                "model_mode": str(row.get("model_mode") or "cli"),
                "model_id": str(row["model_id"]) if row.get("model_id") else None,
                "model_tier": str(row["model_tier"]) if row.get("model_tier") else None,
                "degraded": degraded,
                "last_probe_at": probe["created_at"] if probe else None,
                "warnings": [
                    *(
                        [
                            {"code": "probe_warning", "detail": str(item)}
                            for item in (
                                json.loads(probe["warnings_json"])
                                if probe and probe.get("warnings_json")
                                else []
                            )
                        ]
                    ),
                    *warnings,
                ],
                "last_task_id": attempt["task_id"] if attempt else None,
                "last_attempt_status": attempt["status"] if attempt else None,
                # 这条活**现在**是什么状态（权威）。attempt 行不随任务收口往前走，
                # 所以界面要说"这个窗口在干什么"必须看这个，而不是 attempt.status。
                "last_task_status": attempt.get("task_status") if attempt else None,
                "recovered": recovered,
                "usable": not reasons,
                "reasons": reasons,
            }
        )
    return {"availability": entries}


def _pool_models() -> list[dict[str, Any]]:
    """额度池现在有哪些模型（每条带它属于哪一档）。

    池子是活的：额度会下线、配置会改，**档位也会变**（某个 free 改成 metered）。
    **读不到**就返回空清单 —— 空清单表示「查不到」，不是「一个模型都没有」，
    所以调用方不要拿它当「池子空了」来拒绝人。
    """
    from app.pool.service import PoolService  # local import: keeps the module cycle out

    try:
        return list(PoolService().models())
    except Exception:
        return []


@adapter.post("/model-selection")
def set_model_selection(
    body: schemas.ModelSelectionRequest,
    database: DatabaseDep,
    principal: _guard("harness:register"),
) -> dict[str, Any]:
    """人给某个窗口指定用哪个模型；下一轮这个窗口干活时，平台照办。

    权限复用 ``harness:register``（人可用）：这是**人**对部署的决定，harness 令牌
    改它一律 403（harness 改自己的模型 = 自己给自己批额度）。

    存之前先核对池子里有没有这个模型：存下一个池子里没有的模型，只会让界面显示
    「已保存」而下一轮悄悄回落 —— 那比当场拒绝更坏。
    """
    tier = ""
    if body.model_mode == "pool":
        models = _pool_models()
        available = {str(entry.get("id")) for entry in models}
        if available and body.model_id not in available:
            raise ApiError(
                "request.invalid",
                400,
                f"the pool has no model named {body.model_id} right now",
            )
        entry = next((item for item in models if str(item.get("id")) == body.model_id), None)
        tier = str((entry or {}).get("tier") or "")
        if tier == "user":
            # The human points **their own** model at this window: that IS the
            # consent -- but only for this window.  The platform still does not
            # spend that money on its own for any other window (2026-11-17:
            # pointing your own key at a window used to be refused afterwards
            # with "the user has not said yes yet", so the window never ran).
            from app.pool import user_keys  # local import: keeps the cycle out

            upstream_name = str((entry or {}).get("upstream") or "")
            if upstream_name.startswith("user:"):
                try:
                    user_keys.assign(upstream_name.split(":", 1)[1], body.harness_id)
                except user_keys.UserKeyError as error:
                    raise ApiError("request.invalid", 400, str(error)) from error
        if tier == model_choice.PAID_TIER and not body.paid_consent:
            # 按量计费：每调用一次都花钱。人没点头就不许花 —— 这一条写在服务端，
            # 界面点不点得到都不算数。
            raise ApiError(
                "model.paid_consent_required",
                409,
                "这个模型按量计费（每调用一次都花钱），要你明确点头才用它",
            )
    try:
        choice = model_choice.save_choice(
            database,
            harness_id=body.harness_id,
            model_mode=body.model_mode,
            model_id=body.model_id,
            model_tier=tier,
        )
    except model_choice.ModelChoiceError as error:
        raise ApiError("request.invalid", 400, str(error)) from error
    return {"selection": choice.as_dict()}


@adapter.get("/list_ready_tasks")
def list_ready_tasks(
    database: DatabaseDep,
    _principal: _guard("task:list_ready"),
    visibility: Annotated[str, Query(pattern="^(authorized|redacted)$")] = "authorized",
    group_id: Annotated[str | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict[str, Any]:
    """R10 §7 ``list_ready_tasks()`` -- the pull model's entry point.

    ``authorized`` answers the same ready-task listing the read API gives.
    ``redacted`` is refused loudly: R10 names the value once and §17 has not
    fixed what it hides, so answering as if something were redacted would be a
    lie. The 10a gap note (no auth layer yet) stays true for both.
    """
    if visibility != "authorized":
        raise ApiError(
            "request.invalid",
            422,
            "visibility=redacted is not implemented; R10 §17 defines redaction",
        )
    if _principal is not None:
        rows = eligible_tasks(
            database, harness_id=_principal.subject_id, group_id=group_id, limit=limit
        )
        return {"visibility": visibility, "count": len(rows), "tasks": rows}
    # changes_requested is claimable too (R10 §10 claim_for_revision, L449) --
    # a rework the pull model cannot see would stay a dead end.
    sql = "SELECT * FROM tasks WHERE status IN (?, ?)"
    params: list[Any] = [TaskStatus.READY.value, TaskStatus.CHANGES_REQUESTED.value]
    if group_id is not None:
        sql += " AND group_id = ?"
        params.append(group_id)
    sql += " ORDER BY task_id LIMIT ?"
    params.append(limit)
    rows = [dict(row) for row in database.read(sql, tuple(params))]
    return {"visibility": visibility, "count": len(rows), "tasks": rows}


@adapter.get("/context/{task_id}")
def read_context(
    task_id: str,
    database: DatabaseDep,
    service: SchedulerDep,
    _principal: _guard("task:context"),
    since_seq: Annotated[int, Query(ge=0)] = 0,
) -> dict[str, Any]:
    """R10 §7 ``read_context()``: the task's events from a cursor (§15).

    Context is the event log -- there is no second, private view of task state
    -- so this is the same page the read API serves, scoped to one task.
    """
    if not database.read("SELECT 1 FROM tasks WHERE task_id = ?", (task_id,)):
        raise NotFound(f"unknown task: {task_id}")
    page = _event_page(service, since_seq=since_seq, limit=200, task_id=task_id)
    task = service.get_task(task_id)
    snapshots = database.read(
        "SELECT content_json FROM plan_snapshots WHERE snapshot_id = ?", (task["plan_snapshot_id"],)
    )
    import json

    spec = (
        next(
            (x for x in json.loads(snapshots[0][0]).get("tasks", []) if x.get("id") == task_id), {}
        )
        if snapshots
        else {}
    )
    # R10 §10 ``claim_for_revision``: a rework needs the reviewer's findings, not
    # only their hash. The review row is the record of the review, so serving it
    # here is still "the event log and nothing else private" -- without it the
    # reworking harness re-runs the identical goal and the loop cannot converge.
    latest = database.read(
        "SELECT review_id, verdict, reviewer_harness_id, findings_json, completed_seq"
        " FROM reviews WHERE task_id = ? AND status = 'completed'"
        " ORDER BY completed_seq DESC, review_id DESC LIMIT 1",
        (task_id,),
    )
    review = (
        {
            "review_id": str(latest[0]["review_id"]),
            "verdict": latest[0]["verdict"],
            "reviewer_harness_id": latest[0]["reviewer_harness_id"],
            "findings": json.loads(latest[0]["findings_json"])
            if latest[0]["findings_json"]
            else [],
            "completed_seq": latest[0]["completed_seq"],
        }
        if latest
        else None
    )
    return {"task_id": task_id, "task": task, "spec": spec, "review": review, **page}


@adapter.post("/claim")
def claim(
    body: schemas.ClaimRequestModel,
    database: DatabaseDep,
    response: Response,
    request: Request,
    principal: _guard("task:claim"),
):
    bind_declared(principal, body.harness_id, key="task:claim", database=database, request=request)
    result = ClaimService(database, request.app.state.canonical_repo).claim(
        ClaimRequest(
            claim_request_id=body.claim_request_id,
            harness_id=body.harness_id,
            task_ids=tuple(body.task_ids),
            partial_allowed=body.partial_allowed,
            payload_hash=body.payload_hash,
        )
    )
    if result.replayed:
        response.headers["Idempotency-Replayed"] = "true"
    if result.created_seq is not None:
        response.headers["X-Event-Seq"] = str(result.created_seq)
    return result.as_json()


@adapter.post("/heartbeat")
def heartbeat(
    body: schemas.HeartbeatRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:heartbeat"),
) -> dict[str, Any]:
    bind_task_owner(
        principal, task_id=body.task_id, key="task:heartbeat", database=database, request=request
    )
    with database.transaction() as conn:
        lease_until = renew_lease(
            conn,
            task_id=body.task_id,
            attempt_id=body.attempt_id,
            lease_token=body.lease_token,
            fencing_epoch=body.fencing_epoch,
        )
        if body.progress_hash is not None:
            # The stuck sweep's fingerprint reads this (§7's progress_hash had
            # no producer before sweeper-aging-stuck); same transaction as the
            # renewal that authorised the write.
            conn.execute(
                "UPDATE tasks SET progress_hash = ? WHERE task_id = ?",
                (body.progress_hash, body.task_id),
            )
    return {
        "task_id": body.task_id,
        "attempt_id": body.attempt_id,
        "fencing_epoch": body.fencing_epoch,
        "lease_until": lease_until,
    }


@adapter.post("/submit_result")
def submit_result(
    body: schemas.SubmitResultRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:submit_result"),
) -> dict[str, Any]:
    bind_task_owner(
        principal,
        task_id=body.task_id,
        key="task:submit_result",
        database=database,
        request=request,
    )
    record = service.submit_result(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
        completion=body.completion,
    )
    return {
        "task_id": body.task_id,
        "attempt_id": body.attempt_id,
        "event": record.event_name,
        "seq": record.seq,
        "lease_released": True,
    }


@adapter.post("/publish_task_branch")
def publish_task_branch(
    body: schemas.PublishTaskBranchRequest,
    request: Request,
    database: DatabaseDep,
    principal: _guard("task:publish_branch"),
) -> dict[str, Any]:
    """The only way an agent gitdir's objects reach canonical (R10 §13)."""
    bind_task_owner(
        principal,
        task_id=body.task_id,
        key="task:publish_branch",
        database=database,
        request=request,
    )
    bind_branch_subject(
        principal, body.branch, key="task:publish_branch", database=database, request=request
    )
    result = PublishProxy(database, request.app.state.canonical_repo).publish_task_branch(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        branch=body.branch,
        commit=body.commit,
        fencing_epoch=body.fencing_epoch,
        idempotency_key=body.idempotency_key,
    )
    return result.as_json()


@adapter.post("/request_help")
def request_help(
    body: schemas.AttemptAction,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:request_help"),
) -> dict[str, Any]:
    bind_task_owner(
        principal,
        task_id=body.task_id,
        key="task:request_help",
        database=database,
        request=request,
    )
    return service.request_help(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
        reason=body.reason,
    )


@adapter.post("/ask_human")
def ask_human(
    body: schemas.AskHumanRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:ask_human"),
) -> dict[str, Any]:
    """R10 §7's 14th verb, promoted in human-ops.

    The attempt context is required like the other harness write verbs: the
    §13 owner guard is what keeps a stale harness from parking a task that has
    changed hands. §18's token rules (harness tokens get 403 on human
    decisions) landed with auth-layer: the harness face is token-checked, and
    the human face lives on /human/*.
    """
    bind_declared(
        principal, body.harness_id, key="task:ask_human", database=database, request=request
    )
    bind_task_owner(
        principal,
        task_id=body.task_id,
        key="task:ask_human",
        database=database,
        request=request,
    )
    return service.ask_human(
        task_id=body.task_id,
        question=body.question,
        options=body.options,
        actor=body.harness_id,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
    )


@adapter.post("/report_blocked")
def report_blocked(
    body: schemas.ReportBlockedRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:report_blocked"),
) -> dict[str, Any]:
    bind_task_owner(
        principal,
        task_id=body.task_id,
        key="task:report_blocked",
        database=database,
        request=request,
    )
    return service.report_blocked(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
        blocker_ref=body.blocker_ref,
    )


@adapter.post("/accept_help")
def accept_help(
    body: schemas.HelpVoteRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:accept_help"),
) -> dict[str, Any]:
    """§7 collaborator side; not owner-scoped, so no attempt context rides along."""
    bind_declared(
        principal, body.harness_id, key="task:accept_help", database=database, request=request
    )
    return service.accept_help(
        task_id=body.task_id, help_id=body.help_id, collaborator=body.harness_id
    )


@adapter.post("/reject_help")
def reject_help(
    body: schemas.HelpVoteRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:reject_help"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="task:reject_help", database=database, request=request
    )
    return service.reject_help(
        task_id=body.task_id, help_id=body.help_id, collaborator=body.harness_id
    )


@adapter.post("/resolve_help")
def resolve_help(
    body: schemas.HelpVoteRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:resolve_help"),
) -> dict[str, Any]:
    """§10 ``help_resolved``; the **collaborator** closes it, not the owner.

    Same no-owner-scope shape as accept/reject: any registered member may
    answer a help request, and the service re-checks the state and the open
    ``help_id`` inside one transaction, so a stale id or a task that already
    moved on is a 409 rather than a silent overwrite.
    """
    bind_declared(
        principal, body.harness_id, key="task:resolve_help", database=database, request=request
    )
    return service.resolve_help(
        task_id=body.task_id, help_id=body.help_id, collaborator=body.harness_id
    )


@adapter.post("/split_task")
def split_task(
    body: schemas.SplitTaskRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:split"),
) -> dict[str, Any]:
    """Owner-fenced like the other harness write verbs (the split guard is
    "human or owner initiated"; the human side of that clause has no route in
    v1 -- recorded in the adapter-verbs card)."""
    bind_declared(principal, body.harness_id, key="task:split", database=database, request=request)
    bind_task_owner(
        principal, task_id=body.task_id, key="task:split", database=database, request=request
    )
    return service.split_task(
        task_id=body.task_id,
        child_specs=body.child_specs,
        idempotency_key=body.idempotency_key,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
    )


@adapter.post("/release")
def release(
    body: schemas.AttemptAction,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:release"),
) -> dict[str, Any]:
    bind_task_owner(
        principal, task_id=body.task_id, key="task:release", database=database, request=request
    )
    outcome = service.release(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
        reason=body.reason,
    )
    # The attempt gave the work back without producing anything (R10 §10
    # ``release``).  The §39 authorization was marked used when that attempt
    # was opened, so it has to be handed back: otherwise the task is ready
    # again but **nobody** may claim it -- the gate refuses it and the
    # administrator has no second round to give.
    returned = _allocation(database).return_authorization(
        attempt_id=body.attempt_id,
        reason=body.reason,
    )
    if returned is not None:
        outcome = {**outcome, "authorization_returned": returned}
    return outcome


@adapter.post("/abandon")
def abandon(
    body: schemas.AttemptAction,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:abandon"),
) -> dict[str, Any]:
    bind_task_owner(
        principal, task_id=body.task_id, key="task:abandon", database=database, request=request
    )
    outcome = service.abandon(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        fencing_epoch=body.fencing_epoch,
        reason=body.reason,
        acceptance=body.acceptance,
    )
    # 放弃是本次执行的真实失败结果；stale/lease 超时仍可重试，不在此写经验。
    try:
        task = service.get_task(body.task_id)
        spec = task.get("spec") if isinstance(task.get("spec"), dict) else {}
        attempt = database.read(
            "SELECT owner, head_commit FROM task_attempts WHERE attempt_id = ? AND task_id = ?",
            (body.attempt_id, body.task_id),
        )
        project, category, summary = _experience_context(task, spec)
        ExperienceStore(Path(settings.data_dir) / "admin" / "experience.json").record_abandoned(
            project=project,
            task_category=category,
            executor=str(attempt[0]["owner"]) if attempt else "unassigned",
            spec_summary=summary,
            reason=body.reason,
            contract_id=body.task_id,
            diff_hash=str(attempt[0]["head_commit"] or "") if attempt else "",
        )
        outcome["experience_recorded"] = True
    except (ExperienceStoreError, TypeError, ValueError, OSError):
        # 主状态已经成功变更；返回显式失败标记，不反噬、不伪装已落盘。
        outcome["experience_recorded"] = False
    return outcome


# ------------------------------------------------------------------- human


@human.post("/resume")
def human_resume(
    body: schemas.HumanResumeRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:resume"),
) -> dict[str, Any]:
    """§18 human.resume: same attempt, same epoch, fresh development lease."""
    bind_declared(principal, body.decided_by, key="task:resume", database=database, request=request)
    return service.resume(task_id=body.task_id, decided_by=body.decided_by, answer=body.answer)


@human.post("/reopen")
def human_reopen(
    body: schemas.HumanReopenRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:reopen"),
) -> dict[str, Any]:
    bind_declared(principal, body.decided_by, key="task:reopen", database=database, request=request)
    return service.reopen(task_id=body.task_id, decided_by=body.decided_by, answer=body.answer)


@human.post("/reopen_for_changes")
def human_reopen_for_changes(
    body: schemas.HumanReopenForChangesRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:reopen"),
) -> dict[str, Any]:
    """人不同意已经通过审阅的那一版：打回返工（R10 §10 的 `approved → changes_requested`）。

    **默认放行**：approved 之后合入照常走；这条接口只在"人明确不同意"时才用。理由必填，
    并且会写进事件 —— 推翻一个已经做出的判断，事后要答得出为什么。
    """
    bind_declared(principal, body.decided_by, key="task:reopen", database=database, request=request)
    return service.reopen_for_changes(
        task_id=body.task_id, decided_by=body.decided_by, reason=body.reason
    )


@human.post("/confirm_release")
def human_confirm_release(
    body: schemas.HumanConfirmReleaseRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:confirm_release"),
) -> dict[str, Any]:
    """人给一版已通过的活留一条「我看过并点头」的痕迹 —— **不动状态**，默认通过照旧。

    为什么单开一条而不是复用「打回」：打回是推翻决定，这条是**确认决定**；两者都只在
    `approved` 上发生，但一个会改状态、一个不会。写进 `task_decisions`
    （scope `approved_release`），与 `attempt_budget_override` 同一个套路。
    """
    bind_declared(
        principal, body.decided_by, key="task:confirm_release", database=database, request=request
    )
    return service.confirm_release(task_id=body.task_id, decided_by=body.decided_by, note=body.note)


@human.post("/attempt_budget_override")
def human_attempt_budget_override(
    body: schemas.HumanAttemptBudgetOverrideRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:attempt_budget_override"),
) -> dict[str, Any]:
    """Give a task whose attempt budget is spent **one more chance**.

    R10 §8 refuses the plain loop-back: the next claim would be refused by
    the same budget guard.  Only the human can say "give it one more try" --
    the platform does not grant it to itself, and neither does the
    administrator harness.

    No task state moves here (the task stays where it is); only the claim
    guard learns that one more attempt is allowed.  No new event name either:
    the decision row is the audit trail.
    """
    bind_declared(
        principal,
        body.decided_by,
        key="task:attempt_budget_override",
        database=database,
        request=request,
    )
    return _human(database).grant_attempt_budget_override(
        task_id=body.task_id,
        decided_by=body.decided_by,
        reason=body.reason,
    )


@human.post("/review_same_provider")
def human_review_same_provider(
    body: schemas.HumanReviewSameProviderRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("review:same_provider"),
) -> dict[str, Any]:
    """Open the same-provider review channel for one task.

    ``review_policy`` stays ``cross_provider``; this is a per-task authorization
    by a human, only while the task is awaiting review. The review record then
    carries ``provider_confirmed_by`` and ``provider_override_decision_id``, so
    the audit trail keeps the difference from a cross-provider review.

    Without it, a task whose owner provider has no cross-provider reviewer on
    the platform is stuck: the administrator keeps being refused
    (``review.cross_provider_required``) and nothing tells the owner why.
    """
    bind_declared(
        principal,
        body.decided_by,
        key="review:same_provider",
        database=database,
        request=request,
    )
    return _human(database).grant_review_same_provider(
        task_id=body.task_id,
        decided_by=body.decided_by,
        reason=body.reason,
    )


@human.post("/merge")
def human_merge(
    body: schemas.HumanMergeRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("merge:confirm"),
) -> dict[str, Any]:
    """人明确确认之后合入主树（§17「merge/integration write：需二次确认」）。

    平台此前没有给合并留 HTTP 面：审批通过之后由运行环自动合。那等于"谁都没按这个
    键" —— 出问题时说不清是谁让它进的主树。这个路由把这一步变成**人的明确动作**：

    * 只认人类令牌（`merge:confirm`），管理员 harness 与成员都拿不到；
    * 二次确认是手敲 commit：与分支头不一致直接拒，逼人看清要合的是哪一版；
    * 真正写集成分支的仍是 Merge Worker（单写者不变），闸门一条都不跳。

    也就是说：**决定权回到了人手里，写权限没有散出去。**
    """
    bind_declared(
        principal,
        body.decided_by,
        key="merge:confirm",
        database=database,
        request=request,
    )
    rows = database.read(
        "SELECT status, current_attempt_id, group_id FROM tasks WHERE task_id = ?",
        (body.task_id,),
    )
    if not rows:
        raise ApiError("resource.not_found", 404, f"unknown task: {body.task_id}")
    task = dict(rows[0])
    if str(task["status"]) != TaskStatus.APPROVED.value:
        raise ApiError(
            "merge.not_approved",
            409,
            f"{body.task_id} is {task['status']}, not approved;"
            " review must pass before anything is merged",
        )
    attempt_id = task["current_attempt_id"]
    if not attempt_id:
        raise ApiError("merge.no_attempt", 409, f"{body.task_id} has no current attempt")
    # 归档的 workspace 不等于分支不存在：任务交付后 worktree 会被回收
    # （status=archived），但它的分支还留在 canonical 里等合并。只认 active 的话，
    # 人一旦在评审期间回收了工作树，这条活就永远合不了（实测 2026-11-27：
    # FD-05f2860bc495958e 评审通过两天后合并被 merge.no_branch 拒）。
    # 优先 active（还在写的优先合最新的），没有就退到最近一条有分支的记录；
    # 分支是否真的存在由下面的 ref_commit 校验兜底。
    workspace = database.read(
        "SELECT branch FROM workspaces"
        " WHERE attempt_id = ? AND branch IS NOT NULL AND branch <> ''"
        " ORDER BY (status = 'active') DESC, rowid DESC LIMIT 1",
        (str(attempt_id),),
    )
    if not workspace:
        raise ApiError(
            "merge.no_branch", 409, f"no workspace ever recorded a branch for {attempt_id}"
        )
    branch = str(workspace[0]["branch"])

    repo = getattr(request.app.state, "canonical_repo", None) or CanonicalRepo.from_settings()
    commit = repo.ref_commit(f"refs/heads/{branch}")
    if commit is None:
        raise ApiError("merge.no_branch", 409, f"branch {branch} does not exist in canonical")
    # 二次确认：人要敲的是**现在真的会被合的那个 commit**。
    confirmed = body.confirm_commit.strip()
    if not (commit == confirmed or commit.startswith(confirmed)):
        raise ApiError(
            "merge.confirm_mismatch",
            400,
            f"commit to merge is {commit}; the confirmation said {confirmed}."
            " Type the commit you are merging.",
            details={"commit": commit, "branch": branch},
        )

    runtime_policy = load_runtime_policy(settings.runtime_policy_file, repo=repo)
    worker = MergeWorker(
        database,
        repo,
        policy=runtime_policy.merge_policy(),
        # 闸门必须按**目标工作树**重新解析 profile（那是命令真正要跑的那棵树），
        # 而不是平台仓库 integration 里那份。见 045e：repo_source 为 null 时
        # 检查的根本不是被测仓库。
        policy_resolver=runtime_policy.resolve_for_worktree,
    )
    outcome = worker.merge(
        task_id=body.task_id,
        attempt_id=str(attempt_id),
        commit=commit,
        branch=branch,
    )
    return {**outcome.as_json(), "confirmed_by": body.decided_by, "branch": branch}


@human.post("/release")
def human_release(
    body: schemas.HumanReleaseRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:release_escalated"),
) -> dict[str, Any]:
    bind_declared(
        principal,
        body.decided_by,
        key="task:release_escalated",
        database=database,
        request=request,
    )
    return service.release(
        task_id=body.task_id,
        decided_by=body.decided_by,
        budget_override=body.budget_override,
        reason=body.reason,
    )


@human.post("/adjudicate")
def human_adjudicate(
    body: schemas.HumanAdjudicateRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:adjudicate"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.decided_by, key="task:adjudicate", database=database, request=request
    )
    return service.adjudicate(
        task_id=body.task_id,
        decided_by=body.decided_by,
        question=body.question,
        options=body.options,
    )


@human.post("/cancel")
def human_cancel(
    body: schemas.HumanCancelRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:cancel"),
) -> dict[str, Any]:
    bind_declared(principal, body.decided_by, key="task:cancel", database=database, request=request)
    return service.cancel(task_id=body.task_id, decided_by=body.decided_by, reason=body.reason)


@management.post("/tasks/{task_id}/cancel")
def admin_cancel(
    task_id: str,
    body: schemas.AdminCancelRequest,
    service: HumanDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("task:cancel"),
) -> dict[str, Any]:
    """Cancel as the administrator harness, not as a human.

    §17 gives ``task:cancel`` to the human administrator. The deployment's
    administrator is a harness subject, so this route records
    ``_actor_type(principal)`` -- a harness decision stays a harness decision.
    The edge itself is unchanged (`cancel` / `human.cancel` already exist).
    """
    bind_declared(principal, body.decided_by, key="task:cancel", database=database, request=request)
    return service.cancel(
        task_id=task_id,
        decided_by=body.decided_by,
        reason=body.reason,
        actor_type=_actor_type(principal),
    )


# ------------------------------------------------------------------ review


@review.post("/claim")
def review_claim(
    body: schemas.ReviewClaimRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("review:claim"),
) -> dict[str, Any]:
    """R10 §21 ``review.claim``: take the review lease, independent of development."""
    bind_declared(
        principal,
        body.reviewer_harness_id,
        key="review:claim",
        database=database,
        request=request,
    )
    return service.review_claim(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        reviewer_harness_id=body.reviewer_harness_id,
        review_id=body.review_id,
    )


@review.post("/submit")
def review_submit(
    body: schemas.ReviewSubmitRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("review:submit"),
) -> dict[str, Any]:
    bind_declared(
        principal,
        body.reviewer_harness_id,
        key="review:submit",
        database=database,
        request=request,
    )
    return service.submit_review(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        reviewer_harness_id=body.reviewer_harness_id,
        verdict=body.verdict,
        reviewed_commit=body.reviewed_commit,
        review_revision=body.review_revision,
        findings=body.findings,
        review_id=body.review_id,
    )


@human.post("/review/claim")
def human_review_claim(
    body: schemas.HumanReviewClaimRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("review:human_claim"),
) -> dict[str, Any]:
    bind_declared(
        principal,
        body.decided_by,
        key="review:human_claim",
        database=database,
        request=request,
    )
    return service.review_claim(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        reviewer_harness_id=body.decided_by,
        review_id=body.review_id,
        reviewer_kind="human",
    )


@human.post("/review/submit")
def human_review_submit(
    body: schemas.HumanReviewSubmitRequest,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("review:human_submit"),
) -> dict[str, Any]:
    bind_declared(
        principal,
        body.decided_by,
        key="review:human_submit",
        database=database,
        request=request,
    )
    return service.submit_review(
        task_id=body.task_id,
        attempt_id=body.attempt_id,
        reviewer_harness_id=body.decided_by,
        verdict=body.verdict,
        reviewed_commit=body.reviewed_commit,
        review_revision=body.review_revision,
        findings=body.findings,
        review_id=body.review_id,
        reviewer_kind="human",
        require_lease=True,
    )


# --------------------------------------------------- allocation 分配与传阅


@allocation.post("/circulation/open")
def open_circulation(
    body: schemas.CirculationOpenRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("circulation:start"),
) -> dict[str, Any]:
    """R10 §39 ``circulation.opened``: publish the plan draft and this round's reviewers.

    This is the step the owner asked for in plain language: the admin finishes a plan,
    then it is passed to *other* harnesses to review before anyone is assigned work.
    """
    bind_declared(
        principal, body.opened_by, key="circulation:start", database=database, request=request
    )
    return _allocation(database).open_circulation(
        group_id=body.group_id,
        plan_id=body.plan_id,
        plan_snapshot_id=body.plan_snapshot_id,
        reviewer_harness_ids=body.reviewer_harness_ids,
        opened_by=body.opened_by,
        deadline_at=body.deadline_at,
    )


@allocation.get("/circulation")
def list_circulation_rounds(
    database: DatabaseDep,
    group_id: Annotated[str | None, Query()] = None,
    state: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    """The circulation rounds of a group (and their comments).

    The write side existed; the read side did not, so the administrator (and
    the member that has to review) had no way to ask "is there a round waiting
    for me?".
    """
    sql = "SELECT * FROM circulation_rounds"
    clauses: list[str] = []
    params: list[object] = []
    if group_id:
        clauses.append("group_id = ?")
        params.append(group_id)
    if state:
        clauses.append("state = ?")
        params.append(state)
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY opened_at DESC"
    rounds = []
    for row in database.read(sql, tuple(params)):
        reviews = database.read(
            "SELECT harness_id, body, submitted_at FROM circulation_reviews"
            " WHERE circulation_id = ? AND round_no = ? ORDER BY submitted_at",
            (str(row["circulation_id"]), int(row["round_no"])),
        )
        rounds.append(
            {
                "circulation_id": str(row["circulation_id"]),
                "group_id": str(row["group_id"]),
                "plan_id": str(row["plan_id"]),
                "plan_snapshot_id": str(row["plan_snapshot_id"]),
                "round_no": int(row["round_no"]),
                "state": str(row["state"]),
                "opened_by": str(row["opened_by"] or ""),
                "reviewer_harness_ids": json.loads(str(row["reviewer_harness_ids_json"] or "[]")),
                "reviews": [
                    {
                        "harness_id": str(review["harness_id"]),
                        "body": str(review["body"] or ""),
                        "submitted_at": str(review["submitted_at"] or ""),
                    }
                    for review in reviews
                ],
            }
        )
    return {"rounds": rounds}


@allocation.get("/circulation/{circulation_id}")
def read_circulation_round(
    circulation_id: str,
    database: DatabaseDep,
) -> dict[str, Any]:
    """One circulation round with the comments it collected."""
    rows = database.read(
        "SELECT * FROM circulation_rounds WHERE circulation_id = ?", (circulation_id,)
    )
    if not rows:
        raise NotFound(f"unknown circulation round: {circulation_id}")
    row = rows[0]
    reviews = database.read(
        "SELECT harness_id, body, submitted_at FROM circulation_reviews"
        " WHERE circulation_id = ? AND round_no = ? ORDER BY submitted_at",
        (circulation_id, int(row["round_no"])),
    )
    return {
        "circulation_id": circulation_id,
        "group_id": str(row["group_id"]),
        "plan_id": str(row["plan_id"]),
        "plan_snapshot_id": str(row["plan_snapshot_id"]),
        "round_no": int(row["round_no"]),
        "state": str(row["state"]),
        "opened_by": str(row["opened_by"] or ""),
        "reviewer_harness_ids": json.loads(str(row["reviewer_harness_ids_json"] or "[]")),
        "reviews": [
            {
                "harness_id": str(review["harness_id"]),
                "body": str(review["body"] or ""),
                "submitted_at": str(review["submitted_at"] or ""),
            }
            for review in reviews
        ],
    }


@allocation.post("/circulation/review")
def submit_circulation_review(
    body: schemas.CirculationReviewRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("circulation:review"),
) -> dict[str, Any]:
    """R10 §39 ``circulation.review_submitted``: a named reviewer gives this round's opinion."""
    bind_declared(
        principal, body.harness_id, key="circulation:review", database=database, request=request
    )
    return _allocation(database).submit_circulation_review(
        circulation_id=body.circulation_id,
        harness_id=body.harness_id,
        body=body.body,
        material_hash=body.material_hash,
    )


@allocation.post("/circulation/close")
def close_circulation(
    body: schemas.CirculationRoundRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("circulation:close"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="circulation:close", database=database, request=request
    )
    return _allocation(database).close_circulation_round(
        circulation_id=body.circulation_id, closed_by=body.harness_id
    )


@allocation.post("/circulation/revise")
def revise_circulation(
    body: schemas.CirculationRoundRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("circulation:revise"),
) -> dict[str, Any]:
    """R10 §39 ``circulation.revised``: fold this round's opinions in, open the next round."""
    bind_declared(
        principal, body.harness_id, key="circulation:revise", database=database, request=request
    )
    return _allocation(database).revise_circulation(
        circulation_id=body.circulation_id,
        revised_by=body.harness_id,
        reviewer_harness_ids=body.reviewer_harness_ids,
    )


@allocation.post("/circulation/complete")
def complete_circulation(
    body: schemas.CirculationRoundRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("circulation:complete"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="circulation:complete", database=database, request=request
    )
    return _allocation(database).complete_circulation(
        circulation_id=body.circulation_id, completed_by=body.harness_id
    )


@allocation.post("/circulation/cancel")
def cancel_circulation(
    body: schemas.CirculationRoundRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("circulation:complete"),
) -> dict[str, Any]:
    """Void the plan: in-flight circulation and unexecuted allocations lapse together."""
    bind_declared(
        principal, body.harness_id, key="circulation:complete", database=database, request=request
    )
    return _allocation(database).cancel_circulation(
        circulation_id=body.circulation_id, cancelled_by=body.harness_id, reason=body.reason
    )


@allocation.post("/round/open")
def open_allocation_round(
    body: schemas.AllocationOpenRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:open"),
) -> dict[str, Any]:
    """Open an allocation round. §39 硬规则 1 (hard gate): the snapshot must have a
    completed circulation round first -- an unreviewed plan is refused, not warned."""
    bind_declared(
        principal, body.opened_by, key="allocation:open", database=database, request=request
    )
    return _allocation(database).open_allocation_round(
        group_id=body.group_id,
        plan_snapshot_id=body.plan_snapshot_id,
        opened_by=body.opened_by,
        deadline_at=body.deadline_at,
    )


@allocation.post("/round/close")
def close_allocation_round(
    body: schemas.AllocationRoundRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:close"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="allocation:close", database=database, request=request
    )
    return _allocation(database).close_allocation_round(
        round_id=body.round_id, closed_by=body.harness_id
    )


@allocation.post("/application")
def submit_application(
    body: schemas.ApplicationSubmitRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:submit"),
) -> dict[str, Any]:
    """R10 §39 ``application.submitted``: "I want these tasks", plus one material version.

    §39 硬规则 2: this creates no owner, attempt, lease or worktree. Applying is not claiming.
    """
    bind_declared(
        principal, body.harness_id, key="allocation:submit", database=database, request=request
    )
    return _allocation(database).submit_application(
        round_id=body.round_id,
        harness_id=body.harness_id,
        task_ids=body.task_ids,
        reason=body.reason,
        body=body.body,
        instance_id=body.instance_id,
    )


@allocation.post("/application/update")
def update_application(
    body: schemas.ApplicationUpdateRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:submit"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="allocation:submit", database=database, request=request
    )
    return _allocation(database).update_application(
        application_id=body.application_id,
        harness_id=body.harness_id,
        expected_revision=body.expected_revision,
        reason=body.reason,
        body=body.body,
        task_ids=body.task_ids,
    )


@allocation.post("/application/withdraw")
def withdraw_application(
    body: schemas.ApplicationWithdrawRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:submit"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="allocation:submit", database=database, request=request
    )
    return _allocation(database).withdraw_application(
        application_id=body.application_id, harness_id=body.harness_id
    )


@allocation.post("/material/request")
def request_material(
    body: schemas.AllocationMaterialRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:material"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.requested_by, key="allocation:material", database=database, request=request
    )
    return _allocation(database).request_material(
        round_id=body.round_id,
        task_id=body.task_id,
        requested_by=body.requested_by,
        reason=body.reason,
    )


@allocation.post("/decision")
def decide_allocation(
    body: schemas.AllocationDecisionRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:decide"),
) -> dict[str, Any]:
    """R10 §39 ``allocation.decision_made``: pick a candidate for one task.

    §39 硬规则 3 (回避) lives in the service: a decider who competes for this task is
    refused, and the refusal says to hand it to the group owner -- not to pick someone else.
    """
    bind_declared(
        principal, body.decided_by, key="allocation:decide", database=database, request=request
    )
    return _allocation(database).decide(
        round_id=body.round_id,
        task_id=body.task_id,
        application_id=body.application_id,
        decided_by=body.decided_by,
        expected_revision=body.expected_revision,
        reason=body.reason,
        compared_harness_ids=body.compared_harness_ids,
    )


@allocation.post("/decision/defer")
def defer_allocation(
    body: schemas.AllocationDeferRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:decide"),
) -> dict[str, Any]:
    """R10 §39 ``allocation.decision_deferred``: decide *not* to assign yet, and say why."""
    bind_declared(
        principal, body.decided_by, key="allocation:decide", database=database, request=request
    )
    return _allocation(database).defer_decision(
        round_id=body.round_id,
        task_id=body.task_id,
        decided_by=body.decided_by,
        reason=body.reason,
    )


@allocation.post("/invite")
def invite_assignment(
    body: schemas.AssignmentInviteRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("allocation:decide"),
) -> dict[str, Any]:
    """R10 §39 ``assignment.invited``: hand an (unapplied-for) task to a named harness."""
    bind_declared(
        principal, body.invited_by, key="allocation:decide", database=database, request=request
    )
    return _allocation(database).invite(
        round_id=body.round_id,
        task_id=body.task_id,
        harness_id=body.harness_id,
        invited_by=body.invited_by,
        reason=body.reason,
    )


@allocation.post("/accept")
def accept_assignment(
    body: schemas.AssignmentResolveRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("assignment:accept"),
) -> dict[str, Any]:
    """R10 §39 ``assignment.accepted``: the *selected harness itself* confirms it takes the task."""
    bind_declared(
        principal, body.harness_id, key="assignment:accept", database=database, request=request
    )
    return _allocation(database).accept_assignment(
        allocation_id=body.allocation_id, harness_id=body.harness_id
    )


@allocation.post("/decline")
def decline_assignment(
    body: schemas.AssignmentResolveRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("assignment:decline"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.harness_id, key="assignment:decline", database=database, request=request
    )
    return _allocation(database).decline_assignment(
        allocation_id=body.allocation_id, harness_id=body.harness_id
    )


@allocation.post("/revoke")
def revoke_assignment(
    body: schemas.AssignmentRevokeRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("assignment:revoke"),
) -> dict[str, Any]:
    """R10 §39 ``assignment.revoked``: §17 gives the owner (and the delegated admin) this
    control -- but only over an assignment nobody has claimed yet."""
    bind_declared(
        principal, body.revoked_by, key="assignment:revoke", database=database, request=request
    )
    return _allocation(database).revoke_assignment(
        allocation_id=body.allocation_id,
        expected_revision=body.expected_revision,
        revoked_by=body.revoked_by,
        reason=body.reason,
    )


@allocation.get("/authorization")
def read_claim_authorization(
    database: DatabaseDep,
    request: Request,
    task_id: str,
    harness_id: str,
    expected_revision: int | None = None,
    principal: _guard("claim:authorized") = None,  # noqa: RUF013 - FastAPI Depends 占位
) -> dict[str, Any]:
    """R10 §39 硬规则 2 / §17 ``claim:authorized``: is there an authorization to claim this?

    ``{"authorized": false}`` is a 200, not a 403: "you have no authorization" is an answer,
    and the caller (adapter/UI) decides how to phrase it. A *stale* ``expected_revision``
    is refused, because that is "working from an outdated authorization".
    """
    bind_declared(principal, harness_id, key="claim:authorized", database=database, request=request)
    authorization = _allocation(database).claim_authorization(
        task_id=task_id, harness_id=harness_id, expected_revision=expected_revision
    )
    return {"authorized": authorization is not None, "allocation": authorization}


@read.get("/allocation/candidates")
def list_allocation_candidates(
    database: DatabaseDep, round_id: str, task_id: str
) -> dict[str, Any]:
    """Read the frozen candidate set for one task (the decision screen's input).

    Read-only and deliberately open like the other ``/read`` endpoints: it shows what the
    admin already published, and the decision itself still needs ``allocation:decide``.
    """
    return {"candidates": _allocation(database).list_candidates(round_id=round_id, task_id=task_id)}


@read.get("/allocation/rounds")
def list_allocation_rounds(
    database: DatabaseDep,
    group_id: Annotated[str | None, Query()] = None,
    state: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    """The allocation rounds of a group: which tasks, who applied, who was assigned.

    The write side existed from the start; this read side did not, so the two
    people who need it could not see it:

    * a **member** has to know "there is a round waiting for my application"
      before it can apply at all;
    * the **administrator** has to know "who applied for this task" before it
      can decide.

    Read-only: it reports what the platform already holds and grants nothing.
    """
    return {"rounds": _allocation(database).list_rounds(group_id=group_id, state=state)}


# --------------------------------------------------------------- admin harness


@adapter.post("/admin/refine")
def admin_refine(
    body: schemas.AdminRefineRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("admin:refine"),
) -> dict[str, Any]:
    """Turn the group owner's natural-language requirement into task specs.

    The refinement itself is the admin harness's own model call; this route only
    carries it and leaves the exchange in the group conversation. It deliberately
    does NOT dispatch: writing task state is ``plan:approve``, a separate
    decision with its own permission key.

    Responds with ``status: "ok"`` (validated specs) or ``status: "needs_owner"``
    (the admin asked the owner instead of guessing). The second is a normal 200:
    refusing to guess is the required behaviour, not a server error.
    """
    admin_id = _admin_subject(principal)
    if HarnessRegistry(database).current(admin_id) is None:
        raise ApiError(
            "admin.not_registered",
            409,
            f"administrator harness {admin_id!r} is not in the registry;"
            " register it before it can refine requirements",
        )
    if not database.read("SELECT 1 FROM groups WHERE group_id = ?", (body.group_id,)):
        raise ApiError("group.not_found", 404, "unknown group")
    return AdminService(database, harness_id=admin_id).refine(
        requirement=body.requirement,
        group_id=body.group_id,
        max_tasks=body.max_tasks,
        answers=body.answers,
    )


def _actor_type(principal: Principal | None) -> str:
    """The real subject type of whoever made this decision.

    ``approve_plan`` / ``reject_plan`` used to hardcode ``actor_type="human"``
    in the audit event while writing whatever id the caller declared. Once the
    administrator is a harness, that records "a human approved this plan" for a
    decision a harness made -- the same conflation this round is unwinding.
    With auth off there is no principal, and the caller is then the human
    operator, which is the honest default.
    """
    return principal.subject_type if principal is not None else "human"


def _viewer_subject(request: Request, database: DatabaseDep) -> str | None:
    """这次读取的是谁。

    定向消息（R10 §19）只能给发送方与收件方看，所以读路径必须知道谁在看。
    认证关不开时没有主体可识别——那就看不到定向消息（失败关闭）。
    """
    if settings.auth_mode != "enforce":
        return None
    try:
        principal = TokenService(database).verify(bearer_token(request))
    except TokenInvalid:
        return None
    return principal.subject_id


def _admin_subject(principal: Principal | None) -> str:
    """Who the refinement is attributed to.

    Under ``AP_AUTH_MODE=enforce`` the guard has already proven the caller is a
    harness whose id is in ``AP_ADMIN_SUBJECTS``, so the token decides. With auth
    off there is no principal to read; the first configured admin subject is the
    only defensible stand-in, and an unconfigured deployment is refused rather
    than attributed to a made-up identity.
    """
    if principal is not None:
        return principal.subject_id
    configured = sorted(settings.admin_subjects)
    if not configured:
        raise ApiError(
            "admin.not_configured",
            503,
            "no administrator harness configured: set AP_ADMIN_SUBJECTS",
        )
    return configured[0]


# -------------------------------------------------------------------- read


@read.get("/auth/whoami")
def auth_whoami(request: Request, database: DatabaseDep) -> dict[str, Any]:
    """Read-only self-introspection for the console (frontend-token card).

    Deliberately never refuses and never audits: it answers "who would I be if
    I presented this token", so a browser probe on load must not manufacture
    denial noise. ``token_reason`` carries the precise state for the badge.
    """
    if settings.auth_mode != "enforce":
        return {"mode": settings.auth_mode, "subject": None, "token_reason": None}
    try:
        principal = TokenService(database).verify(bearer_token(request))
    except TokenInvalid as exc:
        return {"mode": settings.auth_mode, "subject": None, "token_reason": exc.reason}
    return {
        "mode": settings.auth_mode,
        "subject": {"type": principal.subject_type, "id": principal.subject_id},
        "token_reason": None,
    }


@read.get("/projects")
def list_projects(
    service: SchedulerDep,
    include_trashed: Annotated[bool, Query()] = False,
) -> dict[str, Any]:
    """Read side of the management pair (frontend-thread): the rail's top level.

    `include_trashed=1` 把回收站里的也带出来（带 `trashed_at`，界面自己算还剩几天可找回）。
    默认不带：已经在回收站里的项目不该出现在"继续干活"的列表里。
    """
    return {"projects": service.list_projects(include_trashed=include_trashed)}


@management.post("/groups/{group_id}/members")
def add_group_member(
    group_id: str,
    body: schemas.GroupMemberAdd,
    service: SchedulerDep,
    principal: _guard("group:create"),
) -> dict[str, Any]:
    return {
        "member": service.add_group_member(
            group_id=group_id,
            harness_id=body.harness_id,
            role=body.role,
            added_by=None if principal is None else principal.subject_id,
        )
    }


@management.delete("/groups/{group_id}/members/{harness_id}")
def remove_group_member(
    group_id: str,
    harness_id: str,
    service: SchedulerDep,
    _principal: _guard("group:create"),
) -> dict[str, Any]:
    return service.remove_group_member(group_id=group_id, harness_id=harness_id)


@read.get("/groups/{group_id}/members")
def list_group_members(group_id: str, service: SchedulerDep) -> dict[str, Any]:
    return {"group_id": group_id, "members": service.list_group_members(group_id=group_id)}


@read.get("/groups")
def list_groups(
    service: SchedulerDep,
    project_id: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    return {"groups": service.list_groups(project_id=project_id)}


@management.post("/experience-injection")
def change_experience_injection(
    body: schemas.ExperienceInjectionSwitch,
    database: DatabaseDep,
    request: Request,
    principal: _guard("experience:decide"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.decided_by, key="experience:decide", database=database, request=request
    )
    return set_injection_enabled(database, enabled=body.enabled, decided_by=body.decided_by)


@management.post("/tasks/{task_id}/experiences/{experience_id}/decision")
def decide_task_experience(
    task_id: str,
    experience_id: str,
    body: schemas.ExperienceDecision,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
    principal: _guard("experience:decide"),
) -> dict[str, Any]:
    bind_declared(
        principal, body.decided_by, key="experience:decide", database=database, request=request
    )
    task = service.get_task(task_id)
    spec = task.get("spec") if isinstance(task.get("spec"), dict) else {}
    project, category, _ = _experience_context(task, spec)
    confirmation = decide_experience(
        database,
        ExperienceStore(Path(settings.data_dir) / "admin" / "experience.json"),
        task=task,
        project=project,
        task_category=category,
        experience_id=experience_id,
        action=body.action,
        decided_by=body.decided_by,
    )
    return {"confirmation": confirmation, "injection_layer": "admin_dispatch"}


def _experience_context(task: dict[str, Any], spec: dict[str, Any]) -> tuple[str, str, str]:
    title = str(spec.get("title") or task.get("title") or task.get("task_id") or "")
    title_project = title.split(" · ", 1)[0] if " · " in title else ""
    project = str(
        spec.get("project_label")
        or task.get("project_label")
        or title_project
        or task.get("group_id")
        or "unspecified"
    )
    summary = json.dumps(
        {
            "title": title,
            "goal": spec.get("goal"),
            "exclusive_paths": spec.get("exclusive_paths"),
            "acceptance": spec.get("acceptance"),
        },
        ensure_ascii=False,
    )[:1900]
    return project, task_category_for_spec(spec), summary


@read.get("/tasks/{task_id}")
def get_task(task_id: str, service: SchedulerDep) -> dict[str, Any]:
    return service.get_task(task_id)


@read.get("/tasks/{task_id}/experiences")
def task_experiences(
    task_id: str,
    service: SchedulerDep,
    database: DatabaseDep,
    include_cross_project: Annotated[bool, Query()] = False,
) -> dict[str, Any]:
    """任务详情里的候选经验；只有另行确认且总开关开启才会进入管理员派单。"""
    task = service.get_task(task_id)
    spec = task.get("spec") if isinstance(task.get("spec"), dict) else {}
    project, category, _ = _experience_context(task, spec)
    records = ExperienceStore(Path(settings.data_dir) / "admin" / "experience.json").recall(
        project=project,
        task_category=category,
        include_cross_project=include_cross_project,
    )
    experiences = []
    for record in records:
        experiences.append(
            {
                **record,
                "confirmation": confirmation_for(
                    database, task_id=task_id, experience_id=record["experience_id"]
                ),
            }
        )
    enabled = injection_enabled(database)
    return {
        "task_id": task_id,
        "project": project,
        "task_category": category,
        "presentation_only": True,
        "prompt_injection": "confirmed_only" if enabled else "disabled",
        "injection_layer": "admin_dispatch",
        "injection_enabled": enabled,
        "experiences": experiences,
    }


@read.get("/experience-injection")
def read_experience_injection(database: DatabaseDep) -> dict[str, Any]:
    return injection_status(database)


@read.get("/tasks/{task_id}/experience-injections")
def task_experience_injections(
    task_id: str, service: SchedulerDep, database: DatabaseDep
) -> dict[str, Any]:
    service.get_task(task_id)
    return {
        "task_id": task_id,
        "injections": injections_for_task(database, task_id),
    }


@read.get("/tasks/{task_id}/decisions")
def task_decisions(task_id: str, database: DatabaseDep) -> dict[str, Any]:
    """人在这一版上留过的决定（目前只有「确认放行」：`scope='approved_release'`）。

    与 `/tasks/{id}/reviews` 同一种形状：只读、没有记录就回空数组、不猜。为什么要读面：
    「人到底看过没有」这条痕迹要能被界面读回来显示 —— 写进去却看不见，等于没写。
    """
    rows = database.read(
        "SELECT decision_id, task_id, attempt_id, actor, question, answer, scope, decided_seq"
        "  FROM task_decisions WHERE task_id = ? ORDER BY decided_seq DESC, decision_id DESC",
        (task_id,),
    )
    return {
        "decisions": [
            {
                "decision_id": str(row["decision_id"]),
                "attempt_id": row["attempt_id"],
                "actor": str(row["actor"]),
                "question": str(row["question"]),
                "answer": row["answer"],
                "scope": str(row["scope"]),
                "decided_seq": row["decided_seq"],
            }
            for row in rows
        ]
    }


@read.get("/tasks/{task_id}/reviews")
def task_reviews(task_id: str, service: SchedulerDep, database: DatabaseDep):
    """Who reviewed this task's attempts, and what they concluded.

    The review is a **platform record** (``reviews`` + ``task_events``), not a
    private opinion: "who reviewed it, what did they say" is one of the first
    questions asked about delivered work, and until now only the review *id*
    was readable from the task row.  The assistant could therefore only answer
    "未记上" about a verdict the platform had recorded all along.

    Read-only, and it keeps the same honesty shape as ``/verification``: an
    absent record answers ``reviews: []`` with the reason, never a guess.
    """
    import json

    service.get_task(task_id)  # 404 for an unknown task, same as its neighbours
    rows = database.read(
        "SELECT review_id, reviewer_harness_id, reviewer_provider, verdict, status,"
        " findings_json, reviewed_commit, review_revision, created_seq, completed_seq,"
        " provider_confirmed_by, provider_override_decision_id"
        " FROM reviews WHERE task_id = ? ORDER BY rowid DESC LIMIT 10",
        (task_id,),
    )
    reviews = []
    for row in rows:
        raw_findings = row["findings_json"]
        findings: list[Any] = []
        if isinstance(raw_findings, str) and raw_findings.strip():
            try:
                parsed = json.loads(raw_findings)
            except ValueError:
                parsed = []
            if isinstance(parsed, list):
                findings = parsed
        reviews.append(
            {
                "review_id": str(row["review_id"]),
                "reviewer_harness_id": str(row["reviewer_harness_id"] or ""),
                "reviewer_provider": str(row["reviewer_provider"] or ""),
                "verdict": row["verdict"],
                "status": str(row["status"] or ""),
                "findings": findings,
                "reviewed_commit": str(row["reviewed_commit"] or ""),
                "review_revision": int(row["review_revision"] or 1),
                "created_seq": row["created_seq"],
                "completed_seq": row["completed_seq"],
                # 同厂商审阅：谁开的通道、依据哪条决定。两条都为空 = 这次审阅是
                # 跨厂商的（或由人自己审的），不需要任何人豁免。
                "provider_confirmed_by": row["provider_confirmed_by"],
                "provider_override_decision_id": row["provider_override_decision_id"],
                "same_provider": row["provider_confirmed_by"] is not None,
            }
        )
    return {
        "task_id": task_id,
        "reviews": reviews,
        "note": (
            ""
            if reviews
            else "这条任务还没有审阅记录（未记上）。审阅是平台记录：没有记录不等于审阅通过。"
        ),
    }


@read.get("/tasks/{task_id}/verification")
def task_verification(task_id: str, service: SchedulerDep, database: DatabaseDep):
    task = service.get_task(task_id)
    rows = database.read(
        "SELECT receipt_json FROM verification_receipts WHERE task_id = ? "
        "AND attempt_id = ? ORDER BY rowid DESC LIMIT 1",
        (task_id, task["current_attempt_id"]),
    )
    if not rows:
        return {"verification": None}
    import json

    receipt = json.loads(rows[0][0])
    fields = (
        "receipt_id",
        "receipt_hash",
        "status",
        "base_commit",
        "commit",
        "baseline_exit_code",
        "head_exit_code",
        "failure_reason",
        "verify_profile",
        # 评审 receipt 的验收摘要（退回计数 / 缺项 / attempt 终态）。
        "acceptance",
    )
    return {"verification": {key: receipt.get(key) for key in fields}}


@read.get("/tasks/{task_id}/acceptance")
def task_acceptance(task_id: str, service: SchedulerDep, database: DatabaseDep):
    """看板读验收状态：任务行上的三个字段 + 最近几次验收记录。

    没有验收记录（未开启验收，或还没交付）时如实返回空列表，不猜。
    """
    task = service.get_task(task_id)
    from app.acceptance.receipts import acceptance_history

    return {
        "task_id": task_id,
        "state": task.get("acceptance_state"),
        "retries": task.get("acceptance_retries"),
        "receipt_id": task.get("acceptance_receipt_id"),
        "receipts": acceptance_history(database, task_id=task_id, limit=10),
    }


@read.get("/groups/{group_id}/tasks")
def list_tasks(
    group_id: str,
    service: SchedulerDep,
    status: Annotated[str | None, Query()] = None,
    limit: Annotated[int | None, Query(ge=1, le=1000)] = None,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict[str, Any]:
    """The group's task list.

    Paging is optional and **off by default** (no ``limit`` → the whole list,
    as before).  A caller that only needs a window asks for one: the assistant
    does — it used to pull every task's every field into a single observation,
    and the model only saw the first half of it.
    """
    tasks = service.list_tasks(group_id, status=status)
    total = len(tasks)
    window = tasks[offset:] if limit is None else tasks[offset : offset + limit]
    # The counts of the **whole** list, not of the window: a caller that pages
    # through it still gets the distribution of the list it is paging.
    by_status: dict[str, int] = {}
    unclaimed_total = 0
    for task in tasks:
        state = str(task.get("status") or "unknown")
        by_status[state] = by_status.get(state, 0) + 1
        if not task.get("owner"):
            unclaimed_total += 1
    return {
        "tasks": window,
        "total": total,
        "by_status": by_status,
        "unclaimed_total": unclaimed_total,
        "offset": offset,
        "has_more": offset + len(window) < total,
    }


@read.get("/groups/{group_id}/stats")
def group_stats(group_id: str, service: SchedulerDep) -> dict[str, Any]:
    """Per-harness facts for the capability report (read-only).

    Computed from the platform's own records -- submissions, rework
    attribution, abandons, first-pass rate and median claim duration -- so the
    office no longer has to sample transitions in the browser. An empty group
    answers zeros, not an error.
    """
    return service.group_stats(group_id)


@read.get("/groups/{group_id}/roster")
def group_roster(group_id: str, service: SchedulerDep) -> dict[str, Any]:
    """The windows in this group and what each one is doing right now.

    The assistant asks this ("who else is in here, and what are they
    working on?") and the office asks the same thing about its member list.
    Both read the same place, so the two never disagree about who is here.
    Read-only: it grants nothing and decides nothing.
    """
    return service.group_roster(group_id)


@read.get("/groups/{group_id}/plans")
def list_group_plans(
    group_id: str,
    database: DatabaseDep,
) -> dict[str, Any]:
    """The plans of a group, newest first, with the document of the draft one.

    The office shows the *plan under review* so the human can read it and give
    the final word.
    """
    rows = database.read(
        "SELECT plan_id, status, plan_hash, created_at FROM plans WHERE group_id = ?"
        " ORDER BY created_at DESC",
        (group_id,),
    )
    plans = []
    for row in rows:
        entry = {
            "plan_id": str(row["plan_id"]),
            "status": str(row["status"]),
            "plan_hash": str(row["plan_hash"] or ""),
            "created_at": str(row["created_at"] or ""),
        }
        plans.append(entry)
    draft = next((plan for plan in plans if plan["status"] == "draft"), None)
    if draft is not None:
        draft["document"] = build_document(database, plan_id=draft["plan_id"])
    return {"plans": plans, "draft": draft}


@read.get("/plans/{plan_id}/document")
def plan_document(
    plan_id: str,
    database: DatabaseDep,
    project_name: Annotated[str | None, Query()] = None,
    goal: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    """The final plan as a document a human can read (Markdown + HTML).

    The plan is rendered together with the circulation rounds it went through,
    so the reader sees *who said what* while the plan was being shaped -- and
    the task list it will produce.
    """
    document = build_document(
        database,
        plan_id=plan_id,
        project_name=project_name or "",
        goal=goal or "",
    )
    return document


@read.get("/tasks/{task_id}/output")
def task_output(
    task_id: str,
    service: SchedulerDep,
    database: DatabaseDep,
    attempt_id: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    """The harness CLI's own output for the current attempt, as it streams.

    The member worker tees the child's stdout/stderr into the data dir while
    the CLI runs; this route hands out the tail. It is the same fact the
    failure evidence keeps, only live -- so the office can show what a harness
    is saying right now instead of only what it did.

    Read-only, and honest about absence: no attempt, no file, or no bytes yet
    all come back as an empty output rather than as an error.
    """
    task = service.get_task(task_id)
    # 指定了 attempt 就给那一次（"**这次**失败的真实日志"要看的是失败的那一轮，
    # 不是正在重跑的那一轮）；没指定才按"当前 -> 最近一次"回退。
    if attempt_id:
        attempt_id = str(attempt_id)
        current = attempt_id == str(task.get("current_attempt_id") or "")
        known = database.read(
            "SELECT attempt_id FROM task_attempts WHERE attempt_id = ? AND task_id = ?",
            (attempt_id, task_id),
        )
        if not known:
            return {"output": None}
    else:
        attempt_id = task.get("current_attempt_id")
        current = attempt_id is not None
        if not attempt_id:
            # 没有当前 attempt（abandoned / merged / cancelled……）：给人看**最近一次**
            # attempt 的 transcript（"这个 harness 刚才到底说了什么"）。
            rows = database.read(
                "SELECT attempt_id FROM task_attempts WHERE task_id = ?"
                " ORDER BY attempt_no DESC LIMIT 1",
                (task_id,),
            )
            if not rows:
                return {"output": None}
            attempt_id = str(rows[0]["attempt_id"])
    stdout_path, stderr_path = cli_output.log_paths(settings.data_dir, task_id, str(attempt_id))
    stdout = cli_output.read_tail(stdout_path)
    stderr = cli_output.read_tail(stderr_path)
    attempt = database.read(
        "SELECT status, owner, head_commit FROM task_attempts WHERE attempt_id = ?",
        (str(attempt_id),),
    )
    attempt_row = dict(attempt[0]) if attempt else {}
    return {
        "output": {
            "task_id": task_id,
            "attempt_id": str(attempt_id),
            "current": current,
            "attempt_status": attempt_row.get("status"),
            "harness_id": attempt_row.get("owner") or task.get("owner"),
            "stdout": stdout["text"],
            "stderr": stderr["text"],
            "stdout_bytes": stdout["bytes"],
            "stderr_bytes": stderr["bytes"],
            "stdout_lines": stdout["lines"],
            "updated_at": stdout["updated_at"] or stderr["updated_at"],
        }
    }


@read.get("/harnesses/bases")
def harness_bases() -> dict[str, Any]:
    """The bases a CLI can answer for, and what each one still lacks.

    For "how do I add a new harness here": the built-in bases need no
    declaration, and every declared one comes with its template plus the
    gaps that keep it from being usable (no read-only review, no pool slot, no
    declared tier).

    A declaration is **trusted input** (it names a binary and its argv) --
    operator-owned, never written by the platform.  This face only reads it and
    reports what is missing; the draft of a new declaration is the human's to
    write and install.
    """
    from app.adapter.formal_worker import ADAPTER_TYPES
    from app.adapter.harnesses.generic import (
        base_gaps,
        base_template,
        load_declarations,
    )
    from app.pool.sources import declared_cli_slots

    slots = {
        str(slot.get("name") or ""): slot
        for slot in declared_cli_slots()
        if str(slot.get("name") or "")
    }
    bases: list[dict[str, Any]] = []
    error: str | None = None
    try:
        declarations = load_declarations()
    except ValueError as exc:
        # A declaration file that cannot be read is an error the human must see
        # (the platform refuses to start on it); it is not "no declarations".
        declarations = {}
        error = str(exc)
    for base in sorted(declarations):
        declaration = declarations[base]
        template = base_template(declaration)
        bases.append(
            {
                **template,
                "source": "declared",
                "declaration": {
                    "binary": declaration.binary,
                    "args": list(declaration.args),
                    "prompt_via_stdin": declaration.prompt_via_stdin,
                    "pool_protocol": declaration.pool_protocol,
                    "review_args": list(declaration.review_args),
                    "model": declaration.model,
                    "capabilities": list(declaration.capabilities),
                },
                "gaps": base_gaps(declaration, pool_slot=slots.get(base)),
            }
        )
    return {
        "bases": bases,
        "builtin_bases": sorted(ADAPTER_TYPES),
        "declaration_error": error,
    }


@read.get("/harnesses/installers")
def harness_installers(
    principal: _guard("harness:register"),
    platform: Annotated[str | None, Query()] = None,
    probe_local: Annotated[bool, Query()] = True,
) -> dict[str, Any]:
    """Where each Harness CLI officially comes from, and whether it is here yet.

    Two questions a person on a new computer asks, answered by one read:

    * **where do I get it** -- the vendor's own page, the install command for a
      named OS, and the command that verifies it.  The platform shows the
      command; it never runs an installer and never downloads anything.
    * **is it installed** -- ``command --version`` on this machine only.  The
      probe reads one line and never touches credentials, config files or the
      environment.

    ``status`` is what the probe could establish, not what we hope:

    * ``ready`` -- command found and it printed a version;
    * ``missing`` -- no such command on PATH (install it, then reopen the
      terminal so PATH is picked up);
    * ``version_failed`` -- the command exists but the version could not be
      read, so it is not usable yet;
    * ``unsupported`` -- the vendor does not ship this OS/arch;
    * ``unknown`` -- the caller asked about a different platform than this
      host, so nothing could be probed and nothing is claimed.

    **Installed is not the same as logged in.**  A CLI that prints a version
    can still be unable to run; ``login_note`` says what is left for a human,
    because the platform cannot verify a login without touching credentials.
    """
    from app.adapter import installers

    if platform is not None and platform not in installers.PLATFORMS:
        raise ApiError("request.invalid", 400, f"platform must be one of {installers.PLATFORMS}")

    wanted = platform or installers.host_os()
    on_host = wanted == installers.host_os()
    rows = (
        installers.probe(target_os=wanted)
        if probe_local and on_host
        else installers.catalog(target_os=wanted)
    )
    probed = bool(probe_local and on_host)
    return {
        "platform": {
            "os": wanted,
            "arch": installers.host_arch() if on_host else None,
            "host_os": installers.host_os(),
        },
        "installers": rows,
        "summary": installers.summarize(rows),
        "probed": probed,
        "probe_timeout_seconds": installers.PROBE_TIMEOUT_SECONDS,
        "guidance_only": not probed,
    }


#: How much of a transcript the forensics face hands out.  Deeper than the
#: office's live tail (32KB / 200 lines) and still bounded -- a 5 MB transcript
#: does not belong in a model context.
FORENSICS_MAX_BYTES = 256 * 1024
FORENSICS_MAX_LINES = 2000
FORENSICS_HARD_MAX_BYTES = 1024 * 1024
FORENSICS_HARD_MAX_LINES = 20000


@read.get("/tasks/{task_id}/forensics")
def task_forensics(
    task_id: str,
    service: SchedulerDep,
    database: DatabaseDep,
    attempt_id: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    """The deeper evidence an assistant needs to say *where* it got stuck.

    More of the CLI's own output than the live tail, the stderr side as well,
    and the **provenance** of every byte: which task, which attempt, which log
    file, how many bytes, how many lines, when it was last written.

    Lines that carry a credential-looking value are masked **here**, so the
    raw value never reaches the reader; the count of masked lines travels with
    the text.
    """
    task = service.get_task(task_id)
    if attempt_id:
        attempt_id = str(attempt_id)
        current = attempt_id == str(task.get("current_attempt_id") or "")
        known = database.read(
            "SELECT attempt_id FROM task_attempts WHERE attempt_id = ? AND task_id = ?",
            (attempt_id, task_id),
        )
        if not known:
            return {"forensics": None}
    else:
        attempt_id = task.get("current_attempt_id")
        current = attempt_id is not None
        if not attempt_id:
            rows = database.read(
                "SELECT attempt_id FROM task_attempts WHERE task_id = ?"
                " ORDER BY attempt_no DESC LIMIT 1",
                (task_id,),
            )
            if not rows:
                return {"forensics": None}
            attempt_id = str(rows[0]["attempt_id"])
    stdout_path, stderr_path = cli_output.log_paths(settings.data_dir, task_id, str(attempt_id))
    stdout = cli_output.read_tail(
        stdout_path, max_bytes=FORENSICS_MAX_BYTES, max_lines=FORENSICS_MAX_LINES
    )
    stderr = cli_output.read_tail(
        stderr_path, max_bytes=FORENSICS_MAX_BYTES, max_lines=FORENSICS_MAX_LINES
    )
    stdout_text, stdout_masked = cli_output.redact(stdout["text"])
    stderr_text, stderr_masked = cli_output.redact(stderr["text"])
    attempt = database.read(
        "SELECT status, owner, head_commit, attempt_no FROM task_attempts WHERE attempt_id = ?",
        (str(attempt_id),),
    )
    attempt_row = dict(attempt[0]) if attempt else {}
    return {
        "forensics": {
            "task_id": task_id,
            "attempt_id": str(attempt_id),
            "attempt_no": attempt_row.get("attempt_no"),
            "current": current,
            "attempt_status": attempt_row.get("status"),
            "harness_id": attempt_row.get("owner") or task.get("owner"),
            "stdout": {
                "text": stdout_text,
                "bytes": stdout["bytes"],
                "read_lines": stdout["lines"],
                "returned_lines": len(stdout_text.splitlines()),
                "redacted_lines": stdout_masked,
            },
            "stderr": {
                "text": stderr_text,
                "bytes": stderr["bytes"],
                "read_lines": stderr["lines"],
                "returned_lines": len(stderr_text.splitlines()),
                "redacted_lines": stderr_masked,
            },
            "source": {
                "stdout_log": str(stdout_path.relative_to(settings.data_dir))
                if stdout_path.is_relative_to(settings.data_dir)
                else stdout_path.name,
                "stderr_log": str(stderr_path.relative_to(settings.data_dir))
                if stderr_path.is_relative_to(settings.data_dir)
                else stderr_path.name,
                "stdout_updated_at": stdout["updated_at"],
                "stderr_updated_at": stderr["updated_at"],
            },
            "bounds": {
                "max_bytes": FORENSICS_MAX_BYTES,
                "max_lines": FORENSICS_MAX_LINES,
                "hard_max_bytes": FORENSICS_HARD_MAX_BYTES,
                "hard_max_lines": FORENSICS_HARD_MAX_LINES,
            },
        }
    }


@read.get("/harnesses/{harness_id}/runs")
def harness_cli_runs(
    harness_id: str,
    database: DatabaseDep,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    """This window's own CLI sessions -- what it actually ran and said.

    Every harness on this platform is a real CLI (Claude Code, Codex, OpenCode,
    Pi, Qoder, CodeBuddy).  When one of them works on a task, the child's
    output is kept and the office shows it ("查看成员输出").  But the
    **conversations** -- reviewing a plan, refining a requirement, answering a
    question -- run the same CLI and left *nothing* behind, so the window's
    conversation showed only the platform's own records and its own session
    was invisible.

    This face lists both kinds for one window: the task attempts it owned and
    the conversation runs it took part in.  Read-only; the log tails are
    redacted the same way the forensics face redacts them, and a run with no
    output says so instead of showing an empty box.
    """
    # The id ends up in a file-name glob, so its shape is checked here: a
    # wildcard would match somebody else's transcript.
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", harness_id):
        raise ApiError("harness.not_found", 404, "unknown harness")
    rows = database.read(
        "SELECT a.task_id, a.attempt_id, a.attempt_no, a.status, a.owner"
        " FROM task_attempts a WHERE a.owner = ? ORDER BY a.rowid DESC LIMIT ?",
        (harness_id, int(limit)),
    )
    runs: list[dict[str, Any]] = []
    for row in rows:
        stdout_path, stderr_path = cli_output.log_paths(
            settings.data_dir, str(row["task_id"]), str(row["attempt_id"])
        )
        stdout = cli_output.read_tail(stdout_path)
        stderr = cli_output.read_tail(stderr_path)
        if not stdout["bytes"] and not stderr["bytes"]:
            continue
        stdout_text, stdout_masked = cli_output.redact(stdout["text"])
        stderr_text, stderr_masked = cli_output.redact(stderr["text"])
        runs.append(
            {
                "kind": "task",
                "key": str(row["task_id"]),
                "label": f"任务 {row['task_id']}（第 {row['attempt_no']} 次尝试）",
                "task_id": str(row["task_id"]),
                "attempt_id": str(row["attempt_id"]),
                "status": str(row["status"] or ""),
                "at": stdout["updated_at"] or stderr["updated_at"],
                "stdout": stdout_text,
                "stderr": stderr_text,
                "stdout_bytes": stdout["bytes"],
                "redacted_lines": stdout_masked + stderr_masked,
            }
        )

    # The conversation runs live next to the task logs, named
    # ``<kind>__<key>__<harness>.log``; the separator is what tells the two
    # shapes apart.
    run_dir = cli_output.run_dir(settings.data_dir)
    if run_dir.is_dir():
        for path in sorted(run_dir.glob(f"*__{harness_id}.log"), key=lambda p: p.stat().st_mtime):
            if path.name.endswith(".err.log"):
                continue
            parsed = cli_output.parse_conversation_name(path.name)
            if parsed is None or parsed["harness_id"] != harness_id:
                continue
            stdout = cli_output.read_tail(path)
            stderr_path = path.with_name(path.name[: -len(".log")] + ".err.log")
            stderr = cli_output.read_tail(stderr_path)
            stdout_text, stdout_masked = cli_output.redact(stdout["text"])
            stderr_text, stderr_masked = cli_output.redact(stderr["text"])
            runs.append(
                {
                    "kind": parsed["kind"],
                    "key": parsed["key"],
                    "label": _conversation_run_label(parsed["kind"], parsed["key"]),
                    "task_id": None,
                    "attempt_id": None,
                    "status": "",
                    "at": stdout["updated_at"] or stderr["updated_at"],
                    "stdout": stdout_text,
                    "stderr": stderr_text,
                    "stdout_bytes": stdout["bytes"],
                    "redacted_lines": stdout_masked + stderr_masked,
                }
            )

    runs.sort(key=lambda item: str(item.get("at") or ""), reverse=True)
    return {
        "harness_id": harness_id,
        "runs": runs[: int(limit)],
        "note": (
            ""
            if runs
            else "这个窗口还没有留下 CLI 运行记录（干活与对话都会留；"
            "平台刚接上这个窗口时它可能还没跑过）。"
        ),
    }


def _conversation_run_label(kind: str, key: str) -> str:
    """A readable name for a CLI run that owns no task."""
    if kind == "review":
        return f"传阅审阅 · {key}"
    if kind == "admin":
        return f"管理员 · {key}"
    return f"{kind} · {key}"


# ------------------------------------------------------- 窗口的凭据（看得到、收得回）
#
# 平台只存 `auth_tokens.token_hash`，凭据明文只在本机的 `.key` 文件里，且明文只在
# 签发那一刻打印一次。所以"这个窗口手上到底有几条凭据"以前没人能回答：每重签一次
# 就多一条仍然有效的凭据，旧的那条既没有界面能指出，也没有界面能收回。下面这两面
# 补的就是这一对动作 —— 列出（给**指纹**，不是凭据）与吊销一条。


# 本机凭据文件的形状与读取口径统一在 `app.auth.tokens.read_credential_files`：
# `apt_` + 64 位十六进制，文件名不参与判断 —— `start-formal.ps1` 里 pi 这个窗口
# 用的是 `data/game-pi.key`，名字与 id 不同。
def _credential_files() -> dict[str, str]:
    """本机每个 ``.key`` 文件里的凭据指纹 -> 文件名。

    为什么不按 ``data/<窗口>.key`` 直接取：文件名是前人留下的约定，不是事实。
    `pi` 的凭据就在 `data/game-pi.key` 里，只认 ``<id>.key`` 会认不出来 —— 于是
    界面上"哪条在用"全部落空，正在用的那条也被摆上吊销按钮，一点就把窗口弄下线。
    所以这里读的是**这台机器上还有什么凭据**，再按哈希与窗口的凭据行对上。
    """
    return {
        fingerprint: path.name
        for fingerprint, (path, _token) in read_credential_files(settings.data_dir).items()
    }


@management.get("/harnesses/{harness_id}/credentials")
def harness_credentials(
    harness_id: str,
    database: DatabaseDep,
    principal: _guard("harness:credential"),
) -> dict[str, Any]:
    """This window's platform credentials: which one is live, which one it uses.

    Two facts make this worth a face of its own.  The platform stores only a
    hash, so the *only* handle on a token after issuance is its fingerprint --
    and a window that is re-issued accumulates tokens, every one of them still
    valid, with nothing on any screen able to say which is which.  The one the
    window is actually presenting is read off the ``.key`` files on this machine,
    so "revoke the stale ones" stops being a guess.

    No secrets leave this answer: ``fingerprint`` is the first 12 hex characters
    of the stored hash.
    """
    # The id ends up in a file name below, so its shape is checked first.
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", harness_id):
        raise ApiError("harness.not_found", 404, "unknown harness")
    rows = TokenService(database).list_tokens(subject_type="harness", subject_id=harness_id)
    on_disk = _credential_files()
    credentials: list[dict[str, Any]] = []
    live = 0
    for row in rows:
        fingerprint = str(row["fingerprint"])
        revoked = row["revoked_at"] is not None
        using = (not revoked) and fingerprint in on_disk
        if not revoked:
            live += 1
        credentials.append(
            {
                "fingerprint": fingerprint,
                "label": str(row["label"]),
                "created_at": str(row["created_at"]),
                "revoked_at": row["revoked_at"],
                "revoked_reason": row["revoked_reason"],
                "in_use": using,
                "status": "revoked" if revoked else ("in_use" if using else "valid"),
                # 这条凭据落在这台机器的哪个文件里（只是名字，没有内容）。
                "key_file": on_disk.get(fingerprint),
            }
        )
    own = {str(row["fingerprint"]) for row in rows}
    return {
        "harness_id": harness_id,
        "credentials": credentials,
        "live": live,
        # 这个窗口的凭据在本机可能落在不止一个文件里（历史遗留的命名，比如 pi 的
        # `game-pi.key`），所以给的是一张表，不是猜一个文件名。
        "key_files": sorted(name for fingerprint, name in on_disk.items() if fingerprint in own),
        "note": ("" if credentials else "这个窗口还没有平台凭据；给它开窗口时会当场签发一份。"),
    }


@management.post("/harnesses/{harness_id}/credentials/revoke")
def revoke_harness_credential(
    harness_id: str,
    body: schemas.HarnessCredentialRevokeRequest,
    database: DatabaseDep,
    request: Request,
    principal: _guard("harness:credential"),
) -> dict[str, Any]:
    """Revoke exactly one of this window's credentials, by fingerprint.

    The row marked "in use" is the token the window presents right now, so
    revoking it takes the window offline at its next request: that needs
    ``force``.  Everything else is revoked quietly -- the point of this face is
    retiring the tokens left behind by earlier re-issuances.
    """
    bind_declared(
        principal, body.decided_by, key="harness:credential", database=database, request=request
    )
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", harness_id):
        raise ApiError("harness.not_found", 404, "unknown harness")
    fingerprint = body.fingerprint.strip()
    # "在不在用"以这台机器上真有的凭据文件为准（文件名不一定是 <窗口>.key）。
    # 只在"这条真是这个窗口的、而且它就在某个 key 文件里"时才算在用。
    service = TokenService(database)
    own = {
        str(row["fingerprint"])
        for row in service.list_tokens(subject_type="harness", subject_id=harness_id)
    }
    was_in_use = fingerprint in own and fingerprint in _credential_files()
    if was_in_use and not body.force:
        raise ApiError(
            "credential.in_use",
            409,
            "这条是窗口此刻正在用的凭据；吊销它会让它的下一次请求被平台拒绝。"
            "要让这个窗口停下来就带 force 再来一次，随后重新签发一份凭据并重启它的 worker。",
            details={"fingerprint": fingerprint},
        )
    try:
        revoked = service.revoke_fingerprint(
            fingerprint=fingerprint,
            reason=body.reason.strip() or f"吊销于办公室（{body.decided_by}）",
            subject_type="harness",
            subject_id=harness_id,
        )
    except AmbiguousFingerprint as exc:
        raise ApiError("credential.ambiguous", 409, str(exc)) from exc
    except AuthTokenError as exc:
        raise ApiError("credential.invalid_fingerprint", 400, str(exc)) from exc
    if not revoked:
        raise ApiError(
            "credential.not_found", 404, "这个窗口没有这条还生效的凭据（可能已经吊销过了）"
        )
    return {
        "harness_id": harness_id,
        "fingerprint": fingerprint,
        "revoked": True,
        "was_in_use": was_in_use,
        "note": (
            "这条正是它在用的凭据：它的 worker 下一次请求会被平台拒。要它继续干活，"
            "需要重新签发一份凭据并重启这个窗口的 worker。"
            if was_in_use
            else "已吊销，其它凭据不受影响。"
        ),
    }


@read.get("/groups/{group_id}/assistant/live")
def group_assistant_live(group_id: str) -> dict[str, Any]:
    """What the platform assistant is doing in this group right now.

    The trace face ("/assistant/runs") answers "what did it think"; this one
    answers "is it working on my question yet".  Without it the office could
    not tell "it got your message" from "it never saw it" -- the person
    waited in front of a panel that looked broken.

    Read-only, and honest about its own limits: it is a cache of progress,
    not the answer.  The answer is a message in the group ledger.
    """
    from app.assistant.live import read_state

    state = read_state(settings.data_dir, group_id)
    return {"group_id": group_id, "live": state}


@read.get("/assistant/runs")
def assistant_runs(group_id: str | None = None) -> dict[str, Any]:
    """助手最近几轮做了什么（只读）。

    The engine writes every step to a local trace file; this face reads those
    traces into a **summary** the office can show -- what the assistant thought,
    which tool it called, what it saw.  The raw material (a 256KB forensics
    dump, say) stays on the server: the summary says how big it was and how it
    began, not the whole thing.

    ``group_id`` 限定到本群：trace 文件都在同一目录下，不按群过滤时一个项目的
    面板会显示别的项目最近一轮的助手过程。老 trace 没有群标记，按群查时跳过。
    """
    from app.assistant.runs import read_runs

    return {"runs": read_runs(settings.data_dir, group_id=group_id)}


@read.get("/tasks/{task_id}/events")
def task_events(
    task_id: str,
    service: SchedulerDep,
    since_seq: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=1000)] = 200,
) -> dict[str, Any]:
    return _event_page(service, since_seq=since_seq, limit=limit, task_id=task_id)


@read.get("/tasks/{task_id}/diff")
def task_diff(
    task_id: str,
    request: Request,
    service: SchedulerDep,
    attempt_id: Annotated[str | None, Query()] = None,
    include_patch: Annotated[bool, Query()] = False,
) -> dict[str, Any]:
    """The task thread's diff reading (diff-message card; Buzz kind:40008)."""
    return service.diff_for_task(
        task_id,
        attempt_id=attempt_id,
        include_patch=include_patch,
        repo=request.app.state.canonical_repo,
    )


@read.get("/events")
def events(
    service: SchedulerDep,
    since_seq: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=1000)] = 200,
) -> dict[str, Any]:
    return _event_page(service, since_seq=since_seq, limit=limit, task_id=None)


#: 事件的对外唯一名。
#:
#: R10 §10 还登记着一个旧名 `help_requested`（needs_help → needs_help 的自环），
#: 但平台从来没有写入方：求助的唯一发出名是 `request_help`。名字的收口放在**读接口**
#: 这一处 —— 库里存什么还是什么（历史行照旧读得出来），读事件的人只见到动作名。
EVENT_NAME_ALIASES = {"help_requested": "request_help"}


def _event_page(
    service: SchedulerService, *, since_seq: int, limit: int, task_id: str | None
) -> dict[str, Any]:
    found = service.list_events(since_seq=since_seq, limit=limit + 1, task_id=task_id)
    has_more = len(found) > limit
    found = found[:limit]
    rows = [
        {
            "seq": event.seq,
            "event_name": EVENT_NAME_ALIASES.get(event.event_name, event.event_name),
            "aggregate_type": event.aggregate_type,
            "aggregate_id": event.aggregate_id,
            "actor_type": event.actor_type,
            "actor_id": event.actor_id,
            "payload": event.payload,
            "schema_version": event.schema_version,
            "created_at": event.created_at,
        }
        for event in found
    ]
    last = rows[-1]["seq"] if rows else since_seq
    return {"events": rows, "next_seq": last, "has_more": has_more}


def _bind_message_author(
    request: Request, database: DatabaseDep, body: schemas.PostMessage
) -> None:
    """发消息的人必须就是令牌主体 —— 与 §17 其他写路由同一个口径。

    以前这条路由既没有鉴权、`author_id` 也直接取自请求体：任何持有有效令牌的人都能
    以别人的名义发消息（2026-11-01 实测：拿人的令牌以 `operator` 的名义发一条，结果
    **本人反而读不到自己那条**，因为定向消息按观看人过滤）。而平台上"谁说的"是分发
    与审批的依据 —— 冒用管理员发一句话，管理员 worker 会把它当成自己的口吻处理。

    认证关闭（单机演示）时没有主体可绑，照旧放行：那条路径上本来也没有令牌可言。
    """
    if settings.auth_mode != "enforce":
        return
    try:
        principal = TokenService(database).verify(bearer_token(request))
    except TokenInvalid as exc:
        _refuse(
            database=database,
            request=request,
            principal=None,
            key="message:post",
            reason=getattr(exc, "reason", "token_invalid"),
            status=401,
            code="auth.token_invalid",
        )
    bind_declared(principal, body.author_id, key="message:post", database=database, request=request)
    # 类型也要对得上：人不能以 harness 的身份说话，反之亦然。
    expected = "human" if principal.subject_type == "human" else "harness"
    if str(body.author_kind) != expected:
        _refuse(
            database=database,
            request=request,
            principal=principal,
            key="message:post",
            reason="author_kind_mismatch",
            status=403,
            code="auth.permission_denied",
        )


def _goal_envelope_admin(refs: Any) -> str:
    """The administrator window a project goal names (``""`` when it names none).

    The opening guide posts the goal as a readable message plus one machine
    readable ref (``project-goal-json:<json>``); the administrator worker reads
    that ref.  A malformed ref is not this function's business: the worker
    reports it as it sees it.
    """
    for ref in refs or ():
        text = str(ref or "")
        if not text.startswith("project-goal-json:"):
            continue
        try:
            envelope = json.loads(text[len("project-goal-json:") :])
        except (TypeError, ValueError):
            return ""
        if isinstance(envelope, dict):
            return str(envelope.get("admin") or "").strip()
    return ""


def _reject_unknown_administrator(body: Any) -> None:
    """Refuse a goal that names a window the platform does not recognise.

    Only windows in ``AP_ADMIN_SUBJECTS`` may refine a requirement at all, and
    the administrator worker only acts on the goals addressed to **its own**
    window.  A goal naming any other window is therefore accepted and then
    **silently dropped** (``goal_skipped_for_other_admin``): the owner sees the
    project start, and nothing else ever happens (2026-11-17 真机走查实测到的
    静默失败).

    So the refusal happens here, at the moment the goal is submitted, and it
    says which window was named and which ones the platform accepts -- the
    owner can then fix the setup and resubmit.
    """
    admin = _goal_envelope_admin(getattr(body, "refs", None))
    if not admin:
        return
    administrators = set(getattr(settings, "admin_subjects", frozenset()))
    if admin in administrators:
        return
    raise ApiError(
        "goal.administrator_not_recognised",
        409,
        f"目标里指定的窗口 {admin} 不是平台认可的管理员，这条目标不会被处理",
        details={
            "admin": admin,
            "administrators": sorted(administrators),
            "next": (
                "把该窗口加进平台的管理员白名单（AP_ADMIN_SUBJECTS），"
                "或在开工向导里改选一个白名单里的窗口"
            ),
        },
    )


@read.post("/groups/{group_id}/messages")
def post_message(
    group_id: str,
    body: schemas.PostMessage,
    service: SchedulerDep,
    database: DatabaseDep,
    request: Request,
) -> dict[str, Any]:
    _bind_message_author(request, database, body)
    _reject_unknown_administrator(body)
    return service.post_message(
        group_id=group_id,
        author_kind=body.author_kind,
        author_id=body.author_id,
        body=body.body,
        mentions=body.mentions,
        task_id=body.task_id,
        refs=body.refs,
        direct=body.direct,
    )


@read.get("/groups/{group_id}/messages")
def list_messages(
    group_id: str,
    service: SchedulerDep,
    request: Request,
    database: DatabaseDep,
    since_seq: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> dict[str, Any]:
    # 观看人决定定向消息能否看到：读路径按身份过滤（R10 §19）。
    viewer = _viewer_subject(request, database)
    rows = service.list_messages(group_id, since_seq=since_seq, limit=limit + 1, viewer=viewer)
    has_more = len(rows) > limit
    rows = rows[:limit]
    last = int(rows[-1]["created_seq"]) if rows else since_seq
    return {"messages": rows, "next_seq": last, "has_more": has_more}


# ----------------------------------------------------------------- 记忆书


ledger = APIRouter(prefix="/ledger", tags=["ledger"])


def _ledger_identity(principal: Principal | None, requested: str | None) -> str:
    """这本账属于谁。

    harness 只可能是**令牌里的自己**：请求里带的 harness_id 一律忽略。否则一个
    窗口就能读写别人的清单，"按窗口隔离、防任务书搅在一起"当场失效。
    human 必须显式点名要看哪个窗口 —— 人类没有自己的账。
    """
    if principal is None:
        raise ApiError("auth.required", 401, "ledger needs a harness or human token")
    if principal.subject_type == "harness":
        return principal.subject_id
    harness_id = str(requested or "").strip()
    if not harness_id:
        raise ApiError(
            "ledger.harness_required",
            400,
            "a human token must name the harness_id whose ledger it reads or writes",
        )
    return harness_id


def _require_ledger_group(database: Database, principal: Principal | None, group_id: str) -> None:
    """窗口只能读写自己有足迹的群；human 令牌不受这条限（人在平台层面管全项目）。"""
    if principal is None or principal.subject_type != "harness":
        return
    if not harness_in_group(database, group_id=group_id, harness_id=principal.subject_id):
        raise ApiError(
            "auth.permission_denied",
            403,
            "this window has no membership in that group",
        )


@ledger.get("")
def read_ledger(
    group_id: str,
    database: DatabaseDep,
    principal: _guard("ledger:read"),
    harness_id: str | None = None,
    full: bool = False,
) -> dict[str, Any]:
    """读一本账：条目、五档计数、未收尾条数。

    条目默认是**有界**的（未收尾全部 + 最近 ``CLOSED_TAIL`` 条已收尾）；``?full=1``
    才回整本 —— 一本用了很久的账，全量 JSON 能到 MB 级（2026-11-30 实测 5000 条
    ≈1.2MB），而调用方几乎总是只缺最近几条。计数字段始终是全量的。

    计数与条目走**同一份只读快照**：分两次查询时，并发的 ``ledger_set`` 会让这次
    响应里的计数与条目互相矛盾。
    """
    who = _ledger_identity(principal, harness_id)
    _require_ledger_group(database, principal, group_id)
    return MemoryBookService(database).read_book(group_id=group_id, harness_id=who, full=full)


@ledger.get("/books")
def read_ledger_books(
    group_id: str,
    database: DatabaseDep,
    principal: _guard("ledger:read"),
    full: bool = False,
) -> dict[str, Any]:
    """本群所有窗口的账本 —— **只给人看**。

    窗口读全部账本会直接打穿隔离（一个窗口看见整个项目的清单），所以这里不看
    权限键、看主体类型：harness 只能走 `GET /ledger?harness_id=`，读自己那本。
    """
    # `_guard` 在 off 模式（单账号开发）回 None：那是"没开鉴权"，不是"你是人"。
    # 这一面必须知道看的人是谁，所以 off 模式下同样拒绝 —— 与单本账那条一致。
    if principal is None:
        raise ApiError("auth.required", 401, "ledger needs a human token")
    if principal.subject_type != "human":
        raise ApiError(
            "auth.permission_denied",
            403,
            "all ledgers of a group are readable by a human token only",
        )
    return {
        "group_id": group_id,
        "books": MemoryBookService(database).books(group_id=group_id, full=full),
    }


@ledger.post("/items")
def add_ledger_item(
    body: schemas.LedgerItemAdd,
    database: DatabaseDep,
    principal: _guard("ledger:write"),
) -> dict[str, Any]:
    who = _ledger_identity(principal, body.harness_id)
    _require_ledger_group(database, principal, body.group_id)
    actor = f"{principal.subject_type}:{principal.subject_id}" if principal else "unknown"
    # 来源由令牌身份决定，不由请求体自报：窗口只能记 harness 自己的细步骤，
    # 人只能记 human 事实；"平台"那档只属于平台自己的自动记账。
    if principal is not None and principal.subject_type == "harness":
        source = "harness"
    else:
        if body.source not in ("harness", "human"):
            raise ApiError(
                "ledger.rejected",
                400,
                "human tokens may only write source='human'",
            )
        source = "human"
    try:
        return MemoryBookService(database).add(
            group_id=body.group_id,
            harness_id=who,
            title=body.title,
            status=body.status,
            reason=body.reason,
            task_id=body.task_id,
            source=source,
            actor=actor,
        )
    except LedgerError as exc:
        raise ApiError("ledger.rejected", 400, str(exc)) from exc


@ledger.patch("/items/{item_id}")
def update_ledger_item(
    item_id: str,
    body: schemas.LedgerItemUpdate,
    database: DatabaseDep,
    principal: _guard("ledger:write"),
) -> dict[str, Any]:
    who = _ledger_identity(principal, body.harness_id)
    _require_ledger_group(database, principal, body.group_id)
    actor = f"{principal.subject_type}:{principal.subject_id}" if principal else "unknown"
    # 与 MCP 工具同一条闸：窗口只能改自己记的（source=harness）条目，平台粗账
    # 与人手写的事实不归它改；human 令牌可以整理整本账。
    sources = (
        ("harness",) if principal is not None and principal.subject_type == "harness" else None
    )
    try:
        return MemoryBookService(database).update(
            group_id=body.group_id,
            harness_id=who,
            item_id=item_id,
            status=body.status,
            reason=body.reason,
            actor=actor,
            sources=sources,
        )
    except LedgerError as exc:
        # 越权与不存在同码：不让调用方借错误信息探别人的账。
        raise ApiError("ledger.rejected", 400, str(exc)) from exc
