// 「运行观测」独立页面：Token 用量、阶段耗时、窗口协作与任务流转。
//
// 数据来自平台只读接口（/status、/tasks?basic=1、/events、/stats、/roster、
// /pool/usage）；页面不发任何写请求。某个接口失败时保留上一次成功的数据，
// 把失败原因放到顶部横幅里。页面按区域增量刷新：数据没变的区域不重画，
// 保留滚动位置、键盘焦点与悬浮状态；也可以暂停 30 秒自动刷新。
import './observe.css';
import { formalJson } from './formal-api.js';
import {
  buildAgents,
  buildNetwork,
  buildQuality,
  buildStageTimings,
  buildSwimlane,
  buildTaskSummary,
  buildTaskViews,
  buildTrend,
  buildUsage,
  normalizeAgentId,
} from './observe-data.js';
import { renderObservePage, renderRegions, updatedLabel } from './observe-view.js';

const root = document.querySelector('#observeApp');
const REFRESH_MS = 30000;
const AUTO_KEY = 'agent-office.observe.auto-paused.v1';
const SCROLL_SELECTORS = ['.obs-task-list', '.obs-quality-list', '.obs-network-scroll', '.obs-swim-scroll'];

function readAutoPaused() {
  try {
    return sessionStorage.getItem(AUTO_KEY) === '1';
  } catch {
    return false;
  }
}

const state = {
  status: null,
  tasks: [],
  events: [],
  stats: null,
  roster: null,
  pool: null,
  loaded: { core: false, usage: false },
  // 每个接口是否至少成功读到过一次。一次都没成功时，界面必须说“未读到”，
  // 不能用 0 / “还没有记录”冒充一个成功的空结果。
  ok: { status: false, tasks: false, events: false, stats: false, roster: false, pool: false },
  errors: {},
  rangeHours: 24,
  taskFilter: 'all',
  taskQuery: '',
  selectedAgent: '',
  autoPaused: readAutoPaused(),
  refreshing: false,
  failures: 0,
  lastUpdated: null,
  markerKey: '',
  markerTitle: '',
};
let inflight = null;
let regionHtml = null;

function readActiveProject() {
  try {
    const raw = localStorage.getItem('agent-office.active-project.v1');
    const list = JSON.parse(localStorage.getItem('agent-office.projects.v1') || '[]');
    const hit = (Array.isArray(list) ? list : []).find((item) => item && item.id === raw);
    return hit ? { id: hit.id, name: hit.name || hit.id } : null;
  } catch {
    return null;
  }
}

const api = (path) => formalJson(`/api/formal${path}`);

function setAutoPaused(paused) {
  state.autoPaused = Boolean(paused);
  try {
    sessionStorage.setItem(AUTO_KEY, state.autoPaused ? '1' : '0');
  } catch {
    // sessionStorage 不可用时只影响刷新后是否记住暂停状态。
  }
}

function syncHeaderChrome() {
  const updated = root.querySelector('[data-obs-updated]');
  if (updated) updated.textContent = updatedLabel(state);
  const refreshButton = root.querySelector('[data-action="refresh"]');
  if (refreshButton) {
    refreshButton.disabled = state.refreshing;
    refreshButton.textContent = state.refreshing ? '刷新中…' : '刷新';
  }
  const autoButton = root.querySelector('[data-action="toggle-auto"]');
  if (autoButton) {
    autoButton.textContent = state.autoPaused ? '继续刷新' : '暂停刷新';
    autoButton.setAttribute('aria-pressed', String(state.autoPaused));
    autoButton.title = state.autoPaused ? '恢复每 30 秒自动刷新' : '暂停每 30 秒自动刷新';
  }
  const main = root.querySelector('.obs-main');
  if (main) main.setAttribute('aria-busy', state.refreshing ? 'true' : 'false');
}

async function loadCore() {
  const entries = [
    ['status', () => api('/status')],
    ['tasks', () => api('/tasks?basic=1')],
    ['events', () => api('/events?limit=400')],
    ['stats', () => api('/stats')],
    ['roster', () => api('/roster')],
  ];
  const results = await Promise.allSettled(entries.map(([, load]) => load()));
  const nextErrors = { ...state.errors };
  let success = false;
  results.forEach((result, index) => {
    const key = entries[index][0];
    if (result.status === 'rejected') {
      nextErrors[key] = String(result.reason?.message || result.reason || '读取失败');
      return;
    }
    success = true;
    state.ok[key] = true;
    delete nextErrors[key];
    const value = result.value;
    if (key === 'status') state.status = value || null;
    else if (key === 'tasks') state.tasks = Array.isArray(value?.tasks) ? value.tasks : [];
    else if (key === 'events') state.events = Array.isArray(value?.events) ? value.events : [];
    else if (key === 'stats') state.stats = value || null;
    else if (key === 'roster') state.roster = value || null;
  });
  state.errors = nextErrors;
  state.loaded.core = true;
  if (success) state.lastUpdated = Date.now();
  render();
}

async function loadUsage() {
  try {
    const pool = await api('/pool/usage');
    state.pool = pool || null;
    state.ok.pool = true;
    const nextErrors = { ...state.errors };
    delete nextErrors.pool;
    state.errors = nextErrors;
    state.lastUpdated = Date.now();
  } catch (error) {
    state.errors = { ...state.errors, pool: String(error?.message || error || '读取失败') };
  }
  state.loaded.usage = true;
  render();
}

function refresh() {
  if (inflight) return inflight;
  state.refreshing = true;
  syncHeaderChrome();
  const core = loadCore();
  const usage = loadUsage();
  inflight = Promise.all([core, usage]).finally(() => {
    inflight = null;
    state.refreshing = false;
    // Keep retrying, but back off (with jitter) while an endpoint is down.
    // A 30-second fixed poll against a failing backend only adds load; once a
    // refresh succeeds the next interval returns to the normal cadence.
    state.failures = Object.keys(state.errors || {}).length
      ? Math.min((state.failures || 0) + 1, 3)
      : 0;
    render();
    scheduleAutoRefresh();
  });
  return inflight;
}

let autoTimer = null;

function scheduleAutoRefresh() {
  if (autoTimer) clearTimeout(autoTimer);
  const base = REFRESH_MS * 2 ** Math.min(state.failures || 0, 3);
  const jitter = 0.9 + Math.random() * 0.2;
  autoTimer = setTimeout(() => {
    autoTimer = null;
    if (!document.hidden && !inflight && !state.autoPaused) void refresh();
    else scheduleAutoRefresh();
  }, Math.round(base * jitter));
}

function buildModels(activeProject) {
  const status = state.status || {};
  const projectName = (activeProject && activeProject.name) || status.project_id || '当前项目';
  const usage = buildUsage(state.pool);
  const trend = buildTrend(state.pool, state.rangeHours);
  const summary = buildTaskSummary(state.tasks);
  const taskViews = buildTaskViews(state.tasks, state.events);
  const stage = buildStageTimings(state.tasks, state.events);
  const quality = buildQuality(state.stats);
  const agents = buildAgents({
    status: state.status,
    roster: state.roster,
    stats: state.stats,
    usage,
    tasks: state.tasks,
    events: state.events,
  });
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  let selectedAgent = normalizeAgentId(state.selectedAgent || '');
  if (selectedAgent && !agentById.has(selectedAgent)) {
    state.selectedAgent = '';
    selectedAgent = '';
  }
  const network = buildNetwork({
    agents,
    events: state.events,
    tasks: state.tasks,
    adminId: status.admin ? status.admin.identity : null,
    projectName,
    focusAgentId: selectedAgent,
  });
  const swimlane = buildSwimlane({
    agents,
    events: state.events,
    tasks: state.tasks,
    focusAgentId: selectedAgent,
  });
  if (state.markerKey) {
    const exists = swimlane.lanes.some((lane) =>
      lane.markers.some((marker) => `${lane.agent.id}:${marker.seq}:${marker.id}` === state.markerKey),
    );
    if (!exists) {
      state.markerKey = '';
      state.markerTitle = '';
    }
  }
  return {
    state,
    activeProject,
    projectName,
    usage,
    usagePending: !state.loaded.usage,
    usageUnavailable: state.loaded.usage && !state.ok.pool,
    unavailable: {
      tasks: state.loaded.core && !state.ok.tasks,
      events: state.loaded.core && !state.ok.events,
      stats: state.loaded.core && !state.ok.stats,
      roster: state.loaded.core && !state.ok.roster,
    },
    trend,
    summary,
    taskViews,
    stage,
    quality,
    agents,
    agentById,
    network,
    swimlane,
    rangeHours: state.rangeHours,
    taskFilter: state.taskFilter,
    taskQuery: state.taskQuery,
    selectedAgent,
  };
}

function captureFocusState() {
  const active = document.activeElement;
  if (!active || !root.contains(active)) return null;
  const key = active.dataset ? active.dataset.observeFocus || '' : '';
  const selection = active instanceof HTMLInputElement && active.type === 'search'
    ? { start: active.selectionStart, end: active.selectionEnd }
    : null;
  return key || selection ? { key, selection } : null;
}

function restoreFocusState(snapshot) {
  if (!snapshot || !snapshot.key) return;
  const nodes = [...root.querySelectorAll('[data-observe-focus]')].filter(
    (node) => node.dataset.observeFocus === snapshot.key,
  );
  const target = nodes.find((node) => node.getClientRects().length > 0) || nodes[0];
  if (!target || typeof target.focus !== 'function') return;
  if (document.activeElement !== target) target.focus({ preventScroll: true });
  if (snapshot.selection && target instanceof HTMLInputElement) {
    try {
      target.setSelectionRange(snapshot.selection.start, snapshot.selection.end);
    } catch {
      // 某些输入类型不支持选区，保持焦点即可。
    }
  }
}

function captureViewState() {
  const containers = new Map();
  for (const selector of SCROLL_SELECTORS) {
    const node = root.querySelector(selector);
    if (node) containers.set(selector, { top: node.scrollTop, left: node.scrollLeft });
  }
  return {
    focus: captureFocusState(),
    scroll: { top: window.scrollY, left: window.scrollX, containers },
    detailsCaptured: Boolean(root.querySelector('[data-observe-details]')),
    openDetails: new Set(
      [...root.querySelectorAll('[data-observe-details][open]')]
        .map((node) => node.dataset.observeDetails || '')
        .filter(Boolean),
    ),
  };
}

function restoreViewState(snapshot) {
  if (!snapshot) return;
  // <details> open state is a DOM property, not an attribute in the HTML we
  // reassemble on refresh. Restore it before focusing the summary that was open
  // (mobile timeline lanes and the hourly detail table).
  if (snapshot.detailsCaptured) {
    for (const node of root.querySelectorAll('[data-observe-details]')) {
      node.open = snapshot.openDetails.has(node.dataset.observeDetails || '');
    }
  }
  restoreFocusState(snapshot.focus);
  for (const [selector, value] of snapshot.scroll.containers) {
    const node = root.querySelector(selector);
    if (!node) continue;
    node.scrollTop = value.top;
    node.scrollLeft = value.left;
  }
  if (Math.abs(window.scrollY - snapshot.scroll.top) > 1 || Math.abs(window.scrollX - snapshot.scroll.left) > 1) {
    window.scrollTo(snapshot.scroll.left, snapshot.scroll.top);
  }
}

function syncMarkerDetail() {
  const box = root.querySelector('[data-marker-box]');
  if (box) {
    box.textContent = state.markerTitle || '聚焦或点选时间线圆点/事件可查看详情；键盘 Tab 可逐个浏览。';
  }
  for (const node of root.querySelectorAll('[data-marker-key]')) {
    const active = Boolean(state.markerKey) && node.dataset.markerKey === state.markerKey;
    node.classList.toggle('is-selected', active);
    node.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function activateMarker(marker) {
  const key = marker.dataset.markerKey || '';
  if (!key) return;
  state.markerKey = key;
  state.markerTitle = marker.dataset.markerTitle || '';
  syncMarkerDetail();
}

function render(options = {}) {
  const activeProject = readActiveProject();
  const models = buildModels(activeProject);
  if (!state.loaded.core) {
    if (root.dataset.mode !== 'skeleton') {
      const snapshot = captureViewState();
      root.innerHTML = renderObservePage({ state, models });
      root.dataset.mode = 'skeleton';
      regionHtml = null;
      restoreViewState(snapshot);
    }
    syncHeaderChrome();
    return;
  }
  const regions = renderRegions({ state, models });
  const pageKey = `${models.projectName}::${state.status && state.status.group_id ? state.status.group_id : ''}`;
  const hasLayout = root.dataset.mode === 'content' && root.dataset.pageKey === pageKey && regionHtml && root.querySelector('.obs-main');
  if (!hasLayout) {
    const snapshot = captureViewState();
    root.innerHTML = renderObservePage({ state, models, regions });
    root.dataset.mode = 'content';
    root.dataset.pageKey = pageKey;
    regionHtml = regions;
    document.title = `运行观测 · ${models.projectName} · Agent Office`;
    restoreViewState(snapshot);
    syncHeaderChrome();
    syncMarkerDetail();
    return;
  }
  const only = Array.isArray(options.only) ? new Set(options.only) : null;
  const snapshot = captureViewState();
  let needsFull = false;
  if (only) {
    for (const key of only) {
      if (!root.querySelector(`[data-observe-region="${key}"]`)) {
        needsFull = true;
        break;
      }
    }
  }
  if (!needsFull) {
    for (const [key, html] of Object.entries(regions)) {
      if (only && !only.has(key)) continue;
      if (regionHtml[key] === html) continue;
      const target = root.querySelector(`[data-observe-region="${key}"]`);
      if (!target) {
        needsFull = true;
        break;
      }
      target.outerHTML = html;
      regionHtml[key] = html;
    }
  }
  if (needsFull) {
    root.innerHTML = renderObservePage({ state, models, regions });
    root.dataset.mode = 'content';
    root.dataset.pageKey = pageKey;
    regionHtml = regions;
    document.title = `运行观测 · ${models.projectName} · Agent Office`;
  }
  restoreViewState(snapshot);
  syncHeaderChrome();
  syncMarkerDetail();
}

root.addEventListener('click', (event) => {
  const marker = event.target instanceof Element ? event.target.closest('[data-marker-key]') : null;
  if (marker && root.contains(marker)) {
    activateMarker(marker);
    return;
  }
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!target || !root.contains(target)) return;
  const action = target.dataset.action;
  if (action === 'refresh') {
    event.preventDefault();
    void refresh();
    return;
  }
  if (action === 'toggle-auto') {
    event.preventDefault();
    setAutoPaused(!state.autoPaused);
    render({ only: ['intro'] });
    return;
  }
  if (action === 'range') {
    const hours = Number(target.dataset.hours);
    if ([6, 12, 24].includes(hours) && hours !== state.rangeHours) {
      state.rangeHours = hours;
      render({ only: ['trend'] });
    }
    return;
  }
  if (action === 'task-filter') {
    const filter = String(target.dataset.filter || 'all');
    if (['all', 'active', 'done', 'attention'].includes(filter) && filter !== state.taskFilter) {
      state.taskFilter = filter;
      render({ only: ['tasks'] });
    }
    return;
  }
  if (action === 'select-agent') {
    const agent = normalizeAgentId(target.dataset.agent || '');
    state.selectedAgent = agent && state.selectedAgent === agent ? '' : agent;
    render();
  }
});

root.addEventListener('input', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || !target.matches('[data-task-search]')) return;
  state.taskQuery = target.value;
  // IME composition replaces the candidate window if the input is swapped
  // now. Wait for compositionend, then render once with the final text.
  if (event.isComposing || composingSearch) return;
  render({ only: ['tasks'] });
});

let composingSearch = false;
root.addEventListener('compositionstart', (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.matches('[data-task-search]')) {
    composingSearch = true;
  }
});
root.addEventListener('compositionend', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || !target.matches('[data-task-search]')) return;
  composingSearch = false;
  state.taskQuery = target.value;
  render({ only: ['tasks'] });
});

root.addEventListener('focusin', (event) => {
  const marker = event.target instanceof Element ? event.target.closest('[data-marker-key]') : null;
  if (marker) activateMarker(marker);
});

root.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!target || target.matches('button, a, input, select, textarea')) return;
  event.preventDefault();
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
});

render();
void refresh();
scheduleAutoRefresh();
document.addEventListener('visibilitychange', () => {
  if (document.hidden || inflight || state.autoPaused) return;
  if (!state.lastUpdated || Date.now() - state.lastUpdated > 15000) void refresh();
});
