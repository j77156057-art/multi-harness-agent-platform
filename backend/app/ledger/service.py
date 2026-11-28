"""记忆书：平台替每个 Harness 记住它自己列的任务清单。

为什么存在
----------
模型的上下文会被压缩。会话一长，它列过的待办就没了；下一轮问「我还剩什么」，
它只能重新猜一遍。平台这边任务、消息、方案都是全的，缺的恰恰是「这个窗口自己
列的、带状态的清单」这一层。本模块补的就是它：按 (群, 窗口) 建账，只追加，
状态五档，partial / dropped 必须写清原因。

设计上的三条硬线
----------------
* **只追加**：条目不能删，只能改状态。删掉等于又丢一次记忆，是要解决的问题本身。
* **隔离**：一切读写都带 (group_id, harness_id)，`harness_id` 由调用方从令牌里
  取、不接受自报。跨项目天然读不到（群属于项目）。
* **不靠模型自觉**：`prompt_block()` 会被注入到每一轮的任务单里 —— 模型看不看得
  见这份清单，不取决于它上一轮有没有记得调用登记工具。
"""

from __future__ import annotations

import sqlite3
import uuid
from datetime import UTC, datetime
from typing import Any

from app.db.connection import Database

#: 五档状态。前三个是过程态，后两个是收尾态且**必须带原因**。
STATUS_TODO = "todo"
STATUS_DOING = "doing"
STATUS_DONE = "done"
STATUS_PARTIAL = "partial"
STATUS_DROPPED = "dropped"
STATUSES = (STATUS_TODO, STATUS_DOING, STATUS_DONE, STATUS_PARTIAL, STATUS_DROPPED)

#: 需要理由的两档（DB 层也有同样的 CHECK，这里先给出可读的拒绝）。
NEEDS_REASON = (STATUS_PARTIAL, STATUS_DROPPED)

#: 收尾态：这些条目不再进「未完成」摘要，但仍留在清单里。
CLOSED = (STATUS_DONE, STATUS_DROPPED)

#: 注入 prompt 的条目上限。清单可以很长，但塞进任务单的那一段要有边界 ——
#: 无上限的注入正是这个项目里"26k 任务单变 645k"的老路。
PROMPT_MAX_ITEMS = 12


class LedgerError(RuntimeError):
    """调用方越界或被拒（越权、状态非法、条目不存在）。"""


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex}"


class MemoryBookService:
    def __init__(self, database: Database) -> None:
        self.database = database

    # ------------------------------------------------------------- 账本

    def _project_of(self, conn: sqlite3.Connection, group_id: str) -> str:
        row = conn.execute(
            "SELECT project_id FROM groups WHERE group_id = ?", (group_id,)
        ).fetchone()
        if row is None:
            raise LedgerError(f"unknown group: {group_id}")
        return str(row["project_id"])

    def _book_id(self, conn: sqlite3.Connection, *, group_id: str, harness_id: str) -> str:
        """拿这本账的 id；没有就建。

        跨 attempt 累积（不按 attempt 分段）：一个窗口的清单是连续的，重开窗口
        不该把上次列的又忘掉 —— 那正是本功能要解决的场景。
        """
        row = conn.execute(
            "SELECT book_id FROM memory_books WHERE group_id = ? AND harness_id = ?",
            (group_id, harness_id),
        ).fetchone()
        if row is not None:
            return str(row["book_id"])
        book_id = _new_id("mb")
        now = _now()
        conn.execute(
            "INSERT INTO memory_books(book_id, project_id, group_id, harness_id,"
            " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            (book_id, self._project_of(conn, group_id), group_id, harness_id, now, now),
        )
        return book_id

    # ------------------------------------------------------------- 条目

    def add(
        self,
        *,
        group_id: str,
        harness_id: str,
        title: str,
        status: str = STATUS_TODO,
        reason: str | None = None,
        task_id: str | None = None,
        source: str = "harness",
        actor: str | None = None,
    ) -> dict[str, Any]:
        title = str(title or "").strip()
        if not title:
            raise LedgerError("条目标题不能为空")
        self._check_status(status, reason)
        if source not in ("harness", "platform", "human"):
            raise LedgerError(f"unknown source: {source}")

        with self.database.transaction() as conn:
            book_id = self._book_id(conn, group_id=group_id, harness_id=harness_id)
            seq_row = conn.execute(
                "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM memory_book_items"
                " WHERE book_id = ?",
                (book_id,),
            ).fetchone()
            item_id = _new_id("mi")
            now = _now()
            conn.execute(
                "INSERT INTO memory_book_items(item_id, book_id, seq, title, status,"
                " reason, task_id, source, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    item_id,
                    book_id,
                    int(seq_row["next"]),
                    title,
                    status,
                    reason,
                    task_id,
                    source,
                    now,
                    now,
                ),
            )
            conn.execute(
                "INSERT INTO memory_book_events(event_id, book_id, item_id, kind,"
                " from_status, to_status, reason, actor, at)"
                " VALUES (?, ?, ?, 'create', NULL, ?, ?, ?, ?)",
                (_new_id("me"), book_id, item_id, status, reason, actor or source, now),
            )
            conn.execute(
                "UPDATE memory_books SET updated_at = ? WHERE book_id = ?", (now, book_id)
            )
            return {
                "item_id": item_id,
                "book_id": book_id,
                "seq": int(seq_row["next"]),
                "title": title,
                "status": status,
                "reason": reason,
                "task_id": task_id,
                "source": source,
                "created_at": now,
                "updated_at": now,
            }

    def update(
        self,
        *,
        group_id: str,
        harness_id: str,
        item_id: str,
        status: str | None = None,
        reason: str | None = None,
        actor: str | None = None,
    ) -> dict[str, Any]:
        """改状态（或补理由）。不能改标题、不能删条目 —— 那等于重写历史。"""
        if status is not None:
            self._check_status(status, reason)
        with self.database.transaction() as conn:
            row = conn.execute(
                "SELECT i.*, b.group_id, b.harness_id, b.book_id AS b_id"
                " FROM memory_book_items i JOIN memory_books b ON b.book_id = i.book_id"
                " WHERE i.item_id = ?",
                (item_id,),
            ).fetchone()
            if row is None:
                raise LedgerError(f"unknown item: {item_id}")
            # 越权与不存在用同一个答复：不让调用方借错误信息探别人的账。
            if str(row["group_id"]) != group_id or str(row["harness_id"]) != harness_id:
                raise LedgerError(f"unknown item: {item_id}")

            new_status = str(row["status"]) if status is None else status
            new_reason = row["reason"] if reason is None else reason
            # 从 partial/dropped 改走时清掉旧理由，否则会留下一条"已完成，
            # 原因是缺权限"的自相矛盾记录。
            if status is not None and status not in NEEDS_REASON and reason is None:
                new_reason = None
            self._check_status(new_status, new_reason)

            now = _now()
            conn.execute(
                "UPDATE memory_book_items SET status = ?, reason = ?, updated_at = ?"
                " WHERE item_id = ?",
                (new_status, new_reason, now, item_id),
            )
            conn.execute(
                "INSERT INTO memory_book_events(event_id, book_id, item_id, kind,"
                " from_status, to_status, reason, actor, at)"
                " VALUES (?, ?, ?, 'status', ?, ?, ?, ?, ?)",
                (
                    _new_id("me"),
                    str(row["b_id"]),
                    item_id,
                    str(row["status"]),
                    new_status,
                    new_reason,
                    actor or "harness",
                    now,
                ),
            )
            conn.execute(
                "UPDATE memory_books SET updated_at = ? WHERE book_id = ?",
                (now, str(row["b_id"])),
            )
            return {
                "item_id": item_id,
                "title": str(row["title"]),
                "status": new_status,
                "reason": new_reason,
                "task_id": row["task_id"],
                "source": str(row["source"]),
                "seq": int(row["seq"]),
                "updated_at": now,
            }

    @staticmethod
    def _check_status(status: str, reason: str | None) -> None:
        if status not in STATUSES:
            raise LedgerError(f"status 只能是 {', '.join(STATUSES)}，收到 {status!r}")
        if status in NEEDS_REASON and not str(reason or "").strip():
            raise LedgerError(f"{status} 必须写清原因（reason 不能为空）")

    # ------------------------------------------------------------- 读

    def items(self, *, group_id: str, harness_id: str) -> list[dict[str, Any]]:
        rows = self.database.read(
            "SELECT i.* FROM memory_book_items i"
            " JOIN memory_books b ON b.book_id = i.book_id"
            " WHERE b.group_id = ? AND b.harness_id = ? ORDER BY i.seq",
            (group_id, harness_id),
        )
        return [dict(row) for row in rows]

    def summary(self, *, group_id: str, harness_id: str) -> dict[str, Any]:
        items = self.items(group_id=group_id, harness_id=harness_id)
        counts = {status: 0 for status in STATUSES}
        for item in items:
            counts[str(item["status"])] = counts.get(str(item["status"]), 0) + 1
        return {
            "group_id": group_id,
            "harness_id": harness_id,
            "total": len(items),
            "counts": counts,
            "open": len([i for i in items if str(i["status"]) not in CLOSED]),
            "items": items,
        }

    def books(self, *, group_id: str) -> list[dict[str, Any]]:
        """本群**所有**窗口的账本 —— 只给人看的那一面。

        为什么要有这么一条：右栏如果按窗口逐个问，先得枚举"谁有账本"，就会对
        每个登记窗口发一次请求，空账本还得在现场过滤（这个项目里登记窗口比真
        有清单的多得多）。一次查完，一次给全。

        harness 用不到这一面：它只能读自己那本（`items` / `summary`），否则
        一个窗口就能看见整个项目的清单 —— 隔离当场失效。调用方（路由）负责挡。
        """
        rows = self.database.read(
            "SELECT b.book_id, b.harness_id, b.updated_at AS book_updated_at,"
            " i.item_id, i.seq, i.title, i.status, i.reason, i.task_id, i.source,"
            " i.created_at, i.updated_at"
            " FROM memory_books b"
            " LEFT JOIN memory_book_items i ON i.book_id = b.book_id"
            " WHERE b.group_id = ?"
            " ORDER BY b.harness_id, i.seq",
            (group_id,),
        )
        # 一本账一条记录：按 book_id 归堆。`LEFT JOIN` 保证刚建、还没登记条目的
        # 账本也在结果里（空账本由界面决定要不要摆，接口不替它筛）。
        books: dict[str, dict[str, Any]] = {}
        for row in rows:
            book_id = str(row["book_id"])
            book = books.get(book_id)
            if book is None:
                book = {
                    "book_id": book_id,
                    "harness_id": str(row["harness_id"]),
                    "updated_at": str(row["book_updated_at"]),
                    "total": 0,
                    "counts": {status: 0 for status in STATUSES},
                    "open": 0,
                    "items": [],
                }
                books[book_id] = book
            if row["item_id"] is None:
                continue
            item = {
                "item_id": str(row["item_id"]),
                "seq": int(row["seq"]),
                "title": str(row["title"]),
                "status": str(row["status"]),
                "reason": row["reason"],
                "task_id": row["task_id"],
                "source": str(row["source"]),
                "created_at": str(row["created_at"]),
                "updated_at": str(row["updated_at"]),
            }
            book["items"].append(item)
            book["total"] += 1
            book["counts"][item["status"]] = book["counts"].get(item["status"], 0) + 1
            if item["status"] not in CLOSED:
                book["open"] += 1
        # 最近有动静的排前面：人打开面板先要看的是"刚才谁列了东西"。
        return sorted(books.values(), key=lambda b: b["updated_at"], reverse=True)

    def prompt_block(
        self, *, group_id: str, harness_id: str, max_items: int = PROMPT_MAX_ITEMS
    ) -> str:
        """渲染成任务单里的一段。没有条目就返回空串（不留一句空话占地方）。

        只列**未收尾**的条目：已完成的清单越长，越会把真正要做的淹掉；但统计数字
        连着给出来，人（和模型）才知道"我一共列过多少、结掉多少"——这正是压缩
        之后最容易丢的那部分信息。
        """
        items = self.items(group_id=group_id, harness_id=harness_id)
        if not items:
            return ""
        counts = {status: 0 for status in STATUSES}
        for item in items:
            counts[str(item["status"])] = counts.get(str(item["status"]), 0) + 1
        open_items = [i for i in items if str(i["status"]) not in CLOSED]
        if not open_items:
            return (
                "[任务账本] 平台替你记着 %d 条，全部已收尾（已完成 %d / 放弃 %d）。"
                "没有未完成的遗留。" % (len(items), counts[STATUS_DONE], counts[STATUS_DROPPED])
            )
        shown = open_items[:max_items]
        lines = []
        for item in shown:
            reason = item.get("reason")
            suffix = f"（{reason}）" if reason else ""
            lines.append(f"  - {item['status']}  #{item['seq']} {item['title']}{suffix}")
        more = len(open_items) - len(shown)
        if more > 0:
            lines.append(f"  … 另有 {more} 条未列出（用平台接口可读全量）")
        header = (
            "[任务账本] 平台替你保留的清单：未完成 %d 条 / 已完成 %d / 已完成部分 %d / 放弃 %d，"
            "共 %d 条。这些是你之前列过的，不随对话压缩消失。"
            % (
                len(open_items),
                counts[STATUS_DONE],
                counts[STATUS_PARTIAL],
                counts[STATUS_DROPPED],
                len(items),
            )
        )
        return header + "\n" + "\n".join(lines)
