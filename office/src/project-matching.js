// 项目大厅的纯数据处理：平台项目、旧任务归堆与本地记录的匹配。
// 放在独立模块里，便于在不依赖 DOM 的 Node 测试中直接验证同名项目边界。
import { isAdministratorHarness, isPlatformAssistantHarness } from './harness-roles.js';

/**
 * 平台上已有的项目：先读平台单独给的 `project_label`，读不到才回退到标题前缀。
 *
 * 以前归属只靠标题前缀「项目名 · 」，因为任务行上没有项目字段 —— 而那意味着
 * 平台为了自己分堆在改人写的标题。现在归属有自己的字段；老的活还带着前缀，
 * 所以两种都认，否则升级后旧任务会在大厅里突然"不属于任何项目"。
 */
export function platformProjectsFrom(tasks) {
  const groups = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task) continue;
    const label = typeof task.project_label === 'string' ? task.project_label.trim() : '';
    const title = typeof task.title === 'string' ? task.title : '';
    const cut = title.indexOf(' · ');
    const name = label || (cut > 0 ? title.slice(0, cut).trim() : '');
    if (!name) continue;
    if (!groups.has(name)) groups.set(name, { name, taskIds: [], count: 0, latest: 0 });
    const group = groups.get(name);
    group.count += 1;
    if (task.task_id) group.taskIds.push(String(task.task_id));
    group.latest = Math.max(group.latest, Number(task.state_changed_seq || 0));
  }
  return [...groups.values()].sort((a, b) => b.latest - a.latest);
}

/**
 * 选一个本地记录来承载平台项目。
 *
 * 平台项目有 `project_id` 时，优先按 `platformProjectId` 精确匹配；只有**没有**
 * 平台 ID 的旧本地记录才允许按名称回退。否则两个同名平台项目会互相覆盖，
 * 看起来像切换了项目，实际把前一个入口的 id/taskIds 改掉了。
 */
export function findLocalProjectForPlatform(localProjects, platformProject) {
  const list = Array.isArray(localProjects) ? localProjects : [];
  const platformId = String(platformProject?.project_id || '').trim();
  if (platformId) {
    const exact = list.find(
      (item) => item && String(item.platformProjectId || '').trim() === platformId,
    );
    if (exact) return exact;
  }
  const name = String(platformProject?.name || '').trim();
  if (!name) return null;
  return list.find(
    (item) =>
      item &&
      !String(item.platformProjectId || '').trim() &&
      String(item.name || '').trim() === name,
  ) || null;
}

/**
 * 本项目要落到本地的成员。平台返回了 `members` 数组（含空数组）就以它为准；
 * 只有字段缺失/不是数组（旧接口）时才回退调用方给的 `fallback`。
 */
export function resolvePlatformMembers(project, adminIdentity = null, fallback = []) {
  const source = Array.isArray(project?.members) ? project.members : fallback;
  return (Array.isArray(source) ? source : [])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean)
    .filter(
      (id) =>
        !isAdministratorHarness({ harness_id: id }, adminIdentity) &&
        !isPlatformAssistantHarness({ harness_id: id }),
    );
}

/**
 * 把一个平台项目合成本地项目要更新的字段。
 *
 * `members` 由 `resolvePlatformMembers` 决定（空数组也覆盖）；`taskIds` 只取这个
 * 平台项目自己的任务，绝不和旧本地记录里的 taskIds 做并集。
 */
export function localProjectPatchFromPlatform(project, adminIdentity = null, fallback = []) {
  return {
    ...(project?.project_id ? { platformProjectId: String(project.project_id) } : {}),
    ...(project?.group_id ? { platformGroupId: String(project.group_id) } : {}),
    members: resolvePlatformMembers(project, adminIdentity, fallback),
    taskIds: [...new Set((project?.taskIds || []).map((id) => String(id)).filter(Boolean))],
    phase: 'scene',
  };
}

/** 同名项目的出现次数（名称已 trim；空名称不计）。 */
/**
 * 大厅「平台上已有的项目」实际要列出的行：已经在本机历史里的平台项目不再重复出现。
 *
 * 精确规则：
 *  · 本地记录带 `platformProjectId`：按 id 一一对应，改名后也认得出来；
 *  · 本地旧记录没有平台 id：只在平台名称唯一、且本地同名记录也唯一时按名称去重；
 *    （两个同名平台项目共用一个本地旧记录时，无法判断它属于哪一个，宁可两边都留着，
 *      也不能把两个真实项目一起藏掉。）
 */
export function visiblePlatformProjects(platformProjects, localProjects) {
  const platforms = Array.isArray(platformProjects) ? platformProjects : [];
  const locals = Array.isArray(localProjects) ? localProjects : [];
  const linkedIds = new Set(
    locals
      .map((item) => String(item?.platformProjectId || '').trim())
      .filter(Boolean),
  );
  const legacyLocals = locals.filter((item) => !String(item?.platformProjectId || '').trim());
  const platformNames = duplicateNameCounts(platforms);
  const legacyNames = duplicateNameCounts(legacyLocals);
  return platforms.filter((project) => {
    if (!project) return false;
    const platformId = String(project.project_id || '').trim();
    if (platformId && linkedIds.has(platformId)) return false;
    const name = String(project.name || '').trim();
    if (!name || (platformNames.get(name) || 0) > 1) return true;
    if ((legacyNames.get(name) || 0) !== 1) return true;
    return !findLocalProjectForPlatform(legacyLocals, project);
  });
}

/** 同名项目的出现次数（名称已 trim；空名称不计）。 */
export function duplicateNameCounts(items) {
  const counts = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const name = String(item?.name || '').trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

/** 重名时在大厅显示可区分的尾号；唯一名称保持原名。 */
export function projectLabelWithId(project, nameCounts) {
  const name = String(project?.name || '');
  if (!(nameCounts instanceof Map) || (nameCounts.get(name.trim()) || 0) <= 1) return name;
  const id = String(
    project?.platformProjectId || project?.project_id || project?.group_id || project?.id || '',
  ).trim();
  if (!id) return name;
  const tail = id.length > 8 ? id.slice(-6) : id;
  return `${name}（${tail}）`;
}

/**
 * 大厅的项目列表 = 平台的 `/projects`（事实源）+ 本群任务的计数。
 *
 * 以前只从 `/tasks` 的 `project_label`/标题前缀归堆：零任务的项目在平台
 * 上存在却在大厅里看不见，换浏览器/清缓存就"丢了"；成员也只能从任务里推。
 * 现在平台项目优先（带 project_id / group_id / 持久化 members），任务只补
 * 计数与 taskIds；平台还没建项目的老任务仍按标签归堆保留，升级不丢旧入口。
 * legacy 归堆只在平台侧名称唯一时才合并；同名平台项目不得合并任务。
 */
export function mergePlatformProjects(platformRows, tasks) {
  const taskList = Array.isArray(tasks) ? tasks : [];
  const result = [];
  for (const row of Array.isArray(platformRows) ? platformRows : []) {
    if (!row || row.trashed_at) continue;
    const groupIds = Array.isArray(row.group_ids)
      ? row.group_ids.map((id) => String(id)).filter(Boolean)
      : row.group_id ? [String(row.group_id)] : [];
    const info = {
      project_id: String(row.project_id || ''),
      group_id: row.group_id ? String(row.group_id) : (groupIds[0] || ''),
      group_ids: groupIds,
      name: String(row.name || row.project_id || '').trim(),
      members: Array.isArray(row.members) ? row.members.map((id) => String(id)).filter(Boolean) : [],
      taskIds: [],
      count: 0,
      latest: 0,
      source: 'platform',
    };
    if (!info.name) continue;
    result.push(info);
  }
  for (const info of result) {
    const ownTasks = taskList.filter((task) => info.group_ids.includes(String(task?.group_id || '')));
    info.taskIds = ownTasks.map((task) => task.task_id).filter(Boolean);
    info.count = ownTasks.length;
    info.latest = ownTasks.reduce(
      (best, task) => Math.max(best, Number(task.state_changed_seq || 0)),
      0,
    );
  }
  const nameCounts = duplicateNameCounts(result);
  const byName = new Map(
    result
      .filter((item) => nameCounts.get(item.name) === 1)
      .map((item) => [item.name, item]),
  );
  for (const legacy of platformProjectsFrom(taskList)) {
    const platformCount = nameCounts.get(legacy.name) || 0;
    // 平台侧同名项目不止一个时，legacy 任务归属不明：既不并入任何一个，
    // 也不另造一个没有平台 ID、无法区分也无法切群的歧义入口。
    if (platformCount > 1) continue;
    const sameName = byName.get(legacy.name);
    if (platformCount === 1 && sameName) {
      const mergedIds = [...new Set([...(sameName.taskIds || []), ...(legacy.taskIds || [])])];
      sameName.taskIds = mergedIds;
      sameName.count = mergedIds.length;
      sameName.latest = Math.max(Number(sameName.latest || 0), Number(legacy.latest || 0));
      continue;
    }
    result.push({
      project_id: '',
      group_id: '',
      group_ids: [],
      name: legacy.name,
      members: [],
      taskIds: legacy.taskIds || [],
      count: legacy.count || 0,
      latest: legacy.latest || 0,
      source: 'legacy',
    });
  }
  return result.sort((a, b) => Number(b.latest || 0) - Number(a.latest || 0));
}

/**
 * 平台项目集合（active + trashed）：本地历史对账的唯一依据。
 *
 * 只有明确的数组才能用于对账；不是数组、或含有认不出的行（非对象、没有非空
 * `project_id`）时返回 null。调用方据此**保守地不做任何移除**——把畸形响应当成
 * “平台没有项目”会误删本地入口。空数组是合法且明确的事实（平台当前没有项目）。
 */
export function platformProjectMembership(platformProjects) {
  if (!Array.isArray(platformProjects)) return null;
  const active = new Set();
  const trashed = new Set();
  for (const row of platformProjects) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const id = String(row.project_id ?? '').trim();
    if (!id) return null;
    if (row.trashed_at) trashed.add(id);
    else active.add(id);
  }
  return { active, trashed };
}

/**
 * 按平台列表算出本地历史里需要移除的候选（快照）。
 *
 * 只处理带非空 `platformProjectId` 的本地记录：无平台 ID 的旧记录、本地项目与
 * 仓库转接项目永不因为平台对账被删。平台项目在回收站（trashed）或彻底不存在
 * （missing）都算候选；active 里的保留。平台列表畸形时返回 null（未知，不是空）。
 */
export function localProjectReconcileTargets(localProjects, platformProjects) {
  const membership = platformProjectMembership(platformProjects);
  if (!membership) return null;
  if (!Array.isArray(localProjects)) return [];
  const targets = [];
  for (const project of localProjects) {
    if (!project || typeof project !== 'object') continue;
    const id = typeof project.id === 'string' ? project.id : '';
    const platformProjectId = String(project.platformProjectId ?? '').trim();
    if (!id || !platformProjectId) continue;
    if (membership.active.has(platformProjectId)) continue;
    targets.push({
      id,
      platformProjectId,
      reason: membership.trashed.has(platformProjectId) ? 'trashed' : 'missing',
    });
  }
  return targets;
}

/**
 * 用平台明确返回的 active + trashed 列表对账本地历史。
 *
 * 规则：
 *  · `platformProjectId` 在 active 中 → 保留；只在 trashed 中或彻底不在 → 移除；
 *  · 没有非空 `platformProjectId` 的本地记录/旧记录/转接项目 → 永远保留；
 *  · 传入 `candidates`（确认前的候选快照）时，只移除当前仍然 `id` 与
 *    `platformProjectId` 都与快照一致、且在新列表里仍不在 active 的记录：确认期间
 *    新建或重新关联的记录不删；
 *  · 被移除的记录若包含 `activeId`，把 `activeId` 清成 null；其余记录保持原顺序；
 *  · 平台列表畸形（`platformProjectMembership` 为 null）时原样保留全部记录并返回
 *    `valid: false`。
 */
export function reconcileLocalProjects(localProjects, platformProjects, options = {}) {
  const list = Array.isArray(localProjects) ? localProjects : [];
  const previousActiveId = options && options.activeId !== undefined ? options.activeId : null;
  const membership = platformProjectMembership(platformProjects);
  if (!membership) {
    return {
      projects: [...list],
      removed: [],
      removedIds: [],
      activeId: previousActiveId ?? null,
      changed: false,
      valid: false,
    };
  }
  let candidates = null;
  if (options && Array.isArray(options.candidates)) {
    candidates = new Set();
    for (const item of options.candidates) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id : '';
      const platformProjectId = String(item.platformProjectId ?? '').trim();
      if (!id || !platformProjectId) continue;
      candidates.add(`${id}\u0000${platformProjectId}`);
    }
  }
  const remaining = [];
  const removed = [];
  for (const project of list) {
    if (!project || typeof project !== 'object') {
      remaining.push(project);
      continue;
    }
    const id = typeof project.id === 'string' ? project.id : '';
    const platformProjectId = String(project.platformProjectId ?? '').trim();
    let shouldRemove = false;
    if (id && platformProjectId && !membership.active.has(platformProjectId)) {
      shouldRemove = candidates ? candidates.has(`${id}\u0000${platformProjectId}`) : true;
    }
    if (shouldRemove) removed.push(project);
    else remaining.push(project);
  }
  const removedIds = removed.map((project) => project.id);
  const activeCleared = previousActiveId != null && removedIds.includes(String(previousActiveId));
  return {
    projects: remaining,
    removed,
    removedIds,
    activeId: activeCleared ? null : (previousActiveId ?? null),
    changed: removed.length > 0 || activeCleared,
    valid: true,
  };
}
