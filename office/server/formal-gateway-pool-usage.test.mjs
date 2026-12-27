// 运行观测页的轻量用量路由：走管理员 harness 凭据，只透传 /pool/usage。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createFormalGateway } from './formal-dispatch-gateway.mjs';

const OPERATOR = 'apt_' + '1'.repeat(64);
const ADMIN = 'apt_' + '2'.repeat(64);

function tokenFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-gw-pool-usage-'));
  const file = path.join(dir, 'token.key');
  fs.writeFileSync(file, contents);
  return file;
}

async function get(instance, route) {
  let status = null;
  let payload = null;
  const request = {
    url: `/api/formal${route}`,
    method: 'GET',
    socket: { localPort: 4999, remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:4999', origin: 'http://127.0.0.1:4999' },
  };
  const response = {
    writeHead(code) { status = code; },
    end(text) { payload = JSON.parse(String(text)); },
  };
  assert.equal(await instance.handle(request, response), true);
  return { status, payload };
}

test('pool usage route proxies only the lightweight endpoint with admin credential', async () => {
  const calls = [];
  globalThis.fetch = async (target, init = {}) => {
    const url = new URL(String(target));
    calls.push({ path: url.pathname, search: url.search, method: init.method || 'GET', bearer: init.headers?.Authorization || '' });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname === '/api/v1/auth/whoami') {
      const isAdmin = init.headers?.Authorization === `Bearer ${ADMIN}`;
      return json(200, { mode: 'enforce', subject: { type: isAdmin ? 'harness' : 'human', id: isAdmin ? 'codex-window-admin' : 'office-operator' } });
    }
    if (url.pathname === '/api/v1/groups') return json(200, { groups: [{ group_id: 'g', project_id: 'p' }] });
    if (url.pathname === '/api/v1/pool/usage') {
      return json(200, { usage: { requests: 2, consumers: {} }, timeline: { bucket: 'hour', buckets: [] } });
    }
    if (url.pathname === '/api/v1/pool/status') return json(200, { should: 'never be called' });
    return json(404, { error: { code: 'not_found' } });
  };
  const gateway = createFormalGateway({
    upstream: 'http://127.0.0.1:8848',
    tokenFile: tokenFile(OPERATOR),
    adminTokenFile: tokenFile(ADMIN),
    project: 'p',
    group: 'g',
  });

  const ok = await get(gateway, '/pool/usage');
  assert.equal(ok.status, 200, JSON.stringify(ok.payload));
  assert.deepEqual(ok.payload, { usage: { requests: 2, consumers: {} }, timeline: { bucket: 'hour', buckets: [] } });
  const usageCalls = calls.filter((call) => call.path === '/api/v1/pool/usage');
  assert.equal(usageCalls.length, 1);
  assert.equal(usageCalls[0].method, 'GET');
  assert.equal(usageCalls[0].bearer, `Bearer ${ADMIN}`);
  assert.equal(calls.some((call) => call.path === '/api/v1/pool/status'), false, 'lightweight route must not ask for full pool status');

  const before = usageCalls.length;
  const bad = await get(gateway, '/pool/usage?view=full');
  assert.equal(bad.status, 400);
  assert.equal(bad.payload.error, 'unexpected_query');
  assert.equal(calls.filter((call) => call.path === '/api/v1/pool/usage').length, before, 'rejected query must not reach the backend');
});
