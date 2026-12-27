// 「运行观测」独立页面：Token 用量、阶段耗时、窗口协作与任务流转。
//
// 数据全部来自平台已有的只读接口（/status、/tasks?basic=1、/events、/stats、
// /roster、/pool），页面不发任何写请求；某个接口失败时保留上一次成功的数据，
// 把失败原因放到顶部横幅里。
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
} from './observe-data.js';
import { renderObservePage } from './observe-view.js';

const root = document.querySelector('#observeApp');
const REFRESH_MS = 30000;
const state = {
  status: null,
  tasks: [],
  events: [],
  stats: null,
  roster: null,
  pool: null,
  loaded: { core: false, usage: false },
  errors: {},
  rangeHours: 24,
  taskFilter: 'all',
  refreshing: false,
  lastUpdated: null,
};
let inflight = null;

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

function syncRefreshButton() {
  const button = root.querySelector('[data-action="refresh"]');
  if (!button) return;
  button.disabled = state.refreshing;
  button.textContent = state.refreshing ? '刷新中…' : '刷新';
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
    const pool = await api('/pool');
    state.pool = pool || null;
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
  syncRefreshButton();
  const core = loadCore();
  const usage = loadUsage();
  inflight = Promise.all([core, usage]).finally(() => {
    inflight = null;
    state.refreshing = false;
    render();
  });
  return inflight;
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
  const network = buildNetwork({
    agents,
    events: state.events,
    tasks: state.tasks,
    adminId: status.admin ? status.admin.identity : null,
    projectName,
  });
  const swimlane = buildSwimlane({ agents, events: state.events, tasks: state.tasks });
  return {
    state,
    activeProject,
    projectName,
    usage,
    usagePending: !state.loaded.usage,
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
  };
}

function render() {
  const active = document.activeElement;
  const focusKey = active && root.contains(active) && active.dataset ? active.dataset.observeFocus || '' : '';
  const activeProject = readActiveProject();
  const models = buildModels(activeProject);
  root.innerHTML = renderObservePage({ state, models });
  document.title = `运行观测 · ${models.projectName} · Agent Office`;
  if (focusKey) {
    for (const node of root.querySelectorAll('[data-observe-focus]')) {
      if (node.dataset.observeFocus === focusKey) {
        node.focus({ preventScroll: true });
        break;
      }
    }
  }
}

root.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!target || !root.contains(target)) return;
  const action = target.dataset.action;
  if (action === 'refresh') {
    event.preventDefault();
    void refresh();
    return;
  }
  if (action === 'range') {
    const hours = Number(target.dataset.hours);
    if ([6, 12, 24].includes(hours) && hours !== state.rangeHours) {
      state.rangeHours = hours;
      render();
    }
    return;
  }
  if (action === 'task-filter') {
    const filter = String(target.dataset.filter || 'all');
    if (['all', 'active', 'done', 'attention'].includes(filter) && filter !== state.taskFilter) {
      state.taskFilter = filter;
      render();
    }
  }
});

render();
void refresh();
setInterval(() => {
  if (document.hidden || inflight) return;
  void refresh();
}, REFRESH_MS);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || inflight) return;
  if (!state.lastUpdated || Date.now() - state.lastUpdated > 15000) void refresh();
});
