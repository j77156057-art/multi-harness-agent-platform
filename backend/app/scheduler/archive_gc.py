"""孤儿归档的保留期：``data/archives/orphans/*.bundle`` 过了 N 天就删。

`archives/` 下其实有两类文件，**不能用同一条清理逻辑**：

- 根目录下按 attempt 命名的 ``<attempt>.bundle`` / ``<attempt>.patch``：这是**证据**
  —— 工作树回收之后，"这条活干过什么"只剩它了。删它要人决定（`data/archives`
  整棵树 2.2GB，其中约 1.7GB 是这类文件）。
- ``orphans/`` 下的 ``<目录名>-<随机>.bundle``：孤儿回收时顺手打的包。那个目录当时
  已经被删了，包只是"万一有人要"。过期即可丢。

所以这里**只扫 ``orphans/``**，且用文件 mtime 判龄——这批文件本来就没有对应的
数据库行，没有别的时间源可用。

删除失败**不静默**：记进 ``skipped`` 并带上原因。和 ``_force_rmtree`` 同一个教训
（2026-12-01）：看不见的残留会以更贵的方式回来。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path

from app.config import settings
from app.db.connection import Database
from app.git.repo import CanonicalRepo
from app.scheduler.report import SweepReport

#: 报告里最多列几条路径：一轮可能删几百个，全塞进日志就没人看了。
_REPORT_LIMIT = 10


def orphan_archive_root() -> Path:
    """``<data_dir>/archives/orphans``。每次现算，测试才能 monkeypatch settings。"""
    return Path(settings.data_dir) / "archives" / "orphans"


def sweep_archive_gc(
    database: Database,
    now: datetime,
    repo: CanonicalRepo | None = None,
    *,
    dry_run: bool = False,
) -> SweepReport:
    """删掉超过 ``archive_orphan_retain_days`` 天的孤儿 bundle。

    ``dry_run=True`` 只统计不删（先看要清多少，再决定动不动手）。
    ``database``/``repo`` 只为与其它 sweep 同一个签名——这条 sweep 不读库。
    """
    retain_days = int(settings.archive_orphan_retain_days)
    root = orphan_archive_root()
    detail: dict[str, object] = {
        "retain_days": retain_days,
        "root": str(root),
        "dry_run": dry_run,
    }
    # 只删**这个库自己的** data_dir 下的东西。库里没有行能证明某个 bundle 归它
    # （孤儿包本来就没有行），所以只能拿"库就住在这个 data_dir 里"当判据 ——
    # 和 `_orphan_roots` 那条"根只能来自本库的行"是同一个原则。
    # 2026-12-02 现场：测试里 `run_all_sweeps` 用的是 tmp 库，但 settings.data_dir
    # 还是仓库的 data/，这条 sweep 于是把生产 orphans/ 里 232 个过期包真删了。
    if Path(settings.data_dir).resolve() != Path(database.path).resolve().parent:
        return SweepReport(
            "archive_gc",
            0,
            {
                **detail,
                "removed_count": 0,
                "skipped": [
                    {
                        "reason": "data_dir 不是这个库所在的目录，不扫（防止测试/别的库误删）",
                        "data_dir": str(settings.data_dir),
                        "db_dir": str(Path(database.path).resolve().parent),
                    }
                ],
            },
        )
    if not root.is_dir():
        return SweepReport("archive_gc", 0, {**detail, "removed_count": 0, "freed_mb": 0.0})

    cutoff = now - timedelta(days=retain_days)
    cutoff_ts = cutoff.timestamp()
    removed: list[str] = []
    skipped: list[dict[str, str]] = []
    freed = 0
    kept = 0

    for path in sorted(root.glob("*.bundle")):
        try:
            stat = path.stat()
        except FileNotFoundError:
            # 并发方刚好删了：不是失败，也不用报。
            continue
        if stat.st_mtime >= cutoff_ts:
            kept += 1
            continue
        size = stat.st_size
        if not dry_run:
            try:
                path.unlink()
            except OSError as exc:
                skipped.append({"path": str(path), "reason": f"{type(exc).__name__}: {exc}"})
                continue
        removed.append(str(path))
        freed += size

    if removed:
        detail["removed"] = removed[:_REPORT_LIMIT]
    if skipped:
        detail["skipped"] = skipped
    detail["removed_count"] = len(removed)
    detail["kept"] = kept
    detail["freed_mb"] = round(freed / 1024 / 1024, 1)
    detail["cutoff"] = cutoff.isoformat()
    return SweepReport("archive_gc", len(removed), detail)
