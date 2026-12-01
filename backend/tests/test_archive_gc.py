"""孤儿归档的保留期：只删过期的孤儿 bundle，证据包一个都不许动。

``data/archives/`` 下有两类文件，很容易被同一条清理逻辑误伤：

* 根目录下按 attempt 命名的 ``.bundle``/``.patch`` = **证据**（工作树删了，只剩它）；
* ``orphans/`` 下的 ``<名字>-<随机>.bundle`` = 孤儿回收顺手打的包，过期即可丢。

这里把"只动 orphans、"按 mtime 判龄、"删不掉要说出来"三件事钉住。
"""

from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.config import settings
from app.db.connection import Database
from app.scheduler.archive_gc import sweep_archive_gc

NOW = datetime(2026, 12, 2, 0, 0, tzinfo=UTC)


def _db(tmp_path) -> Database:
    """库要住在 ``<tmp>/data`` 里：这条 sweep 只认"data_dir 就是库的目录"。"""
    path = tmp_path / "data" / "state.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    return Database(path)


def _orphans(tmp_path, monkeypatch) -> Path:
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    root = tmp_path / "data" / "archives" / "orphans"
    root.mkdir(parents=True)
    return root


def _bundle(root: Path, name: str, *, days_old: float, size: int = 1024) -> Path:
    path = root / name
    path.write_bytes(b"x" * size)
    stamp = (NOW - timedelta(days=days_old)).timestamp()
    os.utime(path, (stamp, stamp))
    return path


def test_a_bundle_past_the_window_is_removed(tmp_path, monkeypatch):
    root = _orphans(tmp_path, monkeypatch)
    old = _bundle(root, "20e6-ab12cd34.bundle", days_old=8, size=2 * 1024 * 1024)

    report = sweep_archive_gc(_db(tmp_path), NOW)

    assert report.sweep == "archive_gc"
    assert report.actions == 1
    assert not old.exists()
    assert report.detail["removed_count"] == 1
    assert report.detail["freed_mb"] == 2.0
    assert report.detail["retain_days"] == 7


def test_a_fresh_bundle_survives(tmp_path, monkeypatch):
    """保留期是 7 天：6 天前打的包还在窗口里，不许动。"""
    root = _orphans(tmp_path, monkeypatch)
    fresh = _bundle(root, "fresh.abcd1234.bundle", days_old=6)

    report = sweep_archive_gc(_db(tmp_path), NOW)

    assert report.actions == 0
    assert fresh.exists()
    assert report.detail["kept"] == 1


def test_attempt_evidence_beside_the_orphans_is_never_touched(tmp_path, monkeypatch):
    """根目录下按 attempt 命名的包是证据，哪怕它比保留期老得多。"""
    root = _orphans(tmp_path, monkeypatch)
    evidence = _bundle(root.parent, "FD-d085fc1f3e36545b.a2.bundle", days_old=90)
    patch = root.parent / "FD-d085fc1f3e36545b.a2.patch"
    patch.write_text("diff", encoding="utf-8")
    stamp = (NOW - timedelta(days=90)).timestamp()
    os.utime(patch, (stamp, stamp))

    report = sweep_archive_gc(_db(tmp_path), NOW)

    assert report.actions == 0
    assert evidence.exists(), "证据包没有自动删除这条路"
    assert patch.exists()


def test_dry_run_counts_without_deleting(tmp_path, monkeypatch):
    root = _orphans(tmp_path, monkeypatch)
    old = _bundle(root, "old-11112222.bundle", days_old=30)

    report = sweep_archive_gc(_db(tmp_path), NOW, dry_run=True)

    assert report.detail["dry_run"] is True
    assert report.detail["removed_count"] == 1
    assert old.exists(), "dry-run 一个字节都不许删"
    assert report.actions == 1, "统计口径与真跑一致，人才好照着决定"


def test_the_report_lists_at_most_ten_paths(tmp_path, monkeypatch):
    """一轮可能删几百个，报告里只列前 10 条 —— 但计数要准。"""
    root = _orphans(tmp_path, monkeypatch)
    for index in range(12):
        _bundle(root, f"old-{index:04d}.bundle", days_old=20)

    report = sweep_archive_gc(_db(tmp_path), NOW)

    assert report.detail["removed_count"] == 12
    assert len(report.detail["removed"]) == 10


def test_a_missing_directory_is_a_quiet_no_op(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")

    report = sweep_archive_gc(_db(tmp_path), NOW)

    assert report.actions == 0
    assert report.detail["removed_count"] == 0
    assert "skipped" not in report.detail


@pytest.mark.skipif(os.name != "nt", reason="POSIX 允许删正在被打开的文件")
def test_a_delete_that_fails_is_reported_not_swallowed(tmp_path, monkeypatch):
    """删不掉要出现在 skipped 里：静默失败是 2026-12-01 那次残留的根源。"""
    root = _orphans(tmp_path, monkeypatch)
    old = _bundle(root, "locked-9999aaaa.bundle", days_old=30)

    with old.open("r", encoding="utf-8"):
        report = sweep_archive_gc(_db(tmp_path), NOW)

        assert report.actions == 0
        assert old.exists()
        skipped = report.detail["skipped"]
        assert skipped and skipped[0]["path"] == str(old)
        assert "PermissionError" in skipped[0]["reason"]

    # 关掉之后就该删得掉，说明失败是当时的占用而不是判定错误。
    assert sweep_archive_gc(_db(tmp_path), NOW).actions == 1


def test_it_refuses_when_the_data_dir_is_not_this_databases_home(tmp_path, monkeypatch):
    """``data_dir`` 不是这个库的目录就一个都不删。

    2026-12-02 现场：测试里 ``run_all_sweeps`` 用 tmp 库，``settings.data_dir`` 还是
    仓库的 ``data/``，这条 sweep 于是把生产 ``orphans/`` 里 232 个过期包真删了。
    孤儿包没有数据库行可以证明归属，只能拿"库就住在这个 data_dir 里"当判据 ——
    宁可不扫，也不能删别人的目录。
    """
    root = _orphans(tmp_path, monkeypatch)
    old = _bundle(root, "old-55556666.bundle", days_old=30)
    other_db = Database(tmp_path / "elsewhere" / "state.db")

    report = sweep_archive_gc(other_db, NOW)

    assert report.actions == 0
    assert old.exists()
    skipped = report.detail["skipped"]
    assert "data_dir 不是这个库所在的目录" in skipped[0]["reason"]
