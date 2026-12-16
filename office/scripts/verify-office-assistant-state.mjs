// 平台助手页：此刻、本群窗口、它这一轮做了什么三段数据都要真的落到 DOM。
//
// 断言（模拟 /assistant/live、/roster、/assistant/runs 都有内容的平台响应）：
//   1. 「此刻」显示这一轮状态、正在处理的问题与回答；
//   2. 「本群窗口」按名册列出成员，管理员标记与正在做的事都在；
//   3. 「它这一轮做了什么」标题写出最近一轮的步数与模型，展开后步骤齐全；
//   4. 页面不报错。
//
// 自带静态服务器 + 拦截全部 /api/formal/*：不连平台。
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
  '.svg': 'image/svg+xml',
};
const at = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();

const TASKS = [
  { task_id: 'FD-1', title: '办公空间 · 实现指挥中心总览', group_id: 'g', status: 'in_progress', owner: 'codex-window', attempt_no: 2, updated_at: at(-3), claimed_at: at(-22), assigned_harness_ids: ['codex-window'] },
  { task_id: 'FD-2', title: '办公空间 · 账本快照一致性回归', group_id: 'g', status: 'awaiting_review', owner: 'qoder-window', attempt_no: 1, updated_at: at(-8), assigned_harness_ids: ['qoder-window'] },
  { task_id: 'FD-3', title: '办公空间 · 归档清理边界修复', group_id: 'g', status: 'awaiting_human', owner: 'claude-window', attempt_no: 1, updated_at: at(-12), assigned_harness_ids: ['claude-window'] },
  { task_id: 'FD-4', title: '办公空间 · 探测心跳 key 文件解析', group_id: 'g', status: 'ready', attempt_no: 0, updated_at: at(-15), assigned_harness_ids: [] },
];

const STATUS = {
  configured: true, connected: true, project_id: 'P-1', group_id: 'g', operator: 'office-operator', operator_type: 'human',
  admin: { configured: true, identity: 'codex-admin', error: null }, applicant: { configured: true, identity: null, error: null },
  project_members: ['codex-window', 'qoder-window', 'claude-window'],
  harnesses: [
    { harness_id: 'codex-window', name: 'Codex 执行窗', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'qoder-window', name: 'Qoder 执行窗', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'claude-window', name: 'Claude 执行窗', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'codex-admin', name: 'Codex 管理员', status: 'online', capabilities: ['coding'], credential_count: 1 },
  ],
};
const AVAIL = { availability: [
  { harness_id: 'codex-window', status: 'online', running_tasks: 1, last_task_status: 'in_progress', model: 'gpt-5-codex', usable: true, live: true },
  { harness_id: 'qoder-window', status: 'online', running_tasks: 0, last_task_status: 'merged', model: 'qoder-pro', usable: true, live: false },
  { harness_id: 'claude-window', status: 'online', running_tasks: 0, last_task_status: 'awaiting_human', model: 'claude-sonnet', usable: true, live: true },
] };
const MESSAGES = { messages: [
  { message_id: 'm10', seq: 10, sender_type: 'human', sender_id: 'office-operator', body: '现在进度怎么样？', created_at: at(-9), refs: ['direct'], recipients: ['office-assistant'] },
  { message_id: 'm11', seq: 11, sender_type: 'harness', sender_id: 'office-assistant', body: '目前 1 条执行中、1 条待审核、1 条等你回答。', created_at: at(-8), refs: ['direct'] },
] };
const LIVE = { group_id: 'g', live: { state: 'done', stale: false, question: '平台助手这一页现在是什么风格？', answer: '还是浅蓝底的气泡和圆角卡片，没有跟上同一套线条。' } };
const ROSTER = { group_id: 'g', members: [
  { harness_id: 'codex-admin', name: 'Codex 管理员', live: true, is_admin: true, current_task: { title: '巡检本轮求助' } },
  { harness_id: 'codex-window', name: 'Codex 执行窗', live: true, current_task: { title: '实现指挥中心总览' } },
] };
const RUNS = { runs: [{
  run_id: 'run-1', finished_at: Date.now() / 1000, status: 'done', model: 'gpt-5-codex', self_check: '通过',
  steps: [
    { no: 1, kind: 'tool', tool: 'list_tasks', thought: '先看任务表。', observation: '7 条任务。', taken_at: at(-12) },
    { no: 2, kind: 'tool', tool: 'task_events', thought: '查最近的求助。', observation: 'request_help：权限不足。', taken_at: at(-10) },
    { no: 3, kind: 'answer', tool: null, thought: '把摘要说清楚。', observation: null, taken_at: at(-8) },
  ],
}] };

const payload = (p) => {
  if (p === '/status') return STATUS;
  if (p === '/tasks') return { tasks: TASKS };
  if (p === '/events') return { events: [], next_seq: 1, has_more: false };
  if (p === '/messages') return MESSAGES;
  if (p === '/availability') return AVAIL;
  if (p === '/pool') return { upstreams: [], models: [], usage: {} };
  if (p === '/plan') return { plans: [], draft: null };
  if (p === '/roster') return ROSTER;
  if (p === '/assistant/live') return LIVE;
  if (p === '/assistant/runs') return RUNS;
  if (p === '/allocation/rounds') return { rounds: [] };
  if (p === '/user-keys') return { keys: [], pending: null };
  if (p === '/ledger/books') return { group_id: 'g', books: [] };
  if (p === '/project-creation-requests') return { requests: [] };
  if (p === '/agent/project-creation-requests') return { requests: [] };
  if (p === '/installers') return { installers: [], summary: { ready: 0, missing: 0 }, platform: { os: 'windows', arch: 'x64' }, guidance_only: false };
  if (p === '/relay/overview') return { project: null };
  if (p === '/projects') return { projects: [] };
  if (p === '/wording/translate') return { texts: [] };
  return {};
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/formal')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload(url.pathname.replace('/api/formal', ''))));
    return;
  }
  let file = path.join(dist, decodeURIComponent(url.pathname));
  if (url.pathname === '/' || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const project = {
    id: 'p1', index: '01', name: '办公空间', createdAt: '2026/12/16 09:00:00', phase: 'scene', source: 'platform',
    members: ['codex-window', 'qoder-window', 'claude-window'], taskIds: TASKS.map((t) => t.task_id), platformGroupId: 'g',
  };
  await page.addInitScript((p) => {
    localStorage.setItem('agent-office.projects.v1', JSON.stringify([p]));
    localStorage.removeItem('agent-office.active-project.v1');
    sessionStorage.clear();
  }, project);
  await page.goto(base);
  await page.locator('.project-card-open').click();
  await page.waitForSelector('#aoWorkspace[data-flat-state="ready"]', { timeout: 20000 });
  await page.locator('.flat-conv', { hasText: '平台助手' }).click();

  const live = page.locator('.flat-assistant-live');
  await live.waitFor({ timeout: 10000 });
  assert.match(await live.innerText(), /这一轮答完了/);
  assert.match(await live.innerText(), /平台助手这一页现在是什么风格？/);
  assert.match(await live.innerText(), /还是浅蓝底的气泡和圆角卡片/);

  const roster = page.locator('.flat-assistant-roster');
  const rosterText = await roster.innerText();
  assert.match(rosterText, /本群窗口/);
  assert.match(rosterText, /Codex 管理员/);
  assert.match(rosterText, /管理员/);
  assert.match(rosterText, /正在做：巡检本轮求助/);

  const summary = page.locator('.flat-assistant-trace > summary');
  assert.match(await summary.innerText(), /3 步 · gpt-5-codex/);
  await summary.click();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.flat-assistant-steps > li').count(), 3);
  assert.match(await page.locator('.flat-assistant-trace').innerText(), /list_tasks/);
  assert.match(await page.locator('.flat-assistant-trace').innerText(), /看到：request_help：权限不足。/);

  assert.deepEqual(errors, []);
  console.log('verify-office-assistant-state: ok');
} finally {
  await browser.close();
  server.close();
}
