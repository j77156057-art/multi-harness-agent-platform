"""``BEGIN IMMEDIATE`` 的重试：并发首开 WAL 时的那一次 SQLITE_READONLY。

要钉住的东西：

* 只重试**一次性竞态**那一小类错误码（READONLY / BUSY / LOCKED / IOERR 的 SHM
  族）—— 真只读的盘、坏掉的库不能被"重试"掩盖成偶发；
* 重开连接就能过：坏的是**那个连接**的 shm 视图，不是数据；
* 重试用尽仍把原错误抛出去，不无限等。
"""

from __future__ import annotations

import sqlite3

import pytest

import app.db.connection as connection_module
from app.db.connection import Database, _retryable_begin_error


def _operational_error(code: int) -> sqlite3.OperationalError:
    exc = sqlite3.OperationalError("simulated")
    exc.sqlite_errorcode = code
    exc.sqlite_errorname = f"CODE_{code}"
    return exc


@pytest.mark.parametrize(
    "code",
    [
        8,  # SQLITE_READONLY —— 并发首开 WAL 时实测到的那一个
        5,  # SQLITE_BUSY
        6,  # SQLITE_LOCKED
        (18 << 8) | 10,  # SQLITE_IOERR_SHMOPEN
        (21 << 8) | 10,  # SQLITE_IOERR_SHMMAP
    ],
)
def test_transient_codes_are_retryable(code):
    assert _retryable_begin_error(_operational_error(code))


@pytest.mark.parametrize(
    "code",
    [
        10,  # SQLITE_IOERR（不是 SHM 那一族：磁盘问题不该重试）
        11,  # SQLITE_CORRUPT
        26,  # SQLITE_NOTADB
        19,  # SQLITE_CONSTRAINT
    ],
)
def test_real_failures_are_not_retried(code):
    assert not _retryable_begin_error(_operational_error(code))


def _flaky_open(monkeypatch, *, readonly_times: int):
    """前 ``readonly_times`` 次打开连接返回**只读连接**，之后返回正常连接。

    只读用 ``PRAGMA query_only=ON`` 造，不是 ``mode=ro`` URI：后者在 Windows
    的路径写法下会被 SQLite 当成另一个文件名，BEGIN 照样能过（实测），造不出
    那个错误。``query_only`` 下的 ``BEGIN IMMEDIATE`` 正好是错误码 8 + 那句
    "attempt to write a readonly database"，与真机上抓到的一致。
    """
    original = Database._open_connection
    state = {"opened": 0}

    def open_connection(self):
        state["opened"] += 1
        conn = original(self)
        if state["opened"] <= readonly_times:
            conn.execute("PRAGMA query_only=ON")
        return conn

    monkeypatch.setattr(Database, "_open_connection", open_connection)
    # 真退避合计 1.4s：测试里不需要等，换成 0 只验次数与计数。
    monkeypatch.setattr(connection_module, "_BEGIN_BACKOFF_S", (0, 0, 0, 0))
    return state


def test_a_transient_readonly_connection_is_replaced_and_the_write_lands(tmp_path, monkeypatch):
    db = Database(tmp_path / "state.db")
    db.initialize()
    state = _flaky_open(monkeypatch, readonly_times=1)

    with db.transaction() as conn:
        conn.execute(
            "INSERT INTO projects(project_id, name, status, created_at)"
            " VALUES ('P-1', 'retry', 'active', '2026-11-28T00:00:00Z')"
        )

    assert state["opened"] == 2, "第一次是只读连接，重试时应重新开一个"
    rows = db.read("SELECT project_id FROM projects")
    assert [row["project_id"] for row in rows] == ["P-1"]


def test_retries_are_bounded_and_the_original_error_surfaces(tmp_path, monkeypatch):
    db = Database(tmp_path / "state.db")
    db.initialize()
    state = _flaky_open(monkeypatch, readonly_times=99)

    with pytest.raises(sqlite3.OperationalError) as excinfo, db.transaction() as conn:
        conn.execute("SELECT 1")

    assert "readonly" in str(excinfo.value)
    assert state["opened"] == 5, "重试用尽就停（_BEGIN_ATTEMPTS），不无限等"
    # 5 次尝试 = 1 次原始 + 4 次重开；计数记的是「重开」那四次。
    assert db.begin_retries == 4
    assert db.begin_retry_codes == {"SQLITE_READONLY": 4}


def test_the_retry_counter_counts_every_retry(tmp_path, monkeypatch):
    """计数按「重开一次」算：它是读数，不是错误数。"""
    db = Database(tmp_path / "state.db")
    db.initialize()
    assert db.begin_retries == 0

    _flaky_open(monkeypatch, readonly_times=2)

    with db.transaction() as conn:
        conn.execute("SELECT 1")
    assert db.begin_retries == 2
    assert sum(db.begin_retry_codes.values()) == db.begin_retries


def test_health_payload_surfaces_the_counter(tmp_path):
    """``/health`` 的正文里要能直接读到它（顶层的运行时读数，不是配置）。"""
    from app.api.app import health_payload

    db = Database(tmp_path / "state.db")
    db.initialize()
    payload = health_payload(db, version="test-1")

    assert payload["status"] == "ok"
    assert payload["version"] == "test-1"
    assert payload["begin_retries"] == 0
    assert payload["begin_retry_codes"] == {}
    assert "begin_retries" not in payload["config"]

    db.begin_retries = 7
    db.begin_retry_codes = {"SQLITE_READONLY": 5, "SQLITE_READONLY_RECOVERY": 2}
    fresh = health_payload(db, version="test-1")
    assert fresh["begin_retries"] == 7
    assert fresh["begin_retry_codes"] == {
        "SQLITE_READONLY": 5,
        "SQLITE_READONLY_RECOVERY": 2,
    }


def test_retries_are_bucketed_by_sqlite_error_name(tmp_path, monkeypatch):
    """总数看不出撞的是打开窗口还是 WAL 恢复；分桶能。"""
    db = Database(tmp_path / "state.db")
    db.initialize()

    _flaky_open(monkeypatch, readonly_times=3)
    with db.transaction() as conn:
        conn.execute("SELECT 1")

    assert db.begin_retries == 3
    assert db.begin_retry_codes == {"SQLITE_READONLY": 3}
    # 快照是副本：调用方改它不会影响内部记账。
    total, codes = db.retry_snapshot()
    codes["SQLITE_READONLY"] = 999
    assert total == 3 and db.begin_retry_codes == {"SQLITE_READONLY": 3}


# ------------------------------------------------- 第 5 项：阈值与告警


def test_every_successful_begin_is_counted_as_the_denominator(tmp_path):
    db = Database(tmp_path / "state.db")
    db.initialize()
    assert db.begin_begins == 0

    with db.transaction() as conn:
        conn.execute("SELECT 1")
    with db.transaction() as conn:
        conn.execute("SELECT 1")

    assert db.begin_begins == 2, "两次事务就是两个分母"
    health = db.retry_health()
    assert health["attempts"] == 2
    assert health["ratio"] == 0.0
    assert health["degraded"] is False


def test_a_small_sample_never_declares_degraded(tmp_path):
    """50 次事务里 10 次重试是 16.7%，但样本不够 —— 一上来就告警只会让人关掉告警。"""
    db = Database(tmp_path / "state.db")
    db.initialize()
    db.begin_begins = 50
    db.begin_retries = 10

    health = db.retry_health()

    assert health["ratio"] > 0.05
    assert health["degraded"] is False, "样本不足 100 次事务，不判"


def test_crossing_the_line_reports_degraded_without_breaking_the_probe(tmp_path):
    from app.api.app import health_payload

    db = Database(tmp_path / "state.db")
    db.initialize()
    db.begin_begins = 200
    db.begin_retries = 20  # 20 / 220 = 9.1%

    payload = health_payload(db, version="test-1")

    assert payload["status"] == "ok", "存活探针不因为一条重试率就翻成 503 语义"
    assert payload["begin_retries_degraded"] is True
    assert payload["begin_retry_ratio"] > 0.05
    assert len(payload["warnings"]) == 1
    assert payload["warnings"][0]["code"] == "db.begin_retry_ratio"
    assert "READONLY" in payload["warnings"][0]["message"]


def test_the_line_prints_once_and_rearms_after_recovering(tmp_path, capsys):
    db = Database(tmp_path / "state.db")
    db.initialize()
    db.begin_begins = 200
    db.begin_retries = 20

    db._note_retry(sqlite3.OperationalError("transient"))  # 21/221 = 9.5% → 越线
    first = capsys.readouterr().err
    assert "越过" in first and "告警线" in first, "越过线要在日志里说出来"

    db._note_retry(sqlite3.OperationalError("transient"))  # 仍然越线，但不再刷屏
    assert capsys.readouterr().err == ""

    # 回落后重置：下次再越线还能看见一行，而不是一辈子只报一次。
    db.begin_retries = 1
    assert db.retry_health()["degraded"] is False
    db.begin_retries = 20
    db._note_retry(sqlite3.OperationalError("transient"))
    assert "越过" in capsys.readouterr().err
