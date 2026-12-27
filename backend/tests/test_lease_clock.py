"""Lease liveness uses the R10 §13 double anchor, not just the wall clock.

The lease row stores ``grant_wall + grant_mono + boot_id``. Within one machine
boot the monotonic delta is authoritative; a wall-clock jump must neither expire
a live lease nor keep an expired one alive. Legacy rows without both anchors (or
rows from another boot) keep the wall-clock fallback.
"""

from __future__ import annotations

import subprocess
import sys
from datetime import timedelta
from pathlib import Path

import pytest

from app.claim.service import OUTCOME_CLAIMED, ClaimRequest, ClaimService
from app.lease.service import (
    BOOT_ID,
    LeaseExpired,
    expire_stale_leases,
    lease_is_live,
    parse_iso,
    renew_lease,
)
from tests.claim_support import make_database, seed_project, seed_task


def _claimed(tmp_path):
    database = make_database(tmp_path)
    seed_project(database)
    seed_task(database)
    result = ClaimService(database).claim(
        ClaimRequest(claim_request_id="cr-clock", harness_id="harness-1", task_ids=("T-1",))
    )
    assert result.outcome == OUTCOME_CLAIMED
    return database, result.items[0]


def _lease_row(database):
    return database.read(
        "SELECT * FROM leases WHERE task_id = ? AND released_at IS NULL", ("T-1",)
    )[0]


def test_lease_is_live_uses_the_monotonic_anchor_within_the_same_boot():
    row = {
        "lease_until": "2026-12-28T10:01:00+00:00",
        "grant_wall": "2026-12-28T10:00:00+00:00",
        "grant_mono": 100.0,
        "boot_id": BOOT_ID,
    }
    wall = parse_iso(row["lease_until"])
    # Wall clock jumped forward one hour; monotonic says 59s elapsed -> still live.
    assert lease_is_live(row, now=wall + timedelta(hours=1), monotonic_now=159.0) is True
    # Wall clock jumped backward one hour; monotonic says 61s elapsed -> expired.
    assert lease_is_live(row, now=wall - timedelta(hours=1), monotonic_now=161.0) is False
    # The deadline itself is already expired (consistent with <= in the sweeps).
    assert lease_is_live(row, now=wall, monotonic_now=160.0) is False


def test_other_boot_and_missing_anchor_rows_fall_back_to_wall_clock():
    wall = parse_iso("2026-12-28T10:00:00+00:00")
    anchor = {
        "lease_until": "2026-12-28T10:01:00+00:00",
        "grant_wall": "2026-12-28T10:00:00+00:00",
        "grant_mono": 100.0,
        "boot_id": "another-boot",
    }
    # The monotonic value belongs to another boot and cannot be compared.
    assert lease_is_live(anchor, now=wall - timedelta(seconds=1), monotonic_now=1e9) is True
    assert lease_is_live(anchor, now=wall + timedelta(seconds=61), monotonic_now=0.0) is False
    legacy = {"lease_until": "2026-12-28T10:01:00+00:00"}
    assert lease_is_live(legacy, now=wall, monotonic_now=1e9) is True
    assert lease_is_live(legacy, now=wall + timedelta(seconds=61), monotonic_now=0.0) is False


def test_machine_boot_id_is_shared_by_separate_processes():
    backend = Path(__file__).resolve().parents[1]
    outputs = []
    for _ in range(2):
        completed = subprocess.run(
            [sys.executable, "-c", "from app.lease.service import BOOT_ID; print(BOOT_ID)"],
            cwd=backend,
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        outputs.append(completed.stdout.strip())
    assert outputs[0] == outputs[1] == BOOT_ID
    if sys.platform == "win32" or sys.platform.startswith("linux"):
        assert not BOOT_ID.startswith("process-"), "supported OS must expose a boot id"


def test_renew_uses_monotonic_time_and_refreshes_the_anchor(tmp_path):
    database, item = _claimed(tmp_path)
    row = _lease_row(database)
    base_mono = float(row["grant_mono"])
    wall_jump = parse_iso(str(row["lease_until"])) + timedelta(hours=1)
    with database.transaction() as conn:
        renewed = renew_lease(
            conn,
            task_id="T-1",
            attempt_id=item.attempt_id,
            lease_token=item.lease_token,
            fencing_epoch=item.fencing_epoch,
            seconds=60,
            now=wall_jump,
            monotonic_now=base_mono + 1.0,
        )
    refreshed = _lease_row(database)
    assert refreshed["lease_until"] == renewed
    assert parse_iso(str(refreshed["grant_wall"])) == wall_jump
    assert refreshed["grant_mono"] == pytest.approx(base_mono + 1.0)
    assert refreshed["boot_id"] == BOOT_ID

    # Wall time still says live (it is before the fresh deadline), but the
    # monotonic clock says the renewed 60s window is over -> refused.
    with database.transaction() as conn, pytest.raises(LeaseExpired):
        renew_lease(
            conn,
            task_id="T-1",
            attempt_id=item.attempt_id,
            lease_token=item.lease_token,
            fencing_epoch=item.fencing_epoch,
            seconds=60,
            now=parse_iso(renewed),
            monotonic_now=base_mono + 62.0,
        )


def test_expiry_sweep_uses_monotonic_time_without_a_wall_clock_jump_expiring_it(tmp_path):
    database, _item = _claimed(tmp_path)
    row = _lease_row(database)
    base_mono = float(row["grant_mono"])
    duration = (
        parse_iso(str(row["lease_until"])) - parse_iso(str(row["grant_wall"]))
    ).total_seconds()
    wall_deadline = parse_iso(str(row["lease_until"]))

    # Forward wall jump: wall says expired, monotonic says still live.
    assert (
        expire_stale_leases(
            database,
            now=wall_deadline + timedelta(days=1),
            monotonic_now=base_mono + 1.0,
        )
        == []
    )
    assert _lease_row(database)

    # Backward wall jump: wall still says live, monotonic says expired.
    transitioned = expire_stale_leases(
        database,
        now=wall_deadline - timedelta(hours=1),
        monotonic_now=base_mono + duration + 1.0,
    )
    assert transitioned == ["T-1"]
    assert (
        database.read("SELECT released_at FROM leases WHERE task_id = ?", ("T-1",))[0][
            "released_at"
        ]
        is not None
    )
