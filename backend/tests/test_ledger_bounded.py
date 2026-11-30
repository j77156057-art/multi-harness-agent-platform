"""账本读取的有界口径（2026-11-30 第 4 项）。

事实一条不删，但读取不能无界：一本用了很久的账，``items()`` 全量曾要 28ms、
JSON 1.2MB（5000 条实测），而面板只显示未完成的最多 6 条。

口径固定为：**未收尾全部 + 最近 CLOSED_TAIL 条已收尾**；计数字段始终全量；
``full=True`` / ``?full=1`` 才回整本。这里把四条一起钉住，防止哪天有人把
``items()`` 改回全量又悄悄把计数带塌。
"""

from __future__ import annotations

import json
import time

from app.ledger.service import (
    CLOSED_TAIL,
    STATUS_DOING,
    STATUS_DONE,
    MemoryBookService,
    ensure_book,
)
from tests.claim_support import make_database, seed_project

GROUP = "G-1"
HARNESS = "pi"


def _seed(db, *, open_n: int, closed_n: int, title_of=None) -> str:
    """先插未收尾（seq 1..open_n），再插已收尾（seq open_n+1..）—— 最容易看清截断。"""
    with db.transaction() as conn:
        book_id = ensure_book(conn, group_id=GROUP, harness_id=HARNESS)
        seq = 0
        for index in range(open_n):
            seq += 1
            conn.execute(
                "INSERT INTO memory_book_items(item_id, book_id, seq, title, status, reason,"
                " task_id, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    f"mi-open-{index}",
                    book_id,
                    seq,
                    f"未完成 {index}",
                    STATUS_DOING,
                    None,
                    "T-1",
                    "harness",
                    "2026-11-30T00:00:00Z",
                    "2026-11-30T00:00:00Z",
                ),
            )
        for index in range(closed_n):
            seq += 1
            conn.execute(
                "INSERT INTO memory_book_items(item_id, book_id, seq, title, status, reason,"
                " task_id, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    f"mi-done-{index}",
                    book_id,
                    seq,
                    f"已完成 {index}",
                    STATUS_DONE,
                    None,
                    "T-1",
                    "harness",
                    "2026-11-30T00:00:00Z",
                    "2026-11-30T00:00:00Z",
                ),
            )
    return book_id


def _env(tmp_path, *, open_n=5, closed_n=30):
    db = make_database(tmp_path)
    seed_project(db)
    _seed(db, open_n=open_n, closed_n=closed_n)
    return MemoryBookService(db), db


def test_items_keeps_every_open_row_and_only_the_newest_closed_ones(tmp_path):
    service, _db = _env(tmp_path)

    items = service.items(group_id=GROUP, harness_id=HARNESS)

    seqs = [item["seq"] for item in items]
    assert len(items) == 5 + CLOSED_TAIL, "5 条未完成全在，已收尾只留最近 20"
    assert seqs == sorted(seqs), "按 seq 升序给（界面直接顺着渲染）"
    assert seqs[:5] == [1, 2, 3, 4, 5], "未完成一条不少"
    assert seqs[5:] == list(range(16, 36)), "已收尾取的是最后 20 条"
    assert all(item["status"] == STATUS_DONE for item in items[5:])


def test_full_returns_the_whole_book(tmp_path):
    service, _db = _env(tmp_path)

    items = service.items(group_id=GROUP, harness_id=HARNESS, full=True)

    assert len(items) == 35
    assert [item["seq"] for item in items] == list(range(1, 36))


def test_summary_counts_do_not_shrink_with_the_page(tmp_path):
    """有界是读取口径，不是统计口径：计数不能说「已完成 20」而账上有 30。"""
    service, _db = _env(tmp_path)

    summary = service.summary(group_id=GROUP, harness_id=HARNESS)

    assert summary["total"] == 35
    assert summary["counts"][STATUS_DONE] == 30
    assert summary["counts"][STATUS_DOING] == 5
    assert summary["open"] == 5


def test_books_reports_the_truncation_instead_of_hiding_it(tmp_path):
    service, _db = _env(tmp_path)

    (book,) = service.books(group_id=GROUP)

    assert len(book["items"]) == 5 + CLOSED_TAIL
    assert book["total"] == 35, "总数按全量算"
    assert book["closed_total"] == 30
    assert book["truncated"] is True, "被截了要说出来"

    (whole,) = service.books(group_id=GROUP, full=True)
    assert len(whole["items"]) == 35
    assert whole["truncated"] is False


def test_prompt_block_still_reports_the_full_total(tmp_path):
    """「共 N 条」是人判断进度的锚，不能因为分页变成 25。"""
    service, _db = _env(tmp_path)

    block = service.prompt_block(group_id=GROUP, harness_id=HARNESS)

    assert "共 35 条" in block
    assert "未完成 5 条" in block


def test_a_long_book_no_longer_ships_the_whole_history(tmp_path):
    """5000 条的账：有界之后 JSON 从 MB 级掉到几十 KB（回归钉子）。"""
    db = make_database(tmp_path)
    seed_project(db)
    _seed(db, open_n=200, closed_n=4800)
    service = MemoryBookService(db)

    started = time.perf_counter()
    items = service.items(group_id=GROUP, harness_id=HARNESS)
    elapsed = time.perf_counter() - started
    size_kb = len(json.dumps(items, ensure_ascii=False)) / 1024

    assert len(items) == 200 + CLOSED_TAIL
    assert size_kb < 100, f"有界后仍是 {size_kb:.0f}KB"
    assert elapsed < 0.2, f"查询用了 {elapsed*1000:.0f}ms"
