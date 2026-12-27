import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchAllMessages, fetchMessagesSince } from './message-pages.js';

function paged(messages) {
  const calls = [];
  const fetchPage = async (since, limit) => {
    calls.push([since, limit]);
    const rows = messages.filter((m) => m.created_seq > since);
    const page = rows.slice(0, limit);
    return { messages: page, next_seq: page.length ? page[page.length - 1].created_seq : since, has_more: rows.length > limit };
  };
  return { calls, fetchPage };
}

test('fetchMessagesSince walks every page and returns the final cursor', async () => {
  const rows = [1, 2, 3, 4, 5].map((n) => ({ message_id: `m${n}`, created_seq: n }));
  const { calls, fetchPage } = paged(rows);
  const result = await fetchMessagesSince(fetchPage, { pageLimit: 2 });
  assert.deepEqual(result.messages.map((m) => m.created_seq), [1, 2, 3, 4, 5]);
  assert.equal(result.nextSeq, 5);
  assert.deepEqual(calls, [[0, 2], [2, 2], [4, 2]]);
});

test('fetchMessagesSince reads only new messages after the previous cursor', async () => {
  const rows = [1, 2].map((n) => ({ message_id: `m${n}`, created_seq: n }));
  const { calls, fetchPage } = paged(rows);
  const first = await fetchMessagesSince(fetchPage, { pageLimit: 2 });
  assert.deepEqual(first.messages.map((m) => m.message_id), ['m1', 'm2']);
  assert.equal(first.nextSeq, 2);
  rows.push({ message_id: 'm3', created_seq: 3 }, { message_id: 'm4', created_seq: 4 });
  const second = await fetchMessagesSince(fetchPage, { sinceSeq: first.nextSeq, pageLimit: 2 });
  assert.deepEqual(second.messages.map((m) => m.message_id), ['m3', 'm4']);
  assert.equal(second.nextSeq, 4);
  const empty = await fetchMessagesSince(fetchPage, { sinceSeq: second.nextSeq, pageLimit: 2 });
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.nextSeq, 4);
  assert.deepEqual(calls, [[0, 2], [2, 2], [4, 2]]);
});

test('fetchAllMessages tolerates legacy one-page responses', async () => {
  const calls = [];
  const out = await fetchAllMessages(async (since) => {
    calls.push(since);
    return { messages: [{ message_id: 'm1', created_seq: 1 }] };
  }, { pageLimit: 2 });
  assert.deepEqual(out.map((m) => m.message_id), ['m1']);
  assert.deepEqual(calls, [0]);
});

test('fetchMessagesSince stops when the cursor does not advance', async () => {
  const calls = [];
  const result = await fetchMessagesSince(async (since) => {
    calls.push(since);
    return { messages: [{ message_id: 'm1', created_seq: 1 }], has_more: true, next_seq: 1 };
  }, { sinceSeq: 1, pageLimit: 2 });
  assert.deepEqual(result.messages.map((m) => m.message_id), ['m1']);
  assert.equal(result.nextSeq, 1);
  assert.deepEqual(calls, [1]);
});
