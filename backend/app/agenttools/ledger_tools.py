"""窗口自己记账的两个工具（P3 工具面）。

平台已经替窗口记了**粗账**：每条领过的活开工一条、收尾改一条（见
``app.ledger.service`` 的 ``record_task_claim`` / ``sync_task_items``）。这两个
工具补的是平台不知道的那一层 —— 这条活拆成了哪几步、哪一步卡住了。

三条约束：

* **只写自己的账本**。``group_id`` / ``harness_id`` 来自这次尝试的解析结果，
  不从参数里取 —— 否则一个窗口能往别人的账上写。
* **只改自己记的条目**。``ledger_set`` 传 ``sources=("harness",)``：平台粗账
  （``platform``）和人写的（``human``）不许被模型改掉，那是别人的事实。
* **拒绝是内容**。违反上面两条、理由缺失、条目不存在，都回一句话给模型自己
  纠正；``ToolRefused`` 会由 MCP 层转成 ``isError``，不是 HTTP 500。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from app.agenttools.registry import Tool, ToolRefused, _require, _text
from app.ledger.service import (
    STATUS_DONE,
    STATUS_DROPPED,
    STATUS_TODO,
    STATUSES,
    LedgerError,
    MemoryBookService,
)

if TYPE_CHECKING:  # pragma: no cover - 只为类型
    from app.agenttools.mcp import Attempt
    from app.db.connection import Database

_STATUS_ENUM = list(STATUSES)

#: 同一条任务上同时挂着的模型步骤上限。
#:
#: 平台粗账每任务只有一条，模型却可以一直 ``ledger_add`` —— 不设限的话一本账很快
#: 变成日志流，人打开只看得见最近几条，前面的等于没记。挂满 50 步就该收拾了。
MAX_OPEN_STEPS_PER_TASK = 50


def ledger_tools(attempt: Attempt, database: Database) -> dict[str, Tool]:
    """两个账本工具，闭包捕获这次尝试的身份与库。"""
    service = MemoryBookService(database)

    def group_id() -> str:
        if not attempt.group_id:
            raise ToolRefused("这次尝试读不到所属分组，账本工具暂时用不了。")
        return attempt.group_id

    def add(args: dict[str, Any]) -> str:
        title = _require(args, "title")
        status = _text(args, "status").strip() or STATUS_TODO
        reason = _text(args, "reason").strip() or None
        # 默认记在这次尝试的任务名下：模型拆的步骤几乎总是这条活的一部分。
        task_id = _text(args, "task_id").strip() or attempt.task_id
        gid = group_id()
        open_steps = int(
            database.read(
                "SELECT COUNT(*) AS n FROM memory_book_items i"
                " JOIN memory_books b ON b.book_id = i.book_id"
                " WHERE b.group_id = ? AND b.harness_id = ? AND i.task_id = ?"
                " AND i.source = 'harness' AND i.status NOT IN (?, ?)",
                (gid, attempt.harness_id, task_id, STATUS_DONE, STATUS_DROPPED),
            )[0]["n"]
        )
        if open_steps >= MAX_OPEN_STEPS_PER_TASK:
            raise ToolRefused(
                f"这条任务上已经挂着 {open_steps} 步没收拾。先把做完的标 done、"
                "不做的标 dropped，再记新的 —— 账本不是日志。"
            )
        try:
            row = service.add(
                group_id=gid,
                harness_id=attempt.harness_id,
                title=title,
                status=status,
                reason=reason,
                task_id=task_id,
                source="harness",
                actor=attempt.harness_id,
            )
        except LedgerError as exc:
            raise ToolRefused(str(exc)) from exc
        return (
            f"已记下 #{row['seq']}（{row['status']}）：{row['title']}。"
            f"要改它用 ledger_set，item_id={row['item_id']}。"
        )

    def set_status(args: dict[str, Any]) -> str:
        item_id = _require(args, "item_id")
        status = _text(args, "status").strip() or None
        reason = _text(args, "reason").strip() or None
        if status is None and reason is None:
            raise ToolRefused("ledger_set 至少要给 `status` 或 `reason` 之一。")
        try:
            row = service.update(
                group_id=group_id(),
                harness_id=attempt.harness_id,
                item_id=item_id,
                status=status,
                reason=reason,
                actor=attempt.harness_id,
                # 平台粗账与人写的条目各归各的：模型只能改自己记的那条。
                sources=("harness",),
            )
        except LedgerError as exc:
            # 不存在与不是自己记的用同一句答复，别让人借报错探别人的账。
            raise ToolRefused(str(exc)) from exc
        suffix = f"（{row['reason']}）" if row.get("reason") else ""
        return f"#{row['seq']} 现在是 {row['status']}{suffix}：{row['title']}。"

    return {
        "ledger_add": Tool(
            name="ledger_add",
            summary=(
                "把这条活拆出的一步记到平台的账本里。它会跨对话保留，"
                "不随上下文压缩消失；同一条活下次开工还在清单上。"
            ),
            usage='{"title": "改完配置读取", "status": "doing"}',
            run=add,
            writes=True,
            schema={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "这一步要做的事，一句话"},
                    "status": {
                        "type": "string",
                        "enum": _STATUS_ENUM,
                        "description": "默认 todo；正在做的就是 doing",
                    },
                    "reason": {
                        "type": "string",
                        "description": "partial / dropped 必填：为什么只做了一部分 / 为什么不做了",
                    },
                    "task_id": {
                        "type": "string",
                        "description": "默认挂到当前这条任务名下",
                    },
                },
                "required": ["title"],
            },
        ),
        "ledger_set": Tool(
            name="ledger_set",
            summary=(
                "改账本里你自己记过的一条：状态推进，或补上理由。"
                "只能改你记的条目；平台替你记的那条改不了。"
            ),
            usage='{"item_id": "mi-…", "status": "done"}',
            run=set_status,
            writes=True,
            schema={
                "type": "object",
                "properties": {
                    "item_id": {"type": "string", "description": "ledger_add 返回的那个 id"},
                    "status": {"type": "string", "enum": _STATUS_ENUM},
                    "reason": {
                        "type": "string",
                        "description": "partial / dropped 必填；改走这两档时缺理由会被拒绝",
                    },
                },
                "required": ["item_id"],
            },
        ),
    }
