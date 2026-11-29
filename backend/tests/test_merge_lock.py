"""两个合并不能互相覆盖（2026-11-28 实测事故后的回归）。

事故经过：两条已批准的任务同时点「确认合入」，两个请求都回了
``200 merged``，但 integration 上只剩后一个的 merge commit —— 先合并的
交付（``concurrent/pi-note.md``）不在树里，而它的任务状态已经是 ``merged``。
根因是两处叠加：

1. 两个合并各自读同一个 base、各自算出 merge 树，``update-ref`` 不带
   old-value，后写覆盖先写（lost update）；
2. 平台没有任何合并串行化，回 200 时并不知道自己的结果已经不在 ref 上。

修复分两层：``merge_lock()`` 把合并串起来（主防线），
``update_ref(expected_old=...)`` 用 ``update-ref <ref> <new> <old>`` 做
CAS（第二道防线）。这里各钉一个用例。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from app.git.repo import CanonicalRepo, GitError, run_git


def _repo(tmp_path: Path) -> CanonicalRepo:
    repo = CanonicalRepo(tmp_path / "canonical.git")
    repo.ensure()
    return repo


def _commit(repo: CanonicalRepo, name: str) -> str:
    """在 integration 之外造一个独立 commit（走 seed 的临时库最省事）。"""
    work = tmp_path_work(repo)
    try:
        run_git("init", "--initial-branch", "work", str(work))
        run_git("config", "core.longpaths", "true", cwd=work)
        (work / f"{name}.txt").write_text(name, encoding="utf-8")
        run_git("add", f"{name}.txt", cwd=work)
        run_git(
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "commit",
            "-m",
            f"add {name}",
            cwd=work,
        )
        commit = run_git("rev-parse", "HEAD", cwd=work).stdout.strip()
        repo.import_objects(work, commit)
        return commit
    finally:
        import shutil

        shutil.rmtree(work, ignore_errors=True)


def tmp_path_work(repo: CanonicalRepo) -> Path:
    import tempfile

    return Path(tempfile.mkdtemp(prefix=".l-", dir=repo.path.parent))


def test_update_ref_refuses_to_overwrite_a_moved_ref(tmp_path):
    """CAS：base 变了就拒绝，而不是把别人的 commit 盖掉。

    这正是事故里"回 200 但内容没了"的那一步 —— 加 old-value 之后，
    git 直接拒绝，调用方拿得到错误，而不是静默丢一份交付。
    """
    repo = _repo(tmp_path)
    base = repo.ref_commit(repo.integration_ref)
    assert base is not None

    first = _commit(repo, "a")
    second = _commit(repo, "b")

    repo.update_ref(repo.integration_ref, first, expected_old=base)
    assert repo.ref_commit(repo.integration_ref) == first

    with pytest.raises(Exception) as excinfo:
        # 还拿旧的 base 当 expected_old：ref 已经被 first 推进过了。
        repo.update_ref(repo.integration_ref, second, expected_old=base)
    assert "expected" in str(excinfo.value).lower() or "cannot lock" in str(excinfo.value).lower()
    # 拒绝之后 ref 仍然停在 first —— 没有半推。
    assert repo.ref_commit(repo.integration_ref) == first


def test_merge_lock_serializes_two_holders(tmp_path):
    """锁：第二个进不来，直到第一个放开。

    用一个"重叠检测"代替计时：两个人同时在锁内时 overlap 会变 True。
    """
    repo = _repo(tmp_path)
    inside = 0
    overlap = False
    lock = threading.Lock()
    order: list[str] = []

    def holder(tag: str, hold_for: float) -> None:
        nonlocal inside, overlap
        with repo.merge_lock():
            with lock:
                inside += 1
                if inside > 1:
                    overlap = True
            order.append(f"enter:{tag}")
            time.sleep(hold_for)
            order.append(f"exit:{tag}")
            with lock:
                inside -= 1

    first = threading.Thread(target=holder, args=("a", 0.4))
    second = threading.Thread(target=holder, args=("b", 0.05))
    first.start()
    time.sleep(0.1)  # 确保 a 先拿到锁
    second.start()
    first.join(timeout=10)
    second.join(timeout=10)

    assert overlap is False, f"两个合并同时在锁内：{order}"
    assert order == ["enter:a", "exit:a", "enter:b", "exit:b"], order


def test_merge_lock_times_out_with_a_readable_error(tmp_path):
    """卡死的锁要能报到人眼前，而不是让请求无限挂着。"""
    repo = _repo(tmp_path)
    held = threading.Event()
    release = threading.Event()

    def hold() -> None:
        with repo.merge_lock():
            held.set()
            release.wait(timeout=10)

    holder = threading.Thread(target=hold)
    holder.start()
    assert held.wait(timeout=5)
    try:
        with pytest.raises(GitError) as excinfo, repo.merge_lock(timeout=0.3):
            pass
        assert "lock" in str(excinfo.value).lower()
    finally:
        release.set()
        holder.join(timeout=10)
