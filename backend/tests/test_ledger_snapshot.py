"""账本读取的一致性：一个响应里的计数、账本行与条目来自同一份快照。

2026-12-15 复现过的竞态：

* ``items()`` 两条 SELECT 分两条连接：并发改状态时同一条会被"未收尾"和
  "已收尾"各命中一次，一次返回两个同 seq、状态矛盾的条目；
* ``books()`` 四次独立读：新增条目落在计数和条目查询之间时，``total=1`` 却
  列出 2 条；
* ``read_ledger()`` 先 summary 再 items：并发的 ``ledger_set`` 让计数说
  "1 条在做"、明细却是"已完成"。

这些测试用一条包了钩子的只读快照连接，在第一条 SQL 的 ``fetchall()`` 之后
立刻用**另一条连接**提交写入（WAL 下读写可并行）。修复后同一快照里后续查询
仍看到写入前的世界；没有修复版本则会出现上面那些矛盾。
"""

from __future__ import annotations

from contextlib import contextmanager

from app.ledger.service import STATUS_DOING, STATUS_DONE, STATUS_TODO, MemoryBookService
from tests.api_support import bootstrap, make_client
from tests.claim_support import make_database, seed_project, seed_task

GROUP = "G-1"
HARNESS = "pi"


class _HookCursor:
    def __init__(self, cursor, trigger):
        self._cursor = cursor
        self._trigger = trigger

    def fetchall(self):
        rows = self._cursor.fetchall()
        self._trigger()
        return rows

    def fetchone(self):
        row = self._cursor.fetchone()
        self._trigger()
        return row


class _HookConnection:
    def __init__(self, conn, match, action):
        self._conn = conn
        self._match = match
        self._action = action
        self._fired = False

    def execute(self, sql, params=()):
        cursor = self._conn.execute(sql, params)
        if self._fired or self._match not in sql:
            return cursor

        def trigger():
            if not self._fired:
                self._fired = True
                self._action()

        return _HookCursor(cursor, trigger)

    def __getattr__(self, name):
        return getattr(self._conn, name)


def _race_after(monkeypatch, database, *, match_sql: str, action):
    """在快照连接执行到匹配的 SQL 之后触发一次并发写入。"""
    real = database.read_snapshot

    @contextmanager
    def hooked():
        with real() as conn:
            yield _HookConnection(conn, match_sql, action)

    monkeypatch.setattr(database, "read_snapshot", hooked)


def _service(tmp_path):
    db = make_database(tmp_path)
    seed_project(db)
    seed_task(db, task_id="T-1", status="in_progress")
    return MemoryBookService(db), db


def test_items_is_one_snapshot_no_duplicate_when_status_changes_mid_read(tmp_path, monkeypatch):
    service, _db = _service(tmp_path)
    row = service.add(group_id=GROUP, harness_id=HARNESS, title="步骤一", status=STATUS_DOING)

    def close_it():
        service.update(
            group_id=GROUP, harness_id=HARNESS, item_id=row["item_id"], status=STATUS_DONE
        )

    _race_after(monkeypatch, _db, match_sql="i.status NOT IN", action=close_it)

    items = service.items(group_id=GROUP, harness_id=HARNESS)

    assert [(item["item_id"], item["seq"], item["status"]) for item in items] == [
        (row["item_id"], 1, STATUS_DOING)
    ]


def test_read_book_summary_and_items_agree_under_concurrent_update(tmp_path, monkeypatch):
    service, database = _service(tmp_path)
    row = service.add(group_id=GROUP, harness_id=HARNESS, title="任务一", status=STATUS_DOING)

    def close_it():
        service.update(
            group_id=GROUP, harness_id=HARNESS, item_id=row["item_id"], status=STATUS_DONE
        )

    _race_after(monkeypatch, database, match_sql="GROUP BY i.status", action=close_it)

    payload = service.read_book(group_id=GROUP, harness_id=HARNESS)

    assert payload["counts"][STATUS_DOING] == 1
    assert payload["counts"][STATUS_DONE] == 0
    assert payload["open"] == 1
    assert [(item["title"], item["status"]) for item in payload["items"]] == [
        ("任务一", STATUS_DOING)
    ]
    # 并发写入确实已经提交到库里（不是钩子没触发）
    assert service.items(group_id=GROUP, harness_id=HARNESS)[0]["status"] == STATUS_DONE


def test_books_counts_and_items_come_from_one_snapshot(tmp_path, monkeypatch):
    service, database = _service(tmp_path)
    service.add(group_id=GROUP, harness_id=HARNESS, title="任务一", status=STATUS_DOING)

    def add_concurrently():
        service.add(group_id=GROUP, harness_id=HARNESS, title="并发新条目", status=STATUS_TODO)

    _race_after(
        monkeypatch, database, match_sql="GROUP BY b.book_id, i.status", action=add_concurrently
    )

    (book,) = service.books(group_id=GROUP)

    assert book["total"] == 1
    assert book["counts"][STATUS_DOING] == 1
    assert book["open"] == 1
    assert [item["title"] for item in book["items"]] == ["任务一"]
    assert len(service.items(group_id=GROUP, harness_id=HARNESS)) == 2


def test_ledger_http_counts_and_items_stay_in_one_snapshot(tmp_path, monkeypatch):
    client, database = make_client(tmp_path)
    bootstrap(client, project_id="P-1", group_id=GROUP)
    seed_task(database, task_id="T-1", group_id=GROUP)
    service = MemoryBookService(database)
    row = service.add(group_id=GROUP, harness_id=HARNESS, title="任务一", status=STATUS_DOING)

    def close_it():
        service.update(
            group_id=GROUP, harness_id=HARNESS, item_id=row["item_id"], status=STATUS_DONE
        )

    _race_after(monkeypatch, database, match_sql="GROUP BY i.status", action=close_it)

    # auth off（单机）下 ledger 仍要求主体；用人工令牌显式点名窗口。
    from app.auth.tokens import TokenService
    from app.config import settings

    monkeypatch.setattr(settings, "auth_mode", "enforce")
    human = TokenService(database).issue(subject_type="human", subject_id="alice")
    response = client.get(
        "/api/v1/ledger",
        params={"group_id": GROUP, "harness_id": HARNESS},
        headers={"Authorization": f"Bearer {human}"},
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["counts"][STATUS_DOING] == 1
    assert payload["counts"][STATUS_DONE] == 0
    assert payload["open"] == 1
    assert [(item["title"], item["status"]) for item in payload["items"]] == [
        ("任务一", STATUS_DOING)
    ]


def test_prompt_block_matches_its_own_counts_under_concurrent_update(tmp_path, monkeypatch):
    service, database = _service(tmp_path)
    row = service.add(group_id=GROUP, harness_id=HARNESS, title="任务一", status=STATUS_DOING)

    def close_it():
        service.update(
            group_id=GROUP, harness_id=HARNESS, item_id=row["item_id"], status=STATUS_DONE
        )

    _race_after(monkeypatch, database, match_sql="GROUP BY i.status", action=close_it)

    block = service.prompt_block(group_id=GROUP, harness_id=HARNESS)

    assert "未完成 1 条" in block
    assert "doing  #1 任务一" in block
