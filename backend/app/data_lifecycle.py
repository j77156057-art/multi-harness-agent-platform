"""数据生命周期：盘点 / 备份 / 清理。

之前这些事散在各处：归档证据包有 ``archive_prune`` / ``archive_report``；
助手 trace 与 live 文件只增不减；``*.key`` 凭据文件不知道哪些还对应有效凭据；
回收站清理只删数据库投影，磁盘上的助手文件原样残留；项目仓库的历史分支没有
统一策略。这个模块把口径收在一处：

* **备份**（``backup_data``）：用 SQLite 在线 backup API 备份 ``state.db``，
  并复制 ``archives/`` 与 ``assistant/`` 到 ``data/backups/<时间戳>/``，写
  ``manifest.json``。``*.key`` 默认不进备份 —— 那是凭据，丢了可以重签，不该
  在备份目录里多留一份副本。
* **清理**（``prune_artifacts``）：
  - ``assistant/trace/run-*.jsonl`` 超过保留天数（默认 30 天）删除；
  - ``assistant/live/<group>.json`` 对应群已不存在时删除；
  - ``*.key`` 对应凭据哈希在 ``auth_tokens`` 里完全查不到、或早已吊销且文件
    超过保留天数时删除（仍有效的凭据文件绝不碰）。
* **项目回收**（``archive_project_artifacts``）：回收站到期清理项目时，把
  ``assistant/trace`` 里属于这些群的文件与 ``assistant/live/<group>.json``
  移到 ``archives/purged-projects/<project_id>/`` 留档并写 manifest；仓库里
  已合入的分支与事件流同样保留（它们是审计事实），未合入的 worktree 由
  ``sweep_worktree_recycle`` 负责。
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.assistant.live import live_path
from app.auth.tokens import hash_token
from app.config import settings
from app.db.connection import Database

#: 助手 trace 默认保留天数。
TRACE_KEEP_DAYS = 30
#: 已吊销 / 无主 key 文件默认保留天数（超过才删）。
KEY_KEEP_DAYS = 7


def _copy_tree(source: Path, target: Path) -> int:
    if not source.is_dir():
        return 0
    count = 0
    for root, _dirs, files in os.walk(source):
        rel = Path(root).relative_to(source)
        dest_dir = target / rel
        dest_dir.mkdir(parents=True, exist_ok=True)
        for name in files:
            shutil.copy2(Path(root) / name, dest_dir / name)
            count += 1
    return count


def backup_data(
    database: Database,
    data_dir: Path | str | None = None,
    *,
    backups_dir: Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """把数据库与关键数据目录备份到 ``backups/<时间戳>/``，返回 manifest。"""
    root = Path(data_dir) if data_dir else settings.data_dir
    moment = now or datetime.now(UTC)
    stamp = moment.strftime("%Y%m%d-%H%M%S")
    target = (backups_dir or root / "backups") / stamp
    target.mkdir(parents=True, exist_ok=True)
    db_source = Path(database.path).resolve()
    db_target = target / "state.db"
    source_conn = sqlite3.connect(f"file:{db_source.as_posix()}?mode=ro", uri=True)
    try:
        dest_conn = sqlite3.connect(str(db_target))
        try:
            source_conn.backup(dest_conn)
        finally:
            dest_conn.close()
    finally:
        source_conn.close()
    copied: dict[str, int] = {"state.db": 1}
    for name in ("archives", "assistant"):
        copied[name] = _copy_tree(root / name, target / name)
    manifest = {
        "created_at": moment.isoformat(),
        "backup_dir": str(target),
        "database": str(db_target),
        "files": copied,
        "excluded": ["*.key"],
        "note": "key 文件是凭据，可用 `python -m app.auth issue` 重签，不复制进备份",
    }
    (target / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return manifest


def _trace_mentions_group(path: Path, group_ids: set[str]) -> bool:
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row, dict) and str(row.get("group_id") or "") in group_ids:
                    return True
    except OSError:
        return False
    return False


def _archive_target(root: Path, project_id: str) -> Path:
    """留档目录必须正好是 ``archives/purged-projects`` 的直接子目录。

    ``project_id`` 来自库里的项目行，不保证是文件名安全的标识；``..``、路径
    分隔符或盘符都会让 ``root / ... / project_id`` 解析到留档根之外。拒绝这类
    值：宁可让调用方记一条 artifact_error，也不能把文件移出 data 目录。
    """
    ident = str(project_id)
    if (
        not ident
        or ident in {".", ".."}
        or "/" in ident
        or "\\" in ident
        or "\x00" in ident
        or any(ord(ch) < 32 for ch in ident)
    ):
        raise ValueError(f"unsafe project_id for archive: {project_id!r}")
    base = root / "archives" / "purged-projects"
    target = base / ident
    # 解析后仍必须是留档根的直接子目录（拦住盘符/奇怪的绝对路径，以及指向
    # 留档根之外的符号链接目录）。
    if target.resolve().parent != base.resolve():
        raise ValueError(f"project_id escapes archive root: {project_id!r}")
    return target


def archive_project_artifacts(
    data_dir: Path | str,
    project_id: str,
    group_ids: list[str],
    *,
    now: datetime | None = None,
    task_ids: list[str] | None = None,
) -> dict[str, Any]:
    """回收站清理项目时，把磁盘上的助手文件挪进留档目录，不让它无声残留。"""
    root = Path(data_dir)
    groups = {str(g) for g in group_ids if g}
    moment = now or datetime.now(UTC)
    target = _archive_target(root, project_id)
    moved: list[str] = []
    live_dir = root / "assistant" / "live"
    if groups and live_dir.is_dir():
        live_target = target / "assistant-live"
        for group in sorted(groups):
            # 与 assistant.live 共用文件名映射：特殊群 ID 的 live 文件是清洗过
            # 的名字（如 team:alpha -> team_alpha.json），按原始 id 拼会找不到。
            source = live_path(root, group)
            if source.is_file():
                live_target.mkdir(parents=True, exist_ok=True)
                shutil.move(str(source), str(live_target / source.name))
                moved.append(str(live_target / source.name))
    trace_dir = root / "assistant" / "trace"
    if groups and trace_dir.is_dir():
        trace_target = target / "assistant-trace"
        for source in sorted(trace_dir.glob("run-*.jsonl")):
            if not _trace_mentions_group(source, groups):
                continue
            trace_target.mkdir(parents=True, exist_ok=True)
            shutil.move(str(source), str(trace_target / source.name))
            moved.append(str(trace_target / source.name))
    manifest = {
        "project_id": project_id,
        "archived_at": moment.isoformat(),
        "groups": sorted(groups),
        "tasks": list(task_ids or []),
        "moved": moved,
        "repo_policy": "已合入分支与事件流保留为审计事实；未合入 worktree 由 worktree 回收 sweep 清理",
    }
    target.mkdir(parents=True, exist_ok=True)
    (target / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    manifest["manifest"] = str(target / "manifest.json")
    return manifest


def _recorded_live_group_id(path: Path) -> str | None:
    """读 live 文件自己记的 group_id（``write_state`` 必写）；读不出来返回 None。"""
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict):
        return None
    value = record.get("group_id")
    if value is None or str(value) == "":
        return None
    return str(value)


def prune_artifacts(
    database: Database,
    *,
    data_dir: Path | str | None = None,
    now: datetime | None = None,
    trace_keep_days: int | None = None,
    key_keep_days: int = KEY_KEEP_DAYS,
) -> dict[str, Any]:
    """按保留策略清理助手 trace / 孤儿 live 文件 / 失效 key 文件。"""
    root = Path(data_dir) if data_dir else settings.data_dir
    moment = now or datetime.now(UTC)
    keep_days = TRACE_KEEP_DAYS if trace_keep_days is None else int(trace_keep_days)
    cutoff = time.time() - keep_days * 86400
    removed_traces: list[str] = []
    trace_dir = root / "assistant" / "trace"
    if trace_dir.is_dir():
        for path in sorted(trace_dir.glob("run-*.jsonl")):
            try:
                if path.stat().st_mtime < cutoff:
                    path.unlink()
                    removed_traces.append(path.name)
            except OSError:
                continue

    group_ids = {str(row["group_id"]) for row in database.read("SELECT group_id FROM groups")}
    removed_live: list[str] = []
    live_dir = root / "assistant" / "live"
    if live_dir.is_dir():
        # 文件名是清洗后的（参见 assistant.live.live_path），不能拿 path.stem 和
        # 原始 group_id 比。以文件内记录的 group_id 为准；老文件没有该字段时才
        # 退回共享映射算出来的文件名。这样 team:alpha 这类群不会被误删。
        known_names = {live_path(root, gid).name for gid in group_ids}
        for path in sorted(live_dir.glob("*.json")):
            recorded = _recorded_live_group_id(path)
            keep = recorded in group_ids if recorded is not None else path.name in known_names
            if keep:
                continue
            try:
                path.unlink()
                removed_live.append(path.name)
            except OSError:
                continue

    # key 文件：只删「凭据表里查不到」或「已吊销且够老」的孤儿；仍有效的绝不碰。
    token_rows = database.read("SELECT token_hash, revoked_at FROM auth_tokens")
    hashes = {str(row["token_hash"]) for row in token_rows}
    revoked = {str(row["token_hash"]) for row in token_rows if row["revoked_at"] is not None}
    key_cutoff = moment.timestamp() - key_keep_days * 86400
    removed_keys: list[str] = []
    for path in sorted(root.glob("*.key")):
        try:
            if path.stat().st_size > 200:
                continue
            raw = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if not raw.startswith("apt_"):
            continue
        digest = hash_token(raw)
        if digest in hashes and digest not in revoked:
            continue
        if digest in revoked and path.stat().st_mtime >= key_cutoff:
            continue
        try:
            path.unlink()
            removed_keys.append(path.name)
        except OSError:
            continue
    return {
        "pruned_at": moment.isoformat(),
        "trace_keep_days": keep_days,
        "removed_traces": removed_traces,
        "removed_live": removed_live,
        "removed_keys": removed_keys,
    }


def inventory(database: Database, *, data_dir: Path | str | None = None) -> dict[str, Any]:
    """数据目录概况：给运维/脚本看现在堆了多少东西。"""
    root = Path(data_dir) if data_dir else settings.data_dir

    def _stats(path: Path, pattern: str = "*") -> dict[str, int]:
        if not path.is_dir():
            return {"count": 0, "bytes": 0}
        items = [p for p in path.glob(pattern) if p.is_file()]
        return {"count": len(items), "bytes": sum(p.stat().st_size for p in items)}

    db_path = Path(database.path)
    return {
        "data_dir": str(root),
        "database_bytes": db_path.stat().st_size if db_path.exists() else 0,
        "archives": _stats(root / "archives", "**/*"),
        "assistant_trace": _stats(root / "assistant" / "trace", "run-*.jsonl"),
        "assistant_live": _stats(root / "assistant" / "live", "*.json"),
        "key_files": _stats(root, "*.key"),
        "backups": _stats(root / "backups"),
    }
