"""Canonical bare repository, the git runner and the client-push guard.

R10 §13: the canonical repository is owned by the scheduler; Harnesses never
push to it. Object transfer happens the other way round -- the scheduler runs
``git fetch <agent-gitdir> <commit>`` to import objects, then ``update-ref``
(ADR-059). Because that path never goes through the receive port, a pre-receive
hook is safe to use as the guard for *client* pushes, which is what makes
"直接写集成分支的测试失败" a real rejection rather than a convention.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from app.config import settings
from app.db.connection import _lock_file, _unlock_file
from app.git.branch import is_integration_ref

INTEGRATION_BRANCH = "integration"

#: Windows 上 ``open("a+b")`` 在另一进程已持有/正在锁该文件时会先抛
#: PermissionError——和 ``app/db/connection.py::_lock_file`` 注释里写的是
#: 同一个坑，那里只在 ``msvcrt.locking`` 阶段重试；重试必须补在 open 这一层。
#: 所以这里同样在调用侧做有界重试（deadline + 轮询），超时后抛清晰异常。
_ENSURE_LOCK_OPEN_TIMEOUT_S = 5.0
_ENSURE_LOCK_OPEN_POLL_S = 0.1

#: 合并锁的等待上限。一次合并含 overlay 创建、fetch、git merge、integration
#: check，十几秒到几分钟；排队方要等得起，但不能无限等（卡死的锁要能报错）。
MERGE_LOCK_TIMEOUT_S = 300.0

#: Git needs an identity to create the repository's first commit. Scoped to this
#: process, never written to any config file.
_IDENTITY = (
    "-c",
    "user.name=agent-platform-scheduler",
    "-c",
    "user.email=scheduler@localhost",
)


class GitError(RuntimeError):
    """A git invocation failed."""


def run_git(
    *args: str, cwd: Path | None = None, check: bool = True, env_extra: dict | None = None
) -> subprocess.CompletedProcess[str]:
    """Run git with a sanitised environment.

    The ambient git configuration is deliberately not trusted: a developer's
    ``commit.gpgsign`` would otherwise change what the tester asserts about.
    ``core.autocrlf`` is handled explicitly below rather than inherited -- it is
    the one setting that is worth pinning for *every* caller, because getting it
    wrong is silent (see the pin's comment).

    Note that ``GIT_CONFIG_NOSYSTEM=1`` only disables **system** config; a rule
    in ``~/.gitconfig`` still applies. Everything this function must not inherit
    has to be pinned here by name. This is not theoretical: on this machine
    ``core.autocrlf=true`` came from the system layer, so turning that layer off
    silently left the platform with no line-ending policy at all.
    """
    env = dict(os.environ)
    env.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_AUTHOR_NAME": "agent-platform-scheduler",
            "GIT_AUTHOR_EMAIL": "scheduler@localhost",
            "GIT_COMMITTER_NAME": "agent-platform-scheduler",
            "GIT_COMMITTER_EMAIL": "scheduler@localhost",
        }
    )
    # Caller-supplied environment goes on **before** the pins are numbered, and
    # that order is load-bearing: a caller that brings its own
    # ``GIT_CONFIG_COUNT``/``GIT_CONFIG_KEY_*`` (tests do) would otherwise
    # overwrite the count after the pins were written and take every pin with it
    # -- ``core.autocrlf`` would read back empty and index 0's ``core.quotepath``
    # would be replaced. Applied first, the caller's pairs keep their indices and
    # the pins are appended after them.
    if env_extra:
        env.update(env_extra)
    # Pinned through ``GIT_CONFIG_*`` instead of ``-c`` so that a caller which
    # already exports its own ``GIT_CONFIG_*`` keeps theirs: the pairs are
    # appended at the caller's count, not overwriting index 0.
    config_count = 0
    try:
        config_count = int(env.get("GIT_CONFIG_COUNT", "0") or 0)
    except ValueError:
        config_count = 0
    pins: list[tuple[str, str]] = [
        # ``core.quotepath=false``: by default git *quotes* non-ASCII paths in
        # status/diff output ("docs/\350\207\250...") and quotes paths with
        # spaces. The scope check then compared an escaped path against the raw
        # authorized one and refused every task whose path was not plain ASCII
        # -- a member that wrote exactly the right file was told it had written
        # outside its scope.
        ("core.quotepath", "false"),
        # ``core.autocrlf=true``: the pin for the 2026-11-21 incident. A commit
        # made through the admin-command channel stored 20 files as CRLF blobs
        # while history was LF, which turned a ~40-line change into a 17.5k-line
        # whole-file rewrite of ``flat-office.js``. Nothing else pointed at it:
        # the file *contents* on disk were right and all 63 tests were green --
        # the only trace was a diff size nobody reads.
        #
        # Why it happened even though the developer had ``core.autocrlf=true``:
        # that setting lives in the **system** config on this machine
        # (``PortableGit/etc/gitconfig``), and ``GIT_CONFIG_NOSYSTEM=1`` below
        # turns the system layer off. So the worker process saw *no* autocrlf at
        # all -- the human's own ``git commit`` normalised and the platform's
        # ``git add`` did not. That is the whole mechanism; the pin restores the
        # behaviour the developer already believed they had.
        #
        # Which values reproduce it (measured, not assumed -- get this wrong and
        # the next person tests the pin with the wrong value, sees no bug, and
        # deletes it): ``false``, or unset with no layer supplying ``true``.
        # ``input`` does **not** reproduce it: ``input`` also converts CRLF to LF
        # on add, it only skips the LF-to-CRLF worktree conversion on checkout,
        # so a CRLF file still lands as an LF blob. ``true`` is what this
        # repository already uses, so the pin changes no line ending anyone had.
        #
        # It lives here, not at the call sites, because the call sites keep
        # multiplying: pinning it in the admin-command helper fixed one of the
        # four paths that commit (the member worktree in ``adapter/fake.py``, the
        # formal worker's commit, and the canonical seed commit were all still
        # exposed). Do not delete this on the assumption that some caller pins
        # it, and do not assume a caller is covered because *it* looks careful.
        ("core.autocrlf", "true"),
    ]
    if os.name == "nt":
        # 临时 init/clone 出来的仓库不继承任何 per-repo 配置；深根下对象路径
        # 会超 MAX_PATH，统一在环境层开扩展长度路径。
        pins.append(("core.longpaths", "true"))
    for key, value in pins:
        env[f"GIT_CONFIG_KEY_{config_count}"] = key
        env[f"GIT_CONFIG_VALUE_{config_count}"] = value
        config_count += 1
    env["GIT_CONFIG_COUNT"] = str(config_count)
    proc = subprocess.run(
        ["git", *args],
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    if check and proc.returncode != 0:
        raise GitError(f"git {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc


def pre_receive_hook() -> str:
    """The canonical repository's client-push guard.

    Rejects everything except agent branches, and rejects those too on the two
    refs the Merge Worker owns. The scheduler's own publishes use ``update-ref``
    and never reach this hook.
    """
    return """#!/bin/sh
# Installed by the scheduler (R10 §13 / ADR-059). Harnesses publish through
# publish_task_branch, which imports objects with a local fetch and writes the
# ref from inside the scheduler -- that path never reaches this hook. So every
# client push is refused; integration and main get their own message because
# "you may only write the scheduler's refs" and "you may not write at all" are
# different mistakes.
status=0
while read -r old new ref; do
  case "$ref" in
    refs/heads/integration|refs/heads/main)
      echo "rejected: $ref may only be written by the Merge Worker" >&2
      status=1
      ;;
    *)
      echo "rejected: client pushes are not accepted; use publish_task_branch" >&2
      status=1
      ;;
  esac
done
exit $status
"""


@dataclass(frozen=True, slots=True)
class CanonicalRepo:
    """A bare repository the scheduler owns."""

    path: Path

    @classmethod
    def from_settings(cls) -> CanonicalRepo:
        return cls(Path(settings.canonical_repo))

    @property
    def objects_dir(self) -> Path:
        return self.path / "objects"

    @property
    def integration_ref(self) -> str:
        return f"refs/heads/{INTEGRATION_BRANCH}"

    def ensure(self) -> None:
        """Create the bare repository, seed ``integration`` and install the hook."""
        with self._ensure_lock():
            if not (self.path / "HEAD").exists():
                self.path.parent.mkdir(parents=True, exist_ok=True)
                run_git("init", "--bare", "--initial-branch", INTEGRATION_BRANCH, str(self.path))
                # The Merge Worker and the push proxy write refs/heads/<branch>
                # here, and a long branch name can exceed Windows' MAX_PATH; the
                # same extended-length-path switch as worktrees (R10 §14).
                run_git("config", "core.longpaths", "true", cwd=self.path)
            self.install_hook()
            if self.ref_commit(self.integration_ref) is None:
                self._seed_integration()

    @contextmanager
    def _ensure_lock(self) -> Iterator[None]:
        """Serialize first-run repository creation across worker processes.

        Several formal workers can start at once. Without a lock they all see
        the empty bare repository and race through ``git init``/seed commit,
        leaving ``HEAD.lock`` or the temporary seed repository behind.
        """
        with self._flock(".ensure.lock", _ENSURE_LOCK_OPEN_TIMEOUT_S):
            yield

    @contextmanager
    def merge_lock(self, *, timeout: float = MERGE_LOCK_TIMEOUT_S) -> Iterator[None]:
        """Serialize merges into ``integration`` across worker processes.

        两个合并同时开跑时，各自从同一个 base 算出一棵 merge 树，再先后
        ``update-ref`` —— 后写的把那一个覆盖掉：先合并的交付不在 integration
        里，任务却已经标成 ``merged``（实测 2026-11-28：两个请求都回
        ``200 merged``，``concurrent/pi-note.md`` 最后不在树上）。

        CAS（``update_ref(expected_old=...)``）能挡住覆盖，但挡不住两份工作
        白做一遍，所以先把合并串起来；CAS 留作第二道防线（防锁被绕过）。
        等待上限比 ensure 长得多：一次合并含 overlay、fetch、merge、
        integration check，十几秒到几分钟。
        """
        with self._flock(".merge.lock", timeout):
            yield

    @contextmanager
    def _flock(self, suffix: str, timeout: float) -> Iterator[None]:
        """按名字取一把跨进程文件锁（Windows ``msvcrt`` / POSIX ``flock``）。"""
        lock_path = self.path.with_name(self.path.name + suffix)
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        # Windows 坑：另一进程持有该锁文件时，open("a+b") 本身就先抛
        # PermissionError，根本轮不到 ``msvcrt.locking`` 的重试阶段。原因与
        # ``app/db/connection.py::_lock_file`` 的注释一致——必须在调用侧重试。
        deadline = time.monotonic() + timeout
        while True:
            try:
                handle = lock_path.open("a+b")
                break
            except PermissionError as exc:
                if time.monotonic() >= deadline:
                    raise GitError(
                        f"could not open the lock {lock_path} within "
                        f"{timeout}s: it appears to be "
                        f"held by another process ({exc})"
                    ) from exc
                time.sleep(_ENSURE_LOCK_OPEN_POLL_S)
        acquired = False
        try:
            remaining = max(0.05, deadline - time.monotonic())
            try:
                # ``_lock_file`` 自己会轮询（Windows ``LK_NBLCK`` 非阻塞），
                # 传剩余预算，别让它默认的 10s 盖过调用方给的期限。
                _lock_file(handle, timeout_s=remaining, poll_s=_ENSURE_LOCK_OPEN_POLL_S)
                acquired = True
            except (OSError, PermissionError) as exc:
                raise GitError(
                    f"could not lock {lock_path} within {timeout}s:"
                    f" it is held by another process ({exc})"
                ) from exc
            yield
        finally:
            if acquired:
                _unlock_file(handle)
            handle.close()

    def _seed_integration(self) -> None:
        """Create the root commit ``integration`` starts from.

        An empty repository has no HEAD for a first claim to freeze, and R10 §11
        requires base_commit to be the integration HEAD at claim time.

        Seeding deliberately does not ``git push``: the pre-receive hook installed
        by :meth:`ensure` refuses client writes to ``integration``, and the
        scheduler is supposed to be the exception that writes it from inside.
        This is that same path -- import objects, then ``update-ref``.
        """
        # Keep the unique suffix, but use a deliberately short prefix: this
        # directory is nested below the canonical path and Windows Git object
        # names can otherwise exceed MAX_PATH in the deep-root regression.
        work = Path(tempfile.mkdtemp(prefix=".s-", dir=self.path.parent))
        try:
            run_git("init", "--initial-branch", INTEGRATION_BRANCH, str(work))
            # fetch 会派生 upload-pack 子进程读这个临时库的对象；环境层配置
            # 到不了那条路，per-repo 配置才是 worktree 已验证的生效方式。
            run_git("config", "core.longpaths", "true", cwd=work)
            readme = work / "README.md"
            readme.write_text(
                "# canonical integration seed\n\n"
                "Created by the scheduler so the first claim has an integration HEAD "
                "to freeze (R10 §11).\n",
                encoding="utf-8",
            )
            run_git("add", "README.md", cwd=work)
            run_git(*_IDENTITY, "commit", "-m", "chore: seed integration", cwd=work)
            commit = run_git("rev-parse", "HEAD", cwd=work).stdout.strip()
            self.import_objects(work, commit)
            self.update_ref(self.integration_ref, commit)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def install_hook(self) -> None:
        hooks = self.path / "hooks"
        hooks.mkdir(parents=True, exist_ok=True)
        hook = hooks / "pre-receive"
        hook.write_text(pre_receive_hook(), encoding="utf-8", newline="\n")
        hook.chmod(0o755)

    def ref_commit(self, ref: str) -> str | None:
        proc = run_git("rev-parse", "--verify", "--quiet", ref, cwd=self.path, check=False)
        commit = proc.stdout.strip()
        return commit or None

    def is_initialized(self) -> bool:
        """Whether the bare repository actually exists on disk.

        The same predicate :meth:`ensure` uses to decide it must create the
        repository; a misconfigured ``AP_CANONICAL_REPO`` reads as "not there".
        """
        return (self.path / "HEAD").exists()

    def has_object(self, commit: str) -> bool:
        """Whether the commit object can actually be consulted.

        A git that cannot run against its own directory (a misconfigured
        canonical path makes ``subprocess`` fail before git starts) answers
        False, not an exception: "cannot see it" is exactly "not reachable"
        as far as every caller can act on it.
        """
        try:
            proc = run_git("cat-file", "-e", f"{commit}^{{commit}}", cwd=self.path, check=False)
        except OSError:
            return False
        return proc.returncode == 0

    def read_file(self, ref: str, path: str) -> str | None:
        """Read a blob from ``ref``'s tree, or return ``None`` when absent.

        The runtime policy lives in the repository it governs, so the runtime
        reads it from ``integration`` instead of assuming the platform checkout
        is the project under test.
        """
        proc = run_git("show", f"{ref}:{path}", cwd=self.path, check=False)
        if proc.returncode != 0:
            return None
        return proc.stdout

    def update_ref(self, ref: str, commit: str, *, expected_old: str | None = None) -> None:
        """Point ``ref`` at ``commit``. Scheduler-internal, so no hook runs.

        ``expected_old`` turns this into a compare-and-swap: git refuses the
        update when the ref no longer points where the caller thought. Pass it
        **always** when the caller computed its new value from an earlier read
        of the same ref -- otherwise two merges that started from the same base
        silently overwrite each other, and the loser's delivery is gone while
        the platform still reports it as merged (measured 2026-11-28: two
        concurrent merges both answered ``200 merged``, only the second one
        reached ``integration``, and ``concurrent/pi-note.md`` was missing from
        the tree).
        """
        argv = ["update-ref", ref, commit]
        if expected_old is not None:
            argv.append(expected_old)
        run_git(*argv, cwd=self.path)

    def import_objects(self, agent_gitdir: Path, commit: str) -> None:
        """Fetch objects from an agent gitdir into canonical (ADR-059 step 2)."""
        run_git("fetch", "--no-tags", str(agent_gitdir), commit, cwd=self.path)

    def is_integration_write_attempt(self, ref: str) -> bool:
        return is_integration_ref(ref)
