"""能力探测心跳：凭据文件名不参与身份判断，只认真实有效的 token。

历史遗留文件名（`game-pi.key`、`ledger-be.key` 等）和 `<harness_id>.key` 一样
要能补发；过期/吊销的 token 即使占着 `<harness_id>.key` 也不能被选中。
"""

from __future__ import annotations

from pathlib import Path

from app.adapter.protocol import HarnessRegistration
from app.adapter.registry import HarnessRegistry
from app.auth.tokens import TokenService, hash_token
from app.scheduler import probe_heartbeat as probe_mod
from app.scheduler.probe_heartbeat import _probe, probe_heartbeat
from scripts import refresh_capability_probes as probe_cli
from tests.claim_support import make_database, seed_project


def _rig(tmp_path: Path):
    database = make_database(tmp_path)
    seed_project(database)
    HarnessRegistry(database).register(
        HarnessRegistration(
            harness_id="pi",
            name="pi",
            provider="test",
            adapter="pi",
            adapter_version="1",
            capabilities=("implementation",),
            registration_version="r1",
        )
    )
    keys = tmp_path / "keys"
    keys.mkdir()
    return database, TokenService(database), keys


class _HealthResponse:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_a_nonstandard_key_filename_is_discovered_by_fingerprint(tmp_path):
    database, tokens, keys = _rig(tmp_path)
    token = tokens.issue(subject_type="harness", subject_id="pi")
    (keys / "ledger-be.key").write_text(token + "\n", encoding="utf-8")

    report = probe_heartbeat(database, base_url="http://127.0.0.1:1", key_dir=keys, dry_run=True)

    assert report["ok"] == ["pi(dry-run)"]
    assert report["skipped"] == []


def test_a_live_nonstandard_key_wins_over_a_revoked_exact_name(tmp_path, monkeypatch):
    database, tokens, keys = _rig(tmp_path)
    old = tokens.issue(subject_type="harness", subject_id="pi")
    tokens.revoke_fingerprint(fingerprint=hash_token(old)[:19], reason="rotated")
    fresh = tokens.issue(subject_type="harness", subject_id="pi")
    (keys / "pi.key").write_text(old + "\n", encoding="utf-8")
    (keys / "game-pi.key").write_text(fresh + "\n", encoding="utf-8")

    seen: dict[str, str] = {}

    def fake_probe(base_url, harness_id, token, row):
        seen[harness_id] = token
        return 200, {"degraded": False}

    monkeypatch.setattr(probe_mod, "_probe", fake_probe)
    monkeypatch.setattr(probe_mod.urllib.request, "urlopen", lambda *a, **k: _HealthResponse())

    report = probe_heartbeat(database, base_url="http://127.0.0.1:1", key_dir=keys)

    assert seen == {"pi": fresh}
    assert report["ok"] == ["pi(degraded=False)"]
    assert report["failed"] == []


def test_only_a_revoked_token_file_is_skipped(tmp_path):
    database, tokens, keys = _rig(tmp_path)
    old = tokens.issue(subject_type="harness", subject_id="pi")
    tokens.revoke_fingerprint(fingerprint=hash_token(old)[:19], reason="rotated")
    (keys / "pi.key").write_text(old + "\n", encoding="utf-8")

    report = probe_heartbeat(database, base_url="http://127.0.0.1:1", key_dir=keys, dry_run=True)

    assert report["ok"] == []
    assert report["skipped"] == ["pi"]


def test_a_non_json_200_is_a_failed_probe_not_an_exception(monkeypatch):
    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return b"<html>proxy login</html>"

    monkeypatch.setattr(probe_mod.urllib.request, "urlopen", lambda *a, **k: Response())

    status, detail = _probe(
        "http://127.0.0.1:1",
        "pi",
        "apt_" + "0" * 64,
        {"caps": "[]", "adapter": "pi", "version": "1"},
    )

    assert status == 0
    assert "not JSON" in str(detail)


def test_invalid_capabilities_json_is_reported_without_raising():
    status, detail = _probe(
        "http://127.0.0.1:1", "pi", "token", {"caps": "{broken", "adapter": "pi", "version": "1"}
    )
    assert status == 0
    assert "not valid JSON" in str(detail)


def test_the_refresh_script_is_red_when_nothing_was_probed(monkeypatch):
    monkeypatch.setattr(
        probe_cli,
        "probe_heartbeat",
        lambda *a, **k: {
            "reachable": True,
            "online": 1,
            "ok": [],
            "skipped": ["pi"],
            "failed": [],
        },
    )
    assert probe_cli.main([]) == 1


def test_the_refresh_script_is_green_only_with_at_least_one_success(monkeypatch):
    monkeypatch.setattr(
        probe_cli,
        "probe_heartbeat",
        lambda *a, **k: {
            "reachable": True,
            "online": 1,
            "ok": ["pi(degraded=False)"],
            "skipped": [],
            "failed": [],
        },
    )
    assert probe_cli.main([]) == 0
