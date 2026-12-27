from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.auth.tokens import TokenService
from app.config import settings
from app.tasks.service import Conflict, SchedulerService
from tests.api_support import make_client
from tests.merge_support import register_harness

OPERATOR = "office-operator"
AGENT = "agent-window"


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _env(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "auth_mode", "enforce")
    monkeypatch.setattr(settings, "admin_subjects", frozenset({AGENT}))
    client, database = make_client(tmp_path)
    register_harness(database, AGENT, provider="qoder")
    tokens = TokenService(database)
    human = tokens.issue(subject_type="human", subject_id=OPERATOR)
    agent = tokens.issue(subject_type="harness", subject_id=AGENT)
    assert (
        client.post(
            "/api/v1/projects",
            json={"project_id": "P-source", "name": "来源项目"},
            headers=bearer(human),
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v1/projects/P-source/groups",
            json={"group_id": "G-1", "name": "来源群"},
            headers=bearer(human),
        ).status_code
        == 200
    )
    return client, database, human, agent


def _application(project_id="P-approved", group_id="G-approved", **overrides):
    body = {
        "project_id": project_id,
        "project_name": "授权项目",
        "group_id": group_id,
        "group_name": "授权项目主群",
        "purpose": "隔离验证多窗口交付",
        "scope": "仅本项目任务、交付和验收记录",
        "expected_output": "一个可追踪的独立项目与主群",
        "requested_kind": "harness",
        "requested_by": AGENT,
    }
    body.update(overrides)
    return body


def _apply(client, token, body):
    return client.post(
        "/api/v1/groups/G-1/project-creation-requests", json=body, headers=bearer(token)
    )


def _assert_request_pending_untouched(database, request_id, *, project_id, group_id):
    """失败后申请仍 pending、仍是原值，审批字段一个也没写。"""
    row = database.read(
        "SELECT project_id, project_name, group_id, group_name, status,"
        " decided_by_type, decided_by_id, decided_at, decision_reason"
        " FROM project_creation_requests WHERE request_id = ?",
        (request_id,),
    )[0]
    assert row["project_id"] == project_id, row
    assert row["project_name"] == "授权项目", row
    assert row["group_id"] == group_id, row
    assert row["group_name"] == "授权项目主群", row
    assert row["status"] == "pending", row
    assert row["decided_by_type"] is None and row["decided_by_id"] is None, row
    assert row["decided_at"] is None and row["decision_reason"] is None, row


def _install_insert_abort_trigger(database, *, table, column, value):
    """让一次真实 INSERT 撞 sqlite3.IntegrityError：模拟漏网唯一约束。"""
    assert table in {"projects", "groups"}
    assert column in {"project_id", "group_id"}
    with database.transaction() as conn:
        conn.execute(
            f"CREATE TRIGGER abort_{table}_insert BEFORE INSERT ON {table}"
            f" WHEN NEW.{column} = '{value}'"
            f" BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: {table}.{column}'); END"
        )


def _race_approvals(database, request_ids, *, revisions=None):
    barrier = threading.Barrier(len(request_ids))

    def attempt(request_id):
        service = SchedulerService(database)
        barrier.wait(timeout=10)
        try:
            return service.approve_project_creation(
                request_id=request_id,
                decided_by_type="human",
                decided_by_id=OPERATOR,
                reason="并发批准",
                revisions=revisions,
            )
        except Exception as exc:  # pragma: no cover - surfaced by the assertion
            return exc

    with ThreadPoolExecutor(max_workers=len(request_ids)) as pool:
        futures = [pool.submit(attempt, request_id) for request_id in request_ids]
        return [future.result(timeout=30) for future in futures]


def test_agent_only_applies_and_human_approval_creates_with_audit(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    applied = _apply(client, agent, _application())
    assert applied.status_code == 200, applied.text
    request = applied.json()["request"]
    assert request["status"] == "pending"
    assert request["requested_by_type"] == "harness"
    assert request["requested_by_id"] == AGENT
    assert request["purpose"] == "隔离验证多窗口交付"
    assert request["scope"] == "仅本项目任务、交付和验收记录"
    assert request["expected_output"] == "一个可追踪的独立项目与主群"
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-approved'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id = 'G-approved'")

    # 即使 agent 在管理员白名单里，也没有 project:create / group:create 委托。
    denied = client.post(
        f"/api/v1/project-creation-requests/{request['request_id']}/approve",
        json={"decided_by": AGENT, "reason": "自行批准"},
        headers=bearer(agent),
    )
    assert denied.status_code == 403, denied.text
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-approved'")

    approved = client.post(
        f"/api/v1/project-creation-requests/{request['request_id']}/approve",
        json={"decided_by": OPERATOR, "reason": "用途与范围明确，同意隔离验证"},
        headers=bearer(human),
    )
    assert approved.status_code == 200, approved.text
    row = approved.json()["request"]
    assert row["status"] == "approved"
    assert row["decided_by_type"] == "human"
    assert row["decided_by_id"] == OPERATOR
    assert row["decided_at"]
    assert row["decision_reason"] == "用途与范围明确，同意隔离验证"
    assert database.read("SELECT 1 FROM projects WHERE project_id = 'P-approved'")
    assert database.read("SELECT 1 FROM groups WHERE group_id = 'G-approved'")
    assert (
        database.read("SELECT status FROM integration_health WHERE project_id = 'P-approved'")[0][
            "status"
        ]
        == "green"
    )


def test_rejection_requires_reason_and_never_creates(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    applied = _apply(client, agent, _application("P-rejected", "G-rejected"))
    request_id = applied.json()["request"]["request_id"]

    blank = client.post(
        f"/api/v1/project-creation-requests/{request_id}/reject",
        json={"decided_by": OPERATOR, "reason": " "},
        headers=bearer(human),
    )
    assert blank.status_code in {400, 422}, blank.text

    rejected = client.post(
        f"/api/v1/project-creation-requests/{request_id}/reject",
        json={"decided_by": OPERATOR, "reason": "当前预算不支持另建项目"},
        headers=bearer(human),
    )
    assert rejected.status_code == 200, rejected.text
    row = rejected.json()["request"]
    assert row["status"] == "rejected"
    assert row["decided_by_type"] == "human"
    assert row["decided_by_id"] == OPERATOR
    assert row["decided_at"]
    assert row["decision_reason"] == "当前预算不支持另建项目"
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-rejected'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id = 'G-rejected'")


def test_requester_identity_is_bound_to_the_token(tmp_path, monkeypatch):
    client, database, _human, agent = _env(tmp_path, monkeypatch)

    response = _apply(client, agent, _application(requested_by="somebody-else"))

    assert response.status_code == 403, response.text
    assert not database.read("SELECT 1 FROM project_creation_requests")


def test_approval_conflict_rolls_back_project_group_and_decision(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    applied = _apply(client, agent, _application("P-atomic", "G-conflict"))
    request_id = applied.json()["request"]["request_id"]
    assert (
        client.post(
            "/api/v1/projects",
            json={"project_id": "P-other", "name": "其他项目"},
            headers=bearer(human),
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v1/projects/P-other/groups",
            json={"group_id": "G-conflict", "name": "已存在群"},
            headers=bearer(human),
        ).status_code
        == 200
    )

    conflict = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={"decided_by": OPERATOR, "reason": "批准"},
        headers=bearer(human),
    )

    assert conflict.status_code == 409, conflict.text
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-atomic'")
    row = database.read(
        "SELECT status, decided_by_id FROM project_creation_requests WHERE request_id = ?",
        (request_id,),
    )[0]
    assert row["status"] == "pending" and row["decided_by_id"] is None


def test_revised_approval_creates_final_ids_and_keeps_original_audit(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application("P-original", "G-original")).json()["request"][
        "request_id"
    ]

    approved = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "修订 ID 以隔离既有命名空间",
            "project_id": "P-final",
            "project_name": "最终项目",
            "group_id": "G-final",
            "group_name": "最终主群",
        },
        headers=bearer(human),
    )

    assert approved.status_code == 200, approved.text
    row = approved.json()["request"]
    assert row["project_id"] == "P-final" and row["group_id"] == "G-final"
    assert row["original"] == {
        "project_id": "P-original",
        "project_name": "授权项目",
        "group_id": "G-original",
        "group_name": "授权项目主群",
    }
    assert row["revision"]["project_id"] == "P-final"
    assert row["revision"]["reason"] == "修订 ID 以隔离既有命名空间"
    assert row["revision"]["revised_by_id"] == OPERATOR
    assert database.read("SELECT 1 FROM projects WHERE project_id = 'P-final'")
    assert database.read("SELECT 1 FROM groups WHERE group_id = 'G-final'")
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-original'")
    audit = database.read(
        "SELECT original_project_id, final_project_id, reason, revised_by_id"
        " FROM project_creation_request_revisions WHERE request_id = ?",
        (request_id,),
    )[0]
    assert dict(audit) == {
        "original_project_id": "P-original",
        "final_project_id": "P-final",
        "reason": "修订 ID 以隔离既有命名空间",
        "revised_by_id": OPERATOR,
    }
    # 同一申请重复批准仍然冲突，不可能创建第二份项目。
    duplicate = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={"decided_by": OPERATOR, "reason": "再次批准"},
        headers=bearer(human),
    )
    assert duplicate.status_code == 409
    assert len(database.read("SELECT project_id FROM projects WHERE project_id = 'P-final'")) == 1


def test_revised_rejection_keeps_revision_audit_but_creates_nothing(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application("P-original", "G-original")).json()["request"][
        "request_id"
    ]

    rejected = client.post(
        f"/api/v1/project-creation-requests/{request_id}/reject",
        json={
            "decided_by": OPERATOR,
            "reason": "修订后仍不符合预算",
            "project_id": "P-revised-rejected",
            "project_name": "修订后拒绝项目",
            "group_id": "G-revised-rejected",
            "group_name": "修订后拒绝群",
        },
        headers=bearer(human),
    )

    assert rejected.status_code == 200, rejected.text
    row = rejected.json()["request"]
    assert row["status"] == "rejected"
    assert row["project_id"] == "P-revised-rejected"
    assert row["original"]["project_id"] == "P-original"
    assert row["revision"]["group_id"] == "G-revised-rejected"
    assert not database.read(
        "SELECT 1 FROM projects WHERE project_id IN ('P-original', 'P-revised-rejected')"
    )
    assert not database.read(
        "SELECT 1 FROM groups WHERE group_id IN ('G-original', 'G-revised-rejected')"
    )
    assert database.read(
        "SELECT 1 FROM project_creation_request_revisions WHERE request_id = ?", (request_id,)
    )


def test_revision_requires_reason_and_does_not_partially_write(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application("P-original", "G-original")).json()["request"][
        "request_id"
    ]

    response = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={"decided_by": OPERATOR, "reason": " ", "project_id": "P-final"},
        headers=bearer(human),
    )

    assert response.status_code in {400, 422}, response.text
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-final'")
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    row = database.read(
        "SELECT project_id, status FROM project_creation_requests WHERE request_id = ?",
        (request_id,),
    )[0]
    assert row["project_id"] == "P-original" and row["status"] == "pending"

    blank = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={"decided_by": OPERATOR, "reason": "清空名称", "project_name": "   "},
        headers=bearer(human),
    )
    assert blank.status_code in {400, 422}, blank.text
    row = database.read(
        "SELECT project_name, status FROM project_creation_requests WHERE request_id = ?",
        (request_id,),
    )[0]
    assert row["project_name"] == "授权项目" and row["status"] == "pending"


def test_revision_conflict_rolls_back_revision_and_creation(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application("P-original", "G-original")).json()["request"][
        "request_id"
    ]
    assert (
        client.post(
            "/api/v1/projects",
            json={"project_id": "P-other", "name": "其他项目"},
            headers=bearer(human),
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v1/projects/P-other/groups",
            json={"group_id": "G-final", "name": "已存在群"},
            headers=bearer(human),
        ).status_code
        == 200
    )

    response = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "尝试修订",
            "project_id": "P-final",
            "group_id": "G-final",
        },
        headers=bearer(human),
    )

    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == "group.id_conflict"
    assert "G-final" in error["message"] and "already exists" in error["message"]
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-final'")
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    row = database.read(
        "SELECT project_id, project_name, group_id, group_name, status, decided_by_id,"
        " decision_reason FROM project_creation_requests WHERE request_id = ?",
        (request_id,),
    )[0]
    assert (
        row["project_id"] == "P-original"
        and row["group_id"] == "G-original"
        and row["status"] == "pending"
    )
    assert row["project_name"] == "授权项目" and row["group_name"] == "授权项目主群"
    assert row["decided_by_id"] is None and row["decision_reason"] is None


def test_requests_are_readable_with_scope_and_decision_facts(tmp_path, monkeypatch):
    client, _database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application()).json()["request"]["request_id"]

    listed = client.get(
        "/api/v1/project-creation-requests", params={"status": "pending"}, headers=bearer(human)
    )

    assert listed.status_code == 200, listed.text
    rows = listed.json()["requests"]
    assert len(rows) == 1
    assert rows[0]["request_id"] == request_id
    assert rows[0]["scope"] and rows[0]["expected_output"]


def test_revision_conflict_with_existing_project_returns_409_code_and_rolls_back(
    tmp_path, monkeypatch
):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application("P-original", "G-original")).json()["request"][
        "request_id"
    ]
    assert (
        client.post(
            "/api/v1/projects",
            json={"project_id": "P-existing", "name": "既有项目"},
            headers=bearer(human),
        ).status_code
        == 200
    )

    response = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "修订撞既有项目",
            "project_id": "P-existing",
            "project_name": "撞名项目",
            "group_id": "G-final",
            "group_name": "撞名主群",
        },
        headers=bearer(human),
    )

    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == "project.id_conflict"
    assert "P-existing" in error["message"] and "already exists" in error["message"]
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-final'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id = 'G-final'")
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    assert len(database.read("SELECT 1 FROM projects WHERE project_id = 'P-existing'")) == 1
    _assert_request_pending_untouched(
        database, request_id, project_id="P-original", group_id="G-original"
    )


def test_revision_to_project_id_claimed_by_other_pending_request_is_rejected(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    first = _apply(client, agent, _application("P-original", "G-original")).json()["request"]
    second = _apply(client, agent, _application("P-second", "G-second")).json()["request"]
    assert first["status"] == second["status"] == "pending"

    response = client.post(
        f"/api/v1/project-creation-requests/{first['request_id']}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "改成另一条待审申请要用的项目 ID",
            "project_id": "P-second",
            "project_name": "撞车项目",
        },
        headers=bearer(human),
    )

    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == "project.id_conflict"
    assert "P-second" in error["message"] and "pending" in error["message"]
    assert second["request_id"] in error["message"]
    _assert_request_pending_untouched(
        database, first["request_id"], project_id="P-original", group_id="G-original"
    )
    _assert_request_pending_untouched(
        database, second["request_id"], project_id="P-second", group_id="G-second"
    )
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    assert not database.read(
        "SELECT 1 FROM projects WHERE project_id IN ('P-original', 'P-second')"
    )
    assert not database.read("SELECT 1 FROM groups WHERE group_id IN ('G-original', 'G-second')")


def test_revision_to_group_id_claimed_by_other_pending_request_is_rejected(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    first = _apply(client, agent, _application("P-original", "G-original")).json()["request"]
    second = _apply(client, agent, _application("P-second", "G-second")).json()["request"]
    assert first["status"] == second["status"] == "pending"

    response = client.post(
        f"/api/v1/project-creation-requests/{first['request_id']}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "改成另一条待审申请要用的群 ID",
            "group_id": "G-second",
            "group_name": "撞车主群",
        },
        headers=bearer(human),
    )

    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == "group.id_conflict"
    assert "G-second" in error["message"] and "pending" in error["message"]
    assert second["request_id"] in error["message"]
    _assert_request_pending_untouched(
        database, first["request_id"], project_id="P-original", group_id="G-original"
    )
    _assert_request_pending_untouched(
        database, second["request_id"], project_id="P-second", group_id="G-second"
    )
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    assert not database.read(
        "SELECT 1 FROM projects WHERE project_id IN ('P-original', 'P-second')"
    )
    assert not database.read("SELECT 1 FROM groups WHERE group_id IN ('G-original', 'G-second')")


def test_approval_without_revision_still_checks_other_pending_ids(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    first = _apply(client, agent, _application("P-original", "G-original")).json()["request"]
    with database.transaction() as conn:
        conn.execute(
            "INSERT INTO project_creation_requests(request_id, project_id, project_name,"
            " group_id, group_name, source_group_id, purpose, scope, expected_output,"
            " requested_by_type, requested_by_id, status, created_at)"
            " VALUES ('PCR-other', 'P-original', '授权项目', 'G-other', '授权项目主群',"
            " 'G-1', 'p', 's', 'e', 'harness', ?, 'pending',"
            " '2026-01-01T00:00:00+00:00')",
            (AGENT,),
        )

    response = client.post(
        f"/api/v1/project-creation-requests/{first['request_id']}/approve",
        json={"decided_by": OPERATOR, "reason": "直接批准，不改 ID"},
        headers=bearer(human),
    )

    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == "project.id_conflict"
    assert "P-original" in error["message"] and "PCR-other" in error["message"]
    _assert_request_pending_untouched(
        database, first["request_id"], project_id="P-original", group_id="G-original"
    )
    _assert_request_pending_untouched(
        database, "PCR-other", project_id="P-original", group_id="G-other"
    )
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-original'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id IN ('G-original', 'G-other')")


def test_name_only_revision_is_not_blocked_by_other_pending_request(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    first = _apply(client, agent, _application("P-original", "G-original")).json()["request"]
    second = _apply(client, agent, _application("P-second", "G-second")).json()["request"]

    approved = client.post(
        f"/api/v1/project-creation-requests/{first['request_id']}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "只修订名称，不涉及 ID",
            "project_name": "只改名称的项目",
            "group_name": "只改名称的主群",
        },
        headers=bearer(human),
    )

    assert approved.status_code == 200, approved.text
    row = approved.json()["request"]
    assert row["status"] == "approved"
    assert row["project_id"] == "P-original" and row["group_id"] == "G-original"
    assert row["project_name"] == "只改名称的项目"
    assert row["group_name"] == "只改名称的主群"
    assert row["original"]["project_name"] == "授权项目"
    assert row["revision"]["project_name"] == "只改名称的项目"
    assert database.read("SELECT 1 FROM projects WHERE project_id = 'P-original'")
    assert database.read("SELECT 1 FROM groups WHERE group_id = 'G-original'")
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-second'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id = 'G-second'")
    assert not database.read(
        "SELECT 1 FROM project_creation_request_revisions WHERE request_id = ?",
        (second["request_id"],),
    )
    _assert_request_pending_untouched(
        database, second["request_id"], project_id="P-second", group_id="G-second"
    )


def test_rejection_can_still_revise_to_ids_claimed_elsewhere(tmp_path, monkeypatch):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    first = _apply(client, agent, _application("P-original", "G-original")).json()["request"]
    second = _apply(client, agent, _application("P-second", "G-second")).json()["request"]
    assert (
        client.post(
            "/api/v1/projects",
            json={"project_id": "P-existing", "name": "既有项目"},
            headers=bearer(human),
        ).status_code
        == 200
    )

    rejected = client.post(
        f"/api/v1/project-creation-requests/{first['request_id']}/reject",
        json={
            "decided_by": OPERATOR,
            "reason": "修订只为留档，拒绝不创建任何资源",
            "project_id": "P-existing",
            "group_id": "G-second",
        },
        headers=bearer(human),
    )

    assert rejected.status_code == 200, rejected.text
    row = rejected.json()["request"]
    assert row["status"] == "rejected"
    assert row["project_id"] == "P-existing" and row["group_id"] == "G-second"
    assert row["revision"]["project_id"] == "P-existing"
    assert len(database.read("SELECT 1 FROM projects WHERE project_id = 'P-existing'")) == 1
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-original'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id = 'G-second'")
    _assert_request_pending_untouched(
        database, second["request_id"], project_id="P-second", group_id="G-second"
    )
    assert not database.read(
        "SELECT 1 FROM project_creation_request_revisions WHERE request_id = ?",
        (second["request_id"],),
    )


@pytest.mark.parametrize(
    ("table", "column", "target_id", "expected_code"),
    [
        ("projects", "project_id", "P-approved", "project.id_conflict"),
        ("groups", "group_id", "G-approved", "group.id_conflict"),
    ],
)
def test_insert_integrity_error_maps_to_conflict_and_rolls_back(
    tmp_path, monkeypatch, table, column, target_id, expected_code
):
    client, database, human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application("P-original", "G-original")).json()["request"][
        "request_id"
    ]
    _install_insert_abort_trigger(database, table=table, column=column, value=target_id)

    response = client.post(
        f"/api/v1/project-creation-requests/{request_id}/approve",
        json={
            "decided_by": OPERATOR,
            "reason": "修改 ID 后批准",
            "project_id": "P-approved",
            "group_id": "G-approved",
        },
        headers=bearer(human),
    )

    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == expected_code
    assert target_id in error["message"] and "already exists" in error["message"]
    # 即便组插入时才触发 IntegrityError，先写入的项目/健康行/修订也必须整体回滚。
    assert not database.read("SELECT 1 FROM projects WHERE project_id = 'P-approved'")
    assert not database.read("SELECT 1 FROM groups WHERE group_id = 'G-approved'")
    assert not database.read("SELECT 1 FROM integration_health WHERE project_id = 'P-approved'")
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    _assert_request_pending_untouched(
        database, request_id, project_id="P-original", group_id="G-original"
    )


def test_two_racing_approvals_with_the_same_target_ids_create_exactly_one(tmp_path, monkeypatch):
    client, database, _human, agent = _env(tmp_path, monkeypatch)
    first = _apply(client, agent, _application("P-race-a", "G-race-a")).json()["request"]
    second = _apply(client, agent, _application("P-race-b", "G-race-b")).json()["request"]
    revisions = {"project_id": "P-race", "group_id": "G-race"}

    results = _race_approvals(
        database, [first["request_id"], second["request_id"]], revisions=revisions
    )

    unexpected = [result for result in results if not isinstance(result, dict | Conflict)]
    assert not unexpected, f"a racer failed unexpectedly: {unexpected!r}"
    successes = [result for result in results if isinstance(result, dict)]
    conflicts = [result for result in results if isinstance(result, Conflict)]
    assert len(successes) == 1, f"expected exactly one winner, got {results!r}"
    assert len(conflicts) == 1, f"expected exactly one conflict, got {results!r}"
    assert conflicts[0].code == "project.id_conflict"
    rows = database.read(
        "SELECT request_id, project_id, group_id, status FROM project_creation_requests"
        " ORDER BY request_id"
    )
    approved = [row for row in rows if row["status"] == "approved"]
    pending = [row for row in rows if row["status"] == "pending"]
    assert len(approved) == 1 and len(pending) == 1
    assert approved[0]["project_id"] == "P-race" and approved[0]["group_id"] == "G-race"
    assert (pending[0]["project_id"], pending[0]["group_id"]) in {
        ("P-race-a", "G-race-a"),
        ("P-race-b", "G-race-b"),
    }
    revisions_rows = database.read(
        "SELECT request_id, final_project_id, final_group_id"
        " FROM project_creation_request_revisions"
    )
    assert len(revisions_rows) == 1
    assert revisions_rows[0]["request_id"] == approved[0]["request_id"]
    assert (
        revisions_rows[0]["final_project_id"] == "P-race"
        and revisions_rows[0]["final_group_id"] == "G-race"
    )
    assert len(database.read("SELECT 1 FROM projects WHERE project_id = 'P-race'")) == 1
    assert len(database.read("SELECT 1 FROM groups WHERE group_id = 'G-race'")) == 1
    assert not database.read("SELECT 1 FROM projects WHERE project_id IN ('P-race-a', 'P-race-b')")
    assert not database.read("SELECT 1 FROM groups WHERE group_id IN ('G-race-a', 'G-race-b')")


def test_concurrent_approval_of_the_same_request_succeeds_once(tmp_path, monkeypatch):
    client, database, _human, agent = _env(tmp_path, monkeypatch)
    request_id = _apply(client, agent, _application()).json()["request"]["request_id"]

    results = _race_approvals(database, [request_id, request_id])

    unexpected = [result for result in results if not isinstance(result, dict | Conflict)]
    assert not unexpected, f"a racer failed unexpectedly: {unexpected!r}"
    successes = [result for result in results if isinstance(result, dict)]
    conflicts = [result for result in results if isinstance(result, Conflict)]
    assert len(successes) == 1, f"expected exactly one winner, got {results!r}"
    assert len(conflicts) == 1, f"expected exactly one conflict, got {results!r}"
    assert successes[0]["status"] == "approved"
    assert len(database.read("SELECT 1 FROM projects WHERE project_id = 'P-approved'")) == 1
    assert len(database.read("SELECT 1 FROM groups WHERE group_id = 'G-approved'")) == 1
    assert not database.read("SELECT 1 FROM project_creation_request_revisions")
    row = database.read(
        "SELECT status, decided_by_id FROM project_creation_requests WHERE request_id = ?",
        (request_id,),
    )[0]
    assert row["status"] == "approved" and row["decided_by_id"] == OPERATOR
