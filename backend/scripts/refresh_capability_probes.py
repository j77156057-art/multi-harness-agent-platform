"""手工跑一次能力探测兜底（同一份实现，定时任务走 app.scheduler）。

正常由 ``python -m app.scheduler --loop`` 每 ``AP_PROBE_HEARTBEAT_SECONDS``（默认
6 小时）跑一次；这个脚本是"现在就跑一遍"的入口，逻辑完全共用
``app.scheduler.probe_heartbeat``，没有第二套实现。

用法::

    cd backend
    ../.venv/Scripts/python.exe scripts/refresh_capability_probes.py [--base-url URL] [--dry-run]

退出码：``0`` 后端可达且至少有一个窗口补成功；``1`` 后端不可达，或全部失败。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from app.db.connection import Database  # noqa: E402
from app.scheduler.probe_heartbeat import probe_heartbeat  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="补一次窗口能力探测")
    parser.add_argument("--base-url", default=None, help="默认取 settings.host:port")
    parser.add_argument("--key-dir", type=Path, default=None, help="默认 settings.data_dir")
    parser.add_argument("--dry-run", action="store_true", help="只列会发哪些，不发请求")
    args = parser.parse_args(argv)

    report = probe_heartbeat(
        Database(), base_url=args.base_url, key_dir=args.key_dir, dry_run=args.dry_run
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if not report.get("reachable"):
        print("[probe] 后端不可达，本轮没有补发。", file=sys.stderr)
        return 1
    if not report.get("ok"):
        print("[probe] 本轮没有任何窗口补成功（全部跳过或失败）。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
