"""账本 HTTP 面的身份闸：来源不能自报、平台/人的条目不归窗口改、群要有归属。

这三条在 MCP 工具那条路（`ledger_tools`）都已经有闸；HTTP 路由是另一条入口，
不补就会绕过。这里用真实 TestClient + enforce 鉴权钉住。
"""

from __future__ import annotations

from pathlib import Path

from app.adapter.protocol import HarnessRegistration
from app.adapter.registry import HarnessRegistry
from app.auth.tokens import TokenService
from app.config import settings
from app.ledger.service import MemoryBookService, record_task_claim
from tests.api_support import bootstrap, make_client
from tests.claim_support import seed_task

GROUP = "G-1"
OTHER_GROUP = "G-2"


def _rig(tmp_path: Path, monkeypatch):
    client, database = make_client(tmp_path)
    bootstrap(client, project_id="P-1", group_id=GROUP)
    # 另一个项目的群：pi 在那里没有任何足迹
    response = client.post("/api/v1/projects", json={"project_id": "P-2", "name": "other"})
    assert response.status_code == 200, response.text
    response = client.post(
        "/api/v1/projects/P-2/groups",
        json={"group_id": OTHER_GROUP, "name": "other-group"},
    )
    assert response.status_code == 200, response.text

    seed_task(database, task_id="T-1", group_id=GROUP)
    with database.transaction() as conn:
        conn.execute(
            "UPDATE tasks SET assigned_harness_ids_json = ? WHERE task_id = ?",
            ('["pi"]', "T-1"),
        )

    monkeypatch.setattr(settings, "auth_mode", "enforce")
    HarnessRegistry(database).register(
        HarnessRegistration(
            harness_id="pi",
            name="pi",
            provider="test",
            adapter="pi",
            adapter_version="1",
            capabilities=("implementation",),
            registration_version="r1",
        )
    )
    tokens = TokenService(database)
    harness = tokens.issue(subject_type="harness", subject_id="pi")
    human = tokens.issue(subject_type="human", subject_id="alice")
    return (
        client,
        database,
        {"Authorization": f"Bearer {harness}"},
        {"Authorization": f"Bearer {human}"},
    )


def _items(database) -> list[dict[str, object]]:
    return [dict(row) for row in database.read("SELECT * FROM memory_book_items ORDER BY seq")]


def test_a_harness_cannot_forge_the_source_of_its_entry(tmp_path, monkeypatch):
    client, database, harness, _human = _rig(tmp_path, monkeypatch)

    response = client.post(
        "/api/v1/ledger/items",
        headers=harness,
        json={"group_id": GROUP, "title": "假平台账", "source": "platform"},
    )

    assert response.status_code == 200, response.text
    assert response.json()["source"] == "harness"
    assert _items(database)[0]["source"] == "harness"


def test_a_harness_cannot_patch_platform_or_human_entries(tmp_path, monkeypatch):
    client, database, harness, _human = _rig(tmp_path, monkeypatch)
    service = MemoryBookService(database)
    with database.transaction() as conn:
        record_task_claim(conn, group_id=GROUP, harness_id="pi", task_id="T-1", title="平台粗账")
    human_entry = service.add(
        group_id=GROUP, harness_id="pi", title="人手写的", source="human", actor="alice"
    )
    platform_entry = [item for item in _items(database) if item["source"] == "platform"][0]

    for item_id in (platform_entry["item_id"], human_entry["item_id"]):
        response = client.patch(
            f"/api/v1/ledger/items/{item_id}",
            headers=harness,
            json={"group_id": GROUP, "status": "done"},
        )
        assert response.status_code == 400, response.text
        assert response.json()["error"]["code"] == "ledger.rejected"

    after = {item["item_id"]: item["status"] for item in _items(database)}
    assert after[platform_entry["item_id"]] == "doing"
    assert after[human_entry["item_id"]] == "todo"

    # 窗口自己记的那条仍然能改
    created = client.post(
        "/api/v1/ledger/items",
        headers=harness,
        json={"group_id": GROUP, "title": "自己拆的步骤"},
    )
    assert created.status_code == 200, created.text
    own_id = created.json()["item_id"]
    response = client.patch(
        f"/api/v1/ledger/items/{own_id}",
        headers=harness,
        json={"group_id": GROUP, "status": "done"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "done"


def test_a_harness_cannot_write_or_read_a_group_it_has_no_footprint_in(tmp_path, monkeypatch):
    client, database, harness, _human = _rig(tmp_path, monkeypatch)

    response = client.post(
        "/api/v1/ledger/items",
        headers=harness,
        json={"group_id": OTHER_GROUP, "title": "跨项目写账"},
    )
    assert response.status_code == 403, response.text
    assert response.json()["error"]["code"] == "auth.permission_denied"

    response = client.get("/api/v1/ledger", headers=harness, params={"group_id": OTHER_GROUP})
    assert response.status_code == 403, response.text

    books = database.read("SELECT book_id FROM memory_books WHERE group_id = ?", (OTHER_GROUP,))
    assert books == [], "被拒的请求不能在别的群建出账本"


def test_a_human_token_cannot_forge_platform_source(tmp_path, monkeypatch):
    client, _database, _harness, human = _rig(tmp_path, monkeypatch)

    response = client.post(
        "/api/v1/ledger/items",
        headers=human,
        json={"group_id": GROUP, "harness_id": "pi", "title": "人写的", "source": "platform"},
    )
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "ledger.rejected"

    response = client.post(
        "/api/v1/ledger/items",
        headers=human,
        json={"group_id": GROUP, "harness_id": "pi", "title": "人写的"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["source"] == "human"
