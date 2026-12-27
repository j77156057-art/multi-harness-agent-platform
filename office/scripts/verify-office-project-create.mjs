// 新建项目：双击只发一笔（按钮锁 + 幂等键），平台失败成员不写进本地名册，
// 只对平台确认加入的成员起 worker。静态托管 + 拦截全部 /api/formal/*。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../dist');
assert.ok(fs.existsSync(path.join(dist, 'index.html')), '先构建：npm run build');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const STATUS = {
  configured: true,
  connected: true,
  project_id: 'P-1',
  group_id: 'group-a',
  operator: 'office-operator',
  operator_type: 'human',
  admin: { configured: true, identity: 'admin-window', error: null },
  applicant: { configured: true, identity: null, error: null },
  project_members: [],
  harnesses: [
    { harness_id: 'claude-code', name: 'Claude Code', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'qoder', name: 'Qoder', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'admin-window', name: '管理员窗口', status: 'online', capabilities: ['coding'], credential_count: 1 },
  ],
  base_adapters: [],
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let file = path.join(dist, decodeURIComponent(url.pathname));
  if (url.pathname === '/' || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(dist, 'index.html');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const PROJECT_ID = 'proj-smoke000001';
const GROUP_ID = `${PROJECT_ID}-g1`;
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const createCalls = [];
  const provisionCalls = [];
  let releaseCreate;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });

  await page.route('**/api/formal/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname.replace('/api/formal', '');
    const method = request.method();
    const json = (status, data) => route.fulfill({
      status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(data),
    });
    if (pathname === '/status') return json(200, STATUS);
    if (pathname === '/tasks') return json(200, { tasks: [] });
    if (pathname === '/projects' && method === 'GET') return json(200, { projects: [] });
    if (method === 'POST' && pathname === '/projects') {
      const body = request.postDataJSON();
      createCalls.push({ headers: request.headers(), body });
      await createGate;
      return json(200, {
        project_id: PROJECT_ID,
        group_id: GROUP_ID,
        name: body.name,
        members: body.members.filter((id) => id !== 'qoder'),
        failed_members: body.members.includes('qoder') ? ['qoder'] : [],
      });
    }
    if (method === 'POST' && pathname === '/harnesses/provision') {
      provisionCalls.push({ headers: request.headers(), body: request.postDataJSON() });
      return json(200, { started: true, pid: 4321, group: GROUP_ID });
    }
    if (pathname === '/relay/overview') return json(200, { project: null });
    if (pathname === '/installers') return json(200, { installers: [] });
    return json(200, {});
  });

  await page.addInitScript(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(base);
  await page.waitForSelector('#aoLobby:not([hidden])');
  await page.waitForFunction(() => !document.querySelector('.project-card-skeleton'), null, { timeout: 15000 });
  await page.locator('[data-new-project]').click();
  await page.waitForSelector('.project-create-dialog[open]');
  await page.waitForSelector('[data-project-members] input[value="claude-code"]');
  await page.locator('[data-project-members] input[value="claude-code"]').check();
  await page.locator('[data-project-members] input[value="qoder"]').check();
  await page.locator('[data-project-name]').fill('锁与成员核对');

  await page.locator('[data-confirm-create]').click();
  await page.waitForFunction(() => document.querySelector('[data-confirm-create]')?.disabled, null, { timeout: 5000 });
  // 进入请求后按钮应锁定为“创建中…”，再点一次不能发第二笔。
  assert.equal(createCalls.length, 1, 'one create request is in flight');
  assert.equal(await page.locator('[data-confirm-create]').innerText(), '创建中…');
  assert.equal(await page.locator('[data-confirm-create]').isDisabled(), true);
  await page.evaluate(() => {
    const button = document.querySelector('[data-confirm-create]');
    button.click();
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  assert.equal(createCalls.length, 1, 'a double click must not create a second project');
  const sent = createCalls[0];
  assert.match(String(sent.headers['x-office-idempotency-key'] || ''), /^[A-Za-z0-9._:-]{8,100}$/, 'create sends an idempotency key');
  assert.deepEqual(sent.body.members.sort(), ['claude-code', 'qoder']);

  releaseCreate();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('agent-office.projects.v1') || '[]').length === 1, null, { timeout: 15000 });
  for (let i = 0; i < 200 && provisionCalls.length < 1; i += 1) await page.waitForTimeout(50);
  const project = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-office.projects.v1') || '[]')[0]);
  assert.equal(project.platformProjectId, PROJECT_ID);
  assert.equal(project.platformGroupId, GROUP_ID);
  assert.deepEqual(project.members, ['claude-code'], 'failed_members are not recorded as project members');
  assert.equal(provisionCalls.length, 1, 'only members actually added to the group get a worker');
  assert.equal(provisionCalls[0].body.harness_id, 'claude-code');
  assert.equal(provisionCalls[0].headers['x-office-group'], GROUP_ID, 'worker provisioning uses the new project group');
  assert.equal(await page.locator('.project-create-dialog').evaluate((node) => node.open), false);
  assert.deepEqual(errors, [], 'page has no script errors');
  await context.close();
  console.log('verify-office-project-create: ok');
} finally {
  await browser.close();
  server.close();
}
