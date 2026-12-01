"""Per-job verify overlays: a fresh detached worktree at one exact commit.

R10 §16 requires the check to run "在要合并的精确 commit" in a "全新 detached
worktree", with a per-worktree gitdir whose writable part is only the overlay
(HEAD, logs, index) while objects come read-only through alternates.

One overlay per job id, never reused: §16 says a requeued job must get a new
overlay, because a dirty overlay is how a "pass" from a previous attempt leaks
into a new one.
"""

from __future__ import annotations

import sys
import uuid
from dataclasses import dataclass
from pathlib import Path

from app.config import settings
from app.git.repo import CanonicalRepo, run_git
from app.git.worktree import WorktreeReclaimError, _force_rmtree


class OverlayError(RuntimeError):
    """The overlay could not be created or verified."""


@dataclass(frozen=True, slots=True)
class Overlay:
    overlay_id: str
    path: Path
    gitdir: Path
    commit: str


class OverlayManager:
    def __init__(
        self, repo: CanonicalRepo, root: Path | None = None, *, objects_dir: Path | None = None
    ) -> None:
        self.repo = repo
        self.root = Path(root) if root is not None else Path(settings.overlay_root)
        self.objects_dir = objects_dir if objects_dir is not None else repo.objects_dir

    def create(self, *, commit: str, job_id: str) -> Overlay:
        overlay_id = f"ov-{uuid.uuid4().hex}"
        self.root.mkdir(parents=True, exist_ok=True)
        path = self.root / f"{job_id}-{overlay_id[3:11]}"
        gitdir = self.root / f"{path.name}.git"
        if path.exists() or gitdir.exists():
            raise OverlayError(f"overlay path for job {job_id} already exists")

        run_git("init", "--separate-git-dir", str(gitdir), str(path))
        run_git("config", "core.longpaths", "true", cwd=path)
        alternates = gitdir / "objects" / "info" / "alternates"
        alternates.parent.mkdir(parents=True, exist_ok=True)
        # `newline="\n"` 是必须的：Windows 上默认会把行尾翻成 CRLF，而 git 读这个文件
        # 时按 LF 切行 —— 于是路径末尾多一个 `\r`，变成
        # `…\objects\r does not exist`，随后 fetch 静默失败、merge 拿着空对象库报冲突。
        # 这段排查花了两轮：报出来的是「冲突在别人的文件里」，实际是对象没取到。
        alternates.write_text(str(self.objects_dir) + "\n", encoding="utf-8", newline="\n")
        run_git("fetch", "--no-tags", str(self.repo.path), commit, cwd=path)
        run_git("checkout", "--detach", "FETCH_HEAD", cwd=path)

        overlay = Overlay(overlay_id=overlay_id, path=path, gitdir=gitdir, commit=commit)
        if not self.is_clean(overlay):
            self.recycle(overlay)
            raise OverlayError(f"overlay for job {job_id} is not a clean checkout of {commit}")
        return overlay

    @staticmethod
    def is_clean(overlay: Overlay) -> bool:
        """R10 §16: ``git status`` must be empty before the check runs."""
        proc = run_git("status", "--porcelain", cwd=overlay.path, check=False)
        return proc.returncode == 0 and not proc.stdout.strip()

    @staticmethod
    def head_commit(overlay: Overlay) -> str:
        return run_git("rev-parse", "HEAD", cwd=overlay.path).stdout.strip()

    @staticmethod
    def changed_files(overlay: Overlay, base_commit: str | None) -> list[tuple[str, str]]:
        """``(status, path)`` pairs for ``base..HEAD``; empty without a base."""
        if not base_commit:
            return []
        proc = run_git(
            "diff",
            "--name-status",
            f"{base_commit}..{overlay.commit}",
            cwd=overlay.path,
            check=False,
        )
        if proc.returncode != 0:
            return []
        rows: list[tuple[str, str]] = []
        for line in proc.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) >= 2:
                rows.append((parts[0].strip(), parts[1].strip()))
        return rows

    def recycle(self, overlay: Overlay) -> None:
        """删掉临时工作树；删不掉就留一行话，别把 verify 任务炸掉。

        ``_force_rmtree`` 现在删失败会抛（2026-12-01：原来 ``ignore_errors=True``
        把 WinError 32 吞了，于是"归档成功、目录还在"）。但 overlay 是**临时**
        校验目录，失败不值得让整个校验失败 —— 何况它被调用于 ``__exit__``，在那里
        抛异常还会盖掉 with 块里真正的错误。

        兜底是现成的：overlay 在 ``data/fw/`` 下，那个根在孤儿扫描的白名单里，
        下一轮 sweep 会把它当孤儿 bundle 一遍再清理。所以这里只留一句话。
        """
        try:
            if overlay.path.exists():
                run_git("worktree", "prune", cwd=overlay.path, check=False)
                _force_rmtree(overlay.path)
            if overlay.gitdir.exists():
                _force_rmtree(overlay.gitdir)
        except WorktreeReclaimError as exc:
            print(f"[overlay] 临时工作树没删干净，留给下一轮孤儿扫描：{exc}", file=sys.stderr)
