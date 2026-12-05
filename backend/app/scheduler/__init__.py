"""The sweeper family (docs/proposals/sweeper-family.md).

`sweeps.py` holds the individual sweeps, `runner.py` orders them, and
`python -m app.scheduler` runs them as a process.
"""

from app.scheduler.archive_gc import sweep_archive_gc
from app.scheduler.archive_prune import sweep_archive_prune
from app.scheduler.report import SweepReport
from app.scheduler.runner import SWEEPS, run_all_sweeps
from app.scheduler.sweeps import (
    sweep_aging,
    sweep_attempt_reconcile,
    sweep_blocked_sla,
    sweep_budget,
    sweep_dependencies,
    sweep_drift,
    sweep_escalation_reminder,
    sweep_expired_leases,
    sweep_human_wait_timeout,
    sweep_merge_recovery,
    sweep_ready_unclaimed,
    sweep_resources,
    sweep_review_lease,
    sweep_stuck,
    sweep_verify_lease,
    sweep_verify_queue,
    sweep_worktree_recycle,
)

__all__ = [
    "SWEEPS",
    "SweepReport",
    "run_all_sweeps",
    "sweep_aging",
    "sweep_archive_gc",
    "sweep_archive_prune",
    "sweep_attempt_reconcile",
    "sweep_blocked_sla",
    "sweep_budget",
    "sweep_dependencies",
    "sweep_drift",
    "sweep_escalation_reminder",
    "sweep_expired_leases",
    "sweep_human_wait_timeout",
    "sweep_merge_recovery",
    "sweep_ready_unclaimed",
    "sweep_resources",
    "sweep_review_lease",
    "sweep_stuck",
    "sweep_verify_lease",
    "sweep_verify_queue",
    "sweep_worktree_recycle",
]
