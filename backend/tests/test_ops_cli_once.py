"""Scheduler CLI + periodic backup smoke, isolated in a temp data directory."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from app.db.connection import Database

BACKEND = Path(__file__).resolve().parents[1]


def test_scheduler_once_periodic_only_runs_the_backup_job_against_its_own_data_dir(tmp_path):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    Database(data_dir / "state.db").initialize()
    env = {
        **os.environ,
        "AP_DATA_DIR": str(data_dir),
        "AP_DATA_BACKUP_SECONDS": "86400",
        "AP_DATA_BACKUP_KEEP": "2",
        # Isolate this test from the other periodic jobs and the sweeper.
        "AP_PROBE_HEARTBEAT_SECONDS": "0",
        "AP_ARCHIVE_REPORT_SECONDS": "0",
        "AP_DATA_PRUNE_SECONDS": "0",
        "AP_DB_KEEPER_ENABLED": "0",
    }
    completed = subprocess.run(
        [sys.executable, "-m", "app.scheduler", "--once", "--periodic-only"],
        cwd=BACKEND,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout
    entries = [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]
    backup = next(entry for entry in entries if entry.get("job") == "data_backup")
    assert "error" not in backup, backup
    assert backup["result"]["integrity"] == "ok"
    backups = list((data_dir / "backups").glob("*/manifest.json"))
    assert len(backups) == 1, backups
    manifest = json.loads(backups[0].read_text(encoding="utf-8"))
    assert manifest["integrity"] == "ok"
    assert (backups[0].parent / "state.db").is_file()
    assert not list((backups[0].parent).glob("*.key"))
