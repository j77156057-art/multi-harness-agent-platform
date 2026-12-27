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

import hashlib
import json
import os
import re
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
    keep: int | None = None,
) -> dict[str, Any]:
    """把数据库与关键数据目录备份到 ``backups/<时间戳>/``，返回 manifest。

    备份写完先跑 ``PRAGMA integrity_check`` 并记录 ``state.db`` 的 SHA-256；
    ``keep > 0`` 时只保留最近 N 份时间戳目录。半截备份不冒充成功：失败会清掉
    本次新建的目录再抛错。
    """
    root = Path(data_dir) if data_dir else settings.data_dir
    moment = now or datetime.now(UTC)
    stamp = moment.strftime("%Y%m%d-%H%M%S")
    target = (backups_dir or root / "backups") / stamp
    existed = target.exists()
    target.mkdir(parents=True, exist_ok=True)
    try:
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
        integrity = _database_integrity(db_target)
        if integrity != "ok":
            raise RuntimeError(f"backup database failed integrity_check: {integrity}")
        database_sha256 = _sha256_file(db_target)
        copied: dict[str, int] = {"state.db": 1}
        for name in ("archives", "assistant"):
            copied[name] = _copy_tree(root / name, target / name)
        removed_backups: list[str] = []
        if keep is not None and keep > 0:
            candidates = sorted(
                [
                    item
                    for item in target.parent.iterdir()
                    if item.is_dir() and re.fullmatch(r"\d{8}-\d{6}", item.name)
                ],
                key=lambda item: item.name,
                reverse=True,
            )
            kept = set(candidates[:keep])
            for item in candidates:
                if item in kept or item == target:
                    continue
                try:
                    shutil.rmtree(item)
                    removed_backups.append(item.name)
                except OSError:
                    continue
        manifest = {
            "created_at": moment.isoformat(),
            "backup_dir": str(target),
            "database": str(db_target),
            "database_sha256": database_sha256,
            "integrity": integrity,
            "files": copied,
            "retention_keep": keep if keep is not None else 0,
            "removed_backups": removed_backups,
            "excluded": ["*.key"],
            "note": "key 文件是凭据，可用 `python -m app.auth issue` 重签，不复制进备份",
        }
        (target / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        return manifest
    except Exception:
        # Only clean a directory this call created; an existing backup at the
        # same timestamp might be the last known-good copy.
        if not existed:
            shutil.rmtree(target, ignore_errors=True)
        raise


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _database_integrity(path: Path) -> str:
    connection = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
    try:
        row = connection.execute("PRAGMA integrity_check").fetchone()
        return str(row[0]) if row else "unknown"
    finally:
        connection.close()


def verify_backup(backup_dir: Path | str) -> dict[str, Any]:
    """校验一份备份：manifest 可读、state.db 存在且 SHA-256/完整性都对得上。"""
    folder = Path(backup_dir)
    manifest_path = folder / "manifest.json"
    if not manifest_path.is_file():
        raise ValueError(f"backup has no manifest.json: {folder}")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"backup manifest is unreadable: {exc}") from exc
    db_path = folder / "state.db"
    if not db_path.is_file():
        raise ValueError(f"backup has no state.db: {folder}")
    actual = _sha256_file(db_path)
    recorded = str(manifest.get("database_sha256") or "")
    if recorded and recorded != actual:
        raise ValueError("backup state.db does not match its manifest checksum")
    integrity = _database_integrity(db_path)
    if integrity != "ok":
        raise ValueError(f"backup state.db failed integrity_check: {integrity}")
    return {"manifest": manifest, "database_sha256": actual, "integrity": integrity}


def restore_backup(
    backup_dir: Path | str,
    *,
    target_dir: Path | str,
    now: datetime | None = None,
) -> dict[str, Any]:
    """把一份已校验的备份展开到一个**新的空目录**，供人工停机切换。

    不直接覆盖线上数据目录，也不恢复 ``*.key``：恢复后若旧库中没有当前 key 对应
    的 token，需要重新签发。目标目录已有内容时拒绝，避免静默覆盖。
    """
    source = Path(backup_dir)
    target = Path(target_dir)
    if target.exists() and any(target.iterdir()):
        raise FileExistsError(f"restore target is not empty: {target}")
    checked = verify_backup(source)
    manifest = checked["manifest"]
    target.mkdir(parents=True, exist_ok=True)
    copied: dict[str, int] = {"state.db": 1}
    shutil.copy2(source / "state.db", target / "state.db")
    if _sha256_file(target / "state.db") != checked["database_sha256"]:
        raise RuntimeError("restored state.db does not match the verified checksum")
    for name in ("archives", "assistant"):
        copied[name] = _copy_tree(source / name, target / name)
    restored = {
        "restored_from": str(source),
        "restored_at": (now or datetime.now(UTC)).isoformat(),
        "target_dir": str(target),
        "database": str(target / "state.db"),
        "database_sha256": checked["database_sha256"],
        "integrity": checked["integrity"],
        "files": copied,
        "excluded": ["*.key"],
        "source_created_at": manifest.get("created_at"),
        "note": (
            "state.db 与 archives/assistant 已展开到目标目录；*.key 不随备份恢复。"
            "先停服务再把目标目录切为正式 data 目录；若当前 key 对应 token 不在旧库中，"
            "请重新签发并重启 worker。"
        ),
    }
    (target / "restore.json").write_text(
        json.dumps(restored, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return restored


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
    # 删前逐文件重查 DB，不用开头快照；同时要求文件本身也超过保留期（mtime），
    # 这样清理窗口里刚签发的新 key 不会被当成“表里查不到”的孤儿误删。
    key_cutoff = moment.timestamp() - key_keep_days * 86400
    removed_keys: list[str] = []
    for path in sorted(root.glob("*.key")):
        try:
            info = path.stat()
            if info.st_size > 200 or info.st_mtime >= key_cutoff:
                continue
            raw = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if not raw.startswith("apt_"):
            continue
        digest = hash_token(raw)
        row = database.read(
            "SELECT revoked_at FROM auth_tokens WHERE token_hash = ? LIMIT 1", (digest,)
        )
        if row and row[0]["revoked_at"] is None:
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
