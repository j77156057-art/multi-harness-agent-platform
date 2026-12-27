// 「运行观测」页的冒烟：真实渲染 + 交互 + 对比度 + 窄屏不溢出。
// 自带静态服务器与 mock API，不连平台；空数据与局部失败也各跑一遍。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../dist');
assert.ok(fs.existsSync(path.join(dist, 'index.html')), '先构建：npm run build');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/formal')) { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end('{}'); return; }
  let file = path.join(dist, decodeURIComponent(url.pathname));
  if (url.pathname === '/' || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60000).toISOString();

function fixtureData() {
  const status = {
    configured: true, connected: true, project_id: 'obs-demo', group_id: 'obs-group-1', operator: 'office-operator',
    admin: { configured: true, identity: 'codex-admin', error: null },
    project_members: ['codex-admin', 'claude-dev', 'qoder-review', 'opencode-helper'],
    harnesses: [
      { harness_id: 'codex-admin', name: 'Codex · 管理员', provider: 'openai', status: 'online', credential_count: 1, capabilities: ['coding'], running_tasks: 0, is_admin: true, registration_version: 'reg-1', capabilities_json: '["coding"]' },
      { harness_id: 'claude-dev', name: 'Claude · 实现', provider: 'anthropic', status: 'online', credential_count: 1, capabilities: ['coding'], running_tasks: 1, registration_version: 'reg-1', capabilities_json: '["coding"]' },
      { harness_id: 'qoder-review', name: 'Qoder · 评审', provider: 'qoder', status: 'online', credential_count: 1, capabilities: ['coding'], running_tasks: 0, registration_version: 'reg-1', capabilities_json: '["coding"]' },
      { harness_id: 'opencode-helper', name: 'OpenCode · 协助', provider: 'opencode', status: 'offline', credential_count: 1, capabilities: ['coding'], running_tasks: 0, registration_version: 'reg-1', capabilities_json: '["coding"]' },
    ],
    base_adapters: [],
  };
  const roster = {
    group_id: 'obs-group-1', member_count: 4, live_count: 3, admin_harness_ids: ['codex-admin'],
    members: [
      { harness_id: 'codex-admin', name: 'Codex · 管理员', provider: 'openai', is_admin: true, live: true, running_tasks: 0, current_task: null, last_task_status: 'merged', last_task_title: 'T-101' },
      { harness_id: 'claude-dev', name: 'Claude · 实现', provider: 'anthropic', is_admin: false, live: true, running_tasks: 1, current_task: { task_id: 'T-102', title: '运行观测 · 任务二：补齐协作时间线', status: 'in_progress' }, last_task_status: 'in_progress', last_task_title: '运行观测 · 任务二：补齐协作时间线' },
      { harness_id: 'qoder-review', name: 'Qoder · 评审', provider: 'qoder', is_admin: false, live: true, running_tasks: 0, current_task: null, last_task_status: 'awaiting_review', last_task_title: '运行观测 · 任务三：评审与返工' },
      { harness_id: 'opencode-helper', name: 'OpenCode · 协助', provider: 'opencode', is_admin: false, live: false, running_tasks: 0, current_task: null, last_task_status: 'abandoned', last_task_title: '运行观测 · 任务七：退出的尝试' },
    ],
  };
  const taskSpecs = [
    ['T-101', '运行观测 · 任务一：接入 Token 时间线', 'merged', 'claude-dev', ['claude-dev'], 250],
    ['T-102', '运行观测 · 任务二：补齐协作时间线', 'in_progress', 'claude-dev', ['claude-dev'], 118],
    ['T-103', '运行观测 · 任务三：评审与返工', 'awaiting_review', 'qoder-review', ['qoder-review'], 150],
    ['T-104', '运行观测 · 任务四：调整阶段耗时口径', 'changes_requested', 'opencode-helper', ['opencode-helper'], 76],
    ['T-105', '运行观测 · 任务五：等待领取', 'ready', null, ['qoder-review'], 30],
    ['T-106', '运行观测 · 任务六：压测窄屏布局', 'merged', 'claude-dev', ['claude-dev', 'qoder-review'], 365],
    ['T-107', '运行观测 · 任务七：退出的尝试', 'abandoned', 'opencode-helper', ['opencode-helper'], 440],
    ['T-108', '运行观测 · 任务八：等待群主拍板', 'escalated', 'claude-dev', ['claude-dev'], 55],
  ];
  const tasks = taskSpecs.map(([id, title, taskStatus, owner, assigned, minutes]) => ({
    task_id: id, title, project_label: '观测演示', group_id: 'obs-group-1', status: taskStatus, owner,
    assigned_harness_ids: assigned, attempt_id: id + '.a1', attempt_no: id === 'T-104' ? 2 : 1, max_attempts: 3,
    created_at: at(minutes + 20), updated_at: at(minutes), state_changed_seq: 1,
  }));
  for (let index = 0; index < 6; index += 1) {
    const id = `T-${109 + index}`;
    tasks.push({
      task_id: id, title: `运行观测 · 待领取任务 ${index + 1}`, project_label: '观测演示', group_id: 'obs-group-1',
      status: 'ready', owner: null, assigned_harness_ids: [], attempt_id: `${id}.a1`, attempt_no: 0, max_attempts: 3,
      created_at: at(520 + index * 5), updated_at: at(480 + index * 5), state_changed_seq: 1,
    });
  }
  const events = [];
  let seq = 0;
  const add = (name, task, actor, actorType, minutesAgo, payload = {}) => {
    events.push({ seq: ++seq, event_name: name, aggregate_type: 'task', aggregate_id: task, actor_type: actorType, actor_id: actor, payload, created_at: at(minutesAgo) });
  };
  add('claim', 'T-106', 'claude-dev', 'harness', 400);
  add('submit_result', 'T-106', 'claude-dev', 'harness', 380);
  add('verify_passed', 'T-106', 'scheduler', 'scheduler', 378);
  add('approve', 'T-106', 'qoder-review', 'harness', 370);
  add('merge_success', 'T-106', 'merge-worker', 'merge_worker', 365);
  add('claim', 'T-101', 'claude-dev', 'harness', 300);
  add('start', 'T-101', 'claude-dev', 'harness', 298);
  add('submit_result', 'T-101', 'claude-dev', 'harness', 270);
  add('verify_passed', 'T-101', 'scheduler', 'scheduler', 268);
  add('review.claim', 'T-101', 'qoder-review', 'harness', 262);
  add('approve', 'T-101', 'qoder-review', 'harness', 255);
  add('merge_start', 'T-101', 'merge-worker', 'merge_worker', 253);
  add('merge_success', 'T-101', 'merge-worker', 'merge_worker', 250);
  add('claim', 'T-103', 'qoder-review', 'harness', 200);
  add('submit_result', 'T-103', 'qoder-review', 'harness', 180);
  add('verify_passed', 'T-103', 'scheduler', 'scheduler', 178);
  add('request_changes', 'T-103', 'codex-admin', 'harness', 172);
  add('claim_for_revision', 'T-103', 'qoder-review', 'harness', 168);
  add('submit_result', 'T-103', 'qoder-review', 'harness', 152);
  add('verify_passed', 'T-103', 'scheduler', 'scheduler', 150);
  add('claim', 'T-102', 'claude-dev', 'harness', 120);
  add('start', 'T-102', 'claude-dev', 'harness', 118);
  add('claim', 'T-104', 'opencode-helper', 'harness', 90);
  add('submit_result', 'T-104', 'opencode-helper', 'harness', 82);
  add('verify_passed', 'T-104', 'scheduler', 'scheduler', 80);
  add('request_changes', 'T-104', 'codex-admin', 'harness', 76);
  add('claim', 'T-108', 'claude-dev', 'harness', 60);
  add('human.escalate', 'T-108', 'office-operator', 'human', 55);
  add('claim', 'T-107', 'opencode-helper', 'harness', 450);
  add('abandon', 'T-107', 'opencode-helper', 'harness', 440, { reason: '尝试次数用尽' });
  const stats = {
    group_id: 'obs-group-1',
    harnesses: [
      { harness_id: 'claude-dev', submissions: 5, reworks: 1, abandons: 0, merged: 3, first_pass: 2, first_pass_rate: 0.6667, median_duration_seconds: 740 },
      { harness_id: 'qoder-review', submissions: 2, reworks: 0, abandons: 0, merged: 1, first_pass: 1, first_pass_rate: 1, median_duration_seconds: 510 },
      { harness_id: 'codex-admin', submissions: 1, reworks: 0, abandons: 0, merged: 1, first_pass: 1, first_pass_rate: 1, median_duration_seconds: 120 },
      { harness_id: 'opencode-helper', submissions: 1, reworks: 1, abandons: 1, merged: 0, first_pass: 0, first_pass_rate: null, median_duration_seconds: 300 },
    ],
    totals: { submissions: 9, reworks: 2, abandons: 1, merged: 5, first_pass: 4 },
  };
  const templates = [
    { id: 'claude-dev', models: { 'claude-sonnet-4': 60, 'claude-haiku-4': 22 }, upstreams: { anthropic: 82 } },
    { id: 'qoder-review', models: { 'qwen3-coder': 26, 'claude-sonnet-4': 12 }, upstreams: { qoder: 26, anthropic: 12 } },
    { id: 'codex-admin', models: { 'gpt-5-codex': 28 }, upstreams: { openai: 28 } },
  ];
  const buckets = [];
  const hourStart = new Date(NOW);
  hourStart.setMinutes(0, 0, 0);
  for (let index = 0; index < 24; index += 1) {
    const stamp = new Date(hourStart.getTime() - (23 - index) * 3600000).toISOString();
    const wave = index < 6 ? 0 : [0.35, 0.55, 0.8, 0.6, 0.95, 0.7, 1, 0.5, 0.75, 0.9, 0.65, 0.4, 0.85, 0.55, 0.7, 0.3, 0.5, 0.65, 0.45][index - 6] || 0.4;
    const poolPrompt = Math.round(wave * 9000);
    const poolCompletion = Math.round(wave * 2800);
    const requests = wave ? Math.max(1, Math.round(wave * 8)) : 0;
    const consumerTokens = {};
    if (requests) {
      const shares = [['claude-dev', 0.58], ['qoder-review', 0.27], ['codex-admin', 0.15]];
      for (const [id, share] of shares) {
        consumerTokens['harness/' + id] = { prompt_tokens: Math.round(poolPrompt * share), completion_tokens: Math.round(poolCompletion * share), cached_tokens: Math.round(poolPrompt * share * 0.35) };
      }
    }
    const reported = {};
    if (index > 10 && index % 3 === 0) reported['harness/claude-dev'] = { prompt_tokens: 700, completion_tokens: 260, cached_tokens: 200 };
    if (index > 14 && index % 4 === 0) reported['harness/opencode-helper'] = { prompt_tokens: 300, completion_tokens: 120, cached_tokens: 0 };
    buckets.push({
      at: stamp, requests, prompt_tokens: poolPrompt, completion_tokens: poolCompletion, cached_tokens: Math.round(poolPrompt * 0.35),
      consumer_tokens: consumerTokens, reported_consumer_tokens: reported,
    });
  }
  const pool = {
    usage: {
      requests: 108, tokens_unknown: 2, reported_requests: 9,
      consumers: {
        'harness/claude-dev': { requests: 82, prompt_tokens: 185000, completion_tokens: 62000, cached_tokens: 98000, duration_ms: 450000, models: { 'claude-sonnet-4': 60, 'claude-haiku-4': 22 }, upstreams: { anthropic: 82 }, reported: { requests: 6, prompt_tokens: 22000, completion_tokens: 7000, cached_tokens: 4000 } },
        'harness/qoder-review': { requests: 38, prompt_tokens: 72000, completion_tokens: 19000, cached_tokens: 31000, duration_ms: 190000, models: { 'qwen3-coder': 26, 'claude-sonnet-4': 12 }, upstreams: { qoder: 26, anthropic: 12 }, reported: { requests: 2, prompt_tokens: 9000, completion_tokens: 3000, cached_tokens: 1000 } },
        'harness/codex-admin': { requests: 28, prompt_tokens: 41000, completion_tokens: 12000, cached_tokens: 22000, duration_ms: 180000, models: { 'gpt-5-codex': 28 }, upstreams: { openai: 28 } },
        'harness/opencode-helper': { requests: 0, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, reported: { requests: 1, prompt_tokens: 3000, completion_tokens: 1200, cached_tokens: 0 } },
      },
      by_tier: {
        free: { requests: 55, prompt_tokens: 98000, completion_tokens: 30000, cached_tokens: 52000, tokens_unknown: 0 },
        metered: { requests: 53, prompt_tokens: 200000, completion_tokens: 63000, cached_tokens: 99000, tokens_unknown: 2 },
      },
      upstreams: { anthropic: { requests: 94 }, qoder: { requests: 26 }, openai: { requests: 28 } },
    },
    timeline: { bucket: 'hour', hours: 24, buckets },
    models: [], upstreams: [], inventory: {}, rosters: {}, declarations: [], upstream_tiers: [], retracted: [], stale_selections: [],
  };
  const empty = {
    status: { ...status, connected: true, project_members: [], harnesses: [] },
    tasks: [], events: [], stats: { group_id: 'obs-group-1', harnesses: [], totals: { submissions: 0, reworks: 0, abandons: 0, merged: 0, first_pass: 0 } },
    roster: { group_id: 'obs-group-1', members: [], member_count: 0, live_count: 0, admin_harness_ids: [] },
    pool: { usage: { requests: 0, tokens_unknown: 0, reported_requests: 0, consumers: {}, by_tier: {}, upstreams: {} }, timeline: { bucket: 'hour', hours: 24, buckets: [] } },
  };
  return { status, roster, tasks, events, stats, pool, empty };
}
function contrastReport() {
  const rgb = (value) => { const parts = value.match(/[\d.]+/g)?.map(Number); return parts?.length >= 3 ? [...parts.slice(0, 3), parts[3] ?? 1] : [0, 0, 0, 0]; };
  const over = (fg, bg) => [...fg.slice(0, 3).map((value, index) => value * fg[3] + bg[index] * (1 - fg[3])), 1];
  const luminance = (color) => color.slice(0, 3).map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const failures = [];
  let checked = 0;
  let minimum = 100;
  for (const element of document.querySelectorAll('#observeApp *')) {
    if (!(element instanceof HTMLElement) || element.closest('[hidden], button:disabled, option, script, style, [aria-hidden="true"]')) continue;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) continue;
    const hasText = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    if (!hasText) continue;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    let background = [255, 255, 255, 1];
    const ancestors = [];
    for (let item = element; item; item = item.parentElement) ancestors.unshift(item);
    for (const item of ancestors) background = over(rgb(getComputedStyle(item).backgroundColor), background);
    const foreground = over(rgb(style.color), background);
    const a = luminance(foreground);
    const b = luminance(background);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700);
    checked += 1;
    minimum = Math.min(minimum, ratio);
    if (ratio < (large ? 3 : 4.5)) failures.push({ selector: String(element.className || element.tagName), text: element.textContent.trim().slice(0, 40), ratio: Number(ratio.toFixed(2)) });
  }
  return { checked, minimum: Number(minimum.toFixed(2)), failures };
}

function makeRoute(page, mode) {
  const fixtures = fixtureData();
  const calls = [];
  let failPool = false;
  page.on('request', (request) => {
    if (!request.url().includes('/api/formal/')) return;
    calls.push({ method: request.method(), path: new URL(request.url()).pathname });
  });
  page.route('**/api/formal/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname.replace('/api/formal', '');
    if (mode === 'broken') {
      await route.fulfill({ status: 503, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error: { code: 'service_unavailable', message: '接口暂时不可用' } }) });
      return;
    }
    if (mode === 'empty') {
      const map = { '/status': fixtures.empty.status, '/tasks': { tasks: [] }, '/events': { events: [], next_seq: 0, has_more: false }, '/stats': fixtures.empty.stats, '/roster': fixtures.empty.roster, '/pool/usage': { usage: fixtures.empty.pool.usage, timeline: fixtures.empty.pool.timeline } };
      await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(map[pathname] ?? {}) });
      return;
    }
    if (pathname === '/pool/usage' && failPool) {
      await route.fulfill({ status: 503, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error: { code: 'pool_unavailable', message: '额度池暂不可用' } }) });
      return;
    }
    const map = {
      '/status': fixtures.status,
      '/tasks': { tasks: fixtures.tasks },
      '/events': { events: fixtures.events, next_seq: fixtures.events.length, has_more: false },
      '/stats': fixtures.stats,
      '/roster': fixtures.roster,
      '/pool/usage': { usage: fixtures.pool.usage, timeline: fixtures.pool.timeline },
    };
    await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(map[pathname] ?? {}) });
  });
  return { calls, setFailPool: (value) => { failPool = value; }, mutate: (fn) => fn(fixtures) };
}

async function refreshAndWait(page) {
  const wait = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/formal/pool/usage' && response.status() === 200;
  }, { timeout: 10000 });
  await page.locator('[data-action="refresh"]').click();
  await wait;
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-action="refresh"]');
    return button && !button.disabled && button.textContent === '刷新';
  }, null, { timeout: 10000 });
  await page.waitForFunction(() => !document.querySelector('.obs-skeleton'), null, { timeout: 10000 });
}

// Trigger the page's own refresh button without moving keyboard focus there:
// needed when the assertion is that a summary/input keeps focus across refresh.
async function refreshSilently(page) {
  const wait = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/formal/pool/usage' && response.status() === 200;
  }, { timeout: 10000 });
  await page.evaluate(() => document.querySelector('[data-action="refresh"]')?.click());
  await wait;
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-action="refresh"]');
    return button && !button.disabled && button.textContent === '刷新';
  }, null, { timeout: 10000 });
  await page.waitForFunction(() => !document.querySelector('.obs-skeleton'), null, { timeout: 10000 });
}

const shots = process.env.OBSERVE_SHOTS ? os.tmpdir() : '';
const browser = await chromium.launch({ headless: true });
try {
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  const control = makeRoute(page, 'full');
  await page.goto(`${base}/observe.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.obs-chart-svg', { timeout: 20000 });
  await page.waitForSelector('.obs-agent-row', { timeout: 10000 });
  await page.waitForFunction(() => !document.querySelector('.obs-skeleton'), null, { timeout: 15000 });

  assert.equal(await page.locator('.obs-kpi').count(), 6, 'six headline metrics');
  assert.equal(await page.locator('.obs-trend-col').count(), 24, '24 hourly columns by default');
  assert.equal(await page.locator('.obs-agent-row').count(), 4, 'four windows in the usage table');
  assert.equal(await page.locator('.obs-net-node').count(), 3, 'admin is the hub, three members around it');
  assert.equal(await page.locator('.obs-swim-row').count(), 4, 'four windows in the harness timeline');
  assert.equal(await page.locator('.obs-task').count(), 14, 'fourteen tasks');
  assert.equal(await page.locator('.obs-quality-row').count(), 4, 'four quality rows');
  assert.ok(await page.locator('.obs-donut').count() >= 1, 'stage time donut is rendered');
  assert.ok(await page.locator('.obs-net-edge').count() >= 2, 'handoff edges are drawn');
  const text = await page.locator('#observeApp').innerText();
  for (const needle of ['运行观测', 'Token 用量趋势', '阶段耗时', '窗口用量与协作表现', 'Agent 网络', '协作质量', '跨窗口协作时间线', '协作任务']) assert.ok(text.includes(needle), `page renders ${needle}`);
  assert.doesNotMatch(text, /undefined|NaN|\[object Object\]/);
  const hero = await page.locator('.obs-kpi.is-hero .obs-kpi-value').innerText();
  assert.match(hero, /[\d.]+[KMB]?/, 'token headline has a number');

  // 初始只有六个只读 GET，没有写请求；额度走轻量 /pool/usage。
  assert.equal(control.calls.length, 6, 'initial load asks exactly six read endpoints');
  assert.deepEqual([...new Set(control.calls.map((call) => call.method))], ['GET']);
  const initialPaths = control.calls.map((call) => call.path);
  assert.equal(initialPaths.includes('/api/formal/pool/usage'), true, 'observatory asks the lightweight pool usage endpoint');
  assert.equal(initialPaths.includes('/api/formal/pool'), false, 'observatory must not call full /pool status');

  // Agent 网络含可聚焦按钮：SVG 不能以 role=img 把子节点从无障碍树里吞掉。
  assert.equal(await page.locator('.obs-network').getAttribute('role'), 'group', 'network SVG exposes its controls');
  assert.ok(await page.getByRole('button', { name: /Codex · 管理员/ }).count() >= 1, 'network node is an accessible button');

  // 逐小时明细：鼠标/触屏可展开，刷新替换趋势区后保持打开与键盘焦点。
  assert.equal(await page.locator('.obs-trend-details').count(), 1, 'hourly details are available without hovering');
  assert.equal(await page.locator('.obs-trend-table tbody tr').count(), 24, '24 hourly rows');
  await page.locator('.obs-trend-details summary').click();
  assert.equal(await page.locator('.obs-trend-details').evaluate((node) => node.open), true);
  control.mutate((data) => {
    const buckets = data.pool.timeline.buckets;
    buckets[buckets.length - 1].requests += 1;
  });
  await refreshSilently(page);
  assert.equal(await page.locator('.obs-trend-details').evaluate((node) => node.open), true, 'hourly details stay open after a refresh');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.observeFocus), 'trend-details', 'focus stays on the hourly summary');

  // 时间范围切换，并且焦点留在切换按钮上。
  await page.locator('[data-action="range"][data-hours="6"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-trend-col').length === 6);
  assert.equal(await page.locator('[data-hours="6"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.observeFocus), 'range:6', 'range choice keeps keyboard focus');
  await page.locator('[data-action="range"][data-hours="24"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-trend-col').length === 24);

  // 任务筛选与焦点恢复。
  await page.locator('[data-action="task-filter"][data-filter="active"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 3);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.observeFocus), 'task:active');
  await page.locator('[data-action="task-filter"][data-filter="done"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 2);
  await page.locator('[data-action="task-filter"][data-filter="attention"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 3);
  await page.locator('[data-action="task-filter"][data-filter="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 14);

  // 无变化刷新：区域节点不重画，任务列表内部滚动保留。
  await page.evaluate(() => {
    const list = document.querySelector('.obs-task-list');
    list.scrollTop = 80;
    window.__taskScroll = list.scrollTop;
    window.__obsNodes = {
      taskList: list,
      network: document.querySelector('[data-observe-region="network"]'),
      agents: document.querySelector('[data-observe-region="agents"]'),
    };
  });
  assert.ok(await page.evaluate(() => window.__taskScroll > 0), 'task list is scrollable for the scroll-preservation check');
  await refreshAndWait(page);
  const unchanged = await page.evaluate(() => {
    const list = document.querySelector('.obs-task-list');
    return {
      taskListSame: window.__obsNodes.taskList === list,
      networkSame: window.__obsNodes.network === document.querySelector('[data-observe-region="network"]'),
      agentsSame: window.__obsNodes.agents === document.querySelector('[data-observe-region="agents"]'),
      scrollTop: list ? list.scrollTop : -1,
      saved: window.__taskScroll,
    };
  });
  assert.equal(unchanged.taskListSame, true, 'unchanged refresh leaves the task list DOM intact');
  assert.equal(unchanged.networkSame, true, 'unchanged refresh leaves the network DOM intact');
  assert.equal(unchanged.agentsSame, true, 'unchanged refresh leaves the agents table DOM intact');
  assert.equal(unchanged.scrollTop, unchanged.saved, 'unchanged refresh keeps task list scroll position');

  // 数据变化时只替换受影响区域：改一条任务标题 → 任务区更新，网络区不动、任务滚动保留。
  control.mutate((data) => {
    // 改一条没有事件、没进网络的待领取任务：只有任务区依赖它的标题。
    const changedTask = data.tasks.find((task) => task.task_id === 'T-109');
    changedTask.title = '运行观测 · 待领取任务 1：已更新标题';
  });
  await page.evaluate(() => {
    const list = document.querySelector('.obs-task-list');
    list.scrollTop = 80;
    window.__taskScroll = list.scrollTop;
    window.__networkBefore = document.querySelector('[data-observe-region="network"]');
  });
  await refreshAndWait(page);
  const changed = await page.evaluate(() => {
    const list = document.querySelector('.obs-task-list');
    return {
      hasNewTitle: list ? list.innerText.includes('已更新标题') : false,
      networkSame: window.__networkBefore === document.querySelector('[data-observe-region="network"]'),
      scrollTop: list ? list.scrollTop : -1,
      saved: window.__taskScroll,
    };
  });
  assert.equal(changed.hasNewTitle, true, 'changed task data re-renders the task region');
  assert.equal(changed.networkSame, true, 'unrelated network region is not replaced');
  assert.equal(changed.scrollTop, changed.saved, 'task list scroll position survives an updated region');

  // 聚焦中的任务筛选按钮在区域替换后保持焦点。
  await page.locator('[data-action="task-filter"][data-filter="done"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 2);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.observeFocus), 'task:done');
  await page.locator('[data-action="task-filter"][data-filter="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 14);

  // 暂停 / 继续自动刷新。
  const autoButton = page.locator('[data-action="toggle-auto"]');
  assert.equal(await autoButton.getAttribute('aria-pressed'), 'false');
  await autoButton.click();
  await page.waitForFunction(() => document.querySelector('[data-action="toggle-auto"]')?.getAttribute('aria-pressed') === 'true');
  assert.equal((await autoButton.innerText()).trim(), '继续刷新');
  assert.match(await page.locator('.obs-intro-note').innerText(), /自动刷新已暂停/);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.observeFocus), 'auto');
  await refreshAndWait(page);
  assert.equal(await autoButton.getAttribute('aria-pressed'), 'true', 'manual refresh still works while auto refresh is paused');
  await autoButton.click();
  await page.waitForFunction(() => document.querySelector('[data-action="toggle-auto"]')?.getAttribute('aria-pressed') === 'false');
  assert.match(await page.locator('.obs-intro-note').innerText(), /每 30 秒自动刷新/);

  // 窗口联动：点网络节点 → 表格高亮、泳道筛选、任务筛选。
  await page.locator('.obs-net-node[data-agent="claude-dev"] circle').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-swim-row').length === 1);
  assert.equal(await page.locator('[data-observe-region="agent-filter"] [data-agent="claude-dev"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.obs-agent-row.is-selected').count(), 1);
  assert.equal(await page.locator('.obs-net-node.is-selected').count(), 1);
  assert.equal(await page.locator('.obs-net-node.is-dim').count(), 2);
  assert.equal(await page.locator('.obs-net-hub.is-dim').count(), 1);
  assert.match(await page.locator('.obs-swim-row').innerText(), /Claude/);
  assert.equal(await page.locator('.obs-recent li').count(), 6);
  const recentTexts = await page.locator('.obs-recent li').allInnerTexts();
  assert.ok(recentTexts.every((line) => line.includes('Claude')), 'recent dynamics follow the selected window');
  assert.equal(await page.locator('.obs-task').count(), 4, 'tasks are filtered to owner/assignee/harness participant');
  assert.equal((await page.locator('[data-action="task-filter"][data-filter="active"] span').innerText()).trim(), '1');
  assert.equal((await page.locator('[data-action="task-filter"][data-filter="done"] span').innerText()).trim(), '2');
  assert.equal((await page.locator('[data-action="task-filter"][data-filter="attention"] span').innerText()).trim(), '1');

  // 时间线圆点：键盘聚焦显示详情。
  const firstMarker = page.locator('.obs-swim-scroll .obs-marker').first();
  const markerTitle = (await firstMarker.getAttribute('title') || '').trim();
  await firstMarker.focus();
  await page.waitForFunction(() => document.querySelector('[data-marker-box]')?.textContent?.includes('Claude'));
  assert.equal((await page.locator('[data-marker-box]').innerText()).trim(), markerTitle, 'focused marker shows full event detail');
  assert.equal(await firstMarker.getAttribute('aria-pressed'), 'true');

  // 清除联动 → 键盘选中另一个网络节点。
  await page.locator('[data-observe-region="agent-filter"] [data-observe-focus="agent:all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-swim-row').length === 4);
  assert.equal(await page.locator('.obs-task').count(), 14);
  await page.locator('.obs-net-node[data-agent="qoder-review"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.obs-swim-row').length === 1);
  assert.match(await page.locator('.obs-swim-row').innerText(), /Qoder/);
  assert.equal(await page.locator('.obs-task').count(), 4, 'qoder owns/reviewed/assigned tasks');
  await page.locator('[data-observe-region="agent-filter"] [data-observe-focus="agent:all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-swim-row').length === 4);

  // 任务搜索：输入时焦点与选区不丢，只更新任务区。
  const search = page.locator('[data-task-search]');
  await search.click();
  await search.pressSequentially('Token', { delay: 10 });
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 1);
  assert.match(await page.locator('.obs-task').innerText(), /接入 Token 时间线/);
  const searchFocus = await page.evaluate(() => ({
    active: document.activeElement?.matches?.('[data-task-search]') || false,
    value: document.activeElement?.value || '',
    start: document.activeElement?.selectionStart ?? -1,
    end: document.activeElement?.selectionEnd ?? -1,
  }));
  assert.equal(searchFocus.active, true, 'search keeps focus after its region refreshes');
  assert.equal(searchFocus.value, 'Token');
  assert.equal(searchFocus.start, 5);
  assert.equal(searchFocus.end, 5);
  await page.locator('[data-observe-region="agent-filter"] [data-agent="qoder-review"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 1);
  assert.match(await page.locator('.obs-task').innerText(), /接入 Token 时间线/);
  await search.fill('');
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 4);
  await page.locator('[data-observe-region="agent-filter"] [data-observe-focus="agent:all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 14);

  // 中文输入法：组合期间不替换搜索框；compositionend 后再按最终文本筛选。
  await page.evaluate(() => {
    const input = document.querySelector('[data-task-search]');
    window.__imeSearchNode = input;
    input.focus();
    input.value = '任务';
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '任务' }));
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '任务', isComposing: true }));
  });
  await page.waitForTimeout(60);
  assert.deepEqual(await page.evaluate(() => ({
    sameNode: document.querySelector('[data-task-search]') === window.__imeSearchNode,
    active: document.activeElement === window.__imeSearchNode,
    tasks: document.querySelectorAll('.obs-task').length,
  })), { sameNode: true, active: true, tasks: 14 }, 'IME composition leaves the search input and list in place');
  await page.evaluate(() => {
    const input = window.__imeSearchNode;
    input.value = '任务一';
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '任务一', isComposing: true }));
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '任务一' }));
  });
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 1, null, { timeout: 5000 });
  assert.match(await page.locator('.obs-task').innerText(), /任务一/);
  assert.equal(await page.evaluate(() => document.activeElement?.value || ''), '任务一', 'focus and value survive the post-composition render');
  await page.locator('[data-task-search]').fill('');
  await page.waitForFunction(() => document.querySelectorAll('.obs-task').length === 14);

  // 局部失败：保留上一次用量，只报错，不把 Token 清零。
  control.setFailPool(true);
  await page.locator('[data-action="refresh"]').click();
  await page.waitForSelector('.obs-banner.is-error', { timeout: 10000 });
  assert.match(await page.locator('.obs-banner.is-error').innerText(), /额度与用量/);
  assert.equal(await page.locator('.obs-kpi.is-hero .obs-kpi-value').innerText(), hero, 'previous token total is kept on a failed refresh');
  assert.equal(await page.locator('.obs-agent-row').count(), 4);
  control.setFailPool(false);
  await page.waitForFunction(() => !document.querySelector('[data-action="refresh"]')?.disabled, null, { timeout: 10000 });
  await refreshAndWait(page);
  await page.waitForFunction(() => !document.querySelector('.obs-banner.is-error'), null, { timeout: 10000 });
  assert.equal(await page.locator('.obs-kpi.is-hero .obs-kpi-value').innerText(), hero);
  assert.ok(control.calls.every((call) => call.method === 'GET'), 'page never issues write requests');

  const desktopContrast = await page.evaluate(contrastReport);
  assert.ok(desktopContrast.checked > 80, `contrast check covered ${desktopContrast.checked} text nodes`);
  assert.deepEqual(desktopContrast.failures, [], `desktop contrast failures: ${JSON.stringify(desktopContrast.failures)}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'desktop page has no horizontal overflow');
  if (shots) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(shots, 'office-observe-desktop.png') });
    await page.evaluate(() => {
      document.querySelector('.obs-net-hub')?.closest('.obs-card')?.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -72);
    });
    await page.waitForTimeout(120);
    await page.screenshot({ path: path.join(shots, 'office-observe-collab.png') });
    await page.evaluate(() => {
      document.querySelector('.obs-task-list')?.closest('.obs-card')?.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -72);
    });
    await page.waitForTimeout(120);
    await page.screenshot({ path: path.join(shots, 'office-observe-tasks.png') });
  }
  await context.close();

  // 窄屏：不溢出、主要区域可见、对比度同样过线。
  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mobile = await mobileContext.newPage();
  mobile.on('pageerror', (error) => errors.push(error.message));
  const mobileControl = makeRoute(mobile, 'full');
  await mobile.goto(`${base}/observe.html`, { waitUntil: 'domcontentloaded' });
  await mobile.waitForSelector('.obs-agent-row', { timeout: 20000 });
  await mobile.waitForFunction(() => !document.querySelector('.obs-skeleton'), null, { timeout: 15000 });
  assert.equal(await mobile.locator('.obs-kpi').count(), 6);
  assert.ok(await mobile.locator('.obs-marker').count() > 3, 'timeline markers are rendered on mobile');
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'mobile page has no horizontal overflow');
  assert.equal(await mobile.locator('.obs-task').count(), 14);
  assert.equal(await mobile.locator('.obs-network-mobile').isVisible(), true, 'mobile uses the network list layout');
  assert.equal(await mobile.locator('.obs-network-scroll').isVisible(), false, 'mobile hides the horizontal network canvas');
  assert.equal(await mobile.locator('.obs-swim-mobile').isVisible(), true, 'mobile uses the collapsible swimlane list');
  assert.equal(await mobile.locator('.obs-swim-scroll').isVisible(), false, 'mobile hides the horizontal swimlane');
  assert.ok(await mobile.locator('.obs-swim-event').count() > 3, 'mobile event list is rendered');
  const mobileEvent = mobile.locator('.obs-swim-event').first();
  await mobileEvent.focus();
  await mobile.waitForFunction(() => document.querySelector('[data-marker-box]')?.textContent?.includes('Claude'));
  assert.equal(await mobileEvent.getAttribute('aria-pressed'), 'true');
  // 手机端时间线展开态 + 焦点在刷新（泳道 HTML 真的变化）后保持。
  const laneKey = await mobile.locator('.obs-swim-mobile-lane').nth(1).getAttribute('data-observe-details');
  const laneSummary = mobile.locator(`.obs-swim-mobile-lane[data-observe-details="${laneKey}"] summary`);
  await laneSummary.click();
  await mobile.waitForFunction((key) => {
    const node = [...document.querySelectorAll('.obs-swim-mobile-lane')].find((item) => item.dataset.observeDetails === key);
    return Boolean(node?.open);
  }, laneKey);
  mobileControl.mutate((data) => {
    const event = data.events.find((item) => item.event_name === 'review.claim' && item.actor_id === 'qoder-review');
    event.event_name = 'approve';
  });
  await refreshSilently(mobile);
  assert.deepEqual(await mobile.evaluate((key) => {
    const node = [...document.querySelectorAll('.obs-swim-mobile-lane')].find((item) => item.dataset.observeDetails === key);
    return {
      open: Boolean(node?.open),
      focus: document.activeElement?.dataset?.observeFocus || '',
      key: node?.querySelector('summary')?.dataset?.observeFocus || '',
    };
  }, laneKey), { open: true, focus: laneKey, key: laneKey }, 'expanded mobile lane and its focus survive a refresh');
  await mobile.locator('[data-action="task-filter"][data-filter="active"]').scrollIntoViewIfNeeded();
  await mobile.locator('[data-action="task-filter"][data-filter="active"]').click();
  await mobile.waitForFunction(() => document.querySelectorAll('.obs-task').length === 3);
  const mobileContrast = await mobile.evaluate(contrastReport);
  assert.ok(mobileContrast.checked > 40, 'mobile contrast check covered enough text');
  assert.deepEqual(mobileContrast.failures, [], `mobile contrast failures: ${JSON.stringify(mobileContrast.failures)}`);
  if (shots) {
    await mobile.evaluate(() => window.scrollTo(0, 0));
    await mobile.screenshot({ path: path.join(shots, 'office-observe-mobile.png') });
    await mobile.evaluate(() => {
      document.querySelector('.obs-network-mobile')?.closest('.obs-card')?.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -72);
    });
    await mobile.waitForTimeout(120);
    await mobile.screenshot({ path: path.join(shots, 'office-observe-mobile-collab.png') });
  }
  await mobileContext.close();

  // 空数据：说清楚没有记录，而不是显示 NaN 或假的 0%。
  const emptyContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const emptyPage = await emptyContext.newPage();
  emptyPage.on('pageerror', (error) => errors.push(error.message));
  makeRoute(emptyPage, 'empty');
  await emptyPage.goto(`${base}/observe.html`, { waitUntil: 'domcontentloaded' });
  await emptyPage.waitForFunction(() => !document.querySelector('.obs-skeleton') && document.querySelectorAll('.obs-empty').length >= 4, null, { timeout: 15000 });
  const emptyText = await emptyPage.locator('#observeApp').innerText();
  assert.match(emptyText, /还没有/);
  assert.equal(await emptyPage.locator('.obs-chart-svg').count(), 0, 'no fake chart when there is no usage');
  assert.equal(await emptyPage.locator('.obs-net-node').count(), 0);
  assert.equal(await emptyPage.locator('.obs-task').count(), 0);
  const emptyHero = await emptyPage.locator('.obs-kpi.is-hero .obs-kpi-value').innerText();
  assert.equal(emptyHero, '0');
  assert.equal(await emptyPage.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'empty state has no overflow');
  if (shots) await emptyPage.screenshot({ path: path.join(shots, 'office-observe-empty.png'), fullPage: true });
  await emptyContext.close();

  // 首次读取就失败：不能显示成 0 / “还没有记录”，也不能假装保留了上一份数据。
  const brokenContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const brokenPage = await brokenContext.newPage();
  brokenPage.on('pageerror', (error) => errors.push(error.message));
  makeRoute(brokenPage, 'broken');
  await brokenPage.goto(`${base}/observe.html`, { waitUntil: 'domcontentloaded' });
  await brokenPage.waitForFunction(() => !document.querySelector('.obs-skeleton') && document.querySelector('.obs-banner.is-error') && !document.querySelector('[data-action="refresh"]')?.disabled, null, { timeout: 15000 });
  const brokenText = await brokenPage.locator('#observeApp').innerText();
  assert.match(brokenText, /还没有成功读到过/);
  assert.equal(await brokenPage.locator('.obs-kpi.is-hero .obs-kpi-value').innerText(), '—', 'unknown usage is not shown as zero');
  assert.match(brokenText, /用量没读到/);
  assert.match(brokenText, /任务列表没读到/);
  assert.match(brokenText, /harness 事件没读到/);
  assert.doesNotMatch(brokenText, /还没有调用记录|这个群还没有任务|还没有 harness 事件|还没有小时用量桶/);
  assert.equal(await brokenPage.locator('.obs-task').count(), 0);
  if (shots) await brokenPage.screenshot({ path: path.join(shots, 'office-observe-broken.png'), fullPage: true });
  await brokenContext.close();

  // 入口：顶栏有「观测」链接指向独立页。
  const indexHtml = await (await fetch(`${base}/`)).text();
  assert.match(indexHtml, /id="aoObserveBtn"[^>]*href="\/observe\.html"/, 'office topbar links to observe page');
  assert.match(indexHtml, />观测<\/a>/, 'topbar link is labelled 观测');

  assert.deepEqual(errors, [], 'no page script errors');
  console.log(`verify-observe: ok（桌面文字 ${desktopContrast.checked} 处，最低对比度 ${desktopContrast.minimum}:1；窄屏 ${mobileContrast.checked} 处，最低 ${mobileContrast.minimum}:1）`);
} finally {
  await browser.close();
  server.close();
}
