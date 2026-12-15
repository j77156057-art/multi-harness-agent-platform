"""盘点 data/archives/ 根目录的证据包（只读，绝不删除）。

    python -m scripts.archive_inventory            # 人读的表格
    python -m scripts.archive_inventory --json     # 机读

看什么：每个状态（merged / cancelled / escalated / 无 artifacts 行）占多少 GB、
多老、多少个大包。定保留期要的是「状态 × 年龄」的字节数，不是总数。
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
from app.scheduler.archive_report import archive_inventory  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="archive_inventory", description="归档证据包盘点（只读）")
    parser.add_argument("--json", action="store_true", help="输出原始 JSON")
    args = parser.parse_args(argv)

    report = archive_inventory(Database())
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    print(f"根目录 {report['root']}")
    print(
        f"bundle {report['bundles']['count']} 个 / {report['bundles']['mb']}MB"
        f"    patch {report['patches']['count']} 个 / {report['patches']['mb']}MB"
    )
    print(
        f"有 artifacts 行 {report['referenced']['count']} 个 / {report['referenced']['mb']}MB"
        f"    无记录 {report['unreferenced']['count']} 个 / {report['unreferenced']['mb']}MB"
        f"    登记了但盘上没文件 {report['artifact_rows_without_file']['count']} 个"
    )

    for title, key, width in (
        ("按任务状态", "by_status", 16),
        ("按年龄", "by_age", 10),
        ("按体积", "by_size", 10),
    ):
        print(f"\n{title}")
        for row in report[key]:
            print(f"  {str(row['key']):<{width}} {row['count']:>5} 个  {row['mb']:>8} MB")

    print("\n状态 × 年龄（前 10，按 MB）")
    for row in report["by_status_age"][:10]:
        print(f"  {row['status']:<16} {row['age']:<8} {row['count']:>5} 个  {row['mb']:>8} MB")

    print("\n最大的 5 个")
    for row in report["largest"]:
        print(f"  {row['mb']:>8} MB  {row['status']:<16} {row['file']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
