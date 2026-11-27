"""一个 attempt 在同一时刻只能有一份 active 工作树（031 迁移）。

为什么需要数据库层的兜底：provision 已经在 ``BEGIN IMMEDIATE`` 里串行、
``_create`` 也会在目录已存在时报错，两者都对；但逻辑一旦分叉（回收后重新
provision、老代码重放、手工脚本），没有任何东西阻止两条 active 指向同一个
attempt —— 那时两个窗口会共写一棵树，正是 R10 §14 禁止的情形。

测试刻意关掉外键：这里验的是唯一索引本身，task / attempt 的引用完整性由
别的用例覆盖，造那些行只会让断言绕远路。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from app.db.connection import Database
from app.db.migrations import apply_migrations

_COLUMNS = (
    "workspace_id, task_id, attempt_id, branch, path, status, created_at"
)


def _fresh_db(tmp_path: Path) -> sqlite3.Connection:
    db = Database(tmp_path / "state.db")
    with db.connect() as conn:
        apply_migrations(conn)
        conn.commit()
        conn.execute("PRAGMA foreign_keys = OFF")
    conn = sqlite3.connect(tmp_path / "state.db")
    return conn


def _insert(conn: sqlite3.Connection, **over: str) -> None:
    values = {
        "workspace_id": "ws-1",
        "task_id": "T-1",
        "attempt_id": "T-1.a1",
        "branch": "agent/g/h/T-1/T-1.a1",
        "path": "wt/g/aaaa",
        "status": "active",
        "created_at": "2026-11-28T00:00:00Z",
    }
    values.update(over)
    conn.execute(
        f"INSERT INTO workspaces ({_COLUMNS}) VALUES (?,?,?,?,?,?,?)",  # noqa: S608
        tuple(values[k.strip()] for k in _COLUMNS.split(",")),
    )


def test_second_active_row_for_the_same_attempt_is_rejected(tmp_path):
    conn = _fresh_db(tmp_path)
    try:
        _insert(conn)
        with pytest.raises(sqlite3.IntegrityError) as excinfo:
            _insert(conn, workspace_id="ws-2", path="wt/g/bbbb")
        assert "workspaces.attempt_id" in str(excinfo.value)
    finally:
        conn.rollback()
        conn.close()


def test_second_active_row_for_the_same_path_is_rejected(tmp_path):
    conn = _fresh_db(tmp_path)
    try:
        _insert(conn)
        with pytest.raises(sqlite3.IntegrityError) as excinfo:
            _insert(conn, workspace_id="ws-2", attempt_id="T-2.a1")
        assert "workspaces.path" in str(excinfo.value)
    finally:
        conn.rollback()
        conn.close()


def test_archived_rows_may_repeat_for_one_attempt(tmp_path):
    """回收与重新 provision 会留下多条归档记录，它们不该被索引挡住。"""
    conn = _fresh_db(tmp_path)
    try:
        _insert(conn, workspace_id="ws-1", status="archived")
        _insert(conn, workspace_id="ws-2", status="archived")
        _insert(conn, workspace_id="ws-3", status="active")
        rows = conn.execute(
            "SELECT count(*) FROM workspaces WHERE attempt_id = 'T-1.a1'"
        ).fetchone()[0]
        assert rows == 3
        conn.rollback()
    finally:
        conn.close()
