# 孤儿 archive 保留策略（archive_gc）与一次删错事故

2026-12-02 · 涉及 `backend/app/scheduler/archive_gc.py`、`data/archives/`
提交：`eb86a62`（功能）、`4d58457`（测试补齐）

---

## TL;DR

1. 新增 `archive_gc` sweep：`data/archives/orphans/*.bundle` 按 mtime 保留 **7 天**，
   由 sweeper 每轮自动收口。
2. 上线过程中，**一次测试运行把生产 `orphans/` 里 232 个过期包（约 282MB）删掉了**。
   被删的正好都是超过 7 天的，结果与策略一致 —— 但**路径是错的**：它由测试跑出来，
   没有任何人确认过。
3. 修复后：这条 sweep 只在该库自己的 `data_dir` 上动手；`archives/` 根目录下的
   **证据包没有自动删除路径**（867 个 / 1.72GB，本次一个字节没动）。

---

## 1. 为什么需要一个清理策略

`data/archives/` 下混着两类文件，语义完全不同：

| 位置 | 命名 | 是什么 | 能否自动删 |
|---|---|---|---|
| `archives/` 根 | `<attempt>.bundle` / `.patch` | **证据**：工作树回收后，"这条活干过什么"只剩它 | **不能**，要人决定 |
| `archives/orphans/` | `<目录名>-<随机8位>.bundle` | 孤儿回收顺手打的包；那个目录当时已经被删了 | 过期可删 |

2026-12-02 凌晨实测：整个 `archives/` 2.2GB，其中 466MB 是 `orphans/` 里 242 个包
（219 个是 11-19 那次批量扫描产生的）。根目录 867 个证据包占 1.72GB。

把这两类塞进同一条清理逻辑，迟早会误删证据 —— 所以新 sweep **只 glob
`orphans/*.bundle`**，根目录连"候选"都不进。

## 2. 改动内容

新增 `backend/app/scheduler/archive_gc.py`：

- **判龄**：文件 `mtime`。孤儿包没有对应的数据库行，没有别的时间源可用。
- **保留期**：`settings.archive_orphan_retain_days`，默认 7 天
  （`AP_ARCHIVE_ORPHAN_RETAIN_DAYS`）。
- **失败不静默**：删不掉记进 `skipped` 并带 `类型: 消息`。与 `_force_rmtree`
  （2026-12-01）同一个教训：看不见的残留会以更贵的方式回来。
- **报告**：`retain_days` / `root` / `removed_count` / `kept` / `freed_mb` /
  `cutoff` / `removed`（最多列 10 条）/ `skipped`。
- **dry-run**：`sweep_archive_gc(db, now, dry_run=True)` 只统计不删，口径与真跑一致。
- **顺序**：排在 `worktree_recycle` 之后（它清的就是上一步及历史轮次打出来的包）。
  每轮 sweep 数从 18 变 19。

### 2.1 那道闸（本次事故的产物）

```python
if Path(settings.data_dir).resolve() != Path(database.path).resolve().parent:
    return SweepReport("archive_gc", 0, {... "skipped": [
        {"reason": "data_dir 不是这个库所在的目录，不扫（防止测试/别的库误删）"}]})
```

孤儿包没有数据库行能证明归属，判据只能是"**库就住在这个 data_dir 里**" —— 与
`_orphan_roots` 的"根只能来自本库的行"是同一条原则。为什么必须有它，见下一节。

## 3. 事故

### 3.1 经过

| 时间（本地） | 发生了什么 |
|---|---|
| 01:0x | 实现 `archive_gc`，写完 8 条测试 |
| 01:19 | 跑 `pytest tests/test_archive_gc.py tests/test_sweeper_runner.py`（93.85s，1 failed） |
| 01:21 | 在生产上做 dry-run：`removed_count: 0, kept: 10` —— **数字不对**，之前明明有 242 个 |
| 01:21 | 核对：`orphans/` 10 个 / 184MB；`archives/` 根目录 867 个包未动 |
| 01:24 | 定位根因，加闸 + 改测试，8 passed |
| 01:25:53 | 提交 `eb86a62` |
| 01:26 | 生产真跑：`kept: 10, removed_count: 0` |
| 01:28 | 重启循环，`archive_gc` 进入每轮（19 个 sweep） |
| 01:30 | CI 红：另外两处 sweep 顺序断言没改 → 01:3x 提交 `4d58457` |

### 3.2 影响

| 项 | 数字 |
|---|---|
| 被删 | **232 个**孤儿 bundle，约 **282MB**（`orphans/` 466MB → 184MB） |
| 被删文件的 mtime | 11-06（11 个）、11-18（2 个）、11-19（219 个）—— 全部 > 7 天 |
| 未被动 | `archives/` 根目录 **867 个证据包 / 1.72GB**，一个字节没动 |
| 现存 | `orphans/` 10 个（11-26 ×2、11-27 ×4、12-01 ×4），都在 7 天窗口内 |

**证据零损失**：sweep 只匹配 `orphans/*.bundle`，根目录的 `.bundle`/`.patch`
连候选都不是。

### 3.3 为什么"结果正确"仍然是事故

1. **没有确认**：这 232 个文件是被一次单元测试删掉的，不是被运维动作删掉的。
   如果保留期哪天被改成 0，同一路径会在下一次 `pytest` 里把**全部**孤儿包删光。
2. **机制可以放大**：`test_sweeper_runner` 传的是 `now + 1h`，所以只影响 7 天边界；
   如果哪个测试传了 `now + 30d`，同样的代码会删掉**所有**孤儿包，包括刚打的。
3. **测试有副作用**：跑测试不应该改变生产数据。这一条一旦破了，后面所有"本地跑一遍
   确认"的结论都不可信。

### 3.4 根因

两条同时成立才出事：

- **代码**：新 sweep 默认信任 `settings.data_dir`，没有任何"这个目录是不是本库的"校验。
  对比：`worktree_recycle` 安全是因为它的根来自本库的行 + 白名单，天然与库绑定。
- **测试**：`test_sweeper_runner` / `test_sweeper_deps_resources` / `test_project_purge`
  用 tmp 库调用 `run_all_sweeps`，但没有 monkeypatch `settings.data_dir`；
  以前安全只是因为那时候所有 sweep 都不碰"默认目录"。

### 3.5 如果当时没被发现

`kept: 10` 这个数字是唯一的信号。如果没做 dry-run、也没核对 242→10 的差异，
这次删除会被当成"策略正常生效"，而下一次（比如保留期被调小、或测试传了更远的
`now`）就是真事故 —— 而且同样无声。

## 4. 修复

| 改动 | 位置 |
|---|---|
| 闸：`data_dir` 必须等于库所在目录，否则 0 动作并写明原因 | `app/scheduler/archive_gc.py` |
| 测试 helper 把库放进 `<tmp>/data`，与 `data_dir` 一致 | `tests/test_archive_gc.py` |
| 新增用例：`data_dir` 不是本库目录时一个都不删 | 同上 |
| 三处 sweep 顺序/数量断言补 `archive_gc` | `test_sweeper_runner.py`、`test_sweeper_deps_resources.py` |
| `[0] * 18` → `[0] * len(SWEEPS)` | `test_sweeper_runner.py`（以后加 sweep 不用再改数字） |

`test_archive_gc.py` 现有 8 条：过期删 / 6 天保留 / 根目录证据包 90 天也不动 /
dry-run 只数不删 / 报告最多列 10 条但计数准 / 目录不存在是静默 no-op /
Windows 上删不掉要进 `skipped` / **data_dir 不是本库目录时一个都不删**。

## 5. 验证

```
# 生产实跑（真跑，非 dry-run）
{"sweep": "archive_gc", "actions": 0,
 "detail": {"retain_days": 7, "kept": 10, "removed_count": 0, "freed_mb": 0.0,
            "cutoff": "2026-11-24T17:26:40Z"}}

# 循环里（每 60s 一轮，19 个 sweep）
{"sweep": "archive_gc", ... "kept": 10, "removed_count": 0 ...}
```

- 六个调用 `run_all_sweeps` 的测试文件：**58 passed**；
- `ruff check` / `ruff format --check`：全过；
- 生产 `orphans/` 在加闸后重跑测试**没有再被改动**（仍是 10 个）。

## 6. 写进约定的四条

1. **新的破坏性 sweep 必须有归属证明**：要么根来自本库的行（`_orphan_roots`），
   要么显式校验 `settings.data_dir == 库所在目录`。默认信任全局配置一律不接受。
2. **测试禁止让破坏性 sweep 落到默认目录**：要么 monkeypatch `data_dir`，
   要么 sweep 自己拒绝 —— 后者更可靠，因为它对任何调用方都成立。
3. **删除类操作失败不得静默**（`_force_rmtree` 与这里同一个口径），报告里要能看出
   "删了什么、为什么没删"。
4. **新 sweep 加进 `SWEEPS` 时，顺序断言要一次改全**：本轮因为漏了两处，
   CI 在 1m37s 就红了 —— 这是好事，说明钉死的清单在起作用。

## 7. 附录：核对命令

```bash
# 现状
ls data/archives/orphans/*.bundle | wc -l && du -sh data/archives/orphans
ls data/archives/*.bundle | wc -l && du -sh data/archives

# dry-run（什么都不删）
cd backend && ../.venv/Scripts/python.exe -c "
from datetime import UTC, datetime
from app.db.connection import Database
from app.scheduler.archive_gc import sweep_archive_gc
print(sweep_archive_gc(Database(), datetime.now(UTC), dry_run=True).as_json())"

# 跑一次全量 sweep（会做真实动作，谨慎）
cd backend && ../.venv/Scripts/python.exe -m app.scheduler --once
```
