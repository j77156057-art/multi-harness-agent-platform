-- 补回 reviewer 成员：034 的注释把 reviewer 算进「这个项目有哪些窗口」，但回填 SQL
-- 只覆盖了 owner / assigned_to / assigned_harness_ids_json / attempt.owner。
--
-- 只补登记表里仍在册的 harness：reviewer_harness_id 可能是人类、外部身份或已经
-- 删除的窗口，不是所有字符串都该成为持久化成员。034 已应用的库不改 034（校验和
-- 会变），这里只做幂等的 INSERT OR IGNORE。

INSERT OR IGNORE INTO group_members(group_id, harness_id, role, added_at, added_by)
SELECT DISTINCT t.group_id, r.reviewer_harness_id, 'member',
       strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), 'migration'
FROM reviews r
JOIN tasks t ON t.task_id = r.task_id
JOIN harnesses h ON h.harness_id = r.reviewer_harness_id
WHERE h.removed_at IS NULL
  AND r.reviewer_harness_id IS NOT NULL
  AND trim(r.reviewer_harness_id) <> '';
