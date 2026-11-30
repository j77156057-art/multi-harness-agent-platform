"""窗口能力探测的心跳兜底 —— 平台侧定时执行的那一半。

probe 按 R10 §6 是**窗口自报**，正常由 ``formal_worker`` 每 300 秒发一次。worker
不在跑的时候（开发机、停机窗口），探测面会整天空白：2026-11-29 07:57 之后一条
都没有，就是这么来的。

这里做的是**代按按钮**，不是替它自报：用每个窗口**自己的 token** 走同一条
``POST /api/v1/adapter/probe``，``self_reported_capabilities`` 取自它自己的注册
记录。平台不新增能力、不改 effective 集合 —— 判降级的仍然是 registry。

两件刻意不做的事：

* **不伪造历史时间戳**：写进去的是"现在"。probe 参与 ``degraded`` 判定，补一条
  "看起来像当时探测过"的记录，以后排查会误判。
* **不替代 worker 的真实自检**：CLI 在不在、能不能起，只有 worker 知道。

后端不可达时返回 ``reachable=False``，不抛异常 —— 定时任务不该因为后端没起就把
整轮 sweep 打断。
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path

from app.config import settings
from app.db.connection import Database

#: 兜底任务的默认周期：6 小时。比 worker 的 300 秒粗得多 —— 它只是让探测面不至于
#: 整天空白，不是替代心跳。
DEFAULT_EVERY_SECONDS = 6 * 60 * 60


def _probe(
    base_url: str, harness_id: str, token: str, row: dict[str, object]
) -> tuple[int, object]:
    body = {
        "harness_id": harness_id,
        "adapter": str(row["adapter"] or "unknown"),
        "adapter_version": str(row["version"] or "1.0.0"),
        "self_reported_capabilities": json.loads(str(row["caps"] or "[]")),
    }
    request = urllib.request.Request(
        f"{base_url}/api/v1/adapter/probe",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()[:200]
    except OSError as exc:
        return 0, str(exc)


def probe_heartbeat(
    database: Database,
    *,
    base_url: str | None = None,
    key_dir: Path | None = None,
    dry_run: bool = False,
) -> dict[str, object]:
    """给每个在线窗口补一次探测，返回一份摘要（不抛异常）。

    ``dry_run`` 只列会发哪些，不发请求也不探后端存活 —— 给运维先看一眼用。
    """
    base = base_url or f"http://{settings.host}:{settings.port}"
    keys = key_dir or settings.data_dir

    if not dry_run:
        try:
            with urllib.request.urlopen(f"{base}/health", timeout=5) as response:
                reachable = response.status == 200
        except OSError:
            reachable = False
        if not reachable:
            return {
                "reachable": False,
                "base_url": base,
                "online": 0,
                "ok": [],
                "skipped": [],
                "failed": [],
            }

    rows = database.read(
        "SELECT h.harness_id, r.capabilities_json AS caps, r.adapter AS adapter,"
        " r.adapter_version AS version"
        " FROM harnesses h JOIN harness_registrations r"
        " ON r.harness_id = h.harness_id AND r.registration_version = h.registration_version"
        " WHERE h.removed_at IS NULL AND h.status = 'online' ORDER BY h.harness_id"
    )
    ok: list[str] = []
    skipped: list[str] = []
    failed: list[dict[str, object]] = []
    for row in rows:
        harness_id = str(row["harness_id"])
        key_file = keys / f"{harness_id}.key"
        if not key_file.exists():
            skipped.append(harness_id)
            continue
        if dry_run:
            ok.append(f"{harness_id}(dry-run)")
            continue
        status, payload = _probe(base, harness_id, key_file.read_text().strip(), dict(row))
        if status == 200 and isinstance(payload, dict):
            ok.append(f"{harness_id}(degraded={payload.get('degraded')})")
        else:
            failed.append(
                {"harness_id": harness_id, "status": status, "detail": str(payload)[:120]}
            )
    return {
        "reachable": True,
        "base_url": base,
        "online": len(rows),
        "ok": ok,
        "skipped": skipped,
        "failed": failed,
        "dry_run": dry_run,
    }
