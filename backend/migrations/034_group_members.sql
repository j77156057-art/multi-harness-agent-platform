-- 持久化项目成员（按群存）：一个群属于一个项目，成员关系因此跟着项目走。
--
-- 为什么需要表：以前「这个项目有哪些窗口」是从本群任务历史（assigned / owner /
-- reviewer / attempt.owner）临时推出来的。任务一条都没有的空项目成员为 0；
-- 新建项目时勾的成员只存在浏览器 localStorage，换浏览器 / 清缓存就丢；没有
-- 任务历史的成员也没法表达。
--
-- 迁移时把现有任务里能推导出的成员一次性灌进来，升级后已有项目的成员列表
-- 不会突然变空。之后由显式的成员接口维护（建项目时写入、成员管理接口增删）。

CREATE TABLE IF NOT EXISTS group_members (
    group_id    TEXT NOT NULL REFERENCES groups(group_id),
    harness_id  TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
    added_at    TEXT NOT NULL,
    added_by    TEXT,
    PRIMARY KEY (group_id, harness_id)
);

CREATE INDEX IF NOT EXISTS idx_group_members_group ON group_members(group_id);

INSERT OR IGNORE INTO group_members(group_id, harness_id, role, added_at, added_by)
SELECT group_id, harness_id, 'member', strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), 'migration'
FROM (
    SELECT group_id, owner AS harness_id
      FROM tasks
     WHERE owner IS NOT NULL AND trim(owner) <> ''
    UNION
    SELECT group_id, assigned_to AS harness_id
      FROM tasks
     WHERE assigned_to IS NOT NULL AND trim(assigned_to) <> ''
    UNION
    SELECT t.group_id, json_each.value AS harness_id
      FROM tasks t, json_each(t.assigned_harness_ids_json)
     WHERE json_valid(t.assigned_harness_ids_json)
       AND json_each.value IS NOT NULL
       AND trim(json_each.value) <> ''
    UNION
    SELECT t.group_id, a.owner AS harness_id
      FROM task_attempts a JOIN tasks t ON t.task_id = a.task_id
     WHERE a.owner IS NOT NULL AND trim(a.owner) <> ''
);
