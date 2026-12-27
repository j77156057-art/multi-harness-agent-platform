"""Group roster membership checks shared by claim, review and owner writes.

``group_members`` is the project group roster. A group with no roster rows is
a legacy group (or a test fixture): it stays unrestricted, so existing projects
and direct API callers keep working. Once a roster exists, work-facing actions
require the harness to be on it: claiming new work, claiming/submitting a
review, and owner-scoped writes (heartbeat, start, submit, ...).

Administrator windows (``AP_ADMIN_SUBJECTS``) and human reviewers are exempt.
``role`` on the roster row is currently an informational label; administrator
powers still come from the token policy plus ``AP_ADMIN_SUBJECTS``. Removing a
member blocks its next guarded action; a running worker still has to be
stopped through the existing stop/provision tooling.
"""

from __future__ import annotations

import sqlite3

from app.config import settings


def _roster_ids(conn: sqlite3.Connection, group_id: str) -> set[str]:
    return {
        str(row[0])
        for row in conn.execute(
            "SELECT harness_id FROM group_members WHERE group_id = ?", (str(group_id),)
        ).fetchall()
    }


def is_admin_window(harness_id: str) -> bool:
    admins = getattr(settings, "admin_subjects", frozenset())
    return str(harness_id or "") in {str(item) for item in admins}


def harness_allowed_in_group(
    conn: sqlite3.Connection,
    *,
    group_id: str | None,
    harness_id: str | None,
    allow_admin: bool = True,
) -> bool:
    """Whether a harness may act in this group (empty roster = unrestricted)."""
    ident = str(harness_id or "").strip()
    if not ident or not group_id:
        return True
    if allow_admin and is_admin_window(ident):
        return True
    roster = _roster_ids(conn, group_id)
    return not roster or ident in roster


def roster_members(conn: sqlite3.Connection, group_id: str) -> set[str]:
    """Raw roster ids (role/hidden-subject filtering is a read-side concern)."""
    return _roster_ids(conn, group_id)
