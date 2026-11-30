"""SQLite connection and transaction helpers.

The scheduler is a single-process MVP, but every operation still opens a
short-lived connection. Claim and other write paths can use ``transaction``
with ``immediate=True`` to acquire SQLite's write lock before reading state.
"""

from __future__ import annotations

import errno
import os
import sqlite3
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from app.config import settings
from app.db.migrations import apply_migrations

#: 跨进程锁的等待上限与轮询间隔。Windows 上 ``open()`` 与 ``msvcrt.locking``
#: 都不会阻塞等待（前者抛 PermissionError，后者需用 LK_NBLCK 配合重试），
#: 所以超时必须由调用方自己兜。
_LOCK_TIMEOUT_S = 10.0
_LOCK_POLL_S = 0.02

#: ``BEGIN IMMEDIATE`` 的一次性竞态。
#:
#: 两个连接**同时第一次**碰一个 WAL 数据库时，其中一个会在 ``-shm`` 初始化窗口
#: 里拿到 ``SQLITE_READONLY``（错误码 8）。Windows 上实测约四分之一的概率
#: （2026-11-28：60 轮 13 次；claim 并发测试连跑时偶尔红，单跑永远绿）。
#: 重新开一个连接再 BEGIN 就能过 —— 坏掉的是那一个连接的 shm 视图，不是数据库。
#:
#: 窗口长度不是固定的：``close()`` 会 checkpoint 并删除 WAL/shm，刚发生大批写时
#: 这次 checkpoint 更重，窗口能到几百毫秒。2026-11-29 实测过一组 100 轮密集开关
#: 里 26 次失败（全部 READONLY / READONLY_RECOVERY），170ms 的预算不够；
#: 现在的 4 档退避合计约 1.4s，覆盖那个量级。
#:
#: 重试用尽仍失败就抛原错误：真的只读盘不该被"重试"掩盖成偶发。
_BEGIN_ATTEMPTS = 5
_BEGIN_BACKOFF_S = (0.05, 0.15, 0.4, 0.8)

#: 重试率告警线（第 5 项）。
#:
#: 5% 不是拍的：稳态实测 1.5%–12%（2026-11-30 生产库多轮），1.5% 是常态，越过 5%
#: 说明有真东西在反复重建 shm。样本少于 100 次事务不判 —— 几个请求的抖动没有意义，
#: 一上来就告警只会让人把告警关掉。
RETRY_WARN_RATIO = 0.05
RETRY_WARN_MIN_BEGINS = 100

#: 值得重试的 SQLite 主错误码：只读 / 忙 / 被锁，以及 IOERR 的 SHM 扩展族。
#: IOERR 只认 SHM 那几个（打开、尺寸、加锁、映射）—— 磁盘坏了也重试，只会把
#: 一个真问题拖成三个真问题。
_READONLY = 8
_BUSY = 5
_LOCKED = 6
_IOERR = 10
_IOERR_SHM_EXTENDED = frozenset({18, 19, 20, 21})


def _retryable_begin_error(exc: sqlite3.OperationalError) -> bool:
    """``BEGIN`` 失败是不是「重开一次就好」的那一类。"""
    code = getattr(exc, "sqlite_errorcode", None)
    if code is None:  # 老 Python 没有这个属性：不猜，按不可重试处理
        return False
    primary = code & 0xFF
    if primary in (_READONLY, _BUSY, _LOCKED):
        return True
    return primary == _IOERR and (code >> 8) in _IOERR_SHM_EXTENDED


def _lock_file(handle, *, timeout_s: float = _LOCK_TIMEOUT_S, poll_s: float = _LOCK_POLL_S) -> None:
    """对文件句柄加跨进程排他锁，带有限超时重试。

    Windows 上有个坑：``msvcrt.locking`` 的``LK_LOCK`` 虽然是阻塞式的，但当
    另一个进程已持有该文件的锁时，本进程的 ``open()`` 会先抛
    ``PermissionError``，而不是阻塞等待。因此光靠 ``LK_LOCK`` 不够，
    必须在**调用侧**做有限重试。
    """
    deadline = time.monotonic() + timeout_s
    while True:
        try:
            handle.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except (OSError, PermissionError) as exc:
            # Windows 上被独占时 open() 直接失败；POSIX 上 flock 也会报 EAGAIN
            retryable = isinstance(exc, PermissionError) or getattr(exc, "errno", None) in {
                errno.EACCES,
                errno.EAGAIN,
                errno.EDEADLK,
            }
            if not retryable or time.monotonic() >= deadline:
                raise
            time.sleep(poll_s)


def _unlock_file(handle) -> None:
    """释放 :func:`_lock_file` 取到的锁。"""
    handle.seek(0)
    if os.name == "nt":
        import msvcrt

        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


class Database:
    """A small, explicit SQLite database facade."""

    def __init__(
        self, path: Path | str | None = None, *, busy_timeout_ms: int | None = None
    ) -> None:
        self.path = Path(path) if path is not None else settings.db_path
        self.busy_timeout_ms = (
            settings.sqlite_busy_timeout_ms if busy_timeout_ms is None else busy_timeout_ms
        )
        #: 进程内累计：``BEGIN`` 撞上一次瞬时竞态、重开连接重试的次数。
        #: 它**不是错误数** —— 每次自增都意味着那一次已经被兜住了。挂在
        #: ``/health`` 上是为了让"重试到底有没有在生产发生"可见：一直是 0 说明
        #: 竞态没出现过（或调用量太低），持续增长说明这台机器的 WAL 首开很吵，
        #: 值得看一眼。
        #:
        #: 只统计本实例：后端只有一个（``app.state.database``），worker 各自持有
        #: 自己的实例，它们的重试不在这个数字里。
        self.begin_retries = 0
        #: 按 SQLite 错误名分桶（``SQLITE_READONLY`` / ``SQLITE_READONLY_RECOVERY``
        #: / ``SQLITE_BUSY`` …）。总数看不出"撞的是打开窗口还是 WAL 恢复"，分桶能。
        self.begin_retry_codes: dict[str, int] = {}
        #: 成功开起来的写事务数。只有重试数没有分母，比率就无从谈起 —— 而"3 次"
        #: 在 20 次事务里是 15%，在 2000 次里是噪音。
        self.begin_begins = 0
        self._retry_warned = False
        self._retry_lock = threading.Lock()

    def retry_snapshot(self) -> tuple[int, dict[str, int]]:
        """读计数的一致快照（总数 + 分桶），供 ``/health`` 用。

        在锁内拷贝：调用方拿到的是副本，不会在读的同时被另一个线程改到一半。
        """
        with self._retry_lock:
            return self.begin_retries, dict(self.begin_retry_codes)

    def retry_health(self) -> dict[str, Any]:
        """重试读数 + 是否越过告警线（``/health`` 与测试共用一份判定）。

        比率的分母是**底层 BEGIN 尝试**（成功 + 重试），不是事务数：重试满 5 次才
        成功的那一次，占比应该算 5/6 而不是 1/1。
        """
        with self._retry_lock:
            retries = self.begin_retries
            begins = self.begin_begins
            codes = dict(self.begin_retry_codes)
            attempts = begins + retries
            ratio = retries / attempts if attempts else 0.0
            degraded = begins >= RETRY_WARN_MIN_BEGINS and ratio >= RETRY_WARN_RATIO
            if not degraded:
                # 回落后重新允许告警：下次再越线还能看见一行，而不是一辈子只报一次。
                self._retry_warned = False
        return {
            "retries": retries,
            "begins": begins,
            "attempts": attempts,
            "ratio": round(ratio, 4),
            "degraded": degraded,
            "codes": codes,
        }

    def _note_retry(self, exc: sqlite3.OperationalError) -> None:
        name = getattr(exc, "sqlite_errorname", None) or (
            f"CODE_{getattr(exc, 'sqlite_errorcode', 'unknown')}"
        )
        warn: tuple[int, float] | None = None
        with self._retry_lock:
            self.begin_retries += 1
            self.begin_retry_codes[name] = self.begin_retry_codes.get(name, 0) + 1
            attempts = self.begin_begins + self.begin_retries
            ratio = self.begin_retries / attempts if attempts else 0.0
            if (
                not self._retry_warned
                and self.begin_begins >= RETRY_WARN_MIN_BEGINS
                and ratio >= RETRY_WARN_RATIO
            ):
                self._retry_warned = True
                warn = (self.begin_retries, ratio)
        if warn is not None:
            # 越过告警线时打一行：/health 是"去看才知道"，日志是"路过就看见"。
            # 只在首次越过时打，回落后重置，免得每次重试都刷屏把日志淹掉。
            print(
                f"[db] BEGIN 重试率 {warn[1]:.1%}（{warn[0]} 次重试）越过 "
                f"{RETRY_WARN_RATIO:.0%} 告警线：WAL 首开在反复重建 shm。"
                "看 /health 的 begin_retry_codes 分辨是 READONLY 还是 READONLY_RECOVERY。",
                file=sys.stderr,
            )

    def _open_connection(self) -> sqlite3.Connection:
        """Open and configure one connection (no transaction, no WAL change).

        ``connect`` 与 ``transaction`` 共用这一份配置：两边各写一遍 PRAGMA，
        迟早会有一边少写一条（``foreign_keys`` 掉了不会报错，只会在某天悄悄
        不约束外键）。
        """
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.path, timeout=self.busy_timeout_ms / 1000)
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA busy_timeout={int(self.busy_timeout_ms)}")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        """Open a configured connection without starting a transaction.

        ``journal_mode`` 刻意不在这里设置：变更journal mode 需要排他锁，而
        SQLite 的 ``busy_timeout`` 对 ``PRAGMA journal_mode`` **不生效**
        （已知限制）。两个连接同时初始化时，后者的 journal_mode 变更会被
        直接拒绝并抛 ``database is locked``。该PRAGMA 由 :meth:`ensure_wal`
        在初始化路径上只执行一次。
        """
        conn = self._open_connection()
        try:
            yield conn
        finally:
            conn.close()

    def ensure_wal(self) -> None:
        """把 journal mode 切到 WAL。幂等，且可在并发初始化时安全调用。

        两个必须避开的坑：

        1. SQLite 的 ``busy_timeout`` 对 ``PRAGMA journal_mode`` **不生效**，
           所以不能靠超时重试，只能靠外部互斥；
        2. SQLite **禁止在事务内变更 journal mode**
           （``cannot change into wal mode from within a transaction``），
           因此用 ``BEGIN IMMEDIATE`` 包住反而会直接报错。

        解法：用 ``<db>-wal.lock`` 旁路文件做跨进程互斥（Windows 用
        ``msvcrt.locking``，POSIX 用 ``fcntl.flock``）。进锁后重新确认当前
        模式，已是 WAL 则立即返回，避免无谓的排他锁与写放大。

        Windows 上还有第三个坑：文件被独占锁定时``open()`` 本身就会抛
        ``PermissionError``，所以**打开锁文件也要重试**，不能只重试加锁。
        """
        with self.connect() as conn:
            row = conn.execute("PRAGMA journal_mode").fetchone()
            if row is not None and str(row[0]).lower() == "wal":
                return

        lock_path = self.path.with_name(self.path.name + "-wal.lock")
        deadline = time.monotonic() + _LOCK_TIMEOUT_S
        while True:
            try:
                lock_file = open(lock_path, "a+b")  # noqa: SIM115
                break
            except PermissionError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(_LOCK_POLL_S)
        with lock_file:
            _lock_file(lock_file)
            try:
                # 拿到跨进程锁后必须重新确认：可能已被另一个进程设好
                conn = sqlite3.connect(self.path, timeout=self.busy_timeout_ms / 1000)
                try:
                    row = conn.execute("PRAGMA journal_mode").fetchone()
                    if row is not None and str(row[0]).lower() == "wal":
                        return
                    conn.execute("PRAGMA journal_mode=WAL")
                finally:
                    conn.close()
            finally:
                _unlock_file(lock_file)

    def initialize(self) -> int:
        """Apply all pending migrations and return the applied count.

        并发安全：``ensure_wal`` 先幂等地确保 WAL 已就位，之后多个调用方的
        ``apply_migrations`` 靠各自的 ``BEGIN IMMEDIATE`` 串行化。
        """
        self.ensure_wal()
        with self.connect() as conn:
            return apply_migrations(conn)

    @contextmanager
    def transaction(self, *, immediate: bool = True) -> Iterator[sqlite3.Connection]:
        """Yield a connection inside an explicit transaction.

        ``BEGIN IMMEDIATE`` is the safe default for scheduler writes: it
        serializes competing writers before they inspect mutable state.

        ``BEGIN`` 本身会做有限重试（见 ``_BEGIN_ATTEMPTS``）：并发首开 WAL 时
        偶发的 ``SQLITE_READONLY`` 是**这个连接的 shm 视图**坏了，不是数据坏了，
        重开一个连接就能过。重试只覆盖这一小类错误码；真只读的盘仍然照抛。
        """
        attempts = 0
        while True:
            conn = self._open_connection()
            try:
                conn.execute("BEGIN IMMEDIATE" if immediate else "BEGIN")
                with self._retry_lock:
                    self.begin_begins += 1
                break
            except sqlite3.OperationalError as exc:
                conn.close()
                attempts += 1
                if attempts >= _BEGIN_ATTEMPTS or not _retryable_begin_error(exc):
                    raise
                self._note_retry(exc)
                time.sleep(_BEGIN_BACKOFF_S[min(attempts, len(_BEGIN_BACKOFF_S)) - 1])
        try:
            yield conn
        except BaseException:
            conn.rollback()
            raise
        else:
            conn.commit()
        finally:
            conn.close()

    def read(self, sql: str, parameters: tuple[object, ...] = ()) -> list[sqlite3.Row]:
        """Run a read-only query and return rows as mapping-like objects."""
        with self.connect() as conn:
            conn.execute("PRAGMA query_only=ON")
            return list(conn.execute(sql, parameters).fetchall())
