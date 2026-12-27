// 群消息按游标分页读全 / 增量续读。
//
// 消息接口每页最多 500 条（since_seq + limit，回 next_seq / has_more）。办公室、私聊页、
// worker 与助手记忆都必须翻完所有页，不能把第一页当成全部；但每 15 秒的自动刷新
// 也不该把几百条历史再搬一遍——首屏用 fetchMessagesSince({sinceSeq: 0}) 读全，之后
// 只带上一轮的 nextSeq 取新增。next_seq 不前进时立即停，避免坏响应造成死循环。
export const MESSAGE_PAGE_LIMIT = 500;

function sortBySeq(messages) {
  return messages.sort((a, b) => Number((a && a.created_seq) || 0) - Number((b && b.created_seq) || 0));
}

/** 从 sinceSeq 之后按游标读到没有下一页；返回 { messages, nextSeq }。 */
export async function fetchMessagesSince(
  fetchPage,
  { sinceSeq = 0, pageLimit = MESSAGE_PAGE_LIMIT, maxPages = 1000 } = {},
) {
  const collected = [];
  const seen = new Set();
  let since = Math.max(0, Number(sinceSeq) || 0);
  for (let page = 0; page < maxPages; page += 1) {
    const data = await fetchPage(since, pageLimit);
    const messages = Array.isArray(data && data.messages) ? data.messages : [];
    const reported = Number(data && data.next_seq);
    if (!messages.length) {
      // A server that filtered a whole page may still advance next_seq; adopt it.
      if (Number.isFinite(reported) && reported > since) since = reported;
      break;
    }
    for (const message of messages) {
      const id = String((message && message.message_id) || '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      collected.push(message);
    }
    const tail = messages[messages.length - 1];
    const fallback = Number((tail && tail.created_seq) || 0);
    // For a valid cursor response next_seq is always present. Keep the tail
    // fallback only for older stubs that know nothing about pagination.
    const advanced = Number.isFinite(reported) && reported > 0 ? reported : fallback;
    if (!Number.isFinite(advanced) || advanced <= since) break;
    since = advanced;
    if (!data.has_more) break;
  }
  return { messages: sortBySeq(collected), nextSeq: since };
}

/** 旧调用方保留：只要全部消息数组。 */
export async function fetchAllMessages(fetchPage, options = {}) {
  return (await fetchMessagesSince(fetchPage, options)).messages;
}
