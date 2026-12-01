"""Run the sweeper family: ``python -m app.scheduler [--loop] [--interval N]``.

Deliberately not part of ``app.cli``: the operator CLI is HTTP-only by design
— MVP-09's invariant, pinned by ``test_cli_flow`` — while sweeps must apply
transitions in-process, in the same transaction as the condition they read.
So the runner gets its own module entry point instead of widening that
contract (deviation recorded in the sweeper-runner card and the proposal §3).

Output is one JSON object per sweep per round, same spirit as the CLI's
line-oriented JSON. Exit codes: 0 success, 2 refused (missing database or
sweeper disabled for ``--loop``).
"""

from __future__ import annotations

import argparse
import json
import sys
import time

from app.config import settings
from app.db import Database
from app.git.repo import CanonicalRepo
from app.scheduler.periodic import run_due_jobs
from app.scheduler.runner import run_all_sweeps


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="app.scheduler", description="run sweeper family")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="run one round and exit (default)")
    mode.add_argument(
        "--loop", action="store_true", help="keep sweeping on the configured interval"
    )
    parser.add_argument(
        "--interval", type=int, default=None, help="seconds between rounds (with --loop)"
    )
    parser.add_argument(
        "--periodic-only",
        action="store_true",
        help="只跑到期的周期任务，不跑 sweeps（受管环境里回收工作树会被拦时用）",
    )
    args = parser.parse_args(argv)

    if args.loop and not settings.sweeper_enabled:
        print("sweeper disabled by settings (AP_SWEEPER_ENABLED=0)", file=sys.stderr)
        return 2

    database = Database()
    if not database.path.exists():
        print(f"no database at {database.path}; run `python -m app.db` first", file=sys.stderr)
        return 2

    try:
        repo: CanonicalRepo | None = CanonicalRepo.from_settings()
    except Exception:  # noqa: BLE001 - a missing repo must not kill the loop
        repo = None

    interval = args.interval or settings.sweeper_interval_seconds
    # 常驻连接：sweeper 每轮开合几十个短事务，正是"最后一个连接关闭 → 删 -wal/-shm
    # → 下一个连接重建"的典型负载。带上 keeper 之后这个循环不存在。
    # 只关自己开的：外面若已经有一个，退出时不该替它做主。
    keeper = settings.db_keeper_enabled and database.open_keeper()
    try:
        while True:
            before = database.retry_health()
            if not args.periodic_only:
                for report in run_all_sweeps(database, repo=repo):
                    print(json.dumps(report.as_json(), ensure_ascii=False))
            # 周期任务（自己的时钟，不是每轮都跑）：到期的才出现在这里。
            for entry in run_due_jobs(database):
                print(json.dumps(entry, ensure_ascii=False))
            # 本进程的 DB 计数只活在这个进程里，不打印就永远看不见（/health 只报
            # 后端那个实例）。有变化才打一行，稳态下零噪音。
            delta = _db_delta(before, database.retry_health())
            if delta:
                print(json.dumps({"db": delta}, ensure_ascii=False))
            if not args.loop:
                return 0
            time.sleep(interval)
    finally:
        if keeper:
            database.close_keeper()


def _db_delta(before: dict[str, object], after: dict[str, object]) -> dict[str, object]:
    """两轮之间**值得人看一眼**的变化。空字典 = 这一轮没撞到任何东西（常态）。

    只把"撞上了 / 失败了"算作变化：``begins`` 每轮都会涨（18 个 sweep 各开几个
    事务），拿它当触发条件等于每轮打一行 —— 那种日志没人会看。
    """
    changed: dict[str, object] = {}
    for key in ("codes", "exhausted", "body_errors"):
        now = dict(after.get(key) or {})  # type: ignore[arg-type]
        was = dict(before.get(key) or {})  # type: ignore[arg-type]
        diff = {name: now[name] - was.get(name, 0) for name in now if now[name] != was.get(name, 0)}
        if diff:
            changed[key] = diff
    if not changed:
        return {}
    # 有变化时才把这两个量带上：它们解释"这一轮有多忙"，但自己不算变化。
    changed["begins"] = int(after["begins"]) - int(before["begins"])  # type: ignore[arg-type]
    changed["retries"] = int(after["retries"]) - int(before["retries"])  # type: ignore[arg-type]
    return changed


if __name__ == "__main__":
    raise SystemExit(main())
