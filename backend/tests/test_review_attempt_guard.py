"""Review guards: only the current attempt is reviewable, and retries replay.

Pinned here:

* a review claim or submit for a superseded attempt is refused with
  ``review.attempt_not_current`` (it used to approve the task and then deadlock
  the merge gate on an attempt that was no longer current);
* retrying a completed review with the same payload returns the recorded result
  instead of a 409 caused by the task having already moved on;
* a different payload under the same review tuple is an explicit conflict.

The stale-attempt fixture is a real rework: attempt 1 is reviewed back, attempt 2
is claimed, committed and verified. That leaves a real old attempt with a receipt
next to a new current one -- the exact shape the bug needed.
"""

from __future__ import annotations

import pytest

from app.claim.service import OUTCOME_CLAIMED, ClaimRequest, ClaimService
from app.git.publish import PublishProxy
from app.tasks.service import Conflict
from app.verify.worker import VerifyWorker
from tests.git_support import commit_in
from tests.merge_support import (
    CHECK_FLAG,
    PROFILE,
    REVIEWER,
    build_chain,
    policy,
    register_harness,
)

REWORKER = "harness-2"
SECOND_REVIEWER = "reviewer-2"


def _reworked_chain(tmp_path):
    """A task on attempt 2, with attempt 1 still on record and already reviewed."""
    chain = build_chain(tmp_path)
    first_claim = chain.service.review_claim(
        task_id=chain.task_id,
        attempt_id=chain.attempt_id,
        reviewer_harness_id=REVIEWER,
    )
    chain.service.submit_review(
        task_id=chain.task_id,
        attempt_id=chain.attempt_id,
        reviewer_harness_id=REVIEWER,
        verdict="request_changes",
        reviewed_commit=chain.head_commit,
        review_revision=1,
        findings=[{"severity": "major", "message": "flag.txt 需要补齐说明"}],
        review_id=str(first_claim["review_id"]),
    )
    register_harness(chain.database, REWORKER, provider="openai")
    register_harness(chain.database, SECOND_REVIEWER, provider="anthropic")
    item = (
        ClaimService(chain.database)
        .claim(
            ClaimRequest(
                claim_request_id="cr-rework-review-guard",
                harness_id=REWORKER,
                task_ids=(chain.task_id,),
            )
        )
        .items[0]
    )
    assert item.outcome == OUTCOME_CLAIMED, item
    chain.service.start_task(
        task_id=chain.task_id,
        attempt_id=str(item.attempt_id),
        fencing_epoch=int(item.fencing_epoch),
        group_short="g1",
        worktrees=chain.manager,
    )
    worktree = chain.manager.workspace_for_attempt(str(item.attempt_id))
    assert worktree is not None
    head = commit_in(
        worktree,
        filename="flag.txt",
        content="ok\n",
        message="fix: flag.txt",
    )
    PublishProxy(chain.database, chain.repo).publish_task_branch(
        task_id=chain.task_id,
        attempt_id=str(item.attempt_id),
        branch=worktree.branch,
        commit=head,
        fencing_epoch=int(item.fencing_epoch),
        idempotency_key="pub-review-guard-rework",
    )
    chain.service.submit_result(
        task_id=chain.task_id,
        attempt_id=str(item.attempt_id),
        fencing_epoch=int(item.fencing_epoch),
        completion={"commit": head},
    )
    VerifyWorker(
        chain.database,
        chain.repo,
        policy(command=CHECK_FLAG),
        overlay_root=tmp_path / "ov-rework",
        evidence_root=tmp_path / "ev-rework",
    ).run(
        task_id=chain.task_id,
        attempt_id=str(item.attempt_id),
        commit=head,
        base_commit=chain.base_commit,
        verify_profile=PROFILE,
        fencing_epoch=int(item.fencing_epoch),
    )
    task = chain.database.read(
        "SELECT status, current_attempt_id FROM tasks WHERE task_id = ?",
        (chain.task_id,),
    )[0]
    assert str(task["status"]) == "awaiting_review"
    assert str(task["current_attempt_id"]) == str(item.attempt_id)
    assert str(item.attempt_id) != chain.attempt_id
    return chain, str(item.attempt_id), head


def test_claiming_a_superseded_attempt_is_refused(tmp_path):
    chain, _current_attempt, _head = _reworked_chain(tmp_path)

    with pytest.raises(Conflict) as caught:
        chain.service.review_claim(
            task_id=chain.task_id,
            attempt_id=chain.attempt_id,
            reviewer_harness_id=SECOND_REVIEWER,
        )

    assert caught.value.code == "review.attempt_not_current"
    assert (
        chain.database.read(
            "SELECT 1 FROM reviews WHERE task_id = ? AND attempt_id = ?"
            " AND reviewer_harness_id = ?",
            (chain.task_id, chain.attempt_id, SECOND_REVIEWER),
        )
        == []
    )
    assert (
        chain.database.read("SELECT status FROM tasks WHERE task_id = ?", (chain.task_id,))[0][
            "status"
        ]
        == "awaiting_review"
    )


def test_submitting_a_superseded_attempt_is_refused(tmp_path):
    chain, _current_attempt, _head = _reworked_chain(tmp_path)

    with pytest.raises(Conflict) as caught:
        chain.service.submit_review(
            task_id=chain.task_id,
            attempt_id=chain.attempt_id,
            reviewer_harness_id=SECOND_REVIEWER,
            verdict="approve",
            reviewed_commit=chain.head_commit,
            review_revision=1,
            findings=[],
        )

    assert caught.value.code == "review.attempt_not_current"
    # The stale approve must not move the task or emit an approve event.
    assert (
        chain.database.read("SELECT status FROM tasks WHERE task_id = ?", (chain.task_id,))[0][
            "status"
        ]
        == "awaiting_review"
    )
    assert (
        chain.database.read(
            "SELECT count(*) FROM task_events WHERE aggregate_id = ?" " AND event_name = 'approve'",
            (chain.task_id,),
        )[0][0]
        == 0
    )


def _approved_chain(tmp_path):
    chain = build_chain(tmp_path)
    claimed = chain.service.review_claim(
        task_id=chain.task_id,
        attempt_id=chain.attempt_id,
        reviewer_harness_id=REVIEWER,
    )
    payload = {
        "task_id": chain.task_id,
        "attempt_id": chain.attempt_id,
        "reviewer_harness_id": REVIEWER,
        "verdict": "approve",
        "reviewed_commit": chain.head_commit,
        "review_revision": 1,
        "findings": [],
        "review_id": str(claimed["review_id"]),
    }
    first = chain.service.submit_review(**payload)
    return chain, payload, first


def test_a_completed_review_replays_without_a_second_transition(tmp_path):
    chain, payload, first = _approved_chain(tmp_path)

    replay = chain.service.submit_review(**payload)

    assert replay["replayed"] is True
    assert replay["review_id"] == first["review_id"]
    assert replay["event"] == first["event"] == "approve"
    assert replay["seq"] == first["seq"]
    assert replay["review_rounds_exhausted"] is False
    assert replay["next"] == "approved"
    approve_events = chain.database.read(
        "SELECT count(*) FROM task_events WHERE aggregate_id = ?" " AND event_name = 'approve'",
        (chain.task_id,),
    )[0][0]
    assert approve_events == 1, "a retry must not append a second approve event"
    assert (
        chain.database.read("SELECT status FROM tasks WHERE task_id = ?", (chain.task_id,))[0][
            "status"
        ]
        == "approved"
    )


def test_a_different_payload_for_a_completed_review_is_a_stable_conflict(tmp_path):
    chain, payload, _first = _approved_chain(tmp_path)

    for change in (
        {"verdict": "request_changes", "findings": [{"message": "改主意了"}]},
        {"reviewed_commit": "0" * 40},
    ):
        with pytest.raises(Conflict) as caught:
            chain.service.submit_review(**{**payload, **change})
        assert caught.value.code == "review.idempotency_conflict"

    assert (
        chain.database.read("SELECT status FROM tasks WHERE task_id = ?", (chain.task_id,))[0][
            "status"
        ]
        == "approved"
    )
    assert (
        chain.database.read(
            "SELECT count(*) FROM task_events WHERE aggregate_id = ?"
            " AND event_name IN ('approve', 'request_changes')",
            (chain.task_id,),
        )[0][0]
        == 1
    )
