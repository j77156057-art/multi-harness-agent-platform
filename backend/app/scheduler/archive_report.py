"""`data/archives/` 根目录的**只读**盘点：哪些证据包占着空间、分别属于什么状态。

这里刻意**没有删除路径**。根目录下按 attempt 命名的 `.bundle`/`.patch` 是"这条活
干过什么"的唯一凭据，删它要人拍板；这一模块只回答"如果要定保留期，该按什么切"：

- 有 `artifacts` 行的包 → 能追到 attempt，再追到任务状态（`merged` / `cancelled` /
  `escalated` …）；
- 没有行的包 → 只能是"无记录"，说明它们比 `artifacts` 表还老，或者记录被清过；
- 按 mtime 分龄、按体积分档：决定"多久之后可以删"需要的是「状态 × 年龄」的字节数，
  而不是总数。

和 `archive_gc` 分开两个模块，是有意的：那个删，这个只看。把两者塞进一个文件，
迟早有人顺手把这里的循环改成 `unlink()`。
"""

from __future__ import annotations

from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.config import settings
from app.db.connection import Database

#: 年龄分档（天）。左闭右开，最后一档无上界。
AGE_BUCKETS: tuple[tuple[str, float, float | None], ...] = (
    ("0-7d", 0.0, 7.0),
    ("7-30d", 7.0, 30.0),
    ("30-90d", 30.0, 90.0),
    (">90d", 90.0, None),
)

#: 体积分档（MB）。
SIZE_BUCKETS: tuple[tuple[str, float, float | None], ...] = (
    ("<1MB", 0.0, 1.0),
    ("1-10MB", 1.0, 10.0),
    ("10-50MB", 10.0, 50.0),
    (">=50MB", 50.0, None),
)

#: 报告里"最大几个"列几条。
_LARGEST = 5


def _bucket(value: float, buckets: tuple[tuple[str, float, float | None], ...]) -> str:
    for label, low, high in buckets:
        if value >= low and (high is None or value < high):
            return label
    return buckets[-1][0]


def archive_inventory(
    database: Database, *, now: datetime | None = None, root: Path | None = None
) -> dict[str, Any]:
    """盘点根目录下的证据包。**只读**：不删、不改、不改 mtime。"""
    moment = now or datetime.now(UTC)
    base = Path(root) if root is not None else Path(settings.data_dir) / "archives"
    payload: dict[str, Any] = {
        "root": str(base),
        "generated_at": moment.isoformat(),
        "age_buckets": [label for label, _low, _high in AGE_BUCKETS],
        "size_buckets": [label for label, _low, _high in SIZE_BUCKETS],
    }
    if not base.is_dir():
        empty = {"count": 0, "mb": 0.0}
        return {
            **payload,
            "bundles": dict(empty),
            "patches": dict(empty),
            "referenced": dict(empty),
            "unreferenced": dict(empty),
            "by_status": [],
            "by_age": [],
            "by_size": [],
            "by_status_age": [],
            "largest": [],
            "artifact_rows_without_file": {"count": 0, "sample": []},
        }

    references = {
        str(row["attempt_id"]): str(row["task_id"])
        for row in database.read(
            "SELECT attempt_id, task_id FROM artifacts WHERE kind = 'git_bundle'"
        )
    }
    statuses = {
        str(row["task_id"]): str(row["status"])
        for row in database.read("SELECT task_id, status FROM tasks")
    }

    total_count = total_bytes = 0
    patch_count = patch_bytes = 0
    referenced = {"count": 0, "bytes": 0}
    unreferenced = {"count": 0, "bytes": 0}
    by_status: dict[str, dict[str, int]] = defaultdict(lambda: {"count": 0, "bytes": 0})
    by_age: dict[str, dict[str, int]] = defaultdict(lambda: {"count": 0, "bytes": 0})
    by_size: dict[str, dict[str, int]] = defaultdict(lambda: {"count": 0, "bytes": 0})
    matrix: dict[tuple[str, str], dict[str, int]] = defaultdict(lambda: {"count": 0, "bytes": 0})
    largest: list[dict[str, Any]] = []
    missing_rows: list[str] = []

    for path in base.iterdir():
        if not path.is_file():
            continue
        try:
            stat = path.stat()
        except FileNotFoundError:
            continue
        if path.suffix == ".patch":
            patch_count += 1
            patch_bytes += stat.st_size
            continue
        if path.suffix != ".bundle":
            continue

        attempt_id = path.stem
        size = stat.st_size
        age_days = max(
            0.0, (moment - datetime.fromtimestamp(stat.st_mtime, UTC)).total_seconds() / 86400
        )
        task_id = references.get(attempt_id)
        if task_id is None:
            label = "无 artifacts 行"
            unreferenced["count"] += 1
            unreferenced["bytes"] += size
        else:
            label = statuses.get(task_id, "任务已删除")
            referenced["count"] += 1
            referenced["bytes"] += size

        age_label = _bucket(age_days, AGE_BUCKETS)
        for bucket, key in (
            (by_status, label),
            (by_age, age_label),
            (by_size, _bucket(size / 1024 / 1024, SIZE_BUCKETS)),
        ):
            bucket[key]["count"] += 1
            bucket[key]["bytes"] += size
        matrix[(label, age_label)]["count"] += 1
        matrix[(label, age_label)]["bytes"] += size

        total_count += 1
        total_bytes += size
        largest.append({"file": path.name, "status": label, "mb": round(size / 1024 / 1024, 1)})
        missing_rows.append(attempt_id)

    # artifacts 里登记了、盘上却没文件：不是这次要清的，但值得一眼看见。
    absent = sorted(set(references) - set(missing_rows))
    largest.sort(key=lambda item: item["mb"], reverse=True)

    def _rows(source: dict[str, dict[str, int]], order: list[str] | None = None):
        if order is None:
            pairs = sorted(source.items(), key=lambda pair: pair[1]["bytes"], reverse=True)
        else:
            # 给了顺序就照给定的排（年龄/体积档位本身有先后，不该按字节重排）。
            pairs = [(key, source.get(key, {"count": 0, "bytes": 0})) for key in order]
        return [
            {"key": key, "count": values["count"], "mb": round(values["bytes"] / 1024 / 1024, 1)}
            for key, values in pairs
        ]

    return {
        **payload,
        "bundles": {"count": total_count, "mb": round(total_bytes / 1024 / 1024, 1)},
        "patches": {"count": patch_count, "mb": round(patch_bytes / 1024 / 1024, 1)},
        "referenced": {
            "count": referenced["count"],
            "mb": round(referenced["bytes"] / 1024 / 1024, 1),
        },
        "unreferenced": {
            "count": unreferenced["count"],
            "mb": round(unreferenced["bytes"] / 1024 / 1024, 1),
        },
        "by_status": _rows(by_status),
        "by_age": _rows(by_age, [label for label, _l, _h in AGE_BUCKETS]),
        "by_size": _rows(by_size, [label for label, _l, _h in SIZE_BUCKETS]),
        "by_status_age": [
            {
                "status": status,
                "age": age,
                "count": values["count"],
                "mb": round(values["bytes"] / 1024 / 1024, 1),
            }
            for (status, age), values in sorted(
                matrix.items(), key=lambda pair: pair[1]["bytes"], reverse=True
            )
        ],
        "largest": largest[:_LARGEST],
        "artifact_rows_without_file": {"count": len(absent), "sample": absent[:5]},
    }


def archive_inventory_job(database: Database) -> dict[str, object]:
    """周期任务入口（每天一次）：把摘要打进一行 JSON，明细只在人手跑脚本时看。"""
    report = archive_inventory(database)
    return {
        "bundles": report["bundles"],
        "patches": report["patches"],
        "unreferenced": report["unreferenced"],
        "top_status": report["by_status"][:3],
        "top_status_age": report["by_status_age"][:3],
        "artifact_rows_without_file": report["artifact_rows_without_file"]["count"],
    }
