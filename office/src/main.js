/**
 * Agent Office —— 应用外壳。
 *
 * 以前这一层是「3D 场景 + 手机」的小样外壳：场景导航（办公室 / 走廊）、工位、
 * 动作预览、相机、一个悬浮的手机入口……而真正的办公室数据（任务、方案、额度、
 * 事件、群聊）只是塞在其中一个面板里，入口互相打架（"我都不知道该点哪"）。
 *
 * 现在办公室**就是**这个应用：
 *
 *   顶栏   —— 项目、连接状态、去项目列表；
 *   主区   —— 要么是项目大厅，要么是这个项目的办公室（数据版）；
 *   对话框 —— 开工配置（不再是"手机"）。
 *
 * 3D 场景与手机都撤了：场景的本机产物还在仓库里（`godot-office/`），
 * 将来要再做一版场景，那是另一件事，不该混在办公路径里。
 */

import '../contributions/office-opening-phone/office-opening-phone.css';
import '../contributions/office-opening-phone/office-opening-phone.js';
import './opening-host.css';
import { mountOpeningHost, OPENING_GOAL_MAX, openingProjectName } from './opening-host.js';
import './flat-office.css';
import { mountProjectWorkspace } from './project-workspace.js';
import { mountRelayWorkspace } from './relay-workspace.js';
import { isAdministratorHarness, isInstanceWindow, isPlatformAssistantHarness } from './harness-roles.js';
import { openingCandidateWindows } from './opening-candidates.js';
// 终端面板按需 import（见下面「终端」按钮）；这里不静态引入 xterm。
import './app-shell.css';
import './moyu-theme.css';
import './workspace-refine.css';
import { formal } from './formal-api.js';
const $ = (selector) => document.querySelector(selector);

// ---------------------------------------------------------------- 平台状态

const status = await formal('/api/formal/status', { cache: 'no-store' })
  .then((response) => (response.ok ? response.json() : null))
  .catch(() => null);

// 窗口名单：**在线的与离线的都留着** —— 离线的窗口也是这个团队的一员，
// 人要看得见它现在不在（大厅里写死「在线」是骗人）。
const roster = (status?.harnesses || []).filter((item) => item.capabilities?.includes('coding'));
// 管理员是**外部 Harness 窗口**（群主在开工向导里选），不是平台 Agent。
const ADMIN_IDENTITY = status?.admin?.identity || null;
// "已登记"不等于"能干活"：没有平台凭据的窗口既不能当管理员（细化会失败），
// 也不能当成员（任务派给它就永远停在 ready 没人领）。
const actionable = roster.filter((item) => Number(item.credential_count ?? 1) > 0);
// 候选里**只有基座窗口**（Claude Code、CodeBuddy……这些 CLI 本身）与**管理员
// 窗口实例**（``codex-window-admin``、``Qoder · 管理员``）。
//
// 为什么：同一个 CLI 再开一个身份（``codebuddy-member-1``、``架构 · Arch``）是
// **自己加的**窗口 —— 注册表里多了一行，不等于它是谁的项目成员。全列出来，成员栏
// 就是一堵墙（2026-11-18）。管理员实例是例外：它们本来就是给项目当管理员的
// （见 opening-candidates.js 的说明：挡在候选之外会让人没法换管理员）。
const adminCandidates = actionable
  .filter((item) => !isPlatformAssistantHarness(item))
  .filter((item) => !isInstanceWindow(item.harness_id) || isAdministratorHarness(item, ADMIN_IDENTITY))
  .map((item) => ({ harness_id: item.harness_id, name: item.name || item.harness_id }));
const administratorIds = roster
  .filter((item) => isAdministratorHarness(item, ADMIN_IDENTITY))
  .map((item) => item.harness_id);
const memberCandidates = actionable
  .filter((item) => !isAdministratorHarness(item, ADMIN_IDENTITY) && !isPlatformAssistantHarness(item))
  .filter((item) => !isInstanceWindow(item.harness_id))
  .map((item) => ({ harness_id: item.harness_id, name: item.name || item.harness_id }));

// 开工向导的候选名单**不能**用上面这份模块级快照：页面打开之后才注册的窗口
// （qoder）在快照里根本不存在，向导里就只剩「ADMIN 身份 + 已有项目成员」——
// 人看到的现象是"新注册的窗口没进名单"（P2-7）。所以向导每次打开前现读一次
// 注册表，规则集中在 opening-candidates.js 里。
let liveHarnesses = status?.harnesses || [];

async function refreshRosterForWizard() {
  const next = await formal('/api/formal/status', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  if (!next) return false;
  if (Array.isArray(next.harnesses)) liveHarnesses = next.harnesses;
  return true;
}

const wizardWindows = () => openingCandidateWindows(liveHarnesses);

// ---------------------------------------------------------------- 外壳

const app = $('#app');
app.innerHTML = `
  <header class="ao-topbar">
    <div class="ao-brand">
      <span class="ao-mark" aria-hidden="true">AO</span>
      <div class="ao-brand-text">
        <strong>Agent Office</strong>
        <span id="aoScope">协作控制台</span>
      </div>
    </div>
    <div class="ao-topbar-actions">
      <span class="ao-conn" id="aoConn"><i></i><span>正在连接平台…</span></span>
      <button class="ao-btn" id="aoStartBtn" type="button" hidden>开工配置</button>
      <button class="ao-btn" id="aoRefreshBtn" type="button" aria-label="刷新" title="重新读平台的数据，并重新探一遍额度池"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 6.2a8 8 0 0 1 13 3.3M4.9 14.5a8 8 0 0 0 13 3.3"/></svg><span>刷新</span></button>
      <span id="aoTopActions" class="ao-topbar-actions"></span>
      <button class="ao-btn" id="aoTerminalBtn" type="button" title="在本机开一个真终端：装 CLI、登录都要用到它">终端</button>
      <button class="ao-btn" id="aoLobbyBtn" type="button">项目列表</button>
      <span class="ao-user" title="你就是群主：项目里的事都由你拍板">群主</span>
    </div>
  </header>
  <main class="ao-main">
    <section class="ao-lobby" id="aoLobby"></section>
    <section class="ao-workspace flat-office" id="aoWorkspace" hidden></section>
    <section class="ao-workspace" id="aoRelay" hidden></section>
  </main>
  <div id="aoOpening"></div>
`;

// 顶栏的「刷新」：重读平台的数据，**并**重新探一遍额度池 ——
// 新增的免费额度、变成收费的额度，都要人知道。
$('#aoRefreshBtn')?.addEventListener('click', async () => {
  const button = $('#aoRefreshBtn');
  const label = button.querySelector('span');
  button.disabled = true;
  label.textContent = '刷新中…';
  try {
    if (!$('#aoLobby').hidden) {
      // 大厅有自己的数据：项目历史、平台项目、窗口名册、回收站与 CLI。
      await projectWorkspace.refresh();
    } else {
      await Promise.all([
        office?.refresh?.({ probe: true }),
        // 转接项目看的是信箱，不是平台任务：两页都叫「刷新」，各刷各的。
        relayView?.refresh?.(),
      ]);
    }
  } finally {
    button.disabled = false;
    label.textContent = '刷新';
  }
});

const connection = $('#aoConn');
const connectionText = connection.querySelector('span');

/** 顶栏的状态：平台连不连得上 + 几个窗口在线。 */
function paintConnection({ connected, online, offline } = {}) {
  if (connected === false) {
    connection.classList.remove('is-live');
    connection.classList.add('is-offline');
    connectionText.textContent = '未连接平台';
    return;
  }
  connection.classList.add('is-live');
  connection.classList.remove('is-offline');
  // 只报"有谁在跑"。「N 个没在跑」里绝大多数是**从未加入本项目**的登记窗口
  // （2026-11-26 走查：8 个在跑 · 15 个没在跑），它对当天的决定没有帮助，
  // 却和在线数一样响。没在跑的清单在右栏「可执行成员」里，要看去那里。
  const windows =
    online === undefined
      ? ''
      : online > 0
        ? ` · 窗口 ${online} 个在跑`
        : ' · 没有窗口在跑';
  connectionText.textContent = `已连接平台${windows}`;
}

paintConnection({ connected: Boolean(status?.connected) });

let activeProject = null;
let openingHost = null;
let office = null;
let officePending = null;
// 转接项目用的那一页（与办公室互斥：项目选了走哪条路，只有一个视图在跑）。
let relayView = null;

// ---------------------------------------------------------------- 开工配置

const openingCatalogFor = (project) => ({
  mode: 'formal',
  capacity: {
    max_workers: Math.max(1, memberCandidates.length),
    review_rounds_min: 1,
    review_rounds_max: 8,
  },
  local_agent: false, // 管理员只能是用户选的外部 Harness；本机 Agent 不是管理员
  // 实例表在**顶层**：手机向导要的是 `projects[]` 与 `instances[]` 两个平级数组。
  instances: memberCandidates.map((h) => ({
    instance_id: h.harness_id,
    display_name: h.name,
    brand: h.harness_id,
    available: true,
  })),
  projects: [
    {
      project_id: status?.project_id || '111',
      name: project ? openingProjectName(project.name) : '正式项目',
    },
  ],
});

async function submitFormalGoal(request, catalog) {
  const project = catalog.projects.find((item) => item.project_id === request.project_id);
  const projectName = openingProjectName(activeProject?.name || project?.name || '正式项目');
  // 目标按宿主与向导共同声明的上限裁剪；两者同源，正常输入不会被截断。
  const goal = String(request.goal ?? '').slice(0, OPENING_GOAL_MAX);
  const workers = (request.workers || []).filter(
    (harnessId) => !isAdministratorHarness({ harness_id: harnessId }, ADMIN_IDENTITY),
  );
  if (!workers.length) {
    throw new Error('没有可用于项目的成员窗口：管理员窗口不能作为执行者。');
  }
  // 群主只说一件事：项目目标。怎么拆成任务规格是管理员 Agent 的活，浏览器不再
  // 按成员数复制多份。机器可读的信封挂在 refs 上，群里那段话仍然是人话。
  const envelope = {
    goal_id: crypto.randomUUID(),
    project_name: projectName,
    goal,
    members: workers,
    max_tasks: Math.min(8, Math.max(3, workers.length)),
    admin: request.admin?.instance_id || ADMIN_IDENTITY || null,
  };
  const response = await formal('/api/formal/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Office-Formal': '1' },
    body: JSON.stringify({
      body: `项目目标（${projectName}）：${goal}\n管理员窗口将据此拆解任务；成员：${workers.join('、')}。`,
      refs: ['project-goal', `project-goal-json:${JSON.stringify(envelope)}`],
    }),
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'project_goal_post_failed');
  return {
    run_id: `formal-opening-${request.request_id}`,
    epoch: Date.now(),
    confirmed_config: { ...request, goal_id: envelope.goal_id, task_ids: [] },
    tasks: [],
  };
}

openingHost = mountOpeningHost({
  root: $('#aoOpening'),
  reducedMotion: false,
  catalog: openingCatalogFor(null),
  members: [],
  harnesses: adminCandidates.map((h) => ({ harness_id: h.harness_id, name: h.name })),
  administratorIds,
  onOpen() {},
  onPreview() {},
  onDispatch: submitFormalGoal,
  onReady(run) {
    // 把本次开工回执里的 task_id 记到项目上：办公室默认按项目过滤，
    // 不同项目的任务不能串在一起。
    if (activeProject && run.tasks?.length) {
      const taskIds = [
        ...new Set([
          ...(activeProject.taskIds || []),
          ...run.tasks.map((task) => task.task_id).filter(Boolean),
        ]),
      ];
      activeProject.taskIds = taskIds;
      projectWorkspace.updateProject(activeProject.id, { taskIds });
    }
    const receiptAdmin =
      run?.confirmed_config?.admin?.kind === 'harness'
        ? run.confirmed_config.admin.instance_id
        : null;
    openingHost.setAdminHarness?.(receiptAdmin || ADMIN_IDENTITY);
    // 目标已经交出去了：这个项目从此"已开工"（旧壳里这一步叫进入场景）。
    if (activeProject && activeProject.phase !== 'scene') {
      activeProject.phase = 'scene';
      document.body.dataset.projectPhase = 'scene';
      projectWorkspace.updateProject(activeProject.id, { phase: 'scene' });
    }
  },
});

// 向导候选：现读注册表 → 按规则重算实例表 → 再开。三个入口（顶栏、空项目里的
// 「去写第一件事」、新建项目后自动打开）都必须走这里，否则又退回模块级快照。
function applyWizardCandidates() {
  // 只把**基座窗口**（Claude Code、CodeBuddy……这些 CLI 本身）当候选。
  // 那个 CLI 再开一个身份（``codebuddy-member-1``、``架构 · Arch``）是**自己加的**
  // 窗口：它不是这个项目天然有的人，只是注册表里多了一行。全列出来，管理员
  // 窗口那一栏就变成一堵墙（2026-11-18）。
  //
  // 例外：**管理员窗口实例**（``codex-window-admin``、``Qoder · 管理员``）仍然留着 ——
  // 它们本来就是给项目当管理员的（见 opening-candidates.js 的说明：挡在候选之外
  // 会让人没法换管理员）。挡掉的是那些「成员身份」的实例。
  const windows = wizardWindows().filter(
    (item) => !isInstanceWindow(item.harness_id) || isAdministratorHarness(item),
  );
  openingHost?.setProjectAdminCandidates?.(
    windows.map((item) => item.harness_id),
    Object.fromEntries(windows.map((item) => [item.harness_id, item.name])),
  );
}

async function openWizard() {
  await refreshRosterForWizard();
  applyWizardCandidates();
  openingHost.open();
}

// ---------------------------------------------------------------- 项目大厅

const projectWorkspace = mountProjectWorkspace({
  root: $('#aoLobby'),
  // 窗口的在线/离线是**平台上的事实**（不是一律 online）。
  members: memberCandidates.map((h) => ({
    id: h.harness_id,
    name: h.name,
    role: '成员窗口',
    status: h.status === 'online' ? 'online' : 'offline',
  })),
  onOpenProject(project, { openAfterCreate = false } = {}) {
    activeProject = project;
    // 转接项目：没有任务、没有方案、没有开工配置。走另一页（只讲"在不在跑 / 几条线 /
    // 哪封没投出去"），而不是把派单那套界面摆给一个不走派单的项目看。
    const relayProject = project && project.mode === 'relay';
    openingHost?.setProjectContext(project.name);
    openingHost?.setProjectMembers(project.members || []);
    $('#aoScope').textContent = project.name || '协作控制台';
    $('#aoLobby').hidden = true;
    $('#aoWorkspace').hidden = relayProject;
    $('#aoRelay').hidden = !relayProject;
    // 转接没有「开工配置」（没有任务目标可写），所以这个按钮不放出来 ——
    // 留一个点了没事干的按钮比没有按钮更糟。
    $('#aoStartBtn').hidden = relayProject;
    // 页面所处的阶段（大厅 / 进场）：样式与冒烟脚本都看这个标记。
    document.body.dataset.projectPhase = project.phase || 'scene';
    pendingAdminHarness = ADMIN_IDENTITY;
    adminAgent?.setAdminHarness?.(ADMIN_IDENTITY);
    // 开工向导的**实例表**：按平台注册表现算（规则见 opening-candidates.js）。
    // 这里刻意不再拼 project.members —— 成员名单不是"平台上现在有哪些窗口"，
    // 拼进来正好会掩盖"新注册的窗口没进候选"这个缺陷（P2-7）。
    applyWizardCandidates();
    if (relayProject) {
      // 换项目时先把上一份转接视图收掉：它自己挂着 15 秒轮询，留着会一直读信箱。
      relayView?.destroy?.();
      relayView = mountRelayWorkspace({ root: $('#aoRelay'), project: () => activeProject });
    } else if (!office && !officePending) {
      // 办公室主体只在进项目时挂载：懒加载，首屏包不带这 8000 行。
      officePending = import('./flat-office.js')
        .then(({ mountFlatOffice }) => {
          officePending = null;
          office = mountFlatOffice({
            root: $('#aoWorkspace'),
            project: () => activeProject,
            // 空项目里那个「去写第一件事」的按钮：把人直接送到开工向导。
            onStart: () => void openWizard(),
            // 顶栏的状态（在线/离线）跟着每轮刷新变。
            onStatus: paintConnection,
            // 中途加入一个新的窗口：写进项目成员，办公室那边已经通知管理员了。
            onAddMember: (harnessId) => {
              if (!activeProject) return;
              const members = Array.from(new Set([...(activeProject.members || []), harnessId]));
              projectWorkspace.updateProject(activeProject.id, { members });
              activeProject = { ...activeProject, members };
              openingHost?.setProjectMembers(members);
            },
          });
        })
        .catch((error) => {
          officePending = null;
          console.error('[office] 办公室视图加载失败，再进一次项目可重试', error);
        });
    } else if (office) {
      void office.refresh();
    }
    if (openAfterCreate && !relayProject) void openWizard();
  },
});

// 旧的"手机开机向导"入口：欢迎块里那两句（开工 / 先看看场景）属于小样，
// 现在由顶栏的「开工配置」进入对话框。
openingHost.hideWelcome();
$('#aoStartBtn').addEventListener('click', () => void openWizard());
// 顶栏的「终端」：装 CLI 与登录都要用它（登录是交互式的，按钮面板替代不了，
// 所以给的是一台真本机 shell，见 docs/notes/terminal-design.md）。
// `sent` 记住这次页面停留里打过的命令：关掉再开，人还看得到自己点过什么。
//
// 按需加载：xterm 是把首屏包撑大一倍的量级，而大多数时候人不点这个按钮 ——
// 所以它只在第一次点「终端」时才下载（`npm run build` 会把它拆成独立 chunk）。
const sentCommands = [];
let mountPanel = null;
$('#aoTerminalBtn').addEventListener('click', () => {
  if (mountPanel) { mountPanel({ sent: sentCommands }); return; }
  void import('./terminal-panel.js')
    .then((module) => {
      mountPanel = module.mountTerminalPanel;
      mountPanel({ sent: sentCommands });
    })
    .catch(() => {
      // 加载失败要说清楚，不能让人点了没反应。
      window.alert('终端面板加载失败：刷新页面再试一次。');
    });
});

$('#aoLobbyBtn').addEventListener('click', () => {
  $('#aoLobby').hidden = false;
  $('#aoWorkspace').hidden = true;
  $('#aoStartBtn').hidden = true;
  $('#aoScope').textContent = '协作控制台';
  document.body.dataset.projectPhase = 'lobby';
  projectWorkspace.showLobby();
});

// 给冒烟脚本看的一个只读窗口：现在开了什么配置、ready 了几个人。
// （以前这套外壳是 3D 场景 + 手机，调试信息挂在 window 上；重构后仍然留着，
//   免得脚本只能靠截图猜。）
Object.defineProperty(window, 'officePreviewState', {
  configurable: true,
  get() {
    return {
      opening: openingHost?.debug?.() ?? null,
      project: activeProject
        ? { id: activeProject.id, name: activeProject.name, phase: activeProject.phase }
        : null,
      // 办公室的刷新入口：测试可以主动迫一次、看任务书会不会自己长出来。
      office: office ? { refresh: () => office.refresh() } : null,
    };
  },
});

// 平台助手（巡检 + 上报）不是管理员：它只读。入口放在顶栏，不跟项目入口混。
// 首屏不需要巡检面板：独立 chunk，异步加载完成即挂载（按钮晚一拍进顶栏）。
let adminAgent = null;
let pendingAdminHarness = ADMIN_IDENTITY;
import('./admin-agent.js').then(({ mountAdminAgent }) => {
  adminAgent = mountAdminAgent({
    launchArea: $('#aoTopActions'),
    phoneArea: null,
    members: memberCandidates.map((h) => ({ harness_id: h.harness_id, name: h.name })),
    bootstrap: true,
    adminHarness: pendingAdminHarness,
  });
});

// 平台没连上时，大厅里说清楚，别让人对着空界面猜。
if (!status?.connected) {
  const note = document.createElement('p');
  note.className = 'ao-lobby-note';
  note.textContent = '未连接正式平台：当前为本机界面，无法读取任务、方案与额度。';
  $('#aoLobby').prepend(note);
}
