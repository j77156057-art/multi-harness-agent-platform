"""证据包的保留期：**只**删 `abandoned`/`cancelled` 且超龄的 `.bundle`。

范围刻意窄到三条同时成立才动手：

1. 任务状态是 ``abandoned`` 或 ``cancelled`` —— 这两种"没人会再回头要代码"；
   ``merged`` 虽然也是终态，但它是**交付过的**，留着；``escalated`` 还有人在等裁决。
2. 文件 mtime 超过 ``archive_prune_days``（默认 30 天）。
3. 只删 ``.bundle``，**不删 ``.patch``**：patch 是 diff（平均 250KB），是代码层面
   最后的记录；bundle 才是那几个 59MB 的大头。

`artifacts` 行**不删**。行是台账，文件是物件：删了物件就把行留成墓碑，比"行还在、
文件没了"更诚实 —— 盘点里的 ``artifact_rows_without_file`` 就是给这种情况留的。
反过来更糟：删行之后，谁也说不清这个 attempt 当年到底有没有打过包。

默认 ``archive_prune_enabled = False``：**只报不删**。要先看过一轮"本来会删哪些、
多少 MB"，人确认之后再打开开关。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path

from app.config import settings
from app.db.connection import Database
from app.git.repo import CanonicalRepo
from app.scheduler.report import SweepReport

#: 只有这两种状态算"没人会再要代码"。merged 是交付过的，escalated 有人在等。
PRUNE_STATUSES = frozenset({"abandoned", "cancelled"})

#: 报告里最多列几条路径。
_REPORT_LIMIT = 10


def sweep_archive_prune(
    database: Database,
    now: datetime,
    repo: CanonicalRepo | None = None,
    *,
    dry_run: bool = False,
) -> SweepReport:
    """删掉超龄的 abandoned/cancelled 证据 bundle（默认只报）。

    ``dry_run=True`` 或 ``settings.archive_prune_enabled=False`` 时只统计。
    """
    retain_days = int(settings.archive_prune_days)
    root = Path(settings.data_dir) / "archives"
    applying = bool(settings.archive_prune_enabled) and not dry_run
    detail: dict[str, object] = {
        "retain_days": retain_days,
        "root": str(root),
        "statuses": sorted(PRUNE_STATUSES),
        "applying": applying,
    }
    # 与 archive_gc 同一条闸：只动这个库自己的 data_dir。2026-12-02 的教训是
    # 测试里拿 tmp 库跑 sweeps、settings.data_dir 还是仓库，结果删了生产文件。
    if Path(settings.data_dir).resolve() != Path(database.path).resolve().parent:
        return SweepReport(
            "archive_prune",
            0,
            {
                **detail,
                "candidates": {"count": 0, "mb": 0.0},
                "removed": {"count": 0, "mb": 0.0},
                "skipped": [
                    {
                        "reason": "data_dir 不是这个库所在的目录，不扫（防止测试/别的库误删）",
                        "data_dir": str(settings.data_dir),
                        "db_dir": str(Path(database.path).resolve().parent),
                    }
                ],
            },
        )

    cutoff = now - timedelta(days=retain_days)
    cutoff_ts = cutoff.timestamp()
    detail["cutoff"] = cutoff.isoformat()
    if not root.is_dir():
        return SweepReport(
            "archive_prune",
            0,
            {**detail, "candidates": {"count": 0, "mb": 0.0}, "removed": {"count": 0, "mb": 0.0}},
        )

    statuses = {
        str(row["task_id"]): str(row["status"])
        for row in database.read("SELECT task_id, status FROM tasks")
    }
    references = {
        str(row["attempt_id"]): str(row["task_id"])
        for row in database.read(
            "SELECT attempt_id, task_id FROM artifacts WHERE kind = 'git_bundle'"
        )
    }

    candidates: list[Path] = []
    candidate_bytes = 0
    for path in sorted(root.glob("*.bundle")):
        try:
            stat = path.stat()
        except FileNotFoundError:
            continue
        if stat.st_mtime >= cutoff_ts:
            continue
        task_id = references.get(path.stem)
        if task_id is None or statuses.get(task_id) not in PRUNE_STATUSES:
            continue
        candidates.append(path)
        candidate_bytes += stat.st_size

    removed: list[str] = []
    removed_bytes = 0
    skipped: list[dict[str, str]] = []
    if applying:
        for path in candidates:
            try:
                size = path.stat().st_size
                path.unlink()
            except FileNotFoundError:
                continue
            except OSError as exc:
                skipped.append({"path": str(path), "reason": f"{type(exc).__name__}: {exc}"})
                continue
            removed.append(str(path))
            removed_bytes += size

    detail["candidates"] = {"count": len(candidates), "mb": round(candidate_bytes / 1024 / 1024, 1)}
    detail["removed"] = {"count": len(removed), "mb": round(removed_bytes / 1024 / 1024, 1)}
    if applying:
        if removed:
            detail["removed_sample"] = removed[:_REPORT_LIMIT]
    else:
        # 只报不删时，把"本来会删的"列抽样、把"本来能省多少"单独给一个数 ——
        # `actions` 仍然是 0，因为这个进程什么都没改。
        detail["would_free_mb"] = round(candidate_bytes / 1024 / 1024, 1)
        if candidates:
            detail["candidate_sample"] = [str(path) for path in candidates[:_REPORT_LIMIT]]
    if skipped:
        detail["skipped"] = skipped
    return SweepReport("archive_prune", len(removed) if applying else 0, detail)
