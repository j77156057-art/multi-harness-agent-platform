"""Group roster is an admission list once populated, not only a display list.

Legacy groups with no group_members rows stay unrestricted. With a roster,
non-members cannot claim work, claim/submit reviews, or renew an owner lease;
administrators and human reviewers are exempt.
"""

from __future__ import annotations

import pytest

from app.auth.tokens import TokenService
from app.claim.service import ClaimService
from app.config import settings
from app.spec import TaskStatus
from app.tasks.service import Conflict
from tests.api_support import bootstrap, make_client, publish_plan
from tests.claim_support import make_database, seed_project, seed_task
from tests.merge_support import HARNESS, REVIEWER, build_chain, register_harness


def test_claim_eligibility_enforces_a_populated_roster(tmp_path, monkeypatch):
    database = make_database(tmp_path)
    seed_project(database)
    seed_task(database)
    register_harness(database, "member-window", provider="openai")
    register_harness(database, "outsider-window", provider="openai")
    task = database.read("SELECT * FROM tasks WHERE task_id = 'T-1'")[0]

    with database.connect() as conn:
        # Empty roster: legacy groups stay unrestricted.
        assert ClaimService.eligibility(conn, task, "outsider-window")[0] is None

    with database.transaction() as conn:
        conn.execute(
            "INSERT INTO group_members(group_id, harness_id, role, added_at)"
            " VALUES ('G-1', 'member-window', 'member', '2026-12-28T00:00:00+00:00')"
        )

    with database.connect() as conn:
        assert ClaimService.eligibility(conn, task, "member-window")[0] is None
        assert ClaimService.eligibility(conn, task, "outsider-window")[0] == "not_in_group"

        # Administrator windows are authorized by AP_ADMIN_SUBJECTS, not the roster.
        monkeypatch.setattr(settings, "admin_subjects", frozenset({"outsider-window"}))
        assert ClaimService.eligibility(conn, task, "outsider-window")[0] is None


def test_review_claim_and_submit_require_group_membership(tmp_path, monkeypatch):
    chain = build_chain(tmp_path)
    group_id = str(
        chain.database.read("SELECT group_id FROM tasks WHERE task_id = ?", (chain.task_id,))[0][
            "group_id"
        ]
    )
    with chain.database.transaction() as conn:
        conn.execute(
            "INSERT INTO group_members(group_id, harness_id, role, added_at)"
            " VALUES (?, ?, 'member', '2026-12-28T00:00:00+00:00')",
            (group_id, HARNESS),
        )

    with pytest.raises(Conflict) as blocked_claim:
        chain.service.review_claim(
            task_id=chain.task_id,
            attempt_id=chain.attempt_id,
            reviewer_harness_id=REVIEWER,
        )
    assert blocked_claim.value.code == "review.not_in_group"

    # Put the reviewer on the roster for the claim, then remove it before submit.
    with chain.database.transaction() as conn:
        conn.execute(
            "INSERT INTO group_members(group_id, harness_id, role, added_at)"
            " VALUES (?, ?, 'member', '2026-12-28T00:00:00+00:00')",
            (group_id, REVIEWER),
        )
    claimed = chain.service.review_claim(
        task_id=chain.task_id,
        attempt_id=chain.attempt_id,
        reviewer_harness_id=REVIEWER,
    )
    with chain.database.transaction() as conn:
        conn.execute(
            "DELETE FROM group_members WHERE group_id = ? AND harness_id = ?",
            (group_id, REVIEWER),
        )
    with pytest.raises(Conflict) as blocked_submit:
        chain.service.submit_review(
            task_id=chain.task_id,
            attempt_id=chain.attempt_id,
            reviewer_harness_id=REVIEWER,
            verdict="approve",
            reviewed_commit=chain.head_commit,
            review_revision=1,
            findings=[],
            review_id=str(claimed["review_id"]),
        )
    assert blocked_submit.value.code == "review.not_in_group"


def test_an_admin_reviewer_is_exempt_from_the_roster(tmp_path, monkeypatch):
    chain = build_chain(tmp_path)
    group_id = str(
        chain.database.read("SELECT group_id FROM tasks WHERE task_id = ?", (chain.task_id,))[0][
            "group_id"
        ]
    )
    with chain.database.transaction() as conn:
        conn.execute(
            "INSERT INTO group_members(group_id, harness_id, role, added_at)"
            " VALUES (?, ?, 'member', '2026-12-28T00:00:00+00:00')",
            (group_id, HARNESS),
        )
    monkeypatch.setattr(settings, "admin_subjects", frozenset({REVIEWER}))

    claimed = chain.service.review_claim(
        task_id=chain.task_id,
        attempt_id=chain.attempt_id,
        reviewer_harness_id=REVIEWER,
    )
    assert claimed["review_id"]


def test_heartbeat_is_refused_after_the_owner_leaves_the_roster(tmp_path, monkeypatch):
    client, database = make_client(tmp_path)
    register_harness(database, "harness-1", provider="openai")
    bootstrap(client)
    publish_plan(client, tasks=[{"id": "T-1"}])
    approved = client.post("/api/v1/plans/PL-1/approve", json={"decided_by": "human-1"})
    assert approved.status_code == 200, approved.text
    claimed = client.post(
        "/api/v1/adapter/claim",
        json={"claim_request_id": "cr-1", "harness_id": "harness-1", "task_ids": ["T-1"]},
    )
    assert claimed.status_code == 200, claimed.text
    item = claimed.json()["items"][0]
    assert item["outcome"] == "claimed"

    added = client.post("/api/v1/groups/G-1/members", json={"harness_id": "some-other-window"})
    assert added.status_code == 200, added.text

    payload = {
        "task_id": "T-1",
        "attempt_id": item["attempt_id"],
        "lease_token": item["lease_token"],
        "fencing_epoch": item["fencing_epoch"],
    }
    monkeypatch.setattr(settings, "auth_mode", "enforce")
    token = TokenService(database).issue(subject_type="harness", subject_id="harness-1")
    headers = {"Authorization": f"Bearer {token}"}

    refused = client.post("/api/v1/adapter/heartbeat", json=payload, headers=headers)
    assert refused.status_code == 403, refused.text
    assert refused.json()["error"]["code"] == "auth.permission_denied"

    with database.transaction() as conn:
        conn.execute(
            "INSERT INTO group_members(group_id, harness_id, role, added_at)"
            " VALUES ('G-1', 'harness-1', 'member', '2026-12-28T00:00:00+00:00')"
        )
    allowed = client.post("/api/v1/adapter/heartbeat", json=payload, headers=headers)
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["lease_until"] > item["lease_until"]


def test_task_status_import_is_used_for_typing_guard():
    # Keep the TaskStatus import meaningful for readers of this test module.
    assert TaskStatus.VERIFYING.value == "verifying"
