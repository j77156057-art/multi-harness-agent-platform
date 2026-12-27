"""数据生命周期：备份、清理孤儿文件、项目回收留档。"""

from __future__ import annotations

import json
import os
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.auth.tokens import TokenService
from app.config import settings
from app.data_lifecycle import (
    archive_project_artifacts,
    backup_data,
    inventory,
    prune_artifacts,
    restore_backup,
    verify_backup,
)
from tests.api_support import bootstrap, make_client

NOW = datetime(2026, 12, 16, 12, 0, tzinfo=UTC)


def _touch(path, content="x", age_days=0.0):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    if age_days:
        stamp = time.time() - age_days * 86400
        os.utime(path, (stamp, stamp))
    return path


def _env(tmp_path, monkeypatch):
    client, database = make_client(tmp_path)
    bootstrap(client, project_id="P-1", group_id="G-1")
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setattr(settings, "data_dir", data_dir)
    return database, data_dir


def test_prune_removes_old_traces_orphan_live_and_dead_keys(tmp_path, monkeypatch):
    database, data_dir = _env(tmp_path, monkeypatch)
    tokens = TokenService(database)
    live_token = tokens.issue(subject_type="human", subject_id="live")
    revoked_token = tokens.issue(subject_type="human", subject_id="dead")
    with database.transaction() as conn:
        conn.execute(
            "UPDATE auth_tokens SET revoked_at = '2026-12-01T00:00:00+00:00'"
            " WHERE subject_id = 'dead'"
        )

    old_trace = _touch(data_dir / "assistant" / "trace" / "run-old.jsonl", "{}", age_days=40)
    fresh_trace = _touch(data_dir / "assistant" / "trace" / "run-new.jsonl", "{}", age_days=1)
    orphan_live = _touch(data_dir / "assistant" / "live" / "gone-group.json", "{}")
    live_group = _touch(data_dir / "assistant" / "live" / "G-1.json", "{}")
    valid_key = _touch(data_dir / "valid.key", live_token)
    revoked_key = _touch(data_dir / "revoked.key", revoked_token, age_days=30)
    unknown_key = _touch(data_dir / "unknown.key", "apt_" + "0" * 64, age_days=30)
    fresh_unknown = _touch(data_dir / "fresh-unknown.key", "apt_" + "2" * 64)
    fresh_revoked = _touch(data_dir / "fresh-revoked.key", revoked_token)

    report = prune_artifacts(database, data_dir=data_dir, now=NOW, trace_keep_days=30)

    assert not old_trace.exists()
    assert fresh_trace.exists()
    assert not orphan_live.exists()
    assert live_group.exists()
    assert valid_key.exists(), "仍有效的凭据文件绝不能删"
    assert not revoked_key.exists()
    assert not unknown_key.exists()
    assert fresh_unknown.exists(), "刚出现、表里查不到的新 key 还没过宽限期，不能删"
    assert fresh_revoked.exists(), "刚吊销的 key 也还在宽限期内"
    assert "run-old.jsonl" in report["removed_traces"]
    assert set(report["removed_keys"]) == {"revoked.key", "unknown.key"}


def test_backup_copies_database_and_data_dirs_but_not_keys(tmp_path, monkeypatch):
    database, data_dir = _env(tmp_path, monkeypatch)
    _touch(data_dir / "archives" / "T-1.a1.diff", "diff")
    _touch(data_dir / "assistant" / "trace" / "run-1.jsonl", "{}")
    _touch(data_dir / "secret.key", "apt_" + "1" * 64)

    manifest = backup_data(database, data_dir=data_dir, backups_dir=tmp_path / "backups", now=NOW)
    target = tmp_path / "backups" / "20261216-120000"

    assert manifest["database"] == str(target / "state.db")
    assert (target / "state.db").exists()
    assert (target / "archives" / "T-1.a1.diff").exists()
    assert (target / "assistant" / "trace" / "run-1.jsonl").exists()
    assert not (target / "secret.key").exists()
    saved = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
    assert saved["excluded"] == ["*.key"]
    assert manifest["integrity"] == "ok"
    assert len(manifest["database_sha256"]) == 64
    assert saved["database_sha256"] == manifest["database_sha256"]
    assert inventory(database, data_dir=data_dir)["key_files"]["count"] == 1


def test_backup_retention_prunes_old_timestamp_backups_only(tmp_path, monkeypatch):
    database, data_dir = _env(tmp_path, monkeypatch)
    root = tmp_path / "backups"
    unrelated = root / "e2e-keep-me"
    unrelated.mkdir(parents=True)
    first = backup_data(database, data_dir=data_dir, backups_dir=root, now=NOW, keep=2)
    second = backup_data(
        database, data_dir=data_dir, backups_dir=root, now=NOW + timedelta(hours=1), keep=2
    )
    third = backup_data(
        database, data_dir=data_dir, backups_dir=root, now=NOW + timedelta(hours=2), keep=2
    )

    first_dir = Path(first["backup_dir"]).name
    second_dir = Path(second["backup_dir"]).name
    third_dir = Path(third["backup_dir"]).name
    assert not (root / first_dir).exists(), "超过保留份数的旧备份应被清掉"
    assert (root / second_dir).is_dir() and (root / third_dir).is_dir()
    assert unrelated.is_dir(), "不是时间戳命名的目录不能动"
    assert third["removed_backups"] == [first_dir]
    assert third["retention_keep"] == 2


def test_verify_backup_detects_tampering_and_restore_stages_a_clean_copy(tmp_path, monkeypatch):
    database, data_dir = _env(tmp_path, monkeypatch)
    archive = _touch(data_dir / "archives" / "T-1.a1.diff", "diff")
    _touch(data_dir / "secret.key", "apt_" + "1" * 64)
    manifest = backup_data(database, data_dir=data_dir, backups_dir=tmp_path / "backups", now=NOW)
    backup = Path(manifest["backup_dir"])
    assert verify_backup(backup)["integrity"] == "ok"

    restored = restore_backup(backup, target_dir=tmp_path / "restored", now=NOW)
    assert (tmp_path / "restored" / "state.db").is_file()
    assert (tmp_path / "restored" / "archives" / archive.name).is_file()
    assert not list((tmp_path / "restored").glob("*.key")), "备份和恢复都不应带出 key"
    assert (tmp_path / "restored" / "restore.json").is_file()
    assert restored["database_sha256"] == manifest["database_sha256"]
    with pytest.raises(FileExistsError):
        restore_backup(backup, target_dir=tmp_path / "restored")

    with (backup / "state.db").open("ab") as handle:
        handle.write(b"tampered")
    with pytest.raises(ValueError, match="checksum"):
        verify_backup(backup)
    fresh_target = tmp_path / "not-created"
    with pytest.raises(ValueError, match="checksum"):
        restore_backup(backup, target_dir=fresh_target)
    assert not fresh_target.exists(), "校验失败时不应先建目标目录"


def test_the_periodic_backup_job_uses_the_database_directory(tmp_path, monkeypatch):
    from app.db.connection import Database
    from app.scheduler.periodic import builtin_jobs

    real_data = tmp_path / "real-data"
    db_home = tmp_path / "db-home"
    database = Database(db_home / "state.db")
    database.initialize()
    monkeypatch.setattr(settings, "data_dir", real_data)
    monkeypatch.setattr(settings, "probe_heartbeat_seconds", 0)
    monkeypatch.setattr(settings, "archive_report_seconds", 0)
    monkeypatch.setattr(settings, "data_prune_seconds", 0)
    monkeypatch.setattr(settings, "data_backup_seconds", 86400)
    monkeypatch.setattr(settings, "data_backup_keep", 3)

    (job,) = builtin_jobs()
    assert job.name == "data_backup"
    report = job.run(database)

    backups_dir = db_home / "backups"
    assert backups_dir.is_dir() and any(backups_dir.iterdir())
    assert not (real_data / "backups").exists(), "不能备份 settings.data_dir 指向的另一个实例"
    assert report["integrity"] == "ok" and report["retention_keep"] == 3


def test_archive_project_artifacts_moves_matching_files_to_purged_dir(tmp_path, monkeypatch):
    _database, data_dir = _env(tmp_path, monkeypatch)
    mine = _touch(
        data_dir / "assistant" / "trace" / "run-mine.jsonl",
        json.dumps({"group_id": "G-1", "run_id": "r1"}) + "\n",
    )
    other = _touch(
        data_dir / "assistant" / "trace" / "run-other.jsonl",
        json.dumps({"group_id": "G-2", "run_id": "r2"}) + "\n",
    )
    live = _touch(data_dir / "assistant" / "live" / "G-1.json", "{}")

    manifest = archive_project_artifacts(data_dir, "P-1", ["G-1"], now=NOW, task_ids=["T-1"])
    target = data_dir / "archives" / "purged-projects" / "P-1"

    assert not mine.exists() and not live.exists()
    assert other.exists(), "别的群的 trace 不受影响"
    assert (target / "assistant-trace" / "run-mine.jsonl").exists()
    assert (target / "assistant-live" / "G-1.json").exists()
    saved = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
    assert saved["project_id"] == "P-1"
    assert saved["groups"] == ["G-1"]
    assert saved["tasks"] == ["T-1"]
    assert manifest["moved"]


def test_project_purge_archives_assistant_files_only_when_db_lives_in_data_dir(
    tmp_path, monkeypatch
):
    from app.db.connection import Database
    from app.projects.purge import purge_due_projects_detailed
    from tests.claim_support import seed_project

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setattr(settings, "data_dir", data_dir)
    database = Database(data_dir / "state.db")
    database.initialize()
    seed_project(database, project_id="P-PURGE", group_id="G-PURGE")
    with database.transaction() as conn:
        conn.execute(
            "UPDATE projects SET trashed_at = '2026-01-01T00:00:00+00:00'"
            " WHERE project_id = 'P-PURGE'"
        )
    trace = _touch(
        data_dir / "assistant" / "trace" / "run-purge.jsonl",
        json.dumps({"group_id": "G-PURGE", "run_id": "r"}) + "\n",
    )
    live = _touch(data_dir / "assistant" / "live" / "G-PURGE.json", "{}")

    purged, skipped = purge_due_projects_detailed(database)

    assert skipped == []
    assert [item["project_id"] for item in purged] == ["P-PURGE"]
    assert purged[0]["artifact_error"] is None
    assert not trace.exists() and not live.exists()
    assert (
        data_dir
        / "archives"
        / "purged-projects"
        / "P-PURGE"
        / "assistant-trace"
        / "run-purge.jsonl"
    ).exists()


def test_periodic_prune_uses_database_directory_not_settings_data_dir(tmp_path, monkeypatch):
    """周期清理只动数据库自己所在的 data 目录；不能按 settings.data_dir 误删别的实例。"""
    from app.db.connection import Database
    from app.scheduler.periodic import builtin_jobs

    real_data = tmp_path / "real-data"
    db_home = tmp_path / "db-home"
    database = Database(db_home / "state.db")
    database.initialize()
    monkeypatch.setattr(settings, "data_dir", real_data)
    monkeypatch.setattr(settings, "probe_heartbeat_seconds", 0)
    monkeypatch.setattr(settings, "archive_report_seconds", 0)
    monkeypatch.setattr(settings, "data_prune_seconds", 86400)
    monkeypatch.setattr(settings, "data_backup_seconds", 0)

    external = [
        _touch(real_data / "assistant" / "trace" / "run-external.jsonl", "{}", age_days=40),
        _touch(real_data / "assistant" / "live" / "G-EXTERNAL.json", "{}"),
        _touch(real_data / "external.key", "apt_" + "e" * 64),
    ]
    own_trace = _touch(db_home / "assistant" / "trace" / "run-own.jsonl", "{}", age_days=40)

    (job,) = builtin_jobs()
    assert job.name == "data_lifecycle_prune"
    report = job.run(database)

    assert report["removed_traces"] == ["run-own.jsonl"]
    assert not own_trace.exists()
    assert all(path.exists() for path in external), "settings.data_dir 下的文件不是这个库的，不能删"


def test_prune_keeps_live_state_for_special_group_id(tmp_path, monkeypatch):
    """live 文件名是清洗过的，清理必须按文件里的 group_id 判断归属。"""
    from app.assistant.live import live_path, write_state
    from tests.claim_support import seed_project

    database, data_dir = _env(tmp_path, monkeypatch)
    seed_project(database, project_id="P-SPECIAL", group_id="team:alpha")
    write_state(data_dir, "team:alpha", {"state": "done"})
    live = live_path(data_dir, "team:alpha")
    assert live.name == "team_alpha.json"
    orphan = _touch(
        data_dir / "assistant" / "live" / "gone_beta.json",
        json.dumps({"group_id": "team:beta"}),
    )

    report = prune_artifacts(database, data_dir=data_dir)

    assert live.exists(), "已存在群 team:alpha 的 live 状态不能被当孤儿删除"
    assert report["removed_live"] == ["gone_beta.json"]
    assert not orphan.exists()


def test_archive_uses_live_mapping_and_rejects_path_traversal(tmp_path, monkeypatch):
    from app.assistant.live import live_path, write_state

    _database, data_dir = _env(tmp_path, monkeypatch)
    write_state(data_dir, "team:alpha", {"state": "done"})

    manifest = archive_project_artifacts(data_dir, "P-SPECIAL", ["team:alpha"], now=NOW)
    archived = Path(manifest["manifest"]).parent / "assistant-live" / "team_alpha.json"
    assert archived.exists()
    assert not live_path(data_dir, "team:alpha").exists()

    for bad in ("../escape", "../../../escape", "a/b", "a\\b", ".", "..", ""):
        with pytest.raises(ValueError):
            archive_project_artifacts(data_dir, bad, ["G-1"])
    assert not (tmp_path / "escape").exists()
    assert not (data_dir.parent / "escape").exists()
