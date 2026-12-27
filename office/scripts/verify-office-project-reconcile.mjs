// 本地项目历史与平台回收/删除对账（离线 mock，不连正式平台）。
//
// 断言：
//   1. 平台明确返回 active + trashed 时：回收站里的本地入口与彻底不存在的入口被移除，
//      active 保留，无平台 ID 的旧记录保留；回收站仍显示并可在找回后重新打开；
//      activeId 被移除时清掉当前选择；提示在下次成功加载时按新对账结果更新/清除；
//   2. /projects 500 / 非 2xx / 网络错误 / 畸形（缺 projects 数组 / 空响应）时：
//      A/B/C/D 全部保留，已有平台项目与回收站不丢，界面显示错误提示；
//   3. 首屏预取陈旧看起来缺项目时，先发一次新的 /projects?include_trashed=1 确认：
//      确认里出现被疑缺失项目则不删；确认失败（500/畸形/空响应/断网）也不删；
//      正常无缺失时不额外请求；
//   4. 确认期间新建或重新关联的记录即使平台 ID 缺失也不删（只删快照仍一致的候选）；
//   5. 明确的空列表（例如换到空后端）经确认后移除带平台 ID 的入口，保留无平台 ID 的 D。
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
const base = 'http://127.0.0.1:' + server.address().port;

function linked(id, index, name, platformProjectId) {
  return {
    id, index, name,
    createdAt: '2026/12/27 09:00:00',
    phase: 'scene',
    source: 'platform',
    platformProjectId,
    members: [],
    taskIds: [],
  };
}

function legacy(id, index, name) {
  return {
    id, index, name,
    createdAt: '2026/12/27 09:00:00',
    phase: 'scene',
    source: 'platform',
    members: [],
    taskIds: [],
  };
}

function platformRow(projectId, name, extra = {}) {
  return {
    project_id: projectId,
    name,
    group_id: projectId + '-g1',
    group_ids: [projectId + '-g1'],
    members: [],
    ...extra,
  };
}

function trashedRow(projectId, name) {
  return platformRow(projectId, name, { trashed_at: new Date().toISOString() });
}

const A = linked('project-001', '01', 'Alpha 项目', 'p-a');
const B = linked('project-002', '02', 'Beta 回收项目', 'p-b');
const C = linked('project-003', '03', 'Gamma 消失项目', 'p-c');
const D = legacy('project-004', '04', 'Delta 本地项目');
const A_ROW = platformRow('p-a', 'Alpha 项目');
const B_TRASH = trashedRow('p-b', 'Beta 回收项目');
const B_ROW = platformRow('p-b', 'Beta 回收项目');
const C_ROW = platformRow('p-c', 'Gamma 消失项目');
const OTHER_ROW = platformRow('p-other', 'Other 平台项目');

function fulfillJson(route, status, payload) {
  return route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

const browser = await chromium.launch({ headless: true });
try {
  async function scenario(name, options, run) {
    const { seed = [A, B, C, D], activeId = A.id, handler = null } = options || {};
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors = [];
    const requests = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(({ projects, active }) => {
      // 只在每个标签页首次加载时播种：reload 必须保留对账后写回的 localStorage。
      if (sessionStorage.getItem('__reconcile_seeded__')) return;
      sessionStorage.setItem('__reconcile_seeded__', '1');
      localStorage.setItem('agent-office.projects.v1', JSON.stringify(projects));
      if (active) localStorage.setItem('agent-office.active-project.v1', active);
      else localStorage.removeItem('agent-office.active-project.v1');
      sessionStorage.removeItem('agent-office.view.v1');
    }, { projects: seed, active: activeId });
    await page.route('**/api/formal/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname.replace('/api/formal', '');
      const method = request.method();
      requests.push({ pathname, method, url: request.url() });
      if (handler) {
        const handled = await handler({ route, request, url, pathname, method, requests, page });
        if (handled === true) return;
      }
      if (pathname === '/status') return fulfillJson(route, 200, STATUS);
      if (pathname === '/tasks') return fulfillJson(route, 200, { tasks: [] });
      if (pathname === '/projects' && method === 'GET') return fulfillJson(route, 200, { projects: [] });
      if (pathname === '/relay/overview') return fulfillJson(route, 200, { project: null, project_note: '' });
      if (pathname === '/installers') return fulfillJson(route, 200, { installers: [] });
      return fulfillJson(route, 200, {});
    });
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    try {
      await run({ page, errors, requests });
      assert.deepEqual(errors, [], name + '：页面没有脚本错误');
    } catch (error) {
      error.message = name + '：' + error.message;
      throw error;
    } finally {
      await context.close();
    }
  }

  async function waitForLobby(page) {
    await page.waitForSelector('#aoLobby:not([hidden])', { timeout: 15000 });
    await page.waitForFunction(
      () => {
        const lobby = document.querySelector('#aoLobby');
        return Boolean(lobby && !lobby.hidden && lobby.querySelector('.project-lobby') && !lobby.querySelector('.project-card-skeleton'));
      },
      null,
      { timeout: 15000 },
    );
  }

  async function storedProjects(page) {
    return page.evaluate(() => JSON.parse(localStorage.getItem('agent-office.projects.v1') || '[]'));
  }

  async function historyIds(page) {
    return page.locator('[data-history] .project-card').evaluateAll((cards) => cards.map((card) => card.dataset.projectId));
  }

  async function bannerState(page) {
    const node = page.locator('[data-lobby-error]');
    return { visible: await node.isVisible(), text: String((await node.textContent()) || '').trim() };
  }

  // ---------------- 1. 正常对账：A 保留、B(回收站)/C(已删) 移除、D 保留；找回后可重开 ----------------
  {
    let restored = false;
    let restorePosts = 0;
    await scenario('对账主流程', {
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          const rows = restored ? [A_ROW, B_ROW, OTHER_ROW] : [A_ROW, B_TRASH, OTHER_ROW];
          await fulfillJson(route, 200, { projects: rows });
          return true;
        }
        if (pathname === '/projects/p-b/restore' && method === 'POST') {
          restorePosts += 1;
          restored = true;
          await fulfillJson(route, 200, { ok: true, project_id: 'p-b' });
          return true;
        }
        return false;
      },
    }, async ({ page, requests }) => {
      await waitForLobby(page);
      const projectGets = requests.filter((item) => item.pathname === '/projects' && item.method === 'GET');
      assert.equal(projectGets.length, 2, '初始读取 + 一次确认（C 彻底缺失触发确认，不重复轰炸）');
      assert.ok(projectGets.every((item) => item.url.includes('include_trashed=1')), '两次都带 include_trashed=1');
      const stored = await storedProjects(page);
      assert.deepEqual(stored.map((project) => project.id), [A.id, D.id], '本地只保留 A 和 D，顺序不变');
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), A.id, 'active 仍指向保留的 A');
      assert.deepEqual(await historyIds(page), [A.id, D.id], '历史卡片只画 A 与 D');
      assert.equal(await page.locator('[data-history] .project-card[aria-current="true"]').getAttribute('data-project-id'), A.id, 'A 仍是当前项目');
      assert.equal(await page.locator('[data-empty]').isVisible(), false, '仍有 D，页面不空');
      const platformText = await page.locator('[data-platform]').innerText();
      assert.ok(platformText.includes('Other 平台项目'), '平台列表保留其他项目');
      assert.ok(!platformText.includes('Alpha 项目'), '已在本地历史的 A 不重复列在平台列表');
      assert.ok(!platformText.includes('Beta 回收项目'), '回收站里的 B 不出现在平台活动列表');
      const trashText = await page.locator('.project-trash').innerText();
      assert.ok(trashText.includes('回收站（1 个，一周内可找回）'), '回收站标题仍显示 1 个');
      assert.ok(trashText.includes('Beta 回收项目'), '回收站仍显示 B');
      const notice1 = await bannerState(page);
      assert.equal(notice1.visible, true, '移除提示可见');
      assert.ok(notice1.text.includes('已移除 2 个平台上已不存在的项目入口'), '提示说明移除了 2 个入口：' + notice1.text);

      // 刷新后本地历史已持久化；下一次成功加载没有新的移除，提示按新结果清除。
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForLobby(page);
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, D.id], '刷新后本地仍是 A、D');
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), A.id, '刷新后 active 仍是 A');
      assert.deepEqual(await historyIds(page), [A.id, D.id]);
      assert.ok((await page.locator('.project-trash').innerText()).includes('Beta 回收项目'), '刷新后回收站仍显示 B');
      const notice2 = await bannerState(page);
      assert.equal(notice2.visible, false, '刷新成功且无新移除后提示清除');
      assert.equal(requests.filter((item) => item.pathname === '/projects' && item.method === 'GET').length, 3, '刷新只额外发一次 /projects（没有缺失就不确认）');

      // 收回站找回 B：本地历史不被自动写入，B 回到「平台上已有的项目」并可重新打开。
      await page.locator('.project-trash li button').click();
      await page.waitForFunction(() => !document.querySelector('.project-trash li'), null, { timeout: 15000 });
      await page.waitForFunction(() => (document.querySelector('[data-platform]')?.innerText || '').includes('Beta 回收项目'), null, { timeout: 15000 });
      assert.equal(restorePosts, 1, '找回走平台 restore');
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, D.id], '找回不自动塞回本地历史');
      const platformAfterRestore = await page.locator('[data-platform]').innerText();
      assert.ok(platformAfterRestore.includes('Beta 回收项目'), '找回后 B 出现在「平台上已有的项目」');
      assert.ok(!platformAfterRestore.includes('Alpha 项目'), 'A 仍在本地历史，平台列表不重复');
      assert.equal((await bannerState(page)).visible, false, '找回后的成功加载清除提示');
      await page.locator('[data-platform] .project-platform-item', { hasText: 'Beta 回收项目' }).locator('.project-platform-open').click();
      await page.waitForSelector('#aoWorkspace:not([hidden])', { timeout: 15000 });
      await page.waitForSelector('#aoWorkspace .flat-head', { timeout: 20000 });
      const reopened = await storedProjects(page);
      assert.ok(reopened.some((project) => project.platformProjectId === 'p-b'), '找回后的 B 可重新打开并进入本地历史');
    });
  }

  // ---------------- 2. 初始 /projects 500：全部保留、错误提示、无确认请求 ----------------
  await scenario('初始 500 保留全部本地记录', {
    activeId: C.id,
    handler: async ({ route, pathname, method }) => {
      if (pathname === '/projects' && method === 'GET') {
        await fulfillJson(route, 500, { error: { message: 'boom' } });
        return true;
      }
      return false;
    },
  }, async ({ page, requests }) => {
    await waitForLobby(page);
    assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, B.id, C.id, D.id], 'A/B/C/D 全部保留');
    assert.deepEqual(await historyIds(page), [A.id, B.id, C.id, D.id], '四张历史卡都还在');
    assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), C.id, '失败时 active 不清');
    assert.equal(await page.locator('[data-history] .project-card[aria-current="true"]').getAttribute('data-project-id'), C.id);
    const state = await bannerState(page);
    assert.equal(state.visible, true, '错误提示可见');
    assert.ok(state.text.includes('平台项目读取失败：HTTP 500'), '提示读取失败原因：' + state.text);
    assert.ok(!state.text.includes('已移除'), '失败不显示移除提示');
    assert.equal(requests.filter((item) => item.pathname === '/projects').length, 1, '失败不触发确认请求');
  });

  // ---------------- 2b. 已有平台数据时刷新失败：本地与平台/回收站都保留，恢复后清错 ----------------
  {
    let mode = 'ok';
    await scenario('刷新失败保留已有平台数据', {
      seed: [A, D],
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          if (mode === 'ok') await fulfillJson(route, 200, { projects: [A_ROW, OTHER_ROW, B_TRASH] });
          else if (mode === '500') await fulfillJson(route, 500, { error: { message: 'boom' } });
          else await fulfillJson(route, 200, {});
          return true;
        }
        return false;
      },
    }, async ({ page, requests }) => {
      await waitForLobby(page);
      assert.ok((await page.locator('[data-platform]').innerText()).includes('Other 平台项目'));
      assert.ok((await page.locator('.project-trash').innerText()).includes('Beta 回收项目'));
      assert.equal((await bannerState(page)).visible, false, '正常加载无错误');

      mode = '500';
      await page.locator('#aoRefreshBtn').click();
      await page.waitForFunction(() => (document.querySelector('[data-lobby-error]')?.textContent || '').includes('HTTP 500'), null, { timeout: 15000 });
      await page.waitForFunction(() => !document.querySelector('#aoRefreshBtn')?.disabled, null, { timeout: 15000 });
      await page.waitForFunction(() => !document.querySelector('.project-card-skeleton'), null, { timeout: 15000 });
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, D.id], '刷新 500 后本地 A/D 保留');
      assert.deepEqual(await historyIds(page), [A.id, D.id]);
      assert.ok((await page.locator('[data-platform]').innerText()).includes('Other 平台项目'), '刷新 500 后已有平台项目不丢');
      assert.ok((await page.locator('.project-trash').innerText()).includes('Beta 回收项目'), '刷新 500 后回收站不丢');
      let state = await bannerState(page);
      assert.equal(state.visible, true);
      assert.ok(state.text.includes('平台项目读取失败：HTTP 500'), '错误提示保留：' + state.text);

      mode = 'malformed';
      await page.locator('#aoRefreshBtn').click();
      await page.waitForFunction(() => (document.querySelector('[data-lobby-error]')?.textContent || '').includes('projects 数组'), null, { timeout: 15000 });
      await page.waitForFunction(() => !document.querySelector('#aoRefreshBtn')?.disabled, null, { timeout: 15000 });
      await page.waitForFunction(() => !document.querySelector('.project-card-skeleton'), null, { timeout: 15000 });
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, D.id], '畸形刷新后本地 A/D 保留');
      assert.ok((await page.locator('[data-platform]').innerText()).includes('Other 平台项目'), '畸形刷新后已有平台项目不丢');
      assert.ok((await page.locator('.project-trash').innerText()).includes('Beta 回收项目'), '畸形刷新后回收站不丢');
      state = await bannerState(page);
      assert.equal(state.visible, true);
      assert.ok(state.text.includes('平台项目读取失败'), '畸形响应显示错误提示：' + state.text);
      assert.equal(requests.filter((item) => item.pathname === '/projects' && item.method === 'GET').length, 3, '初始 + 两次失败刷新，各一次且不确认');

      mode = 'ok';
      await page.locator('#aoRefreshBtn').click();
      await page.waitForFunction(() => {
        const node = document.querySelector('[data-lobby-error]');
        return Boolean(node && node.hidden && !node.textContent.trim());
      }, null, { timeout: 15000 });
      await page.waitForFunction(() => !document.querySelector('#aoRefreshBtn')?.disabled, null, { timeout: 15000 });
      assert.equal((await bannerState(page)).visible, false, '恢复成功后错误提示清除');
      assert.ok((await page.locator('[data-platform]').innerText()).includes('Other 平台项目'));
      assert.ok((await page.locator('.project-trash').innerText()).includes('Beta 回收项目'));
    });
  }

  // ---------------- 3. 预取陈旧竞态：确认请求包含被疑缺失项目时不删除 ----------------
  {
    let projectGets = 0;
    await scenario('确认请求包含被疑缺失项目时不删', {
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          projectGets += 1;
          if (projectGets === 1) await fulfillJson(route, 200, { projects: [A_ROW, OTHER_ROW, B_TRASH] });
          else await fulfillJson(route, 200, { projects: [A_ROW, B_ROW, C_ROW, OTHER_ROW] });
          return true;
        }
        return false;
      },
    }, async ({ page }) => {
      await waitForLobby(page);
      assert.equal(projectGets, 2, '预取缺失 C，触发一次确认');
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, B.id, C.id, D.id], '确认里出现 C/B 后不删除任何本地记录');
      assert.deepEqual(await historyIds(page), [A.id, B.id, C.id, D.id]);
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), A.id);
      const state = await bannerState(page);
      assert.equal(state.visible, false, '没有移除也没有错误，不显示提示');
      assert.equal(await page.locator('.project-trash li').count(), 0, '按确认列表 B 已不在回收站');
      const platformText = await page.locator('[data-platform]').innerText();
      assert.ok(platformText.includes('Other 平台项目'));
      assert.ok(!platformText.includes('Beta 回收项目'), 'B 已在本地历史，不重复列出');
      assert.ok(!platformText.includes('Gamma 消失项目'), 'C 已在本地历史，不重复列出');
    });
  }

  // ---------------- 4. 确认请求失败（500/畸形/空响应/断网）：不移除 ----------------
  for (const [label, confirmBehavior] of [
    ['HTTP 500', (route) => fulfillJson(route, 500, { error: { message: 'boom' } })],
    ['畸形缺 projects', (route) => fulfillJson(route, 200, {})],
    ['空响应体', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '' })],
    ['网络中断', (route) => route.abort('failed')],
  ]) {
    let projectGets = 0;
    await scenario('确认失败 ' + label, {
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          projectGets += 1;
          if (projectGets === 1) await fulfillJson(route, 200, { projects: [A_ROW, OTHER_ROW, B_TRASH] });
          else await confirmBehavior(route);
          return true;
        }
        return false;
      },
    }, async ({ page }) => {
      await waitForLobby(page);
      assert.equal(projectGets, 2, '首屏缺失 C 触发一次确认');
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, B.id, C.id, D.id], '确认失败时不删任何本地记录');
      assert.deepEqual(await historyIds(page), [A.id, B.id, C.id, D.id]);
      const state = await bannerState(page);
      assert.equal(state.visible, true, '确认失败显示错误');
      assert.ok(state.text.includes('平台项目读取失败'), '错误提示：' + state.text);
      assert.ok(state.text.includes('确认'), '错误说明是确认读取失败：' + state.text);
      assert.ok(!state.text.includes('已移除'), '确认失败不显示移除提示');
      assert.equal(await page.locator('[data-platform]').isVisible(), false, '确认失败时原平台列表（初始为空）保持原样');
      assert.equal(await page.locator('.project-trash li').count(), 0, '确认失败时不展示未确认的初始回收站列表');
    });
  }

  // ---------------- 5. 非法 / 空响应不误删 ----------------
  const invalidCases = [
    ['空响应体', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '' })],
    ['非 JSON', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html>oops</html>' })],
    ['缺 projects 数组', (route) => fulfillJson(route, 200, {})],
    ['projects 为 null', (route) => fulfillJson(route, 200, { projects: null })],
    ['projects 为字符串', (route) => fulfillJson(route, 200, { projects: 'nope' })],
    ['顶层是数组', (route) => fulfillJson(route, 200, [A_ROW])],
    ['projects 混入非法行', (route) => fulfillJson(route, 200, { projects: [A_ROW, null] })],
    ['网络中断', (route) => route.abort('failed')],
  ];
  for (const [label, respond] of invalidCases) {
    await scenario('非法响应 ' + label, {
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          await respond(route);
          return true;
        }
        return false;
      },
    }, async ({ page, requests }) => {
      await waitForLobby(page);
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [A.id, B.id, C.id, D.id], 'A/B/C/D 全部保留');
      assert.deepEqual(await historyIds(page), [A.id, B.id, C.id, D.id]);
      const state = await bannerState(page);
      assert.equal(state.visible, true, '非法响应显示错误提示');
      assert.ok(state.text.includes('平台项目读取失败'), '错误提示：' + state.text);
      assert.ok(!state.text.includes('已移除'), '非法响应不显示移除提示');
      assert.equal(await page.locator('[data-platform]').isVisible(), false, '非法响应不当成空平台列表');
      assert.equal(requests.filter((item) => item.pathname === '/projects').length, 1, '非法响应不触发确认请求');
    });
  }

  // ---------------- 6. 确认期间新建/重新关联：只删快照仍一致的候选 ----------------
  {
    const E = linked('project-005', '05', 'Epsilon 待删项目', 'p-e');
    let projectGets = 0;
    let releaseConfirm;
    const confirmGate = new Promise((resolve) => { releaseConfirm = resolve; });
    let confirmStartedResolve;
    const confirmStarted = new Promise((resolve) => { confirmStartedResolve = resolve; });
    await scenario('候选快照竞态', {
      seed: [A, C, E, D],
      activeId: A.id,
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          projectGets += 1;
          if (projectGets === 1) {
            await fulfillJson(route, 200, { projects: [A_ROW] });
            return true;
          }
          confirmStartedResolve();
          await confirmGate;
          await fulfillJson(route, 200, { projects: [A_ROW] });
          return true;
        }
        return false;
      },
    }, async ({ page }) => {
      await Promise.race([
        confirmStarted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('确认请求没有发出')), 15000)),
      ]);
      await page.waitForSelector('#aoLobby .project-lobby', { timeout: 15000 });
      await page.evaluate(() => {
        const key = 'agent-office.projects.v1';
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        const relinked = list.find((item) => item.id === 'project-003');
        if (relinked) relinked.platformProjectId = 'p-c-new';
        list.push({
          id: 'platform-009',
          index: '09',
          name: '新建加入的项目',
          createdAt: '2026/12/27 09:00:00',
          phase: 'scene',
          source: 'platform',
          platformProjectId: 'p-n',
          members: [],
          taskIds: [],
        });
        const raw = JSON.stringify(list);
        localStorage.setItem(key, raw);
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: raw }));
      });
      releaseConfirm();
      await waitForLobby(page);
      assert.equal(projectGets, 2, '只确认一次');
      const stored = await storedProjects(page);
      assert.deepEqual(stored.map((project) => project.id), [A.id, C.id, D.id, 'platform-009'], 'E 仍缺失被移除；改绑的 C 与新建记录保留');
      assert.equal(stored.find((project) => project.id === C.id).platformProjectId, 'p-c-new', '重新关联后的平台 ID 保留');
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), A.id);
      const state = await bannerState(page);
      assert.equal(state.visible, true);
      assert.ok(state.text.includes('已移除 1 个平台上已不存在的项目入口'), '只移除快照内仍一致的 E：' + state.text);
    });
  }

  // ---------------- 7. 仅在回收站：移除本地活动入口、清 active、不额外确认；回收站仍显示 ----------------
  {
    let projectGets = 0;
    await scenario('回收站项目移除本地活动入口', {
      seed: [B, D],
      activeId: B.id,
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          projectGets += 1;
          await fulfillJson(route, 200, { projects: [A_ROW, B_TRASH, OTHER_ROW] });
          return true;
        }
        return false;
      },
    }, async ({ page }) => {
      await waitForLobby(page);
      assert.equal(projectGets, 1, '仅在回收站不是“缺失”，不额外发确认请求');
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [D.id], 'B 移除，无平台 ID 的 D 保留');
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), null, '被移除的 active B 清空并持久化');
      assert.deepEqual(await historyIds(page), [D.id]);
      assert.equal(await page.locator('[data-history] .project-card[aria-current="true"]').count(), 0);
      assert.equal(await page.locator('[data-empty]').isVisible(), false, '仍有 D，页面不空');
      assert.ok((await page.locator('.project-trash').innerText()).includes('Beta 回收项目'), '回收站仍显示 B');
      const platformText = await page.locator('[data-platform]').innerText();
      assert.ok(platformText.includes('Other 平台项目'));
      assert.ok(platformText.includes('Alpha 项目'), 'A 不在本地历史，保留在平台列表');
      const state = await bannerState(page);
      assert.equal(state.visible, true);
      assert.ok(state.text.includes('已移除 1 个平台上已不存在的项目入口'), '提示移除了 1 个入口：' + state.text);
    });
  }

  // ---------------- 8. 明确的空列表（换到空后端）：确认后移除带平台 ID 的入口并清 active ----------------
  {
    let projectGets = 0;
    await scenario('明确的空平台列表', {
      handler: async ({ route, pathname, method }) => {
        if (pathname === '/projects' && method === 'GET') {
          projectGets += 1;
          await fulfillJson(route, 200, { projects: [] });
          return true;
        }
        return false;
      },
    }, async ({ page }) => {
      await waitForLobby(page);
      assert.equal(projectGets, 2, '初始缺失全部带平台 ID 的记录，确认一次');
      assert.deepEqual((await storedProjects(page)).map((project) => project.id), [D.id], 'A/B/C 移除，D 保留');
      assert.equal(await page.evaluate(() => localStorage.getItem('agent-office.active-project.v1')), null, '被移除的 active 清空并持久化');
      assert.deepEqual(await historyIds(page), [D.id]);
      assert.equal(await page.locator('[data-history] .project-card[aria-current="true"]').count(), 0);
      assert.equal(await page.locator('[data-empty]').isVisible(), false, '仍有 D，页面不空');
      assert.equal(await page.locator('[data-platform]').isVisible(), false);
      assert.equal(await page.locator('.project-trash li').count(), 0);
      const state = await bannerState(page);
      assert.equal(state.visible, true);
      assert.ok(state.text.includes('已移除 3 个平台上已不存在的项目入口'), '提示移除了 3 个入口：' + state.text);
    });
  }

  console.log('verify-office-project-reconcile: ok');
} finally {
  await browser.close();
  server.close();
}
