"""数据目录的盘点 / 备份 / 清理（运维脚本，不走 HTTP）。

用法（在 backend 目录下）::

    python scripts/data_lifecycle.py inventory
    python scripts/data_lifecycle.py backup [--backups-dir DIR]
    python scripts/data_lifecycle.py restore BACKUP_DIR [--target-dir DIR]
    python scripts/data_lifecycle.py prune [--trace-days 30] [--key-days 7]

默认读写 ``settings.data_dir``（``AP_DATA_DIR`` 可覆盖）。备份不包含 ``*.key``：
凭据文件丢了可重签，不复制进备份目录。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from app.config import settings  # noqa: E402
from app.data_lifecycle import (  # noqa: E402
    backup_data,
    inventory,
    prune_artifacts,
    restore_backup,
)
from app.db.connection import Database  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="data_lifecycle", description="data dir odds and ends")
    parser.add_argument("--data-dir", default=None, help="默认 settings.data_dir")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("inventory", help="统计 data 目录占用")
    p_backup = sub.add_parser("backup", help="备份 state.db 与 archives/assistant")
    p_backup.add_argument("--backups-dir", default=None)
    p_backup.add_argument("--keep", type=int, default=settings.data_backup_keep)
    p_restore = sub.add_parser(
        "restore", help="把一份备份校验后展开到新的空目录（不覆盖线上 data）"
    )
    p_restore.add_argument("backup_dir")
    p_restore.add_argument("--target-dir", default=None)
    p_prune = sub.add_parser("prune", help="按保留策略清理助手 trace / 孤儿 live / 失效 key")
    p_prune.add_argument("--trace-days", type=int, default=settings.assistant_trace_keep_days)
    p_prune.add_argument("--key-days", type=int, default=7)
    args = parser.parse_args(argv)

    data_dir = Path(args.data_dir) if args.data_dir else settings.data_dir
    database = Database(data_dir / "state.db")
    if args.command == "inventory":
        payload = inventory(database, data_dir=data_dir)
    elif args.command == "backup":
        payload = backup_data(
            database,
            data_dir=data_dir,
            backups_dir=Path(args.backups_dir) if args.backups_dir else None,
            keep=args.keep,
        )
    elif args.command == "restore":
        target = (
            Path(args.target_dir)
            if args.target_dir
            else data_dir / "restore" / Path(args.backup_dir).name
        )
        payload = restore_backup(args.backup_dir, target_dir=target)
    else:
        payload = prune_artifacts(
            database,
            data_dir=data_dir,
            trace_keep_days=args.trace_days,
            key_keep_days=args.key_days,
        )
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
