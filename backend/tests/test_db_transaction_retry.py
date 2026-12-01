"""``BEGIN IMMEDIATE`` 的重试：并发首开 WAL 时的那一次 SQLITE_READONLY。

要钉住的东西：

* 只重试**一次性竞态**那一小类错误码（READONLY / BUSY / LOCKED / IOERR 的 SHM
  族）—— 真只读的盘、坏掉的库不能被"重试"掩盖成偶发；
* 重开连接就能过：坏的是**那个连接**的 shm 视图，不是数据；
* 重试用尽仍把原错误抛出去，不无限等。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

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


# ---------------------------------------- keeper：别留"最后一个连接"


def test_the_wal_index_is_deleted_without_a_keeper(tmp_path):
    """先证明机制存在：没有常驻连接时，最后一个连接一关，-shm 就被删了。"""
    db = Database(tmp_path / "state.db")
    db.initialize()
    with db.transaction() as conn:
        conn.execute("CREATE TABLE t(x)")

    assert not Path(str(db.path) + "-shm").exists()


def test_a_keeper_keeps_the_wal_index_alive(tmp_path):
    """常驻连接在 → 不存在"最后一个连接" → 每轮开合的连接不必重建 shm。

    这是实测里 BEGIN 失败率 1.5% → 0% 的原因，不是"睡得更久"。
    """
    db = Database(tmp_path / "state.db")
    db.initialize()
    with db.transaction() as conn:
        conn.execute("CREATE TABLE t(x)")

    assert db.open_keeper() is True
    for _ in range(3):
        with db.transaction() as conn:
            conn.execute("INSERT INTO t(x) VALUES (1)")
        assert Path(str(db.path) + "-shm").exists(), "keeper 在，shm 不该被删"
    assert db.keeper_open is True
    assert db.retry_health()["keeper"] is True

    db.close_keeper()
    assert db.keeper_open is False
    assert not Path(str(db.path) + "-shm").exists(), "放掉之后又回到「最后一个连接」"


def test_open_and_close_keeper_are_idempotent(tmp_path):
    db = Database(tmp_path / "state.db")
    db.initialize()

    assert db.open_keeper() is True
    assert db.open_keeper() is False, "第二次不该再开一个"
    db.close_keeper()
    db.close_keeper()  # 再关一次不抛


def test_the_keeper_does_not_let_the_wal_grow_without_bound(tmp_path):
    """常驻连接不能把 WAL 顶成无限增长：autocheckpoint 仍要把它收回去。"""
    db = Database(tmp_path / "state.db")
    db.initialize()
    db.open_keeper()
    try:
        with db.transaction() as conn:
            conn.execute("CREATE TABLE t(x)")
        for _ in range(12):
            with db.transaction() as conn:
                conn.executemany("INSERT INTO t(x) VALUES (?)", [("y" * 500,) for _ in range(200)])
        wal = Path(str(db.path) + "-wal")
        assert wal.stat().st_size <= 8 * 1024 * 1024, "WAL 被压住了，没有无限增长"
    finally:
        db.close_keeper()


# ---------------------------------------- 失败按阶段分桶


def test_a_body_failure_is_counted_and_never_retried(tmp_path, capsys):
    """事务体内（语句阶段）失败：计数 + 打一行，**绝不重试**。

    重放整段事务可能重复写（事件流、预算记账都是 append），所以这里只能让它可见，
    不能让它"自动恢复"。这类失败一旦出现，重试预算再长也没用。
    """
    db = Database(tmp_path / "state.db")
    db.initialize()
    with db.transaction() as conn:
        conn.execute("CREATE TABLE t(x)")

    with pytest.raises(sqlite3.OperationalError) as excinfo, db.transaction() as conn:
        conn.execute("PRAGMA query_only=ON")
        conn.execute("INSERT INTO t(x) VALUES (1)")

    assert "readonly" in str(excinfo.value).lower()
    health = db.retry_health()
    assert health["body_errors"] == {"SQLITE_READONLY": 1}
    assert health["retries"] == 0, "事务体内失败不走 BEGIN 重试"
    assert health["exhausted"] == {}
    assert "事务体内失败" in capsys.readouterr().err


def test_the_body_failure_line_prints_once_per_stage_and_code(tmp_path, capsys):
    """同一个 (阶段, 错误码) 每进程只打一行 —— 真故障时不能把日志刷满。"""
    db = Database(tmp_path / "state.db")
    db.initialize()
    with db.transaction() as conn:
        conn.execute("CREATE TABLE t(x)")

    for _ in range(3):
        with pytest.raises(sqlite3.OperationalError), db.transaction() as conn:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("INSERT INTO t(x) VALUES (1)")

    assert capsys.readouterr().err.count("事务体内失败") == 1
    assert db.retry_health()["body_errors"] == {"SQLITE_READONLY": 3}


def test_exhaustion_is_counted_and_prints_the_timeline(tmp_path, monkeypatch, capsys):
    """重试用尽：单独计数 + 把 5 次尝试的时间线打出来。

    只有一句 readonly 的时候，永远分不清"窗口比预算长"和"别的东西在按住库"。
    """
    db = Database(tmp_path / "state.db")
    db.initialize()
    _flaky_open(monkeypatch, readonly_times=99)

    with pytest.raises(sqlite3.OperationalError), db.transaction() as conn:
        conn.execute("SELECT 1")

    health = db.retry_health()
    assert health["exhausted"] == {"SQLITE_READONLY": 1}
    assert health["retries"] == connection_module._BEGIN_ATTEMPTS - 1
    err = capsys.readouterr().err
    assert f"重试 {connection_module._BEGIN_ATTEMPTS} 次仍失败" in err
    assert "第1次" in err and f"第{connection_module._BEGIN_ATTEMPTS}次" in err


def test_health_payload_separates_the_two_failure_stages(tmp_path):
    """`/health` 要把"没兜住"和"不在 BEGIN 上"分开报，否则看数字只能猜。"""
    from app.api.app import health_payload

    db = Database(tmp_path / "state.db")
    db.initialize()

    payload = health_payload(db, version="t")
    assert payload["db_keeper"] is False
    assert payload["begin_exhausted"] == {}
    assert payload["db_body_errors"] == {}

    db.begin_exhausted["SQLITE_READONLY"] = 2
    db.body_errors["SQLITE_READONLY"] = 1
    payload = health_payload(db, version="t")

    codes = {warning["code"] for warning in payload["warnings"]}
    assert {"db.begin_exhausted", "db.body_error"} <= codes


def test_the_backend_lifespan_holds_a_keeper(tmp_path, monkeypatch):
    """真实启动路径要持住连接 —— 只在 ``Database`` 上做对、启动时没调，等于没修。"""
    from fastapi.testclient import TestClient

    from app.api import app as app_module
    from app.config import settings
    from app.git.repo import CanonicalRepo

    database = Database(tmp_path / "state.db")
    database.initialize()
    repo = CanonicalRepo(tmp_path / "canonical.git")
    repo.ensure()

    # 启动钩子会碰真实 data/ 与 spec：这两个与本题无关，按测试惯例绕开。
    monkeypatch.setattr(app_module, "check_spec_on_startup", lambda: None)
    monkeypatch.setattr(settings, "ensure_dirs", lambda: None)

    application = app_module.create_app(database, repo)
    with TestClient(application, base_url="http://127.0.0.1"):
        assert database.keeper_open is True
        assert app_module.health_payload(database, version="t")["db_keeper"] is True
        assert Path(str(database.path) + "-shm").exists()

    assert database.keeper_open is False, "退出时要放掉，否则文件句柄跟着进程跑"


# ---------------------------------------- WAL 水位：默认 4MB 压到 ~1MB


def test_every_connection_carries_the_wal_watermark_pragmas(tmp_path):
    """``connect`` 和 ``transaction`` 都要带 —— 只设一处，另一处就回到 4MB 水位。"""
    from app.config import settings

    db = Database(tmp_path / "state.db")
    db.initialize()
    with db.connect() as conn:
        assert (
            conn.execute("PRAGMA wal_autocheckpoint").fetchone()[0]
            == settings.db_wal_autocheckpoint
        )
        assert (
            conn.execute("PRAGMA journal_size_limit").fetchone()[0]
            == settings.db_wal_size_limit_kb * 1024
        )
    with db.transaction() as conn:
        assert (
            conn.execute("PRAGMA journal_size_limit").fetchone()[0]
            == settings.db_wal_size_limit_kb * 1024
        )


def test_the_wal_watermark_stays_around_one_megabyte(tmp_path):
    """写 6MB 之后 WAL 仍停在 ~1MB，而不是默认的 4MB 高水位。

    默认 ``wal_autocheckpoint=1000`` 页（4KB 页）= 4MB 才 checkpoint；这里 256 页，
    再加 ``journal_size_limit`` 把文件截回 1MB。不带 keeper 时文件会随最后连接关闭
    直接消失，所以必须开着 keeper 才测得出水位。
    """
    db = Database(tmp_path / "state.db")
    db.initialize()
    db.open_keeper()
    try:
        with db.transaction() as conn:
            conn.execute("CREATE TABLE t(x TEXT)")
        wal = Path(str(db.path) + "-wal")
        peak = 0
        for _ in range(12):  # 12 × 500KB ≈ 6MB 写入
            with db.transaction() as conn:
                conn.executemany(
                    "INSERT INTO t(x) VALUES (?)", [("y" * 5000,) for _ in range(100)]
                )
            peak = max(peak, wal.stat().st_size)
        assert peak <= 2 * 1024 * 1024, f"WAL 峰值 {peak / 1024:.0f}KB，没压住 4MB 水位"
    finally:
        db.close_keeper()
