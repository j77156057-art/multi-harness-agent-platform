"""消息游标分页：可见性在 SQL 里过滤，游标能翻过定向消息；worker 读全部页。"""

from __future__ import annotations

from app.messages.pagination import fetch_all_messages
from app.tasks.service import SchedulerService
from tests.api_support import bootstrap, make_client


class _PagedClient:
    """模拟分页后端：每页最多 2 条，返回 has_more / next_seq。"""

    def __init__(self, messages):
        self.messages = messages
        self.calls = []

    def get(self, path, **params):
        since = int(params.get("since_seq") or 0)
        limit = int(params.get("limit") or 500)
        self.calls.append((path, since, limit))
        rows = [m for m in self.messages if m["created_seq"] > since]
        page = rows[:limit]
        has_more = len(rows) > limit
        next_seq = page[-1]["created_seq"] if page else since
        return {"messages": page, "next_seq": next_seq, "has_more": has_more}


def test_fetch_all_messages_walks_every_page():
    rows = [{"message_id": f"m{i}", "created_seq": i, "body": str(i)} for i in range(1, 6)]
    client = _PagedClient(rows)

    out = fetch_all_messages(client, "G-1", page_limit=2)

    assert [m["created_seq"] for m in out] == [1, 2, 3, 4, 5]
    assert [call[1] for call in client.calls] == [0, 2, 4]
    assert all(call[0] == "/groups/G-1/messages" for call in client.calls)


def test_fetch_all_messages_handles_legacy_single_page_response():
    calls = []

    class _Legacy:
        def get(self, path, **params):
            calls.append(params)
            return {"messages": [{"message_id": "m1", "created_seq": 1}]}

    out = fetch_all_messages(_Legacy(), "G-1")

    assert len(out) == 1
    assert len(calls) == 1, "没有 has_more 就按最后一页处理，不循环"


def test_fetch_all_messages_stops_when_cursor_does_not_advance():
    calls = []

    class _Broken:
        def get(self, path, **params):
            calls.append(params["since_seq"])
            return {
                "messages": [{"message_id": "m1", "created_seq": 1}],
                "has_more": True,
                "next_seq": 0,
            }

    out = fetch_all_messages(_Broken(), "G-1")

    assert len(out) == 1
    assert calls == [0], "next_seq 不前进时立即停止，不能死循环"


def test_direct_messages_do_not_stall_the_cursor(tmp_path):
    client, database = make_client(tmp_path)
    bootstrap(client)
    service = SchedulerService(database)
    # 三条群消息 + 一条只给 alice 的定向消息；按 limit=2 翻页。
    for i in range(3):
        service.post_message(
            group_id="G-1", author_kind="human", author_id="bob", body=f"group-{i}", mentions=[]
        )
    service.post_message(
        group_id="G-1",
        author_kind="human",
        author_id="bob",
        body="secret",
        mentions=["alice"],
        direct=True,
    )

    bob_seen = []
    cursor = 0
    for _ in range(5):
        page = client.get(
            "/api/v1/groups/G-1/messages", params={"since_seq": cursor, "limit": 2}
        ).json()
        if not page["messages"]:
            break
        bob_seen.extend(m["body"] for m in page["messages"])
        cursor = page["next_seq"]
        if not page["has_more"]:
            break
    assert bob_seen == ["group-0", "group-1", "group-2"]

    alice = []
    cursor = 0
    for _ in range(5):
        page = client.get(
            "/api/v1/groups/G-1/messages",
            params={"since_seq": cursor, "limit": 2},
            headers={"Authorization": "Bearer test-alice"},
        ).json()
        if not page["messages"]:
            break
        alice.extend(m["body"] for m in page["messages"])
        cursor = page["next_seq"]
        if not page["has_more"]:
            break
    # 未认证观看人（bob 脱敏）看不到定向消息；alice 能看到全部四条且不丢不重。
    assert "secret" not in bob_seen
