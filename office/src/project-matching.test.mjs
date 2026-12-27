import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  duplicateNameCounts,
  findLocalProjectForPlatform,
  localProjectReconcileTargets,
  localProjectPatchFromPlatform,
  mergePlatformProjects,
  platformProjectMembership,
  platformProjectsFrom,
  projectLabelWithId,
  reconcileLocalProjects,
  resolvePlatformMembers,
  visiblePlatformProjects,
} from './project-matching.js';

test('findLocalProjectForPlatform matches by platform id and never by name across platform ids', () => {
  const local = [
    { id: 'local-1', name: 'Same', platformProjectId: 'p1', platformGroupId: 'g1' },
    { id: 'local-2', name: 'Legacy' },
  ];
  assert.equal(
    findLocalProjectForPlatform(local, { project_id: 'p1', name: 'Renamed' })?.id,
    'local-1',
    'same platform id wins even if the local display name changed',
  );
  assert.equal(
    findLocalProjectForPlatform(local, { project_id: 'p2', name: 'Same' }),
    null,
    'a different platform project with the same name must not reuse a linked local project',
  );
  assert.equal(
    findLocalProjectForPlatform(local, { project_id: 'p3', name: 'Legacy' })?.id,
    'local-2',
    'only a legacy local record without a platform id may fall back to name matching',
  );
  assert.equal(
    findLocalProjectForPlatform(local, { name: 'Legacy' })?.id,
    'local-2',
  );
});

test('resolvePlatformMembers treats an empty members array as authoritative and falls back only when absent/non-array', () => {
  assert.deepEqual(resolvePlatformMembers({ members: [] }, null, ['codex']), [], 'empty array must clear the local members');
  assert.deepEqual(resolvePlatformMembers({ members: ['pi'] }, null, ['codex']), ['pi']);
  assert.deepEqual(resolvePlatformMembers({}, null, ['pi']), ['pi'], 'missing members field falls back');
  assert.deepEqual(resolvePlatformMembers({ members: 'bad' }, null, ['pi']), ['pi'], 'non-array falls back');
  assert.deepEqual(
    resolvePlatformMembers(
      { members: ['pi', 'office-admin', 'office-assistant', 'custom-admin', 'qoder-window-admin'] },
      'custom-admin',
      ['codex'],
    ),
    ['pi'],
    'administrator and assistant identities are filtered out',
  );
});

test('localProjectPatchFromPlatform replaces members and taskIds without merging another project\'s ids', () => {
  const empty = localProjectPatchFromPlatform(
    { project_id: 'p2', group_id: 'g2', name: 'Same', members: [], taskIds: ['t2'] },
    null,
    ['legacy-member'],
  );
  assert.equal(empty.platformProjectId, 'p2');
  assert.equal(empty.platformGroupId, 'g2');
  assert.deepEqual(empty.members, [], 'empty platform members must clear old members');
  assert.deepEqual(empty.taskIds, ['t2'], 'only this platform project taskIds are kept');
  assert.equal(empty.phase, 'scene');

  const fallback = localProjectPatchFromPlatform({ project_id: 'p3', name: 'Old', taskIds: [] }, null, ['pi']);
  assert.deepEqual(fallback.members, ['pi'], 'missing members field falls back');
  assert.deepEqual(fallback.taskIds, []);
  assert.equal('platformGroupId' in fallback, false);
});

test('mergePlatformProjects keeps per-project taskIds and merges legacy tasks only for a unique name', () => {
  const platformRows = [
    { project_id: 'p1', name: 'Alpha', group_ids: ['g1'], members: ['codex'] },
    { project_id: 'p2', name: 'Beta', group_ids: ['g2'], members: [] },
  ];
  const tasks = [
    { task_id: 't1', group_id: 'g1', title: 'Alpha · one', project_label: 'Alpha', state_changed_seq: 10 },
    { task_id: 't2', group_id: 'g2', title: 'Beta · two', project_label: 'Beta', state_changed_seq: 20 },
    { task_id: 't3', group_id: 'g-old', title: 'Alpha · legacy', project_label: 'Alpha', state_changed_seq: 30 },
    { task_id: 't4', group_id: 'g-other', title: 'Gamma · old', project_label: 'Gamma', state_changed_seq: 5 },
  ];
  const merged = mergePlatformProjects(platformRows, tasks);
  const alpha = merged.find((item) => item.project_id === 'p1');
  const beta = merged.find((item) => item.project_id === 'p2');
  const gamma = merged.find((item) => item.source === 'legacy');
  assert.deepEqual(alpha.taskIds, ['t1', 't3']);
  assert.equal(alpha.count, 2);
  assert.deepEqual(beta.taskIds, ['t2']);
  assert.deepEqual(gamma.taskIds, ['t4']);
  assert.equal(merged.filter((item) => item.project_id === 'p1').length, 1);
});

test('mergePlatformProjects does not merge duplicate-name legacy tasks into any platform project', () => {
  const merged = mergePlatformProjects(
    [
      { project_id: 'p1', name: 'Dup', group_ids: ['g1'] },
      { project_id: 'p2', name: 'Dup', group_ids: ['g2'] },
      { project_id: 'p3', name: 'Trashed', trashed_at: '2026-01-01', group_ids: ['g3'] },
    ],
    [
      { task_id: 't1', group_id: 'g1', project_label: 'Dup', state_changed_seq: 1 },
      { task_id: 't2', group_id: 'g2', project_label: 'Dup', state_changed_seq: 2 },
      { task_id: 't3', group_id: 'g-old', project_label: 'Dup', state_changed_seq: 3 },
    ],
  );
  assert.equal(merged.length, 2, 'no ambiguous legacy entry or trashed project is added');
  assert.deepEqual(merged.find((item) => item.project_id === 'p1').taskIds, ['t1']);
  assert.deepEqual(merged.find((item) => item.project_id === 'p2').taskIds, ['t2']);
  assert.ok(merged.every((item) => item.source === 'platform'));
});

test('platformProjectsFrom keeps label/title grouping and project labels disambiguate duplicates', () => {
  const legacy = platformProjectsFrom([
    { task_id: 'a', title: 'NoLabel · title fallback', state_changed_seq: 2 },
    { task_id: 'b', project_label: 'Explicit', title: 'ignored', state_changed_seq: 3 },
  ]);
  assert.deepEqual(legacy.map((item) => item.name), ['Explicit', 'NoLabel']);
  const projects = [
    { project_id: 'proj-6cddd25236da', name: '同名' },
    { project_id: 'proj-6b451ef53942', name: '同名' },
    { project_id: 'proj-unique000001', name: '唯一' },
  ];
  const counts = duplicateNameCounts(projects);
  assert.equal(projectLabelWithId(projects[0], counts), '同名（5236da）');
  assert.equal(projectLabelWithId(projects[1], counts), '同名（f53942）');
  assert.equal(projectLabelWithId(projects[2], counts), '唯一');
  const local = [{ id: 'platform-001', name: '本地同名' }, { id: 'platform-002', name: '本地同名' }];
  const localCounts = duplicateNameCounts(local);
  assert.notEqual(
    projectLabelWithId(local[0], localCounts),
    projectLabelWithId(local[1], localCounts),
  );
});

test('visiblePlatformProjects hides linked local records by platform id and unique legacy names only', () => {
  const platforms = [
    { project_id: 'p1', name: 'Alpha' },
    { project_id: 'p2', name: 'Beta' },
    { project_id: 'p3', name: '同名' },
    { project_id: 'p4', name: '同名' },
  ];
  const linked = visiblePlatformProjects(platforms, [
    { id: 'local-1', name: '改过名的 Alpha', platformProjectId: 'p1' },
  ]);
  assert.deepEqual(linked.map((p) => p.project_id), ['p2', 'p3', 'p4'], 'id match hides even after local rename');

  const legacy = visiblePlatformProjects(platforms, [{ id: 'local-2', name: 'Beta' }]);
  assert.deepEqual(legacy.map((p) => p.project_id), ['p1', 'p3', 'p4'], 'unique legacy name hides its platform duplicate');

  const ambiguous = visiblePlatformProjects(platforms, [
    { id: 'local-3', name: '同名' },
  ]);
  assert.deepEqual(
    ambiguous.map((p) => p.project_id),
    ['p1', 'p2', 'p3', 'p4'],
    'two same-name platform projects are not hidden by an ambiguous legacy local record',
  );

  const linkedSameName = visiblePlatformProjects(platforms, [
    { id: 'local-4', name: 'Beta', platformProjectId: 'p2' },
  ]);
  assert.deepEqual(
    linkedSameName.map((p) => p.project_id),
    ['p1', 'p3', 'p4'],
    'a local record linked to another platform id must not hide a same-name platform project',
  );

  const duplicateLegacy = visiblePlatformProjects(platforms, [
    { id: 'local-5', name: 'Beta' },
    { id: 'local-6', name: 'Beta' },
  ]);
  assert.deepEqual(
    duplicateLegacy.map((p) => p.project_id),
    ['p1', 'p2', 'p3', 'p4'],
    'ambiguous duplicate legacy records keep the platform entry visible',
  );
});

test('platformProjectMembership splits active/trashed and rejects malformed lists', () => {
  const membership = platformProjectMembership([
    { project_id: 'p1', name: 'Alpha' },
    { project_id: 'p2', name: 'Beta', trashed_at: '2026-12-27T00:00:00Z' },
  ]);
  assert.deepEqual([...membership.active], ['p1']);
  assert.deepEqual([...membership.trashed], ['p2']);
  assert.deepEqual([...platformProjectMembership([]).active], []);
  for (const malformed of [
    null,
    undefined,
    {},
    'not-a-list',
    42,
    [null],
    [{}],
    [{ project_id: '   ' }],
    [{ project_id: 'p1' }, 'not-a-row'],
  ]) {
    assert.equal(
      platformProjectMembership(malformed),
      null,
      `malformed platform list must be rejected: ${String(JSON.stringify(malformed))}`,
    );
  }
});

test('localProjectReconcileTargets picks only linked records outside active and labels trash vs missing', () => {
  const local = [
    { id: 'a', platformProjectId: 'p1' },
    { id: 'b', platformProjectId: 'p2' },
    { id: 'c', platformProjectId: 'p3' },
    { id: 'd', name: 'legacy' },
    { id: 'e', platformProjectId: '   ' },
    { id: 'f', name: 'relay', mode: 'relay' },
  ];
  const rows = [
    { project_id: 'p1' },
    { project_id: 'p2', trashed_at: '2026-12-27T00:00:00Z' },
  ];
  assert.deepEqual(localProjectReconcileTargets(local, rows), [
    { id: 'b', platformProjectId: 'p2', reason: 'trashed' },
    { id: 'c', platformProjectId: 'p3', reason: 'missing' },
  ]);
  assert.equal(localProjectReconcileTargets(local, null), null, 'malformed platform list is unknown, not empty');
  assert.deepEqual(localProjectReconcileTargets(null, rows), []);
});

test('reconcileLocalProjects keeps active + legacy records, removes trash/deleted links and preserves order', () => {
  const A = { id: 'a', name: 'A', platformProjectId: 'p1' };
  const B = { id: 'b', name: 'B', platformProjectId: 'p2' };
  const C = { id: 'c', name: 'C', platformProjectId: 'p3' };
  const D = { id: 'd', name: 'D' };
  const E = { id: 'e', name: 'E', platformProjectId: '' };
  const F = { id: 'f', name: 'F', mode: 'relay' };
  const local = [A, B, C, D, E, F];
  const rows = [
    { project_id: 'p1', name: 'A' },
    { project_id: 'p2', name: 'B', trashed_at: '2026-12-27T00:00:00Z' },
    { project_id: 'p9', name: 'Other' },
  ];
  const result = reconcileLocalProjects(local, rows, { activeId: 'a' });
  assert.equal(result.valid, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.projects.map((project) => project.id), ['a', 'd', 'e', 'f']);
  assert.deepEqual(result.projects.map((project) => project.name), ['A', 'D', 'E', 'F']);
  assert.deepEqual(result.removed, [B, C]);
  assert.deepEqual(result.removedIds, ['b', 'c']);
  assert.equal(result.activeId, 'a', 'active project that stays keeps its selection');
  assert.equal(local.length, 6, 'input array is not mutated');

  assert.equal(reconcileLocalProjects(local, rows, { activeId: 'b' }).activeId, null, 'removed trashed activeId is cleared');
  assert.equal(reconcileLocalProjects(local, rows, { activeId: 'c' }).activeId, null, 'removed deleted activeId is cleared');
  assert.equal(reconcileLocalProjects(local, rows, { activeId: 'd' }).activeId, 'd', 'legacy active project is kept');

  const allRows = [
    { project_id: 'p1', name: 'A' },
    { project_id: 'p2', name: 'B' },
    { project_id: 'p3', name: 'C' },
    { project_id: 'p9', name: 'Other' },
  ];
  const unchanged = reconcileLocalProjects(local, allRows, { activeId: 'a' });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.projects.map((project) => project.id), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(unchanged.removedIds, []);
  assert.equal(unchanged.activeId, 'a');
});

test('reconcileLocalProjects candidate snapshot protects newly created and re-linked records during confirmation', () => {
  const candidates = [
    { id: 'relinked', platformProjectId: 'p-old' },
    { id: 'recreated', platformProjectId: 'p-new' },
    { id: 'still-missing', platformProjectId: 'p-gone' },
    { id: 'now-active', platformProjectId: 'p-active' },
    { id: 'removed-manually', platformProjectId: 'p-x' },
  ];
  const local = [
    { id: 'relinked', platformProjectId: 'p-other' },
    { id: 'recreated', platformProjectId: 'p-gone' },
    { id: 'new-record', platformProjectId: 'p-created-during-confirm' },
    { id: 'still-missing', platformProjectId: 'p-gone' },
    { id: 'now-active', platformProjectId: 'p-active' },
    { id: 'legacy' },
  ];
  const result = reconcileLocalProjects(local, [{ project_id: 'p-active' }], {
    activeId: 'still-missing',
    candidates,
  });
  assert.deepEqual(result.removedIds, ['still-missing']);
  assert.deepEqual(
    result.projects.map((project) => project.id),
    ['relinked', 'recreated', 'new-record', 'now-active', 'legacy'],
  );
  assert.equal(result.activeId, null);

  const emptySnapshot = reconcileLocalProjects(local, [], { activeId: 'legacy', candidates: [] });
  assert.deepEqual(emptySnapshot.removedIds, [], 'empty snapshot never removes anything');
  assert.equal(emptySnapshot.changed, false);
});

test('reconcileLocalProjects is conservative on malformed or empty inputs', () => {
  const local = [
    { id: 'a', platformProjectId: 'p1' },
    { id: 'b', platformProjectId: 'p2' },
    { id: 'd', name: 'legacy' },
  ];
  for (const malformed of [
    null,
    undefined,
    {},
    'not-a-list',
    42,
    [null],
    [{}],
    [{ project_id: 'p1' }, 'not-a-row'],
    [{ project_id: '' }],
  ]) {
    const result = reconcileLocalProjects(local, malformed, { activeId: 'a' });
    assert.equal(result.valid, false, `malformed platform input rejected: ${String(JSON.stringify(malformed))}`);
    assert.equal(result.changed, false);
    assert.deepEqual(result.projects, local);
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.removedIds, []);
    assert.equal(result.activeId, 'a');
  }

  const fromNull = reconcileLocalProjects(null, [], { activeId: null });
  assert.equal(fromNull.valid, true);
  assert.deepEqual(fromNull.projects, []);
  assert.equal(fromNull.activeId, null, 'dropping an activeId that no longer exists in an empty list is safe');

  const blank = reconcileLocalProjects(
    [{ id: 'x', platformProjectId: '   ' }, { id: 'y' }, { id: 'z', platformProjectId: 'p3' }],
    [],
    { activeId: 'z' },
  );
  assert.deepEqual(blank.projects.map((project) => project.id), ['x', 'y'], 'blank/missing platformProjectId is never reconciled away');
  assert.deepEqual(blank.removedIds, ['z']);
  assert.equal(blank.activeId, null);

  const explicitEmpty = reconcileLocalProjects(local, [], { activeId: 'a' });
  assert.equal(explicitEmpty.valid, true, 'an explicit empty platform list is authoritative after confirmation');
  assert.deepEqual(explicitEmpty.projects.map((project) => project.id), ['d']);
  assert.deepEqual(explicitEmpty.removedIds, ['a', 'b']);
  assert.equal(explicitEmpty.activeId, null);
});
