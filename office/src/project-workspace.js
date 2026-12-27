import './project-workspace.css';
import { baseHarnessOf, isAdministratorHarness, isInstanceWindow, isPlatformAssistantHarness } from './harness-roles.js';
// 安装方式与状态的说法跟办公室那一屏共用一份（同一条 CLI 在两处不能有两种说法）。
import { drivenLine, guidanceOnly, hostLine, installGroupsHtml, summaryLine } from './harness-install.js';
import { probedAtLine, readInstallCache, writeInstallCache } from './install-cache.js';
import { formal } from './formal-api.js';
import { escapeHtml } from './html-escape.js';
import { fullTime, nowTime } from './time-format.js';
import {
  duplicateNameCounts,
  findLocalProjectForPlatform,
  localProjectPatchFromPlatform,
  localProjectReconcileTargets,
  mergePlatformProjects,
  platformProjectMembership,
  projectLabelWithId,
  reconcileLocalProjects,
  visiblePlatformProjects,
} from './project-matching.js';
const clone = value => structuredClone(value);

// 大厅首屏的只读请求可以在 shell 的 `/status` 还没回来时先发出去：
// 它们与 `/status` 并行，不再等状态回来后再串行等 `/projects` / `/tasks`。
// 失败时带上可读原因，由调用方按原来的错误口径显示；不把失败变成空列表。
const lobbyResponse = (url, options = {}) =>
  formal(url, { cache: 'no-store', ...options }).catch((error) => ({
    ok: false,
    status: 0,
    prefetchError: String((error && error.message) || error),
  }));

// 平台项目列表（含回收站）的唯一读取入口：预取与对账前的确认请求走同一份错误口径。
const readFormalProjects = () => lobbyResponse('/api/formal/projects?include_trashed=1');

/**
 * 严格读取 `/projects` 的返回：只有 HTTP 2xx、JSON 是对象且含 `projects` 数组
 * （行结构也合法）才算“平台明确返回了列表”。其余一律是读取失败——调用方据此
 * 保留本地历史与原有平台列表，并把失败当成“没有项目”会误删入口。
 */
async function readFormalProjectsResponse(response) {
  if (!response) return { ok: false, reason: '网络错误或预取失败' };
  if (response.prefetchError) return { ok: false, reason: `网络错误（${response.prefetchError}）` };
  if (!response.ok) return { ok: false, reason: `HTTP ${response.status || 0}` };
  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, reason: '响应不是有效 JSON' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.projects)) {
    return { ok: false, reason: '响应缺少 projects 数组' };
  }
  if (!platformProjectMembership(data.projects)) {
    return { ok: false, reason: 'projects 列表格式无效' };
  }
  return { ok: true, rows: data.projects };
}

export function prefetchLobbyData() {
  return {
    recoverable: Promise.all([
      readFormalProjects(),
      lobbyResponse('/api/formal/tasks?basic=1'),
    ]),
    repoRelay: lobbyResponse('/api/formal/relay/overview'),
    installers: lobbyResponse('/api/formal/installers?probe_local=false'),
  };
}

// 项目历史必须跨刷新保留。此前它只活在这个模块的数组里：刷新、换标签页或
// 返回首页后项目就消失，看起来像平台把项目弄丢了。现在把项目元数据写进
// 同源 localStorage；真正的任务与场景仍以平台回执为准，这里只保存入口上下文。
const PROJECTS_KEY = 'agent-office.projects.v1';
/** 回收站保留几天（与平台侧清扫同一个口径：满 7 天彻底删除）。 */
const TRASH_DAYS = 7;
const ACTIVE_PROJECT_KEY = 'agent-office.active-project.v1';

//: 项目历史读不出来时**不许**把它当成「本来就没有」。
//:
//: 以前这里 catch 掉解析错误就返回空数组，下一次写回就把整份历史覆盖成空的 ——
//: 那份原串是唯一的记录，覆盖它等于把「读坏了」变成「从来没有过」
//: （2026-11-19 真机复核，与后端 user_keys 那次事故同构）。
let storedProjectsBroken = false;
let storedProjectsRaw = '';

function readStoredProjects() {
  try {
    const raw = localStorage.getItem(PROJECTS_KEY);
    if (!raw) {
      storedProjectsBroken = false;
      storedProjectsRaw = '';
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not a list');
    storedProjectsBroken = false;
    storedProjectsRaw = '';
    return parsed
      .filter(project => project && typeof project.id === 'string' && typeof project.name === 'string')
      .map(project => ({
        ...project,
        index: String(project.index || '').padStart(2, '0'),
        createdAt: typeof project.createdAt === 'string' && project.createdAt
          ? project.createdAt
          : nowTime(),
        phase: project.phase === 'scene' ? 'scene' : 'phone',
        source: project.source === 'mock' ? 'mock' : 'platform',
        members: Array.isArray(project.members) ? project.members : [],
        taskIds: Array.isArray(project.taskIds) ? project.taskIds : [],
      }));
  } catch {
    // 读不动就是读不动：把原文留着，等人来看，不当成「没有项目」。
    storedProjectsBroken = true;
    try { storedProjectsRaw = String(localStorage.getItem(PROJECTS_KEY) || ''); } catch { storedProjectsRaw = ''; }
    return [];
  }
}

function readStoredActiveId() {
  try { return localStorage.getItem(ACTIVE_PROJECT_KEY); } catch { return null; }
}

function nextSequence(projects) {
  return projects.reduce((max, project) => {
    const match = /^project-(\d+)$/.exec(project.id || '');
    return Math.max(max, match ? Number(match[1]) : 0);
  }, 0);
}

export function mountProjectWorkspace({ root, onOpenProject, members = [], initialStatus = null, prefetchedLobby = null }) {
  let projects = readStoredProjects();
  let sequence = nextSequence(projects);
  let activeId = readStoredActiveId();
  let lobbyPrefetch = prefetchedLobby;
  function takePrefetchedLobby(key) {
    if (!lobbyPrefetch || !lobbyPrefetch[key]) return null;
    const pending = lobbyPrefetch[key];
    delete lobbyPrefetch[key];
    return pending;
  }
  // 回收站：移除了但还能找回的平台项目（7 天）。读不到就是空，不编。
  let trashed = [];
  // 最近一次明确成功的平台 **有效** 项目行：后续读取失败时保留它，不把“读失败”
  // 当成“平台没有项目”。
  let platformProjectRows = [];
  let state_trashError = '';
  let platformError = '';
  // 最近一次成功对账移除的陈旧入口提示；下一次成功加载按新结果更新/清除。
  let reconcileNotice = '';
  // 每次 loadRecoverableProject 的序号：只允许最新一轮写入平台/本地数据。
  let lobbyLoadSeq = 0;
  // 大厅首屏三段异步内容（本机历史/仓库项目、平台项目、工具清单）各自加载；
  // 数据未到之前用与成品同高的占位，不先闪「还没有项目」再把页面推下去。
  let projectDataLoaded = false;
  let repoRelayLoaded = false;
  let formalStatusError = '';
  let repoRelayError = '';
  // 新项目建好后，哪些成员**没能在新项目的群里起起来**。起不起来的窗口领不到
  // 这个群的活 —— 界面不说，人就只会看到「任务派出去没人领」。
  let memberStartError = '';
  // 建项目是多步写（项目 → 主群 → 成员 → worker）；一次只允许一笔在途，
  // 并且用同一个幂等键重试同一笔，避免双击变成两个平台项目。
  let createBusy = false;
  let createKey = '';
  function newCreateKey() {
    try {
      if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
      }
    } catch {}
    return `create-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  if (!projects.some(project => project.id === activeId)) activeId = null;
  const persistProjects = () => {
    try {
      // 原来那份读坏了：先把它挪到备份 key，再写新的 —— **不覆盖唯一的那份记录**。
      if (storedProjectsBroken && storedProjectsRaw) {
        try { localStorage.setItem(`${PROJECTS_KEY}.bak`, storedProjectsRaw); } catch {}
      }
      localStorage.setItem(PROJECTS_KEY, JSON.stringify(projects));
    } catch {}
  };
  const persistActive = () => {
    try {
      if (activeId) localStorage.setItem(ACTIVE_PROJECT_KEY, activeId);
      else localStorage.removeItem(ACTIVE_PROJECT_KEY);
    } catch {}
  };

  root.innerHTML = `
    <section class="project-lobby" aria-labelledby="projectLobbyTitle">
      <div class="project-lobby-body">
        <header class="project-lobby-copy">
          <p class="project-instance-note" data-instance-note hidden></p>
          <p class="project-instance-note" data-lobby-error role="alert" hidden></p>
          <div class="project-lobby-heading"><div><h1 id="projectLobbyTitle">项目空间</h1><p class="project-lobby-description">从目标到合入，让每个 Agent 的交付都有据可查。</p><div class="project-lobby-ledger" aria-label="交付流程"><span>目标</span><i></i><span>执行</span><i></i><span>验证</span><i></i><span>合入</span></div></div>
            <div class="project-lobby-actions"><button type="button" class="project-connect" data-open-connections><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8m-4-4v4"/></svg>连接工作窗口</button><button type="button" class="project-new primary" data-new-project><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span>新建项目</span></button></div>
          </div>
        </header>
        <div class="project-lobby-side">
          <section class="project-history" aria-labelledby="projectHistoryTitle"><div class="project-section-head"><div><h2 id="projectHistoryTitle">项目历史</h2><p>继续上次的工作，或开启一段新的协作。</p></div><span data-count>0 个项目</span></div><div class="project-history-list" data-history><div class="project-empty" data-empty><span class="project-empty-icon" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M7 15a3 3 0 0 1 3-3h10l4 5h14a3 3 0 0 1 3 3v17a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3V15Z"/><path d="M7 23h34M19 31h10"/></svg></span><strong>还没有项目</strong><span>点击「新建项目」，添加成员并设定第一个目标。</span><button type="button" class="project-recover" data-recover-project hidden></button></div></div></section>
          <section class="project-platform" data-platform hidden aria-labelledby="projectPlatformTitle">
            <div class="project-section-head"><div><h2 id="projectPlatformTitle">平台上已有的项目</h2><p>来自正式平台的协作项目，直接打开即可，无需重新创建。</p></div><span data-platform-count></span></div>
            <div class="project-platform-list" data-platform-list></div>
          </section>
          <section class="project-tools" aria-labelledby="projectToolsTitle">
            <div class="project-section-head"><div><h2 id="projectToolsTitle">本机可用的工具</h2><p>平台通过各家 CLI 执行任务。缺少的 CLI 在这里按官方方式安装，登录后即可使用。</p></div><span data-tools-count></span></div>
            <p class="project-tools-summary" data-tools-summary role="status">正在读取各 CLI 的官方安装方式…</p>
            <div class="project-tools-list" data-tools-list></div>
            <div class="project-tools-actions"><button type="button" data-probe-tools>探测这台机器</button><span data-tools-host></span></div>
          </section>
        </div>
        <aside class="project-onboarding" aria-labelledby="projectOnboardingTitle">
          <span class="project-onboarding-label">快速开始</span><h2 id="projectOnboardingTitle">从一个项目开始</h2><p>你确定方向，管理员拆解任务，成员窗口协同执行。</p>
          <ol class="project-lobby-steps" aria-label="新建项目流程"><li><span>1</span><div><strong>建立项目</strong><p>点击「新建项目」，填写项目名称并指定参与成员</p></div></li><li><span>2</span><div><strong>明确目标</strong><p>创建后进入「开工配置」，描述项目目标</p></div></li><li><span>3</span><div><strong>开始协作</strong><p>在开工向导中指定管理员与成员，由管理员细化并分派任务</p></div></li></ol>
          <div class="project-onboarding-status"><span>工作窗口</span><p class="project-lobby-hint" data-worker-hint hidden></p></div>
        </aside>
      </div>
      <footer class="project-lobby-foot"><span>项目历史保存在当前浏览器</span><span>正式任务与协作状态以平台为准</span></footer>
    </section>`;

  // 4176 是跨提供方评审实例，和 4174 不同源，项目历史本来就不共享。这里把
  // 事实写明，避免用户看到「0 个项目」以为项目被平台弄丢了。
  const instanceNote = root.querySelector('[data-instance-note]');
  const lobbyError = root.querySelector('[data-lobby-error]');
  function renderLobbyError() {
    const errors = [platformError, formalStatusError, state_trashError, repoRelayError, memberStartError].filter(Boolean);
    // 项目历史读不出来要说出来：原来那份已经留在 ``agent-office.projects.v1.bak``，
    // 没有被覆盖掉。默默显示「0 个项目」会让人以为平台把项目弄丢了。
    if (storedProjectsBroken) {
      errors.push('项目历史读不出来（原文已留在 agent-office.projects.v1.bak，没有被覆盖）');
    }
    const messages = [...errors];
    if (reconcileNotice) messages.push(reconcileNotice);
    lobbyError.hidden = messages.length === 0;
    lobbyError.textContent = messages.join('；');
  }
  const reviewInstance = location.port === '4176' || new URLSearchParams(location.search).get('mode') === 'review';
  if (reviewInstance) {
    instanceNote.hidden = false;
    instanceNote.append('这是独立评审实例，不共享 4174 的项目历史。项目创建与日常协作请回 ');
    const link = document.createElement('a');
    link.href = `${location.protocol}//${location.hostname}:4174/`;
    link.textContent = '4174';
    instanceNote.append(link, '。');
  }

  const dialog = document.createElement('dialog');
  dialog.className = 'harness-dialog';
  dialog.setAttribute('aria-labelledby', 'harnessDialogTitle');
  dialog.innerHTML = `
    <header class="harness-dialog-head"><div><span class="eyebrow">CONNECTIONS</span><h2 id="harnessDialogTitle">连接工作窗口</h2><p>这里检查本机装了哪些 AI 工具、能不能连上模型，并把它们登记为可执行任务的窗口。</p></div><button type="button" data-close-connections aria-label="关闭">关闭</button></header>
    <div class="harness-tools"><button type="button" data-refresh-connections>重新检测</button><span data-connection-summary role="status">正在扫描本机…</span></div>
    <section class="harness-list" data-harness-list aria-label="Harness 列表"></section>
    <section class="harness-base" aria-labelledby="harnessBaseTitle"><div><span class="eyebrow">BASE HARNESS</span><h3 id="harnessBaseTitle">登记基座 Harness</h3><p>把平台内置适配器登记为正式基座；只有基座登记后，才能为它注册独立成员窗口。适配器与能力由服务端模板决定，浏览器只选择名称。</p></div><div class="harness-base-form"><label>基座 Harness<select data-base-source><option value="">读取可登记基座…</option></select></label><button type="button" data-register-base>登记基座</button></div><p class="harness-help" data-base-result role="status">登记写入正式注册表，同一版本可重复提交。</p></section>
    <section class="harness-register" aria-labelledby="harnessRegisterTitle"><div><span class="eyebrow">FORMAL WINDOWS</span><h3 id="harnessRegisterTitle">注册同一 Harness 的新窗口</h3><p>为 Codex、Qoder 或其他已注册 Harness 创建独立成员身份。注册后需在该窗口启动对应 worker。</p></div><div class="harness-register-form"><label>基础 Harness<select data-register-source><option value="">读取正式注册表…</option></select></label><label>窗口实例 ID<input data-register-instance placeholder="codex-member-1" maxlength="100" spellcheck="false"></label><label>显示名称<input data-register-name placeholder="Codex CLI · 成员1" maxlength="120"></label><button type="button" data-register-harness>注册窗口</button></div><p class="harness-help" data-register-result role="status">注册只复制后端已登记的能力与适配器，不在浏览器保存 token。</p></section>
    <section class="model-connection"><div><span class="eyebrow">MODEL ENDPOINT</span><h3>模型端点</h3></div><div class="model-connection-form"><label>连接类型<select data-transport><option value="local_ollama">本地 Ollama</option><option value="openai_compatible">OpenAI 兼容端口</option></select></label><label>Harness<select data-model-harness></select></label><label>端点<input data-endpoint value="http://127.0.0.1:11434" spellcheck="false"></label><label>模型<select data-model><option value="">先检测可用模型</option></select></label><button type="button" data-test-endpoint>测试连接</button></div><p class="harness-help" data-model-result>不会把 API 密钥发送到浏览器。本机端口仅允许 loopback；云端模型登录由对应 CLI 自己管理。</p></section>
    <p class="harness-boundary">CLI 安装不等于账号已登录；模型可调用不等于已注册正式派发。正式任务只会路由到后端真实注册并在线的 Harness。</p>`;
  root.append(dialog);

  // Creating a project used to happen inline: the lobby showed a permanent
  // "新建项目配置" form *next to* the "新建项目" button, the button only read
  // those fields, and the user then had to find "进入开工配置" a second time.
  // The form is now a real step behind the button, and confirming it opens the
  // opening wizard directly.
  const createDialog = document.createElement('dialog');
  createDialog.className = 'project-create-dialog';
  createDialog.setAttribute('aria-labelledby', 'projectCreateTitle');
  createDialog.innerHTML = `
    <header class="project-create-head"><div><span class="eyebrow">PROJECT SETUP</span><h2 id="projectCreateTitle">项目配置</h2><p data-create-lead>填写后直接进入开工配置，无需再次点击。</p></div><button type="button" class="project-create-close" data-close-create aria-label="关闭">×</button></header>
    <div class="project-create-body"><label>项目名称<input data-project-name value="GAME-COLLAB" maxlength="80" autocomplete="off"></label><label>运行数据源<select data-project-source><option value="platform">正式平台</option><option value="mock">演示沙盘</option></select></label><fieldset class="project-create-modes"><legend>协作方式</legend><div data-project-modes><label class="project-create-mode"><input type="radio" name="project-mode" value="dispatch" checked><span><b>派单协作</b><small>平台拆解任务、分派、校验并合入。目标与成员在开工配置里指定。</small></span></label><label class="project-create-mode"><input type="radio" name="project-mode" value="relay"><span><b>转接</b><small>平台只当邮局：成员之间写信转达，不建任务、不开工作树、不判内容。</small></span></label></div></fieldset><fieldset data-dispatch-only><legend>执行成员（成员窗口）—— 不含管理员；管理员在开工向导中指定</legend><div data-project-members></div></fieldset>
<fieldset class="project-added-windows" data-added-only><legend>自己加的窗口（可删除）</legend>
<p class="project-create-hint">同一个 CLI 再开一个身份时登记在这里。它们不是某个项目天然有的人 —— 加错了可以删掉。</p>
<div data-added-windows></div></fieldset><p class="project-create-scope" data-project-scope>正在读取正式项目范围…</p></div>
    <footer class="project-create-foot"><span data-create-hint>创建后将直接打开该项目的开工配置。</span><button type="button" class="project-new primary" data-confirm-create>创建并进入开工配置</button></footer>`;
  root.append(createDialog);


  const history = root.querySelector('[data-history]');
  const empty = root.querySelector('[data-empty]');
  const recoverButton = root.querySelector('[data-recover-project]');
  const count = root.querySelector('[data-count]');
  const connectionList = dialog.querySelector('[data-harness-list]');
  const summary = dialog.querySelector('[data-connection-summary]');
  const modelHarness = dialog.querySelector('[data-model-harness]');
  const transport = dialog.querySelector('[data-transport]');
  const endpoint = dialog.querySelector('[data-endpoint]');
  const modelSelect = dialog.querySelector('[data-model]');
  const modelResult = dialog.querySelector('[data-model-result]');
  const registerSource = dialog.querySelector('[data-register-source]');
  const registerInstance = dialog.querySelector('[data-register-instance]');
  const registerName = dialog.querySelector('[data-register-name]');
  const registerButton = dialog.querySelector('[data-register-harness]');
  const registerResult = dialog.querySelector('[data-register-result]');
  const baseSource = dialog.querySelector('[data-base-source]');
  const baseButton = dialog.querySelector('[data-register-base]');
  const baseResult = dialog.querySelector('[data-base-result]');
  const projectName = createDialog.querySelector('[data-project-name]');
  const projectSource = createDialog.querySelector('[data-project-source]');
  const projectMembers = createDialog.querySelector('[data-project-members]');
  const addedWindows = createDialog.querySelector('[data-added-windows]');
  // 管理员与普通成员都由 Harness 担任：新建项目不再问「进入身份」，管理员在开工
  // 向导里从已注册窗口里挑。
  const projectScope = createDialog.querySelector('[data-project-scope]');
  let connectionState = null;
  let formalState = null;
  // 旧版本的项目只活在内存里；升级后第一次打开大厅时，可以从正式任务按项目名
  // 恢复最近一个项目。按钮只在没有本地历史时出现，且不写平台 project_id。
  let recoverable = null;
  // 平台上已有的项目（按任务标题的「项目名 · 」前缀归堆）。
  let platformProjects = [];
  // 仓库里写明的转接项目（`relay/project.json`）。为什么大厅要认它：转接的信在仓库里，
  // 项目只活在浏览器 localStorage 里的话，换一台机器 clone 下来就是"这台浏览器没记录"，
  // 而信箱里明明有线程和退回 —— 界面说"还没有项目"就是撒谎。
  let repoRelayProject = null;
  let repoRelayNote = '';

  let renderedPlatformSignature = null;
  // 异步按钮在等待期间会被禁用（焦点会掉到 body）；先记住它原本的焦点键，
  // 等数据回来重画列表时再按这个键把焦点送回原按钮（或它的合理落点）。
  let pendingListFocusKey = '';

  function captureListFocus(container) {
    const active = document.activeElement;
    if (!container || !active || !container.contains(active)) return null;
    const key = active instanceof HTMLElement ? active.dataset.focusKey : '';
    return key ? { key } : null;
  }

  function fallbackFocusKeys(key) {
    const cut = key.lastIndexOf(':');
    if (cut < 0) return [];
    const owner = key.slice(0, cut);
    const action = key.slice(cut + 1);
    if (action === 'rename-input' || action === 'rename-cancel' || action === 'rename-submit') {
      return [`${owner}:rename`];
    }
    if (action === 'remove-cancel' || action.startsWith('remove-')) {
      return [`${owner}:remove`, `${owner}:open`];
    }
    if (key.startsWith('trash:') && action === 'restore') {
      return [`platform:${owner.slice('trash:'.length)}:open`];
    }
    return [];
  }

  function focusByKey(container, key) {
    for (const node of container.querySelectorAll('[data-focus-key]')) {
      if (node.dataset.focusKey === key) {
        node.focus({ preventScroll: true });
        return true;
      }
    }
    return false;
  }

  function restoreListFocus(snapshot, container) {
    if (!snapshot || !snapshot.key) return;
    const keys = [snapshot.key, ...fallbackFocusKeys(snapshot.key)];
    for (const key of keys) {
      if (focusByKey(container, key)) return;
      if (container !== root && focusByKey(root, key)) return;
    }
    // 被聚焦的那一项已经不在了（移除、找回……）：把焦点交给最接近的可操作项。
    root
      .querySelector('.project-card-open, .project-platform-open, [data-new-project]')
      ?.focus?.({ preventScroll: true });
  }

  function renderPlatformProjects() {
    const section = root.querySelector('[data-platform]');
    const list = root.querySelector('[data-platform-list]');
    const count = root.querySelector('[data-platform-count]');
    if (!section || !list) return;
    if (!projectDataLoaded) {
      if (renderedPlatformSignature === 'loading') return;
      renderedPlatformSignature = 'loading';
      section.hidden = false;
      count.textContent = '读取中…';
      list.replaceChildren();
      for (let index = 0; index < 2; index += 1) {
        const row = document.createElement('div');
        row.className = 'project-platform-item is-skeleton';
        row.setAttribute('aria-hidden', 'true');
        row.innerHTML = '<div class="project-platform-main"><span class="flat-skeleton"></span><span class="flat-skeleton"></span></div>';
        list.append(row);
      }
      return;
    }
    // 已在项目历史里的同名项目不再重复列一遍：点开过的平台项目会从「平台上已有的项目」
    // 移到「项目历史」，操作入口只有一个。
    const visible = visiblePlatformProjects(platformProjects, projects);
    const signature =
      visible
        .map((project) => `${project.project_id}:${project.name}:${project.count}`)
        .join('\u0001') +
      `|${visible.length}`;
    if (signature === renderedPlatformSignature) return;
    const focus = captureListFocus(list);
    renderedPlatformSignature = signature;
    if (!visible.length) {
      section.hidden = true;
      count.textContent = '';
      list.replaceChildren();
      restoreListFocus(focus, list);
      return;
    }
    section.hidden = false;
    count.textContent = `${visible.length} 个`;
    list.replaceChildren();
    const nameCounts = duplicateNameCounts(visible);
    for (const project of visible) {
      const row = document.createElement('article');
      row.className = 'project-platform-item';
      const title = document.createElement('div');
      title.className = 'project-platform-main';
      const name = document.createElement('strong');
      name.textContent = projectLabelWithId(project, nameCounts);
      name.title = project.project_id || project.group_id || project.name;
      const meta = document.createElement('span');
      meta.textContent = `${project.count} 件事`;
      title.append(name, meta);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'project-platform-open';
      button.textContent = '打开';
      button.setAttribute('aria-label', `打开项目 ${projectLabelWithId(project, nameCounts)}`);
      button.dataset.focusKey = `platform:${project.project_id || project.name}:open`;
      button.addEventListener('click', () => openPlatformProject(project));
      row.append(title, button);
      list.append(row);
    }
    restoreListFocus(focus, list);
  }

  /**
   * 本项目的人 —— **群口径优先，群口径没有就用人自己勾的**，绝不退到全机名册。
   *
   * 群口径：平台给的 ``project_members``（本群任务真正提到过的窗口）。
   *
   * 为什么不能退到「平台上在线的所有窗口」：登记表是**全局**的（每个项目共用
   * 同一批窗口），拿它当成员表，新项目一打开左栏就凭空多出十个人（2026-11-18）。
   * 以前这条兜底路径还在，于是「群还没派过活」的新项目照样会灌进全机名单。
   *
   * 群口径为空时的正解是**人自己勾的那些**（新建项目时选定的成员）；连那份
   * 也没有，就是「这个项目还没有成员」—— 空着，并让界面说出来。
   */
  function projectMemberIds() {
    const admin = actingAdministratorId(formalState);
    const scope = Array.isArray(formalState?.project_members) ? formalState.project_members : [];
    const fromPlatform = scope
      .map(id => String(id))
      .filter(id => id && !isAdministratorHarness({ harness_id: id }, admin) && !isPlatformAssistantHarness({ harness_id: id }));
    if (fromPlatform.length) return fromPlatform;
    const picked = members
      .map(member => String(member.id || ''))
      .filter(id => id && !isAdministratorHarness({ harness_id: id }, admin) && !isPlatformAssistantHarness({ harness_id: id }));
    return picked;
  }

  /**
   * 打开平台上的一个项目：把它变成一个本机项目（这样下次还在历史里），然后进办公室。
   */
  function openPlatformProject(project) {
    const admin = actingAdministratorId(formalState);
    // 平台返回了 members 数组（含空数组）就以它为准；只有字段缺失/不是数组的
    // 旧接口才回退到原来的群口径。空数组成员的移除结果必须能覆盖本地旧记录。
    const patch = localProjectPatchFromPlatform(project, admin, projectMemberIds());
    // 优先按平台项目 id 匹配；只有没有平台 id 的旧本地记录才按名称回退。
    const existing = findLocalProjectForPlatform(projects, project);
    if (existing) {
      // 只保留这个平台项目自己的成员与任务：旧入口/同名项目的 taskIds 一律不合并。
      Object.assign(existing, patch);
      activeId = existing.id;
      persistProjects();
      persistActive();
      render();
      onOpenProject(clone(existing));
      return;
    }
    sequence += 1;
    const local = {
      id: `platform-${String(sequence).padStart(3, '0')}`,
      index: String(sequence).padStart(2, '0'),
      name: project.name,
      createdAt: nowTime(),
      // 平台上已经在做的事，不是"待开工"。
      source: 'platform',
      // 平台上的 id、持久化成员（空数组也照实保留）、本项目自己的 taskIds。
      ...patch,
    };
    projects.push(local);
    activeId = local.id;
    persistProjects();
    persistActive();
    render();
    onOpenProject(clone(local));
  }

  async function loadRecoverableProject() {
    const requestSeq = ++lobbyLoadSeq;
    try {
      const pending = takePrefetchedLobby('recoverable');
      const [projectsResponse, response] = pending
        ? await pending
        : await Promise.all([
            // 有效项目与回收站共享一次请求，大厅启动时不再打两次 /projects。
            readFormalProjects(),
            // 大厅只需要任务归属与计数；basic=1 让网关跳过逐条验收/校验扇出。
            formal('/api/formal/tasks?basic=1', {cache: 'no-store'}),
          ]);
      if (requestSeq !== lobbyLoadSeq) return;
      if (!response || response.prefetchError) {
        throw new Error(`任务读取失败：${response?.prefetchError || '网络错误'}`);
      }
      if (!response.ok) throw new Error(`任务读取失败（HTTP ${response.status}）`);
      const data = await response.json().catch(() => null);
      if (requestSeq !== lobbyLoadSeq) return;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('任务读取失败：响应格式无效');
      }
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];

      const parsed = await readFormalProjectsResponse(projectsResponse);
      if (requestSeq !== lobbyLoadSeq) return;
      if (parsed.ok) {
        let rows = parsed.rows;
        // 先按初始响应算候选快照：只有“彻底不在 active + trashed 里”的本地记录
        // 才需要再确认一次（首屏预取可能早于刚创建/恢复的项目）；仅在回收站里的
        // 本地活动入口不需要确认，平台已经明确说它在回收站。
        const initialTargets = localProjectReconcileTargets(projects, rows) || [];
        const needsConfirm = initialTargets.some((target) => target.reason === 'missing');
        let rowsForApply = null;
        let confirmFailure = '';
        if (needsConfirm) {
          // 一次新的读取：防止拿陈旧的预取结果删掉刚创建/刚恢复的项目。
          const confirmResponse = await readFormalProjects();
          if (requestSeq !== lobbyLoadSeq) return;
          const confirmParsed = await readFormalProjectsResponse(confirmResponse);
          if (requestSeq !== lobbyLoadSeq) return;
          if (confirmParsed.ok) rowsForApply = confirmParsed.rows;
          else confirmFailure = confirmParsed.reason;
        } else {
          rowsForApply = rows;
        }
        if (confirmFailure) {
          // 确认请求失败：不移除任何本地记录，也不拿初始列表覆盖已有平台数据。
          platformProjects = mergePlatformProjects(platformProjectRows, tasks);
          platformError = `平台项目读取失败：${confirmFailure}（确认）；已保留当前列表与本地项目入口`;
        } else {
          rows = rowsForApply;
          platformProjectRows = rows.filter((row) => row && !row.trashed_at);
          trashed = rows.filter((row) => row && Boolean(row.trashed_at));
          platformProjects = mergePlatformProjects(platformProjectRows, tasks);
          state_trashError = '';
          const result = needsConfirm
            ? reconcileLocalProjects(projects, rows, { activeId, candidates: initialTargets })
            : reconcileLocalProjects(projects, rows, { activeId });
          if (result.valid && result.changed) {
            projects = result.projects;
            const previousActiveId = activeId;
            activeId = result.activeId;
            persistProjects();
            if (activeId !== previousActiveId) persistActive();
          }
          reconcileNotice = result.removed.length
            ? `已移除 ${result.removed.length} 个平台上已不存在的项目入口`
            : '';
          platformError = '';
        }
      } else {
        // 读取失败或响应畸形：本地记录全部保留，平台数据保持上一次明确成功的结果；
        // 任务计数仍随本次 /tasks 更新（旧任务归堆入口因此也不会丢）。
        platformProjects = mergePlatformProjects(platformProjectRows, tasks);
        platformError = `平台项目读取失败：${parsed.reason}；已保留当前列表`;
      }
      if (projects.length) return;
      // 归属的两种写法都要认：新任务带 `project_label`（平台单独给的一格），
      // 升级前的任务只有标题前缀「项目名 · 」。只认前缀的话，新派下来的活
      // 在这台机器的 localStorage 清掉之后就再也「找不回来」了。
      const labelOf = task => {
        const label = typeof task.project_label === 'string' ? task.project_label.trim() : '';
        if (label) return label;
        return typeof task.title === 'string' && task.title.includes(' · ')
          ? task.title.split(' · ')[0].trim()
          : '';
      };
      const candidates = tasks.filter(task => labelOf(task));
      if (!candidates.length) return;
      const latest = candidates.reduce((best, task) =>
        Number(task.state_changed_seq || 0) > Number(best.state_changed_seq || 0) ? task : best, candidates[0]);
      const name = labelOf(latest);
      if (!name) return;
      const taskIds = candidates
        .filter(task => labelOf(task) === name)
        .map(task => task.task_id).filter(Boolean);
      recoverable = {name, taskIds};
      // 说人话：以前写「恢复最近项目：xxx」，读的人不知道"恢复"是什么。
      recoverButton.textContent = `打开这个项目（已有 ${taskIds.length} 件事）`;
      recoverButton.hidden = false;
    } catch (error) {
      if (requestSeq !== lobbyLoadSeq) return;
      // 保留现有平台项目与恢复入口，只把最新读取失败说清楚。
      platformError = `平台项目读取失败：${String((error && error.message) || error)}；已保留当前列表`;
    } finally {
      if (requestSeq === lobbyLoadSeq) {
        projectDataLoaded = true;
        render();
      }
    }
  }
  void loadRecoverableProject();
  // 仓库里的转接项目（`relay/project.json`）：本机没有记忆也要列出来 —— 信在仓库里，
  // 项目就该跟着仓库走（换机器 clone 下来照样看得见）。
  void loadRepoRelayProject();
  // 名册要在大厅打开时就读一次：「已经有几个能干活的了」这句话依赖它。
  // 以前只有注册之后才刷新，所以大厅里从来没人看到过这句提示。
  // 首屏直接复用 shell 已取到的 /status，不再在大厅重复请求；独立挂载时再回退。
  // 回收站也由 loadRecoverableProject 的同一次 /projects 结果拆分，不再多打一次。
  void loadFormalStatus(initialStatus || undefined);

  // ---------------------------------------------------------- 本机可用的工具
  //
  // 大厅是第一次用的人打开办公室看到的**第一屏**（这时本地还没有任何项目）。
  // 他在这里要回答的第一个问题不是「建哪个项目」，而是**这台电脑上有哪个 CLI**
  // —— 一个都没有的话，项目建了也派不出活。
  //
  // 所以这一段：官方安装方式来自平台（`/installers`），探测结果来自平台对**它自己
  // 那台机器**的检查；命令只是摆给人复制，平台不下载、不执行安装脚本。
  const toolsList = root.querySelector('[data-tools-list]');
  const toolsSummary = root.querySelector('[data-tools-summary]');
  const toolsHost = root.querySelector('[data-tools-host]');
  const toolsCount = root.querySelector('[data-tools-count]');
  const toolsProbeButton = root.querySelector('[data-probe-tools]');
  let toolsChecking = false;
  // 按钮上一次该显示的字：「探测」还是「重新探测」由**有没有探过**决定，
  // 探测过程中它被换成「正在探测…」，结束时按这个变量还原。
  let toolsProbeLabel = '探测这台机器';

  function paintTools(payload, { at = '' } = {}) {
    if (!payload) return;
    // **先记住人点开/收起了哪几组，再重画。**
    //
    // 这一块会画两次：先出安装方式（纯数据、很快），探测结果回来后**再画一次**
    // 把状态补上。不记住的话，人刚展开「未安装」想看命令，第二笔就把整块换成
    // 默认状态 —— 他看到的正是"页面自己刷新了一下，我要看的东西没了"。
    const opened = new Set();
    const closed = new Set();
    for (const fold of toolsList.querySelectorAll('details[data-fold-key]')) {
      const key = fold.dataset.foldKey;
      if (fold.open) opened.add(key);
      else closed.add(key);
    }
    // 两句都带「16 个」时连读绕口（"下面是 16 个…；这 16 个都能…"）。
    // 还没探测的那档合并成一句；探过的两句话说的不是同一件事，保留拼接。
    const summary = summaryLine(payload);
    const driven = drivenLine(payload);
    toolsSummary.textContent =
      guidanceOnly(payload) && driven
        ? `下面是 ${payload.installers.length} 个 Harness CLI 的官方安装方式，装上登录后都能在本平台接任务；这台机器还没探测。`
        : [summary, driven].filter(Boolean).join(' ');
    // 分组默认收起（`OPEN_STATUSES` = 未安装、装了但读不到版本）；「还没探测」
    // 那一组不展开 —— 十六个 CLI 全没查过的时候，展开就是一整屏文字，而人现在
    // 该做的是点「探测这台机器」，不是逐条读安装命令。
    toolsList.innerHTML = installGroupsHtml(payload, {
      openKeys: opened,
      closedKeys: closed,
    });
    toolsHost.textContent = [hostLine(payload), probedAtLine(at)].filter(Boolean).join(' ');
    const counts = payload.summary || {};
    const ready = Number(counts.ready || 0);
    const unknown = Number(counts.unknown || 0);
    const total = (payload.installers || []).length;
    // 没探过就说没探过：`0 / 6 个已找到` 是在替这台机器断言一件没查过的事。
    toolsCount.textContent = !total
      ? ''
      : unknown
        ? '还没探测'
        : `${ready} / ${total} 个已找到`;
    // 按钮上的动词跟着事实走：一次都没探过时写「重新」是凭空多出来的一个"次"。
    toolsProbeLabel = guidanceOnly(payload) ? '探测这台机器' : '重新探测这台机器';
    toolsProbeButton.textContent = toolsProbeLabel;
  }

  async function loadTools({ probe = false } = {}) {
    if (probe) {
      toolsChecking = true;
      toolsProbeButton.disabled = true;
      toolsProbeButton.textContent = '正在探测…';
      toolsSummary.textContent = '正在探测这台机器上的命令…';
    }
    try {
      const pending = probe ? null : takePrefetchedLobby('installers');
      const response = pending
        ? await pending
        : await formal(`/api/formal/installers${probe ? '' : '?probe_local=false'}`, {cache: 'no-store'});
      if (response?.prefetchError) throw new Error(response.prefetchError);
      if (!response || !response.ok) throw new Error(`读取安装清单失败（HTTP ${response?.status || 0}）`);
      const payload = await response.json();
      const at = probe ? writeInstallCache(payload) && readInstallCache()?.at : '';
      paintTools(payload, { at: at || '' });
    } catch (error) {
      // 读不到就说读不到：不假装成"这台机器没装"。
      toolsSummary.textContent = `读不到安装清单：${error.message}。正式平台未连接时看不到这一段。`;
    } finally {
      toolsChecking = false;
      toolsProbeButton.disabled = false;
      toolsProbeButton.textContent = toolsProbeLabel;
    }
    return toolsChecking;
  }

  toolsProbeButton.addEventListener('click', () => void loadTools({probe: true}));
  // **只读安装方式，不自动探测。**
  //
  // 以前这里连着探一次（探一次要跑十六个 `--version` 子进程），于是页面刚打开、
  // 人正在看清单，结果一回来就整块重画一遍 —— 看着就是"页面自己刷新了"。
  // 探测改成**只由人点**：先给官方装法（纯数据、很快），人想看这台机器缺什么，
  // 点「探测这台机器」。
  //
  // 但"只由人点"还有一个后果要接住：探测结果原来只活在 DOM 里，页面一重载
  // （刷新、换标签页、开发时整页热重载）就退回「这台机器还没探测」—— 人看到的是
  // 「探完了过一会又变回去」。所以结果写进 localStorage，进来先摆缓存（带探测时间），
  // 人想刷新就点按钮。
  const cached = readInstallCache();
  if (cached) {
    paintTools(cached.payload, { at: cached.at });
  } else {
    void loadTools();
  }

  function renderFormalRegistration(state) {
    formalState = state;
    // 「注册同一 Harness 的新窗口」的基础 Harness 下拉原本只在这里填，而这里只由大厅打开时
    // 的一次异步请求触发；那次请求若还没回来（或失败走 catch），下拉会一直停在
    // 「读取正式注册表…」——本机明明有 10 个已注册窗口，"注册窗口"看起来像不可用。
    registerSources((state?.harnesses || []).map(item => ({id: item.harness_id, name: item.name, status: item.status})));
    // 自己加的窗口：列出并给删除入口（注册表本来没有删除这一说）。
    renderAddedWindows(state?.harnesses || []);
    if (baseSource) {
      baseSource.replaceChildren();
      const bases = state?.base_adapters || [];
      for (const base of bases) {
        const option = document.createElement('option');
        option.value = base.harness_id;
        option.textContent = `${base.name || base.harness_id} · ${base.adapter}`;
        baseSource.append(option);
      }
      if (!bases.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = state?.configured ? '所有基座均已登记' : '正式接口未配置';
        baseSource.append(option);
      }
      if (baseButton) baseButton.disabled = !bases.length;
    }
  }

  /**
   * 「连接工作窗口」这扇门对第一次用的人没用 ——
   * 它是"本机还没登记机器人"时的补救动作。
   *
   * 所以平台上已经有能干活的人时，这句话直接说明白，让人跳过它；
   * 真的一个都没有时，才提醒他可能得先登记。
   */
  /**
   * 一家 Harness 叫什么。
   *
   * 优先用**这一家自己的登记名**（名册里品牌 id 那条，例如 `qoder` →
   * 「Qoder CLI CN」）；名册里没有（这一家只有实例、没有基座那条）就退回
   * 实例名去掉窗口后缀 —— 「Qoder · 成员1」→「Qoder」。
   */
  function brandLabel(brand, sample) {
    const roster = formalState?.harnesses || [];
    const own = roster.find((item) => String(item.harness_id || item.id || '') === brand);
    if (own && own.name) return own.name;
    const name = String(sample?.name || '');
    if (name) return name.split('·')[0].trim() || brand;
    return brand;
  }

  function renderWorkerHint() {
    const hint = root.querySelector('[data-worker-hint]');
    if (!hint) return;
    if (formalStatusError) {
      hint.textContent = `${formalStatusError}；已保留当前窗口信息，可点顶部「刷新」重试。`;
      hint.hidden = false;
      return;
    }
    const roster = formalState?.harnesses || [];
    const admin = actingAdministratorId(formalState);
    const workers = roster.filter(
      (item) =>
        item.status === 'online' &&
        !isAdministratorHarness(item, admin) &&
        !isPlatformAssistantHarness(item) &&
        Number(item.credential_count ?? 1) > 0,
    );
    if (workers.length) {
      // 按**品牌**报数量，不按窗口报：同一家开出来的 `qoder-member-1`、
      // `qoder-member-2` 是一家的两个窗口，摆成两个名字看起来像"有两个 Qoder"。
      // 要加窗口就进项目里右键那一家 —— 那里才是决定"这个项目用谁"的地方。
      const brands = new Map();
      for (const item of workers) {
        const id = String(item.harness_id || '');
        const brand = baseHarnessOf(id);
        if (!brands.has(brand)) brands.set(brand, { label: brandLabel(brand, item), count: 0 });
        brands.get(brand).count += 1;
      }
      const parts = [...brands.values()].map((entry) =>
        entry.count > 1 ? `${entry.label} ×${entry.count}` : entry.label,
      );
      const shown = parts.slice(0, 3).join('、');
      const more = parts.length > 3 ? ` 等 ${parts.length} 家` : '';
      hint.textContent = `${brands.size} 家 Harness 共 ${workers.length} 个窗口可执行任务（${shown}${more}）。要加窗口，进项目后右键左侧那一家。`;
    } else if (roster.length) {
      hint.textContent = '本机已登记窗口，但当前均无法执行任务（未登录、无凭据或已掉线）。点「连接工作窗口」查看。';
    } else {
      hint.textContent = '本机还没有登记任何工作窗口。点「连接工作窗口」可以检查本机装了哪些 AI 工具、把它们登记进来。';
    }
    hint.hidden = false;
  }

  function applyRegistrationState(state) {
    if (!state?.project_id) {
      projectScope.textContent = '正式项目范围暂不可用；本窗口仍可创建本地项目。';
      return;
    }
    // 在任管理员和其它管理员窗口都不进成员名单；管理员由开工向导从全部外部窗口里挑（不预选）。
    const admin = actingAdministratorId(state);
    // 「注册同一 Harness 的新窗口」的基础 Harness 下拉原本只由 renderFormalRegistration 填，
    // 而它只在大厅打开时跑一次异步请求；这次请求若先于填充返回（或失败后走 catch），下拉就
    // 永远停在「读取正式注册表…/暂无正式注册 Harness」——本机明明有 10 个已注册窗口。
    registerSources(state.harnesses || []);
    // 只列**基座窗口**（CLI 本身）。同一个 CLI 再开一个身份（``codebuddy-member-1``、
    // ``架构 · Arch``）是**自己加的**窗口 —— 它可以进项目，但它不该占满「选谁
    // 当成员」这一栏（2026-11-18：那一栏列了 18 个窗口，全是加出来的）。
    const online = (state.harnesses || [])
      .filter(item => item.status === 'online' && !isInstanceWindow(item.harness_id))
      .map(item => ({
      id: item.harness_id, name: item.name || item.harness_id, role: '成员窗口', status: item.status,
      // 没有平台凭据的窗口领不了任务：派给它的活会永远停在 ready。
      credential_count: Number(item.credential_count ?? 1),
    }));
    const memberCandidates = online.filter(item =>
      !isAdministratorHarness(item, admin) && !isPlatformAssistantHarness(item));
    const actionable = memberCandidates.filter(item => item.credential_count > 0);
    const idle = memberCandidates.filter(item => item.credential_count === 0);
    // 不摆项目号/群号：那两个串是给机器看的，第一次用的人看到只会以为界面漏了东西。
    projectScope.textContent = `正式平台登记了 ${actionable.length} 个可执行任务窗口`
      + (idle.length ? `（另有 ${idle.length} 个窗口未配置凭据，无法接收任务）` : '') + '。';
    renderMembers(dedupByName(actionable));
  }

  async function loadFormalStatus(preloaded) {
    try {
      let state = preloaded || null;
      if (!state) {
        const response = await formal('/api/formal/status', {cache: 'no-store'});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        state = await response.json();
      }
      formalStatusError = '';
      renderFormalRegistration(state);
      applyRegistrationState(state);
      renderWorkerHint();
      renderLobbyError();
      return state;
    } catch (error) {
      // 不用 null 覆盖旧名册；失败和“平台没有窗口”是两件事。
      formalStatusError = `窗口名册读取失败：${String((error && error.message) || error)}`;
      renderWorkerHint();
      renderLobbyError();
      return null;
    }
  }

  // 在任管理员是外部 Harness 窗口，不是成员：同一个窗口不能既是管理员又是普通成员。
  // 判定只认平台给的 `admin.identity`，不在这里写死 id —— 写死的那份会随管理员换人漂移。
  function actingAdministratorId(state) { return state?.admin?.identity || null; }
  // 同一个基座开出来的窗口显示名会重名（例如两个「CodeBuddy」）：下拉里已经带了
  // instance_id，成员列表也要带上，否则看不出勾的是哪一个。
  function dedupByName(rows) {
    const seen = new Map();
    for (const row of rows) seen.set(row.name, (seen.get(row.name) || 0) + 1);
    return rows.map(row => seen.get(row.name) > 1 ? {...row, name: `${row.name}（${row.id}）`} : row);
  }
  function renderMembers(availableMembers) {
    // 成员名单每 20 秒随平台状态重画一次。重画会把列表整块换掉，滚动位置随之
    // 归零 —— 于是人刚往下滚，名单又弹回顶部，看着就像「滚不动」。
    // 换人时把滚动位置原样还回去（对话框本体才是滚动容器，见 .project-create-body）。
    const scroller = createDialog.querySelector('.project-create-body');
    const keepScroll = scroller ? scroller.scrollTop : 0;
    projectMembers.replaceChildren();
    for (const member of availableMembers) {
    // 防御：即使调用方传进来的是旧项目成员（历史里可能勾过管理员窗口），
    // 成员区也不再渲染管理员。管理员只由开工向导的管理员选择器提供。
    if (isAdministratorHarness({harness_id: member.id}) || isPlatformAssistantHarness({harness_id: member.id})) continue;
    const label = document.createElement('label'); label.className = 'project-member-option';
    const input = document.createElement('input'); input.type = 'checkbox'; input.value = member.id;
    // **默认不勾**。以前是 `member.checked !== false`（即默认勾上），
    // 于是新建项目时平台上登记的每一个窗口都被算成了这个项目的成员 ——
    // 人明明一个都没选，项目里却凭空多了十来个人（2026-11-18）。
    // 成员是**这个项目要用的人**，得由人自己挑。
    input.checked = member.checked === true;
    const text = document.createElement('span'); text.textContent = member.name;
    const role = document.createElement('small'); role.textContent = member.status ? `${member.role || '成员'} · ${member.status}` : (member.role || '成员');
    label.append(input, text, role); projectMembers.append(label);
    }
    if (scroller && keepScroll) scroller.scrollTop = keepScroll;
  }
  // **自己加的窗口**：同一个 CLI 再开一个身份时登记的那些。它们不是某个项目
  // 天然有的人，但加错了要能删 —— 注册表里没有删除入口，加错了就永远摆在那。
  function renderAddedWindows(harnesses) {
    if (!addedWindows) return;
    addedWindows.replaceChildren();
    const added = (harnesses || []).filter(item => isInstanceWindow(item.harness_id));
    if (!added.length) {
      const note = document.createElement('p');
      note.className = 'project-create-hint';
      note.textContent = '没有自己加的窗口。';
      addedWindows.append(note);
      return;
    }
    for (const item of added) {
      const row = document.createElement('div');
      row.className = 'project-added-window';
      const name = document.createElement('span');
      name.textContent = `${item.name || item.harness_id} · ${item.harness_id}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'project-added-remove';
      remove.textContent = '删除';
      remove.title = '从正式注册表里删掉这个窗口';
      remove.addEventListener('click', () => void removeWindow(item.harness_id, remove));
      row.append(name, remove);
      addedWindows.append(row);
    }
  }

  // 删一个自己加的窗口：走网关的 DELETE（写操作要同源 + 显式标记）。
  async function removeWindow(harnessId, button) {
    button.disabled = true;
    try {
      const response = await fetch(`/api/formal/harnesses/${encodeURIComponent(harnessId)}`, {
        method: 'DELETE',
        headers: { 'X-Office-Formal': '1' },
        cache: 'no-store',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = data.error?.message || data.error || `删除失败（${response.status}）`;
        throw new Error(message);
      }
      await loadFormalStatus();
    } catch (error) {
      button.disabled = false;
      const hint = createDialog.querySelector('[data-project-scope]');
      if (hint) hint.textContent = `删除失败：${error.message}`;
    }
  }

  renderMembers(members);

  // 注册窗口只能挂在「已登记基座」下面：后端按 source_harness_id 复制能力与适配器。
  // 本窗口自己也算一份来源（同一适配器再开一个 instance_id），否则只有一份已注册窗口时
  // 用户会以为必须先去登记基座。
  function registerSources(harnesses) {
    if (!registerSource) return;
    const previous = registerSource.value;
    registerSource.replaceChildren();
    for (const harness of harnesses) {
      const option = document.createElement('option');
      option.value = harness.id || harness.harness_id;
      option.textContent = harness.name ? `${harness.name} · ${harness.id || harness.harness_id}` : String(harness.id || harness.harness_id);
      registerSource.append(option);
    }
    if (!harnesses.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '暂无已登记窗口：请先登记基座 Harness';
      registerSource.append(option);
    } else if (harnesses.some(item => (item.id || item.harness_id) === previous)) {
      registerSource.value = previous;
    }
    if (registerButton) registerButton.disabled = !registerSource.value;
  }

  function renderConnections(state) {
    connectionState = state;
    connectionList.replaceChildren();
    modelHarness.replaceChildren();
    const onlineNames = [];
    for (const harness of state.catalog) {
      const card = document.createElement('article');
      card.className = 'harness-card';
      const heading = document.createElement('div');
      heading.className = 'harness-card-title';
      const title = document.createElement('strong'); title.textContent = harness.name;
      const stateTag = document.createElement('span');
      stateTag.className = `harness-state ${harness.installed ? 'installed' : 'missing'}`;
      stateTag.textContent = harness.installed ? 'CLI 已安装' : '未检测到 CLI';
      heading.append(title, stateTag);
      const meta = document.createElement('p');
      meta.textContent = harness.installed ? harness.executable : '可安装 CLI，或通过本地 OpenAI 兼容端点接入';
      const modelLine = document.createElement('p');
      modelLine.textContent = `官方模型：${harness.official_models.join('、')} · 本地：${harness.local_models.join('、') || '支持配置兼容端点'}`;
      const actions = document.createElement('div'); actions.className = 'harness-card-actions';
      const probe = document.createElement('button'); probe.type = 'button'; probe.textContent = harness.installed ? '检测 CLI' : '安装说明';
      probe.addEventListener('click', async () => {
        if (!harness.installed) { window.open(harness.docs, '_blank', 'noopener,noreferrer'); return; }
        probe.disabled = true; probe.textContent = '检测中…';
        try {
          const result = await post('/test', {harness_id: harness.id, transport: 'cli'});
          probe.textContent = result.status === 'installed' ? 'CLI 可运行 · 待检查登录' : '未安装';
        } catch { probe.textContent = '检测失败'; }
        finally { probe.disabled = false; }
      });
      const docs = document.createElement('a'); docs.href = harness.docs; docs.target = '_blank'; docs.rel = 'noreferrer'; docs.textContent = '官方文档';
      actions.append(probe, docs); card.append(heading, meta, modelLine, actions); connectionList.append(card);
      if (harness.installed) onlineNames.push(harness.name);
      const option = document.createElement('option'); option.value = harness.id; option.textContent = harness.name; modelHarness.append(option);
    }
    for (const local of state.local_endpoints) {
      const item = document.createElement('article'); item.className = 'endpoint-row';
      item.innerHTML = `<strong></strong><span></span><code></code>`;
      item.querySelector('strong').textContent = local.name;
      item.querySelector('span').textContent = local.status === 'connected' ? '在线' : '未连接';
      item.querySelector('code').textContent = local.base_url;
      connectionList.append(item);
    }
    summary.textContent = `${onlineNames.length} 个 CLI 已安装：${onlineNames.join('、') || '无'}；模型连接需单独测试`;
    refreshModels();
  }

  function refreshModels() {
    const item = connectionState?.catalog.find(harness => harness.id === modelHarness.value);
    const local = transport.value === 'local_ollama';
    endpoint.value = local ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:8000';
    modelSelect.replaceChildren();
    const models = local ? (item?.local_models || []) : (item?.official_models || []);
    for (const name of models) { const option = document.createElement('option'); option.value = name; option.textContent = name; modelSelect.append(option); }
    if (!models.length) { const option = document.createElement('option'); option.value = ''; option.textContent = '连接成功后读取模型'; modelSelect.append(option); }
  }

  async function post(route, body) {
    const response = await fetch(`/api/harnesses${route}`, {method:'POST', headers:{'Content-Type':'application/json','X-Office-Harness':'1'}, body:JSON.stringify(body), cache:'no-store'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '连接失败');
    return data;
  }

  async function loadConnections() {
    summary.textContent = '正在扫描本机…';
    try {
      const response = await fetch('/api/harnesses/status', {cache:'no-store'});
      if (!response.ok) throw new Error('连接服务不可用');
      renderConnections(await response.json());
    } catch (error) { summary.textContent = error.message; }
  }

  root.querySelector('[data-open-connections]').addEventListener('click', () => { dialog.showModal(); void loadConnections(); });
  dialog.querySelector('[data-close-connections]').addEventListener('click', () => dialog.close());
  dialog.querySelector('[data-refresh-connections]').addEventListener('click', () => void loadConnections());
  baseButton.addEventListener('click', async () => {
    const harness_id = baseSource.value;
    if (!harness_id) { baseResult.textContent = '暂无可登记的基座 Harness。'; return; }
    baseButton.disabled = true;
    baseResult.textContent = '正在写入正式注册表…';
    try {
      const response = await formal('/api/formal/base-harnesses', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Office-Formal': '1'},
        body: JSON.stringify({harness_id}),
        cache: 'no-store',
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'base_registration_failed');
      baseResult.textContent = `已登记基座 ${result.harness_id}（${result.registration_version}${result.replayed ? ' · 重放' : ''}）。现在可在下方为它注册成员窗口。`;
      await loadFormalStatus();
    } catch (error) {
      baseResult.textContent = `登记失败：${error.message}`;
    } finally {
      // loadFormalStatus() already disabled the button when no base is left to
      // register; re-enabling unconditionally would resurrect a dead control.
      baseButton.disabled = !baseSource.value;
    }
  });
  registerButton.addEventListener('click', async () => {
    const source_harness_id = registerSource.value;
    const instance_id = registerInstance.value.trim();
    const name = registerName.value.trim();
    if (!source_harness_id || !instance_id || !name) {
      registerResult.textContent = '请填写基础 Harness、窗口实例 ID 和显示名称。';
      return;
    }
    registerButton.disabled = true;
    registerResult.textContent = '正在写入正式注册表…';
    try {
      const response = await formal('/api/formal/harnesses', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Office-Formal': '1'},
        body: JSON.stringify({source_harness_id, instance_id, name}),
        cache: 'no-store',
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'formal_registration_failed');
      registerResult.textContent = `已注册 ${result.instance_id}。请在该实例窗口启动 worker，然后重新检测正式状态。`;
      await loadFormalStatus();
      // The main application builds its roster before mounting the lobby. A
      // reload is deliberate here: it replaces that immutable roster with the
      // freshly registered formal instances instead of showing a stale picker.
      window.setTimeout(() => window.location.reload(), 700);
    } catch (error) {
      registerResult.textContent = `注册失败：${error.message}`;
    } finally {
      registerButton.disabled = false;
    }
  });
  modelHarness.addEventListener('change', refreshModels);
  transport.addEventListener('change', refreshModels);
  dialog.querySelector('[data-test-endpoint]').addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true; modelResult.textContent = '正在检查端点…';
    try {
      const result = await post('/test', {harness_id:modelHarness.value, transport:transport.value, base_url:endpoint.value});
      const models = result.models || [];
      modelSelect.replaceChildren();
      for (const name of models) { const option = document.createElement('option'); option.value = name; option.textContent = name; modelSelect.append(option); }
      if (!models.length) { const option = document.createElement('option'); option.value = ''; option.textContent = '端点在线，但未返回模型清单'; modelSelect.append(option); }
      modelResult.textContent = result.status === 'connected' ? `端点已连接，发现 ${models.length} 个模型。` : `暂不可用：${result.reason || result.status}`;
    } catch (error) { modelResult.textContent = `测试失败：${error.message}`; }
    finally { button.disabled = false; }
  });

  function render() {
    const historyFocus =
      captureListFocus(history) || (pendingListFocusKey ? { key: pendingListFocusKey } : null);
    pendingListFocusKey = '';
    history.replaceChildren();
    const repoName = repoRelayProject && repoRelayProject.name ? repoRelayProject.name : '';
    const hasRepoCard = Boolean(repoName) && !projects.some(item => item.mode === 'relay' && item.name === repoName);
    const localNameCounts = duplicateNameCounts(projects);
    const historyLoading = !projectDataLoaded || !repoRelayLoaded;
    empty.hidden = historyLoading || projects.length > 0 || hasRepoCard;
    if (historyLoading) {
      const skeleton = document.createElement('div');
      skeleton.className = 'project-card project-card-skeleton';
      skeleton.setAttribute('aria-hidden', 'true');
      skeleton.innerHTML = '<div class="project-card-icon"><span class="flat-skeleton"></span></div><div class="project-card-main"><span class="flat-skeleton"></span><span class="flat-skeleton"></span></div><div class="project-card-side"><span class="flat-skeleton"></span></div>';
      history.append(skeleton);
    } else {
      // 骨架阶段只画骨架：某一类数据先到（例如仓库转接项目先回来）时，
      // 不能把真实卡片和骨架同时画出来，否则下一轮去掉骨架会让整页跳一下。
      if (!projects.length && !hasRepoCard) history.append(empty);
      for (const project of projects) {
      const card = document.createElement('article');
      card.className = 'project-card';
      card.dataset.projectId = project.id;
      card.dataset.active = project.id === activeId ? '1' : '0';
      if (project.id === activeId) card.setAttribute('aria-current', 'true');
      const status = project.phase === 'scene' ? '已开工' : '待开工';
      const action = project.phase === 'scene' ? '进入办公室' : '去配置';
      card.innerHTML = `<div class="project-card-icon">${escapeHtml(project.index)}</div><div class="project-card-main"><strong></strong><span></span></div><div class="project-card-side"><span class="project-card-status ${escapeHtml(project.phase)}">${status}</span><div class="project-card-actions"><button type="button" class="project-card-open">${action}</button>${
        project.platformProjectId
          ? '<button type="button" class="project-card-rename" title="只改给人看的名字；任务、群、事件都不受影响">改名</button>'
          : ''
      }<button type="button" class="project-card-remove" title="移到回收站，一周内可以找回；到期后会连同平台上的任务一起删除（已合入的提交与事件记录保留）">移除</button></div></div>`;
      card.querySelector('strong').textContent = projectLabelWithId(project, localNameCounts);
      // 卡的副行只说"什么时候建的"：项目编号是给查问题的人看的，不该占着这一行
      // （完整的编号留在 title 里，鼠标悬上去能看到）。
      card.querySelector('.project-card-main span').textContent = `${project.createdAt.split(' ')[0]} 建`;
      card.querySelector('.project-card-main span').title = project.platformProjectId || project.id;
      card.querySelector('.project-card-open').dataset.focusKey = `project:${project.id}:open`;
      card.querySelector('.project-card-rename')?.setAttribute('data-focus-key', `project:${project.id}:rename`);
      card.querySelector('.project-card-remove').dataset.focusKey = `project:${project.id}:remove`;
      card.querySelector('.project-card-open').addEventListener('click', () => {
        activeId = project.id;
        persistActive();
        // 待开工的项目点「去配置」：进项目即开向导，与创建路径同口径。
        // 只进办公室不开向导会把人丢在未配置的空台账里（2026-11-17 用户报障复现）。
        onOpenProject(clone(project), { openAfterCreate: project.phase !== 'scene' });
      });
      card
        .querySelector('.project-card-rename')
        ?.addEventListener('click', () => askRename(project, card));
      card.querySelector('.project-card-remove').addEventListener('click', () => askRemove(project, card));
      history.append(card);
    }
    if (hasRepoCard) {
      // 仓库里的转接项目：本机没有这条记录也列出来，并标明来源与它自己的时间。
      const card = document.createElement('article');
      card.className = 'project-card project-card-repo';
      card.innerHTML = `<div class="project-card-icon">信</div><div class="project-card-main"><strong></strong><span></span></div><div class="project-card-side"><span class="project-card-status scene">来自仓库</span><div class="project-card-actions"><button type="button" class="project-card-open">打开</button><button type="button" class="project-card-remove" title="清掉仓库里的项目说明；信箱里的信不会被删">移除</button></div></div>`;
      card.querySelector('strong').textContent = repoName;
      const stamp = String(repoRelayProject.created_at || '').slice(0, 10);
      card.querySelector('.project-card-main span').textContent = stamp
        ? `${stamp} 建 · 本机没有这个项目的记录，按信箱打开`
        : '按信箱打开';
      card.querySelector('.project-card-open').addEventListener('click', () => openRepoRelayProject());
      card.querySelector('.project-card-remove').addEventListener('click', () => askRemoveRepo(card));
      card.querySelector('.project-card-open').dataset.focusKey = `repo:${repoName}:open`;
      card.querySelector('.project-card-remove').dataset.focusKey = `repo:${repoName}:remove`;
      history.append(card);
    }
    }
    const total = projects.length + (hasRepoCard ? 1 : 0);
    count.textContent = `${total} 个项目`;
    history.append(trashSection());
    // 本地历史先重建好，再重画平台列表：平台列表变空/变少时，焦点兜底能落在
    // 新的项目卡上，而不是即将被替换掉的旧节点上。
    renderPlatformProjects();
    renderLobbyError();
    restoreListFocus(historyFocus, history);
  }

  /**
   * 回收站：平台上看得到的那几条"移除了但还能找回"的项目。
   *
   * 为什么在界面上要有一块：一周之后它们会连同名下的任务一起被删掉（事件记录保留）。
   * 只把动作放在"移除"那一刻说一句「一周内可找回」，人就再也找不到那个"找回来"的入口了
   * —— 那等于没有给机会，而这里是真的会失去东西。
   */
  function trashSection() {
    const box = document.createElement('section');
    box.className = 'project-trash';
    if (state_trashError) {
      const error = document.createElement('p');
      error.textContent = state_trashError;
      box.append(error);
    }
    if (!trashed.length) return box;
    const title = document.createElement('h3');
    title.textContent = `回收站（${trashed.length} 个，一周内可找回）`;
    box.append(title);
    const list = document.createElement('ul');
    for (const item of trashed) {
      const li = document.createElement('li');
      const days = trashedDaysLeft(item.trashed_at);
      const name = document.createElement('b');
      name.textContent = item.name || item.project_id;
      const when = document.createElement('span');
      when.textContent = days > 0 ? `还剩 ${days} 天可找回` : '到期后将连同任务一起删除';
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.textContent = '找回';
      restore.addEventListener('click', async () => {
        restore.disabled = true;
        const focusKey = restore.dataset.focusKey || '';
        try {
          await platformProjectAction(item.project_id, 'restore');
        } catch (error) {
          when.textContent = `没能找回：${error.message}`;
          restore.disabled = false;
          return;
        }
        // 找回后重新读一次：项目立刻回到平台列表，回收站里也不再显示它。
        pendingListFocusKey = focusKey;
        await loadRecoverableProject();
      });
      restore.dataset.focusKey = `trash:${item.project_id}:restore`;
      li.append(name, when, restore);
      list.append(li);
    }
    box.append(list);
    return box;
  }

  /** 还剩几天可找回（满 7 天就没了）。算不出来就说算不出来，不编一个数。 */
  function trashedDaysLeft(stamp) {
    const at = Date.parse(String(stamp || ''));
    if (Number.isNaN(at)) return 0;
    const left = Math.ceil((at + TRASH_DAYS * 24 * 3600 * 1000 - Date.now()) / (24 * 3600 * 1000));
    return Math.max(0, left);
  }

  /**
   * 建一个平台项目（连带它自己的群）。
   *
   * id 由服务端随机生成 —— 界面不该决定 id，也不该拿名字当钥匙（同名项目可以有两个）。
   */
  async function createPlatformProject(name, members = [], idempotencyKey = '') {
    const response = await formal('/api/formal/projects', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Office-Formal': '1',
        ...(idempotencyKey ? { 'X-Office-Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({ name, members }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data && data.error;
      const error = new Error(
        (detail && detail.message) || (typeof detail === 'string' ? detail : '') || `HTTP ${response.status}`,
      );
      // A definitive HTTP answer lets the next attempt use a fresh idempotency
      // key. A thrown network error has no status and keeps the key, so a retry
      // after a lost response can still replay the project the server created.
      error.status = response.status;
      error.code = detail && detail.code ? detail.code : '';
      throw error;
    }
    return data;
  }

  /** 平台项目的三个动作（改名 / 进回收站 / 找回）。失败时把平台的原话带出来。 */
  async function platformProjectAction(projectId, action, body) {
    const response = await formal(`/api/formal/projects/${encodeURIComponent(projectId)}/${action}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Office-Formal': '1',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data && data.error;
      throw new Error(
        (detail && detail.message) || (typeof detail === 'string' ? detail : '') || `HTTP ${response.status}`,
      );
    }
    return data;
  }

  /** 读回收站。读不到就当读不到 —— 不把"读失败"显示成"回收站是空的"。 */
  /**
   * 「移除」：把项目从列表里去掉。**不删任何真东西** —— 平台上的任务还在，信箱里的信
   * 还在。所以这里问的是"去掉哪一层"，不是"要不要删"。
   *
   * 平台项目多一层：它现在真的在平台上，所以移除要**走平台的回收站**（一周内可找回），
   * 而不是只抹掉浏览器里的记录 —— 只抹本地记录的话，换个浏览器它又以「平台上的项目」
   * 出现了，人看到的是"我移除了它怎么还在"。
   *
   * 转接项目多一层：项目名还写在仓库的 `relay/project.json` 里。只移出列表的话，
   * 下一次打开大厅它会以「来自仓库」再出现 —— 那不是 bug，是仓库本来就是事实源。
   */
  function askRemove(project, card) {
    if (card.querySelector('.project-card-confirm')) return;
    const actions = card.querySelector('.project-card-side');
    if (!actions) return;
    const relay = project.mode === 'relay';
    const box = document.createElement('div');
    box.className = 'project-card-confirm';
    if (relay) {
      box.innerHTML = `<p>只移出列表的话，下次它会从仓库里再出现（信还在那儿）。</p>
         <button type="button" data-act="list-only">只移出列表</button>
         <button type="button" data-act="with-repo">移出并清掉仓库说明</button>
         <button type="button" data-act="cancel">取消</button>`;
    } else if (project.platformProjectId) {
      box.innerHTML = `<p>移到回收站：一周内可以找回。到期后不再保留 —— 项目连同它名下的任务一起删除，已合入的提交与事件记录保留。</p>
         <button type="button" data-act="trash">移到回收站</button>
         <button type="button" data-act="cancel">取消</button>`;
    } else {
      box.innerHTML = `<p>只从列表里去掉；平台上的任务不受影响。</p>
         <button type="button" data-act="list-only">移出列表</button>
         <button type="button" data-act="cancel">取消</button>`;
    }
    for (const button of box.querySelectorAll('button')) {
      button.dataset.focusKey = `project:${project.id}:${
        button.dataset.act === 'cancel' ? 'remove-cancel' : `remove-${button.dataset.act}`
      }`;
    }
    actions.replaceWith(box);
    box.querySelector('[data-act="cancel"]').addEventListener('click', () => render());
    box.querySelector('[data-act="cancel"]')?.focus();
    box.querySelector('[data-act="list-only"]')?.addEventListener('click', () => removeLocalProject(project.id));
    box.querySelector('[data-act="trash"]')?.addEventListener('click', async () => {
      const button = box.querySelector('[data-act="trash"]');
      const focusKey = button.dataset.focusKey || '';
      button.disabled = true;
      try {
        await platformProjectAction(project.platformProjectId, 'trash');
      } catch (error) {
        box.querySelector('p').textContent = `没能移进回收站：${error.message}`;
        button.disabled = false;
        return;
      }
      pendingListFocusKey = focusKey;
      removeLocalProject(project.id, { renderNow: false });
      await loadRecoverableProject();
    });
    box.querySelector('[data-act="with-repo"]')?.addEventListener('click', async () => {
      try {
        await clearRepoRelayProject();
      } catch (error) {
        box.querySelector('p').textContent = `没能清掉仓库里的项目说明：${error.message}`;
        return;
      }
      removeLocalProject(project.id);
    });
  }

  /** 改名：只改给人看的名字。id 不动，所以任务、群、事件都不受影响。 */
  function askRename(project, card) {
    if (card.querySelector('.project-card-confirm')) return;
    const actions = card.querySelector('.project-card-side');
    if (!actions) return;
    const box = document.createElement('div');
    box.className = 'project-card-confirm';
    box.innerHTML = `<p>改名只改给人看的名字；任务、群、事件、已合入的提交都不受影响。</p>
      <input type="text" data-rename-input maxlength="120" value="">
      <button type="button" data-act="rename">改成这个名字</button>
      <button type="button" data-act="cancel">取消</button>`;
    actions.replaceWith(box);
    const input = box.querySelector('[data-rename-input]');
    input.value = project.name;
    input.dataset.focusKey = `project:${project.id}:rename-input`;
    box.querySelector('[data-act="rename"]').dataset.focusKey = `project:${project.id}:rename-submit`;
    box.querySelector('[data-act="cancel"]').dataset.focusKey = `project:${project.id}:rename-cancel`;
    input.focus();
    input.select();
    box.querySelector('[data-act="cancel"]').addEventListener('click', () => render());
    box.querySelector('[data-act="rename"]').addEventListener('click', async () => {
      const name = String(input.value || '').trim();
      if (!name) {
        box.querySelector('p').textContent = '名字不能空着。';
        return;
      }
      const button = box.querySelector('[data-act="rename"]');
      const focusKey = button.dataset.focusKey || '';
      button.disabled = true;
      try {
        await platformProjectAction(project.platformProjectId, 'rename', { name });
      } catch (error) {
        box.querySelector('p').textContent = `没能改名：${error.message}`;
        button.disabled = false;
        return;
      }
      project.name = name;
      persistProjects();
      pendingListFocusKey = focusKey;
      render();
    });
  }

  /** 仓库里那张卡的移除：没有本地记录，要它消失只能清仓库那份说明。 */
  function askRemoveRepo(card) {
    if (card.querySelector('.project-card-confirm')) return;
    const actions = card.querySelector('.project-card-side');
    if (!actions) return;
    const box = document.createElement('div');
    box.className = 'project-card-confirm';
    box.innerHTML = `<p>这个项目只写在仓库里。清掉说明后它就再也不出现了；信箱里的信不会被删。</p>
      <button type="button" data-act="with-repo">清掉仓库说明</button>
      <button type="button" data-act="cancel">取消</button>`;
    const repoName = repoRelayProject && repoRelayProject.name ? repoRelayProject.name : 'repo';
    for (const button of box.querySelectorAll('button')) {
      button.dataset.focusKey = `repo:${repoName}:${
        button.dataset.act === 'cancel' ? 'remove-cancel' : `remove-${button.dataset.act}`
      }`;
    }
    actions.replaceWith(box);
    box.querySelector('[data-act="cancel"]').addEventListener('click', () => render());
    box.querySelector('[data-act="cancel"]')?.focus();
    box.querySelector('[data-act="with-repo"]').addEventListener('click', async () => {
      try {
        await clearRepoRelayProject();
      } catch (error) {
        box.querySelector('p').textContent = `没能清掉仓库里的项目说明：${error.message}`;
      }
    });
  }

  function removeLocalProject(id, { renderNow = true } = {}) {
    const index = projects.findIndex(item => item.id === id);
    if (index < 0) return;
    projects.splice(index, 1);
    if (activeId === id) activeId = projects.length ? projects[projects.length - 1].id : null;
    persistProjects();
    persistActive();
    if (renderNow) render();
  }

  async function clearRepoRelayProject() {
    const response = await formal('/api/formal/relay/project', {
      method: 'DELETE',
      headers: { 'X-Office-Formal': '1' },
      cache: 'no-store',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${response.status}`);
    }
    repoRelayProject = null;
    repoRelayNote = '';
    render();
  }

  /** 从仓库里认领一个转接项目：本地建一条入口，之后走的就是同一个转接视图。 */
  function openRepoRelayProject() {
    if (!repoRelayProject || !repoRelayProject.name) return;
    sequence += 1;
    const project = {
      id: `project-${String(sequence).padStart(3, '0')}`,
      index: String(sequence).padStart(2, '0'),
      name: repoRelayProject.name,
      createdAt: fullTime(repoRelayProject.created_at || Date.now(), 'Invalid Date'),
      // 信箱里有东西，就说明这个项目已经在跑了 —— 不装成"待开工"。
      phase: 'scene',
      source: 'platform',
      mode: 'relay',
      members: [],
    };
    projects.push(project);
    activeId = project.id;
    persistProjects();
    persistActive();
    render();
    onOpenProject(clone(project));
  }

  /** 转接项目写进仓库：仓库是转接的事实源，写不进去要当场说，别假装成功了。 */
  async function rememberRelayProject(name) {
    const response = await formal('/api/formal/relay/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Office-Formal': '1' },
      body: JSON.stringify({ name }),
      cache: 'no-store',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    repoRelayProject = { name: data.name, created_at: data.created_at, updated_at: data.updated_at };
    return data;
  }

  /** 读仓库里那个转接项目；失败保留旧入口，不把网络问题当成项目不存在。 */
  async function loadRepoRelayProject() {
    try {
      const pending = takePrefetchedLobby('repoRelay');
      const response = pending ? await pending : await formal('/api/formal/relay/overview', { cache: 'no-store' });
      if (response?.prefetchError) throw new Error(response.prefetchError);
      if (!response || !response.ok) throw new Error(`HTTP ${response?.status || 0}`);
      const data = await response.json();
      repoRelayProject = data.project || null;
      repoRelayNote = data.project_note || '';
      repoRelayError = '';
    } catch (error) {
      repoRelayError = `转接项目读取失败：${String((error && error.message) || error)}；已保留当前记录`;
    } finally {
      repoRelayLoaded = true;
      render();
    }
  }

  /**
   * 「协作方式」两个选项：派单 / 转接。
   *
   * 它们决定这个项目**走哪条路**，不只是显示差别：
   *   · 派单——平台拆解任务、分派、校验、合入（原来那条路，默认）；
   *   · 转接——平台只当邮局，成员之间写信转达，不建任务、不开工作树。
   * 所以选了转接之后，成员那一栏与「开工配置」都不再适用（转接没有任务目标），
   * 表单里当场把它们收起来，别让人填一份用不上的东西。
   */
  function pickedMode() {
    const picked = createDialog.querySelector('input[name="project-mode"]:checked');
    return picked && picked.value === 'relay' ? 'relay' : 'dispatch';
  }

  function syncMode() {
    const relay = pickedMode() === 'relay';
    const dispatchOnly = createDialog.querySelector('[data-dispatch-only]');
    if (dispatchOnly) dispatchOnly.hidden = relay;
    const hint = createDialog.querySelector('[data-create-hint]');
    const confirm = createDialog.querySelector('[data-confirm-create]');
    const scope = createDialog.querySelector('[data-project-scope]');
    const lead = createDialog.querySelector('[data-create-lead]');
    if (lead) {
      lead.textContent = relay
        ? '填写后直接进入转接视图：写信、看线程与退回，无需再次点击。'
        : '填写后直接进入开工配置，无需再次点击。';
    }
    if (hint) {
      hint.textContent = relay
        ? '创建后直接进入转接视图：写信、看线程与退回。'
        : '创建后将直接打开该项目的开工配置。';
    }
    if (confirm) confirm.textContent = relay ? '创建并进入转接视图' : '创建并进入开工配置';
    // 转接不走正式平台的任务接口，也就不该显示"正在读取正式项目范围"。
    if (scope) scope.hidden = relay;
  }

  /**
   * 让新项目的成员在这个项目**自己的群**里真能干活。
   *
   * 为什么必须做这一步：项目建在平台上时有了自己的群，而每个窗口的 worker 是
   * **按群**起的 —— 只在别的群里跑着的 worker 领不到这个群的活。
   * 2026-11-17 真机走查实测到的就是这个：新建项目后一个成员都没被开通，任务
   * 派出去一直没人领，而界面显示「成员已就位」。
   *
   * 起不来的逐个说出来：人要知道是哪几个窗口没起来、为什么，而不是看到一句
   * 「项目建好了」。
   */
  async function provisionMembers(groupId, members) {
    const failed = [];
    for (const harnessId of members) {
      try {
        // 这一条**不能**走 formal()：formal 会把 X-Office-Group 换成**当前**项目
        // 的群，而新项目此刻还不是当前项目 —— worker 会被起在别的群里，这个项目
        // 照样没人领活（2026-11-17 真机走查实测到的静默失败）。这里自己发请求，
        // 把群写死成这个新项目的群。
        const response = await fetch('/api/formal/harnesses/provision', {
          method: 'POST',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            'X-Office-Formal': '1',
            'X-Office-Group': groupId,
          },
          body: JSON.stringify({ harness_id: harnessId }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const detail = data && data.error;
          failed.push(`${harnessId}（${(detail && detail.message) || `HTTP ${response.status}`}）`);
        }
      } catch (error) {
        failed.push(`${harnessId}（${String((error && error.message) || error)}）`);
      }
    }
    return failed;
  }

  async function createProject() {
    if (createBusy) return;
    const mode = pickedMode();
    const name = projectName.value.trim() || `新项目 ${String(sequence + 1).padStart(2, '0')}`;
    const hint = createDialog.querySelector('[data-create-hint]');
    const confirm = createDialog.querySelector('[data-confirm-create]');
    const selectedMembers = mode === 'relay'
      ? []
      : [...projectMembers.querySelectorAll('input:checked')].map(input => input.value);
    const idleLabel = confirm ? confirm.textContent : '';
    createBusy = true;
    createDialog.dataset.busy = '1';
    if (confirm) { confirm.disabled = true; confirm.textContent = '创建中…'; }
    if (hint) hint.textContent = '正在创建项目…';
    let storedMembers = selectedMembers;
    try {
      // 转接项目先写进仓库再往下走：写不进去就当场说，别让"项目在仓库里"只是嘴上说说。
      if (mode === 'relay') {
        try {
          if (!createKey) createKey = newCreateKey();
          if (hint) hint.textContent = '正在把转接项目写进仓库…';
          await rememberRelayProject(name);
          createKey = '';
        } catch (error) {
          if (error && error.status) createKey = '';
          if (hint) hint.textContent = `没能把项目写进仓库：${error.message}；先修好再建。`;
          return;
        }
      }
      let platformId = '';
      let platformGroup = '';
      if (projectSource.value === 'platform' && mode !== 'relay') {
        // 现在没有云端：界面里的项目**就是**平台上那一个。所以建项目是真的建到平台上，
        // id 由服务端随机生成（名字只是标签，重名不冲突、改名不动 id）。
        // 建不到就当场说，不在本地造一个"看起来建好了"的假象。
        if (hint) hint.textContent = '正在平台上创建项目和主群…';
        let created;
        try {
          if (!createKey) createKey = newCreateKey();
          created = await createPlatformProject(name, selectedMembers, createKey);
        } catch (error) {
          if (error && error.status) createKey = '';
          if (hint) hint.textContent = `没能建到平台上：${error.message}`;
          return;
        }
        platformId = String(created.project_id || '');
        platformGroup = String(created.group_id || '');
        // created.members is the platform's truth; failed_members never joined
        // the group, so they must not be written into the local roster either.
        const failedMemberIds = Array.isArray(created.failed_members)
          ? created.failed_members.map(String)
          : [];
        const reportedMembers = Array.isArray(created.members)
          ? created.members.map(String)
          : selectedMembers;
        storedMembers = reportedMembers.filter(id => !failedMemberIds.includes(id));
        const rosterProblems = failedMemberIds.map(id => `${id}（没有加入项目群）`);
        // 群有了，成员也得在这个群里**真的能干活**（worker 是按群起的）。
        // 这一步失败不推翻项目 —— 项目确实建好了；但起不来的窗口要逐个说出来。
        let workerProblems = [];
        if (platformGroup && storedMembers.length) {
          if (hint) hint.textContent = '正在为这个项目开通成员窗口…';
          workerProblems = await provisionMembers(platformGroup, storedMembers);
        }
        const problems = [...rosterProblems, ...workerProblems];
        memberStartError = problems.length
          ? `以下成员窗口没能加入这个项目或启动 worker：${problems.join('；')}。它们暂时领不到本项目的活。`
          : '';
        if (hint) hint.textContent = memberStartError
          ? '项目已创建，但部分成员没能开通（见大厅提示）。'
          : '项目已创建，正在进入开工配置…';
      } else {
        memberStartError = '';
      }
      sequence += 1;
      const project = {
        id: `project-${String(sequence).padStart(3, '0')}`,
        index: String(sequence).padStart(2, '0'),
        name,
        createdAt: nowTime(),
        phase: 'phone',
        source: projectSource.value,
        // 平台上的那两个 id：改名、移除、找回都按 id 走，不按名字。
        ...(platformId ? { platformProjectId: platformId, platformGroupId: platformGroup } : {}),
        // 走哪条路由这个字段决定（见 syncMode）：'dispatch' 是老路，'relay' 是转接。
        mode,
        members: storedMembers,
      };
      projects.push(project);
      activeId = project.id;
      persistProjects();
      persistActive();
      createKey = '';
      createDialog.close();
      render();
      // `openAfterCreate` tells the host to jump straight into the opening
      // wizard; the lobby no longer round-trips through the project phone.
      // 转接项目没有"开工配置"这一步，所以不带这个标记。
      onOpenProject(clone(project), { openAfterCreate: mode !== 'relay' });
    } finally {
      createBusy = false;
      delete createDialog.dataset.busy;
      if (confirm) {
        confirm.disabled = false;
        confirm.textContent = idleLabel || (mode === 'relay' ? '创建并进入转接视图' : '创建并进入开工配置');
      }
    }
  }

  root.querySelector('[data-new-project]').addEventListener('click', () => {
    if (createBusy) return;
    createKey = '';
    createDialog.showModal();
    syncMode();
    projectName.focus();
  });
  for (const radio of createDialog.querySelectorAll('input[name="project-mode"]')) {
    radio.addEventListener('change', syncMode);
  }
  createDialog.querySelector('[data-close-create]').addEventListener('click', () => { if (!createBusy) createDialog.close(); });
  createDialog.querySelector('[data-confirm-create]').addEventListener('click', () => void createProject());
  createDialog.addEventListener('cancel', event => { event.preventDefault(); if (!createBusy) createDialog.close(); });

  recoverButton.addEventListener('click', () => {
    if (!recoverable || projects.length) return;
    sequence += 1;
    const project = {
      id: `project-${String(sequence).padStart(3, '0')}`,
      index: String(sequence).padStart(2, '0'),
      name: recoverable.name,
      createdAt: nowTime(),
      // 恢复出来的项目在平台上**已经有活了**（taskIds 是从平台读回来的），
      // 所以它不是"待开工"，而是"已经在干"：卡片上要写「已开工 / 进入办公室」，
      // 而不是"先配置一下"——点下去直接就是办公室，写错了会让人以为还得再配一次。
      phase: 'scene',
      source: 'platform',
      members: projectMemberIds(),
      taskIds: recoverable.taskIds,
    };
    projects.push(project);
    activeId = project.id;
    persistProjects();
    persistActive();
    render();
    onOpenProject(clone(project));
  });

  // 同一 origin 的另一个标签页增删项目时，直接刷新大厅列表；否则两个标签页会各自
  // 显示不同的历史，用户又会以为项目丢了。
  window.addEventListener('storage', event => {
    if (event.key === ACTIVE_PROJECT_KEY) {
      activeId = readStoredActiveId();
      if (!projects.some(project => project.id === activeId)) activeId = null;
      render();
      return;
    }
    if (event.key !== PROJECTS_KEY) return;
    projects = readStoredProjects();
    sequence = nextSequence(projects);
    if (!projects.some(project => project.id === activeId)) activeId = null;
    render();
  });

  render();

  return {
    async refresh() {
      // 项目历史也会跨标签页变化；刷新先重读本地事实，再并行更新平台各数据域。
      projects = readStoredProjects();
      sequence = nextSequence(projects);
      if (!projects.some(project => project.id === activeId)) activeId = null;
      render();
      await Promise.allSettled([
        loadRecoverableProject(),
        loadFormalStatus(),
        loadRepoRelayProject(),
        // 刷新不是探测：这里只读安装清单 / 本地缓存，`--version` 子进程必须由
        // 人点「探测这台机器」才启动（见 loadTools 上方的说明）。
        loadTools(),
      ]);
      render();
    },
    showLobby(project = null) {
      // 回到大厅时不能把上一轮开工/连接的模态框留在打开状态：它们会在
      // 大厅或场景上留下一个看不见的 backdrop，页面看起来就像卡死。
      for (const dialog of root.querySelectorAll('dialog[open]')) dialog.close();
      root.hidden = false;
      if (project) activeId = project.id;
      persistActive();
      render();
    },
    hideLobby() {
      for (const dialog of root.querySelectorAll('dialog[open]')) dialog.close();
      root.hidden = true;
    },
    markStarted(id) {
      const target = projects.find(project => project.id === id);
      if (target) target.phase = 'scene';
      activeId = id;
      persistProjects();
      persistActive();
      render();
    },
    // 开工回执里的 task_ids 要回写到项目，正式任务面板才能只显示本项目。
    updateProject(id, patch = {}) {
      const target = projects.find(project => project.id === id);
      if (!target) return null;
      Object.assign(target, patch);
      persistProjects();
      render();
      return clone(target);
    },
    active() { return clone(projects.find(project => project.id === activeId) || null); },
    projects() { return clone(projects); },
  };
}
