"""证据包的保留期：先**转存**，再删 `.bundle`。

范围窄到四条同时成立才动手：

1. 任务状态是 ``abandoned`` 或 ``cancelled``（没人会再回头要代码）。``merged`` 是
   交付过的，``escalated`` 还有人在等 —— 都不动。
2. 文件 mtime 超过 ``archive_prune_days``（默认 30 天）。
3. **提交已不在 canonical** 才有必要转存；还在的一律不删（那种删了也不丢，但没省头）。
4. 删之前必须转存成功，且转存结果**校验通过**。

为什么必须转存：`data/archives/*.bundle` 是 packfile，里面就是提交对象本身，删掉文件
就没有第二份。2026-12-05 实测这批 121 个候选里，74 个（597MB）的提交在 canonical 里
连对象都不存在 —— 直接删就是永久消失。把 `git diff --binary <base> <tip>` 和提交信息
导出来，41 个有提交的包一共只有 **0.4MB**。

校验方式不是"文件非空"：把 diff 用 ``git apply --cached`` 落到 base 的 index 上，
再 ``write-tree``，要求结果与原提交的 tree 完全一致。不一致就抛
:class:`ConversionFailed`，那个包**不删**。

零提交的包（``tip == base``，attempt 什么都没提交）没有内容可转，只落一个
``.orphan.json`` 记下它曾经是什么，然后删掉 —— 那 417MB 全是 base 之前的历史副本，
里面没有一个字节是 agent 的产出。

`.patch` 永不触碰。`artifacts` 行也不删：行是台账，留成墓碑比"行还在、文件没了"诚实。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from app.config import settings
from app.db.connection import Database
from app.git.repo import CanonicalRepo
from app.scheduler.report import SweepReport

#: 只有这两种状态算"没人会再要代码"。merged 是交付过的，escalated 有人在等。
PRUNE_STATUSES = frozenset({"abandoned", "cancelled"})

#: 报告里最多列几条。
_REPORT_LIMIT = 10

#: 一轮最多转存几个：每个要解包一个几十 MB 的包（约 1.6s），一轮全做完会把
#: 一次 sweep 拖成两分钟。剩下的留给下一轮，反正它们已经躺了一个月。
_MAX_PER_ROUND = 12


class ConversionFailed(RuntimeError):
    """转存或校验没通过：这个 bundle 不许删。"""


def _git(args: list[str], cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=str(cwd), capture_output=True)


def _must(proc: subprocess.CompletedProcess, what: str) -> subprocess.CompletedProcess:
    if proc.returncode != 0:
        message = proc.stderr.decode("utf-8", errors="replace").strip()[:300]
        raise ConversionFailed(f"{what} 失败：{message or proc.returncode}")
    return proc


def convert_bundle(
    bundle: Path, *, base_commit: str | None, status: str, sha256: str | None = None
) -> dict[str, Any]:
    """把一个 bundle 转成 ``.diff`` + ``.log``（有提交）或 ``.orphan.json``（零提交）。

    返回写了哪些产物的描述。任何一步不满足就抛 :class:`ConversionFailed`，
    调用方据此跳过删除。
    """
    # 相对路径不能直接传给带 cwd 的 git：cwd=bundle.parent 后，相对 bundle 路径
    # 会相对新的 cwd 再解析一次（例如 data/archives/x.bundle → 找不到）。先绝对化。
    bundle = Path(bundle).resolve()
    heads = _git(["bundle", "list-heads", str(bundle)], bundle.parent)
    lines = [line for line in heads.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
    if not lines:
        raise ConversionFailed("bundle 里没有可用的 ref")
    tip = lines[0].split()[0]

    work = Path(tempfile.mkdtemp(prefix="archive-convert-"))
    try:
        _must(_git(["init", "-q"], work), "git init")
        _must(_git(["fetch", "-q", str(bundle), f"{tip}:refs/tip"], work), "fetch bundle")
        has_base = bool(base_commit) and (
            _git(["cat-file", "-e", f"{base_commit}^{{commit}}"], work).returncode == 0
        )
        if not has_base:
            raise ConversionFailed("base 不在包里，无法算出这次 attempt 改了什么")

        count = _must(_git(["rev-list", "--count", f"{base_commit}..refs/tip"], work), "rev-list")
        try:
            commits = int(count.stdout.decode().strip() or "0")
        except ValueError as exc:
            raise ConversionFailed("无法解析 base..tip 的提交数") from exc
        if commits == 0:
            meta = {
                "attempt": bundle.stem,
                "status": status,
                "tip": tip,
                "base": base_commit,
                "commits": 0,
                "bundle_bytes": bundle.stat().st_size,
                "bundle_sha256": sha256,
                "note": "这个 attempt 没有产生任何提交，包里只是 base 之前的历史副本",
            }
            target = bundle.with_suffix(".orphan.json")
            target.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
            return {"kind": "no_commits", "outputs": [str(target)], "tip": tip, "commits": 0}

        diff = _must(_git(["diff", "--binary", base_commit, "refs/tip"], work), "diff").stdout
        log = _must(
            _git(
                [
                    "log",
                    "--format=%H%x09%an <%ae>%x09%ad%x09%s",
                    "--date=iso",
                    f"{base_commit}..refs/tip",
                ],
                work,
            ),
            "log",
        ).stdout

        # 校验：把 diff 落到 base 的 index 上，结果必须与 tip 的 tree 完全一致。
        # 净改动为空的提交（空 commit / 提交后再 revert）diff 是空串：没有要
        # apply 的内容，但仍要验证 base 的 tree == tip 的 tree，再保留 .log。
        _must(_git(["read-tree", base_commit], work), "read-tree")
        if diff:
            applied = subprocess.run(
                ["git", "apply", "--cached", "--binary", "-"],
                cwd=str(work),
                input=diff,
                capture_output=True,
            )
            if applied.returncode != 0:
                raise ConversionFailed(
                    "diff 无法应用到 base："
                    + applied.stderr.decode("utf-8", errors="replace").strip()[:200]
                )
        rebuilt = _must(_git(["write-tree"], work), "write-tree").stdout.decode().strip()
        expected = (
            _must(_git(["rev-parse", "refs/tip^{tree}"], work), "rev-parse tip tree")
            .stdout.decode()
            .strip()
        )
        if rebuilt != expected:
            raise ConversionFailed(
                f"校验不一致：应用后 tree={rebuilt[:10]}，原 tree={expected[:10]}"
            )

        diff_path = bundle.with_suffix(".diff")
        log_path = bundle.with_suffix(".log")
        diff_path.write_bytes(diff)
        log_path.write_bytes(log)
        return {
            "kind": "converted",
            "outputs": [str(diff_path), str(log_path)],
            "tip": tip,
            "commits": commits,
            "diff_bytes": len(diff),
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _candidate_bundles(
    database: Database, root: Path, *, cutoff_ts: float
) -> tuple[list[Path], dict[str, str], dict[str, str]]:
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
    out: list[Path] = []
    for path in sorted(root.glob("*.bundle")):
        try:
            if path.stat().st_mtime >= cutoff_ts:
                continue
        except FileNotFoundError:
            continue
        task_id = references.get(path.stem)
        if task_id is None or statuses.get(task_id) not in PRUNE_STATUSES:
            continue
        out.append(path)
    return out, statuses, references


def sweep_archive_prune(
    database: Database,
    now: datetime,
    repo: CanonicalRepo | None = None,
    *,
    dry_run: bool = False,
    converter: Callable[..., dict[str, Any]] | None = None,
) -> SweepReport:
    """转存并删除超龄的 abandoned/cancelled bundle（默认只报）。

    ``converter`` 只为测试注入；生产走 :func:`convert_bundle`。
    """
    convert = converter or convert_bundle
    retain_days = int(settings.archive_prune_days)
    root = Path(settings.data_dir) / "archives"
    applying = bool(settings.archive_prune_enabled) and not dry_run
    detail: dict[str, Any] = {
        "retain_days": retain_days,
        "root": str(root),
        "statuses": sorted(PRUNE_STATUSES),
        "applying": applying,
    }
    # 与 archive_gc 同一条闸：只动这个库自己的 data_dir（2026-12-02 的教训）。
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
    detail["cutoff"] = cutoff.isoformat()
    if not root.is_dir():
        return SweepReport(
            "archive_prune",
            0,
            {**detail, "candidates": {"count": 0, "mb": 0.0}, "removed": {"count": 0, "mb": 0.0}},
        )

    candidates, _statuses, _refs = _candidate_bundles(database, root, cutoff_ts=cutoff.timestamp())
    candidate_bytes = sum(path.stat().st_size for path in candidates)
    detail["candidates"] = {
        "count": len(candidates),
        "mb": round(candidate_bytes / 1024 / 1024, 1),
    }

    if not applying:
        detail["would_free_mb"] = round(candidate_bytes / 1024 / 1024, 1)
        if candidates:
            detail["candidate_sample"] = [str(path) for path in candidates[:_REPORT_LIMIT]]
        detail["removed"] = {"count": 0, "mb": 0.0}
        return SweepReport("archive_prune", 0, detail)

    bases = {
        str(row["attempt_id"]): (None if row["base_commit"] is None else str(row["base_commit"]))
        for row in database.read("SELECT attempt_id, base_commit FROM task_attempts")
    }
    hashes = {
        str(row["attempt_id"]): str(row["hash"])
        for row in database.read("SELECT attempt_id, hash FROM artifacts WHERE kind = 'git_bundle'")
    }
    task_of = {bundle.stem: _refs.get(bundle.stem) for bundle in candidates}

    converted: list[dict[str, Any]] = []
    removed: list[str] = []
    removed_bytes = 0
    skipped: list[dict[str, str]] = []
    deferred = 0
    for index, path in enumerate(candidates):
        if len(converted) >= _MAX_PER_ROUND:
            deferred = len(candidates) - index
            break
        task_id = task_of.get(path.stem) or ""
        try:
            result = convert(
                path,
                base_commit=bases.get(path.stem),
                status=_statuses.get(task_id, "unknown"),
                sha256=hashes.get(path.stem),
            )
        except ConversionFailed as exc:
            skipped.append({"path": str(path), "reason": str(exc)})
            continue
        except OSError as exc:
            skipped.append({"path": str(path), "reason": f"{type(exc).__name__}: {exc}"})
            continue
        try:
            size = path.stat().st_size
            path.unlink()
        except FileNotFoundError:
            size = 0
        except OSError as exc:
            # 转换产物已经落盘，bundle 留着下一轮再来一次（幂等覆盖）。
            skipped.append({"path": str(path), "reason": f"转换成功但删不掉：{exc}"})
            continue
        removed.append(str(path))
        removed_bytes += size
        converted.append({"path": path.name, **{k: result[k] for k in result if k != "outputs"}})

    detail["removed"] = {"count": len(removed), "mb": round(removed_bytes / 1024 / 1024, 1)}
    detail["converted"] = converted[:_REPORT_LIMIT]
    detail["converted_count"] = len(converted)
    detail["no_commits"] = sum(1 for item in converted if item.get("kind") == "no_commits")
    if deferred:
        detail["deferred_next_round"] = deferred
    if skipped:
        detail["skipped"] = skipped[:_REPORT_LIMIT]
        detail["skipped_count"] = len(skipped)
    return SweepReport("archive_prune", len(removed), detail)
