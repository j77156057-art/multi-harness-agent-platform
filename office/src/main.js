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
import './opening-host.css';
import { OPENING_GOAL_MAX, openingProjectName } from './opening-meta.js';
import './flat-office.css';
import { mountProjectWorkspace, prefetchLobbyData } from './project-workspace.js';
// 转接页 JS 按需加载，但样式仍留在原来的级联位置（在 app-shell / 主题之前），
// 避免动态注入 CSS 晚于覆盖规则导致顺序翻转。
import './relay-workspace.css';
import { isAdministratorHarness, isInstanceWindow, isPlatformAssistantHarness } from './harness-roles.js';
import { openingCandidateWindows } from './opening-candidates.js';
// 终端面板按需 import（见下面「终端」按钮）；这里不静态引入 xterm。
import './app-shell.css';
import './moyu-theme.css';
import './workspace-refine.css';
import { formal } from './formal-api.js';
const $ = (selector) => document.querySelector(selector);

// ---------------------------------------------------------------- 平台状态

// 大厅的只读请求与 `/status` 同时发出：平台项目不再排在整个状态接口之后串行等待。
const lobbyPrefetch = prefetchLobbyData();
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
    } else if (!$('#aoWorkspace').hidden) {
      // 只刷当前看得见的那一页；隐藏的办公室/转接不再在后台各跑一轮。
      await office?.refresh?.({ probe: true });
    } else if (!$('#aoRelay').hidden) {
      // 转接项目看的是信箱，不是平台任务。
      await relayView?.refresh?.();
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
    connection.title = '未连接平台';
    connection.setAttribute('aria-label', '未连接平台');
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
  // 窄屏会截断这行（只保留完整文案的可访问名与悬停提示）。
  connection.title = connectionText.textContent;
  connection.setAttribute('aria-label', connectionText.textContent);
}

paintConnection({ connected: Boolean(status?.connected) });

let activeProject = null;
let openingHost = null;
let openingPromise = null;
let openingContext = null;
let openingMembers = [];
let openingAdminCandidates = { ids: [], names: {} };
let office = null;
let officePending = null;

// 懒加载的办公室模块失败时，不能只留一片空白：给出原因和可点的重试。
// 只有当前没有已挂载实例时才接管 #aoWorkspace，避免把正常界面换成报错页。
function showOfficeLoadFailure(error, retry) {
  const host = $('#aoWorkspace');
  if (!host || office) return;
  host.replaceChildren();
  const box = document.createElement('div');
  box.setAttribute('role', 'alert');
  box.style.cssText =
    'max-width:560px;margin:72px auto;padding:24px;border:1px solid #E4DED2;border-radius:14px;background:#FFFDF9;color:#2B2621;line-height:1.7;';
  const title = document.createElement('h2');
  title.textContent = '办公室视图没能加载';
  title.style.cssText = 'margin:0 0 8px;font-size:20px;';
  const detail = document.createElement('p');
  detail.textContent = `模块下载失败：${String((error && error.message) || error)}。项目数据没有丢失，可以稍后重试或刷新页面。`;
  detail.style.cssText = 'margin:0 0 16px;color:#5B5348;';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'project-new primary';
  button.textContent = '重试加载';
  button.addEventListener('click', () => {
    button.disabled = true;
    button.textContent = '加载中…';
    retry();
  });
  box.append(title, detail, button);
  host.append(box);
}
let adminAgent = null;
let adminAgentPromise = null;
let pendingAdminHarness = ADMIN_IDENTITY;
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

function syncOpeningProject(project) {
  openingContext = project?.name || null;
  openingMembers = Array.isArray(project?.members) ? [...project.members] : [];
  if (!openingHost) return;
  if (openingContext) openingHost.setProjectContext(openingContext);
  openingHost.setProjectMembers(openingMembers);
}

// 开工向导 + 手机向导组件占首屏包近一半（约 67 KB 源码），但只有点「开工配置」
// 或新建项目后才用得到；按需加载，首次点击时再下载。CSS 留在 main 静态导入里，
// 保持 README 规定的级联顺序，不把样式顺序问题带进来。
async function ensureOpeningHost() {
  if (openingHost) return openingHost;
  if (!openingPromise) {
    openingPromise = (async () => {
      await import('../contributions/office-opening-phone/office-opening-phone.js');
      const { mountOpeningHost } = await import('./opening-host.js');
      const host = mountOpeningHost({
        root: $('#aoOpening'),
        reducedMotion: false,
        catalog: openingCatalogFor(openingContext ? { name: openingContext } : null),
        members: openingMembers,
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
          openingHost?.setAdminHarness?.(receiptAdmin || ADMIN_IDENTITY);
          // 目标已经交出去了：这个项目从此"已开工"（旧壳里这一步叫进入场景）。
          if (activeProject && activeProject.phase !== 'scene') {
            activeProject.phase = 'scene';
            document.body.dataset.projectPhase = 'scene';
            projectWorkspace.updateProject(activeProject.id, { phase: 'scene' });
          }
        },
      });
      openingHost = host;
      host.hideWelcome();
      if (openingContext) host.setProjectContext(openingContext);
      host.setProjectMembers(openingMembers);
      host.setProjectAdminCandidates(
        openingAdminCandidates.ids,
        openingAdminCandidates.names,
      );
      if (pendingAdminHarness) host.setAdminHarness?.(pendingAdminHarness);
      return host;
    })().catch((error) => {
      openingPromise = null;
      openingHost = null;
      throw error;
    });
  }
  return openingPromise;
}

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
  openingAdminCandidates = {
    ids: windows.map((item) => item.harness_id),
    names: Object.fromEntries(windows.map((item) => [item.harness_id, item.name])),
  };
  openingHost?.setProjectAdminCandidates?.(
    openingAdminCandidates.ids,
    openingAdminCandidates.names,
  );
}

async function openWizard() {
  const button = $('#aoStartBtn');
  const label = button ? button.textContent : '';
  if (button && !button.hidden) {
    button.disabled = true;
    button.textContent = '正在打开…';
  }
  try {
    await refreshRosterForWizard();
    applyWizardCandidates();
    const host = await ensureOpeningHost();
    if (openingContext) host.setProjectContext(openingContext);
    host.setProjectMembers(openingMembers);
    host.setProjectAdminCandidates(
      openingAdminCandidates.ids,
      openingAdminCandidates.names,
    );
    host.open();
  } catch (error) {
    console.error('[office] 开工配置加载失败', error);
    window.alert('开工配置加载失败：请刷新页面后重试。');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

// ---------------------------------------------------------------- 项目大厅

// 转接视图同属低频页面：只有打开转接项目时才下载它的脚本与样式。
async function mountRelayView(project) {
  const el = $('#aoRelay');
  el.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'ao-lobby-note';
  loading.textContent = '正在打开发件箱…';
  el.append(loading);
  try {
    const { mountRelayWorkspace } = await import('./relay-workspace.js');
    if (activeProject !== project || activeProject?.mode !== 'relay') return;
    relayView = mountRelayWorkspace({ root: el, project: () => activeProject });
    loading.remove();
  } catch (error) {
    if (activeProject !== project || activeProject?.mode !== 'relay') return;
    console.error('[office] 转接视图加载失败', error);
    el.replaceChildren();
    const note = document.createElement('p');
    note.className = 'ao-lobby-note';
    note.textContent = `转接视图加载失败：${String(error?.message || error)}。刷新页面后重试。`;
    el.append(note);
  }
}

const projectWorkspace = mountProjectWorkspace({
  root: $('#aoLobby'),
  initialStatus: status,
  prefetchedLobby: lobbyPrefetch,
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
    syncOpeningProject(project);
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
    // 懒加载的办公室模块：失败可重试；成功挂载后由办公室自己刷新。
    const mountOffice = () => {
      if (office || officePending) return;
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
            // 中途加入/移出一个窗口：成员关系已由办公室先落盘，这里同步本地项目记录
            // 与开工向导的人选，不能只改其中一处。
            onAddMember: (harnessId) => {
              if (!activeProject) return;
              const members = Array.from(new Set([...(activeProject.members || []), harnessId]));
              projectWorkspace.updateProject(activeProject.id, { members });
              activeProject = { ...activeProject, members };
              syncOpeningProject(activeProject);
            },
            onRemoveMember: (harnessId) => {
              if (!activeProject) return;
              const members = (activeProject.members || []).filter(
                (id) => String(id) !== String(harnessId),
              );
              projectWorkspace.updateProject(activeProject.id, { members });
              activeProject = { ...activeProject, members };
              syncOpeningProject(activeProject);
            },
          });
        })
        .catch((error) => {
          officePending = null;
          console.error('[office] 办公室视图加载失败，可点重试重新加载', error);
          showOfficeLoadFailure(error, mountOffice);
        });
    };
    if (relayProject) {
      // 换项目时先把上一份转接视图收掉：它自己挂着 15 秒轮询，留着会一直读信箱。
      relayView?.destroy?.();
      relayView = null;
      void mountRelayView(project);
    } else {
      // 从转接项目切回派单项目时也要收掉信箱轮询，不能让它留在后台继续读。
      relayView?.destroy?.();
      relayView = null;
      $('#aoRelay').replaceChildren();
      // 办公室主体只在进项目时挂载：懒加载，首屏包不带这 8000 行。
      if (!office && !officePending) {
        mountOffice();
      } else if (office) {
        void office.refresh();
      }
    }
    if (openAfterCreate && !relayProject) void openWizard();
  },
});

$('#aoStartBtn').addEventListener('click', () => void openWizard());
const warmWizard = () => { void ensureOpeningHost().catch(() => {}); };
$('#aoStartBtn').addEventListener('pointerenter', warmWizard, { once: true });
$('#aoStartBtn').addEventListener('focus', warmWizard, { once: true });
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
  $('#aoRelay').hidden = true;
  $('#aoStartBtn').hidden = true;
  $('#aoScope').textContent = '协作控制台';
  document.body.dataset.projectPhase = 'lobby';
  // 离开转接页就收掉它的 15 秒轮询；再次打开这个项目会重新挂载。
  relayView?.destroy?.();
  relayView = null;
  $('#aoRelay').replaceChildren();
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
// 首屏只保留顶栏里的按钮占位（index.html），巡检面板的 41 KB chunk 在第一次
// 悬停/聚焦/点击时才下载；这样既不拖慢首屏，按钮也不会在加载后把顶栏挤位移。
function ensureAdminAgent() {
  if (adminAgent) return Promise.resolve(adminAgent);
  if (!adminAgentPromise) {
    adminAgentPromise = import('./admin-agent.js')
      .then(({ mountAdminAgent }) => {
        adminAgent = mountAdminAgent({
          launchArea: $('#aoTopActions'),
          phoneArea: null,
          buttonElement: $('#adminAgentBtn'),
          members: memberCandidates.map((h) => ({ harness_id: h.harness_id, name: h.name })),
          bootstrap: true,
          adminHarness: pendingAdminHarness,
        });
        adminAgent?.setAdminHarness?.(pendingAdminHarness);
        return adminAgent;
      })
      .catch((error) => {
        adminAgentPromise = null;
        throw error;
      });
  }
  return adminAgentPromise;
}
const adminAgentBtn = $('#adminAgentBtn');
if (adminAgentBtn) {
  const warmAdminAgent = () => { void ensureAdminAgent().catch(() => {}); };
  adminAgentBtn.addEventListener('pointerenter', warmAdminAgent, { once: true });
  adminAgentBtn.addEventListener('focus', warmAdminAgent, { once: true });
  adminAgentBtn.addEventListener('click', () => {
    if (adminAgent) return; // 挂载后的监听器会打开面板
    void ensureAdminAgent()
      .then((agent) => agent.open())
      .catch(() => window.alert('巡检与上报加载失败：刷新页面后重试。'));
  });
}

// 平台没连上时，大厅里说清楚，别让人对着空界面猜。
if (!status?.connected) {
  const note = document.createElement('p');
  note.className = 'ao-lobby-note';
  note.textContent = '未连接正式平台：当前为本机界面，无法读取任务、方案与额度。';
  $('#aoLobby').prepend(note);
}
