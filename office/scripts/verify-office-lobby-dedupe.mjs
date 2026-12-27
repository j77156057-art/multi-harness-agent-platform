// 大厅去重、键盘焦点与大堂首屏请求并行（纯离线 mock，不连正式平台）。
//
// 断言：
//   1. /status 还在等待时，/projects 等大厅只读请求已经发出（不再串行等 /status 回来）；
//   2. 打开过的平台项目进入项目历史后，不再重复出现在「平台上已有的项目」；
//   3. 没有平台 ID 的旧本地记录只按唯一同名去重，重名平台项目不被误藏；
//   4. 列表重画（storage 事件 / 取消移除确认）后键盘焦点回到原来的操作按钮；
//   5. 当前项目卡带 aria-current，且平台项目打开按钮区分项目名。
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
  project_id: '112',
  group_id: 'g',
  operator: 'office-operator',
  admin: { configured: true, identity: 'admin-window', error: null },
  project_members: [],
  harnesses: [
    { harness_id: 'm1', name: '成员一', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'admin-window', name: '管理员', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'office-assistant', name: '平台助手', status: 'online', capabilities: ['assistant'], credential_count: 1 },
  ],
  base_adapters: [],
};

const PROJECTS = [
  { project_id: 'p-alpha', name: 'Alpha', group_id: 'g-alpha', group_ids: ['g-alpha'], members: ['m1'] },
  { project_id: 'p-beta', name: 'Beta', group_id: 'g-beta', group_ids: ['g-beta'], members: [] },
];

const TASKS = [
  { task_id: 'T-1', title: 'Alpha · 第一件事', project_label: 'Alpha', group_id: 'g-alpha', status: 'ready', owner: null, attempt_no: 0, updated_at: '2026-12-27T10:00:00Z', state_changed_seq: 3 },
  { task_id: 'T-2', title: 'Beta · 第一件事', project_label: 'Beta', group_id: 'g-beta', status: 'ready', owner: null, attempt_no: 0, updated_at: '2026-12-27T10:00:00Z', state_changed_seq: 2 },
  { task_id: 'T-3', title: 'Beta · 第二件事', project_label: 'Beta', group_id: 'g-beta', status: 'ready', owner: null, attempt_no: 0, updated_at: '2026-12-27T10:01:00Z', state_changed_seq: 1 },
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/formal')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end('{}');
    return;
  }
  let file = path.join(dist, decodeURIComponent(url.pathname));
  if (url.pathname === '/' || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(dist, 'index.html');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  // 记录 Node 侧时间戳：/status 故意慢 150ms，用来看大厅请求是否与它并行。
  let statusStartedAt = 0;
  let statusFulfilledAt = 0;
  let projectsStartedAt = 0;
  const calls = [];
  await page.route('**/api/formal/**', async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname.replace('/api/formal', '');
    calls.push(pathname);
    if (pathname === '/projects') {
      if (!projectsStartedAt) projectsStartedAt = Date.now();
    }
    let payload = {};
    if (pathname === '/status') {
      if (!statusStartedAt) {
        statusStartedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 150));
        statusFulfilledAt = Date.now();
      }
      payload = STATUS;
    } else if (pathname === '/projects') {
      payload = { projects: PROJECTS };
    } else if (pathname === '/tasks') {
      payload = { tasks: TASKS };
    } else if (pathname === '/relay/overview') {
      payload = { project: null, project_note: '' };
    } else if (pathname === '/events') {
      payload = { events: [], next_seq: 0, has_more: false };
    } else if (pathname === '/messages') {
      payload = { messages: [] };
    } else if (pathname === '/availability') {
      payload = { availability: [{ harness_id: 'm1', usable: true, model: 'gpt-5.5' }] };
    } else if (pathname === '/pool') {
      payload = { upstreams: [{ name: 'openai' }], models: [], usage: { requests: 1 } };
    } else if (pathname === '/plan') {
      payload = { plans: [], draft: null };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(payload),
    });
  });

  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.locator('.project-platform-open').first().waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-platform] .project-platform-open').nth(1).waitFor({ state: 'visible' });

  // 1. 预取响应：/projects 与 /status 并行；首屏每条只请求一次。
  assert.ok(projectsStartedAt > 0, '/projects must be requested');
  assert.ok(
    projectsStartedAt < statusFulfilledAt,
    `/projects 应在 /status 返回前发出（projects=${projectsStartedAt}, statusDone=${statusFulfilledAt}）`,
  );
  for (const pathname of ['/status', '/projects', '/tasks', '/relay/overview', '/installers']) {
    assert.equal(calls.filter((item) => item === pathname).length, 1, `首屏 ${pathname} 只请求一次`);
  }
  const initialRows = page.locator('[data-platform] .project-platform-item');
  assert.equal(await initialRows.count(), 2, '两个平台项目各一行');
  const initialText = await page.locator('[data-platform]').innerText();
  assert.match(initialText, /Alpha/);
  assert.match(initialText, /1 件事/);
  assert.match(initialText, /Beta/);
  assert.match(initialText, /2 件事/);

  // 2. 打开 Alpha 后回到大厅：它只在项目历史里出现，平台列表只剩 Beta。
  await page
    .locator('.project-platform-item', { hasText: 'Alpha' })
    .locator('.project-platform-open')
    .click();
  await page.waitForSelector('#aoWorkspace:not([hidden])', { timeout: 10000 });
  await page.waitForSelector('#aoWorkspace .flat-head', { timeout: 20000 });
  await page.locator('#aoLobbyBtn').click();
  await page.waitForSelector('#aoLobby:not([hidden])');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-platform] .project-platform-open').length === 1,
    null,
    { timeout: 10000 },
  );
  const alphaCard = page.locator('[data-history] .project-card', { hasText: 'Alpha' });
  assert.equal(await alphaCard.count(), 1, 'Alpha 进入项目历史');
  const platformAfterOpen = await page.locator('[data-platform]').innerText();
  assert.doesNotMatch(platformAfterOpen, /Alpha/, '已打开的项目不再重复出现在平台列表');
  assert.match(platformAfterOpen, /Beta/);
  assert.equal(await page.locator('[data-platform] .project-platform-item').count(), 1);
  assert.equal(await page.locator('[data-platform-count]').innerText(), '1 个');
  assert.equal(await alphaCard.getAttribute('aria-current'), 'true', '当前项目卡有 aria-current');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-office.projects.v1') || '[]'));
  assert.equal(stored.find((item) => item.name === 'Alpha')?.platformProjectId, 'p-alpha');
  const openLabel = await page.locator('[data-platform] .project-platform-open').getAttribute('aria-label');
  assert.match(openLabel || '', /Beta/, '打开按钮的可访问名带项目名');

  // 3. 刷新后去重仍按平台 ID 生效。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-history] .project-card', { hasText: 'Alpha' }).waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelectorAll('[data-platform] .project-platform-open').length === 1,
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator('[data-platform] .project-platform-item').count(), 1, 'reload 后平台列表不重复');
  assert.equal(await page.locator('[data-history] .project-card[aria-current="true"]').count(), 1, 'reload 后当前项目仍有 aria-current');

  // 4. 列表重画后键盘焦点回到原按钮；取消移除确认后焦点回到「移除」。
  const focusAfterRender = await page.evaluate(() => {
    const button = document.querySelector('[data-history] .project-card .project-card-remove');
    button.focus();
    const before = button.dataset.focusKey;
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'agent-office.projects.v1',
        newValue: localStorage.getItem('agent-office.projects.v1'),
      }),
    );
    const active = document.activeElement;
    return {
      before,
      after: active ? active.dataset.focusKey || '' : '',
      isRemove: Boolean(active && active.classList.contains('project-card-remove')),
    };
  });
  assert.ok(focusAfterRender.before, '项目卡操作按钮带稳定焦点键');
  assert.equal(focusAfterRender.after, focusAfterRender.before, '重画后焦点回到同一操作按钮');
  assert.equal(focusAfterRender.isRemove, true);

  await page.locator('[data-history] .project-card .project-card-remove').click();
  const cancelState = await page.evaluate(() => ({
    key: document.activeElement?.dataset?.focusKey || '',
    text: document.activeElement?.textContent?.trim() || '',
  }));
  assert.match(cancelState.key, /:remove-cancel$/, '打开移除确认后焦点在取消按钮');
  assert.equal(cancelState.text, '取消');
  await page.locator('.project-card-confirm [data-act="cancel"]').click();
  const restoredFocus = await page.evaluate(() => ({
    isRemove: Boolean(document.activeElement && document.activeElement.classList.contains('project-card-remove')),
    key: document.activeElement?.dataset?.focusKey || '',
  }));
  assert.equal(restoredFocus.isRemove, true, '取消确认后焦点回到该卡的移除按钮');
  assert.match(restoredFocus.key, /:remove$/);

  // 5. 无平台 ID 的旧记录按唯一同名去重：两条旧记录恰好是 Alpha/Beta 时，
  //    平台列表全部隐藏，历史保留两张卡。
  await page.evaluate(() => {
    const legacy = (id, index, name) => ({
      id,
      index,
      name,
      createdAt: '2026/12/27 00:00:00',
      phase: 'scene',
      source: 'platform',
      members: [],
    });
    localStorage.setItem(
      'agent-office.projects.v1',
      JSON.stringify([legacy('legacy-alpha', '01', 'Alpha'), legacy('legacy-beta', '02', 'Beta')]),
    );
    localStorage.removeItem('agent-office.active-project.v1');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.querySelectorAll('[data-history] .project-card').length === 2,
    null,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => { const section = document.querySelector('[data-platform]'); return section && section.hidden; },
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator('[data-platform] .project-platform-item').count(), 0, '旧同名记录不再让平台项目重复显示');

  assert.deepEqual(errors, [], '页面没有脚本错误');
  console.log('verify-office-lobby-dedupe: ok');
} finally {
  await browser.close();
  server.close();
}
