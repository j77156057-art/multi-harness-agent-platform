"""证据包盘点：只读、分得清"有记录/无记录"、按状态与年龄分档，且绝不删文件。

这条路径存在的意义只有一个：给"要不要设保留期、按什么切"提供数字。所以测试里
最要紧的一条是**跑完之后文件一个不少**。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

from app.scheduler.archive_report import archive_inventory
from tests.claim_support import make_database, seed_project, seed_task

NOW = datetime(2026, 12, 2, 0, 0, tzinfo=UTC)


def _root(tmp_path) -> Path:
    root = tmp_path / "data" / "archives"
    root.mkdir(parents=True)
    return root


def _file(root: Path, name: str, *, days_old: float, size: int) -> Path:
    path = root / name
    path.write_bytes(b"x" * size)
    stamp = (NOW - timedelta(days=days_old)).timestamp()
    os.utime(path, (stamp, stamp))
    return path


def _record(database, *, attempt_id: str, task_id: str, size: int) -> None:
    """artifacts 的外键要求先有 attempt 行 —— 这里补一条最小的。"""
    with database.transaction() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO task_attempts(attempt_id, task_id, attempt_no, owner,"
            " fencing_epoch, base_commit, head_commit, status, created_at)"
            " VALUES (?, ?, 1, 'harness-1', 0, 'base', 'head', 'merged',"
            " '2026-12-01T00:00:00Z')",
            (attempt_id, task_id),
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


def test_it_separates_recorded_bundles_from_unrecorded_ones(tmp_path):
    root = _root(tmp_path)
    database = make_database(tmp_path)
    seed_project(database)
    seed_task(database, task_id="T-1", status="merged")
    _file(root, "T-1.a1.bundle", days_old=1, size=2 * 1024 * 1024)
    _record(database, attempt_id="T-1.a1", task_id="T-1", size=2 * 1024 * 1024)
    _file(root, "old.a9.bundle", days_old=200, size=5 * 1024 * 1024)

    report = archive_inventory(database, now=NOW, root=root)

    assert report["bundles"] == {"count": 2, "mb": 7.0}
    assert report["referenced"] == {"count": 1, "mb": 2.0}
    assert report["unreferenced"] == {"count": 1, "mb": 5.0}
    labels = {row["key"]: row for row in report["by_status"]}
    assert labels["merged"]["count"] == 1
    assert labels["无 artifacts 行"]["mb"] == 5.0


def test_age_buckets_follow_the_file_mtime(tmp_path):
    root = _root(tmp_path)
    database = make_database(tmp_path)
    seed_project(database)
    for name, days in (
        ("a.a1.bundle", 1),
        ("b.a1.bundle", 10),
        ("c.a1.bundle", 40),
        ("d.a1.bundle", 200),
    ):
        _file(root, name, days_old=days, size=1024 * 1024)

    report = archive_inventory(database, now=NOW, root=root)

    buckets = {row["key"]: row["count"] for row in report["by_age"]}
    assert buckets == {"0-7d": 1, "7-30d": 1, "30-90d": 1, ">90d": 1}
    # 档位有先后，报告不许按字节重排。
    assert [row["key"] for row in report["by_age"]] == ["0-7d", "7-30d", "30-90d", ">90d"]


def test_patches_are_counted_in_the_total_but_not_attributed_to_a_status(tmp_path):
    root = _root(tmp_path)
    database = make_database(tmp_path)
    seed_project(database)
    _file(root, "T-1.a1.bundle", days_old=1, size=1024 * 1024)
    _file(root, "T-1.a1.patch", days_old=1, size=1024)

    report = archive_inventory(database, now=NOW, root=root)

    assert report["patches"]["count"] == 1
    assert report["bundles"]["count"] == 1, "patch 不进 bundle 统计"
    assert sum(row["count"] for row in report["by_status"]) == 1


def test_the_status_age_matrix_points_at_what_is_worth_deleting(tmp_path):
    """定保留期要的是「状态 × 年龄」的字节数：merged 的旧包和 escalated 的旧包不是一个问题。"""
    root = _root(tmp_path)
    database = make_database(tmp_path)
    seed_project(database)
    seed_task(database, task_id="T-1", status="merged")
    seed_task(database, task_id="T-2", status="escalated")
    _file(root, "T-1.a1.bundle", days_old=120, size=30 * 1024 * 1024)
    _record(database, attempt_id="T-1.a1", task_id="T-1", size=30 * 1024 * 1024)
    _file(root, "T-2.a1.bundle", days_old=120, size=60 * 1024 * 1024)
    _record(database, attempt_id="T-2.a1", task_id="T-2", size=60 * 1024 * 1024)

    report = archive_inventory(database, now=NOW, root=root)

    cells = {(row["status"], row["age"]): row["mb"] for row in report["by_status_age"]}
    assert cells[("escalated", ">90d")] == 60.0
    assert cells[("merged", ">90d")] == 30.0


def test_it_never_deletes_or_touches_anything(tmp_path):
    root = _root(tmp_path)
    database = make_database(tmp_path)
    seed_project(database)
    paths = [
        _file(root, "a.a1.bundle", days_old=400, size=1024),
        _file(root, "a.a1.patch", days_old=400, size=512),
    ]
    before = {path.name: (path.stat().st_size, path.stat().st_mtime) for path in paths}

    archive_inventory(database, now=NOW, root=root)

    assert [path for path in paths if path.exists()] == paths, "只读：一个文件都不许少"
    after = {path.name: (path.stat().st_size, path.stat().st_mtime) for path in paths}
    assert after == before, "只读：连 mtime 都不许动"


def test_a_missing_root_is_an_empty_report(tmp_path):
    database = make_database(tmp_path)
    seed_project(database)

    report = archive_inventory(database, now=NOW, root=tmp_path / "nope")

    assert report["bundles"] == {"count": 0, "mb": 0.0}
    assert report["by_status"] == []


def test_an_artifact_row_without_a_file_is_surfaced(tmp_path):
    root = _root(tmp_path)
    database = make_database(tmp_path)
    seed_project(database)
    seed_task(database, task_id="T-1", status="merged")
    _record(database, attempt_id="T-1.a1", task_id="T-1", size=1024)

    report = archive_inventory(database, now=NOW, root=root)

    assert report["artifact_rows_without_file"]["count"] == 1
    assert report["artifact_rows_without_file"]["sample"] == ["T-1.a1"]


def test_the_cli_runs_directly_from_its_path(tmp_path):
    """`python scripts/archive_inventory.py` 直接跑也要能找到 app 包（不靠 cwd）。"""
    data = tmp_path / "data"
    database = make_database(data)
    seed_project(database)
    script = Path(__file__).resolve().parents[1] / "scripts" / "archive_inventory.py"
    env = os.environ.copy()
    env["AP_DATA_DIR"] = str(data)

    proc = subprocess.run(
        [sys.executable, str(script), "--json"],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(tmp_path),
    )

    assert proc.returncode == 0, proc.stderr
    report = json.loads(proc.stdout)
    assert report["bundles"] == {"count": 0, "mb": 0.0}
