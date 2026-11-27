-- 并发兜底：同一 attempt、同一目录，在同一时刻只能有一份 active 工作树。
--
-- 背景（2026-11-28 并发排查）：workspaces 表只有 PRIMARY KEY，attempt_id 与
-- path 都没有唯一约束。现有防线有两道，但都不是数据库层的：
--   * provision 的"查有没有 active → 没有就分配"整段在 BEGIN IMMEDIATE
--     事务内（串行），第二个进程读到的已经是第一个提交后的状态；
--   * _create 遇到目录已存在会抛错，不会复用或删除别人的树。
-- 两道都对，可一旦逻辑出现分叉（回收后重新 provision、手工脚本插记录、
-- 老版本代码重放），数据库不会拒绝 —— 两条 active 指向同一 attempt 时，
-- 两个窗口会共写一棵树，而那正是 R10 §14 要禁止的事。
--
-- 历史数据里已经见过一条 attempt 出现两条 archived 记录（不巧没同时 active），
-- 说明"多写一次"在现实中发生过。
--
-- 为什么带 WHERE status = 'active'：
--   * 归档/回收的记录本来就允许多条 —— 一个 attempt 可能被反复 provision
--     与回收，它们不构成共写风险；
--   * 目录在回收后会被空出来给别的 attempt 复用，path 全局唯一会误伤。
--
-- 前置核验（2026-11-28 本机 state.db，505 条 workspaces / 3 条 active）：
--   attempt_id 冲突组 0、path 冲突组 0 —— 加索引不会让迁移失败。

CREATE UNIQUE INDEX idx_workspaces_active_attempt
  ON workspaces(attempt_id) WHERE status = 'active';

CREATE UNIQUE INDEX idx_workspaces_active_path
  ON workspaces(path) WHERE status = 'active';
