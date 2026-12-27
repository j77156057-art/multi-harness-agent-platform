"""Usage snapshots are cached until the ledger files change."""

from __future__ import annotations

import json
from datetime import UTC, datetime

from app.pool.service import PoolService


def _usage_line(consumer: str = "harness/claude-dev") -> str:
    return json.dumps(
        {
            "at": datetime.now(UTC).isoformat(),
            "upstream": "anthropic",
            "model": "claude-sonnet-4",
            "consumer": consumer,
            "prompt_tokens": 100,
            "completion_tokens": 40,
            "cached_tokens": 20,
            "tier": "free",
            "credits": 0.0,
        }
    )


def test_usage_summary_and_timeline_reuse_cache_until_ledgers_change(tmp_path, monkeypatch):
    pool_dir = tmp_path / "pool"
    pool_dir.mkdir()
    usage = pool_dir / "usage.jsonl"
    usage.write_text(_usage_line() + "\n", encoding="utf-8")
    service = PoolService(usage_path=usage, home=tmp_path)
    counts = {"summary": 0, "timeline": 0}
    summary = service._usage_summary_compute
    timeline = service._usage_timeline_compute

    def counted_summary():
        counts["summary"] += 1
        return summary()

    def counted_timeline(*, hours: int = 24):
        counts["timeline"] += 1
        return timeline(hours=hours)

    monkeypatch.setattr(service, "_usage_summary_compute", counted_summary)
    monkeypatch.setattr(service, "_usage_timeline_compute", counted_timeline)

    first_summary = service.usage_summary()
    first_timeline = service.usage_timeline()
    assert counts == {"summary": 1, "timeline": 1}
    assert first_summary["requests"] == 1
    assert sum(bucket["requests"] for bucket in first_timeline["buckets"]) == 1

    # Polling an unchanged ledger must not parse it again.
    again = service.usage_summary()
    assert counts == {"summary": 1, "timeline": 1}
    assert again == first_summary
    # Callers receive a copy, so mutating the returned dict cannot poison the cache.
    again["requests"] = 999
    assert service.usage_summary()["requests"] == 1

    with usage.open("a", encoding="utf-8") as handle:
        handle.write(_usage_line("harness/qoder-review") + "\n")
    refreshed = service.usage_summary()
    assert counts["summary"] == 2
    assert refreshed["requests"] == 2
    service.usage_timeline()
    assert counts["timeline"] == 2
