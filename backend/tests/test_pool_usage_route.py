"""轻量用量接口：只返回 usage 与 timeline，不触发名册 / 余额探测。"""

from __future__ import annotations

from app.adapter.protocol import HarnessRegistration
from app.adapter.registry import HarnessRegistry
from app.auth.tokens import TokenService
from app.config import settings
from app.pool.service import PoolService
from tests.api_support import make_client


def test_pool_usage_is_lightweight_and_harness_only(tmp_path, monkeypatch):
    client, database = make_client(tmp_path)
    HarnessRegistry(database).register(
        HarnessRegistration(
            harness_id="h-A",
            name="h-A",
            provider="openai",
            adapter="codex",
            adapter_version="1.0",
            capabilities=("implementation",),
            registration_version="reg-1",
        )
    )
    monkeypatch.setattr(settings, "auth_mode", "enforce")
    human = TokenService(database).issue(subject_type="human", subject_id="operator")
    harness = TokenService(database).issue(subject_type="harness", subject_id="h-A")

    def expensive(*_args, **_kwargs):  # noqa: ANN002, ANN003
        raise AssertionError("usage route must not run roster/inventory probes")

    monkeypatch.setattr(PoolService, "rosters", expensive)
    monkeypatch.setattr(PoolService, "inventory", expensive)

    refused = client.get("/api/v1/pool/usage", headers={"Authorization": f"Bearer {human}"})
    assert refused.status_code == 403
    allowed = client.get("/api/v1/pool/usage", headers={"Authorization": f"Bearer {harness}"})
    assert allowed.status_code == 200
    body = allowed.json()
    assert set(body) == {"usage", "timeline"}
    assert "consumers" in body["usage"]
    assert len(body["timeline"]["buckets"]) == 24
