"""证据包保留期：只删 abandoned/cancelled 且超龄的 `.bundle`。

这条 sweep 会删证据，所以测试的重点**不是**"删得干净"，而是"不该删的一个都没删"：

* merged 是交付过的、escalated 还有人在等 —— 都是终态/停泊，但都不许删；
* 没有 artifacts 行的包证明不了状态，宁可留着；
* `.patch` 是删完 bundle 之后代码层面唯一的记录，永远不动；
* 默认（`archive_prune_enabled=False`）只报不删。
"""

from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.config import settings
from app.db.connection import Database
from app.scheduler.archive_prune import sweep_archive_prune
from tests.claim_support import make_database, seed_project, seed_task

NOW = datetime(2026, 12, 2, 0, 0, tzinfo=UTC)


def _rig(tmp_path, monkeypatch, *, enabled: bool = True):
    """库住在 ``<tmp>/data``，证据包在 ``<tmp>/data/archives`` —— 两边一致才会动手。"""
    database = make_database(tmp_path / "data")
    seed_project(database)
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    monkeypatch.setattr(settings, "archive_prune_enabled", enabled)
    monkeypatch.setattr(settings, "archive_prune_days", 30)
    root = tmp_path / "data" / "archives"
    root.mkdir(parents=True, exist_ok=True)
    return database, root


def _bundle(
    database: Database,
    root: Path,
    *,
    task_id: str,
    status: str,
    days_old: float,
    size: int = 1024 * 1024,
) -> Path:
    seed_task(database, task_id=task_id, status=status)
    attempt_id = f"{task_id}.a1"
    with database.transaction() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO task_attempts(attempt_id, task_id, attempt_no, owner,"
            " fencing_epoch, base_commit, head_commit, status, created_at)"
            " VALUES (?, ?, 1, 'harness-1', 0, 'base', 'head', ?, '2026-11-01T00:00:00Z')",
            (attempt_id, task_id, status),
        )
        conn.execute(
            "INSERT INTO artifacts(artifact_id, task_id, attempt_id, kind, uri, hash,"
            " size_bytes, redaction_state) VALUES (?,?,?,'git_bundle',?,?,?, 'clear')",
            (
                f"art-{attempt_id}",
                task_id,
                attempt_id,
                f"data/archives/{attempt_id}.bundle",
                "sha256:0",
                size,
            ),
        )
    path = root / f"{attempt_id}.bundle"
    path.write_bytes(b"x" * size)
    stamp = (NOW - timedelta(days=days_old)).timestamp()
    os.utime(path, (stamp, stamp))
    return path


def test_an_old_abandoned_bundle_is_removed_and_its_patch_survives(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-1", status="abandoned", days_old=40)
    patch = root / "T-1.a1.patch"
    patch.write_text("diff", encoding="utf-8")
    stamp = (NOW - timedelta(days=40)).timestamp()
    os.utime(patch, (stamp, stamp))

    report = sweep_archive_prune(database, NOW)

    assert report.actions == 1
    assert not bundle.exists()
    assert patch.exists(), "patch 是删完 bundle 之后唯一的代码记录"
    assert report.detail["removed"] == {"count": 1, "mb": 1.0}
    assert report.detail["applying"] is True


def test_an_old_cancelled_bundle_is_removed_too(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-2", status="cancelled", days_old=90)

    assert sweep_archive_prune(database, NOW).actions == 1
    assert not bundle.exists()


@pytest.mark.parametrize("status", ["merged", "escalated", "impl_drift", "awaiting_review"])
def test_other_states_are_never_pruned(tmp_path, monkeypatch, status):
    """merged 是交付过的，escalated 还有人在等 —— 终态不等于可以删。"""
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-3", status=status, days_old=365)

    report = sweep_archive_prune(database, NOW)

    assert report.actions == 0
    assert bundle.exists()
    assert report.detail["candidates"]["count"] == 0


def test_a_young_bundle_is_outside_the_window(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-4", status="abandoned", days_old=5)

    assert sweep_archive_prune(database, NOW).actions == 0
    assert bundle.exists()


def test_a_bundle_without_an_artifacts_row_is_kept(tmp_path, monkeypatch):
    """证明不了状态就不删：宁可留一个说不清的包，也不要删错。"""
    database, root = _rig(tmp_path, monkeypatch)
    path = root / "mystery.a1.bundle"
    path.write_bytes(b"x" * 1024)
    stamp = (NOW - timedelta(days=400)).timestamp()
    os.utime(path, (stamp, stamp))

    report = sweep_archive_prune(database, NOW)

    assert report.actions == 0
    assert path.exists()
    assert report.detail["candidates"]["count"] == 0


def test_it_only_reports_when_the_switch_is_off(tmp_path, monkeypatch):
    """默认只报不删：先看"本来会删哪些、多少 MB"。"""
    database, root = _rig(tmp_path, monkeypatch, enabled=False)
    bundle = _bundle(
        database, root, task_id="T-5", status="abandoned", days_old=60, size=3 * 1024 * 1024
    )

    report = sweep_archive_prune(database, NOW)

    assert report.actions == 0
    assert bundle.exists()
    assert report.detail["applying"] is False
    assert report.detail["candidates"] == {"count": 1, "mb": 3.0}
    assert report.detail["would_free_mb"] == 3.0
    assert report.detail["removed"] == {"count": 0, "mb": 0.0}
    assert report.detail["candidate_sample"] == [str(bundle)]


def test_dry_run_overrides_the_switch(tmp_path, monkeypatch):
    """开关开着也能被调用方按成只报（脚本里先看一遍时用）。"""
    database, root = _rig(tmp_path, monkeypatch, enabled=True)
    bundle = _bundle(database, root, task_id="T-6", status="cancelled", days_old=60)

    report = sweep_archive_prune(database, NOW, dry_run=True)

    assert report.actions == 0
    assert bundle.exists()
    assert report.detail["would_free_mb"] == 1.0


def test_it_refuses_when_the_data_dir_is_not_this_databases_home(tmp_path, monkeypatch):
    """2026-12-02 的闸：测试/别的库拿同一个 settings 时，宁可不扫。"""
    database = make_database(tmp_path / "elsewhere")
    seed_project(database)
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    monkeypatch.setattr(settings, "archive_prune_enabled", True)
    root = tmp_path / "data" / "archives"
    root.mkdir(parents=True)
    path = root / "T-7.a1.bundle"
    path.write_bytes(b"x" * 1024)
    stamp = (NOW - timedelta(days=90)).timestamp()
    os.utime(path, (stamp, stamp))

    report = sweep_archive_prune(database, NOW)

    assert report.actions == 0
    assert path.exists()
    assert "data_dir 不是这个库所在的目录" in report.detail["skipped"][0]["reason"]


@pytest.mark.skipif(os.name != "nt", reason="POSIX 允许删正在被打开的文件")
def test_a_delete_that_fails_is_reported_not_swallowed(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-8", status="abandoned", days_old=60)

    with bundle.open("r", encoding="utf-8"):
        report = sweep_archive_prune(database, NOW)

    assert report.actions == 0
    assert bundle.exists()
    assert "PermissionError" in report.detail["skipped"][0]["reason"]
