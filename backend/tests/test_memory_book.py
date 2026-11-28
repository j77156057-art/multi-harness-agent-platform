"""记忆书：清单持久化、五档状态、按窗口隔离、注入渲染。

要钉住的东西（都是这个功能存在的理由）：

* **不丢**：条目跨 attempt 累积（同一本账，seq 只增）；
* **隔离**：A 窗口读不到 B 窗口的账；human 必须点名；
* **状态语义**：partial / dropped 没原因就写不进去（DB 与 service 各挡一次）；
* **压缩不倒**：`prompt_block` 把未收尾条目 + 各档计数渲染成一段可注入的文本。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from app.adapter.protocol import HarnessRegistration
from app.adapter.registry import HarnessRegistry
from app.auth.tokens import TokenService
from app.config import settings
from app.db.connection import Database
from app.db.migrations import apply_migrations
from app.ledger.service import LedgerError, MemoryBookService
from tests.api_support import bootstrap, make_client

GROUP = "g-ledger"
PROJECT = "p-ledger"


def _service(tmp_path: Path) -> tuple[MemoryBookService, Database]:
    db = Database(tmp_path / "state.db")
    with db.connect() as conn:
        apply_migrations(conn)
        # groups.project_id 有外键指向 projects，先建项目再建群。
        conn.execute(
            "INSERT INTO projects(project_id, name, status, created_at)"
            " VALUES (?, 'ledger test project', 'active', '2026-11-28T00:00:00Z')",
            (PROJECT,),
        )
        conn.execute(
            "INSERT INTO groups(group_id, project_id, name, status, created_at)"
            " VALUES (?, ?, 'ledger test', 'active', '2026-11-28T00:00:00Z')",
            (GROUP, PROJECT),
        )
        conn.commit()
    return MemoryBookService(db), db


def test_items_accumulate_and_keep_their_order(tmp_path):
    svc, _ = _service(tmp_path)
    for title in ("第一步：读方案", "第二步：改代码", "第三步：自测"):
        svc.add(group_id=GROUP, harness_id="pi", title=title)

    items = svc.items(group_id=GROUP, harness_id="pi")
    assert [i["title"] for i in items] == ["第一步：读方案", "第二步：改代码", "第三步：自测"]
    assert [i["seq"] for i in items] == [1, 2, 3]
    assert all(i["status"] == "todo" for i in items)


def test_two_windows_do_not_see_each_other(tmp_path):
    svc, _ = _service(tmp_path)
    svc.add(group_id=GROUP, harness_id="pi", title="pi 的活")
    svc.add(group_id=GROUP, harness_id="opencode", title="opencode 的活")

    assert [i["title"] for i in svc.items(group_id=GROUP, harness_id="pi")] == ["pi 的活"]
    assert [i["title"] for i in svc.items(group_id=GROUP, harness_id="opencode")] == [
        "opencode 的活"
    ]


def test_a_window_cannot_touch_another_windows_item(tmp_path):
    svc, _ = _service(tmp_path)
    mine = svc.add(group_id=GROUP, harness_id="pi", title="我的")
    # opencode 拿着 pi 的 item_id 来改：答复与"不存在"一致，不泄露这条的存在。
    with pytest.raises(LedgerError) as excinfo:
        svc.update(
            group_id=GROUP, harness_id="opencode", item_id=mine["item_id"], status="done"
        )
    assert "unknown item" in str(excinfo.value)


def test_partial_and_dropped_need_a_reason(tmp_path):
    svc, _ = _service(tmp_path)
    with pytest.raises(LedgerError):
        svc.add(group_id=GROUP, harness_id="pi", title="压测", status="partial")
    with pytest.raises(LedgerError):
        svc.add(group_id=GROUP, harness_id="pi", title="重构", status="dropped", reason="   ")

    ok = svc.add(
        group_id=GROUP,
        harness_id="pi",
        title="压测 200 并发",
        status="partial",
        reason="条件不允许：本机 4 核，无法复现",
    )
    assert ok["reason"].startswith("条件不允许")

    dropped = svc.add(
        group_id=GROUP, harness_id="pi", title="重构通信层", status="dropped", reason="方案已改"
    )
    assert dropped["status"] == "dropped"


def test_status_change_leaves_a_history_row_and_clears_stale_reason(tmp_path):
    svc, db = _service(tmp_path)
    item = svc.add(
        group_id=GROUP, harness_id="pi", title="导出文件", status="partial", reason="缺字段"
    )
    svc.update(
        group_id=GROUP, harness_id="pi", item_id=item["item_id"], status="done"
    )
    current = svc.items(group_id=GROUP, harness_id="pi")[0]
    assert current["status"] == "done"
    # 从 partial 改成 done，旧理由不能留着（否则变成"已完成，原因是缺字段"）
    assert current["reason"] is None

    events = db.read(
        "SELECT kind, from_status, to_status FROM memory_book_events ORDER BY rowid"
    )
    assert [(e["kind"], e["from_status"], e["to_status"]) for e in events] == [
        ("create", None, "partial"),
        ("status", "partial", "done"),
    ]


def test_summary_counts_every_status(tmp_path):
    svc, _ = _service(tmp_path)
    svc.add(group_id=GROUP, harness_id="pi", title="a")
    svc.add(group_id=GROUP, harness_id="pi", title="b", status="doing")
    svc.add(group_id=GROUP, harness_id="pi", title="c", status="done")
    svc.add(
        group_id=GROUP, harness_id="pi", title="d", status="partial", reason="条件不允许"
    )
    svc.add(group_id=GROUP, harness_id="pi", title="e", status="dropped", reason="改方案")

    summary = svc.summary(group_id=GROUP, harness_id="pi")
    assert summary["total"] == 5
    assert summary["open"] == 3  # todo + doing + partial 都还没收尾
    assert summary["counts"] == {
        "todo": 1,
        "doing": 1,
        "done": 1,
        "partial": 1,
        "dropped": 1,
    }


def test_prompt_block_survives_compaction(tmp_path):
    """注入的那一段：未收尾条目带原因，计数说清"一共列过多少、结掉多少"。"""
    svc, _ = _service(tmp_path)
    svc.add(group_id=GROUP, harness_id="pi", title="读方案", status="done")
    svc.add(group_id=GROUP, harness_id="pi", title="改代码", status="doing")
    svc.add(
        group_id=GROUP,
        harness_id="pi",
        title="压测 200 并发",
        status="partial",
        reason="条件不允许：4 核",
    )
    block = svc.prompt_block(group_id=GROUP, harness_id="pi")

    assert "[任务账本]" in block
    assert "改代码" in block and "doing" in block
    assert "压测 200 并发" in block and "条件不允许：4 核" in block
    # 已完成的条目不逐条列出（清单越长越会把要做的淹掉），但计数要在。
    assert "读方案" not in block
    assert "已完成 1" in block
    assert "共 3 条" in block


def test_prompt_block_is_empty_when_nothing_was_ever_recorded(tmp_path):
    svc, _ = _service(tmp_path)
    assert svc.prompt_block(group_id=GROUP, harness_id="pi") == ""


def test_prompt_block_is_bounded(tmp_path):
    svc, _ = _service(tmp_path)
    for i in range(20):
        svc.add(group_id=GROUP, harness_id="pi", title=f"第 {i} 条")
    block = svc.prompt_block(group_id=GROUP, harness_id="pi")
    assert block.count("\n  - ") == 12  # PROMPT_MAX_ITEMS
    assert "另有 8 条未列出" in block


def test_books_lists_every_window_of_the_group(tmp_path):
    """面板那一面：一次查完本群所有账本（含空账本），各档计数与原因都在。"""
    svc, _ = _service(tmp_path)
    svc.add(group_id=GROUP, harness_id="pi", title="pi 的第一步")
    svc.add(group_id=GROUP, harness_id="pi", title="pi 的第二步", status="done")
    svc.add(
        group_id=GROUP,
        harness_id="opencode",
        title="压测 200 并发",
        status="partial",
        reason="本机只有 4 核，条件不允许",
    )

    books = svc.books(group_id=GROUP)
    by_window = {book["harness_id"]: book for book in books}
    assert set(by_window) == {"pi", "opencode"}

    pi = by_window["pi"]
    assert pi["total"] == 2
    assert pi["open"] == 1  # done 已收尾，不进 open
    assert pi["counts"]["done"] == 1
    assert [item["title"] for item in pi["items"]] == ["pi 的第一步", "pi 的第二步"]

    oc = by_window["opencode"]
    assert oc["open"] == 1
    # 「做了一部分」的原因必须带出来：面板上这一行比一个绿勾有用。
    assert oc["items"][0]["reason"] == "本机只有 4 核，条件不允许"


def test_books_do_not_mix_groups_that_share_a_project(tmp_path):
    """两个群同属一个项目：账本按群隔离，A 区的清单不能出现在 B 区。"""
    svc, db = _service(tmp_path)
    second = "g-ledger-2"
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO groups(group_id, project_id, name, status, created_at)"
            " VALUES (?, ?, 'ledger test 2', 'active', '2026-11-28T00:00:00Z')",
            (second, PROJECT),
        )
        conn.commit()
    svc.add(group_id=GROUP, harness_id="pi", title="A 区的事")
    svc.add(group_id=second, harness_id="pi", title="B 区的事")

    first_books = svc.books(group_id=GROUP)
    assert [item["title"] for item in first_books[0]["items"]] == ["A 区的事"]
    assert [book["harness_id"] for book in svc.books(group_id=second)] == ["pi"]
    assert [item["title"] for item in svc.books(group_id=second)[0]["items"]] == ["B 区的事"]


def test_only_a_human_token_can_read_all_books(tmp_path, monkeypatch):
    """窗口读全群账本 = 隔离当场失效，所以这一面只放行人的令牌。"""
    client, database = make_client(tmp_path)
    # 建项目/群这一步先做：切到 enforce 之后它就要人的令牌了，而这里要验的是
    # ledger/books 这一条，不是建项目的鉴权。
    bootstrap(client)
    monkeypatch.setattr(settings, "auth_mode", "enforce")
    human = TokenService(database).issue(subject_type="human", subject_id="alice")
    # 窗口令牌只发给登记过的窗口（TokenService 自己就挡着），先登记一个。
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
    harness = TokenService(database).issue(subject_type="harness", subject_id="pi")

    response = client.get(
        "/api/v1/ledger/books",
        params={"group_id": "G-1"},
        headers={"Authorization": f"Bearer {human}"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["books"] == []

    response = client.get(
        "/api/v1/ledger/books",
        params={"group_id": "G-1"},
        headers={"Authorization": f"Bearer {harness}"},
    )
    assert response.status_code == 403, response.text
    assert response.json()["error"]["code"] == "auth.permission_denied"
