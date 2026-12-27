"""按自己时钟跑的周期任务（不是每个 sweep 轮次都跑的那种）。

``runner`` 里的 sweep 是"每轮都检查一遍"；但有些事不需要那么勤 —— 给在线窗口补
能力探测就属于这种（6 小时一次足够）。把它们的**周期**和**执行**放在这里：

* 到期判断只依赖一个状态文件（``data/periodic-jobs.json``），不新增表 —— 这不是
  权威数据，丢了最坏结果是多跑一次，而补探测本身是幂等的。
* 单个任务抛异常不打断别的任务，也不打断 sweep 循环：定时任务坏了应该出现在摘要
  里，不该把整条循环带下去。
* 失败也记 ``last_run``：下个周期再试。否则一个持续失败的任务会在 60 秒一轮的
  循环里每分钟重试一次，把日志淹掉。
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from app.config import settings
from app.data_lifecycle import backup_data, prune_artifacts
from app.db.connection import Database
from app.scheduler.archive_report import archive_inventory_job
from app.scheduler.probe_heartbeat import probe_heartbeat

STATE_FILE = "periodic-jobs.json"


@dataclass(frozen=True)
class PeriodicJob:
    name: str
    every_seconds: float
    run: Callable[[Database], dict[str, object]]


def builtin_jobs() -> tuple[PeriodicJob, ...]:
    """平台内置的周期任务。``every_seconds <= 0`` 表示关掉。"""
    jobs: list[PeriodicJob] = []
    if settings.probe_heartbeat_seconds > 0:
        jobs.append(
            PeriodicJob(
                name="capability_probe_heartbeat",
                every_seconds=settings.probe_heartbeat_seconds,
                run=probe_heartbeat,
            )
        )
    if settings.archive_report_seconds > 0:
        jobs.append(
            PeriodicJob(
                name="archive_inventory",
                every_seconds=settings.archive_report_seconds,
                run=archive_inventory_job,
            )
        )
    if settings.data_backup_seconds > 0:
        jobs.append(
            PeriodicJob(
                name="data_backup",
                every_seconds=settings.data_backup_seconds,
                run=lambda database: backup_data(
                    database,
                    data_dir=Path(database.path).resolve().parent,
                    keep=settings.data_backup_keep,
                ),
            )
        )
    if settings.data_prune_seconds > 0:
        jobs.append(
            PeriodicJob(
                name="data_lifecycle_prune",
                every_seconds=settings.data_prune_seconds,
                # 只清这个库自己所在的数据目录：测试/外部库的路径常常不在
                # settings.data_dir 下，按 settings 去删会清到另一个实例的真实
                # trace/live/key（和 archive_gc、purge 的同一条守卫）。
                run=lambda database: prune_artifacts(
                    database,
                    data_dir=Path(database.path).resolve().parent,
                    trace_keep_days=settings.assistant_trace_keep_days,
                ),
            )
        )
    return tuple(jobs)


def _load(path: Path) -> dict[str, dict[str, str]]:
    """读状态。文件坏了就当从没跑过 —— 多跑一次比不跑安全。"""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    jobs = raw.get("jobs") if isinstance(raw, dict) else None
    if not isinstance(jobs, dict):
        return {}
    return {
        str(name): {str(k): str(v) for k, v in entry.items()}
        for name, entry in jobs.items()
        if isinstance(entry, dict)
    }


def _save(path: Path, state: dict[str, dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"jobs": state}, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)  # 原子：半截 JSON 会让下一轮当成"从没跑过"


def _last_run(entry: dict[str, str] | None) -> datetime | None:
    if not entry or not entry.get("last_run"):
        return None
    try:
        return datetime.fromisoformat(entry["last_run"])
    except ValueError:
        return None


def run_due_jobs(
    database: Database,
    *,
    now: datetime | None = None,
    state_path: Path | None = None,
    jobs: Sequence[PeriodicJob] | None = None,
) -> list[dict[str, object]]:
    """跑到期的任务，返回这一轮的摘要（未到期的任务不出现在结果里）。"""
    moment = now or datetime.now(UTC)
    path = state_path or (settings.data_dir / STATE_FILE)
    state = _load(path)
    results: list[dict[str, object]] = []
    for job in jobs if jobs is not None else builtin_jobs():
        last = _last_run(state.get(job.name))
        if last is not None and (moment - last).total_seconds() < job.every_seconds:
            continue
        entry: dict[str, object] = {
            "job": job.name,
            "every_seconds": job.every_seconds,
            "ran": True,
        }
        try:
            entry["result"] = job.run(database)
        except Exception as exc:  # noqa: BLE001 - 一个任务坏掉不该拖垮循环
            entry["error"] = f"{type(exc).__name__}: {exc}"
        state[job.name] = {
            "last_run": moment.isoformat(),
            "last_status": "error" if "error" in entry else "ok",
        }
        results.append(entry)
    if results:
        _save(path, state)
    return results
