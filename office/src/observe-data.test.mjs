import assert from 'node:assert/strict';
import { test } from 'node:test';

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
  clipText,
  compactNumber,
  eventCategory,
  eventTransitions,
  filterTaskViews,
  formatDuration,
  formatPercent,
  groupDigits,
} from './observe-data.js';

const iso = (base, seconds) => new Date(Date.parse(base) + seconds * 1000).toISOString();

function samplePool() {
  const buckets = [];
  for (let index = 0; index < 4; index += 1) {
    buckets.push({
      at: `2026-12-27T0${index}:00:00+00:00`,
      requests: index === 0 ? 1 : index === 1 ? 1 : 0,
      prompt_tokens: index === 0 ? 100 : index === 1 ? 200 : 0,
      completion_tokens: index === 0 ? 50 : index === 1 ? 100 : 0,
      cached_tokens: index === 0 ? 20 : 0,
      consumer_tokens: index === 0 ? { 'harness/a': { prompt_tokens: 100, completion_tokens: 50, cached_tokens: 20 } } : index === 1 ? { 'harness/a': { prompt_tokens: 200, completion_tokens: 100 } } : {},
      reported_consumer_tokens: index === 1 ? { 'harness/b': { prompt_tokens: 50, completion_tokens: 20 } } : {},
    });
  }
  return {
    usage: {
      requests: 5,
      tokens_unknown: 1,
      reported_requests: 2,
      consumers: {
        'harness/a': {
          requests: 3, prompt_tokens: 1000, completion_tokens: 500, cached_tokens: 200,
          models: { m1: 2, m2: 1 }, upstreams: { openai: 3 }, duration_ms: 30000,
          reported: { requests: 1, prompt_tokens: 100, completion_tokens: 50, cached_tokens: 0 },
        },
        'harness/b': {
          requests: 2, prompt_tokens: 400, completion_tokens: 100, cached_tokens: 0,
          models: { m1: 2 }, upstreams: { qoder: 2 },
          reported: { requests: 1, prompt_tokens: 200, completion_tokens: 100, cached_tokens: 50 },
        },
      },
      by_tier: {
        free: { requests: 3, prompt_tokens: 1000, completion_tokens: 500, cached_tokens: 200, tokens_unknown: 0 },
        metered: { requests: 2, prompt_tokens: 400, completion_tokens: 100, cached_tokens: 0, tokens_unknown: 1 },
      },
      upstreams: { openai: { requests: 3 }, qoder: { requests: 2 } },
    },
    timeline: { bucket: 'hour', hours: 24, buckets },
  };
}

function sampleEvents() {
  const base = '2026-12-27T10:00:00Z';
  return [
    { seq: 1, event_name: 'claim', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: base },
    { seq: 2, event_name: 'submit_result', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: iso(base, 120) },
    { seq: 3, event_name: 'verify_passed', aggregate_id: 'T1', actor_type: 'scheduler', actor_id: 'system', created_at: iso(base, 150) },
    { seq: 4, event_name: 'request_changes', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'admin', created_at: iso(base, 180) },
    { seq: 5, event_name: 'claim_for_revision', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: iso(base, 200) },
    { seq: 6, event_name: 'submit_result', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: iso(base, 260) },
    { seq: 7, event_name: 'approve', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'admin', created_at: iso(base, 300) },
    { seq: 8, event_name: 'merge_success', aggregate_id: 'T1', actor_type: 'merge_worker', actor_id: 'merge', created_at: iso(base, 360) },
    { seq: 9, event_name: 'claim', aggregate_id: 'T2', actor_type: 'harness', actor_id: 'b', created_at: iso(base, 400) },
    { seq: 10, event_name: 'abandon', aggregate_id: 'T2', actor_type: 'harness', actor_id: 'b', created_at: iso(base, 500) },
  ];
}

test('formatters keep numbers, sizes, and durations readable', () => {
  assert.equal(groupDigits(1234567), '1,234,567');
  assert.equal(compactNumber(999), '999');
  assert.equal(compactNumber(12345), '12.3K');
  assert.equal(compactNumber(318200000), '318.2M');
  assert.equal(compactNumber(1000000000), '1B');
  assert.equal(formatDuration(45), '45 秒');
  assert.equal(formatDuration(125), '2 分 05 秒');
  assert.equal(formatDuration(7200), '2 小时 00 分');
  assert.equal(formatDuration(null), '—');
  assert.equal(formatPercent(0.5), '50%');
  assert.equal(formatPercent(2 / 3, 1), '66.7%');
  assert.equal(formatPercent(null), '—');
  assert.equal(clipText('跨窗口协作时间线', 4), '跨窗口协…');
});

test('eventCategory groups platform events into human-readable categories', () => {
  assert.deepEqual(eventCategory('claim'), { key: 'claim', label: '领取' });
  assert.deepEqual(eventCategory('submit_result'), { key: 'submit', label: '提交' });
  assert.deepEqual(eventCategory('request_changes'), { key: 'review', label: '评审' });
  assert.deepEqual(eventCategory('merge_success'), { key: 'merge', label: '合入' });
  assert.deepEqual(eventCategory('abandon'), { key: 'risk', label: '异常' });
  assert.deepEqual(eventCategory('something_new'), { key: 'other', label: '事件' });
});

test('buildUsage keeps pool and reported books separate and totals them honestly', () => {
  const usage = buildUsage(samplePool());
  assert.equal(usage.pool.requests, 5);
  assert.equal(usage.reported.requests, 2);
  assert.equal(usage.totalRequests, 7);
  assert.equal(usage.pool.promptTokens, 1400);
  assert.equal(usage.pool.completionTokens, 600);
  assert.equal(usage.reported.promptTokens, 300);
  assert.equal(usage.reported.completionTokens, 150);
  assert.equal(usage.totalTokens, 2450);
  assert.equal(usage.promptTokens, 1700);
  assert.equal(usage.completionTokens, 750);
  assert.equal(usage.cachedTokens, 250);
  assert.equal(usage.tokensUnknown, 1);
  assert.ok(Math.abs(usage.cacheHitRate - 250 / 1700) < 1e-9);
  assert.deepEqual(usage.byConsumer.map((item) => item.id), ['a', 'b']);
  assert.equal(usage.byConsumer[0].totalTokens, 1650);
  assert.equal(usage.byConsumer[0].reportedTokens, 150);
  assert.equal(usage.byConsumer[1].totalTokens, 800);
  assert.equal(usage.byConsumer[1].reportedTokens, 300);
  assert.ok(Math.abs(usage.byConsumer.reduce((sum, item) => sum + item.share, 0) - 1) < 1e-9);
  assert.deepEqual(usage.models.map((item) => [item.name, item.requests]), [['m1', 4], ['m2', 1]]);
  assert.deepEqual(usage.upstreams.map((item) => [item.name, item.requests]), [['openai', 3], ['qoder', 2]]);
  assert.deepEqual(usage.tiers.map((item) => item.label), ['免费额度', '按量计费']);

  const empty = buildUsage({ usage: { requests: 0, consumers: {} } });
  assert.equal(empty.hasData, false);
  assert.equal(empty.totalTokens, 0);
  assert.equal(empty.cacheHitRate, null);
});

test('buildTrend selects the requested window and stacks pool plus reported tokens', () => {
  const pool = samplePool();
  const trend = buildTrend(pool, 3);
  assert.equal(trend.buckets.length, 3);
  assert.equal(trend.total, 370);
  assert.equal(trend.buckets[0].prompt, 200);
  assert.equal(trend.buckets[0].completion, 100);
  assert.equal(trend.buckets[0].reported, 70);
  assert.equal(trend.buckets[0].total, 370);
  assert.equal(trend.buckets[1].total, 0);
  assert.equal(trend.max, 370);
  assert.equal(trend.peak, trend.buckets[0]);
  assert.deepEqual(trend.agents.map((item) => item.id), ['a', 'b']);
  assert.equal(trend.agents[0].tokens, 300);
  assert.equal(trend.agents[1].tokens, 70);
  assert.equal(trend.hasData, true);
  assert.equal(trend.hasTokens, true);

  const empty = buildTrend({}, 24);
  assert.equal(empty.hasData, false);
  assert.deepEqual(empty.buckets, []);
});

test('task summaries distinguish active work, done, queued and attention', () => {
  const tasks = [
    { task_id: 'T1', title: '一', status: 'merged', owner: 'a', updated_at: '2026-12-27T10:10:00Z' },
    { task_id: 'T2', title: '二', status: 'in_progress', owner: 'a', updated_at: '2026-12-27T11:00:00Z' },
    { task_id: 'T3', title: '三', status: 'awaiting_review', owner: 'b', updated_at: '2026-12-27T09:00:00Z' },
    { task_id: 'T4', title: '四', status: 'changes_requested', owner: 'b', updated_at: '2026-12-27T08:00:00Z' },
    { task_id: 'T5', title: '五', status: 'ready', owner: null, updated_at: '2026-12-27T07:00:00Z' },
    { task_id: 'T6', title: '六', status: 'abandoned', owner: 'b', updated_at: '2026-12-27T06:00:00Z' },
  ];
  const summary = buildTaskSummary(tasks);
  assert.deepEqual(summary, {
    total: 6, active: 3, done: 1, failed: 1, queued: 1, attention: 2, completionRate: 1 / 6,
  });
});

test('buildTaskViews draws five-stage progress and filters by bucket', () => {
  const tasks = [
    { task_id: 'T1', title: '一', status: 'merged', owner: 'a', updated_at: '2026-12-27T10:10:00Z' },
    { task_id: 'T2', title: '二', status: 'awaiting_review', owner: 'a', updated_at: '2026-12-27T11:00:00Z' },
    { task_id: 'T3', title: '三', status: 'changes_requested', owner: 'b', updated_at: '2026-12-27T09:00:00Z' },
    { task_id: 'T4', title: '四', status: 'ready', owner: null, updated_at: '2026-12-27T07:00:00Z' },
    { task_id: 'T5', title: '五', status: 'abandoned', owner: 'b', updated_at: '2026-12-27T06:00:00Z' },
  ];
  const events = [
    { seq: 1, event_name: 'claim', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: '2026-12-27T10:00:00Z' },
    { seq: 2, event_name: 'submit_result', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: '2026-12-27T10:02:00Z' },
    { seq: 3, event_name: 'verify_passed', aggregate_id: 'T1', actor_type: 'scheduler', actor_id: 'system', created_at: '2026-12-27T10:02:30Z' },
    { seq: 4, event_name: 'approve', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'admin', created_at: '2026-12-27T10:03:00Z' },
    { seq: 5, event_name: 'merge_success', aggregate_id: 'T1', actor_type: 'merge_worker', actor_id: 'merge', created_at: '2026-12-27T10:03:30Z' },
    { seq: 6, event_name: 'claim', aggregate_id: 'T2', actor_type: 'harness', actor_id: 'a', created_at: '2026-12-27T10:50:00Z' },
    { seq: 7, event_name: 'submit_result', aggregate_id: 'T2', actor_type: 'harness', actor_id: 'a', created_at: '2026-12-27T10:55:00Z' },
    { seq: 8, event_name: 'verify_passed', aggregate_id: 'T2', actor_type: 'scheduler', actor_id: 'system', created_at: '2026-12-27T10:56:00Z' },
    { seq: 9, event_name: 'claim', aggregate_id: 'T3', actor_type: 'harness', actor_id: 'b', created_at: '2026-12-27T09:00:00Z' },
    { seq: 10, event_name: 'submit_result', aggregate_id: 'T3', actor_type: 'harness', actor_id: 'b', created_at: '2026-12-27T09:05:00Z' },
    { seq: 11, event_name: 'verify_passed', aggregate_id: 'T3', actor_type: 'scheduler', actor_id: 'system', created_at: '2026-12-27T09:06:00Z' },
    { seq: 12, event_name: 'request_changes', aggregate_id: 'T3', actor_type: 'harness', actor_id: 'admin', created_at: '2026-12-27T09:08:00Z' },
    { seq: 13, event_name: 'claim', aggregate_id: 'T5', actor_type: 'harness', actor_id: 'b', created_at: '2026-12-27T06:00:00Z' },
    { seq: 14, event_name: 'abandon', aggregate_id: 'T5', actor_type: 'harness', actor_id: 'b', created_at: '2026-12-27T06:01:00Z' },
  ];
  const views = buildTaskViews(tasks, events);
  const byId = Object.fromEntries(views.map((view) => [view.id, view]));
  assert.equal(views[0].id, 'T2', 'newest updated task first');
  assert.deepEqual(byId.T1.steps.map((step) => step.state), ['done', 'done', 'done', 'done', 'done']);
  assert.deepEqual(byId.T2.steps.map((step) => step.state), ['done', 'done', 'done', 'active', 'pending']);
  assert.deepEqual(byId.T3.steps.map((step) => step.state), ['done', 'done', 'done', 'attention', 'pending']);
  assert.equal(byId.T3.reworks, 1);
  assert.equal(byId.T3.attention, true);
  assert.deepEqual(byId.T4.steps.map((step) => step.state), ['pending', 'pending', 'pending', 'pending', 'pending']);
  assert.equal(byId.T5.steps[1].state, 'failed');
  assert.equal(byId.T5.failed, true);
  assert.equal(filterTaskViews(views, 'all').length, 5);
  assert.deepEqual(filterTaskViews(views, 'active').map((item) => item.id).sort(), ['T2', 'T3']);
  assert.deepEqual(filterTaskViews(views, 'done').map((item) => item.id), ['T1']);
  assert.deepEqual(filterTaskViews(views, 'attention').map((item) => item.id).sort(), ['T3', 'T5']);
});

test('task search and agent linkage follow owner, assignment and harness event actors', () => {
  const tasks = [
    { task_id: 'T1', title: '接入 Token 时间线', status: 'merged', owner: 'a', assigned_harness_ids: ['a'], project_label: '观测演示' },
    { task_id: 'T2', title: '评审与返工', status: 'awaiting_review', owner: 'b', assigned_harness_ids: ['b'], project_label: '观测演示' },
    { task_id: 'T3', title: '等待领取', status: 'ready', owner: null, assigned_harness_ids: ['b'], project_label: '其他' },
  ];
  const events = [
    { seq: 1, event_name: 'claim', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'a', created_at: '2026-12-27T10:00:00Z' },
    { seq: 2, event_name: 'request_changes', aggregate_id: 'T1', actor_type: 'harness', actor_id: 'admin', created_at: '2026-12-27T10:05:00Z' },
    { seq: 3, event_name: 'claim', aggregate_id: 'T2', actor_type: 'harness', actor_id: 'b', created_at: '2026-12-27T11:00:00Z' },
    { seq: 4, event_name: 'submit_result', aggregate_id: 'T2', actor_type: 'harness', actor_id: 'b', created_at: '2026-12-27T11:05:00Z' },
    { seq: 5, event_name: 'verify_passed', aggregate_id: 'T2', actor_type: 'scheduler', actor_id: 'system', created_at: '2026-12-27T11:06:00Z' },
  ];
  const views = buildTaskViews(tasks, events);
  const byId = Object.fromEntries(views.map((view) => [view.id, view]));
  assert.deepEqual(byId.T1.actorIds.sort(), ['a', 'admin']);
  assert.deepEqual(byId.T2.actorIds, ['b'], 'scheduler is not a collaborating window');
  assert.deepEqual(filterTaskViews(views, 'all', { agentId: 'admin' }).map((item) => item.id), ['T1'], 'reviewer sees the task they reviewed');
  assert.deepEqual(filterTaskViews(views, 'all', { agentId: 'b' }).map((item) => item.id).sort(), ['T2', 'T3'], 'owner/assignee linkage');
  assert.deepEqual(filterTaskViews(views, 'active', { agentId: 'b' }).map((item) => item.id), ['T2']);
  assert.deepEqual(filterTaskViews(views, 'done', { agentId: 'b' }), []);
  assert.deepEqual(filterTaskViews(views, 'all', { query: 'token' }).map((item) => item.id), ['T1'], 'title search is case-insensitive');
  assert.deepEqual(filterTaskViews(views, 'all', { query: '观测演示' }).map((item) => item.id).sort(), ['T1', 'T2']);
  assert.deepEqual(filterTaskViews(views, 'all', { agentId: 'a', query: '返工' }), []);
});

test('buildStageTimings uses claim/submit/verify/merge timestamps and skips incomplete runs', () => {
  const tasks = [
    { task_id: 'T1', status: 'merged', updated_at: '2026-12-27T10:04:00Z' },
    { task_id: 'T2', status: 'awaiting_review', updated_at: '2026-12-27T11:02:00Z' },
    { task_id: 'T3', status: 'in_progress' },
  ];
  const events = [
    { seq: 1, event_name: 'claim', aggregate_id: 'T1', created_at: '2026-12-27T10:00:00Z' },
    { seq: 2, event_name: 'submit_result', aggregate_id: 'T1', created_at: '2026-12-27T10:02:00Z' },
    { seq: 3, event_name: 'verify_passed', aggregate_id: 'T1', created_at: '2026-12-27T10:02:30Z' },
    { seq: 4, event_name: 'merge_success', aggregate_id: 'T1', created_at: '2026-12-27T10:03:30Z' },
    { seq: 5, event_name: 'claim', aggregate_id: 'T2', created_at: '2026-12-27T11:00:00Z' },
    { seq: 6, event_name: 'submit_result', aggregate_id: 'T2', created_at: '2026-12-27T11:01:00Z' },
    { seq: 7, event_name: 'claim', aggregate_id: 'T3', created_at: '2026-12-27T11:00:00Z' },
  ];
  const stage = buildStageTimings(tasks, events);
  assert.equal(stage.hasData, true);
  assert.equal(stage.taskCount, 2);
  assert.deepEqual(stage.segments.map((item) => item.seconds), [180, 30, 60]);
  assert.equal(stage.totalSeconds, 270);
  assert.ok(Math.abs(stage.segments[0].share - 180 / 270) < 1e-9);
  assert.equal(buildStageTimings([], []).hasData, false);
});

test('eventTransitions only counts harness actor changes inside a task', () => {
  const transitions = eventTransitions(sampleEvents(), [{ task_id: 'T1', title: '一' }, { task_id: 'T2', title: '二' }]);
  assert.deepEqual(
    transitions.map((item) => [item.fromId, item.toId, item.eventName]),
    [['a', 'admin', 'request_changes'], ['admin', 'a', 'claim_for_revision'], ['a', 'admin', 'approve']],
  );
  assert.equal(transitions[0].taskTitle, '一');
  assert.equal(transitions[0].label, '已要求返工');
});

test('buildAgents merges roster, stats, usage, tasks and events without inventing data', () => {
  const status = {
    admin: { identity: 'admin' },
    operator: 'office-operator',
    project_members: ['a', 'b'],
    harnesses: [
      { harness_id: 'admin', name: '管理员窗口', status: 'online' },
      { harness_id: 'a', name: '甲窗口', status: 'online' },
      { harness_id: 'b', name: '乙窗口', status: 'offline' },
      { harness_id: 'unused', name: '没参与', status: 'online' },
    ],
  };
  const roster = { members: [
    { harness_id: 'admin', name: '管理员窗口', is_admin: true, live: true },
    { harness_id: 'a', name: '甲窗口', live: true, running_tasks: 1 },
    { harness_id: 'b', name: '乙窗口', live: false },
  ] };
  const stats = { harnesses: [
    { harness_id: 'a', submissions: 4, reworks: 1, abandons: 0, merged: 2, first_pass: 1, first_pass_rate: 0.5, median_duration_seconds: 120 },
    { harness_id: 'b', submissions: 1, reworks: 0, abandons: 1, merged: 0, first_pass: 0, first_pass_rate: null, median_duration_seconds: 45 },
  ], totals: { submissions: 5, reworks: 1, abandons: 1, merged: 2, first_pass: 1 } };
  const tasks = [
    { task_id: 'T1', status: 'in_progress', owner: 'a', assigned_harness_ids: ['a'] },
    { task_id: 'T2', status: 'ready', owner: null, assigned_harness_ids: ['b'] },
  ];
  const events = sampleEvents();
  const usage = buildUsage(samplePool());
  const agents = buildAgents({ status, roster, stats, usage, tasks, events });
  assert.deepEqual(agents.map((item) => item.id), ['admin', 'a', 'b']);
  assert.equal(agents[0].role, 'admin');
  assert.equal(agents[1].role, 'member');
  assert.equal(agents.find((item) => item.id === 'a').tokens, 1650);
  assert.equal(agents.find((item) => item.id === 'a').submissions, 4);
  assert.equal(agents.find((item) => item.id === 'a').merged, 2);
  assert.equal(agents.find((item) => item.id === 'a').firstPassRate, 0.5);
  assert.equal(agents.find((item) => item.id === 'a').live, true);
  assert.equal(agents.find((item) => item.id === 'b').live, false);
  assert.equal(agents.find((item) => item.id === 'b').tasksOwned, 1);
  assert.equal(agents.find((item) => item.id === 'a').eventCount, 4, 'harness events only');
  assert.equal(agents.some((item) => item.id === 'unused'), false, 'registered but unrelated windows are not agents');
});

test('buildNetwork puts the administrator at the hub and counts handoffs between windows', () => {
  const agents = [
    { id: 'admin', name: '管理员窗口', role: 'admin', tokens: 0, live: true, liveKnown: true },
    { id: 'a', name: '甲窗口', role: 'member', tokens: 100, live: true, liveKnown: true },
    { id: 'b', name: '乙窗口', role: 'member', tokens: 50, live: false, liveKnown: true },
  ];
  const network = buildNetwork({ agents, events: sampleEvents(), tasks: [{ task_id: 'T1', title: '一' }], adminId: 'admin' });
  assert.equal(network.hasData, true);
  assert.equal(network.hub.id, 'admin');
  assert.equal(network.hub.role, '管理员');
  assert.deepEqual(network.nodes.map((item) => item.id), ['a', 'b']);
  const adminToA = network.edges.find((edge) => edge.fromId === 'admin' && edge.toId === 'a');
  const aToAdmin = network.edges.find((edge) => edge.fromId === 'a' && edge.toId === 'admin');
  assert.equal(aToAdmin.count, 2);
  assert.equal(adminToA.count, 1);
  assert.equal(aToAdmin.taskCount, 1);
  assert.equal(aToAdmin.lastLabel, '已批准');
  assert.equal(network.hub.tokens, 0);

  const noAdmin = buildNetwork({ agents: agents.slice(1), events: [], tasks: [], adminId: null, projectName: '演示项目' });
  assert.equal(noAdmin.hub.id, '__group__');
  assert.equal(noAdmin.hub.name, '演示项目');
});

test('buildNetwork keeps a selected window visible even beyond the top nine', () => {
  const agents = [
    { id: 'admin', name: '管理员窗口', role: 'admin', tokens: 0, live: true, liveKnown: true },
    ...Array.from({ length: 11 }, (_, index) => ({
      id: `m${index + 1}`,
      name: `成员${index + 1}`,
      role: 'member',
      tokens: 100 - index,
      live: true,
      liveKnown: true,
    })),
  ];
  const focused = buildNetwork({ agents, events: [], tasks: [], adminId: 'admin', focusAgentId: 'm11' });
  assert.equal(focused.nodes.length, 9);
  assert.equal(focused.nodes.some((node) => node.id === 'm11'), true, 'selected node is kept in the graph');
  assert.equal(focused.focusId, 'm11');
  assert.equal(focused.hiddenCount, 2);
  const unknown = buildNetwork({ agents, events: [], tasks: [], adminId: 'admin', focusAgentId: 'missing' });
  assert.equal(unknown.focusId, '');
  const hub = buildNetwork({ agents, events: [], tasks: [], adminId: 'admin', focusAgentId: 'admin' });
  assert.equal(hub.focusId, 'admin', 'selecting the administrator keeps the hub highlighted');
});

test('buildSwimlane places harness events on per-agent lanes and lists recent activity', () => {
  const agents = [
    { id: 'admin', name: '管理员窗口', role: 'admin', color: '#111111' },
    { id: 'a', name: '甲窗口', role: 'member', color: '#C2623A' },
    { id: 'b', name: '乙窗口', role: 'member', color: '#3F6584' },
  ];
  const swimlane = buildSwimlane({ agents, events: sampleEvents(), tasks: [{ task_id: 'T1', title: '一' }, { task_id: 'T2', title: '二' }] });
  assert.equal(swimlane.hasData, true);
  assert.equal(swimlane.ticks.length, 4);
  assert.deepEqual(swimlane.lanes.map((lane) => lane.agent.id).sort(), ['a', 'admin', 'b']);
  assert.equal(swimlane.recent.length, 8);
  assert.equal(swimlane.recent[0].label, '已放弃');
  for (const lane of swimlane.lanes) {
    for (const marker of lane.markers) {
      assert.ok(marker.pct >= 0 && marker.pct <= 100.0001, 'marker stays on the timeline');
      assert.ok(marker.title.includes(lane.agent.name));
    }
  }
  assert.equal(buildSwimlane({ agents, events: [], tasks: [] }).hasData, false);
});

test('buildSwimlane can focus one window without changing the rest of the model', () => {
  const agents = [
    { id: 'admin', name: '管理员窗口', role: 'admin', color: '#111111' },
    { id: 'a', name: '甲窗口', role: 'member', color: '#C2623A' },
    { id: 'b', name: '乙窗口', role: 'member', color: '#3F6584' },
  ];
  const tasks = [{ task_id: 'T1', title: '一' }, { task_id: 'T2', title: '二' }];
  const focused = buildSwimlane({ agents, events: sampleEvents(), tasks, focusAgentId: 'b' });
  assert.equal(focused.filtered, true);
  assert.equal(focused.focusId, 'b');
  assert.deepEqual(focused.lanes.map((lane) => lane.agent.id), ['b']);
  assert.equal(focused.recent.every((item) => item.actorId === 'b'), true);
  assert.ok(focused.lanes[0].markers.length > 0);
  const empty = buildSwimlane({ agents, events: sampleEvents(), tasks, focusAgentId: 'missing' });
  assert.equal(empty.hasData, false);
  assert.equal(empty.filtered, true);
  assert.deepEqual(empty.lanes, []);
});

test('buildQuality normalizes capability totals and per-window rates', () => {
  const stats = {
    harnesses: [
      { harness_id: 'a', submissions: 2, reworks: 0, abandons: 0, merged: 2, first_pass: 2, first_pass_rate: 1, median_duration_seconds: 120 },
      { harness_id: 'b', submissions: 3, reworks: 1, abandons: 1, merged: 1, first_pass: 0, first_pass_rate: 0, median_duration_seconds: 80 },
    ],
    totals: { submissions: 5, reworks: 1, abandons: 1, merged: 3, first_pass: 2 },
  };
  const quality = buildQuality(stats);
  assert.equal(quality.hasData, true);
  assert.equal(quality.totals.firstPassRate, 2 / 3);
  assert.deepEqual(quality.rows.map((row) => row.id), ['b', 'a']);
  assert.equal(quality.rows[0].medianDurationSeconds, 80);
  assert.equal(buildQuality({}).hasData, false);
});
