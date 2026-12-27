// 切项目后不读旧状态：视图恢复 + 旧项目申请不残留。
//
// 断言：
//   1. A 项目把筛选切到「待领取」后切到 B：B 用自己存下来的视图（执行中/排序），
//      不继承 A 的筛选；A 的桶仍保持 A 的选择，不被 B 的写入覆盖；
//   2. A 项目有待批的建项目申请，切到 B 后 B 的申请读取失败：B 不保留 A 的旧
//      rows，也不显示「保留 1 条旧数据」/ A 的申请卡片。
//
// 自带静态服务器 + 拦截全部 /api/formal/*（按 X-Office-Group 分支），不连平台。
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

const PROJECT_A = {
  id: 'p-a',
  index: '01',
  name: '项目 A',
  createdAt: '2026/12/15 10:00:00',
  phase: 'scene',
  source: 'platform',
  members: ['m1'],
  taskIds: ['T-A'],
  platformGroupId: 'group-a',
};
const PROJECT_B = {
  id: 'p-b',
  index: '02',
  name: '项目 B',
  createdAt: '2026/12/15 10:05:00',
  phase: 'scene',
  source: 'platform',
  members: ['m1'],
  taskIds: ['T-B'],
  platformGroupId: 'group-b',
};

const at = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();

const TASKS = {
  'group-a': [
    {
      task_id: 'T-A',
      title: '项目 A · 任务甲',
      project_label: '项目 A',
      group_id: 'group-a',
      status: 'in_progress',
      owner: 'm1',
      attempt_no: 1,
      updated_at: at(-5),
      assigned_harness_ids: ['m1'],
      state_changed_seq: 3,
    },
  ],
  'group-b': [
    {
      task_id: 'T-B',
      title: '项目 B · 任务乙',
      project_label: '项目 B',
      group_id: 'group-b',
      status: 'in_progress',
      owner: 'm1',
      attempt_no: 1,
      updated_at: at(-4),
      assigned_harness_ids: ['m1'],
      state_changed_seq: 4,
    },
  ],
};

const PROJECT_REQUEST_A = {
  request_id: 'PCR-a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
  project_id: 'P-request-a',
  project_name: 'A 项目的申请',
  group_id: 'G-request-a',
  group_name: 'A 申请群',
  status: 'pending',
  requested_by_type: 'human',
  requested_by_id: 'alice',
  purpose: '验证旧数据不串到 B',
  scope: '只做测试',
  expected_output: '一个验证结果',
  decision_reason: '',
  created_at: at(-30),
};

function statusFor(group) {
  return {
    configured: true,
    connected: true,
    project_id: 'P-1',
    group_id: group || 'group-a',
    operator: 'office-operator',
    operator_type: 'human',
    admin: { configured: true, identity: 'admin-window', error: null },
    applicant: { configured: true, identity: null, error: null },
    project_members: ['m1'],
    harnesses: [
      { harness_id: 'm1', name: '成员一', status: 'online', capabilities: ['coding'], credential_count: 1 },
      { harness_id: 'admin-window', name: '管理员窗口', status: 'online', capabilities: ['coding'], credential_count: 1 },
    ],
    base_adapters: [],
  };
}

function payloadFor(pathname, group, method) {
  if (pathname === '/status') return [200, statusFor(group)];
  if (pathname === '/tasks') {
    const tasks = group ? TASKS[group] || [] : [...TASKS['group-a'], ...TASKS['group-b']];
    return [200, { tasks }];
  }
  if (pathname === '/events') return [200, { events: [], next_seq: 0, has_more: false }];
  if (pathname === '/messages') return [200, { messages: [] }];
  if (pathname === '/availability') return [200, { availability: [] }];
  if (pathname === '/pool') return [200, { upstreams: [], models: [], usage: { requests: 0 } }];
  if (pathname === '/plan') return [200, { plans: [], draft: null }];
  if (pathname === '/roster') return [200, { members: [] }];
  if (pathname === '/assistant/live') return [200, { group_id: group || 'group-a', live: null }];
  if (pathname === '/assistant/runs') return [200, { runs: [] }];
  if (pathname === '/allocation/rounds') return [200, { rounds: [] }];
  if (pathname === '/user-keys') return [200, { keys: [], pending: null }];
  if (pathname === '/ledger/books') return [200, { group_id: group || 'group-a', books: [] }];
  if (pathname === '/project-creation-requests') {
    if (group === 'group-b') {
      return [500, { error: { code: 'boom', message: 'B 读取申请失败（测试注入）' } }];
    }
    return [200, { requests: [PROJECT_REQUEST_A] }];
  }
  if (pathname === '/agent/project-creation-requests') return [200, { requests: [] }];
  if (pathname === '/installers') return [200, { installers: [] }];
  if (pathname === '/relay/overview') return [200, { project: null }];
  if (pathname === '/projects') return [200, { projects: [] }];
  if (pathname === '/wording/translate') return [200, { texts: [] }];
  if (pathname === '/outputs') {
    if (group === 'group-b') {
      return [500, { error: { code: 'boom', message: 'B 读取输出失败（测试注入）' } }];
    }
    return [
      200,
      {
        group_id: group || 'group-a',
        outputs: [
          {
            task_id: 'T-A',
            title: '项目 A · 任务甲',
            status: 'merged',
            owner: 'm1',
            updated_at: at(-5),
            attempt_total: 1,
            attempts: [
              {
                attempt_no: 1,
                attempt_id: 'T-A.a1',
                attempt_status: 'verifying',
                harness_id: 'm1',
                stdout: 'A 项目旧输出',
                stderr: '',
              },
            ],
          },
        ],
      },
    ];
  }
  return [200, {}];
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/formal')) {
    const headers = req.headers || {};
    const [status, payload] = payloadFor(
      url.pathname.replace('/api/formal', ''),
      String(headers['x-office-group'] || ''),
      req.method,
    );
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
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

async function openPage(browser, { viewState = null, activeProject = null, routeHook = null } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/formal/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const group = String(request.headers()['x-office-group'] || '');
    if (routeHook) await routeHook({ url, group, method: request.method() });
    const [status, payload] = payloadFor(
      url.pathname.replace('/api/formal', ''),
      group,
      request.method(),
    );
    await route.fulfill({
      status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(payload),
    });
  });
  await page.addInitScript(
    ({ projects, view, active }) => {
      localStorage.setItem('agent-office.projects.v1', JSON.stringify(projects));
      if (active) localStorage.setItem('agent-office.active-project.v1', active);
      else localStorage.removeItem('agent-office.active-project.v1');
      sessionStorage.clear();
      if (view) {
        sessionStorage.setItem('agent-office.view.v1', JSON.stringify(view));
      }
    },
    { projects: [PROJECT_A, PROJECT_B], view: viewState, active: activeProject },
  );
  await page.goto(base);
  return { context, page, errors };
}

async function openCard(page, name) {
  const card = page.locator('.project-card', { hasText: name }).first();
  await card.waitFor({ state: 'visible', timeout: 20000 });
  await card.locator('.project-card-open').click();
}

async function backToLobby(page) {
  await page.locator('#aoLobbyBtn').click();
  await page.locator('.project-card', { hasText: PROJECT_B.name }).waitFor({ state: 'visible', timeout: 20000 });
}

const browser = await chromium.launch({ headless: true });
try {
  // ---------------- 1. 切项目恢复新项目自己的视图，不覆盖它的桶 ----------------
  {
    const { context, page, errors } = await openPage(browser, {
      viewState: {
        __scopes: {
          'p-b': { filter: 'active', sort: 'title', groupBy: 'time', pageSize: 50 },
        },
      },
    });
    try {
      await openCard(page, PROJECT_A.name);
      await page.waitForSelector('#aoWorkspace[data-flat-state="ready"]', { timeout: 20000 });
      await page.locator('#aoWorkspace .flat-filters button', { hasText: '待领取' }).click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('#aoWorkspace .flat-filters button')].find(
            (button) => button.getAttribute('aria-pressed') === 'true',
          )?.textContent === '待领取',
        null,
        { timeout: 10000 },
      );
      const scopeA = await page.evaluate(() => {
        const parsed = JSON.parse(sessionStorage.getItem('agent-office.view.v1') || '{}');
        return parsed.__scopes?.['p-a'] || null;
      });
      assert.equal(scopeA?.filter, 'waiting', 'A 的筛选落进 A 自己的桶');

      await backToLobby(page);
      await openCard(page, PROJECT_B.name);
      await page.waitForFunction(
        () => String(document.querySelector('#aoScope')?.textContent || '').includes('项目 B'),
        null,
        { timeout: 20000 },
      );
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('#aoWorkspace .flat-filters button')].find(
            (button) => button.getAttribute('aria-pressed') === 'true',
          )?.textContent === '执行中',
        null,
        { timeout: 20000 },
      );

      const view = await page.evaluate(() => {
        const parsed = JSON.parse(sessionStorage.getItem('agent-office.view.v1') || '{}');
        return {
          a: parsed.__scopes?.['p-a'] || null,
          b: parsed.__scopes?.['p-b'] || null,
          sort: document.querySelector('#flatSort')?.value || null,
        };
      });
      assert.equal(view.b?.filter, 'active', 'B 保持自己的筛选，不被 A 的「待领取」覆盖');
      assert.equal(view.b?.groupBy, 'time', 'B 的分组方式被恢复');
      assert.equal(view.b?.pageSize, 50, 'B 的每页条数被恢复');
      assert.equal(view.sort, 'title', 'B 的排序被恢复');
      assert.equal(view.a?.filter, 'waiting', 'A 的桶没有被 B 的写入冲掉');
      assert.deepEqual(errors, [], '页面没有报错');
    } finally {
      await context.close();
    }
  }

  // ---------------- 2. 切项目后旧项目的建项目申请不残留 ----------------
  {
    const { context, page, errors } = await openPage(browser);
    try {
      await openCard(page, PROJECT_A.name);
      const summary = page.locator('#aoWorkspace .flat-project-requests-summary');
      await summary.waitFor({ state: 'visible', timeout: 20000 });
      assert.match(await summary.innerText(), /1 待批/, 'A 项目显示自己的 1 条待批申请');

      await backToLobby(page);
      await openCard(page, PROJECT_B.name);
      await page.waitForFunction(
        () => String(document.querySelector('#aoScope')?.textContent || '').includes('项目 B'),
        null,
        { timeout: 20000 },
      );
      await page.waitForFunction(
        () => document.querySelector('#aoWorkspace')?.innerText.includes('任务乙'),
        null,
        { timeout: 20000 },
      );
      await page.waitForTimeout(400);

      assert.equal(
        await page.locator('#aoWorkspace .flat-project-requests-summary').count(),
        0,
        'B 的申请读取失败时不应继续显示 A 的待批卡片',
      );
      const rail = await page.locator('#aoWorkspace .flat-rail').innerText();
      assert.ok(!rail.includes('A 项目的申请'), 'A 的申请不能出现在 B 项目里');
      assert.ok(!rail.includes('保留 1 条旧数据'), 'B 不应声称保留了旧数据');
      assert.ok(!rail.includes('1 待批'), 'B 不应显示 A 的待批计数');
      assert.deepEqual(errors, [], '页面没有报错');
    } finally {
      await context.close();
    }
  }

  // ---------------- 3. outputs 独立页：换项目后读失败不显示旧项目输出 ----------------
  {
    const { context, page, errors } = await openPage(browser, { activeProject: PROJECT_A.id });
    try {
      await page.goto(`${base}/outputs.html`);
      await page.waitForFunction(
        () => document.querySelector('#outputsApp')?.innerText.includes('A 项目旧输出'),
        null,
        { timeout: 20000 },
      );
      assert.match(
        await page.locator('.outputs-scope').innerText(),
        /项目 A/,
        '输出页标题是 A 项目',
      );
      // 另一个标签页切到 B 项目：本页刷新时读到的是 B 的群
      await page.evaluate((id) => {
        localStorage.setItem('agent-office.active-project.v1', id);
      }, PROJECT_B.id);
      await page.locator('#outputsRefresh').click();
      await page.waitForSelector('.outputs-error', { timeout: 20000 });
      const body = await page.locator('#outputsApp').innerText();
      assert.match(body, /读不到：/, '读失败要说出来');
      assert.match(await page.locator('.outputs-scope').innerText(), /项目 B/, '标题已换成 B 项目');
      assert.ok(!body.includes('A 项目旧输出'), 'B 项目标题下不能继续显示 A 项目的输出');
      assert.equal(await page.locator('.outputs-words').count(), 0, '旧输出已清掉');
      assert.deepEqual(errors, [], '页面没有报错');
    } finally {
      await context.close();
    }
  }

  // ---------------- 4. 切项目时旧刷新还在途：B 不能等 15 秒定时器 ----------------
  {
    let holdTasks = true;
    let releaseA;
    let aTasksStarted;
    const gateA = new Promise((resolve) => { releaseA = resolve; });
    const aTasksSeen = new Promise((resolve) => { aTasksStarted = resolve; });
    const { context, page, errors } = await openPage(browser, {
      routeHook: async ({ url, group }) => {
        if (holdTasks && url.pathname.endsWith('/tasks') && group === 'group-a') {
          aTasksStarted();
          await gateA;
        }
      },
    });
    try {
      await openCard(page, PROJECT_A.name);
      await Promise.race([
        aTasksSeen,
        new Promise((_, reject) => setTimeout(() => reject(new Error('A 的 /tasks 请求没有发出')), 15000)),
      ]);
      await backToLobby(page);
      await openCard(page, PROJECT_B.name);
      await page.waitForFunction(
        () => String(document.querySelector('#aoScope')?.textContent || '').includes('项目 B'),
        null,
        { timeout: 10000 },
      );
      // A 的刷新还压在 /tasks 上时，B 已经打开。放行 A 后，B 必须很快拿到自己的任务，
      // 而不是把 A 的在途 Promise 当成 B 的刷新、等到下一个 15 秒轮询。
      holdTasks = false;
      releaseA();
      await page.waitForFunction(
        () => document.querySelector('#aoWorkspace')?.innerText.includes('任务乙'),
        null,
        { timeout: 5000 },
      );
      const workspaceText = await page.locator('#aoWorkspace').innerText();
      assert.ok(!workspaceText.includes('任务甲'), 'B 项目里不能出现 A 的任务');
      assert.deepEqual(errors, [], '页面没有报错');
    } finally {
      releaseA();
      await context.close();
    }
  }

  console.log('verify-office-project-switch-state: ok');
} finally {
  await browser.close();
  server.close();
}
