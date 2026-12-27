// 运行观测页的纯数据层：把平台已有的只读接口聚合成页面模型。
//
// 页面本身不造数据：Token 只用额度池 / 成员自报两本账；协作质量只用
// group_stats 的写入记录；阶段耗时只从任务事件的真实时间戳估算。某个接口
// 读不到或没有记录时，返回 hasData=false / 0，由界面说清楚，而不是补一个数。
import { eventLabel, stateLabel } from './state-labels.js';
import { isAdministratorHarness, isPlatformAssistantHarness } from './harness-roles.js';

export const SERIES_COLORS = {
  prompt: '#C2623A',
  completion: '#3F6584',
  reported: '#8A6D1F',
};

export const AGENT_PALETTE = [
  '#C2623A',
  '#3F6584',
  '#2F7D64',
  '#8A6D1F',
  '#7B5EA7',
  '#B4483F',
  '#2F6F7A',
  '#7A5C3E',
  '#5C6B2F',
  '#9A5B7A',
];

const QUEUED_STATES = new Set([
  'draft',
  'draft_rejected',
  'ready',
  'queued',
  'plan_drift',
  'impl_drift',
]);
const ACTIVE_STATES = new Set([
  'claimed',
  'in_progress',
  'verifying',
  'awaiting_review',
  'changes_requested',
  'approved',
  'merging',
  'reclaiming',
]);
const ATTENTION_STATES = new Set(['escalated', 'awaiting_human', 'needs_help', 'blocked']);
const FAILED_STATES_SET = new Set(['abandoned', 'stale', 'cancelled']);

export function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeAgentId(raw) {
  return String(raw == null ? '' : raw).trim().replace(/^harness\//, '');
}

export function groupDigits(value) {
  const n = Math.round(num(value));
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function trimZero(text) {
  return text.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
}

/** 大数字的口径：一万以下给全量千分位，以上用 K / M / B。 */
export function compactNumber(value) {
  const n = num(value);
  const abs = Math.abs(n);
  if (abs >= 1e9) return trimZero((n / 1e9).toFixed(2)) + 'B';
  if (abs >= 1e6) return trimZero((n / 1e6).toFixed(1)) + 'M';
  if (abs >= 1e4) return trimZero((n / 1e3).toFixed(1)) + 'K';
  return groupDigits(n);
}

export function formatPercent(ratio, digits = 0) {
  if (ratio == null || !Number.isFinite(Number(ratio))) return '—';
  return `${(Number(ratio) * 100).toFixed(digits)}%`;
}

/** 时长说人话；算不出来就 —，不拿 0 冒充。 */
export function formatDuration(seconds) {
  if (seconds == null || !Number.isFinite(Number(seconds))) return '—';
  const total = Math.max(0, Math.round(Number(seconds)));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m} 分 ${String(s).padStart(2, '0')} 秒`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h} 小时 ${String(m).padStart(2, '0')} 分`;
}

export function formatClock(iso) {
  const date = new Date(iso || '');
  if (!Number.isFinite(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function formatStamp(iso) {
  const date = new Date(iso || '');
  if (!Number.isFinite(date.getTime())) return '';
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${formatClock(iso)}`;
}

export function clipText(text, max = 12) {
  const chars = Array.from(String(text || '').replace(/\s+/g, ' ').trim());
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

const CATEGORY = {
  claim: { key: 'claim', label: '领取' },
  work: { key: 'work', label: '执行' },
  submit: { key: 'submit', label: '提交' },
  verify: { key: 'verify', label: '校验' },
  review: { key: 'review', label: '评审' },
  merge: { key: 'merge', label: '合入' },
  risk: { key: 'risk', label: '异常' },
  other: { key: 'other', label: '事件' },
};

const EVENT_CATEGORIES = {
  claim: 'claim',
  claim_for_revision: 'claim',
  reassign: 'claim',
  start: 'work',
  submit_result: 'submit',
  verify_passed: 'verify',
  verify_failed: 'verify',
  'review.claim': 'review',
  'review.submit': 'review',
  request_changes: 'review',
  reopen_for_changes: 'review',
  approve: 'review',
  reject: 'review',
  merge_start: 'merge',
  merge_success: 'merge',
  merge_queued: 'merge',
  merge_conflict: 'risk',
  merge_conflict_needs_owner: 'risk',
  merge_reverted: 'risk',
  abandon: 'risk',
  release: 'risk',
  cancel: 'risk',
  lease_expire: 'risk',
  'human.release': 'risk',
  'human.cancel': 'risk',
  'human.escalate': 'risk',
  'human.resume': 'review',
  'human.reopen': 'review',
  'human.adjudicate': 'review',
  'task.created': 'other',
  'task.dispatched': 'other',
  'plan.approve': 'other',
  'plan.reject': 'other',
};

export function eventCategory(name) {
  return CATEGORY[EVENT_CATEGORIES[String(name || '')] || 'other'];
}

/** 一批事件按任务分堆，按 seq / 时间排序。 */
function eventsByTask(events, tasks) {
  const titles = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task && task.task_id) titles.set(String(task.task_id), String(task.title || task.task_id));
  }
  const map = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || !event.aggregate_id) continue;
    const id = String(event.aggregate_id);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(event);
  }
  const when = (event) => {
    const t = Date.parse(event && event.created_at ? event.created_at : '');
    return Number.isFinite(t) ? t : 0;
  };
  for (const [id, list] of map) {
    list.sort((a, b) => {
      const sa = Number(a.seq);
      const sb = Number(b.seq);
      if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) return sa - sb;
      return when(a) - when(b);
    });
  }
  return { map, titles };
}

/**
 * Token 用量：额度池账 + 成员自报账分开统计。
 * 自报是成员用自带模型跑的活，不走平台额度池 —— 两笔账不能混成一个数。
 */
export function buildUsage(pool) {
  const usage = pool && typeof pool === 'object' && pool.usage && typeof pool.usage === 'object' ? pool.usage : {};
  const rawConsumers = usage.consumers && typeof usage.consumers === 'object' ? usage.consumers : {};
  const consumers = new Map();
  const ensure = (rawId) => {
    const id = normalizeAgentId(rawId);
    if (!id) return null;
    if (!consumers.has(id)) {
      consumers.set(id, {
        id,
        rawIds: [],
        requests: 0,
        poolRequests: 0,
        reportedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        poolPromptTokens: 0,
        poolCompletionTokens: 0,
        poolCachedTokens: 0,
        reportedPromptTokens: 0,
        reportedCompletionTokens: 0,
        reportedCachedTokens: 0,
        durationMs: 0,
        models: {},
        upstreams: {},
      });
    }
    return consumers.get(id);
  };
  for (const [rawId, raw] of Object.entries(rawConsumers)) {
    const c = raw && typeof raw === 'object' ? raw : {};
    const entry = ensure(rawId);
    if (!entry) continue;
    entry.rawIds.push(rawId);
    const reported = c.reported && typeof c.reported === 'object' ? c.reported : {};
    const poolReq = num(c.requests);
    const repReq = num(reported.requests);
    const poolPrompt = num(c.prompt_tokens);
    const poolCompletion = num(c.completion_tokens);
    const poolCached = num(c.cached_tokens);
    const repPrompt = num(reported.prompt_tokens);
    const repCompletion = num(reported.completion_tokens);
    const repCached = num(reported.cached_tokens);
    entry.poolRequests += poolReq;
    entry.reportedRequests += repReq;
    entry.requests += poolReq + repReq;
    entry.poolPromptTokens += poolPrompt;
    entry.poolCompletionTokens += poolCompletion;
    entry.poolCachedTokens += poolCached;
    entry.reportedPromptTokens += repPrompt;
    entry.reportedCompletionTokens += repCompletion;
    entry.reportedCachedTokens += repCached;
    entry.promptTokens += poolPrompt + repPrompt;
    entry.completionTokens += poolCompletion + repCompletion;
    entry.cachedTokens += poolCached + repCached;
    entry.durationMs += num(c.duration_ms);
    for (const [model, count] of Object.entries(c.models && typeof c.models === 'object' ? c.models : {})) {
      entry.models[model] = num(entry.models[model]) + num(count);
    }
    for (const [name, count] of Object.entries(c.upstreams && typeof c.upstreams === 'object' ? c.upstreams : {})) {
      entry.upstreams[name] = num(entry.upstreams[name]) + num(count);
    }
  }
  const byConsumer = [...consumers.values()].map((entry) => {
    const poolTokens = entry.poolPromptTokens + entry.poolCompletionTokens;
    const reportedTokens = entry.reportedPromptTokens + entry.reportedCompletionTokens;
    return {
      ...entry,
      poolTokens,
      reportedTokens,
      totalTokens: poolTokens + reportedTokens,
      cacheHitRate: entry.promptTokens > 0 ? entry.cachedTokens / entry.promptTokens : null,
    };
  });
  const byTierRaw = usage.by_tier && typeof usage.by_tier === 'object' ? usage.by_tier : {};
  const TIER_NAMES = { free: '免费额度', metered: '按量计费', reserve: '兜底额度', '未记录': '未记录档位' };
  const tiers = Object.entries(byTierRaw).map(([tier, raw]) => {
    const t = raw && typeof raw === 'object' ? raw : {};
    const prompt = num(t.prompt_tokens);
    const completion = num(t.completion_tokens);
    return {
      tier,
      label: TIER_NAMES[tier] || tier,
      requests: num(t.requests),
      promptTokens: prompt,
      completionTokens: completion,
      tokens: prompt + completion,
      cachedTokens: num(t.cached_tokens),
      tokensUnknown: num(t.tokens_unknown),
    };
  }).sort((a, b) => b.requests - a.requests || b.tokens - a.tokens);
  const modelTotals = {};
  const upstreamTotals = {};
  for (const entry of byConsumer) {
    for (const [model, count] of Object.entries(entry.models)) modelTotals[model] = num(modelTotals[model]) + num(count);
    for (const [name, count] of Object.entries(entry.upstreams)) upstreamTotals[name] = num(upstreamTotals[name]) + num(count);
  }
  for (const [name, raw] of Object.entries(usage.upstreams && typeof usage.upstreams === 'object' ? usage.upstreams : {})) {
    if (!upstreamTotals[name]) upstreamTotals[name] = num(raw && raw.requests);
  }
  const poolTotals = byConsumer.reduce((sum, entry) => ({
    requests: sum.requests + entry.poolRequests,
    promptTokens: sum.promptTokens + entry.poolPromptTokens,
    completionTokens: sum.completionTokens + entry.poolCompletionTokens,
    cachedTokens: sum.cachedTokens + entry.poolCachedTokens,
  }), { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 });
  const reportedTotals = byConsumer.reduce((sum, entry) => ({
    requests: sum.requests + entry.reportedRequests,
    promptTokens: sum.promptTokens + entry.reportedPromptTokens,
    completionTokens: sum.completionTokens + entry.reportedCompletionTokens,
    cachedTokens: sum.cachedTokens + entry.reportedCachedTokens,
  }), { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 });
  const promptTokens = poolTotals.promptTokens + reportedTotals.promptTokens;
  const completionTokens = poolTotals.completionTokens + reportedTotals.completionTokens;
  const cachedTokens = poolTotals.cachedTokens + reportedTotals.cachedTokens;
  const totalTokens = promptTokens + completionTokens;
  const totalRequests = poolTotals.requests + reportedTotals.requests;
  for (const entry of byConsumer) {
    entry.share = totalTokens > 0 ? entry.totalTokens / totalTokens : 0;
  }
  byConsumer.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.id.localeCompare(b.id));
  const modelCount = Object.values(modelTotals).reduce((sum, n) => sum + n, 0);
  const models = Object.entries(modelTotals)
    .map(([name, requests]) => ({ name, requests, share: modelCount > 0 ? requests / modelCount : 0 }))
    .sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name));
  const upstreamCount = Object.values(upstreamTotals).reduce((sum, n) => sum + n, 0);
  const upstreams = Object.entries(upstreamTotals)
    .map(([name, requests]) => ({ name, requests, share: upstreamCount > 0 ? requests / upstreamCount : 0 }))
    .sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name));
  return {
    hasData: totalRequests > 0 || totalTokens > 0 || byConsumer.length > 0,
    totalTokens,
    totalRequests,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheHitRate: promptTokens > 0 ? cachedTokens / promptTokens : null,
    tokensUnknown: num(usage.tokens_unknown),
    pool: { ...poolTotals, tokens: poolTotals.promptTokens + poolTotals.completionTokens },
    reported: { ...reportedTotals, tokens: reportedTotals.promptTokens + reportedTotals.completionTokens },
    byConsumer,
    models,
    upstreams,
    tiers,
  };
}

/** 最近 N 小时的小时桶；没有数据的桶保留 0，图才有连续的时间轴。 */
export function buildTrend(pool, hours = 24) {
  const wanted = Math.max(1, Math.min(24, Math.round(num(hours)) || 24));
  const rawBuckets = pool && pool.timeline && Array.isArray(pool.timeline.buckets) ? pool.timeline.buckets : [];
  const ordered = rawBuckets
    .filter((bucket) => bucket && Number.isFinite(Date.parse(bucket.at || '')))
    .slice()
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const selected = ordered.slice(-wanted);
  const buckets = selected.map((bucket) => {
    const prompt = num(bucket.prompt_tokens);
    const completion = num(bucket.completion_tokens);
    const reportedMap = bucket.reported_consumer_tokens && typeof bucket.reported_consumer_tokens === 'object' ? bucket.reported_consumer_tokens : {};
    let reported = 0;
    const byAgent = {};
    for (const [rawId, raw] of Object.entries(bucket.consumer_tokens && typeof bucket.consumer_tokens === 'object' ? bucket.consumer_tokens : {})) {
      const id = normalizeAgentId(rawId);
      const count = num(raw && raw.prompt_tokens) + num(raw && raw.completion_tokens);
      if (id) byAgent[id] = (byAgent[id] || 0) + count;
    }
    for (const [rawId, raw] of Object.entries(reportedMap)) {
      const id = normalizeAgentId(rawId);
      const count = num(raw && raw.prompt_tokens) + num(raw && raw.completion_tokens);
      reported += count;
      if (id) byAgent[id] = (byAgent[id] || 0) + count;
    }
    return {
      at: String(bucket.at),
      label: formatClock(bucket.at),
      prompt,
      completion,
      reported,
      total: prompt + completion + reported,
      cached: num(bucket.cached_tokens),
      requests: num(bucket.requests),
      byAgent,
    };
  });
  const max = buckets.reduce((best, bucket) => Math.max(best, bucket.total), 0);
  const peak = buckets.find((bucket) => bucket.total === max && max > 0) || null;
  const agentTotals = new Map();
  for (const bucket of buckets) {
    for (const [id, tokens] of Object.entries(bucket.byAgent)) {
      agentTotals.set(id, (agentTotals.get(id) || 0) + tokens);
    }
  }
  const total = buckets.reduce((sum, bucket) => sum + bucket.total, 0);
  const agents = [...agentTotals.entries()]
    .map(([id, tokens]) => ({ id, tokens, share: total > 0 ? tokens / total : 0 }))
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  return {
    hours: wanted,
    buckets,
    max,
    peak,
    total,
    agents,
    hasData: total > 0 || buckets.some((bucket) => bucket.requests > 0),
    hasTokens: total > 0,
  };
}

export function taskBucket(status) {
  const state = String(status || '');
  if (state === 'merged') return 'done';
  if (FAILED_STATES_SET.has(state)) return 'failed';
  if (ATTENTION_STATES.has(state)) return 'attention';
  if (ACTIVE_STATES.has(state)) return 'active';
  return 'queued';
}

export function isAttentionStatus(status) {
  const state = String(status || '');
  return FAILED_STATES_SET.has(state) || ATTENTION_STATES.has(state) || state === 'changes_requested';
}

export function buildTaskSummary(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const summary = { total: list.length, active: 0, done: 0, failed: 0, queued: 0, attention: 0 };
  for (const task of list) {
    if (!task) continue;
    const status = String(task.status || '');
    const bucket = taskBucket(status);
    summary[bucket] += 1;
    if (isAttentionStatus(status)) summary.attention += 1;
  }
  summary.completionRate = summary.total > 0 ? summary.done / summary.total : null;
  return summary;
}

function parseTime(value) {
  const t = Date.parse(String(value || ''));
  return Number.isFinite(t) ? t : null;
}

/** 阶段耗时：只用真实事件时间戳，覆盖「领取 → 提交 → 校验通过 → 合入」。 */
export function buildStageTimings(tasks, events) {
  const { map } = eventsByTask(events, tasks);
  const totals = { execute: 0, verify: 0, review: 0 };
  let taskCount = 0;
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || !task.task_id) continue;
    const list = map.get(String(task.task_id)) || [];
    const claims = list.filter((event) => ['claim', 'claim_for_revision'].includes(event.event_name) && parseTime(event.created_at) != null);
    const submits = list.filter((event) => event.event_name === 'submit_result' && parseTime(event.created_at) != null);
    if (!claims.length || !submits.length) continue;
    const submitAt = parseTime(submits[submits.length - 1].created_at);
    const priorClaims = claims.filter((event) => parseTime(event.created_at) <= submitAt);
    if (!priorClaims.length) continue;
    const claimAt = parseTime(priorClaims[priorClaims.length - 1].created_at);
    const execute = submitAt - claimAt;
    if (execute <= 0) continue;
    const verifyEvent = list.find((event) => event.event_name === 'verify_passed' && parseTime(event.created_at) >= submitAt);
    const verifyAt = verifyEvent ? parseTime(verifyEvent.created_at) : null;
    const mergeEvent = [...list].reverse().find((event) => event.event_name === 'merge_success' && parseTime(event.created_at) != null);
    let endAt = null;
    if (mergeEvent) {
      const mergedAt = parseTime(mergeEvent.created_at);
      if (mergedAt >= (verifyAt == null ? submitAt : verifyAt)) endAt = mergedAt;
    }
    if (endAt == null && String(task.status) === 'merged') {
      const updated = parseTime(task.updated_at);
      if (updated != null && updated >= (verifyAt == null ? submitAt : verifyAt)) endAt = updated;
    }
    let verifySec = verifyAt != null ? verifyAt - submitAt : 0;
    let reviewSec = endAt != null ? endAt - (verifyAt == null ? submitAt : verifyAt) : 0;
    if (verifySec < 0) verifySec = 0;
    if (reviewSec < 0) reviewSec = 0;
    totals.execute += execute / 1000;
    totals.verify += verifySec / 1000;
    totals.review += reviewSec / 1000;
    taskCount += 1;
  }
  const totalSeconds = totals.execute + totals.verify + totals.review;
  const segments = [
    { key: 'execute', label: '执行', color: SERIES_COLORS.prompt, seconds: totals.execute, share: totalSeconds > 0 ? totals.execute / totalSeconds : 0 },
    { key: 'verify', label: '校验', color: SERIES_COLORS.completion, seconds: totals.verify, share: totalSeconds > 0 ? totals.verify / totalSeconds : 0 },
    { key: 'review', label: '评审与合入', color: '#2F7D64', seconds: totals.review, share: totalSeconds > 0 ? totals.review / totalSeconds : 0 },
  ];
  return { hasData: taskCount > 0 && totalSeconds > 0, taskCount, totalSeconds, segments };
}

function isHarnessActor(event) {
  const type = String((event && event.actor_type) || '').toLowerCase();
  return !type || type === 'harness';
}

/** 一条任务里，前一个动作的窗口 → 当前动作的窗口：这就是一次跨窗口交接。 */
export function eventTransitions(events, tasks) {
  const { map, titles } = eventsByTask(events, tasks);
  const out = [];
  for (const [taskId, list] of map) {
    const harness = list.filter((event) => event.actor_id && isHarnessActor(event));
    for (let index = 1; index < harness.length; index += 1) {
      const fromId = normalizeAgentId(harness[index - 1].actor_id);
      const toId = normalizeAgentId(harness[index].actor_id);
      if (!fromId || !toId || fromId === toId) continue;
      const current = harness[index];
      const at = parseTime(current.created_at);
      out.push({
        fromId,
        toId,
        taskId,
        taskTitle: titles.get(taskId) || taskId,
        eventName: String(current.event_name || ''),
        label: eventLabel(current.event_name),
        at: current.created_at || '',
        atMs: at == null ? 0 : at,
        seq: Number(current.seq) || 0,
      });
    }
  }
  out.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
  return out;
}

/** 任务卡片用的视图：状态、五阶段轨迹、最近动作与返工次数。 */
export function buildTaskViews(tasks, events) {
  const { map } = eventsByTask(events, tasks);
  const views = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || !task.task_id) continue;
    const list = map.get(String(task.task_id)) || [];
    const names = new Set(list.map((event) => event.event_name));
    const has = (...namesToFind) => namesToFind.some((name) => names.has(name));
    const status = String(task.status || '');
    const bucket = taskBucket(status);
    const failed = bucket === 'failed';
    const submitted = has('submit_result') || ['verifying', 'awaiting_review', 'changes_requested', 'approved', 'merging', 'merged'].includes(status);
    const verified = has('verify_passed') || ['awaiting_review', 'changes_requested', 'approved', 'merging', 'merged'].includes(status);
    const claimed = has('claim', 'claim_for_revision') || !QUEUED_STATES.has(status);
    const merged = bucket === 'done';
    const reviewed = merged || ['approved', 'merging'].includes(status) || (has('approve') && !['awaiting_review', 'changes_requested'].includes(status));
    const steps = [
      { key: 'claim', label: '领取', state: claimed ? 'done' : 'pending' },
      { key: 'work', label: '执行', state: submitted ? 'done' : (claimed ? 'active' : 'pending') },
      { key: 'verify', label: '校验', state: verified ? 'done' : (status === 'verifying' ? 'active' : 'pending') },
      { key: 'review', label: '评审', state: reviewed ? 'done' : (status === 'changes_requested' ? 'attention' : (status === 'awaiting_review' ? 'active' : 'pending')) },
      { key: 'merge', label: '合入', state: merged ? 'done' : (['approved', 'merging'].includes(status) ? 'active' : 'pending') },
    ];
    if (failed) {
      const index = steps.findIndex((step) => step.state !== 'done');
      if (index >= 0) steps[index].state = 'failed';
      else steps[steps.length - 1].state = 'failed';
    }
    const last = list[list.length - 1] || null;
    const updatedAt = task.updated_at || (last && last.created_at) || task.created_at || '';
    const actorIds = [...new Set(
      list
        .filter((event) => event.actor_id && isHarnessActor(event))
        .map((event) => normalizeAgentId(event.actor_id))
        .filter(Boolean),
    )];
    views.push({
      id: String(task.task_id),
      title: String(task.title || task.task_id),
      projectLabel: String(task.project_label || ''),
      status,
      statusLabel: stateLabel(status),
      bucket,
      failed,
      attention: isAttentionStatus(status),
      owner: normalizeAgentId(task.owner || ''),
      assigned: Array.isArray(task.assigned_harness_ids) ? task.assigned_harness_ids.map(normalizeAgentId).filter(Boolean) : [],
      actorIds,
      attemptNo: num(task.attempt_no),
      steps,
      eventCount: list.length,
      submissions: list.filter((event) => event.event_name === 'submit_result').length,
      reworks: list.filter((event) => ['request_changes', 'reopen_for_changes'].includes(event.event_name)).length,
      lastEventName: last ? String(last.event_name || '') : '',
      lastEventLabel: last ? eventLabel(last.event_name) : '',
      lastEventAt: last ? String(last.created_at || '') : '',
      updatedAt,
      updatedMs: parseTime(updatedAt) || 0,
    });
  }
  views.sort((a, b) => b.updatedMs - a.updatedMs || a.id.localeCompare(b.id));
  return views;
}

export function filterTaskViews(views, filter, options = {}) {
  const list = Array.isArray(views) ? views : [];
  const agent = normalizeAgentId(options.agentId || '');
  const query = String(options.query || '').trim().toLowerCase();
  let scoped = list;
  if (agent) {
    scoped = scoped.filter((item) => {
      const assigned = Array.isArray(item.assigned) ? item.assigned : [];
      const actors = Array.isArray(item.actorIds) ? item.actorIds : [];
      return item.owner === agent || assigned.includes(agent) || actors.includes(agent);
    });
  }
  if (query) {
    scoped = scoped.filter((item) => {
      const haystack = [
        item.id,
        item.title,
        item.projectLabel,
        item.statusLabel,
        item.owner,
        ...(Array.isArray(item.assigned) ? item.assigned : []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }
  if (filter === 'active') return scoped.filter((item) => item.bucket === 'active');
  if (filter === 'done') return scoped.filter((item) => item.bucket === 'done');
  if (filter === 'attention') return scoped.filter((item) => item.attention);
  return scoped;
}

/** 能力报表（提交 / 合入 / 返工 / 一次通过 / 领取耗时）归一化。 */
export function buildQuality(stats) {
  const harnesses = stats && Array.isArray(stats.harnesses) ? stats.harnesses : [];
  const rows = harnesses.map((row) => {
    const merged = num(row.merged);
    const firstPass = num(row.first_pass);
    return {
      id: normalizeAgentId(row.harness_id),
      submissions: num(row.submissions),
      reworks: num(row.reworks),
      abandons: num(row.abandons),
      merged,
      firstPass,
      firstPassRate: row.first_pass_rate == null ? (merged > 0 ? firstPass / merged : null) : Number(row.first_pass_rate),
      medianDurationSeconds: row.median_duration_seconds == null ? null : Number(row.median_duration_seconds),
    };
  }).filter((row) => row.id);
  const totalsRaw = stats && stats.totals && typeof stats.totals === 'object' ? stats.totals : null;
  const totals = {
    submissions: num(totalsRaw ? totalsRaw.submissions : rows.reduce((sum, row) => sum + row.submissions, 0)),
    reworks: num(totalsRaw ? totalsRaw.reworks : rows.reduce((sum, row) => sum + row.reworks, 0)),
    abandons: num(totalsRaw ? totalsRaw.abandons : rows.reduce((sum, row) => sum + row.abandons, 0)),
    merged: num(totalsRaw ? totalsRaw.merged : rows.reduce((sum, row) => sum + row.merged, 0)),
    firstPass: num(totalsRaw ? totalsRaw.first_pass : rows.reduce((sum, row) => sum + row.firstPass, 0)),
  };
  totals.firstPassRate = totals.merged > 0 ? totals.firstPass / totals.merged : null;
  rows.sort((a, b) => b.submissions - a.submissions || b.merged - a.merged || a.id.localeCompare(b.id));
  return { hasData: rows.length > 0, rows, totals };
}

function blankAgent(id) {
  return {
    id,
    name: id,
    provider: '',
    role: 'member',
    live: null,
    liveKnown: false,
    online: null,
    rosterAdmin: false,
    tokens: 0,
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    reportedTokens: 0,
    cacheHitRate: null,
    share: 0,
    submissions: 0,
    reworks: 0,
    abandons: 0,
    merged: 0,
    firstPass: 0,
    firstPassRate: null,
    medianDurationSeconds: null,
    tasksOwned: 0,
    tasksRunning: 0,
    eventCount: 0,
    currentTask: null,
    lastTaskTitle: '',
    color: AGENT_PALETTE[0],
  };
}

/** 把名册、注册表、能力报表、用量、任务与事件里的窗口并成一份 Agent 列表。 */
export function buildAgents({ status, roster, stats, usage, tasks, events } = {}) {
  const map = new Map();
  const ensure = (rawId) => {
    const id = normalizeAgentId(rawId);
    if (!id) return null;
    if (!map.has(id)) map.set(id, blankAgent(id));
    return map.get(id);
  };
  const adminId = normalizeAgentId(status && status.admin ? status.admin.identity : '');
  const harnessRows = new Map();
  for (const row of status && Array.isArray(status.harnesses) ? status.harnesses : []) {
    const id = normalizeAgentId(row && row.harness_id);
    if (id) harnessRows.set(id, row);
  }
  for (const member of roster && Array.isArray(roster.members) ? roster.members : []) {
    const agent = ensure(member && member.harness_id);
    if (!agent) continue;
    if (member.name) agent.name = String(member.name);
    if (member.provider) agent.provider = String(member.provider);
    agent.live = Boolean(member.live);
    agent.liveKnown = true;
    agent.rosterAdmin = Boolean(member.is_admin);
    if (member.current_task) agent.currentTask = member.current_task;
    if (member.last_task_title) agent.lastTaskTitle = String(member.last_task_title);
  }
  for (const rawId of status && Array.isArray(status.project_members) ? status.project_members : []) {
    const agent = ensure(rawId);
    if (!agent) continue;
    const row = harnessRows.get(agent.id);
    if (row) {
      if (row.name && (!agent.name || agent.name === agent.id)) agent.name = String(row.name);
      if (row.provider) agent.provider = String(row.provider);
      if (row.status) agent.online = row.status === 'online';
    }
  }
  if (adminId) {
    const agent = ensure(adminId);
    const row = harnessRows.get(adminId);
    if (row && row.name && (!agent.name || agent.name === agent.id)) agent.name = String(row.name);
    if (row && row.provider) agent.provider = String(row.provider);
    if (row && row.status) agent.online = row.status === 'online';
    if (agent.name === agent.id) agent.name = '管理员';
  }
  for (const row of stats && Array.isArray(stats.harnesses) ? stats.harnesses : []) {
    const agent = ensure(row && row.harness_id);
    if (!agent) continue;
    agent.submissions = num(row.submissions);
    agent.reworks = num(row.reworks);
    agent.abandons = num(row.abandons);
    agent.merged = num(row.merged);
    agent.firstPass = num(row.first_pass);
    agent.firstPassRate = row.first_pass_rate == null ? null : Number(row.first_pass_rate);
    agent.medianDurationSeconds = row.median_duration_seconds == null ? null : Number(row.median_duration_seconds);
  }
  for (const item of usage && Array.isArray(usage.byConsumer) ? usage.byConsumer : []) {
    const agent = ensure(item.id);
    if (!agent) continue;
    agent.tokens = item.totalTokens;
    agent.requests = item.requests;
    agent.promptTokens = item.promptTokens;
    agent.completionTokens = item.completionTokens;
    agent.cachedTokens = item.cachedTokens;
    agent.reportedTokens = item.reportedTokens;
    agent.cacheHitRate = item.cacheHitRate;
    agent.share = item.share;
  }
  const taskList = Array.isArray(tasks) ? tasks : [];
  for (const task of taskList) {
    if (!task) continue;
    const ids = new Set();
    if (task.owner) ids.add(normalizeAgentId(task.owner));
    for (const id of Array.isArray(task.assigned_harness_ids) ? task.assigned_harness_ids : []) ids.add(normalizeAgentId(id));
    for (const id of ids) {
      if (!id) continue;
      const agent = ensure(id);
      if (!agent) continue;
      agent.tasksOwned += 1;
      const bucket = taskBucket(task.status);
      if (bucket === 'active' || bucket === 'attention') agent.tasksRunning += 1;
    }
  }
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || !event.actor_id || !isHarnessActor(event)) continue;
    const agent = ensure(event.actor_id);
    if (agent) agent.eventCount += 1;
  }
  const agents = [...map.values()].map((agent) => {
    const adminRole = agent.id === adminId || agent.rosterAdmin || isAdministratorHarness({ harness_id: agent.id }, adminId || null);
    const assistantRole = isPlatformAssistantHarness({ harness_id: agent.id });
    agent.role = adminRole ? 'admin' : assistantRole ? 'assistant' : 'member';
    return agent;
  });
  const scoreOf = (agent) => agent.tokens + agent.submissions * 1000 + agent.eventCount * 50 + agent.tasksOwned * 20;
  const roleOrder = { admin: 0, member: 1, assistant: 2 };
  agents.sort((a, b) => {
    const roleDiff = roleOrder[a.role] - roleOrder[b.role];
    if (roleDiff !== 0) return roleDiff;
    return scoreOf(b) - scoreOf(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
  agents.forEach((agent, index) => { agent.color = AGENT_PALETTE[index % AGENT_PALETTE.length]; });
  return agents;
}

/** 协作网络：中心是管理员（没有就画成项目群），外圈是最活跃的窗口；连线来自事件交接。 */
export function buildNetwork({ agents, events, tasks, adminId, projectName, focusAgentId = '' } = {}) {
  const list = Array.isArray(agents) ? agents : [];
  const workers = list.filter((agent) => agent.role !== 'assistant');
  const focusId = normalizeAgentId(focusAgentId || '');
  if (!workers.length) return { hasData: false, hub: null, nodes: [], edges: [], hiddenCount: 0, totalAgents: 0, focusId: '' };
  const coordinator = workers.find((agent) => agent.id === normalizeAgentId(adminId)) || workers.find((agent) => agent.role === 'admin') || null;
  const hubId = coordinator ? coordinator.id : '__group__';
  const hub = coordinator
    ? { id: coordinator.id, name: coordinator.name, role: '管理员', tokens: coordinator.tokens, live: coordinator.live, liveKnown: coordinator.liveKnown, color: '#2B2621' }
    : { id: hubId, name: projectName || '项目群', role: '协作空间', tokens: workers.reduce((sum, agent) => sum + agent.tokens, 0), live: null, liveKnown: false, color: '#2B2621' };
  const outer = workers.filter((agent) => agent.id !== hubId);
  const MAX_NODES = 9;
  let shown = outer.slice(0, MAX_NODES);
  if (focusId && focusId !== hubId) {
    const focusIndex = outer.findIndex((agent) => agent.id === focusId);
    if (focusIndex >= MAX_NODES) shown = [...outer.slice(0, MAX_NODES - 1), outer[focusIndex]];
  }
  const nodes = shown.map((agent, index) => ({ ...agent, index }));
  const visible = new Map([[hubId, { ...hub, isHub: true }]]);
  for (const node of nodes) visible.set(node.id, { ...node, isHub: false });
  const transitions = eventTransitions(events, tasks);
  const grouped = new Map();
  for (const tr of transitions) {
    if (!visible.has(tr.fromId) || !visible.has(tr.toId)) continue;
    const key = `${tr.fromId}→${tr.toId}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        fromId: tr.fromId,
        toId: tr.toId,
        fromName: visible.get(tr.fromId).name,
        toName: visible.get(tr.toId).name,
        count: 0,
        tasks: new Set(),
        lastAt: '',
        lastLabel: '',
        lastTaskTitle: '',
      });
    }
    const edge = grouped.get(key);
    edge.count += 1;
    edge.tasks.add(tr.taskId);
    if (tr.atMs >= (parseTime(edge.lastAt) || 0)) {
      edge.lastAt = tr.at;
      edge.lastLabel = tr.label;
      edge.lastTaskTitle = tr.taskTitle;
    }
  }
  const edges = [...grouped.values()]
    .map((edge) => ({ ...edge, taskCount: edge.tasks.size }))
    .sort((a, b) => b.count - a.count || a.fromId.localeCompare(b.fromId) || a.toId.localeCompare(b.toId))
    .slice(0, 14);
  return {
    hasData: true,
    hub,
    nodes,
    edges,
    hiddenCount: Math.max(0, outer.length - nodes.length),
    totalAgents: workers.length,
    handoffTotal: transitions.length,
    focusId: focusId === hubId || nodes.some((node) => node.id === focusId) ? focusId : '',
  };
}

/** 跨窗口时间线：只放 harness 事件；每条泳道是一个窗口，圆点落在动作发生的时刻。 */
export function buildSwimlane({ agents, events, tasks, focusAgentId = '' } = {}) {
  const agentMap = new Map((Array.isArray(agents) ? agents : []).map((agent) => [agent.id, agent]));
  const focusId = normalizeAgentId(focusAgentId || '');
  const valid = (Array.isArray(events) ? events : [])
    .filter((event) => event && event.actor_id && event.aggregate_id && isHarnessActor(event) && parseTime(event.created_at) != null)
    .slice()
    .sort((a, b) => parseTime(a.created_at) - parseTime(b.created_at) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
  if (!valid.length) return { hasData: false, filtered: Boolean(focusId), focusId, lanes: [], ticks: [], recent: [], hiddenCount: 0, eventCount: 0 };
  const titles = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task && task.task_id) titles.set(String(task.task_id), String(task.title || task.task_id));
  }
  const scopedAll = valid.filter((event) => agentMap.has(normalizeAgentId(event.actor_id)));
  if (!scopedAll.length) return { hasData: false, filtered: Boolean(focusId), focusId, lanes: [], ticks: [], recent: [], hiddenCount: 0, eventCount: 0 };
  const scoped = focusId
    ? scopedAll.filter((event) => normalizeAgentId(event.actor_id) === focusId)
    : scopedAll;
  if (!scoped.length) return { hasData: false, filtered: Boolean(focusId), focusId, lanes: [], ticks: [], recent: [], hiddenCount: 0, eventCount: 0 };
  const limited = scoped.slice(-80);
  const times = limited.map((event) => parseTime(event.created_at));
  const minRaw = Math.min(...times);
  const maxRaw = Math.max(...times);
  const span = maxRaw - minRaw;
  const minAt = span > 0 ? minRaw : minRaw - 30000;
  const maxAt = span > 0 ? maxRaw : maxRaw + 30000;
  const ticks = [0, 1 / 3, 2 / 3, 1].map((ratio) => {
    const at = new Date(minAt + (maxAt - minAt) * ratio).toISOString();
    return { at, label: formatClock(at), pct: ratio * 100 };
  });
  const countByAgent = new Map();
  for (const event of limited) {
    const id = normalizeAgentId(event.actor_id);
    countByAgent.set(id, (countByAgent.get(id) || 0) + 1);
  }
  const laneAgents = [...agentMap.values()]
    .filter((agent) => agent.role !== 'assistant' && countByAgent.get(agent.id))
    .sort((a, b) => (countByAgent.get(b.id) - countByAgent.get(a.id)) || a.name.localeCompare(b.name));
  const MAX_LANES = 7;
  const lanes = laneAgents.slice(0, MAX_LANES).map((agent) => {
    const markers = limited
      .filter((event) => normalizeAgentId(event.actor_id) === agent.id)
      .map((event, index) => {
        const atMs = parseTime(event.created_at);
        const category = eventCategory(event.event_name);
        const taskTitle = titles.get(String(event.aggregate_id)) || String(event.aggregate_id);
        const label = eventLabel(event.event_name);
        return {
          id: `${event.seq == null ? 'e' : event.seq}-${index}`,
          agentId: agent.id,
          seq: Number(event.seq) || 0,
          at: String(event.created_at),
          atMs,
          pct: ((atMs - minAt) / (maxAt - minAt)) * 100,
          eventName: String(event.event_name || ''),
          label,
          category,
          taskId: String(event.aggregate_id),
          taskTitle,
          title: `${formatStamp(event.created_at)} · ${agent.name} · ${label} · ${taskTitle}`,
        };
      });
    return { agent, markers, count: markers.length };
  });
  const recent = limited.slice(-8).reverse().map((event, index) => {
    const actorId = normalizeAgentId(event.actor_id);
    const agent = agentMap.get(actorId);
    const taskId = String(event.aggregate_id || '');
    const taskTitle = titles.get(taskId) || taskId;
    return {
      id: `${event.seq == null ? 'r' : event.seq}-${index}`,
      actorId,
      actorName: agent ? agent.name : actorId,
      actorColor: agent ? agent.color : AGENT_PALETTE[0],
      eventName: String(event.event_name || ''),
      label: eventLabel(event.event_name),
      category: eventCategory(event.event_name),
      taskId,
      taskTitle,
      at: String(event.created_at || ''),
      atMs: parseTime(event.created_at) || 0,
    };
  });
  return {
    hasData: lanes.length > 0,
    lanes,
    ticks,
    recent,
    hiddenCount: Math.max(0, laneAgents.length - lanes.length),
    eventCount: limited.length,
    minAt,
    maxAt,
    filtered: Boolean(focusId),
    focusId,
  };
}
