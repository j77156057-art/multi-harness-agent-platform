"""窗口自己的账本工具（P3 工具面）。

钉住三条：写进去的是自己的账（source=harness，挂在当前任务名下）、只改自己记的
条目（platform 粗账与人写的都不动）、拒绝是给模型看的句子而不是异常。
"""

from __future__ import annotations

import pytest

from app.agenttools.ledger_tools import ledger_tools
from app.agenttools.mcp import Attempt, registry_for
from app.agenttools.registry import ToolRefused
from app.ledger.service import MemoryBookService, ensure_book, record_task_claim
from tests.claim_support import make_database, seed_project, seed_task

GROUP = "G-1"
TASK = "T-1"


@pytest.fixture()
def env(tmp_path):
    db = make_database(tmp_path)
    seed_project(db)
    seed_task(db)
    attempt = Attempt(
        task_id=TASK,
        attempt_id=f"{TASK}.a1",
        harness_id="pi",
        worktree=tmp_path,
        paths=(),
        group_id=GROUP,
    )
    return ledger_tools(attempt, db), db


def _items(db):
    return [dict(r) for r in db.read("SELECT * FROM memory_book_items ORDER BY seq")]


def test_add_records_a_harness_item_under_the_current_task(env):
    tools, db = env
    said = tools["ledger_add"].run({"title": "改完配置读取", "status": "doing"})

    assert "已记下 #1（doing）" in said
    assert "ledger_set" in said, "要告诉模型下一步怎么改它"
    item = _items(db)[0]
    assert item["source"] == "harness"
    assert item["task_id"] == TASK
    assert item["title"] == "改完配置读取"


def test_add_defaults_to_todo_and_can_name_another_task(env):
    tools, db = env
    tools["ledger_add"].run({"title": "先看一眼现状"})
    tools["ledger_add"].run({"title": "另一条活的步骤", "task_id": "T-9"})

    items = _items(db)
    assert items[0]["status"] == "todo"
    assert items[0]["task_id"] == TASK
    assert items[1]["task_id"] == "T-9"


def test_add_refuses_partial_without_a_reason(env):
    tools, _db = env
    with pytest.raises(ToolRefused, match="原因|reason"):
        tools["ledger_add"].run({"title": "只做了一半", "status": "partial"})


def test_set_moves_your_own_item(env):
    tools, db = env
    tools["ledger_add"].run({"title": "改完配置读取"})
    item_id = _items(db)[0]["item_id"]

    said = tools["ledger_set"].run({"item_id": item_id, "status": "done"})

    assert "现在是 done" in said
    assert _items(db)[0]["status"] == "done"


def test_set_cannot_touch_the_platform_row(env):
    """平台粗账是平台的事实：窗口改不了，也不能借报错探到它。"""
    tools, db = env
    with db.transaction() as conn:
        record_task_claim(conn, group_id=GROUP, harness_id="pi", task_id=TASK, title="平台记的那条")
    platform_item = [i for i in _items(db) if i["source"] == "platform"][0]

    with pytest.raises(ToolRefused, match="unknown item"):
        tools["ledger_set"].run({"item_id": platform_item["item_id"], "status": "done"})

    assert [i for i in _items(db) if i["source"] == "platform"][0]["status"] == "doing"


def test_set_cannot_touch_what_a_person_wrote(env):
    tools, db = env
    row = MemoryBookService(db).add(
        group_id=GROUP, harness_id="pi", title="人写的", source="human", actor="office-operator"
    )

    with pytest.raises(ToolRefused, match="unknown item"):
        tools["ledger_set"].run({"item_id": row["item_id"], "status": "done"})

    assert _items(db)[0]["status"] == "todo"


def test_set_needs_status_or_reason(env):
    tools, db = env
    tools["ledger_add"].run({"title": "改完配置读取"})
    item_id = _items(db)[0]["item_id"]
    with pytest.raises(ToolRefused, match="至少"):
        tools["ledger_set"].run({"item_id": item_id})


def test_one_member_cannot_write_into_anothers_book(tmp_path):
    db = make_database(tmp_path)
    seed_project(db)
    seed_task(db)
    attempt = Attempt(
        task_id=TASK,
        attempt_id=f"{TASK}.a1",
        harness_id="someone-else",
        worktree=tmp_path,
        paths=(),
        group_id=GROUP,
    )
    tools = ledger_tools(attempt, db)
    tools["ledger_add"].run({"title": "别人的账"})

    # 同群、换窗口：那本账在 pi 名下，别人的 id 不该能改。
    pi_attempt = Attempt(
        task_id=TASK,
        attempt_id=f"{TASK}.a1",
        harness_id="pi",
        worktree=tmp_path,
        paths=(),
        group_id=GROUP,
    )
    pi_tools = ledger_tools(pi_attempt, db)
    item_id = _items(db)[0]["item_id"]
    with pytest.raises(ToolRefused, match="unknown item"):
        pi_tools["ledger_set"].run({"item_id": item_id, "status": "done"})


def test_an_attempt_without_a_group_is_refused(env):
    tools, db = env
    orphan = Attempt(
        task_id=TASK,
        attempt_id=f"{TASK}.a1",
        harness_id="pi",
        worktree=db.path.parent,
        paths=(),
        group_id="",
    )
    with pytest.raises(ToolRefused, match="分组"):
        ledger_tools(orphan, db)["ledger_add"].run({"title": "无主的账"})


def test_registry_gains_the_ledger_tools_only_with_a_database(env):
    tools, db = env
    attempt = Attempt(
        task_id=TASK,
        attempt_id=f"{TASK}.a1",
        harness_id="pi",
        worktree=db.path.parent,
        paths=(),
        group_id=GROUP,
    )

    plain = registry_for(attempt)
    assert "ledger_add" not in plain and "ledger_set" not in plain
    assert "read_file" in plain, "文件工具照旧"

    with_db = registry_for(attempt, database=db)
    assert {"ledger_add", "ledger_set"} <= set(with_db)


def test_a_task_stops_at_fifty_open_steps(env):
    """账本不是日志：同一条任务挂满 50 步没收拾，就该先收尾再记。"""
    tools, db = env
    with db.transaction() as conn:
        book_id = ensure_book(conn, group_id=GROUP, harness_id="pi")
        for index in range(50):
            conn.execute(
                "INSERT INTO memory_book_items(item_id, book_id, seq, title, status, reason,"
                " task_id, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    f"mi-step-{index}",
                    book_id,
                    index + 1,
                    f"第 {index} 步",
                    "doing",
                    None,
                    TASK,
                    "harness",
                    "2026-11-30T00:00:00Z",
                    "2026-11-30T00:00:00Z",
                ),
            )

    with pytest.raises(ToolRefused, match="50 步"):
        tools["ledger_add"].run({"title": "第 51 步"})

    # 收拾掉一条就能继续记 —— 上限是"挂着没收拾的"，不是总量。
    first = db.read("SELECT item_id FROM memory_book_items ORDER BY seq LIMIT 1")[0]["item_id"]
    tools["ledger_set"].run({"item_id": first, "status": "done"})
    assert "已记下" in tools["ledger_add"].run({"title": "第 51 步"})
