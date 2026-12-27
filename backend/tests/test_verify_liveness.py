"""Verify job liveness: a heartbeat lease, not task-event age, decides requeue.

A legitimate verification can run longer than ``verify_lease_seconds`` and emit
no task events meanwhile. The worker now opens each job with its own lease,
renews it from a heartbeat thread, and the sweeper only requeues an expired job.
If an aborted job finishes late, its result is dropped instead of writing a
second receipt or moving the task.
"""

from __future__ import annotations

import threading
import time
from datetime import UTC, datetime, timedelta

from app.config import settings
from app.events.store import EventStore
from app.lease.service import BOOT_ID, parse_iso
from app.scheduler import sweep_verify_lease
from app.spec import EventKind, TaskStatus
from app.verify.worker import STATUS_ABORTED, STATUS_QUEUED, STATUS_RUNNING, RunResult, VerifyWorker
from tests.claim_support import make_database, seed_project, seed_task
from tests.merge_support import PROFILE, build_chain, policy


def _verify_rig(tmp_path, *, lease_until: datetime):
    database = make_database(tmp_path)
    seed_project(database)
    seed_task(database, task_id="T-1")
    with database.transaction() as conn:
        conn.execute(
            "UPDATE tasks SET status = ?, current_attempt_id = ?, current_epoch = 1"
            " WHERE task_id = 'T-1'",
            (TaskStatus.VERIFYING.value, "T-1.a1"),
        )
        conn.execute(
            "INSERT INTO task_attempts(attempt_id, task_id, attempt_no, owner,"
            " fencing_epoch, base_commit, base_locked_seq, head_commit, status, created_at)"
            " VALUES ('T-1.a1', 'T-1', 1, 'harness-1', 1, NULL, NULL, NULL, ?, ?)",
            (TaskStatus.VERIFYING.value, datetime.now(UTC).isoformat()),
        )
        conn.execute(
            'INSERT INTO verify_jobs(job_id, task_id, attempt_id, "commit", base_commit,'
            " lease_until, pid, boot_id, status, queue_reason, fencing_epoch, verify_profile,"
            " created_seq) VALUES ('job-old', 'T-1', 'T-1.a1', 'c1', NULL, ?, 1234, ?,"
            " ?, NULL, 1, 'flag-check', NULL)",
            (lease_until.isoformat(), BOOT_ID, STATUS_RUNNING),
        )
    EventStore(database).append(
        event_name=EventKind.SUBMIT_RESULT.value,
        aggregate_type="task",
        aggregate_id="T-1",
        actor_type="harness",
        actor_id="harness-1",
        payload={"attempt_id": "T-1.a1"},
    )
    return database


def _status(database) -> str:
    return str(database.read("SELECT status FROM tasks WHERE task_id = 'T-1'")[0]["status"])


def test_a_long_verify_with_a_live_job_lease_is_not_requeued(tmp_path):
    now = datetime.now(UTC)
    database = _verify_rig(tmp_path, lease_until=now + timedelta(hours=2))

    # The latest task event is already an hour old (> verify_lease_seconds = 30m),
    # but the job's own heartbeat lease is still live. The old event-age proxy
    # would requeue here and start a second verification.
    report = sweep_verify_lease(database, now + timedelta(hours=1))

    assert report.actions == 0
    assert _status(database) == "verifying"
    job = database.read("SELECT status FROM verify_jobs WHERE job_id = 'job-old'")[0]
    assert job["status"] == STATUS_RUNNING


def test_an_expired_job_lease_is_requeued_even_with_fresh_task_events(tmp_path):
    now = datetime.now(UTC)
    database = _verify_rig(tmp_path, lease_until=now - timedelta(seconds=1))

    # The task event is brand new, but the job's heartbeat lease ran out.
    # Lease expiry is the confirmation that the run is dead.
    report = sweep_verify_lease(database, datetime.now(UTC))

    assert report.detail["re_queued"] == ["T-1"]
    job = database.read("SELECT status FROM verify_jobs WHERE job_id = 'job-old'")[0]
    assert job["status"] == STATUS_ABORTED
    queued = database.read("SELECT * FROM verify_jobs WHERE status = ?", (STATUS_QUEUED,))
    assert len(queued) == 1 and queued[0]["queue_reason"] == "verify_lease_expire"
    assert _status(database) == "verifying"


def _wait_for(predicate, *, timeout: float = 10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.02)
    raise AssertionError("timed out waiting for the verify job")


def _worker_for(chain, tmp_path, runner):
    return VerifyWorker(
        chain.database,
        chain.repo,
        policy(),
        overlay_root=tmp_path / "verify-ov",
        evidence_root=tmp_path / "verify-ev",
        runner=runner,
    )


def test_the_worker_heartbeat_extends_the_job_lease(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "verify_lease_seconds", 3)
    chain = build_chain(tmp_path, auto_verify=False)
    started = threading.Event()
    release = threading.Event()

    def runner(_profile, _cwd):
        started.set()
        assert release.wait(15)
        return RunResult(exit_code=0, output="")

    worker = _worker_for(chain, tmp_path, runner)
    outcomes = []
    errors = []

    def target():
        try:
            outcomes.append(
                worker.run(
                    task_id=chain.task_id,
                    attempt_id=chain.attempt_id,
                    commit=chain.head_commit,
                    base_commit=chain.base_commit,
                    verify_profile=PROFILE,
                    fencing_epoch=chain.fencing_epoch,
                )
            )
        except BaseException as exc:  # noqa: BLE001 - asserted below
            errors.append(exc)

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    try:
        assert started.wait(10), "the verify runner never started"

        def current_job():
            rows = chain.database.read("SELECT * FROM verify_jobs")
            return rows[0] if rows else None

        first = _wait_for(current_job)
        assert first["status"] == STATUS_RUNNING
        assert first["lease_until"] is not None
        assert first["boot_id"] == BOOT_ID
        assert first["pid"] is not None
        first_lease = str(first["lease_until"])

        def renewed():
            row = current_job()
            return row if row is not None and str(row["lease_until"]) != first_lease else None

        second = _wait_for(renewed, timeout=8.0)
        assert parse_iso(str(second["lease_until"])) > parse_iso(first_lease)
    finally:
        release.set()
        thread.join(15)

    assert not errors, errors
    assert len(outcomes) == 1
    assert outcomes[0].status == "passed"
    receipts = chain.database.read("SELECT COUNT(*) AS n FROM verification_receipts")
    assert int(receipts[0]["n"]) == 1


def test_a_late_result_from_an_aborted_job_writes_nothing(tmp_path):
    chain = build_chain(tmp_path, auto_verify=False)
    started = threading.Event()
    release = threading.Event()

    def runner(_profile, _cwd):
        started.set()
        assert release.wait(15)
        return RunResult(exit_code=0, output="")

    worker = _worker_for(chain, tmp_path, runner)
    outcomes = []
    errors = []

    def target():
        try:
            outcomes.append(
                worker.run(
                    task_id=chain.task_id,
                    attempt_id=chain.attempt_id,
                    commit=chain.head_commit,
                    base_commit=chain.base_commit,
                    verify_profile=PROFILE,
                    fencing_epoch=chain.fencing_epoch,
                )
            )
        except BaseException as exc:  # noqa: BLE001 - asserted below
            errors.append(exc)

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    try:
        assert started.wait(10), "the verify runner never started"
        job = _wait_for(
            lambda: (chain.database.read("SELECT job_id FROM verify_jobs") or [None])[0]
        )
        # Simulate the sweeper aborting the job after its lease ran out.
        with chain.database.transaction() as conn:
            conn.execute(
                "UPDATE verify_jobs SET status = 'aborted', lease_until = ?" " WHERE job_id = ?",
                ((datetime.now(UTC) - timedelta(seconds=1)).isoformat(), job["job_id"]),
            )
    finally:
        release.set()
        thread.join(15)

    assert not errors, errors
    assert len(outcomes) == 1
    assert outcomes[0].status == STATUS_ABORTED
    assert outcomes[0].receipt_id is None
    receipts = chain.database.read("SELECT COUNT(*) AS n FROM verification_receipts")
    assert int(receipts[0]["n"]) == 0, "an aborted run must not publish a receipt"
    assert _status(chain.database) == TaskStatus.VERIFYING.value
    job = chain.database.read("SELECT status FROM verify_jobs WHERE job_id = ?", (job["job_id"],))[
        0
    ]
    assert job["status"] == STATUS_ABORTED
