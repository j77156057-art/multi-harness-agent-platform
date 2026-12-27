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

import json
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

#: 一本账的「已收尾」默认只回最近这么多条。
#:
#: 账本是**记忆**，事实一条不删；但读取不能无界。2026-11-30 实测：一本 5000 条的
#: 账，``items()`` 要 28ms、JSON 1.2MB，而面板只显示未完成的最多 6 条 —— 已收尾的
#: 那 4800 条纯属白搬。全量留给排查/导出，走显式的 ``full=True`` / ``?full=1``。
CLOSED_TAIL = 20

#: 注入 prompt 的条目上限。清单可以很长，但塞进任务单的那一段要有边界 ——
#: 无上限的注入正是这个项目里"26k 任务单变 645k"的老路。
PROMPT_MAX_ITEMS = 12


class LedgerError(RuntimeError):
    """调用方越界或被拒（越权、状态非法、条目不存在）。"""


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex}"


# --------------------------------------------------------------- 状态映射

#: 任务状态 -> 账本条目状态。**只覆盖平台能确定的那部分**：不在这张表里的
#: 状态（实际上 23 个都在）保持条目不动，硬猜一档只会把清单写错。
#:
#: 为什么 approved 算「在做」而不是「完成」：评审通过了但还没合入，人看到的
#: 应该是"这条活还在路上"；`merged` 才是真的完了。
TASK_STATUS_TO_ITEM = {
    "draft": STATUS_TODO,
    "ready_waiting_deps": STATUS_TODO,
    "ready": STATUS_TODO,
    "queued": STATUS_TODO,
    "claimed": STATUS_DOING,
    "in_progress": STATUS_DOING,
    "verifying": STATUS_DOING,
    "needs_help": STATUS_DOING,
    "blocked": STATUS_DOING,
    "changes_requested": STATUS_DOING,
    "plan_drift": STATUS_DOING,
    "impl_drift": STATUS_DOING,
    "awaiting_review": STATUS_DOING,
    "approved": STATUS_DOING,
    "merging": STATUS_DOING,
    "reclaiming": STATUS_DOING,
    "escalated": STATUS_DOING,
    "awaiting_human": STATUS_DOING,
    "merged": STATUS_DONE,
    "abandoned": STATUS_DROPPED,
    "cancelled": STATUS_DROPPED,
    "stale": STATUS_DROPPED,
    "draft_rejected": STATUS_DROPPED,
}

#: 收尾时写进 reason 的那句人话（外部没给更好的理由时用它）。
_DROP_REASON = {
    "abandoned": "任务被放弃",
    "cancelled": "任务被取消",
    "stale": "租约过期，被平台回收",
    "draft_rejected": "方案被驳回，任务不会执行",
}

#: 事件名当理由时不算理由：`apply_transition` 在没人给原文时会把事件名递过来
#: （"abandon" / "lease_expire"），照抄进去等于没写。
_EVENT_WORDS = frozenset(
    {
        "abandon",
        "cancel",
        "human_cancel",
        "queue_cancel",
        "release",
        "lease_expire",
        "stale",
        "split",
    }
)


def _drop_reason(task_status: str, reason: str | None) -> str:
    base = _DROP_REASON.get(task_status, "任务已结束")
    said = str(reason or "").strip()
    if not said or said.lower() in _EVENT_WORDS:
        return base
    return f"{base}：{said}"


def ensure_book(conn: sqlite3.Connection, *, group_id: str, harness_id: str) -> str:
    """拿这本账的 id；没有就建（跨 attempt 累积，不按 attempt 分段）。"""
    row = conn.execute(
        "SELECT book_id FROM memory_books WHERE group_id = ? AND harness_id = ?",
        (group_id, harness_id),
    ).fetchone()
    if row is not None:
        return str(row["book_id"])
    project = conn.execute(
        "SELECT project_id FROM groups WHERE group_id = ?", (group_id,)
    ).fetchone()
    if project is None:
        raise LedgerError(f"unknown group: {group_id}")
    book_id = _new_id("mb")
    now = _now()
    conn.execute(
        "INSERT INTO memory_books(book_id, project_id, group_id, harness_id,"
        " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        (book_id, str(project["project_id"]), group_id, harness_id, now, now),
    )
    return book_id


def harness_in_group(database: Database, *, group_id: str, harness_id: str) -> bool:
    """这个窗口是否在这个群里留下过足迹（或已经有本群账本）。

    账本按 (群, 窗口) 分本，但 HTTP 的 ``group_id`` 来自请求体/查询参数；不校验
    归属的话，一个窗口令牌就能往别的项目的群里写账本、建新书。成员口径与
    ``group_roster`` 一致：出现在本群任务（owner / 被指派 / 名字在 assigned 列表）
    或本群历史 attempt（executor）里；已有本群账本自然也算。
    """
    existing = database.read(
        "SELECT 1 FROM memory_books WHERE group_id = ? AND harness_id = ? LIMIT 1",
        (group_id, harness_id),
    )
    if existing:
        return True
    for row in database.read(
        "SELECT owner, assigned_to, assigned_harness_ids_json FROM tasks WHERE group_id = ?",
        (group_id,),
    ):
        if str(row["owner"] or "") == harness_id or str(row["assigned_to"] or "") == harness_id:
            return True
        try:
            assigned = json.loads(str(row["assigned_harness_ids_json"] or "[]"))
        except ValueError:
            assigned = []
        if isinstance(assigned, list) and harness_id in [str(item) for item in assigned]:
            return True
    attempt = database.read(
        "SELECT 1 FROM task_attempts a JOIN tasks t ON t.task_id = a.task_id"
        " WHERE t.group_id = ? AND a.owner = ? LIMIT 1",
        (group_id, harness_id),
    )
    return bool(attempt)


def _set_item_status(
    conn: sqlite3.Connection,
    *,
    book_id: str,
    item_id: str,
    from_status: str,
    to_status: str,
    reason: str | None,
    actor: str,
) -> None:
    """改一条的状态并留事件（回写与重领共用）。"""
    now = _now()
    conn.execute(
        "UPDATE memory_book_items SET status = ?, reason = ?, updated_at = ? WHERE item_id = ?",
        (to_status, reason, now, item_id),
    )
    conn.execute(
        "INSERT INTO memory_book_events(event_id, book_id, item_id, kind,"
        " from_status, to_status, reason, actor, at)"
        " VALUES (?, ?, ?, 'status', ?, ?, ?, ?, ?)",
        (_new_id("me"), book_id, item_id, from_status, to_status, reason, actor, now),
    )
    conn.execute("UPDATE memory_books SET updated_at = ? WHERE book_id = ?", (now, book_id))


def _snapshot_title(conn: sqlite3.Connection, *, task_id: str, snapshot_id: str | None) -> str:
    """条目标题从**方案快照**里取。

    为什么不在 ``tasks`` 表上：那张表没有 title 列，标题一直是方案里的东西
    （``plan_snapshots.content_json`` 的 tasks[].title）。快照是认领时锁定的
    那一版 —— 方案后来改了，也不该把已经在做的那条改名。
    """
    if not snapshot_id:
        return ""
    row = conn.execute(
        "SELECT content_json FROM plan_snapshots WHERE snapshot_id = ?", (snapshot_id,)
    ).fetchone()
    if row is None:
        return ""
    try:
        document = json.loads(str(row["content_json"]))
    except ValueError:
        return ""
    for item in (document.get("tasks") if isinstance(document, dict) else None) or []:
        if isinstance(item, dict) and str(item.get("id") or "") == task_id:
            return str(item.get("title") or "").strip()
    return ""


def record_task_claim(
    conn: sqlite3.Connection,
    *,
    group_id: str,
    harness_id: str,
    task_id: str,
    title: str = "",
    snapshot_id: str | None = None,
) -> bool:
    """任务开工：在窗口账本里记一条。返回是否**新建**。

    幂等：同一窗口同一任务只留一条 `source='platform'` 的粗账。重领（release
    后又 claim、返工 claim_for_revision）不新增，把已有那条拉回「在做」——
    否则一条活被放开三次，清单里就出现三条一模一样的。

    只记 `source='platform'`：模型自己拆的步骤（P3 的 ledger_add）不能被平台的
    粗账覆盖，反过来也一样 —— 两边各管各的。
    """
    book_id = ensure_book(conn, group_id=group_id, harness_id=harness_id)
    row = conn.execute(
        "SELECT item_id, status FROM memory_book_items"
        " WHERE book_id = ? AND task_id = ? AND source = 'platform'"
        " ORDER BY seq LIMIT 1",
        (book_id, task_id),
    ).fetchone()
    if row is not None:
        if str(row["status"]) != STATUS_DOING:
            _set_item_status(
                conn,
                book_id=book_id,
                item_id=str(row["item_id"]),
                from_status=str(row["status"]),
                to_status=STATUS_DOING,
                reason=None,
                actor="platform",
            )
        return False

    title = str(title or "").strip() or _snapshot_title(
        conn, task_id=task_id, snapshot_id=snapshot_id
    )
    title = title or task_id
    seq_row = conn.execute(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM memory_book_items WHERE book_id = ?",
        (book_id,),
    ).fetchone()
    item_id = _new_id("mi")
    now = _now()
    conn.execute(
        "INSERT INTO memory_book_items(item_id, book_id, seq, title, status,"
        " reason, task_id, source, created_at, updated_at)"
        " VALUES (?, ?, ?, ?, ?, NULL, ?, 'platform', ?, ?)",
        (item_id, book_id, int(seq_row["next"]), title, STATUS_DOING, task_id, now, now),
    )
    conn.execute(
        "INSERT INTO memory_book_events(event_id, book_id, item_id, kind,"
        " from_status, to_status, reason, actor, at)"
        " VALUES (?, ?, ?, 'create', NULL, ?, NULL, 'platform', ?)",
        (_new_id("me"), book_id, item_id, STATUS_DOING, now),
    )
    conn.execute("UPDATE memory_books SET updated_at = ? WHERE book_id = ?", (now, book_id))
    return True


def _task_owner(conn: sqlite3.Connection, *, task_id: str) -> str | None:
    """此刻这条活属于哪个窗口：当前 attempt 的 owner 优先，其次 tasks.owner。

    状态迁移的收口（``apply_transition``）在 UPDATE **之后**才回写账本，此时
    release / cancel 可能已经把 ``current_attempt_id`` 和 ``owner`` 清掉；所以
    还要能回退到「最近一次 attempt」的 owner，才能把收尾写回给真正做过的人。
    """
    row = conn.execute(
        "SELECT owner, current_attempt_id FROM tasks WHERE task_id = ?", (task_id,)
    ).fetchone()
    if row is not None:
        attempt_id = row["current_attempt_id"]
        if attempt_id:
            attempt = conn.execute(
                "SELECT owner FROM task_attempts WHERE attempt_id = ?", (attempt_id,)
            ).fetchone()
            if attempt is not None and attempt["owner"]:
                return str(attempt["owner"])
        if row["owner"]:
            return str(row["owner"])
    attempt = conn.execute(
        "SELECT owner FROM task_attempts WHERE task_id = ?" " ORDER BY attempt_no DESC LIMIT 1",
        (task_id,),
    ).fetchone()
    if attempt is not None and attempt["owner"]:
        return str(attempt["owner"])
    return None


def sync_task_items(
    conn: sqlite3.Connection, *, task_id: str, task_status: str, reason: str | None
) -> int:
    """任务状态变了，把**平台记的那条**跟着改。返回改了几条。

    为什么不让模型自己维护：模型会忘（那正是记忆书要解决的问题），而任务状态
    是平台写的事实。平台自己那一条粗账永远对得上；模型拆的细条目（P3）不碰 ——
    一条活拆成五步时，"任务 merged"不等于每一步都做过。

    只改**当前 owner 账本里**的那条：A 释放、B 接手后，B 的 doing/merged 不能
    把 A 的清单也写成 doing/done —— 每个窗口的账本是它自己的记忆，历史 owner
    的条目停在它交出这条活时的状态（todo）。没有 owner 线索（历史数据/夹具）
    时才退回按 task_id 全部匹配。

    只在状态真的变化时写事件：`apply_transition` 每条迁移都会调它，自环和
    原地不动不该在事件史里刷屏。
    """
    target = TASK_STATUS_TO_ITEM.get(task_status)
    if target is None:
        return 0
    owner = _task_owner(conn, task_id=task_id)
    if owner is None:
        rows = conn.execute(
            "SELECT item_id, book_id, status, reason FROM memory_book_items"
            " WHERE task_id = ? AND source = 'platform'",
            (task_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT i.item_id, i.book_id, i.status, i.reason"
            " FROM memory_book_items i JOIN memory_books b ON b.book_id = i.book_id"
            " WHERE i.task_id = ? AND i.source = 'platform' AND b.harness_id = ?",
            (task_id, owner),
        ).fetchall()
    if not rows:
        return 0
    new_reason = _drop_reason(task_status, reason) if target == STATUS_DROPPED else None
    changed = 0
    for row in rows:
        current = str(row["status"])
        if current == target:
            # 已经是对的状态，唯一还要动的情况：先用模板写下的「任务被取消」，
            # 后来拿到了人的原话（human cancel 在迁移之后才把 reason 递过来）。
            # 只补 dropped，且只补模板文案，不覆盖人已经写过的具体理由。
            if target != STATUS_DROPPED or not new_reason:
                continue
            if str(row["reason"] or "") not in _DROP_REASON.values():
                continue
            if str(row["reason"] or "") == new_reason:
                continue
            _set_item_status(
                conn,
                book_id=str(row["book_id"]),
                item_id=str(row["item_id"]),
                from_status=current,
                to_status=target,
                reason=new_reason,
                actor="platform",
            )
            changed += 1
            continue
        _set_item_status(
            conn,
            book_id=str(row["book_id"]),
            item_id=str(row["item_id"]),
            from_status=current,
            to_status=target,
            reason=new_reason,
            actor="platform",
        )
        changed += 1
    return changed


class MemoryBookService:
    def __init__(self, database: Database) -> None:
        self.database = database

    # ------------------------------------------------------------- 账本

    def _book_id(self, conn: sqlite3.Connection, *, group_id: str, harness_id: str) -> str:
        """拿这本账的 id；没有就建（跨 attempt 累积，见 ``ensure_book``）。"""
        return ensure_book(conn, group_id=group_id, harness_id=harness_id)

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
            conn.execute("UPDATE memory_books SET updated_at = ? WHERE book_id = ?", (now, book_id))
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
        sources: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        """改状态（或补理由）。不能改标题、不能删条目 —— 那等于重写历史。

        ``sources`` 是给窗口工具用的闸：窗口只能改 ``harness`` 那一类（自己记的
        细步骤），platform 粗账与 human 手写的事实不归它改。越纲与不存在回同一
        句 ``unknown item``，不让人借报错探别人的账。
        """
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
            if sources is not None and str(row["source"]) not in sources:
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

    def _items_on(
        self,
        conn: sqlite3.Connection,
        *,
        group_id: str,
        harness_id: str,
        full: bool = False,
    ) -> list[dict[str, Any]]:
        rows = conn.execute(
            "SELECT i.* FROM memory_book_items i"
            " JOIN memory_books b ON b.book_id = i.book_id"
            " WHERE b.group_id = ? AND b.harness_id = ? AND i.status NOT IN (?, ?)"
            " ORDER BY i.seq",
            (group_id, harness_id, *CLOSED),
        ).fetchall()
        closed_sql = (
            "SELECT i.* FROM memory_book_items i"
            " JOIN memory_books b ON b.book_id = i.book_id"
            " WHERE b.group_id = ? AND b.harness_id = ? AND i.status IN (?, ?)"
            " ORDER BY i.seq" + ("" if full else " DESC LIMIT ?")
        )
        closed_args: tuple[object, ...] = (group_id, harness_id, *CLOSED)
        if not full:
            closed_args += (CLOSED_TAIL,)
        rows += conn.execute(closed_sql, closed_args).fetchall()
        return sorted((dict(row) for row in rows), key=lambda item: int(item["seq"]))

    def _summary_on(
        self, conn: sqlite3.Connection, *, group_id: str, harness_id: str
    ) -> dict[str, Any]:
        rows = conn.execute(
            "SELECT i.status AS status, COUNT(*) AS n FROM memory_book_items i"
            " JOIN memory_books b ON b.book_id = i.book_id"
            " WHERE b.group_id = ? AND b.harness_id = ? GROUP BY i.status",
            (group_id, harness_id),
        ).fetchall()
        counts = {status: 0 for status in STATUSES}
        for row in rows:
            counts[str(row["status"])] = int(row["n"])
        total = sum(counts.values())
        return {
            "group_id": group_id,
            "harness_id": harness_id,
            "total": total,
            "counts": counts,
            "open": total - counts[STATUS_DONE] - counts[STATUS_DROPPED],
        }

    def items(self, *, group_id: str, harness_id: str, full: bool = False) -> list[dict[str, Any]]:
        """未完成**全部** + 最近 ``CLOSED_TAIL`` 条已收尾（按 seq 升序）。

        ``full=True`` 才把整本账拉回来。默认有界不是"少给"：面板要看的未收尾
        一条不少，已收尾的那一截本来就只用来回答"最后做完的几件是什么"。

        两条 SELECT 在**同一份快照**里：否则并发改状态时同一条会被"未收尾"
        和"已收尾"各命中一次，一次读取里出现两条同 seq、状态互相矛盾的条目。
        """
        with self.database.read_snapshot() as conn:
            return self._items_on(conn, group_id=group_id, harness_id=harness_id, full=full)

    def summary(self, *, group_id: str, harness_id: str) -> dict[str, Any]:
        """计数走 SQL 聚合，不把行搬回来。

        ``items()`` 有界之后更不能拿它数数：那会把已收尾的老记录算漏。以前这里
        是 ``len(items())`` —— 一本 5000 条的账，为了五个数字搬 5000 行。
        """
        with self.database.read_snapshot() as conn:
            return self._summary_on(conn, group_id=group_id, harness_id=harness_id)

    def read_book(self, *, group_id: str, harness_id: str, full: bool = False) -> dict[str, Any]:
        """一本账的一次读面：摘要与条目取**同一份快照**。

        HTTP 的 ``GET /ledger`` 以前先 ``summary()`` 再 ``items()``，各开一条
        连接：并发的 ``ledger_set`` 落在两次查询之间时，计数说 1 条在做、明细
        却是已完成。这里把两次查询放进同一条只读事务，响应内部自洽。
        """
        with self.database.read_snapshot() as conn:
            payload = self._summary_on(conn, group_id=group_id, harness_id=harness_id)
            payload["items"] = self._items_on(
                conn, group_id=group_id, harness_id=harness_id, full=full
            )
        return payload

    def books(self, *, group_id: str, full: bool = False) -> list[dict[str, Any]]:
        """本群**所有**窗口的账本 —— 只给人看的那一面。

        为什么要有这么一条：右栏如果按窗口逐个问，先得枚举"谁有账本"，就会对
        每个登记窗口发一次请求，空账本还得在现场过滤（这个项目里登记窗口比真
        有清单的多得多）。一次查完，一次给全。

        harness 用不到这一面：它只能读自己那本（`items` / `summary`），否则
        一个窗口就能看见整个项目的清单 —— 隔离当场失效。调用方（路由）负责挡。

        条目与 ``items`` 同口径：未收尾全部 + 最近 ``CLOSED_TAIL`` 条已收尾，
        ``full=True`` 才整本。但 ``counts`` / ``total`` 始终是全量 —— 界面上
        「已完成 12」不能因为只回 20 条就变成「已完成 20」。``truncated`` 告诉
        调用方已收尾那一截是不是被截了。
        """
        with self.database.read_snapshot() as conn:
            book_rows = conn.execute(
                "SELECT book_id, harness_id, updated_at FROM memory_books"
                " WHERE group_id = ? ORDER BY harness_id",
                (group_id,),
            ).fetchall()
            if not book_rows:
                return []
            count_rows = conn.execute(
                "SELECT b.book_id AS book_id, i.status AS status, COUNT(*) AS n"
                " FROM memory_books b JOIN memory_book_items i ON i.book_id = b.book_id"
                " WHERE b.group_id = ? GROUP BY b.book_id, i.status",
                (group_id,),
            ).fetchall()
            open_rows = conn.execute(
                "SELECT i.* FROM memory_book_items i"
                " JOIN memory_books b ON b.book_id = i.book_id"
                " WHERE b.group_id = ? AND i.status NOT IN (?, ?) ORDER BY i.seq",
                (group_id, *CLOSED),
            ).fetchall()
            closed_source = (
                "SELECT i.*"
                + (
                    ""
                    if full
                    else ", ROW_NUMBER() OVER (PARTITION BY i.book_id ORDER BY i.seq DESC) AS rn"
                )
                + " FROM memory_book_items i JOIN memory_books b ON b.book_id = i.book_id"
                " WHERE b.group_id = ? AND i.status IN (?, ?)"
            )
            if full:
                closed_rows = conn.execute(
                    closed_source + " ORDER BY i.seq", (group_id, *CLOSED)
                ).fetchall()
            else:
                closed_rows = conn.execute(
                    f"SELECT * FROM ({closed_source}) WHERE rn <= ? ORDER BY seq",
                    (group_id, *CLOSED, CLOSED_TAIL),
                ).fetchall()

        def item_of(row: Any) -> dict[str, Any]:
            return {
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

        # 一本账一条记录；空账本也留着（摆不摆由界面决定）。
        books: dict[str, dict[str, Any]] = {}
        for row in book_rows:
            book_id = str(row["book_id"])
            books[book_id] = {
                "book_id": book_id,
                "harness_id": str(row["harness_id"]),
                "updated_at": str(row["updated_at"]),
                "total": 0,
                "counts": {status: 0 for status in STATUSES},
                "open": 0,
                "closed_total": 0,
                "truncated": False,
                "items": [],
            }
        for row in count_rows:
            books[str(row["book_id"])]["counts"][str(row["status"])] = int(row["n"])
        for book in books.values():
            book["total"] = sum(book["counts"].values())
            book["closed_total"] = book["counts"][STATUS_DONE] + book["counts"][STATUS_DROPPED]
            book["open"] = book["total"] - book["closed_total"]
        shown_closed: dict[str, int] = {}
        for row in open_rows:
            books[str(row["book_id"])]["items"].append(item_of(row))
        for row in closed_rows:
            book_id = str(row["book_id"])
            books[book_id]["items"].append(item_of(row))
            shown_closed[book_id] = shown_closed.get(book_id, 0) + 1
        for book_id, book in books.items():
            book["items"].sort(key=lambda item: int(item["seq"]))
            book["truncated"] = book["closed_total"] > shown_closed.get(book_id, 0)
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
        # 计数走 summary（SQL 聚合、全量口径）：items() 现在只回最近 CLOSED_TAIL
        # 条已收尾，拿它数「一共多少条」会少报。
        # 两次查询必须在同一份快照里：否则「共 N 条 / 未完成 M 条」与下面列出的
        # 条目可能来自不同时刻，模型会照着自相矛盾的清单行动。
        with self.database.read_snapshot() as conn:
            summary = self._summary_on(conn, group_id=group_id, harness_id=harness_id)
            total = int(summary["total"])
            if not total:
                return ""
            counts = summary["counts"]
            items = self._items_on(conn, group_id=group_id, harness_id=harness_id)
        open_items = [i for i in items if str(i["status"]) not in CLOSED]
        if not open_items:
            return (
                f"[任务账本] 平台替你记着 {total} 条，全部已收尾"
                f"（已完成 {counts[STATUS_DONE]} / 放弃 {counts[STATUS_DROPPED]}）。"
                "没有未完成的遗留。"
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
            f"[任务账本] 平台替你保留的清单：未完成 {len(open_items)} 条 / "
            f"已完成 {counts[STATUS_DONE]} / 已完成部分 {counts[STATUS_PARTIAL]} / "
            f"放弃 {counts[STATUS_DROPPED]}，共 {total} 条。"
            "这些是你之前列过的，不随对话压缩消失。"
        )
        return header + "\n" + "\n".join(lines)
