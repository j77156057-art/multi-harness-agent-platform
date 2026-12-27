// Project creation: concurrent clicks / retried POSTs must create one project,
// failed groups must be compensated, and partial member failures are reported.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createFormalGateway } from './formal-dispatch-gateway.mjs';

const OPERATOR = 'apt_' + '3'.repeat(64);

function gateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-gw-create-'));
  const tokenFile = path.join(dir, 'operator.key');
  fs.writeFileSync(tokenFile, OPERATOR);
  return createFormalGateway({
    upstream: 'http://127.0.0.1:8848',
    tokenFile,
    project: 'p',
    group: 'g',
  });
}

function installFetch({ delayMs = 0, groupStatus = 200, memberFail = [], trashStatus = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (target, init = {}) => {
    const url = new URL(String(target));
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path: url.pathname, method, body });
    const json = (status, data) => new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
    if (url.pathname === '/api/v1/auth/whoami') {
      return json(200, { mode: 'enforce', subject: { type: 'human', id: 'office-operator' } });
    }
    if (url.pathname === '/api/v1/groups') {
      return json(200, { groups: [{ group_id: 'g', project_id: 'p' }] });
    }
    if (url.pathname === '/api/v1/projects' && method === 'POST') {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return json(200, { project_id: body.project_id, name: body.name });
    }
    const groupMatch = /^\/api\/v1\/projects\/([^/]+)\/groups$/.exec(url.pathname);
    if (groupMatch && method === 'POST') {
      if (groupStatus >= 400) return json(groupStatus, { error: { message: 'group boom' } });
      return json(200, { group_id: body.group_id, project_id: groupMatch[1] });
    }
    const memberMatch = /^\/api\/v1\/groups\/([^/]+)\/members$/.exec(url.pathname);
    if (memberMatch && method === 'POST') {
      if (memberFail.includes(body.harness_id)) return json(500, { error: { message: 'member boom' } });
      return json(200, { member: { group_id: memberMatch[1], harness_id: body.harness_id } });
    }
    const trashMatch = /^\/api\/v1\/projects\/([^/]+)\/trash$/.exec(url.pathname);
    if (trashMatch && method === 'POST') {
      if (trashStatus >= 400) return json(trashStatus, { error: { message: 'trash boom' } });
      return json(200, { project_id: trashMatch[1], trashed_at: '2026-12-28T00:00:00+00:00' });
    }
    return json(404, { error: { message: `unexpected ${method} ${url.pathname}` } });
  };
  return calls;
}

async function exchange(instance, route, { method = 'GET', body, headers = {} } = {}) {
  let status = null;
  let payload = null;
  const request = {
    url: `/api/formal${route}`,
    method,
    socket: { localPort: 4999, remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:4999',
      origin: 'http://127.0.0.1:4999',
      ...(method === 'GET' ? {} : { 'x-office-formal': '1' }),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  };
  const response = {
    writeHead(code) { status = code; },
    end(text) { payload = JSON.parse(String(text)); },
  };
  assert.equal(await instance.handle(request, response), true);
  return { status, payload };
}

function creationCalls(calls) {
  return calls.filter((call) => call.path === '/api/v1/projects' && call.method === 'POST');
}

test('concurrent identical project creations share one upstream execution', async () => {
  const calls = installFetch({ delayMs: 40 });
  const instance = gateway();
  const options = {
    method: 'POST',
    body: { name: '并发项目', members: ['codex', 'qoder'] },
    headers: { 'x-office-idempotency-key': 'project-create-0001' },
  };
  const [first, second] = await Promise.all([
    exchange(instance, '/projects', options),
    exchange(instance, '/projects', options),
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.payload));
  assert.equal(second.status, 200, JSON.stringify(second.payload));
  assert.deepEqual(first.payload, second.payload);
  assert.equal(creationCalls(calls).length, 1, 'one project row was created');
  assert.equal(first.payload.project_id, creationCalls(calls)[0].body.project_id);
  assert.equal(first.payload.group_id, `${first.payload.project_id}-g1`);
  assert.deepEqual(first.payload.members, ['codex', 'qoder']);
  assert.deepEqual(first.payload.failed_members, []);
});

test('a sequential retry with the same key returns the cached project; a different payload conflicts', async () => {
  const calls = installFetch();
  const instance = gateway();
  const headers = { 'x-office-idempotency-key': 'project-create-0002' };
  const first = await exchange(instance, '/projects', { method: 'POST', body: { name: '重试项目' }, headers });
  const again = await exchange(instance, '/projects', { method: 'POST', body: { name: '重试项目' }, headers });
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.deepEqual(again.payload, first.payload);
  assert.equal(creationCalls(calls).length, 1, 'the retry did not create a second project');

  const clash = await exchange(instance, '/projects', {
    method: 'POST',
    body: { name: '改了名字但复用同一个键' },
    headers,
  });
  assert.equal(clash.status, 409);
  assert.equal(creationCalls(calls).length, 1);
});

test('a failed group creation trashes the half-built project and reports it', async () => {
  const calls = installFetch({ groupStatus: 500 });
  const instance = gateway();
  const result = await exchange(instance, '/projects', {
    method: 'POST',
    body: { name: '坏项目', members: ['codex'] },
    headers: { 'x-office-idempotency-key': 'project-create-bad-1' },
  });
  assert.equal(result.status, 500);
  assert.equal(result.payload.error.code, 'project_group_failed');
  assert.match(result.payload.error.message, /移入回收站/);
  assert.equal(result.payload.details.cleanup.ok, true);
  assert.equal(result.payload.details.project_id, creationCalls(calls)[0].body.project_id);
  assert.equal(calls.filter((call) => /\/trash$/.test(call.path)).length, 1);
  assert.equal(calls.filter((call) => /\/members$/.test(call.path)).length, 0, 'no members added to a missing group');
});

test('a failed cleanup is reported, and failed attempts are not cached', async () => {
  const calls = installFetch({ groupStatus: 500, trashStatus: 500 });
  const instance = gateway();
  const options = {
    method: 'POST',
    body: { name: '坏项目' },
    headers: { 'x-office-idempotency-key': 'project-create-bad-2' },
  };
  const first = await exchange(instance, '/projects', options);
  assert.equal(first.status, 500);
  assert.match(first.payload.error.message, /清理半成品项目也失败/);
  assert.equal(first.payload.details.cleanup.ok, false);
  assert.equal(creationCalls(calls).length, 1);

  const second = await exchange(instance, '/projects', options);
  assert.equal(second.status, 500);
  assert.equal(creationCalls(calls).length, 2, 'failed attempts are retried, not replayed');
});

test('failed member additions are reported separately from created members', async () => {
  const calls = installFetch({ memberFail: ['qoder'] });
  const instance = gateway();
  const result = await exchange(instance, '/projects', {
    method: 'POST',
    body: { name: '部分成员失败', members: ['codex', 'qoder'] },
    headers: { 'x-office-idempotency-key': 'project-create-members-1' },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.members, ['codex']);
  assert.deepEqual(result.payload.failed_members, ['qoder']);
  assert.equal(calls.filter((call) => /\/members$/.test(call.path)).length, 2);
});

test('an invalid idempotency key is rejected before any platform call', async () => {
  const calls = installFetch();
  const instance = gateway();
  const result = await exchange(instance, '/projects', {
    method: 'POST',
    body: { name: 'bad key' },
    headers: { 'x-office-idempotency-key': 'x' },
  });
  assert.equal(result.status, 400);
  assert.equal(result.payload.error, 'invalid_idempotency_key');
  assert.equal(creationCalls(calls).length, 0);
});
