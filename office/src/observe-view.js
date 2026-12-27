// 运行观测页的视图层：只把 observe.js 组好的模型画成 HTML / SVG。
// 所有来自接口的文字都经过 escapeHtml；不写内联事件处理器。
import { escapeHtml } from './html-escape.js';
import {
  AGENT_PALETTE,
  SERIES_COLORS,
  clipText,
  compactNumber,
  filterTaskViews,
  formatClock,
  formatDuration,
  formatPercent,
  formatStamp,
  groupDigits,
  normalizeAgentId,
} from './observe-data.js';

const escape = escapeHtml;

const RANGE_OPTIONS = [
  { hours: 6, label: '近 6 小时' },
  { hours: 12, label: '近 12 小时' },
  { hours: 24, label: '近 24 小时' },
];
const TASK_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '进行中' },
  { key: 'done', label: '已完成' },
  { key: 'attention', label: '需关注' },
];
const CATEGORY_LEGEND = [
  { key: 'claim', label: '领取' },
  { key: 'work', label: '执行' },
  { key: 'submit', label: '提交' },
  { key: 'verify', label: '校验' },
  { key: 'review', label: '评审' },
  { key: 'merge', label: '合入' },
  { key: 'risk', label: '异常' },
  { key: 'other', label: '其他' },
];
const STEP_TEXT = { done: '已完成', active: '进行中', attention: '需处理', failed: '未完成', pending: '未开始' };
const ERROR_LABELS = {
  status: '窗口状态',
  tasks: '任务列表',
  events: '事件记录',
  stats: '协作质量',
  roster: '窗口名册',
  pool: '额度与用量',
};
const ROLE_LABELS = { admin: '管理员', member: '成员窗口', assistant: '平台助手' };

function clockSeconds(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function swatch(color) {
  return `<i class='obs-swatch' style='background:${color}' aria-hidden='true'></i>`;
}

function avatar(name, color, size = 'md') {
  const chars = Array.from(String(name || '?').trim());
  const initial = chars[0] || '?';
  return `<span class='obs-avatar obs-avatar-${size}' style='background:${color}' aria-hidden='true'>${escape(initial)}</span>`;
}

function kpiCard({ label, value, sub, hero = false }) {
  return `<article class='obs-kpi${hero ? ' is-hero' : ''}'>
    <span class='obs-kpi-label'>${escape(label)}</span>
    <strong class='obs-kpi-value'>${escape(value)}</strong>
    <span class='obs-kpi-sub'>${escape(sub || '')}</span>
  </article>`;
}

function emptyState(title, detail, compact = false) {
  return `<div class='obs-empty${compact ? ' is-compact' : ''}'><strong>${escape(title)}</strong>${detail ? `<p>${escape(detail)}</p>` : ''}</div>`;
}

function skeletonBlock(height) {
  return `<div class='obs-skeleton' style='height:${height}px'></div>`;
}

export function updatedLabel(state) {
  if (state.refreshing && !state.lastUpdated) return '正在读取…';
  if (state.refreshing) return '正在更新…';
  if (state.lastUpdated) return `更新于 ${clockSeconds(state.lastUpdated)}${state.autoPaused ? ' · 已暂停' : ''}`;
  if (state.autoPaused) return '自动刷新已暂停';
  return '等待首次读取';
}

function renderHeader(state, activeProject) {
  const status = state.status;
  const projectName = (activeProject && activeProject.name) || (status && status.project_id) || '当前项目';
  const groupId = (status && status.group_id) || '';
  const updated = updatedLabel(state);
  const autoLabel = state.autoPaused ? '继续刷新' : '暂停刷新';
  const autoTitle = state.autoPaused ? '恢复每 30 秒自动刷新' : '暂停每 30 秒自动刷新';
  return `<header class='obs-top'>
    <div class='obs-top-inner'>
      <div class='obs-brand'>
        <a class='obs-mark' href='/' aria-label='返回 Agent Office'>AO</a>
        <div class='obs-brand-text'>
          <span class='obs-eyebrow'>AGENT OFFICE · 运行观测</span>
          <h1>运行观测</h1>
        </div>
      </div>
      <div class='obs-scope' title='当前项目与群'>
        <span class='obs-scope-project'>${escape(projectName)}</span>
        <span class='obs-scope-meta'>${groupId ? `群 ${escape(groupId)}` : '未连接正式平台'}</span>
      </div>
      <div class='obs-actions'>
        <span class='obs-updated' data-obs-updated role='status' aria-live='polite'>${escape(updated)}</span>
        <button class='obs-btn obs-btn-quiet' type='button' data-action='toggle-auto' data-observe-focus='auto' aria-pressed='${state.autoPaused}' title='${autoTitle}'>${autoLabel}</button>
        <button class='obs-btn' type='button' data-action='refresh' data-observe-focus='refresh' ${state.refreshing ? 'disabled' : ''}>${state.refreshing ? '刷新中…' : '刷新'}</button>
        <a class='obs-btn obs-btn-ghost' href='/'>返回办公室</a>
      </div>
    </div>
  </header>`;
}

function renderSkeleton() {
  return `<main class='obs-main' aria-busy='true'>
    <div class='obs-loading-head'>
      ${skeletonBlock(16)}
      ${skeletonBlock(34)}
      ${skeletonBlock(14)}
    </div>
    <div class='obs-kpis obs-kpis-skeleton' aria-hidden='true'>
      ${Array.from({ length: 6 }, () => `<div class='obs-skeleton obs-skeleton-kpi'></div>`).join('')}
    </div>
    <div class='obs-grid' aria-hidden='true'>
      <div class='obs-card obs-span-8'>${skeletonBlock(280)}</div>
      <div class='obs-card obs-span-4'>${skeletonBlock(280)}</div>
      <div class='obs-card obs-span-12'>${skeletonBlock(220)}</div>
    </div>
    <p class='obs-loading-text' role='status'>正在读取运行数据…</p>
  </main>`;
}

function renderBanners(state) {
  const errors = Object.entries(state.errors || {}).filter(([, message]) => Boolean(message));
  const banners = [];
  if (state.loaded.core && state.status && state.status.connected === false) {
    banners.push(`<div class='obs-banner is-warn' role='status'><b>未连接正式平台</b><span>现在只能读到本机界面；任务、窗口与用量需要平台连接。</span></div>`);
  }
  if (errors.length) {
    const parts = errors.map(([key, message]) => `${ERROR_LABELS[key] || key}（${message}）`).join('、');
    const keyLabel = (key) => ERROR_LABELS[key] || key;
    const never = errors.map(([key]) => key).filter((key) => !state.ok || !state.ok[key]);
    const kept = errors.map(([key]) => key).filter((key) => state.ok && state.ok[key]);
    let follow = '这些数据还没有成功读到过，页面不会用 0 或“暂无”代替；';
    if (never.length && kept.length) {
      follow = `本次没读到：${never.map(keyLabel).join('、')}；${kept.map(keyLabel).join('、')}保留上一次成功的数据；`;
    } else if (!never.length) {
      follow = '页面保留上一次成功的数据；';
    }
    banners.push(`<div class='obs-banner is-error' role='alert'><b>部分数据没读到</b><span>${escape(parts)}。${escape(follow)}稍后自动重试或点「刷新」。</span></div>`);
  }
  return banners.join('');
}

function niceMax(value) {
  if (!(value > 0)) return 1;
  const exponent = 10 ** Math.floor(Math.log10(value));
  const fraction = value / exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * exponent;
}

function trendSvg(trend) {
  const W = 920;
  const H = 300;
  const M = { top: 18, right: 14, bottom: 34, left: 58 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const max = niceMax(trend.max);
  const n = trend.buckets.length;
  const slot = plotW / Math.max(1, n);
  const barW = Math.min(30, Math.max(5, slot * 0.58));
  const aria = `最近 ${n} 小时 Token 用量趋势：合计 ${compactNumber(trend.total)} tokens，峰值 ${compactNumber(trend.max)}`;
  let out = `<svg class='obs-chart-svg' viewBox='0 0 ${W} ${H}' role='img' aria-label='${escape(aria)}' preserveAspectRatio='xMidYMid meet'>`;
  out += `<title>${escape(aria)}</title>`;
  for (const ratio of [0, 0.25, 0.5, 0.75, 1]) {
    const y = M.top + plotH - ratio * plotH;
    out += `<line x1='${M.left}' y1='${y.toFixed(1)}' x2='${W - M.right}' y2='${y.toFixed(1)}' stroke='${ratio === 0 ? '#D8D2C6' : '#EEE9E0'}' stroke-width='1'/>`;
    out += `<text x='${M.left - 9}' y='${(y + 3.5).toFixed(1)}' text-anchor='end' font-size='10.5' fill='#6F6659'>${escape(ratio === 0 ? '0' : compactNumber(max * ratio))}</text>`;
  }
  const labelStep = Math.max(1, Math.ceil(n / 6));
  for (let index = 0; index < n; index += 1) {
    const bucket = trend.buckets[index];
    const centerX = M.left + slot * index + slot / 2;
    const x = centerX - barW / 2;
    const segments = [
      { key: 'prompt', value: bucket.prompt, color: SERIES_COLORS.prompt, label: '输入' },
      { key: 'completion', value: bucket.completion, color: SERIES_COLORS.completion, label: '输出' },
      { key: 'reported', value: bucket.reported, color: SERIES_COLORS.reported, label: '成员自报' },
    ];
    let cursor = M.top + plotH;
    let rects = '';
    for (const segment of segments) {
      if (!(segment.value > 0)) continue;
      const raw = (segment.value / max) * plotH;
      const height = Math.max(1.5, raw);
      cursor -= height;
      rects += `<rect class='obs-bar' x='${x.toFixed(1)}' y='${cursor.toFixed(1)}' width='${barW.toFixed(1)}' height='${height.toFixed(1)}' rx='2' fill='${segment.color}'/>`;
    }
    const tip = `${bucket.label} · 输入 ${groupDigits(bucket.prompt)} · 输出 ${groupDigits(bucket.completion)} · 成员自报 ${groupDigits(bucket.reported)} · 合计 ${groupDigits(bucket.total)} tokens${bucket.requests ? ` · ${groupDigits(bucket.requests)} 次调用` : ''}`;
    out += `<g class='obs-trend-col'><title>${escape(tip)}</title>${rects}<rect x='${(M.left + slot * index).toFixed(1)}' y='${M.top}' width='${slot.toFixed(1)}' height='${plotH}' fill='transparent'/></g>`;
    if (index % labelStep === 0) {
      out += `<text x='${centerX.toFixed(1)}' y='${H - 12}' text-anchor='middle' font-size='10.5' fill='#6F6659'>${escape(bucket.label)}</text>`;
    }
  }
  out += '</svg>';
  return out;
}

function trendDetailsTable(trend) {
  const rows = trend.buckets.map((bucket) => `<tr>
    <th scope='row'>${escape(bucket.label)}</th>
    <td>${escape(groupDigits(bucket.requests))}</td>
    <td>${escape(groupDigits(bucket.prompt))}</td>
    <td>${escape(groupDigits(bucket.completion))}</td>
    <td>${escape(groupDigits(bucket.reported))}</td>
    <td>${escape(groupDigits(bucket.total))}</td>
  </tr>`).join('');
  return `<details class='obs-trend-details' data-observe-details='trend-hours'>
    <summary data-observe-focus='trend-details'>逐小时明细（可展开，键盘与触屏可读）</summary>
    <div class='obs-trend-table-wrap'>
      <table class='obs-trend-table'>
        <caption>最近 ${trend.buckets.length} 小时逐小时 Token 用量</caption>
        <thead><tr><th scope='col'>时段</th><th scope='col'>调用</th><th scope='col'>输入</th><th scope='col'>输出</th><th scope='col'>成员自报</th><th scope='col'>合计</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </details>`;
}

function renderTrendCard(models) {
  const { usagePending, usageUnavailable, trend, rangeHours } = models;
  const ranges = RANGE_OPTIONS.map((option) => `<button type='button' class='obs-seg-btn' data-action='range' data-hours='${option.hours}' data-observe-focus='range:${option.hours}' aria-pressed='${rangeHours === option.hours}'>${option.label}</button>`).join('');
  const legend = `<div class='obs-chart-legend'>
    <span>${swatch(SERIES_COLORS.prompt)}输入</span>
    <span>${swatch(SERIES_COLORS.completion)}输出</span>
    <span>${swatch(SERIES_COLORS.reported)}成员自报</span>
    ${!usagePending && trend.hasTokens ? `<span class='obs-legend-total'>区间合计 ${compactNumber(trend.total)} tokens</span>` : ''}
  </div>`;
  let body = '';
  if (usagePending) {
    body = `<div class='obs-chart-pending'><div class='obs-skeleton' style='height:230px'></div><p>正在读取用量时间线…</p></div>`;
  } else if (usageUnavailable) {
    body = emptyState('Token 用量没读到', '顶部是用量接口的失败原因；这里不把没读到显示成 0。稍后会自动重试，也可以点「刷新」。');
  } else if (!trend.buckets.length) {
    body = emptyState('还没有小时用量桶', '平台返回的用量时间线是空的。有调用后，这里会出现按小时堆叠的柱形。');
  } else if (!trend.hasTokens) {
    const requests = trend.buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
    body = requests
      ? emptyState('有调用，但 Token 还没计量', `最近 ${trend.buckets.length} 小时有 ${groupDigits(requests)} 次调用，平台还没有记录 prompt / completion token；这里不拿 0 当成用量。`)
      : emptyState(`最近 ${trend.buckets.length} 小时还没有用量记录`, '有了模型调用之后，这里会按小时显示输入、输出与成员自报；现在没有可画的数据。');
  } else {
    const peak = trend.peak ? `峰值 ${trend.peak.label}（${compactNumber(trend.peak.total)} tokens）` : '';
    const reported = trend.buckets.reduce((sum, bucket) => sum + bucket.reported, 0);
    body = `<div class='obs-chart'>${trendSvg(trend)}</div>
      <div class='obs-trend-foot'><span>${escape(peak)}</span>${reported > 0 ? `<span>其中成员自报 ${compactNumber(reported)} tokens</span>` : '<span>全部为额度池记账</span>'}<span>每根柱子是一小时；悬停或展开下方明细查看</span></div>
      ${trendDetailsTable(trend)}`;
  }
  return `<section class='obs-card obs-span-8' data-observe-region='trend'>
    <header class='obs-card-head'>
      <div><p class='obs-card-kicker'>TOKEN USAGE</p><h3>Token 用量趋势</h3><p class='obs-card-sub'>额度池账与成员自报分开记账、按小时堆叠；成员自报是自带模型的用量，不混进额度池。</p></div>
      <div class='obs-seg' role='group' aria-label='统计时间范围'>${ranges}</div>
    </header>
    ${usagePending ? '' : legend}
    ${body}
  </section>`;
}

function renderStageCard(models) {
  const { stage, taskViews, unavailable } = models;
  let body;
  if (!stage.hasData) {
    body = unavailable.tasks || unavailable.events
      ? emptyState('阶段数据没读到', '任务或事件接口失败，暂时算不出阶段耗时；这里不把没读到当成“没有完整阶段”。')
      : emptyState('还算不出阶段耗时', '还没有完整的「领取 → 提交」事件时间戳；任务跑起来后这里会按阶段拆开。');
  } else {
    let cursor = 0;
    const stops = [];
    for (const segment of stage.segments) {
      if (!(segment.seconds > 0)) continue;
      const start = cursor;
      cursor += segment.share * 100;
      stops.push(`${segment.color} ${start.toFixed(2)}% ${cursor.toFixed(2)}%`);
    }
    const gradient = stops.length ? `conic-gradient(${stops.join(', ')})` : 'conic-gradient(#ECE7DD 0 100%)';
    const aria = stage.segments.map((segment) => `${segment.label} ${formatPercent(segment.share)}`).join('，');
    const legend = stage.segments.map((segment) => `<li><span class='obs-donut-label'>${swatch(segment.color)}${escape(segment.label)}</span><b>${escape(formatDuration(segment.seconds))}</b><em>${formatPercent(segment.share)}</em></li>`).join('');
    const incomplete = Math.max(0, taskViews.length - stage.taskCount);
    body = `<div class='obs-donut-layout'>
      <div class='obs-donut' role='img' aria-label='阶段耗时占比：${escape(aria)}' style='background:${gradient}'>
        <div class='obs-donut-center'><strong>${escape(formatDuration(stage.totalSeconds))}</strong><span>已记录</span></div>
      </div>
      <ul class='obs-donut-legend'>${legend}</ul>
    </div>
    <p class='obs-card-note'>覆盖 ${stage.taskCount} 条有完整事件的任务${incomplete ? `（另有 ${incomplete} 条还没走到提交/合入，未计入）` : ''}；多轮尝试取最后一次「领取 → 提交」，未完成阶段不计。</p>`;
  }
  return `<section class='obs-card obs-span-4' data-observe-region='stage'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>TIME BREAKDOWN</p><h3>阶段耗时</h3><p class='obs-card-sub'>按事件时间戳估算：执行、校验、评审与合入。</p></div></header>
    ${body}
  </section>`;
}

function renderAgentRows(models) {
  const { agents, usagePending, usageUnavailable, quality, selectedAgent = '', unavailable } = models;
  if (!agents.length) {
    return unavailable.roster
      ? emptyState('窗口名册没读到', '顶部是名册接口的失败原因；窗口用量与协作表现稍后再看。')
      : emptyState('还没有窗口参与本项目', '登记并加入项目、领取任务之后，这里会出现每个窗口的用量与协作表现。');
  }
  const maxTokens = agents.reduce((best, agent) => Math.max(best, agent.tokens), 0);
  const rows = agents.map((agent) => {
    const selected = selectedAgent === agent.id;
    const roleTag = `<span class='obs-tag is-role'>${escape(ROLE_LABELS[agent.role] || '成员窗口')}</span>`;
    const liveTag = !agent.liveKnown ? '' : agent.live ? `<span class='obs-tag is-live'>在线</span>` : `<span class='obs-tag is-offline'>离线</span>`;
    let tokenCell;
    if (usagePending) tokenCell = `<span class='obs-pending'>读取中…</span>`;
    else if (usageUnavailable) tokenCell = `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>用量未读到</span>`;
    else if (!agent.tokens) tokenCell = `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>暂无 token 记录</span>`;
    else tokenCell = `<div class='obs-usage-head' title='占总用量 ${formatPercent(agent.share, 1)}'><strong>${escape(compactNumber(agent.tokens))}</strong><span>${formatPercent(agent.share, 1)}</span></div><div class='obs-usage-bar' aria-hidden='true'><i style='width:${maxTokens > 0 ? Math.max(2, (agent.tokens / maxTokens) * 100).toFixed(1) : 0}%;background:${agent.color}'></i></div><span class='obs-sub'>${escape(`输入 ${compactNumber(agent.promptTokens)} · 输出 ${compactNumber(agent.completionTokens)}`)}${agent.reportedTokens ? escape(` · 自报 ${compactNumber(agent.reportedTokens)}`) : ''}</span>`;
    const callsCell = usagePending
      ? `<span class='obs-pending'>读取中…</span>`
      : usageUnavailable
        ? `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>用量未读到</span>`
        : `<strong class='obs-cell-main'>${escape(groupDigits(agent.requests))}</strong><span class='obs-sub'>缓存命中 ${formatPercent(agent.cacheHitRate, 1)}</span>`;
    const qualityCell = !quality.hasData
      ? `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>${unavailable.stats ? '协作质量未读到' : '暂无协作记录'}</span>`
      : `<strong class='obs-cell-main'>${agent.merged} / ${agent.submissions}</strong><span class='obs-sub'>一次通过 ${formatPercent(agent.firstPassRate)}</span>`;
    const durationCell = !quality.hasData
      ? `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>${unavailable.stats ? '协作质量未读到' : '暂无记录'}</span>`
      : `<strong class='obs-cell-main'>${escape(formatDuration(agent.medianDurationSeconds))}</strong><span class='obs-sub'>${agent.reworks} 返工 · ${agent.abandons} 放弃</span>`;
    return `<div class='obs-agent-row${selected ? ' is-selected' : ''}' role='row'>
      <div class='obs-agent-main' role='cell'>
        <button type='button' class='obs-agent-pick' data-action='select-agent' data-agent='${escape(agent.id)}' data-observe-focus='agent-pick:${escape(agent.id)}' aria-pressed='${selected}' title='${selected ? '取消窗口联动筛选' : '在 Agent 网络、协作时间线与协作任务中联动筛选该窗口'}'>
          ${avatar(agent.name, agent.color)}
          <span class='obs-agent-id'><strong title='${escape(agent.id)}'>${escape(agent.name)}</strong><span class='obs-agent-tags'>${roleTag}${liveTag}</span></span>
        </button>
      </div>
      <div class='obs-cell obs-agent-token' data-label='Token 用量' role='cell'>${tokenCell}</div>
      <div class='obs-cell' data-label='调用' role='cell'>${callsCell}</div>
      <div class='obs-cell' data-label='合入 / 提交' role='cell'>${qualityCell}</div>
      <div class='obs-cell' data-label='中位领取用时' role='cell'>${durationCell}</div>
    </div>`;
  }).join('');
  return `<div class='obs-table' role='table' aria-label='窗口用量与协作表现'>
    <div class='obs-table-head' role='row'><span role='columnheader'>窗口</span><span role='columnheader'>Token 用量</span><span role='columnheader'>调用</span><span role='columnheader'>合入 / 提交</span><span role='columnheader'>中位领取用时</span></div>
    ${rows}
  </div>`;
}

function renderAgentCard(models) {
  const { usage, usagePending, usageUnavailable } = models;
  let books = '';
  if (usagePending) {
    books = `<div class='obs-books'><span class='obs-pending'>正在读取额度池与成员自报…</span></div>`;
  } else if (usageUnavailable) {
    books = `<div class='obs-books'><span>用量没读到；这里不把没读到显示成 0 tokens。</span></div>`;
  } else {
    books = `<div class='obs-books'>
      <span>${swatch(SERIES_COLORS.prompt)}额度池 <b>${escape(compactNumber(usage.pool.tokens))}</b> tokens · ${escape(groupDigits(usage.pool.requests))} 次</span>
      <span>${swatch(SERIES_COLORS.reported)}成员自报 <b>${escape(compactNumber(usage.reported.tokens))}</b> tokens · ${escape(groupDigits(usage.reported.requests))} 次</span>
    </div>`;
  }
  let distributions = '';
  if (!usagePending && !usageUnavailable && (usage.models.length || usage.upstreams.length)) {
    const modelChips = usage.models.slice(0, 8).map((item, index) => `<span class='obs-chip'>${swatch(AGENT_PALETTE[(index + 1) % AGENT_PALETTE.length])}${escape(item.name)} <b>${escape(groupDigits(item.requests))}</b></span>`).join('');
    const upstreamChips = usage.upstreams.slice(0, 6).map((item, index) => `<span class='obs-chip'>${swatch(AGENT_PALETTE[(index + 3) % AGENT_PALETTE.length])}${escape(item.name)} <b>${escape(groupDigits(item.requests))}</b></span>`).join('');
    distributions = `<div class='obs-dist-row'>
      ${usage.models.length ? `<div class='obs-dist'><span class='obs-dist-title'>模型分布</span><div class='obs-chips'>${modelChips}</div></div>` : ''}
      ${usage.upstreams.length ? `<div class='obs-dist'><span class='obs-dist-title'>上游分布</span><div class='obs-chips'>${upstreamChips}</div></div>` : ''}
    </div>`;
  }
  return `<section class='obs-card obs-span-12' data-observe-region='agents'>
    <header class='obs-card-head'>
      <div><p class='obs-card-kicker'>AGENTS & USAGE</p><h3>窗口用量与协作表现</h3><p class='obs-card-sub'>Token 两本账分开列；合入、提交、返工、一次通过与领取用时来自平台 group_stats 的写入记录。点窗口名可在 Agent 网络、时间线与任务里联动筛选。</p></div>
    </header>
    ${books}
    ${renderAgentRows(models)}
    ${distributions}
  </section>`;
}

function networkSvg(network, selectedId = '') {
  const W = 660;
  const H = 420;
  const cx = W / 2;
  const cy = H / 2 - 4;
  const rx = 232;
  const ry = 132;
  const pos = new Map();
  pos.set(network.hub.id, { x: cx, y: cy });
  network.nodes.forEach((node, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / Math.max(1, network.nodes.length);
    pos.set(node.id, { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry });
  });
  const aria = `Agent 网络：中心 ${network.hub.name}，${network.nodes.length} 个窗口，${network.edges.length} 条协作交接连线`;
  // role=group, not role=img: the SVG contains focusable role=button nodes and
  // their names must stay exposed in the accessibility tree.
  let svg = `<svg class='obs-network' viewBox='0 0 ${W} ${H}' role='group' aria-label='${escape(aria)}' preserveAspectRatio='xMidYMid meet'>`;
  svg += `<title>${escape(aria)}</title>`;
  svg += `<defs><marker id='obs-net-arrow' viewBox='0 0 10 10' refX='8' refY='5' markerWidth='5.5' markerHeight='5.5' orient='auto-start-reverse'><path d='M 0 0 L 10 5 L 0 10 z' fill='${SERIES_COLORS.prompt}'/></marker></defs>`;
  for (const node of network.nodes) {
    const point = pos.get(node.id);
    const spokeSelected = Boolean(selectedId) && (node.id === selectedId || selectedId === network.hub.id);
    const spokeDim = Boolean(selectedId) && !spokeSelected;
    svg += `<line class='obs-net-spoke${spokeSelected ? ' is-selected' : ''}${spokeDim ? ' is-dim' : ''}' x1='${cx}' y1='${cy}' x2='${point.x.toFixed(1)}' y2='${point.y.toFixed(1)}'/>`;
  }
  for (const edge of network.edges) {
    const a = pos.get(edge.fromId);
    const b = pos.get(edge.toId);
    if (!a || !b) continue;
    let d;
    let labelX;
    let labelY;
    if (edge.fromId === network.hub.id || edge.toId === network.hub.id) {
      d = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} L ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
      labelX = (a.x + b.x) / 2;
      labelY = (a.y + b.y) / 2;
    } else {
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const norm = Math.hypot(dx, dy) || 1;
      const bend = 28;
      const qx = mx + (dy / norm) * bend;
      const qy = my - (dx / norm) * bend;
      d = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
      labelX = (a.x + 2 * qx + b.x) / 4;
      labelY = (a.y + 2 * qy + b.y) / 4;
    }
    const width = 1.6 + Math.min(3.6, Math.log2(1 + edge.count) * 1.4);
    const tip = `${edge.fromName} → ${edge.toName} · ${edge.count} 次交接（${edge.taskCount} 条任务）· 最近：${edge.lastLabel}${edge.lastTaskTitle ? ` · ${edge.lastTaskTitle}` : ''}`;
    const incident = Boolean(selectedId) && (edge.fromId === selectedId || edge.toId === selectedId);
    const dim = Boolean(selectedId) && !incident;
    svg += `<g class='obs-net-edge${incident ? ' is-selected' : ''}${dim ? ' is-dim' : ''}'><title>${escape(tip)}</title><path d='${d}' marker-end='url(#obs-net-arrow)' stroke-width='${width.toFixed(1)}'/>${edge.count > 1 ? `<text x='${labelX.toFixed(1)}' y='${(labelY - 6).toFixed(1)}' text-anchor='middle'>×${edge.count}</text>` : ''}</g>`;
  }
  const hubMeta = `${network.hub.role}${network.hub.liveKnown ? ` · ${network.hub.live ? '在线' : '离线'}` : ''} · ${compactNumber(network.hub.tokens)} tokens`;
  const hubTip = `${network.hub.name} · ${hubMeta}`;
  const hubSelectable = network.hub.id !== '__group__';
  const hubSelected = Boolean(selectedId) && selectedId === network.hub.id;
  const hubDim = Boolean(selectedId) && !hubSelected;
  const hubAttrs = hubSelectable
    ? ` tabindex='0' role='button' data-action='select-agent' data-agent='${escape(network.hub.id)}' data-observe-focus='agent-net:${escape(network.hub.id)}' aria-label='${escape(hubTip + (hubSelected ? '（已选中，再按取消）' : '（点击联动筛选）'))}'`
    : '';
  svg += `<g class='obs-net-hub${hubSelected ? ' is-selected' : ''}${hubDim ? ' is-dim' : ''}'${hubAttrs}><title>${escape(hubTip)}</title><rect x='${cx - 84}' y='${cy - 38}' width='168' height='76' rx='14'/><text class='obs-net-hub-name' x='${cx}' y='${cy - 7}' text-anchor='middle'>${escape(clipText(network.hub.name, 12))}</text><text class='obs-net-hub-meta' x='${cx}' y='${cy + 15}' text-anchor='middle'>${escape(clipText(hubMeta, 26))}</text></g>`;
  for (const node of network.nodes) {
    const point = pos.get(node.id);
    const initial = Array.from(String(node.name || '?').trim())[0] || '?';
    const stateText = !node.liveKnown ? '在线状态未知' : node.live ? '在线' : '离线';
    const tip = `${node.name} · ${ROLE_LABELS[node.role] || '成员窗口'} · ${stateText} · ${compactNumber(node.tokens)} tokens${node.merged ? ` · 合入 ${node.merged}` : ''}${node.submissions ? ` · 提交 ${node.submissions}` : ''}`;
    const meta = node.tokens ? `${compactNumber(node.tokens)} tokens${node.merged ? ` · 合入 ${node.merged}` : ''}` : (node.submissions ? `提交 ${node.submissions}` : '暂无用量');
    const nodeSelected = Boolean(selectedId) && selectedId === node.id;
    const nodeDim = Boolean(selectedId) && !nodeSelected;
    const nodeAttrs = ` tabindex='0' role='button' data-action='select-agent' data-agent='${escape(node.id)}' data-observe-focus='agent-net:${escape(node.id)}' aria-label='${escape(tip + (nodeSelected ? '（已选中，再按取消）' : '（点击联动筛选）'))}'`;
    svg += `<g class='obs-net-node${nodeSelected ? ' is-selected' : ''}${nodeDim ? ' is-dim' : ''}'${nodeAttrs}><title>${escape(tip)}</title><circle cx='${point.x.toFixed(1)}' cy='${point.y.toFixed(1)}' r='20' fill='${node.color}' stroke='#FFFDF9' stroke-width='2.5'/>`;
    svg += `<text class='obs-net-initial' x='${point.x.toFixed(1)}' y='${(point.y + 5).toFixed(1)}' text-anchor='middle'>${escape(initial)}</text>`;
    svg += `<circle class='obs-net-live${node.live ? ' is-online' : ''}' cx='${(point.x + 15).toFixed(1)}' cy='${(point.y + 14).toFixed(1)}' r='5'/>`;
    svg += `<text class='obs-net-name' x='${point.x.toFixed(1)}' y='${(point.y + 39).toFixed(1)}' text-anchor='middle'>${escape(clipText(node.name, 13))}</text>`;
    svg += `<text class='obs-net-meta' x='${point.x.toFixed(1)}' y='${(point.y + 55).toFixed(1)}' text-anchor='middle'>${escape(clipText(meta, 18))}</text></g>`;
  }
  if (!network.nodes.length) {
    svg += `<text class='obs-net-empty-text' x='${cx}' y='${cy + 96}' text-anchor='middle'>目前只有管理员窗口，还没有其他成员</text>`;
  }
  svg += '</svg>';
  return svg;
}

function networkMobile(network, selectedId) {
  const members = [];
  if (network.hub && network.hub.id !== '__group__') members.push({ ...network.hub, role: 'admin', isHub: true });
  for (const node of network.nodes) members.push(node);
  const rows = members.map((node) => {
    const selected = Boolean(selectedId) && selectedId === node.id;
    const stateText = !node.liveKnown ? '状态未知' : node.live ? '在线' : '离线';
    const roleText = node.isHub ? '管理员' : (ROLE_LABELS[node.role] || '成员窗口');
    const info = `${roleText} · ${stateText} · ${compactNumber(node.tokens)} tokens${node.merged ? ` · 合入 ${node.merged}` : ''}`;
    const initial = Array.from(String(node.name || '?').trim())[0] || '?';
    return `<button type='button' class='obs-net-mobile-row${selected ? ' is-selected' : ''}' data-action='select-agent' data-agent='${escape(node.id)}' data-observe-focus='agent-m:${escape(node.id)}' aria-pressed='${selected}' title='${escape(selected ? '取消窗口联动筛选' : '在 Agent 网络、时间线与任务中联动筛选该窗口')}'>
      <i class='obs-net-mobile-avatar' style='background:${node.color || '#2B2621'}' aria-hidden='true'>${escape(initial)}</i>
      <span class='obs-net-mobile-text'><b>${escape(node.name)}</b><small>${escape(info)}</small></span>
      <span class='obs-net-mobile-mark'>${selected ? '已选' : '筛选'}</span>
    </button>`;
  }).join('');
  const edges = network.edges.slice(0, 6).map((edge) => {
    const incident = Boolean(selectedId) && (edge.fromId === selectedId || edge.toId === selectedId);
    const dim = Boolean(selectedId) && !incident;
    return `<span class='obs-net-mobile-edge${dim ? ' is-dim' : ''}'>${escape(edge.fromName)} → ${escape(edge.toName)} <b>${edge.count} 次</b></span>`;
  }).join('');
  return `<div class='obs-network-mobile'>
    <div class='obs-net-mobile-list' role='group' aria-label='协作网络窗口'>${rows}</div>
    ${edges ? `<div class='obs-net-mobile-edges'><span class='obs-dist-title'>协作交接</span><div class='obs-chips'>${edges}</div></div>` : ''}
  </div>`;
}

function renderNetworkCard(models) {
  const { network, selectedAgent = '', unavailable } = models;
  let body;
  if (!network.hasData) {
    body = unavailable.roster || unavailable.events
      ? emptyState('协作网络没读到', '窗口名册或事件接口失败，暂时画不出网络；这里不把没读到当成“没有窗口”。')
      : emptyState('还没有可以画的协作网络', '群里还没有管理员或成员窗口；登记窗口并加入项目后会出现在这里。');
  } else {
    const selectedId = network.focusId || '';
    const hidden = network.hiddenCount ? `仅展示最活跃的 ${network.nodes.length} 个窗口，另有 ${network.hiddenCount} 个也在名册或任务记录里。` : '';
    const handoff = network.handoffTotal ? `事件里识别到 ${network.handoffTotal} 次跨窗口动作转换。` : '事件里还没有跨窗口交接记录，先画出成员关系。';
    const outside = selectedAgent && !network.focusId ? ' 当前筛选的窗口不在网络图里（平台助手或未被事件关联）。' : '';
    body = `<div class='obs-network-scroll'>${networkSvg(network, selectedId)}</div>
      ${networkMobile(network, selectedId)}
      <div class='obs-network-foot'>
        <div class='obs-network-legend'><span><i class='obs-dot is-online'></i>在线</span><span><i class='obs-dot'></i>离线 / 未知</span><span><i class='obs-edge-key'></i>协作交接（越粗次数越多）</span></div>
        <p class='obs-card-note'>${escape(handoff)}${hidden ? ` ${escape(hidden)}` : ''}${outside}</p>
      </div>`;
  }
  return `<section class='obs-card obs-span-7' data-observe-region='network'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>NETWORK</p><h3>Agent 网络</h3><p class='obs-card-sub'>中心是管理员窗口（没有管理员时画成项目群）；外圈是本群窗口，线是事件里从一个窗口交到另一个窗口的次数。点节点或上方窗口名可联动筛选。</p></div></header>
    ${body}
  </section>`;
}
function renderQualityCard(models) {
  const { quality, agents, selectedAgent = '', unavailable } = models;
  const names = new Map(agents.map((agent) => [agent.id, agent]));
  let body;
  if (!quality.hasData) {
    body = unavailable.stats
      ? emptyState('协作质量没读到', '顶部是能力报表接口的失败原因；这里不把没读到显示成 0% 或“没有记录”。')
      : emptyState('还没有协作质量记录', '窗口提交、返工、合入之后，平台的能力报表会在这里汇总；现在不编一个比例。');
  } else {
    const totals = quality.totals;
    const rows = quality.rows.map((row) => {
      const agent = names.get(row.id);
      const name = agent ? agent.name : row.id;
      const rate = row.firstPassRate;
      const selected = selectedAgent === row.id;
      return `<div class='obs-quality-row${selected ? ' is-selected' : ''}'>
        <div class='obs-quality-who'><strong>${escape(name)}</strong><span>${row.merged} 合入 / ${row.submissions} 提交${row.reworks ? ` · 返工 ${row.reworks}` : ''}</span></div>
        <div class='obs-quality-metric'><span>一次通过 ${formatPercent(rate)}</span><div class='obs-mini-bar' aria-hidden='true'><i style='width:${rate == null ? 0 : Math.min(100, rate * 100).toFixed(1)}%'></i></div></div>
        <div class='obs-quality-time'><strong>${escape(formatDuration(row.medianDurationSeconds))}</strong><span>中位领取用时</span></div>
      </div>`;
    }).join('');
    body = `<div class='obs-quality-totals'>
      <div><span>合入</span><strong>${escape(groupDigits(totals.merged))}</strong></div>
      <div><span>提交</span><strong>${escape(groupDigits(totals.submissions))}</strong></div>
      <div><span>一次通过</span><strong>${escape(formatPercent(totals.firstPassRate))}</strong></div>
      <div><span>返工</span><strong>${escape(groupDigits(totals.reworks))}</strong></div>
    </div>
    <div class='obs-quality-list'>${rows}</div>
    <p class='obs-card-note'>一次通过 = 首轮即合入 / 已合入；返工记在被退那轮的执行者头上${totals.abandons ? `；累计放弃 ${totals.abandons} 次` : ''}。数据来自平台写入记录。</p>`;
  }
  return `<section class='obs-card obs-span-5' data-observe-region='quality'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>COLLABORATION QUALITY</p><h3>协作质量</h3><p class='obs-card-sub'>按窗口看提交、一次通过与领取用时；没有合入记录就没有通过率，不凑 0%。</p></div></header>
    ${body}
  </section>`;
}

function renderSwimlaneCard(models) {
  const { swimlane, selectedAgent = '', agentById, unavailable } = models;
  let body;
  if (!swimlane.hasData) {
    if (unavailable.events) {
      body = emptyState('harness 事件没读到', '事件接口失败，时间线暂时是空的——这不代表没有协作发生。');
    } else if (swimlane.filtered) {
      const name = selectedAgent ? (agentById.get(selectedAgent)?.name || selectedAgent) : '该窗口';
      body = emptyState(`「${name}」在最近事件里没有动作`, '该窗口可能只领过任务尚未执行，或动作不在最近抓取的事件窗口内；点上方「全部窗口」可看完整协作时间线。');
    } else {
      body = emptyState('还没有 harness 事件', '领取、提交、评审、合入等动作发生后，会按窗口落在时间线上。');
    }
  } else {
    const categoryLegend = CATEGORY_LEGEND.map((item) => `<span class='obs-cat-legend-item cat-${item.key}'><i></i>${item.label}</span>`).join('');
    const ticks = swimlane.ticks.map((tick) => `<span style='left:${tick.pct.toFixed(2)}%'>${escape(tick.label)}</span>`).join('');
    const markerKey = (agentId, marker) => `${agentId}:${marker.seq}:${marker.id}`;
    const lanes = swimlane.lanes.map((lane) => {
      const markers = lane.markers.map((marker) => {
        const key = markerKey(lane.agent.id, marker);
        return `<button type='button' class='obs-marker cat-${marker.category.key}' style='left:${marker.pct.toFixed(2)}%' data-marker-key='${escape(key)}' data-marker-title='${escape(marker.title)}' data-observe-focus='marker:${escape(key)}' aria-label='${escape(marker.title)}' aria-pressed='false' title='${escape(marker.title)}'></button>`;
      }).join('');
      return `<div class='obs-swim-row'>
        <div class='obs-swim-who'>${swatch(lane.agent.color)}<span><b title='${escape(lane.agent.name)}'>${escape(clipText(lane.agent.name, 14))}</b><small>${lane.count} 次动作</small></span></div>
        <div class='obs-swim-track'>${markers}</div>
      </div>`;
    }).join('');
    const mobileLanes = swimlane.lanes.map((lane, laneIndex) => {
      const items = lane.markers.map((marker) => {
        const key = markerKey(lane.agent.id, marker);
        return `<button type='button' class='obs-swim-event cat-${marker.category.key}' data-marker-key='${escape(key)}' data-marker-title='${escape(marker.title)}' data-observe-focus='marker-m:${escape(key)}' aria-label='${escape(marker.title)}' aria-pressed='false'>
          <time>${escape(formatStamp(marker.at))}</time><span class='obs-swim-event-label'>${escape(marker.label)}</span><span class='obs-swim-event-task'>${escape(clipText(marker.taskTitle, 32))}</span>
        </button>`;
      }).join('');
      return `<details class='obs-swim-mobile-lane' data-observe-details='lane:${escape(lane.agent.id)}'${laneIndex === 0 || swimlane.lanes.length === 1 ? ' open' : ''}>
        <summary data-observe-focus='lane:${escape(lane.agent.id)}'><i class='obs-agent-dot' style='background:${lane.agent.color}'></i><b>${escape(lane.agent.name)}</b><span>${lane.count} 次动作</span></summary>
        <div class='obs-swim-mobile-list'>${items}</div>
      </details>`;
    }).join('');
    const recent = swimlane.recent.slice(0, 6).map((item) => `<li>
      <span class='obs-cat-pill cat-${item.category.key}'>${escape(item.category.label)}</span>
      <div><p><b>${escape(item.actorName)}</b> · ${escape(item.label)}</p><span>${escape(clipText(item.taskTitle, 30))} · ${escape(formatStamp(item.at))}</span></div>
    </li>`).join('');
    const rangeNote = `时间范围 ${formatStamp(new Date(swimlane.minAt).toISOString())} – ${formatStamp(new Date(swimlane.maxAt).toISOString())}；共 ${swimlane.eventCount} 条 harness 事件${swimlane.hiddenCount ? `，展示动作最多的 ${swimlane.lanes.length} 个窗口（另有 ${swimlane.hiddenCount} 个）` : ''}。`;
    body = `<div class='obs-swim-legend'>${categoryLegend}</div>
      <div class='obs-swim-layout'>
        <div class='obs-swim-scroll'>
          <div class='obs-swim'>
            <div class='obs-swim-head'><span class='obs-swim-label'>窗口</span><div class='obs-swim-axis'>${ticks}</div></div>
            ${lanes}
          </div>
        </div>
        <div class='obs-swim-mobile'>${mobileLanes}</div>
        <aside class='obs-recent' aria-label='最近协作动态'><h4>最近动态</h4><ol>${recent}</ol></aside>
      </div>
      <p class='obs-marker-detail' data-marker-box role='status' aria-live='polite'>聚焦或点选时间线圆点/事件可查看详情；键盘 Tab 可逐个浏览。</p>
      <p class='obs-card-note'>${escape(rangeNote)}</p>`;
  }
  return `<section class='obs-card obs-span-12' data-observe-region='swimlane'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>CROSS-AGENT</p><h3>跨窗口协作时间线</h3><p class='obs-card-sub'>只统计 harness 事件；圆点落在动作发生的时刻，悬停或键盘聚焦可看任务与时间。人、调度器与合并 worker 的动作不进泳道。</p></div></header>
    ${body}
  </section>`;
}

function renderTaskRow(view, models) {
  const agent = view.owner ? models.agentById.get(view.owner) : null;
  const ownerName = agent ? agent.name : view.owner ? view.owner : '待领取';
  const ownerColor = agent ? agent.color : '#B5ADA0';
  const tone = view.bucket === 'active' && view.attention ? 'attention' : view.bucket;
  const projectChip = view.projectLabel && view.projectLabel !== models.projectName ? `<span class='obs-task-project'>${escape(view.projectLabel)}</span>` : '';
  const steps = view.steps.map((step) => `<span class='obs-step is-${step.state}' title='${escape(`${step.label}：${STEP_TEXT[step.state] || step.state}`)}'><i></i><em>${escape(step.label)}</em></span>`).join('');
  const stepAria = view.steps.map((step) => `${step.label}${STEP_TEXT[step.state] || step.state}`).join('、');
  const meta = [];
  if (view.reworks) meta.push(`返工 ${view.reworks}`);
  if (view.attemptNo > 1) meta.push(`第 ${view.attemptNo} 轮`);
  if (view.eventCount) meta.push(`${view.eventCount} 条事件`);
  const last = view.lastEventLabel ? `${view.lastEventLabel}${view.lastEventAt ? ` · ${formatStamp(view.lastEventAt)}` : ''}` : '暂无事件记录';
  return `<article class='obs-task' role='listitem'>
    <div class='obs-task-main'>
      <div class='obs-task-title-row'><h4 class='obs-task-title'>${escape(view.title)}</h4>${projectChip}</div>
      <div class='obs-task-meta'>${avatar(ownerName, ownerColor, 'sm')}<span>${escape(ownerName)}</span>${meta.map((item) => `<span class='obs-meta-flag'>${escape(item)}</span>`).join('')}<span class='obs-meta-time'>${escape(formatStamp(view.updatedAt) || '—')}</span></div>
    </div>
    <div class='obs-steps' role='img' aria-label='阶段：${escape(stepAria)}'>${steps}</div>
    <div class='obs-task-side'><span class='obs-state is-${tone}'>${escape(view.statusLabel)}</span><span class='obs-task-last'>${escape(last)}</span></div>
  </article>`;
}

function renderTasksCard(models) {
  const { taskViews, taskFilter, selectedAgent = '', taskQuery = '', unavailable } = models;
  const options = { agentId: selectedAgent, query: taskQuery };
  const counts = {
    all: filterTaskViews(taskViews, 'all', options).length,
    active: filterTaskViews(taskViews, 'active', options).length,
    done: filterTaskViews(taskViews, 'done', options).length,
    attention: filterTaskViews(taskViews, 'attention', options).length,
  };
  const filters = TASK_FILTERS.map((item) => `<button type='button' class='obs-filter' data-action='task-filter' data-filter='${item.key}' data-observe-focus='task:${item.key}' aria-pressed='${taskFilter === item.key}'>${item.label}<span>${counts[item.key]}</span></button>`).join('');
  const scoped = filterTaskViews(taskViews, 'all', options);
  const filtered = filterTaskViews(taskViews, taskFilter, options);
  const tools = taskViews.length
    ? `<div class='obs-task-tools'>
        <label class='obs-search'><span class='obs-sr-only'>搜索协作任务</span><input type='search' class='obs-search-input' data-task-search data-observe-focus='task-search' placeholder='搜索任务名或编号…' value='${escape(taskQuery)}' autocomplete='off' spellcheck='false'></label>
        <div class='obs-filter-row' role='group' aria-label='任务状态筛选'>${filters}</div>
      </div>`
    : '';
  let body;
  if (unavailable.tasks) {
    body = emptyState('任务列表没读到', '顶部是任务接口的失败原因；稍后会自动重试，也可以点「刷新」。');
  } else if (!taskViews.length) {
    body = emptyState('这个群还没有任务', '方案批准并派出任务之后，每条任务的窗口、阶段与最近动作会出现在这里。');
  } else if (!scoped.length) {
    body = emptyState('没有匹配当前筛选的任务', '换个窗口或搜索词，或点上方「全部窗口」清除联动筛选。', true);
  } else if (!filtered.length) {
    body = emptyState('这个状态筛选下没有任务', '切回「全部」可以看到其它状态的任务。', true);
  } else {
    body = `<div class='obs-task-list' role='list'>${filtered.map((view) => renderTaskRow(view, models)).join('')}</div>`;
  }
  const query = String(taskQuery || '').trim();
  let note = '';
  if (taskViews.length) {
    const scopeBits = [];
    if (selectedAgent) scopeBits.push(`窗口「${models.agentById.get(selectedAgent)?.name || selectedAgent}」`);
    if (query) scopeBits.push(`搜索「${query}」`);
    note = scopeBits.length
      ? `当前筛选 ${scopeBits.join(' + ')}：显示 ${filtered.length} 条（全部 ${taskViews.length} 条）；阶段轨迹按状态与事件推断，只用于概览，裁决以平台为准。`
      : `显示 ${filtered.length} / ${taskViews.length} 条任务；阶段轨迹按状态与事件推断，只用于概览，裁决以平台为准。`;
  }
  return `<section class='obs-card obs-span-12' data-observe-region='tasks'>
    <header class='obs-card-head'>
      <div><p class='obs-card-kicker'>TASKS</p><h3>协作任务</h3><p class='obs-card-sub'>每条任务现在在哪个窗口、走到五个阶段的哪一步，以及最近一次动作；可按窗口联动或按名称搜索。</p></div>
      ${tools}
    </header>
    ${body}
    ${note ? `<p class='obs-card-note'>${escape(note)}</p>` : ''}
  </section>`;
}

function renderOverview(models) {
  const { state, usage, usagePending, usageUnavailable, summary, stage, quality, agents, unavailable } = models;
  const workers = agents.filter((agent) => agent.role !== 'assistant');
  const known = workers.filter((agent) => agent.liveKnown);
  const live = known.filter((agent) => agent.live).length;
  const admin = agents.find((agent) => agent.role === 'admin') || null;
  let onlineValue = '—';
  let onlineSub = '等待窗口名册';
  if (state.loaded.core && state.roster && state.ok.status) {
    onlineValue = `${live} / ${workers.length}`;
    if (!workers.length) onlineSub = '群里还没有窗口';
    else {
      const adminState = admin && admin.liveKnown ? (admin.live ? '在线' : '离线') : '状态未知';
      onlineSub = `管理员${adminState}${known.length < workers.length ? ` · 名册覆盖 ${known.length}/${workers.length}` : ` · 名册 ${workers.length} 个窗口`}`;
    }
  } else if (state.loaded.core) {
    onlineSub = state.roster ? '窗口状态未读到' : '窗口名册未读到';
  }
  const usageValue = usagePending ? '…' : usageUnavailable ? '—' : usage.hasData ? compactNumber(usage.totalTokens) : '0';
  const usageSub = usagePending
    ? '正在读取用量…'
    : usageUnavailable
      ? '用量没读到'
    : usage.hasData
      ? `输入 ${compactNumber(usage.promptTokens)} · 输出 ${compactNumber(usage.completionTokens)}${usage.reported.tokens ? ` · 自报 ${compactNumber(usage.reported.tokens)}` : ''}`
      : '还没有调用记录';
  const callsSub = usagePending
    ? '正在读取用量…'
    : usageUnavailable
      ? '用量没读到'
    : usage.totalRequests
      ? `缓存命中 ${formatPercent(usage.cacheHitRate, 1)}${usage.tokensUnknown ? ` · 未计量 ${groupDigits(usage.tokensUnknown)}` : ''}`
      : '有调用后会出现在这里';
  return `<div class='obs-kpis' data-observe-region='overview' aria-label='关键指标'>
    ${kpiCard({ label: 'Token 总量', value: usageValue, sub: usageSub, hero: true })}
    ${kpiCard({ label: '模型调用', value: usagePending ? '…' : usageUnavailable ? '—' : groupDigits(usage.totalRequests), sub: callsSub })}
    ${kpiCard({ label: '在线窗口', value: onlineValue, sub: onlineSub })}
    ${kpiCard({ label: '任务', value: unavailable.tasks ? '—' : groupDigits(summary.total), sub: unavailable.tasks ? '任务列表未读到' : `进行中 ${summary.active} · 已完成 ${summary.done}${summary.attention ? ` · 需关注 ${summary.attention}` : ''}` })}
    ${kpiCard({ label: '合入任务', value: quality.hasData ? groupDigits(quality.totals.merged) : '—', sub: quality.hasData ? `一次通过 ${formatPercent(quality.totals.firstPassRate)} · 提交 ${groupDigits(quality.totals.submissions)} · 返工 ${groupDigits(quality.totals.reworks)}` : unavailable.stats ? '协作质量未读到' : '暂无提交 / 合入记录' })}
    ${kpiCard({ label: '阶段耗时', value: stage.hasData ? formatDuration(stage.totalSeconds) : '—', sub: stage.hasData ? `覆盖 ${stage.taskCount} 条任务 · 按事件估算` : unavailable.tasks || unavailable.events ? '任务或事件未读到' : '还没有完整的阶段事件' })}
  </div>`;
}

function renderAgentFilter(models) {
  const { agents, selectedAgent = '' } = models;
  if (!agents.length) return `<div class='obs-agent-filter' data-observe-region='agent-filter' hidden></div>`;
  const buttons = agents.map((agent) => {
    const selected = selectedAgent === agent.id;
    const stateText = !agent.liveKnown ? '状态未知' : agent.live ? '在线' : '离线';
    const title = `${agent.name} · ${ROLE_LABELS[agent.role] || '成员窗口'} · ${stateText} · ${compactNumber(agent.tokens)} tokens`;
    return `<button type='button' class='obs-pick${selected ? ' is-selected' : ''}' data-action='select-agent' data-agent='${escape(agent.id)}' data-observe-focus='agent:${escape(agent.id)}' aria-pressed='${selected}' title='${escape(title)}'><i class='obs-agent-dot' style='background:${agent.color}'></i>${escape(agent.name)}</button>`;
  }).join('');
  return `<div class='obs-agent-filter' data-observe-region='agent-filter' role='group' aria-label='按窗口联动筛选'>
    <span class='obs-agent-filter-label'>联动窗口</span>
    <button type='button' class='obs-pick${selectedAgent ? '' : ' is-selected'}' data-action='select-agent' data-agent='' data-observe-focus='agent:all' aria-pressed='${selectedAgent ? 'false' : 'true'}'>全部窗口</button>
    ${buttons}
  </div>`;
}

function renderIntro(models) {
  const { state, projectName } = models;
  const autoText = state.autoPaused ? '自动刷新已暂停（可点顶部「继续刷新」恢复）' : '每 30 秒自动刷新';
  return `<div class='obs-intro' data-observe-region='intro'>
    <div><p class='obs-kicker'>OBSERVABILITY</p><h2>这个项目此刻怎么在跑</h2><p class='obs-intro-copy'>Token、阶段耗时、窗口分工与协作轨迹，都从平台只读接口现算；没有记录的地方留空，不补数。</p></div>
    <p class='obs-intro-note'>项目 <b>${escape(projectName)}</b>${state.status && state.status.group_id ? ` · 群 <b>${escape(state.status.group_id)}</b>` : ''} · ${escape(autoText)}</p>
  </div>`;
}

export function renderRegions({ state, models }) {
  return {
    banners: `<div class='obs-banners' data-observe-region='banners'>${renderBanners(state)}</div>`,
    intro: renderIntro(models),
    overview: renderOverview(models),
    'agent-filter': renderAgentFilter(models),
    trend: renderTrendCard(models),
    stage: renderStageCard(models),
    agents: renderAgentCard(models),
    network: renderNetworkCard(models),
    quality: renderQualityCard(models),
    swimlane: renderSwimlaneCard(models),
    tasks: renderTasksCard(models),
  };
}

export function renderObservePage({ state, models, regions = null }) {
  const activeProject = models.activeProject;
  const header = renderHeader(state, activeProject);
  if (!state.loaded.core) {
    return `${header}${renderSkeleton()}`;
  }
  const parts = regions || renderRegions({ state, models });
  const footer = `<footer class='obs-foot'>
    <p>数据来源：平台只读接口「窗口名册 / 任务 / 事件 / 群能力统计 / 额度池」。Token 分额度池与成员自报两本账；阶段耗时按事件时间戳估算；网络和泳道只统计 harness 事件里的动作。没有记录的项目留空，不用 0 或猜测代替。</p>
    <p class='obs-foot-note'>只读页面 · 不发送任何写请求</p>
  </footer>`;
  return `${header}
    <main class='obs-main' aria-busy='${state.refreshing ? 'true' : 'false'}'>
      ${parts.banners}
      ${parts.intro}
      ${parts.overview}
      ${parts['agent-filter']}
      <div class='obs-grid'>
        ${parts.trend}
        ${parts.stage}
        ${parts.agents}
        ${parts.network}
        ${parts.quality}
        ${parts.swimlane}
        ${parts.tasks}
      </div>
      ${footer}
    </main>`;
}
