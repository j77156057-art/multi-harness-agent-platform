import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  duplicateNameCounts,
  findLocalProjectForPlatform,
  localProjectPatchFromPlatform,
  mergePlatformProjects,
  platformProjectsFrom,
  projectLabelWithId,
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
