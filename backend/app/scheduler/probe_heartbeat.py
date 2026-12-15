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

from app.auth.tokens import read_credential_files
from app.config import settings
from app.db.connection import Database

#: 兜底任务的默认周期：6 小时。比 worker 的 300 秒粗得多 —— 它只是让探测面不至于
#: 整天空白，不是替代心跳。
DEFAULT_EVERY_SECONDS = 6 * 60 * 60


def _probe(
    base_url: str, harness_id: str, token: str, row: dict[str, object]
) -> tuple[int, object]:
    try:
        capabilities = json.loads(str(row["caps"] or "[]"))
    except ValueError:
        return 0, "registration capabilities_json is not valid JSON"
    if not isinstance(capabilities, list):
        return 0, "registration capabilities_json is not a list"
    body = {
        "harness_id": harness_id,
        "adapter": str(row["adapter"] or "unknown"),
        "adapter_version": str(row["version"] or "1.0.0"),
        "self_reported_capabilities": capabilities,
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
        return exc.code, exc.read().decode(errors="replace")[:200]
    except OSError as exc:
        return 0, str(exc)[:200]
    except ValueError as exc:
        # 200 但不是 JSON（代理页/误配的反向代理）：记成这一条失败，别把整轮任务打断。
        return 0, f"response is not JSON: {exc}"


def _key_for_harness(database: Database, key_dir: Path) -> dict[str, tuple[Path, str]]:
    """harness_id -> (凭据文件, 明文)。只认该窗口**仍然有效**的那把凭据。

    文件名不参与身份判断（历史遗留 `game-pi.key`、`ledger-*.key`）；按
    ``auth_tokens`` 里的哈希把在线窗口与磁盘上的 ``*.key`` 对上。同一个窗口有
    多把有效凭据时优先 ``<harness_id>.key``，其次按查询顺序取第一把。
    """
    files = read_credential_files(key_dir)
    if not files:
        return {}
    rows = database.read(
        "SELECT subject_id, token_hash FROM auth_tokens"
        " WHERE subject_type = 'harness' AND revoked_at IS NULL"
        " ORDER BY subject_id, created_at DESC, token_hash"
    )
    candidates: dict[str, list[tuple[Path, str]]] = {}
    for row in rows:
        hit = files.get(str(row["token_hash"])[:19])
        if hit is not None:
            candidates.setdefault(str(row["subject_id"]), []).append(hit)
    chosen: dict[str, tuple[Path, str]] = {}
    for harness_id, options in candidates.items():
        exact = next(
            (item for item in options if item[0].name == f"{harness_id}.key"),
            None,
        )
        chosen[harness_id] = exact or options[0]
    return chosen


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
    keys = Path(key_dir) if key_dir is not None else settings.data_dir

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
    tokens = _key_for_harness(database, keys)
    for row in rows:
        harness_id = str(row["harness_id"])
        chosen = tokens.get(harness_id)
        if chosen is None:
            skipped.append(harness_id)
            continue
        if dry_run:
            ok.append(f"{harness_id}(dry-run)")
            continue
        status, payload = _probe(base, harness_id, chosen[1], dict(row))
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
