"""周期任务（自己的时钟）的到期判断与容错。

钉住四件事：首次必跑、未到期不跑、状态文件坏了当没跑过、单个任务抛异常不拖垮
其它任务也不每分钟重试。
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

from app.config import settings
from app.db.connection import Database
from app.scheduler.periodic import PeriodicJob, builtin_jobs, run_due_jobs

NOW = datetime(2026, 12, 1, 0, 0, tzinfo=UTC)


def _db(tmp_path):
    return Database(tmp_path / "state.db")


def _counter_job(name="probe", every=3600, calls=None):
    calls = calls if calls is not None else []

    def run(_database):
        calls.append(datetime.now(UTC))
        return {"ok": True}

    return PeriodicJob(name, every, run), calls


def test_the_first_round_always_runs(tmp_path):
    job, calls = _counter_job()
    results = run_due_jobs(_db(tmp_path), now=NOW, state_path=tmp_path / "state.json", jobs=(job,))

    assert len(calls) == 1
    assert results == [{"job": "probe", "every_seconds": 3600, "ran": True, "result": {"ok": True}}]


def test_a_job_that_is_not_due_yet_is_skipped(tmp_path):
    job, calls = _counter_job()
    state = tmp_path / "state.json"

    run_due_jobs(_db(tmp_path), now=NOW, state_path=state, jobs=(job,))
    results = run_due_jobs(
        _db(tmp_path), now=NOW + timedelta(minutes=30), state_path=state, jobs=(job,)
    )

    assert len(calls) == 1, "半小时还没到 6 小时（这里是 1 小时）"
    assert results == [], "没跑就不该出现在摘要里"


def test_it_runs_again_once_the_period_has_passed(tmp_path):
    job, calls = _counter_job()
    state = tmp_path / "state.json"

    run_due_jobs(_db(tmp_path), now=NOW, state_path=state, jobs=(job,))
    run_due_jobs(_db(tmp_path), now=NOW + timedelta(minutes=61), state_path=state, jobs=(job,))

    assert len(calls) == 2


def test_a_corrupt_state_file_means_run_again(tmp_path):
    job, calls = _counter_job()
    state = tmp_path / "state.json"
    state.write_text("{ not json", encoding="utf-8")

    run_due_jobs(_db(tmp_path), now=NOW, state_path=state, jobs=(job,))

    assert len(calls) == 1, "坏的 state 不能让任务永远不跑"


def test_a_broken_job_does_not_take_the_others_down(tmp_path):
    def boom(_database):
        raise RuntimeError("probe exploded")

    broken = PeriodicJob("broken", 60, boom)
    healthy, calls = _counter_job("healthy", 60)
    state = tmp_path / "state.json"

    results = run_due_jobs(_db(tmp_path), now=NOW, state_path=state, jobs=(broken, healthy))

    assert [entry["job"] for entry in results] == ["broken", "healthy"]
    assert "probe exploded" in results[0]["error"]
    assert len(calls) == 1, "后面的任务照跑"

    saved = json.loads(state.read_text(encoding="utf-8"))["jobs"]
    assert saved["broken"]["last_status"] == "error"
    assert saved["healthy"]["last_status"] == "ok"


def test_a_failing_job_waits_for_the_next_period_instead_of_retrying_every_round(tmp_path):
    attempts = []

    def boom(_database):
        attempts.append(1)
        raise RuntimeError("still broken")

    broken = PeriodicJob("broken", 3600, boom)
    state = tmp_path / "state.json"
    run_due_jobs(_db(tmp_path), now=NOW, state_path=state, jobs=(broken,))
    run_due_jobs(_db(tmp_path), now=NOW + timedelta(minutes=1), state_path=state, jobs=(broken,))

    assert len(attempts) == 1, "失败也记 last_run，否则每分钟重试一次把日志淹掉"


def test_each_builtin_job_follows_its_own_setting(tmp_path, monkeypatch):
    """内置任务各有开关：关一个不该把另一个也关掉，反之亦然。"""
    monkeypatch.setattr(settings, "probe_heartbeat_seconds", 0)
    monkeypatch.setattr(settings, "archive_report_seconds", 0)
    monkeypatch.setattr(settings, "data_prune_seconds", 0)
    monkeypatch.setattr(settings, "data_backup_seconds", 0)
    assert builtin_jobs() == (), "0 = 关掉"

    monkeypatch.setattr(settings, "probe_heartbeat_seconds", 21600)
    (job,) = builtin_jobs()
    assert job.name == "capability_probe_heartbeat"
    assert job.every_seconds == 21600

    monkeypatch.setattr(settings, "probe_heartbeat_seconds", 0)
    monkeypatch.setattr(settings, "archive_report_seconds", 86400)
    monkeypatch.setattr(settings, "data_prune_seconds", 0)
    (report_job,) = builtin_jobs()
    assert report_job.name == "archive_inventory"
    assert report_job.every_seconds == 86400

    monkeypatch.setattr(settings, "archive_report_seconds", 0)
    monkeypatch.setattr(settings, "data_prune_seconds", 86400)
    (prune_job,) = builtin_jobs()
    assert prune_job.name == "data_lifecycle_prune"
    assert prune_job.every_seconds == 86400

    monkeypatch.setattr(settings, "data_prune_seconds", 0)
    monkeypatch.setattr(settings, "data_backup_seconds", 43200)
    (backup_job,) = builtin_jobs()
    assert backup_job.name == "data_backup"
    assert backup_job.every_seconds == 43200


def test_periodic_only_mode_skips_sweeps(tmp_path, monkeypatch):
    """受管环境里回收工作树会被删除守卫拦；这个模式只跑周期任务。"""
    from app.scheduler import __main__ as scheduler_main

    db_file = tmp_path / "state.db"
    db_file.write_bytes(b"")
    database = Database(db_file)
    called = {"sweeps": 0, "periodic": 0}

    class _NoRepo:
        @staticmethod
        def from_settings():
            raise RuntimeError("no canonical repo in this test")

    monkeypatch.setattr(scheduler_main, "Database", lambda: database)
    monkeypatch.setattr(scheduler_main, "CanonicalRepo", _NoRepo)
    monkeypatch.setattr(
        scheduler_main, "run_all_sweeps", lambda *a, **k: called.__setitem__("sweeps", 1) or []
    )
    monkeypatch.setattr(
        scheduler_main, "run_due_jobs", lambda *a, **k: called.__setitem__("periodic", 1) or []
    )

    assert scheduler_main.main(["--once", "--periodic-only"]) == 0
    assert called == {"sweeps": 0, "periodic": 1}


def _scheduler_db(tmp_path, monkeypatch, scheduler_main):
    """一个空库 + 一个不存在的规范仓库：只测入口的编排，不真扫。"""
    db_file = tmp_path / "state.db"
    db_file.write_bytes(b"")
    database = Database(db_file)

    class _NoRepo:
        @staticmethod
        def from_settings():
            raise RuntimeError("no canonical repo in this test")

    monkeypatch.setattr(scheduler_main, "Database", lambda: database)
    monkeypatch.setattr(scheduler_main, "CanonicalRepo", _NoRepo)
    return database


def test_the_loop_holds_a_keeper_for_its_own_churn(tmp_path, monkeypatch):
    """sweeper 每轮开合几十个短事务 —— 正是「最后一个连接关闭」的典型负载。"""
    from app.scheduler import __main__ as scheduler_main

    database = _scheduler_db(tmp_path, monkeypatch, scheduler_main)
    events: list[str] = []
    open_keeper, close_keeper = database.open_keeper, database.close_keeper
    monkeypatch.setattr(database, "open_keeper", lambda: events.append("open") or open_keeper())
    monkeypatch.setattr(database, "close_keeper", lambda: events.append("close") or close_keeper())
    monkeypatch.setattr(scheduler_main, "run_all_sweeps", lambda *a, **k: [])
    monkeypatch.setattr(scheduler_main, "run_due_jobs", lambda *a, **k: [])

    assert scheduler_main.main(["--once"]) == 0

    assert events == ["open", "close"], "开一次、退出时放掉"


def test_the_keeper_can_be_switched_off(tmp_path, monkeypatch):
    from app.scheduler import __main__ as scheduler_main

    database = _scheduler_db(tmp_path, monkeypatch, scheduler_main)
    events: list[str] = []
    monkeypatch.setattr(database, "open_keeper", lambda: events.append("open") or True)
    monkeypatch.setattr(database, "close_keeper", lambda: events.append("close"))
    monkeypatch.setattr(scheduler_main.settings, "db_keeper_enabled", False)
    monkeypatch.setattr(scheduler_main, "run_all_sweeps", lambda *a, **k: [])
    monkeypatch.setattr(scheduler_main, "run_due_jobs", lambda *a, **k: [])

    assert scheduler_main.main(["--once"]) == 0
    assert events == [], "AP_DB_KEEPER_ENABLED=0 时一行都不该开"


def test_a_round_that_hit_the_race_prints_one_db_line(tmp_path, monkeypatch, capsys):
    """本进程的计数不打印就永远看不见：/health 只报后端那个实例。"""
    from app.scheduler import __main__ as scheduler_main

    database = _scheduler_db(tmp_path, monkeypatch, scheduler_main)
    monkeypatch.setattr(database, "open_keeper", lambda: True)
    monkeypatch.setattr(database, "close_keeper", lambda: None)

    def sweep(*_args, **_kwargs):
        database.begin_retries += 1
        database.begin_retry_codes["SQLITE_READONLY"] = 1
        return []

    monkeypatch.setattr(scheduler_main, "run_all_sweeps", sweep)
    monkeypatch.setattr(scheduler_main, "run_due_jobs", lambda *a, **k: [])

    assert scheduler_main.main(["--once"]) == 0

    lines = [line for line in capsys.readouterr().out.splitlines() if '"db"' in line]
    assert len(lines) == 1
    db_line = json.loads(lines[0])["db"]
    assert db_line["retries"] == 1
    assert db_line["codes"] == {"SQLITE_READONLY": 1}


def test_a_quiet_round_prints_no_db_line(tmp_path, monkeypatch, capsys):
    """稳态下零噪音：没撞到任何东西就不打这一行。"""
    from app.scheduler import __main__ as scheduler_main

    database = _scheduler_db(tmp_path, monkeypatch, scheduler_main)
    monkeypatch.setattr(database, "open_keeper", lambda: True)
    monkeypatch.setattr(database, "close_keeper", lambda: None)
    monkeypatch.setattr(scheduler_main, "run_all_sweeps", lambda *a, **k: [])
    monkeypatch.setattr(scheduler_main, "run_due_jobs", lambda *a, **k: [])

    assert scheduler_main.main(["--once"]) == 0
    assert [line for line in capsys.readouterr().out.splitlines() if '"db"' in line] == []


def test_a_busy_but_healthy_round_is_not_noise(tmp_path, monkeypatch, capsys):
    """18 个 sweep 每轮都会开几十个事务 —— ``begins`` 涨不是"有事"，不该打日志。"""
    from app.scheduler import __main__ as scheduler_main

    database = _scheduler_db(tmp_path, monkeypatch, scheduler_main)
    monkeypatch.setattr(database, "open_keeper", lambda: True)
    monkeypatch.setattr(database, "close_keeper", lambda: None)

    def sweep(*_args, **_kwargs):
        database.begin_begins += 57
        return []

    monkeypatch.setattr(scheduler_main, "run_all_sweeps", sweep)
    monkeypatch.setattr(scheduler_main, "run_due_jobs", lambda *a, **k: [])

    assert scheduler_main.main(["--once"]) == 0
    assert [line for line in capsys.readouterr().out.splitlines() if '"db"' in line] == []
