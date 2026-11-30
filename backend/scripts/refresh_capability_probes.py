"""把在线窗口的 capability probe 补一次 —— 运维兜底，不是平台逻辑。

probe 按 R10 §6 是**窗口自报**：正常由 ``formal_worker`` 每 300 秒发一次
（``probe_every_seconds``）。worker 没在跑的时候（开发机、停机窗口），探测面会
整天空白 —— 这个脚本是兜底：用每个窗口**自己的 token** 走同一条 HTTP 接口补发
一次，``self_reported_capabilities`` 取自它自己的注册记录（不编能力）。

不做两件事：

* **不伪造历史时间戳**：补的是"现在"，不是把过去 24 小时按小时填满。probe 参与
  ``degraded`` 判定，造一条"看起来像当时探测过"的记录，以后排查会误判。
* **不替代 worker**：真实的环境自检（CLI 在不在、能不能起）只有 worker 做得了。
  这里只是让探测面不至于整天空白。

用法::

    cd backend
    ../.venv/Scripts/python.exe scripts/refresh_capability_probes.py [--base-url URL] [--dry-run]

退出码：``0`` 每个在线窗口都有结果（无 token 的算跳过）；``1`` 后端不可达，或
一个都没发成功 —— 后者是真的坏了，不该被定时任务当成功吞掉。
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
import urllib.error
import urllib.request
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
REPO = BACKEND.parent
DEFAULT_DB = REPO / "data" / "state.db"
DEFAULT_KEY_DIR = REPO / "data"


def online_harnesses(db_path: Path) -> list[dict[str, object]]:
    """在线且已登记的窗口 + 它登记的能力。只读连接，不和后端抢写锁。"""
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            "SELECT h.harness_id, r.capabilities_json AS caps, r.adapter AS adapter,"
            " r.adapter_version AS version"
            " FROM harnesses h JOIN harness_registrations r"
            " ON r.harness_id = h.harness_id AND r.registration_version = h.registration_version"
            " WHERE h.removed_at IS NULL AND h.status = 'online'"
            " ORDER BY h.harness_id"
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


def send_probe(base_url: str, row: dict[str, object], token: str) -> tuple[int, dict | str]:
    body = {
        "harness_id": str(row["harness_id"]),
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


def backend_answers(base_url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{base_url}/health", timeout=5) as response:
            return response.status == 200
    except OSError:
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="http://127.0.0.1:8848")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--key-dir", type=Path, default=DEFAULT_KEY_DIR)
    parser.add_argument("--dry-run", action="store_true", help="只列会发哪些，不发请求")
    args = parser.parse_args()

    if not args.dry_run and not backend_answers(args.base_url):
        # 后端没起就先什么都不做：定时任务不该顺手把平台拉起来。
        print(f"[probe] 后端不可达（{args.base_url}），跳过这一轮。")
        return 1

    rows = online_harnesses(args.db)
    ok: list[str] = []
    skipped: list[str] = []
    failed: list[tuple[str, object]] = []
    for row in rows:
        harness_id = str(row["harness_id"])
        key_file = args.key_dir / f"{harness_id}.key"
        if not key_file.exists():
            skipped.append(harness_id)
            continue
        if args.dry_run:
            ok.append(harness_id)
            continue
        status, payload = send_probe(args.base_url, row, key_file.read_text().strip())
        if status == 200 and isinstance(payload, dict):
            ok.append(f"{harness_id}(degraded={payload.get('degraded')})")
        else:
            failed.append((harness_id, status, payload))

    print(
        f"[probe] 在线 {len(rows)} 个窗口：成功 {len(ok)}，"
        f"跳过 {len(skipped)}（无 token），失败 {len(failed)}"
    )
    for item in ok:
        print(f"  ok    {item}")
    for harness_id in skipped:
        print(f"  skip  {harness_id}（没有 {harness_id}.key）")
    for harness_id, status, payload in failed:
        print(f"  FAIL  {harness_id} -> {status} {payload}")

    if failed and not ok:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
