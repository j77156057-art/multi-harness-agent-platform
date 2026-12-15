"""证据包保留期：只删 abandoned/cancelled 且超龄的 `.bundle`。

这条 sweep 会删证据，所以测试的重点**不是**"删得干净"，而是"不该删的一个都没删"：

* merged 是交付过的、escalated 还有人在等 —— 都是终态/停泊，但都不许删；
* 没有 artifacts 行的包证明不了状态，宁可留着；
* `.patch` 是删完 bundle 之后代码层面唯一的记录，永远不动；
* 默认（`archive_prune_enabled=False`）只报不删。
"""

from __future__ import annotations

import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.config import settings
from app.db.connection import Database
from app.git.repo import run_git
from app.scheduler import archive_prune as archive_prune_mod
from app.scheduler.archive_prune import ConversionFailed, convert_bundle, sweep_archive_prune
from tests.claim_support import make_database, seed_project, seed_task

NOW = datetime(2026, 12, 2, 0, 0, tzinfo=UTC)


def _rig(tmp_path, monkeypatch, *, enabled: bool = True):
    """库住在 ``<tmp>/data``，证据包在 ``<tmp>/data/archives`` —— 两边一致才会动手。"""
    database = make_database(tmp_path / "data")
    seed_project(database)
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    monkeypatch.setattr(settings, "archive_prune_enabled", enabled)
    monkeypatch.setattr(settings, "archive_prune_days", 30)
    root = tmp_path / "data" / "archives"
    root.mkdir(parents=True, exist_ok=True)
    return database, root


def _bundle(
    database: Database,
    root: Path,
    *,
    task_id: str,
    status: str,
    days_old: float,
    size: int = 1024 * 1024,
) -> Path:
    seed_task(database, task_id=task_id, status=status)
    attempt_id = f"{task_id}.a1"
    with database.transaction() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO task_attempts(attempt_id, task_id, attempt_no, owner,"
            " fencing_epoch, base_commit, head_commit, status, created_at)"
            " VALUES (?, ?, 1, 'harness-1', 0, 'base', 'head', ?, '2026-11-01T00:00:00Z')",
            (attempt_id, task_id, status),
        )
        conn.execute(
            "INSERT INTO artifacts(artifact_id, task_id, attempt_id, kind, uri, hash,"
            " size_bytes, redaction_state) VALUES (?,?,?,'git_bundle',?,?,?, 'clear')",
            (
                f"art-{attempt_id}",
                task_id,
                attempt_id,
                f"data/archives/{attempt_id}.bundle",
                "sha256:0",
                size,
            ),
        )
    path = root / f"{attempt_id}.bundle"
    path.write_bytes(b"x" * size)
    stamp = (NOW - timedelta(days=days_old)).timestamp()
    os.utime(path, (stamp, stamp))
    return path


def _stub_converter(bundle: Path, *, base_commit, status, sha256):
    """替掉真转换：这里只测"转换成功之后删不删"，git 细节另有测试。"""
    diff = bundle.with_suffix(".diff")
    diff.write_text("diff --git a/x b/x\n", encoding="utf-8")
    log = bundle.with_suffix(".log")
    log.write_text("deadbeef\tA <a@x>\t2026-12-01 00:00:00 +0000\tmsg\n", encoding="utf-8")
    return {
        "kind": "converted",
        "outputs": [str(diff), str(log)],
        "tip": "0" * 40,
        "commits": 1,
        "diff_bytes": 21,
    }


def _failing_converter(bundle: Path, *, base_commit, status, sha256):
    raise ConversionFailed("base 不在包里")


def _stub_converter(bundle: Path, *, base_commit, status, sha256):
    """替掉真转换：这里只测"转换成功之后删不删"，git 细节另有测试。"""
    diff = bundle.with_suffix(".diff")
    diff.write_text("diff --git a/x b/x\n", encoding="utf-8")
    log = bundle.with_suffix(".log")
    log.write_text("deadbeef\tA <a@x>\t2026-12-01 00:00:00 +0000\tmsg\n", encoding="utf-8")
    return {
        "kind": "converted",
        "outputs": [str(diff), str(log)],
        "tip": "0" * 40,
        "commits": 1,
        "diff_bytes": 21,
    }


def _failing_converter(bundle: Path, *, base_commit, status, sha256):
    raise ConversionFailed("base 不在包里")


def test_an_old_abandoned_bundle_is_removed_and_its_patch_survives(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-1", status="abandoned", days_old=40)
    patch = root / "T-1.a1.patch"
    patch.write_text("diff", encoding="utf-8")
    stamp = (NOW - timedelta(days=40)).timestamp()
    os.utime(patch, (stamp, stamp))

    report = sweep_archive_prune(database, NOW, converter=_stub_converter)

    assert report.actions == 1
    assert not bundle.exists()
    assert patch.exists(), "patch 是删完 bundle 之后唯一的代码记录"
    assert report.detail["removed"] == {"count": 1, "mb": 1.0}
    assert report.detail["applying"] is True


def test_an_old_cancelled_bundle_is_removed_too(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-2", status="cancelled", days_old=90)

    assert sweep_archive_prune(database, NOW, converter=_stub_converter).actions == 1
    assert not bundle.exists()


@pytest.mark.parametrize("status", ["merged", "escalated", "impl_drift", "awaiting_review"])
def test_other_states_are_never_pruned(tmp_path, monkeypatch, status):
    """merged 是交付过的，escalated 还有人在等 —— 终态不等于可以删。"""
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-3", status=status, days_old=365)

    report = sweep_archive_prune(database, NOW, converter=_stub_converter)

    assert report.actions == 0
    assert bundle.exists()
    assert report.detail["candidates"]["count"] == 0


def test_a_young_bundle_is_outside_the_window(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-4", status="abandoned", days_old=5)

    assert sweep_archive_prune(database, NOW, converter=_stub_converter).actions == 0
    assert bundle.exists()


def test_a_bundle_without_an_artifacts_row_is_kept(tmp_path, monkeypatch):
    """证明不了状态就不删：宁可留一个说不清的包，也不要删错。"""
    database, root = _rig(tmp_path, monkeypatch)
    path = root / "mystery.a1.bundle"
    path.write_bytes(b"x" * 1024)
    stamp = (NOW - timedelta(days=400)).timestamp()
    os.utime(path, (stamp, stamp))

    report = sweep_archive_prune(database, NOW, converter=_stub_converter)

    assert report.actions == 0
    assert path.exists()
    assert report.detail["candidates"]["count"] == 0


def test_it_only_reports_when_the_switch_is_off(tmp_path, monkeypatch):
    """默认只报不删：先看"本来会删哪些、多少 MB"。"""
    database, root = _rig(tmp_path, monkeypatch, enabled=False)
    bundle = _bundle(
        database, root, task_id="T-5", status="abandoned", days_old=60, size=3 * 1024 * 1024
    )

    report = sweep_archive_prune(database, NOW, converter=_stub_converter)

    assert report.actions == 0
    assert bundle.exists()
    assert report.detail["applying"] is False
    assert report.detail["candidates"] == {"count": 1, "mb": 3.0}
    assert report.detail["would_free_mb"] == 3.0
    assert report.detail["removed"] == {"count": 0, "mb": 0.0}
    assert report.detail["candidate_sample"] == [str(bundle)]


def test_dry_run_overrides_the_switch(tmp_path, monkeypatch):
    """开关开着也能被调用方按成只报（脚本里先看一遍时用）。"""
    database, root = _rig(tmp_path, monkeypatch, enabled=True)
    bundle = _bundle(database, root, task_id="T-6", status="cancelled", days_old=60)

    report = sweep_archive_prune(database, NOW, converter=_stub_converter, dry_run=True)

    assert report.actions == 0
    assert bundle.exists()
    assert report.detail["would_free_mb"] == 1.0


def test_it_refuses_when_the_data_dir_is_not_this_databases_home(tmp_path, monkeypatch):
    """2026-12-02 的闸：测试/别的库拿同一个 settings 时，宁可不扫。"""
    database = make_database(tmp_path / "elsewhere")
    seed_project(database)
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    monkeypatch.setattr(settings, "archive_prune_enabled", True)
    root = tmp_path / "data" / "archives"
    root.mkdir(parents=True)
    path = root / "T-7.a1.bundle"
    path.write_bytes(b"x" * 1024)
    stamp = (NOW - timedelta(days=90)).timestamp()
    os.utime(path, (stamp, stamp))

    report = sweep_archive_prune(database, NOW, converter=_stub_converter)

    assert report.actions == 0
    assert path.exists()
    assert "data_dir 不是这个库所在的目录" in report.detail["skipped"][0]["reason"]


@pytest.mark.skipif(os.name != "nt", reason="POSIX 允许删正在被打开的文件")
def test_a_delete_that_fails_is_reported_not_swallowed(tmp_path, monkeypatch):
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-8", status="abandoned", days_old=60)

    with bundle.open("r", encoding="utf-8"):
        report = sweep_archive_prune(database, NOW, converter=_stub_converter)

    assert report.actions == 0
    assert bundle.exists(), "删不掉就留着，下一轮再来"
    reason = report.detail["skipped"][0]["reason"]
    assert "转换成功但删不掉" in reason, "要分得清是转换失败还是删除失败"
    assert "WinError 32" in reason
    assert bundle.with_suffix(".diff").exists(), "转换产物已经落盘，不该白跑一次"


# ------------------------------------------------ 真转换：解包、比对 tree、二进制


def _repo_with_commit(tmp_path, *, extra_commit: bool) -> tuple[Path, str, str, Path]:
    work = tmp_path / "repo"
    run_git("init", "--initial-branch", "main", str(work))
    run_git("config", "user.email", "t@example.com", cwd=work)
    run_git("config", "user.name", "t", cwd=work)
    (work / "a.txt").write_text("one\n", encoding="utf-8")
    run_git("add", "-A", cwd=work)
    run_git("commit", "-m", "base", cwd=work)
    base = run_git("rev-parse", "HEAD", cwd=work).stdout.strip()
    if extra_commit:
        (work / "a.txt").write_text("one\ntwo\n", encoding="utf-8")
        (work / "bin.dat").write_bytes(b"\x00\x01\x02\xff")
        run_git("add", "-A", cwd=work)
        run_git("commit", "-m", "feat: two", cwd=work)
    tip = run_git("rev-parse", "HEAD", cwd=work).stdout.strip()
    bundle = tmp_path / "T-1.a1.bundle"
    run_git("bundle", "create", str(bundle), "main", cwd=work)
    return work, base, tip, bundle


def test_conversion_reproduces_the_commit_exactly(tmp_path):
    """校验靠"apply 后 tree == 原 tree"，这里顺带确认二进制文件也被保住。"""
    _work, base, _tip, bundle = _repo_with_commit(tmp_path, extra_commit=True)

    result = convert_bundle(bundle, base_commit=base, status="abandoned")

    assert result["kind"] == "converted"
    assert result["commits"] == 1
    diff = bundle.with_suffix(".diff").read_bytes()
    assert b"GIT binary patch" in diff, "git diff --binary 必须把二进制带出来"
    log = bundle.with_suffix(".log").read_text(encoding="utf-8")
    assert "feat: two" in log, "提交信息要留住"
    assert result["tip"] in log, "log 里是 base..tip 的提交，tip 自己必须在"
    assert len(log.strip().splitlines()) == 1
    assert not bundle.with_suffix(".orphan.json").exists()


def test_a_bundle_without_commits_becomes_metadata_only(tmp_path):
    """tip == base：这个 attempt 什么都没提交，只落一条元数据。"""
    _work, base, tip, bundle = _repo_with_commit(tmp_path, extra_commit=False)
    assert base == tip

    result = convert_bundle(bundle, base_commit=base, status="cancelled")

    assert result["kind"] == "no_commits"
    meta = bundle.with_suffix(".orphan.json")
    assert meta.exists()
    assert not bundle.with_suffix(".diff").exists()
    assert "没有产生任何提交" in meta.read_text(encoding="utf-8")


def test_conversion_refuses_when_the_base_is_missing(tmp_path):
    _work, _base, _tip, bundle = _repo_with_commit(tmp_path, extra_commit=True)

    with pytest.raises(ConversionFailed, match="base 不在包里"):
        convert_bundle(bundle, base_commit=None, status="abandoned")


def test_a_failed_conversion_keeps_the_bundle(tmp_path, monkeypatch):
    """转换不过就不许删 —— 这是整条链上唯一不能让步的地方。"""
    database, root = _rig(tmp_path, monkeypatch)
    bundle = _bundle(database, root, task_id="T-9", status="abandoned", days_old=60)

    report = sweep_archive_prune(database, NOW, converter=_failing_converter)

    assert report.actions == 0
    assert bundle.exists()
    assert "base 不在包里" in report.detail["skipped"][0]["reason"]


def test_a_net_zero_commit_is_converted_not_refused(tmp_path):
    """提交后 revert（= 空 commit）：净 diff 为空，但提交史要留住、不能永远 skipped。"""
    work = tmp_path / "repo"
    run_git("init", "--initial-branch", "main", str(work))
    run_git("config", "user.email", "t@example.com", cwd=work)
    run_git("config", "user.name", "t", cwd=work)
    (work / "a.txt").write_text("one\n", encoding="utf-8")
    run_git("add", "-A", cwd=work)
    run_git("commit", "-m", "base", cwd=work)
    base = run_git("rev-parse", "HEAD", cwd=work).stdout.strip()
    (work / "a.txt").write_text("two\n", encoding="utf-8")
    run_git("add", "-A", cwd=work)
    run_git("commit", "-m", "change", cwd=work)
    run_git("revert", "--no-edit", "HEAD", cwd=work)
    bundle = tmp_path / "T-10.a1.bundle"
    run_git("bundle", "create", str(bundle), "main", cwd=work)

    result = convert_bundle(bundle, base_commit=base, status="abandoned")

    assert result["kind"] == "converted"
    assert result["commits"] == 2
    assert bundle.with_suffix(".diff").read_bytes() == b""
    log = bundle.with_suffix(".log").read_text(encoding="utf-8")
    assert len(log.strip().splitlines()) == 2
    assert not bundle.with_suffix(".orphan.json").exists()


def test_a_healthy_commit_next_to_a_net_zero_commit_still_validates(tmp_path, monkeypatch):
    """tree 校验没被空 diff 绕过：base tree != tip tree 时仍拒绝。"""
    work = tmp_path / "repo"
    run_git("init", "--initial-branch", "main", str(work))
    run_git("config", "user.email", "t@example.com", cwd=work)
    run_git("config", "user.name", "t", cwd=work)
    (work / "a.txt").write_text("one\n", encoding="utf-8")
    run_git("add", "-A", cwd=work)
    run_git("commit", "-m", "base", cwd=work)
    base = run_git("rev-parse", "HEAD", cwd=work).stdout.strip()
    (work / "a.txt").write_text("two\n", encoding="utf-8")
    run_git("add", "-A", cwd=work)
    run_git("commit", "-m", "change", cwd=work)
    bundle = tmp_path / "T-11.a1.bundle"
    run_git("bundle", "create", str(bundle), "main", cwd=work)

    real_git = archive_prune_mod._git

    def fake_git(args, cwd):
        if args[:1] == ["diff"]:
            # 模拟 diff 输出被外部配置/损坏吃掉，但 commits>0、tree 不同
            return subprocess.CompletedProcess(["git", *args], 0, b"", b"")
        return real_git(args, cwd)

    monkeypatch.setattr(archive_prune_mod, "_git", fake_git)
    with pytest.raises(ConversionFailed, match="校验不一致"):
        convert_bundle(bundle, base_commit=base, status="abandoned")


def test_a_failed_rev_list_is_not_treated_as_zero_commits(tmp_path, monkeypatch):
    _work, base, _tip, bundle = _repo_with_commit(tmp_path, extra_commit=True)
    real_git = archive_prune_mod._git

    def fake_git(args, cwd):
        if args[:1] == ["rev-list"]:
            return subprocess.CompletedProcess(["git", *args], 128, b"", b"fatal: broken history")
        return real_git(args, cwd)

    monkeypatch.setattr(archive_prune_mod, "_git", fake_git)
    with pytest.raises(ConversionFailed, match="rev-list"):
        convert_bundle(bundle, base_commit=base, status="abandoned")
    assert not bundle.with_suffix(".orphan.json").exists()


def test_conversion_accepts_a_relative_bundle_path(tmp_path, monkeypatch):
    _work, base, _tip, bundle = _repo_with_commit(tmp_path, extra_commit=True)
    monkeypatch.chdir(tmp_path)

    result = convert_bundle(Path(bundle.name), base_commit=base, status="abandoned")

    assert result["kind"] == "converted"
    assert Path(result["outputs"][0]).exists()
    assert Path(result["outputs"][0]).is_absolute()
