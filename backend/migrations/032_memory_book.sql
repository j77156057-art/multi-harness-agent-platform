-- 记忆书：平台替每个 Harness 保存它自己的任务清单，跨会话压缩不丢。
--
-- 为什么平台记而不是让模型记：会话一长，上下文被压缩，之前立下的清单就没了；
-- 模型下一轮问「我还剩什么」只能靠猜。平台有完整的任务与消息历史，真正缺的是
-- 「这个窗口自己列的、带状态的待办」这一层 —— 本表就是它。
--
-- 三张表分工：
--   memory_books        一个 (群, 窗口) 一本账，跨 attempt 累积（不按 attempt 分段，
--                       否则每次重开窗口又断片，正是要解决的问题）。
--   memory_book_items   条目主表：seq 只增不复用；status 五档；partial/dropped
--                       必须有 reason（DB 层 CHECK，不靠调用方自觉）。
--   memory_book_events  只追加的变更史：建条目、改状态都留一行，谁改的、从什么改到
--                       什么、为什么。条目本身不删（删了等于又丢记忆）。
--
-- 隔离：project_id 冗余存一份，读取一律按 (group_id, harness_id) 过滤；跨项目
-- 天然读不到（群属于项目）。scope 唯一索引保证一个窗口在一个群里只有一本账。

CREATE TABLE memory_books (
    book_id     TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL,
    group_id    TEXT NOT NULL,
    harness_id  TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_memory_books_scope ON memory_books(group_id, harness_id);

CREATE TABLE memory_book_items (
    item_id     TEXT PRIMARY KEY,
    book_id     TEXT NOT NULL REFERENCES memory_books(book_id),
    seq         INTEGER NOT NULL,
    title       TEXT NOT NULL CHECK (length(trim(title)) > 0),
    status      TEXT NOT NULL CHECK (
                    status IN ('todo', 'doing', 'done', 'partial', 'dropped')
                ),
    reason      TEXT,
    task_id     TEXT,
    source      TEXT NOT NULL CHECK (source IN ('harness', 'platform', 'human')),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    -- 「完成部分」与「放弃」必须写清为什么：没有原因的状态等于把问题藏起来。
    CHECK (
        status NOT IN ('partial', 'dropped')
        OR (reason IS NOT NULL AND length(trim(reason)) > 0)
    )
);

CREATE UNIQUE INDEX idx_memory_book_items_seq ON memory_book_items(book_id, seq);
CREATE INDEX idx_memory_book_items_status ON memory_book_items(book_id, status);

CREATE TABLE memory_book_events (
    event_id    TEXT PRIMARY KEY,
    book_id     TEXT NOT NULL REFERENCES memory_books(book_id),
    item_id     TEXT,
    kind        TEXT NOT NULL CHECK (kind IN ('create', 'status', 'note')),
    from_status TEXT,
    to_status   TEXT,
    reason      TEXT,
    actor       TEXT NOT NULL,
    at          TEXT NOT NULL
);

CREATE INDEX idx_memory_book_events_book ON memory_book_events(book_id, at);
