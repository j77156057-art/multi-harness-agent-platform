import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createFormalGateway } from './formal-dispatch-gateway.mjs';

const OPERATOR = 'apt_' + '1'.repeat(64);
const ADMIN = 'apt_' + '2'.repeat(64);

function tokenFile(value = OPERATOR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-gw-members-'));
  const file = path.join(dir, 'token.key');
  fs.writeFileSync(file, value);
  return file;
}

function gateway(overrides = {}) {
  return createFormalGateway({
    upstream: 'http://127.0.0.1:8848',
    tokenFile: tokenFile(),
    project: 'p',
    group: 'g',
    ...overrides,
  });
}

function stubFetch(handlers = {}) {
  const calls = [];
  globalThis.fetch = async (target, init = {}) => {
    const url = new URL(String(target));
    const method = init.method || 'GET';
    const bearer = init.headers?.Authorization || '';
    const call = { path: url.pathname, search: url.search, method, bearer, body: init.body };
    calls.push(call);
    const json = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
    if (url.pathname === '/api/v1/auth/whoami') {
      return json(200, { mode: 'enforce', subject: { type: 'human', id: 'office-operator' } });
    }
    if (url.pathname === '/api/v1/groups') {
      return json(200, {
        groups: [
          { group_id: 'g', project_id: 'p' },
          { group_id: 'g2', project_id: 'p2' },
        ],
      });
    }
    if (url.pathname === '/api/v1/projects') {
      return json(200, {
        projects: [
          { project_id: 'p', name: 'P', trashed_at: null },
          { project_id: 'p2', name: 'P2', trashed_at: null },
        ],
      });
    }
    const handler = handlers[url.pathname];
    if (handler) return handler({ url, method, bearer, body: init.body, json, calls });
    return json(404, { error: { code: 'not_found' } });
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

test('member POST/DELETE use the operator credential and forward to the current group', async () => {
  const calls = stubFetch({
    '/api/v1/groups/g/members': ({ method, bearer, body, json }) => {
      assert.equal(method, 'POST');
      assert.equal(bearer, `Bearer ${OPERATOR}`);
      return json(200, { member: { group_id: 'g', harness_id: JSON.parse(body).harness_id, role: 'member' } });
    },
    '/api/v1/groups/g/members/codex-window': ({ method, bearer, json }) => {
      assert.equal(method, 'DELETE');
      assert.equal(bearer, `Bearer ${OPERATOR}`);
      return json(200, { group_id: 'g', harness_id: 'codex-window', removed: true });
    },
  });
  const instance = gateway({ adminTokenFile: tokenFile(ADMIN) });

  const added = await exchange(instance, '/members', { method: 'POST', body: { harness_id: 'codex-window' } });
  assert.equal(added.status, 200);
  assert.deepEqual(added.payload, { member: { group_id: 'g', harness_id: 'codex-window', role: 'member' } });

  const removed = await exchange(instance, '/members/codex-window', { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.payload, { group_id: 'g', harness_id: 'codex-window', removed: true });

  const writeCalls = calls.filter((call) => call.path.includes('/members'));
  assert.equal(writeCalls.length, 2);
  assert.equal(writeCalls[0].path, '/api/v1/groups/g/members');
  assert.equal(writeCalls[1].path, '/api/v1/groups/g/members/codex-window');
  assert.ok(writeCalls.every((call) => call.bearer === `Bearer ${OPERATOR}` && call.bearer !== `Bearer ${ADMIN}`));
});

test('member routes target the X-Office-Group project group and forward backend errors', async () => {
  const calls = stubFetch({
    '/api/v1/groups/g2/members': ({ method, json }) => {
      assert.equal(method, 'POST');
      return json(200, { member: { group_id: 'g2', harness_id: 'pi', role: 'member' } });
    },
    '/api/v1/groups/g2/members/missing': ({ json }) =>
      json(404, { error: { code: 'not_found', message: 'unknown member' } }),
  });
  const instance = gateway();
  const options = { headers: { 'x-office-group': 'g2' } };
  const added = await exchange(instance, '/members', { method: 'POST', body: { harness_id: 'pi' }, ...options });
  assert.equal(added.status, 200);
  assert.equal(added.payload.member.group_id, 'g2');
  const missing = await exchange(instance, '/members/missing', { method: 'DELETE', ...options });
  assert.equal(missing.status, 404);
  assert.equal(missing.payload.error.code, 'not_found');
  assert.equal(calls.some((call) => call.path === '/api/v1/groups/g2/members'), true);
});

test('member routes reject invalid ids without calling the backend member endpoint', async () => {
  const calls = stubFetch();
  const instance = gateway();
  const badPosts = [
    { harness_id: 'bad id' },
    { harness_id: 'ok', extra: true },
    { harness_id: 42 },
    {},
  ];
  for (const body of badPosts) {
    const result = await exchange(instance, '/members', { method: 'POST', body });
    assert.equal(result.status, 400);
    assert.equal(result.payload.error, 'invalid_member_id');
  }
  for (const route of ['/members/bad%20id', '/members/', '/members/a/b']) {
    const result = await exchange(instance, route, { method: 'DELETE' });
    assert.equal(result.status, 400);
    assert.equal(result.payload.error, 'invalid_member_id');
  }
  assert.equal(calls.filter((call) => call.path.includes('/members')).length, 0);
});

test('/status prefers persisted group members over task-derived members', async () => {
  stubFetch({
    '/api/v1/harnesses': ({ json }) => json(200, { harnesses: [] }),
    '/api/v1/groups/g/tasks': ({ json }) => json(200, {
      tasks: [
        { task_id: 'T1', group_id: 'g', status: 'ready', owner: 'codex', assigned_harness_ids_json: '["qoder-member-1"]' },
      ],
    }),
    '/api/v1/groups/g/members': ({ json }) => json(200, {
      group_id: 'g',
      members: [{ harness_id: 'pi' }, { harness_id: 'opencode' }],
    }),
  });
  const result = await exchange(gateway(), '/status');
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.project_members, ['opencode', 'pi']);
});

test('/status treats an empty persisted roster as authoritative', async () => {
  stubFetch({
    '/api/v1/harnesses': ({ json }) => json(200, { harnesses: [] }),
    '/api/v1/groups/g/tasks': ({ json }) => json(200, {
      tasks: [{ task_id: 'T1', group_id: 'g', status: 'ready', owner: 'codex' }],
    }),
    '/api/v1/groups/g/members': ({ json }) => json(200, { group_id: 'g', members: [] }),
  });
  const result = await exchange(gateway(), '/status');
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.project_members, []);
});

test('/status falls back to task-derived members when the members endpoint is unavailable', async () => {
  stubFetch({
    '/api/v1/harnesses': ({ json }) => json(200, { harnesses: [] }),
    '/api/v1/groups/g/tasks': ({ json }) => json(200, {
      tasks: [
        { task_id: 'T1', group_id: 'g', status: 'ready', owner: 'codex', reviewer_harness_id: 'qoder' },
        { task_id: 'T2', group_id: 'g', status: 'ready', assigned_harness_ids_json: '["pi"]' },
      ],
    }),
    // /api/v1/groups/g/members 未提供 → stub 返回 404（旧后端没有该接口）
  });
  const result = await exchange(gateway(), '/status');
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.project_members, ['codex', 'pi', 'qoder']);
});

test('project goal dispatch persists its selected members before posting the goal', async () => {
  const calls = stubFetch({
    '/api/v1/groups/g/members': ({ body, json }) => {
      const harnessId = JSON.parse(body).harness_id;
      return json(200, { member: { group_id: 'g', harness_id: harnessId, role: 'member' } });
    },
    '/api/v1/groups/g/messages': ({ json }) => json(200, { message_id: 'M-goal', group_id: 'g' }),
  });
  const instance = gateway();
  const envelope = { goal: 'ship it', members: ['codex', 'pi', 'codex'] };
  const result = await exchange(instance, '/messages', {
    method: 'POST',
    body: { body: '项目目标：ship it', refs: ['project-goal', `project-goal-json:${JSON.stringify(envelope)}`] },
  });

  assert.equal(result.status, 200);
  const memberWrites = calls.filter((call) => call.path === '/api/v1/groups/g/members');
  assert.deepEqual(
    memberWrites.map((call) => JSON.parse(call.body).harness_id).sort(),
    ['codex', 'pi'],
    'selected workers are written to the persisted member table once each',
  );
  assert.ok(memberWrites.every((call) => call.method === 'POST' && call.bearer === `Bearer ${OPERATOR}`));
  const messageIndex = calls.findIndex((call) => call.path === '/api/v1/groups/g/messages');
  assert.ok(messageIndex > 0, 'the goal message is still posted');
  for (const [index, call] of calls.entries()) {
    if (call.path === '/api/v1/groups/g/members') {
      assert.ok(index < messageIndex, 'members are persisted before the goal message is posted');
    }
  }
});
