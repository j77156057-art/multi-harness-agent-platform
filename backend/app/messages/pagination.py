"""游标分页地读完一个群的消息。

为什么单独拎出来：消息接口每页最多 500 条（``since_seq`` + ``limit``，回
``next_seq`` / ``has_more``）。UI、私聊页、管理员 worker、助手 worker 以及
助手记忆以前都直接写 ``since_seq=0&limit=500``，把第一页当成了全部 —— 群消息
过了 500 条以后：界面永远只显示最早的 500 条；worker 的初始游标停在 500，
启动时漏掉后面的消息；助手记忆也只记得最早的一截。

``fetch_all_messages`` 统一按游标翻到 ``has_more`` 为假为止，并且对
``next_seq`` 不前进的响应做保护（坏后端 / 老 mock 不会变成死循环）。
"""

from __future__ import annotations

from typing import Any, Protocol

#: 单页上限（与服务端 ``limit`` 的 le=500 对齐）。
PAGE_LIMIT = 500

#: 最多翻多少页：防止异常响应把一次轮询拖成无限循环。
MAX_PAGES = 1000


class MessageClient(Protocol):
    def get(self, path: str, **params: Any) -> dict[str, Any]: ...


def fetch_all_messages(
    client: MessageClient,
    group_id: str,
    *,
    since_seq: int = 0,
    page_limit: int = PAGE_LIMIT,
    max_pages: int = MAX_PAGES,
) -> list[dict[str, Any]]:
    """从 ``since_seq`` 之后开始，按游标分页取回全部可见消息（按 seq 升序）。

    兼容只回 ``{"messages": [...]}`` 的旧响应/测试替身：没有 ``has_more`` 就
    当作最后一页；``next_seq`` 缺失时取本页最后一条的 ``created_seq``。
    """
    collected: list[dict[str, Any]] = []
    seen: set[str] = set()
    cursor = int(since_seq or 0)
    path = f"/groups/{group_id}/messages"
    for _ in range(max_pages):
        page = client.get(path, since_seq=cursor, limit=page_limit)
        messages = page.get("messages") if isinstance(page, dict) else None
        if not isinstance(messages, list) or not messages:
            break
        for message in messages:
            if not isinstance(message, dict):
                continue
            message_id = str(message.get("message_id") or "")
            if message_id and message_id in seen:
                continue
            if message_id:
                seen.add(message_id)
            collected.append(message)
        if not page.get("has_more"):
            break
        next_seq = page.get("next_seq")
        if next_seq is not None:
            try:
                advanced = int(next_seq)
            except (TypeError, ValueError):
                advanced = 0
        else:
            last = messages[-1] if isinstance(messages[-1], dict) else {}
            try:
                advanced = int(last.get("created_seq") or 0)
            except (TypeError, ValueError):
                advanced = 0
        if advanced <= cursor:
            break
        cursor = advanced
    collected.sort(key=lambda item: int(item.get("created_seq") or 0))
    return collected
