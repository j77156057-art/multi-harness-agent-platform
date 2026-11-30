// 右栏「任务账本」：平台替每个窗口记着的清单。
//
// 断言：
//   1. 有账本才出现这张卡；摘要说清几个窗口、一共多少条、几条未完成；
//   2. 展开后按窗口分节，窗口名用登记名（不是 harness_id）；
//   3. 条目用中文状态（在做 / 做了一部分 / 放弃 …），不是 todo/partial；
//   4. **partial / dropped 的原因要看得见** —— 这是这张卡存在的理由；
//   5. 已完成只给计数，不逐条占地方；
//   6. 页面不报错。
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
const shots = path.resolve(here, '../screenshots');
assert.ok(fs.existsSync(path.join(dist, 'index.html')), '先构建：npm run build');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const at = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();

const TASKS = [
  {
    task_id: 'FD-0123456789abcdef',
    title: '示例项目 · 写对照说明',
    group_id: 'g',
    status: 'in_progress',
    owner: 'm1',
    attempt_no: 1,
    updated_at: at(-5),
    state_changed_seq: 3,
  },
];

const STATUS = {
  configured: true,
  connected: true,
  project_id: '112',
  group_id: 'g',
  operator: 'office-operator',
  admin: { configured: true, identity: 'admin-window', error: null },
  project_members: ['m1', 'm2'],
  harnesses: [
    { harness_id: 'm1', name: '成员一', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'm2', name: '成员二', status: 'online', capabilities: ['coding'], credential_count: 1 },
    { harness_id: 'admin-window', name: '管理员窗口', status: 'online', capabilities: ['coding'], credential_count: 1 },
  ],
  base_adapters: [],
};

// 两本账：一本有「做了一部分」，另一本有「放弃」——两档都必须带原因。
const BOOKS = {
  group_id: 'g',
  books: [
    {
      book_id: 'mb-1',
      harness_id: 'm1',
      total: 4,
      open: 3,
      counts: { todo: 1, doing: 1, done: 1, partial: 1, dropped: 0 },
      updated_at: at(-3),
      items: [
        { item_id: 'mi-1', seq: 1, title: '读一遍方案第三节', status: 'todo', reason: null, task_id: null, source: 'platform', created_at: at(-60), updated_at: at(-60) },
        { item_id: 'mi-2', seq: 2, title: '改 A 模块的入口', status: 'doing', reason: null, task_id: null, source: 'harness', created_at: at(-50), updated_at: at(-10) },
        { item_id: 'mi-3', seq: 3, title: '跑通回归', status: 'done', reason: null, task_id: null, source: 'harness', created_at: at(-40), updated_at: at(-8) },
        { item_id: 'mi-4', seq: 4, title: '压测 200 并发', status: 'partial', reason: '本机只有 4 核，条件不允许', task_id: null, source: 'harness', created_at: at(-30), updated_at: at(-3) },
      ],
    },
    {
      book_id: 'mb-2',
      harness_id: 'm2',
      total: 2,
      open: 1,
      counts: { todo: 1, doing: 0, done: 0, partial: 0, dropped: 1 },
      updated_at: at(-20),
      items: [
        { item_id: 'mi-5', seq: 1, title: '补一段接口说明', status: 'todo', reason: null, task_id: null, source: 'human', created_at: at(-25), updated_at: at(-25) },
        { item_id: 'mi-6', seq: 2, title: '重构通信层', status: 'dropped', reason: '方案已改，这条不做了', task_id: null, source: 'harness', created_at: at(-22), updated_at: at(-20) },
      ],
    },
  ],
};

const payloadFor = (pathname) => {
  if (pathname === '/status') return STATUS;
  if (pathname === '/tasks') return { tasks: TASKS };
  if (pathname === '/events') return { events: [], next_seq: 0, has_more: false };
  if (pathname === '/messages') return { messages: [] };
  if (pathname === '/availability') return { availability: [] };
  if (pathname === '/pool') return { upstreams: [], models: [], usage: { requests: 0 } };
  if (pathname === '/plan') return { plans: [], draft: null };
  if (pathname === '/ledger/books') return BOOKS;
  return {};
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/formal')) {
    const route = url.pathname.replace('/api/formal', '');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payloadFor(route)));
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/formal/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname.replace('/api/formal', '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(payloadFor(pathname)),
    });
  });

  await page.goto(base);
  await page.evaluate(() => {
    localStorage.removeItem('agent-office.projects.v1');
    localStorage.removeItem('agent-office.active-project.v1');
  });
  await page.reload();
  const section = page.locator('[data-platform]');
  await section.waitFor({ state: 'visible', timeout: 20000 });
  await section
    .locator('.project-platform-item', { hasText: '示例项目' })
    .locator('.project-platform-open')
    .click();

  const card = page.locator('.flat-rail .flat-card-ledger');
  await card.waitFor({ state: 'visible', timeout: 20000 });

  // 1. 摘要：不留"几个窗口、一共多少条"这种次要信息（展开后每本账都有），
  //    只留最要紧的一条 —— 右栏宽度不够两行，折行看着像坏了。
  const summary = (await card.locator('summary').innerText()).trim();
  assert.match(summary, /任务账本/, '卡片有自己的名字');
  assert.match(summary, /4 条未完成/, '说清几条还没收尾');

  // 展开（默认是折起来的：右栏不是日志页）
  await card.locator('summary').click();
  await page.waitForTimeout(300);

  const text = (await card.innerText()).trim();
  // 2. 窗口名用登记名
  assert.match(text, /成员一/, '第一个窗口用登记名');
  assert.match(text, /成员二/, '第二个窗口用登记名');
  assert.doesNotMatch(text, /mb-1|mi-\d/, '机器 id 不上屏');

  // 3. 中文状态
  assert.match(text, /在做/, 'doing 显示成「在做」');
  assert.match(text, /做了一部分/, 'partial 显示成「做了一部分」');
  assert.match(text, /放弃/, 'dropped 显示成「放弃」');

  // 4. 原因必须看得见
  assert.match(text, /本机只有 4 核，条件不允许/, '做了一部分的原因');
  assert.match(text, /方案已改，这条不做了/, '放弃的原因');

  // 5. 已完成只给计数，不逐条列
  assert.match(text, /已完成 1/, '已完成给计数');
  assert.ok(!text.includes('跑通回归'), '已完成的条目不逐条占地方');

  // 6. 来源标记：只有「平台替你记的」和「人手写的」才标，窗口自己记的是默认。
  const srcMarks = card.locator('.flat-ledger-src');
  assert.equal(await srcMarks.count(), 2, '两条非窗口来源的条目各一个标记');
  assert.deepEqual((await srcMarks.allInnerTexts()).sort(), ['人', '平台'], '标记写的是「平台」「人」');
  assert.equal(
    await card.locator('.flat-ledger-item.is-doing').locator('.flat-ledger-src').count(),
    0,
    '窗口自己记的不标 —— 每行都标反而是噪音',
  );
  assert.match(text, /不是窗口记的/, '卡片里有一句说明标记的意思');

  fs.mkdirSync(shots, { recursive: true });
  await page.locator('.flat-rail').screenshot({
    path: path.join(shots, 'ledger-rail.png'),
    animations: 'disabled',
  });

  assert.deepEqual(errors, [], '页面没有报错');
  console.log('verify-office-ledger: ok');
} finally {
  await browser.close();
  server.close();
}
