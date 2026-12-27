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

function renderHeader(state, activeProject) {
  const status = state.status;
  const projectName = (activeProject && activeProject.name) || (status && status.project_id) || '当前项目';
  const groupId = (status && status.group_id) || '';
  let updated = '等待首次读取';
  if (state.refreshing && !state.lastUpdated) updated = '正在读取…';
  else if (state.refreshing) updated = '正在更新…';
  else if (state.lastUpdated) updated = `更新于 ${clockSeconds(state.lastUpdated)}`;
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
        <span class='obs-updated' role='status' aria-live='polite'>${escape(updated)}</span>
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
    banners.push(`<div class='obs-banner is-error' role='alert'><b>部分数据没读到</b><span>${escape(parts)}。页面保留上一次成功的数据，稍后自动重试或点「刷新」。</span></div>`);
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

function renderTrendCard(models) {
  const { usage, usagePending, trend, rangeHours } = models;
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
      <div class='obs-trend-foot'><span>${escape(peak)}</span>${reported > 0 ? `<span>其中成员自报 ${compactNumber(reported)} tokens</span>` : '<span>全部为额度池记账</span>'}<span>每根柱子是一小时，悬停看明细</span></div>`;
  }
  return `<section class='obs-card obs-span-8'>
    <header class='obs-card-head'>
      <div><p class='obs-card-kicker'>TOKEN USAGE</p><h3>Token 用量趋势</h3><p class='obs-card-sub'>额度池账与成员自报分开记账、按小时堆叠；成员自报是自带模型的用量，不混进额度池。</p></div>
      <div class='obs-seg' role='group' aria-label='统计时间范围'>${ranges}</div>
    </header>
    ${usagePending ? '' : legend}
    ${body}
  </section>`;
}

function renderStageCard(models) {
  const { stage, taskViews } = models;
  let body;
  if (!stage.hasData) {
    body = emptyState('还算不出阶段耗时', '还没有完整的「领取 → 提交」事件时间戳；任务跑起来后这里会按阶段拆开。');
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
  return `<section class='obs-card obs-span-4'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>TIME BREAKDOWN</p><h3>阶段耗时</h3><p class='obs-card-sub'>按事件时间戳估算：执行、校验、评审与合入。</p></div></header>
    ${body}
  </section>`;
}

function renderAgentRows(models) {
  const { agents, usage, usagePending, quality } = models;
  if (!agents.length) return emptyState('还没有窗口参与本项目', '登记并加入项目、领取任务之后，这里会出现每个窗口的用量与协作表现。');
  const maxTokens = agents.reduce((best, agent) => Math.max(best, agent.tokens), 0);
  const rows = agents.map((agent) => {
    const roleTag = `<span class='obs-tag is-role'>${escape(ROLE_LABELS[agent.role] || '成员窗口')}</span>`;
    const liveTag = !agent.liveKnown ? '' : agent.live ? `<span class='obs-tag is-live'>在线</span>` : `<span class='obs-tag is-offline'>离线</span>`;
    let tokenCell;
    if (usagePending) tokenCell = `<span class='obs-pending'>读取中…</span>`;
    else if (!agent.tokens) tokenCell = `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>暂无 token 记录</span>`;
    else tokenCell = `<div class='obs-usage-head' title='占总用量 ${formatPercent(agent.share, 1)}'><strong>${escape(compactNumber(agent.tokens))}</strong><span>${formatPercent(agent.share, 1)}</span></div><div class='obs-usage-bar' aria-hidden='true'><i style='width:${maxTokens > 0 ? Math.max(2, (agent.tokens / maxTokens) * 100).toFixed(1) : 0}%;background:${agent.color}'></i></div><span class='obs-sub'>${escape(`输入 ${compactNumber(agent.promptTokens)} · 输出 ${compactNumber(agent.completionTokens)}`)}${agent.reportedTokens ? escape(` · 自报 ${compactNumber(agent.reportedTokens)}`) : ''}</span>`;
    const callsCell = usagePending ? `<span class='obs-pending'>读取中…</span>` : `<strong class='obs-cell-main'>${escape(groupDigits(agent.requests))}</strong><span class='obs-sub'>缓存命中 ${formatPercent(agent.cacheHitRate, 1)}</span>`;
    const qualityCell = !quality.hasData ? `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>暂无协作记录</span>` : `<strong class='obs-cell-main'>${agent.merged} / ${agent.submissions}</strong><span class='obs-sub'>一次通过 ${formatPercent(agent.firstPassRate)}</span>`;
    const durationCell = !quality.hasData ? `<strong class='obs-cell-main'>—</strong><span class='obs-sub'>暂无记录</span>` : `<strong class='obs-cell-main'>${escape(formatDuration(agent.medianDurationSeconds))}</strong><span class='obs-sub'>${agent.reworks} 返工 · ${agent.abandons} 放弃</span>`;
    return `<div class='obs-agent-row' role='row'>
      <div class='obs-agent-main' role='cell'>
        ${avatar(agent.name, agent.color)}
        <div class='obs-agent-id'><strong title='${escape(agent.id)}'>${escape(agent.name)}</strong><span class='obs-agent-tags'>${roleTag}${liveTag}</span></div>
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
  const { usage, usagePending } = models;
  let books = '';
  if (usagePending) {
    books = `<div class='obs-books'><span class='obs-pending'>正在读取额度池与成员自报…</span></div>`;
  } else {
    books = `<div class='obs-books'>
      <span>${swatch(SERIES_COLORS.prompt)}额度池 <b>${escape(compactNumber(usage.pool.tokens))}</b> tokens · ${escape(groupDigits(usage.pool.requests))} 次</span>
      <span>${swatch(SERIES_COLORS.reported)}成员自报 <b>${escape(compactNumber(usage.reported.tokens))}</b> tokens · ${escape(groupDigits(usage.reported.requests))} 次</span>
    </div>`;
  }
  let distributions = '';
  if (!usagePending && (usage.models.length || usage.upstreams.length)) {
    const modelChips = usage.models.slice(0, 8).map((item, index) => `<span class='obs-chip'>${swatch(AGENT_PALETTE[(index + 1) % AGENT_PALETTE.length])}${escape(item.name)} <b>${escape(groupDigits(item.requests))}</b></span>`).join('');
    const upstreamChips = usage.upstreams.slice(0, 6).map((item, index) => `<span class='obs-chip'>${swatch(AGENT_PALETTE[(index + 3) % AGENT_PALETTE.length])}${escape(item.name)} <b>${escape(groupDigits(item.requests))}</b></span>`).join('');
    distributions = `<div class='obs-dist-row'>
      ${usage.models.length ? `<div class='obs-dist'><span class='obs-dist-title'>模型分布</span><div class='obs-chips'>${modelChips}</div></div>` : ''}
      ${usage.upstreams.length ? `<div class='obs-dist'><span class='obs-dist-title'>上游分布</span><div class='obs-chips'>${upstreamChips}</div></div>` : ''}
    </div>`;
  }
  return `<section class='obs-card obs-span-12'>
    <header class='obs-card-head'>
      <div><p class='obs-card-kicker'>AGENTS & USAGE</p><h3>窗口用量与协作表现</h3><p class='obs-card-sub'>Token 两本账分开列；合入、提交、返工、一次通过与领取用时来自平台 group_stats 的写入记录。</p></div>
    </header>
    ${books}
    ${renderAgentRows(models)}
    ${distributions}
  </section>`;
}

function networkSvg(network) {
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
  let svg = `<svg class='obs-network' viewBox='0 0 ${W} ${H}' role='img' aria-label='${escape(aria)}' preserveAspectRatio='xMidYMid meet'>`;
  svg += `<title>${escape(aria)}</title>`;
  svg += `<defs><marker id='obs-net-arrow' viewBox='0 0 10 10' refX='8' refY='5' markerWidth='5.5' markerHeight='5.5' orient='auto-start-reverse'><path d='M 0 0 L 10 5 L 0 10 z' fill='${SERIES_COLORS.prompt}'/></marker></defs>`;
  for (const node of network.nodes) {
    const point = pos.get(node.id);
    svg += `<line class='obs-net-spoke' x1='${cx}' y1='${cy}' x2='${point.x.toFixed(1)}' y2='${point.y.toFixed(1)}'/>`;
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
    svg += `<g class='obs-net-edge'><title>${escape(tip)}</title><path d='${d}' marker-end='url(#obs-net-arrow)' stroke-width='${width.toFixed(1)}'/>${edge.count > 1 ? `<text x='${labelX.toFixed(1)}' y='${(labelY - 6).toFixed(1)}' text-anchor='middle'>×${edge.count}</text>` : ''}</g>`;
  }
  const hubMeta = `${network.hub.role}${network.hub.liveKnown ? ` · ${network.hub.live ? '在线' : '离线'}` : ''} · ${compactNumber(network.hub.tokens)} tokens`;
  const hubTip = `${network.hub.name} · ${hubMeta}`;
  svg += `<g class='obs-net-hub'><title>${escape(hubTip)}</title><rect x='${cx - 84}' y='${cy - 38}' width='168' height='76' rx='14'/><text class='obs-net-hub-name' x='${cx}' y='${cy - 7}' text-anchor='middle'>${escape(clipText(network.hub.name, 12))}</text><text class='obs-net-hub-meta' x='${cx}' y='${cy + 15}' text-anchor='middle'>${escape(clipText(hubMeta, 26))}</text></g>`;
  for (const node of network.nodes) {
    const point = pos.get(node.id);
    const initial = Array.from(String(node.name || '?').trim())[0] || '?';
    const stateText = !node.liveKnown ? '在线状态未知' : node.live ? '在线' : '离线';
    const tip = `${node.name} · ${ROLE_LABELS[node.role] || '成员窗口'} · ${stateText} · ${compactNumber(node.tokens)} tokens${node.merged ? ` · 合入 ${node.merged}` : ''}${node.submissions ? ` · 提交 ${node.submissions}` : ''}`;
    const meta = node.tokens ? `${compactNumber(node.tokens)} tokens${node.merged ? ` · 合入 ${node.merged}` : ''}` : (node.submissions ? `提交 ${node.submissions}` : '暂无用量');
    svg += `<g class='obs-net-node'><title>${escape(tip)}</title><circle cx='${point.x.toFixed(1)}' cy='${point.y.toFixed(1)}' r='20' fill='${node.color}' stroke='#FFFDF9' stroke-width='2.5'/>`;
    svg += `<text class='obs-net-initial' x='${point.x.toFixed(1)}' y='${(point.y + 5).toFixed(1)}' text-anchor='middle'>${escape(initial)}</text>`;
    svg += `<circle class='obs-net-live${node.live ? ' is-online' : ''}' cx='${(point.x + 15).toFixed(1)}' cy='${(point.y + 14).toFixed(1)}' r='5'/>`;
    svg += `<text class='obs-net-name' x='${point.x.toFixed(1)}' y='${(point.y + 39).toFixed(1)}' text-anchor='middle'>${escape(clipText(node.name, 11))}</text>`;
    svg += `<text class='obs-net-meta' x='${point.x.toFixed(1)}' y='${(point.y + 55).toFixed(1)}' text-anchor='middle'>${escape(clipText(meta, 18))}</text></g>`;
  }
  if (!network.nodes.length) {
    svg += `<text class='obs-net-empty-text' x='${cx}' y='${cy + 96}' text-anchor='middle'>目前只有管理员窗口，还没有其他成员</text>`;
  }
  svg += '</svg>';
  return svg;
}

function renderNetworkCard(network) {
  let body;
  if (!network.hasData) {
    body = emptyState('还没有可以画的协作网络', '群里还没有管理员或成员窗口；登记窗口并加入项目后会出现在这里。');
  } else {
    const hidden = network.hiddenCount ? `仅展示最活跃的 ${network.nodes.length} 个窗口，另有 ${network.hiddenCount} 个也在名册或任务记录里。` : '';
    const handoff = network.handoffTotal ? `事件里识别到 ${network.handoffTotal} 次跨窗口动作转换。` : '事件里还没有跨窗口交接记录，先画出成员关系。';
    body = `<div class='obs-network-scroll'>${networkSvg(network)}</div>
      <div class='obs-network-foot'>
        <div class='obs-network-legend'><span><i class='obs-dot is-online'></i>在线</span><span><i class='obs-dot'></i>离线 / 未知</span><span><i class='obs-edge-key'></i>协作交接（越粗次数越多）</span></div>
        <p class='obs-card-note'>${escape(handoff)}${hidden ? ` ${escape(hidden)}` : ''}</p>
      </div>`;
  }
  return `<section class='obs-card obs-span-7'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>NETWORK</p><h3>Agent 网络</h3><p class='obs-card-sub'>中心是管理员窗口（没有管理员时画成项目群）；外圈是本群窗口，线是事件里从一个窗口交到另一个窗口的次数。</p></div></header>
    ${body}
  </section>`;
}

function renderQualityCard(quality, agents) {
  const names = new Map(agents.map((agent) => [agent.id, agent]));
  let body;
  if (!quality.hasData) {
    body = emptyState('还没有协作质量记录', '窗口提交、返工、合入之后，平台的能力报表会在这里汇总；现在不编一个比例。');
  } else {
    const totals = quality.totals;
    const rows = quality.rows.map((row) => {
      const agent = names.get(row.id);
      const name = agent ? agent.name : row.id;
      const rate = row.firstPassRate;
      return `<div class='obs-quality-row'>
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
  return `<section class='obs-card obs-span-5'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>COLLABORATION QUALITY</p><h3>协作质量</h3><p class='obs-card-sub'>按窗口看提交、一次通过与领取用时；没有合入记录就没有通过率，不凑 0%。</p></div></header>
    ${body}
  </section>`;
}

function renderSwimlaneCard(swimlane) {
  let body;
  if (!swimlane.hasData) {
    body = emptyState('还没有 harness 事件', '领取、提交、评审、合入等动作发生后，会按窗口落在时间线上。');
  } else {
    const categoryLegend = CATEGORY_LEGEND.map((item) => `<span class='obs-cat-legend-item cat-${item.key}'><i></i>${item.label}</span>`).join('');
    const ticks = swimlane.ticks.map((tick) => `<span style='left:${tick.pct.toFixed(2)}%'>${escape(tick.label)}</span>`).join('');
    const lanes = swimlane.lanes.map((lane) => {
      const markers = lane.markers.map((marker) => `<span class='obs-marker cat-${marker.category.key}' style='left:${marker.pct.toFixed(2)}%' title='${escape(marker.title)}' role='img' aria-label='${escape(marker.title)}'></span>`).join('');
      return `<div class='obs-swim-row'>
        <div class='obs-swim-who'><i class='obs-agent-dot' style='background:${lane.agent.color}'></i><span><b title='${escape(lane.agent.name)}'>${escape(clipText(lane.agent.name, 14))}</b><small>${lane.count} 次动作</small></span></div>
        <div class='obs-swim-track'>${markers}</div>
      </div>`;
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
        <aside class='obs-recent' aria-label='最近协作动态'><h4>最近动态</h4><ol>${recent}</ol></aside>
      </div>
      <p class='obs-card-note'>${escape(rangeNote)}</p>`;
  }
  return `<section class='obs-card obs-span-12'>
    <header class='obs-card-head'><div><p class='obs-card-kicker'>CROSS-AGENT</p><h3>跨窗口协作时间线</h3><p class='obs-card-sub'>只统计 harness 事件；圆点落在动作发生的时刻，悬停可看任务与时间。人、调度器与合并 worker 的动作不进泳道。</p></div></header>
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
  const { taskViews, taskFilter } = models;
  const counts = {
    all: taskViews.length,
    active: taskViews.filter((view) => view.bucket === 'active').length,
    done: taskViews.filter((view) => view.bucket === 'done').length,
    attention: taskViews.filter((view) => view.attention).length,
  };
  const filters = TASK_FILTERS.map((item) => `<button type='button' class='obs-filter' data-action='task-filter' data-filter='${item.key}' data-observe-focus='task:${item.key}' aria-pressed='${taskFilter === item.key}'>${item.label}<span>${counts[item.key]}</span></button>`).join('');
  const filtered = filterTaskViews(taskViews, taskFilter);
  let body;
  if (!taskViews.length) {
    body = emptyState('这个群还没有任务', '方案批准并派出任务之后，每条任务的窗口、阶段与最近动作会出现在这里。');
  } else if (!filtered.length) {
    body = emptyState('这个筛选下没有任务', '切回「全部」可以看到其它状态的任务。', true);
  } else {
    body = `<div class='obs-task-list' role='list'>${filtered.map((view) => renderTaskRow(view, models)).join('')}</div>`;
  }
  return `<section class='obs-card obs-span-12'>
    <header class='obs-card-head'>
      <div><p class='obs-card-kicker'>TASKS</p><h3>协作任务</h3><p class='obs-card-sub'>每条任务现在在哪个窗口、走到五个阶段的哪一步，以及最近一次动作。</p></div>
      ${taskViews.length ? `<div class='obs-task-tools' role='group' aria-label='任务筛选'>${filters}</div>` : ''}
    </header>
    ${body}
    ${taskViews.length ? `<p class='obs-card-note'>显示 ${filtered.length} / ${taskViews.length} 条任务；阶段轨迹按状态与事件推断，只用于概览，裁决以平台为准。</p>` : ''}
  </section>`;
}

function renderOverview(models) {
  const { state, usage, usagePending, summary, stage, quality, agents, projectName } = models;
  const workers = agents.filter((agent) => agent.role !== 'assistant');
  const known = workers.filter((agent) => agent.liveKnown);
  const live = known.filter((agent) => agent.live).length;
  const admin = agents.find((agent) => agent.role === 'admin') || null;
  let onlineValue = '—';
  let onlineSub = '等待窗口名册';
  if (state.loaded.core && state.roster) {
    onlineValue = `${live} / ${workers.length}`;
    if (!workers.length) onlineSub = '群里还没有窗口';
    else {
      const adminState = admin && admin.liveKnown ? (admin.live ? '在线' : '离线') : '状态未知';
      onlineSub = `管理员${adminState}${known.length < workers.length ? ` · 名册覆盖 ${known.length}/${workers.length}` : ` · 名册 ${workers.length} 个窗口`}`;
    }
  } else if (state.loaded.core) {
    onlineSub = '窗口名册未读到';
  }
  const usageValue = usagePending ? '…' : usage.hasData ? compactNumber(usage.totalTokens) : '0';
  const usageSub = usagePending
    ? '正在读取用量…'
    : usage.hasData
      ? `输入 ${compactNumber(usage.promptTokens)} · 输出 ${compactNumber(usage.completionTokens)}${usage.reported.tokens ? ` · 自报 ${compactNumber(usage.reported.tokens)}` : ''}`
      : '还没有调用记录';
  const callsSub = usagePending
    ? '正在读取用量…'
    : usage.totalRequests
      ? `缓存命中 ${formatPercent(usage.cacheHitRate, 1)}${usage.tokensUnknown ? ` · 未计量 ${groupDigits(usage.tokensUnknown)}` : ''}`
      : '有调用后会出现在这里';
  return `<div class='obs-kpis' aria-label='关键指标'>
    ${kpiCard({ label: 'Token 总量', value: usageValue, sub: usageSub, hero: true })}
    ${kpiCard({ label: '模型调用', value: usagePending ? '…' : groupDigits(usage.totalRequests), sub: callsSub })}
    ${kpiCard({ label: '在线窗口', value: onlineValue, sub: onlineSub })}
    ${kpiCard({ label: '任务', value: groupDigits(summary.total), sub: `进行中 ${summary.active} · 已完成 ${summary.done}${summary.attention ? ` · 需关注 ${summary.attention}` : ''}` })}
    ${kpiCard({ label: '合入任务', value: quality.hasData ? groupDigits(quality.totals.merged) : '—', sub: quality.hasData ? `一次通过 ${formatPercent(quality.totals.firstPassRate)} · 提交 ${groupDigits(quality.totals.submissions)} · 返工 ${groupDigits(quality.totals.reworks)}` : '暂无提交 / 合入记录' })}
    ${kpiCard({ label: '阶段耗时', value: stage.hasData ? formatDuration(stage.totalSeconds) : '—', sub: stage.hasData ? `覆盖 ${stage.taskCount} 条任务 · 按事件估算` : '还没有完整的阶段事件' })}
  </div>`;
}

export function renderObservePage({ state, models }) {
  const activeProject = models.activeProject;
  const header = renderHeader(state, activeProject);
  if (!state.loaded.core) {
    return `${header}${renderSkeleton()}`;
  }
  const projectName = models.projectName;
  const intro = `<div class='obs-intro'>
    <div><p class='obs-kicker'>OBSERVABILITY</p><h2>这个项目此刻怎么在跑</h2><p class='obs-intro-copy'>Token、阶段耗时、窗口分工与协作轨迹，都从平台只读接口现算；没有记录的地方留空，不补数。</p></div>
    <p class='obs-intro-note'>项目 <b>${escape(projectName)}</b>${state.status && state.status.group_id ? ` · 群 <b>${escape(state.status.group_id)}</b>` : ''} · 每 30 秒自动刷新</p>
  </div>`;
  const footer = `<footer class='obs-foot'>
    <p>数据来源：平台只读接口「窗口名册 / 任务 / 事件 / 群能力统计 / 额度池」。Token 分额度池与成员自报两本账；阶段耗时按事件时间戳估算；网络和泳道只统计 harness 事件里的动作。没有记录的项目留空，不用 0 或猜测代替。</p>
    <p class='obs-foot-note'>只读页面 · 不发送任何写请求</p>
  </footer>`;
  return `${header}
    <main class='obs-main' aria-busy='${state.refreshing ? 'true' : 'false'}'>
      ${renderBanners(state)}
      ${intro}
      ${renderOverview(models)}
      <div class='obs-grid'>
        ${renderTrendCard(models)}
        ${renderStageCard(models)}
        ${renderAgentCard(models)}
        ${renderNetworkCard(models.network)}
        ${renderQualityCard(models.quality, models.agents)}
        ${renderSwimlaneCard(models.swimlane)}
        ${renderTasksCard(models)}
      </div>
      ${footer}
    </main>`;
}
