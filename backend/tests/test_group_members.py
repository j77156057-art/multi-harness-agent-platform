"""持久化成员：空项目也有成员，/projects 直接带群 id 与成员。"""

from __future__ import annotations

from pathlib import Path

from app.config import settings
from tests.api_support import bootstrap, make_client


def _rig(tmp_path):
    client, database = make_client(tmp_path)
    bootstrap(client, project_id="P-1", group_id="G-1")
    return client, database


def test_members_can_be_added_listed_and_removed(tmp_path):
    client, _database = _rig(tmp_path)

    added = client.post(
        "/api/v1/groups/G-1/members",
        json={"harness_id": "codex-window", "role": "member"},
    )
    assert added.status_code == 200, added.text
    # 幂等：重复添加不改行数。
    again = client.post("/api/v1/groups/G-1/members", json={"harness_id": "codex-window"})
    assert again.status_code == 200, again.text

    listed = client.get("/api/v1/groups/G-1/members")
    assert listed.status_code == 200
    assert [m["harness_id"] for m in listed.json()["members"]] == ["codex-window"]

    removed = client.delete("/api/v1/groups/G-1/members/codex-window")
    assert removed.status_code == 200
    assert removed.json()["removed"] is True
    assert client.get("/api/v1/groups/G-1/members").json()["members"] == []


def test_projects_include_group_and_members_even_with_zero_tasks(tmp_path):
    client, _database = _rig(tmp_path)
    client.post("/api/v1/groups/G-1/members", json={"harness_id": "codex-window"})
    client.post(
        "/api/v1/projects",
        json={"project_id": "P-EMPTY", "name": "空项目"},
    )
    client.post(
        "/api/v1/projects/P-EMPTY/groups",
        json={"group_id": "G-EMPTY", "name": "主群"},
    )
    client.post("/api/v1/groups/G-EMPTY/members", json={"harness_id": "qoder-window"})

    projects = {p["project_id"]: p for p in client.get("/api/v1/projects").json()["projects"]}

    assert projects["P-EMPTY"]["group_id"] == "G-EMPTY"
    assert projects["P-EMPTY"]["group_ids"] == ["G-EMPTY"]
    assert projects["P-EMPTY"]["members"] == ["qoder-window"]
    assert projects["P-1"]["group_id"] == "G-1"
    assert projects["P-1"]["members"] == ["codex-window"]


def test_member_routes_reject_unknown_group_and_bad_role(tmp_path):
    client, _database = _rig(tmp_path)

    missing = client.post("/api/v1/groups/NOPE/members", json={"harness_id": "x"})
    assert missing.status_code == 404
    assert client.get("/api/v1/groups/NOPE/members").status_code == 404

    bad_role = client.post("/api/v1/groups/G-1/members", json={"harness_id": "x", "role": "owner"})
    assert bad_role.status_code in (400, 422)


def test_purging_a_project_with_persisted_members_succeeds(tmp_path):
    """034 的 group_members 外键没有级联：删除项目前必须先删成员行。"""
    from app.projects.purge import purge_due_projects_detailed

    client, database = _rig(tmp_path)
    added = client.post("/api/v1/groups/G-1/members", json={"harness_id": "codex-window"})
    assert added.status_code == 200, added.text
    with database.transaction() as conn:
        conn.execute(
            "UPDATE projects SET trashed_at = '2026-01-01T00:00:00+00:00'"
            " WHERE project_id = 'P-1'"
        )

    purged, skipped = purge_due_projects_detailed(database)

    assert skipped == []
    assert [item["project_id"] for item in purged] == ["P-1"]
    assert database.read("SELECT 1 FROM projects WHERE project_id = 'P-1'") == []
    assert database.read("SELECT 1 FROM groups WHERE group_id = 'G-1'") == []
    assert database.read("SELECT 1 FROM group_members WHERE group_id = 'G-1'") == []


def test_member_and_project_reads_hide_assistants_and_configured_admins(tmp_path, monkeypatch):
    client, database = _rig(tmp_path)
    monkeypatch.setattr(settings, "admin_subjects", frozenset({"admin-window"}))
    for harness_id in ("codex-window", "office-admin", "office-assistant", "admin-window"):
        response = client.post("/api/v1/groups/G-1/members", json={"harness_id": harness_id})
        assert response.status_code == 200, response.text

    assert [
        m["harness_id"] for m in client.get("/api/v1/groups/G-1/members").json()["members"]
    ] == ["codex-window"]
    projects = {p["project_id"]: p for p in client.get("/api/v1/projects").json()["projects"]}
    assert projects["P-1"]["members"] == ["codex-window"]
    # 过滤只发生在读面；成员行本身仍保留（改配置后可恢复显示/审计不丢）。
    assert len(database.read("SELECT 1 FROM group_members WHERE group_id = 'G-1'")) == 4


def test_035_backfills_only_registered_reviewers(tmp_path):
    """035 补回 reviewer：只收仍在册的 harness，不把人类/已删窗口/外部身份灌进来。"""
    import shutil
    import sqlite3

    from app.db.migrations import apply_migrations

    migrations = tmp_path / "migrations"
    migrations.mkdir()
    source = Path(__file__).resolve().parents[1] / "migrations"
    for path in sorted(source.glob("*.sql")):
        if path.name < "035_":
            shutil.copy2(path, migrations / path.name)

    conn = sqlite3.connect(tmp_path / "state.db")
    try:
        assert apply_migrations(conn, migrations) == 34
        conn.execute(
            "INSERT INTO projects(project_id, name, created_at) VALUES ('P-1', 'p', '2026-01-01')"
        )
        conn.execute(
            "INSERT INTO groups(group_id, project_id, name, created_at)"
            " VALUES ('G-1', 'P-1', 'g', '2026-01-01')"
        )
        conn.execute(
            "INSERT INTO tasks(task_id, group_id, status, attempt_no, created_at, updated_at)"
            " VALUES ('T-1', 'G-1', 'awaiting_review', 1, '2026-01-01', '2026-01-01')"
        )
        conn.execute(
            "INSERT INTO task_attempts(attempt_id, task_id, attempt_no, owner, fencing_epoch,"
            " status, created_at) VALUES ('T-1.a1', 'T-1', 1, 'executor', 1, 'released', '2026-01-01')"
        )
        for harness_id, removed_at in (
            ("rev-registered", None),
            ("rev-removed", "2026-02-01T00:00:00+00:00"),
        ):
            conn.execute(
                "INSERT INTO harnesses(harness_id, provider, adapter, status,"
                " capabilities_json, created_at, removed_at) VALUES (?, 'p', 'a', 'offline', '[]',"
                " '2026-01-01', ?)",
                (harness_id, removed_at),
            )
        for reviewer in ("rev-registered", "rev-unregistered", "rev-removed", "human-reviewer"):
            conn.execute(
                "INSERT INTO reviews(review_id, task_id, attempt_id, reviewer_harness_id,"
                " reviewer_provider, status) VALUES (?, 'T-1', 'T-1.a1', ?, 'p', 'completed')",
                (f"R-{reviewer}", reviewer),
            )
        conn.commit()

        assert apply_migrations(conn) == 1
        rows = conn.execute(
            "SELECT harness_id FROM group_members WHERE group_id = 'G-1' ORDER BY harness_id"
        ).fetchall()
        assert [row[0] for row in rows] == ["rev-registered"]
    finally:
        conn.close()
