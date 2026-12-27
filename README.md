# Multi-Harness Agent Platform

> 一个面向多 AI 编程窗口的任务协作与交付平台：让多个 Harness 并行工作时，任务领取、崩溃恢复、验证、人工审核和合并都可控、可追溯。

项目将 AI 编程协作中容易失控的部分实现为有状态、有约束、可恢复的后端流程，并配套一个可观察的 Agent Office 界面。

## 在线演示页

**https://37kr9qqtq9t5bmu2v4z.traesite.cn**

对外展示的单页站点：问题清单、可交互的九步交付链路、Agent Office 真实界面录屏（24 秒）、六条核心机制的测试证据、架构与数据流图、真实任务的事件流重放，以及三步启动命令。

源码在 `site/index.html`，录屏与封面在 `site/assets/`，纯静态、无外部请求；改完重新部署即可，不需要构建。录屏取自 `data/state.db` 中项目「平台体检工具」的真实任务（方案批准 → 领取 → 执行 → 校验 → 人工批准 → 合入主分支），未做剪辑拼接，页面里能看到该任务的正文与失败原因，公开分享前先确认内容范围。

## 先看它解决什么问题

当 Codex、Claude Code、OpenCode 等多个编程窗口同时为同一个项目工作时，常见问题不是“模型能不能写代码”，而是协作边界不清：

- 两个窗口同时领取同一任务，最后谁的结果有效说不清。
- 窗口崩溃或网络中断后，任务卡在“有人负责”的状态，其他执行者无法接手。
- 旧窗口恢复后继续写入，可能覆盖已经接管任务的新窗口结果。
- 测试通过和代码被允许合并之间缺少明确的证据链。
- 不同 Harness 的 CLI、输出格式、工作区和模型选择方式不同，接入一个就要写一套特殊逻辑。
- 只看最终状态无法解释“谁在什么时候做了什么”，故障排查只能依赖日志猜测。

本项目用一条明确的交付链路处理这些问题：

```text
任务计划
  │
  ▼
Claim（领取） → Lease / Heartbeat（租约与存活） → Harness 工作区
  │                                             │
  │                                             ▼
  └────────────── 崩溃恢复 / 接管 ← Verify（验证提交结果）
                                                   │
                                                   ▼
                                  Human Review（人工审核）
                                                   │
                                                   ▼
                                          Merge（受控合并）
```

## 这个项目的核心价值

### 1. 把“谁能写入”变成可检查的状态，而不是约定

领取任务会创建 attempt、lease 和 fencing epoch。真正写入任务状态的接口会同时检查任务、attempt 和 epoch；旧窗口即使恢复，也不能凭旧 epoch 继续操作。

这解决的是分布式协作中的 **stale writer** 问题：任务已经被新执行者接管时，旧执行者的延迟请求不能覆盖新状态。

### 2. 把重试设计成幂等操作

Claim 使用请求级和任务项级两层记录。同一个请求重放会返回原结果；同一个幂等键携带不同内容则拒绝，而不是悄悄创建第二个 attempt。

这使网络重试、CLI 重试和进程恢复可以安全进行，也让“请求发过但客户端没收到响应”的场景有确定行为。

### 3. 把崩溃恢复设计成正式流程

租约由平台自己的时钟管理，而不是相信 Harness 上报的时间。租约过期后，任务可以进入恢复/接管流程，新 attempt 获得递增的 fencing epoch，旧 attempt 的心跳和写入会被拒绝。

因此“执行窗口消失”不会等价于“任务永久丢失”，而是一个可检测、可接管的状态转换。

### 4. 把验证、审核和合并分开

执行者提交的是结果和 commit，不是直接写入主分支。平台先验证，再进入人工审核；审核还要求对应的 review lease 和被审核 commit 一致，最后才允许合并。

这条链路把三个容易混在一起的问题拆开：

```text
执行者完成 ≠ 验证通过 ≠ 人工批准 ≠ 已合并
```

### 5. 用事件流保留可重建的事实

SQLite 保存当前投影，`task_events` 保存关键状态变化。事件序号单调递增、事件记录追加写入，库内提供事件重放原语（`EventStore.replay`）。任务状态、执行者、审核者、commit 和错误原因因此可以回溯。

投影本身也可以从事件重建：`app.tools.rebuild` 把最新 checkpoint（`schema_migration_applied`，payload 标注 `projection.checkpoint.v1`）读入 reducer，再叠加其后的生命周期事件，写出一个完整的新库。运行：

```bash
python -m app.tools.rebuild --source data/state.db --snapshot \
    --to /tmp/rebuilt.db --verify
```

`--verify` 对 15 张任务聚合表（projects/groups/plans/plan_snapshots/tasks/attempts/claims/leases/receipts/verify_jobs/reviews/decisions/acceptance/workspaces）和 `task_events` 逐表逐列 diff。用 `--report` 查看无法由事件重建的表及具体缺口：token 哈希、消息正文、外部文件状态、纯运行时投影等。

这让系统不仅能回答“现在是什么状态”，还能回答“为什么变成这个状态”，并在投影损坏时用一条命令从事件日志恢复。

## 具体展示了哪些工程能力

| 能力 | 项目中的实现 | 设计关注点 |
|---|---|---|
| 并发领取 | SQLite 事务、条件更新、请求幂等记录 | 两个真实数据库连接同时抢同一任务时，只创建一个 attempt |
| 租约与接管 | lease token、平台时钟、过期扫描、epoch 递增 | 租约过期后允许恢复，旧执行窗口不再拥有写入权 |
| 防止旧写入 | guarded write + fencing epoch + attempt 校验 | 接管发生在请求途中时，避免 stale writer 覆盖新 owner |
| 结果验证 | verify profile、命令白名单、verification receipt | 未验证的提交不能直接进入 review 或 merge |
| 人工审核 | review lease、commit 一致性、权限矩阵 | 审核身份和被审核 commit 都必须可确认 |
| 受控合并 | canonical repo、隔离 worktree、merge worker | 合并边界和证据可以复现 |
| 事件追踪 | append-only event store、全局 seq、checkpoint + reducer、`app.tools.rebuild` | 轨迹可回溯；任务聚合 15 张表可重建并逐列 diff，无法重建的表逐项列出具体缺口 |
| 多 Harness 适配 | 注册表、统一 adapter protocol、CLI 输出解析 | 将不同 CLI 的差异限制在适配器边界 |
| 运行期巡检 | runtime driver、sweeper、liveness/budget 检查 | 持续推进状态并发现卡住的执行 |
| 可观察界面 | Agent Office + 本地预览网关 + 运行观测 | 查看任务、成员、事件、输出和额度；运行观测页汇总 Token 趋势、阶段耗时、窗口协作表现与跨窗口时间线，不暴露内部凭据 |
| 自建产品 | 目标 → 细化 → 传阅 → 派单 → 评审 → 合入 | 把一句话目标变成能运行、可验证的产品（见下节） |

## 一条完整的端到端路径

系统中一条任务从创建到合并大致经过以下步骤：

1. 管理员发布并批准任务计划，形成不可随意修改的 snapshot。
2. Harness 通过统一 adapter 请求 claim；平台使用幂等键处理重复请求。
3. 平台为成功领取的任务创建 attempt、development lease 和 fencing epoch。
4. runtime driver 为 attempt 准备隔离 Git worktree，Harness 在其中实现任务。
5. Harness 发布分支和 commit，提交结果；平台保存对应的 receipt。
6. Verify worker 根据计划快照中的 profile 执行检查，失败结果不会进入审核。
7. 管理员获取 review lease，针对指定 commit 提交 approve 或 findings。
8. 只有验证通过、审核通过且 commit 仍匹配时，Merge worker 才执行合并。
9. 每个关键动作写入事件流，Agent Office 可读取当前投影和操作轨迹。

## 平台给自己造了一个产品

2026-11-19 在本机实测：把一个真实目标交给平台，让平台用**自己的链路**造出一个能跑的产品——
`tools/doctor/`（平台体检 CLI）。走的就是上面那条链路，人只做了三类动作：批准方案、
在基线错位时撤下重派、给交付失败的窗口改派。

```text
交目标（完整规格）
  → 管理员 Harness 细化出 3 个任务（主程序 / 单元测试 / 使用说明）
  → 两轮传阅：3 个窗口各出一份意见，管理员并入方案
  → 人审批准
  → 派单 → 成员窗口各自领活 → 校验 → 跨 provider 评审 → 合入 integration
```

三件交付由窗口产出、由平台合入（不是人手写的）：

| 文件 | 行数 | 内容 |
|---|---|---|
| `tools/doctor/doctor.py` | 957 | 只读体检 CLI：窗口面 / 额度面 / 账本面 |
| `backend/tests/test_doctor.py` | 948 | 20 项单元测试，假数据注入，不打真平台 |
| `docs/notes/doctor.md` | 281 | 使用说明与口径，字段名以实现里的常量表为准 |

产品回答一个问题：这个平台现在健康吗、哪里不健康。只读、不花任何额度。
两条命令如下——**代码块里只有命令本身**，整块复制就能跑（行内注释会让某些 shell 连注释一起粘过去）：

```bash
python tools/doctor/doctor.py
python tools/doctor/doctor.py --json
```

第一条给人读报告，第二条给机器读一个 JSON 文档。

两条命令按顺序敲即可，**不要用 `&&` 串成一行**：体检发现问题时退出码是 `1`，`&&` 会把第二条短路掉（不报错，只是不跑）。
要指向别的数据目录时，cmd.exe 里请用带引号的写法 `set "AP_DATA_DIR=D:\path"`——
`set AP_DATA_DIR=D:\path` 会把路径末尾的空格一起设进变量，于是体检报「读不到」。

退出码只有三种：`0` 没发现问题、`1` 发现问题、`2` 体检自己跑不起来（读不到平台数据）。
逐面口径见 [`docs/notes/doctor.md`](docs/notes/doctor.md)。

真机真数据的实测结果：人读报告三面齐全、退出码 1（它指出一条按量计费的通道）；
`--json` 的 stdout 是可被 `json.loads` 解析的单个文档；指向空数据目录时退出码 2，每面报「读不到 X」；
**运行前后平台数据目录没有任何新增或修改文件**（连 `-wal`/`-shm` 边车文件都没有）——它是体检，不是干预。

这一轮同时暴露了两条平台自身的边界，值得单独说清：

- **目标仓库必须先有「要改的那棵子树」**：窗口的工作树基线来自 canonical 仓库的 integration 分支。
  第一次派单时那个分支指向的是一个不含平台源码的种子仓库，成员在这样的树上只能凭空捏造接口——
  文件确实写了、在契约路径内、提交也确实存在，审阅与合并都看不出破绽。开工前先核对基线里有没有目标代码。
- **平台的合并闸门只跑仓库声明的那一个 profile**（这里是文档契约，不跑 lint 也不跑 pytest），
  所以「平台合进来了」不等于「仓库门禁会绿」：交付的测试文件带着一处 ruff 导入顺序违规被顺利合入。
  交付物合进来之后，仓库自己的门禁必须再跑一遍。

## 架构

```text
┌──────────────────────────────────────────────────────────┐
│ Agent Office                                             │
│ Vite + 原生 JavaScript · 任务 / Harness / 事件 / 输出观察 │
└───────────────────────┬──────────────────────────────────┘
                        │ local preview gateway
┌───────────────────────▼──────────────────────────────────┐
│ FastAPI API                                              │
│ auth · tasks · claim · lease · verify · review · merge   │
└───────┬───────────────────┬───────────────────┬──────────┘
        │                   │                   │
   SQLite + WAL       Worker / Scheduler    Adapter Registry
   domain tables      sweeper / runtime     Codex / Claude /
   append-only events driver                OpenCode / ...
        │                   │                   │
        └─────────────── Canonical Git Repo ───────────────┘
                         isolated worktrees
```

### 为什么选择 FastAPI + SQLite

这是一个本地优先、强调状态一致性和可验证流程的项目。SQLite 能在不依赖外部数据库的情况下提供事务、WAL、约束和单文件数据存储，便于快速启动和复现；FastAPI 则让 API、鉴权和集成测试保持清晰。

这不是对生产部署的结论。多副本部署、远程数据库、密钥托管、队列和高可用需要额外的架构选择，当前版本明确把范围放在本地协作平台核心链路和可复现验证上。

## 可验证证据

README 不把“有代码”当成“已验证”。仓库中已有针对关键风险的测试：

- `backend/tests/test_claim_concurrency.py`：使用两个真实 SQLite 连接同时抢同一任务，断言只能创建一个 attempt 和一条 claim 事件；相同请求重放只得到一个结果。
- `backend/tests/test_adapter.py`：覆盖 claim → start → commit → publish → verify → review → merge 的完整链路，并覆盖 stale attempt 被接管后的旧 epoch 拒绝。
- `backend/tests/test_database_events.py`：验证迁移幂等、WAL、事件序号、事件重放、追加写入约束和事务一致性。
- `backend/tests/test_admin_multi_harness_review.py`：用三个独立 Harness 走管理员派发与逐项审核，验证 Harness 不能冒充管理员 review。
- `backend/tests/test_agenttools.py`：平台工具的三条下限（路径 / 凭据 / 命令）、文本协议循环的"拒绝回灌"、以及审阅只读。
- `backend/tests/test_agenttools_mcp.py`：MCP 协议本身，以及"别人的尝试借不走、过期尝试自动关闭、工作树指到工位目录外就拒"。
- `backend/tests/test_agenttools_wiring.py`：把工具交给 CLI 的那一层——令牌不进 argv、写进工作树的配置算临时文件、**声明不许覆盖授权落点**（否则交付物能被藏进临时文件删掉）。
- `backend/tests/test_runtime_driver.py`：用真实 Git 和隔离 worktree 驱动任务从 claim 到 publish/submit，而不是只手工拼数据库状态。
- `backend/tests/test_doctor.py`：平台自建产品的 20 项单元测试——三个检查面在假数据下的结论行、退出码 0/1/2 三态、`--json` 是单个文档、读失败不降级成空数据、运行不落库也不产生 WAL 边车文件。
- `backend/tests/test_readme_examples.py`：把上面那两条体检命令从 README 原文里抠出来**真的跑一遍**（子进程 + 临时数据目录），断言人读报告的三面结构、`--json` 的单文档约定、退出码三态，以及「体检不往数据目录里写东西」。README 的命令因此是**可执行文档**，不是抄在纸上的样子。
- `backend/tests/test_project_creation_requests.py`：审批时把项目/群 ID 修订到既有项目/群、或另一条 pending 申请已占用的 ID 时返回 409（`project.id_conflict` / `group.id_conflict`），整个事务回滚、申请仍为 pending；并发批准只有一个成功。
- `tools/docstate/docstate.py`：98 项机械断言，逐条核对本文件与 `docs/spec/0.3-R10.md` 的口径是否一致。
- `cd office && npm run build`：验证前端生产构建。
- `git diff --check`：检查提交中的空白和补丁格式问题。
- `scripts/verify-start-fresh.ps1`（仅 Windows）：把源码复制到临时根、用目录联接复用 `.venv` / `office/node_modules`，在随机端口和守卫 PATH/HOME 下真实运行 `start-fresh.ps1`。验证从零启动（后端强制认证、项目/群、令牌、`runtime`/`scheduler`/办公室）、watch 循环发现新 CLI 后登记窗口/补成员/起 worker、逐个杀掉 scheduler/runtime/backend/office 后自愈、错项目调用被拒、幂等重跑不换 PID/密钥、人工移除的成员不会被加回，以及失败或结束后进程/端口/临时目录的清理。CI 的 Windows job 会运行它。

运行后端测试：

```bash
cd backend
python -m pytest
```

运行前端构建与冒烟脚本：

```bash
cd office
npm ci
npm run build
npx playwright install chromium     # 每条 verify-*.mjs 都要开真实浏览器，只装一次
npm run verify
```

`npm run verify` 顺序跑 `office/scripts/verify-*.mjs`，连的是真实本地环境而不是假数据。有几条需要先准备夹具，缺了会打印「缺什么、怎么准备」后跳过（退出码 2），不会变成一个看不懂的 assert：

- **Chromium**：上面那条 `npx playwright install chromium`。
- **本机 Ollama 有 `qwen3:4b`**：`verify-harness-connections.mjs` 会问 `http://127.0.0.1:11434`。没有就先 `ollama pull qwen3:4b`，并确认 `ollama serve` 在跑。
- **分组里至少两个项目、各有一条任务**：`verify-office-project-scope.mjs` 要把两个项目的任务摆在一起才验得出隔离。
- **界面里有待你处理的事**：`verify-office-alerts.mjs` 默认要求真实待办；不想等可以 `OFFICE_ALERTS_STUB=1` 注入一条管理员模型失败。
- **一个已经开工的项目**：新建项目后界面会自动弹「开工向导」，挡住后面的点击。脚本会先把它关掉；关不掉就说明这个项目还没开工，会提示先在界面完成一次开工。

`verify.mjs` 只把「失败」算成非零退出，跳过会单独列出来，所以不会静默变绿。

## 五分钟本地演示

### 前置环境

- Python 3.11 或更高版本
- Node.js 18 或更高版本，包含 npm
- Git
- 首次安装时可访问 Python Package Index 和 npm registry

不需要预先安装真实 Harness CLI，不需要 API key，也不需要连接模型中继即可运行本地基础演示。真实 Harness、模型服务、Buzz relay 和 provider key 属于可选集成。

### Windows

在仓库根目录打开 PowerShell（或 cmd）：

```powershell
.\setup.bat
.\start.bat
```

**为什么是 `.\setup.bat` 而不是 `.\setup.ps1`**：Windows 默认执行策略是 `Restricted`，直接跑 `.ps1` 会在第一行之前就被拒绝（`... cannot be loaded because running scripts is disabled on this system`）。`setup.bat` 用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1` 跑同一条安装路径，`Bypass` 只作用于这一次进程，不改机器的执行策略；`start.bat` 也是这么写的。想直接用 `.ps1` 就得自己改策略（例如 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`），README 不要求这一步。

另开一个 PowerShell 窗口启动 Agent Office：

```powershell
.\start-office.bat
```

### 从空白到能用：一条命令

上面那两步之后，**后端能跑，但界面会显示「未配置」** —— 这不是坏了，是设计如此：Agent Office 能派活、能批方案，所以它的网关拒绝连到没有强制认证的后端（`formal_authentication_required`）。要让界面真的能用，还差：强制认证、两个令牌文件、一个项目与分组、五个 `OFFICE_FORMAL_*` 变量。

这些一条命令做完（幂等，重复跑不会出问题）：

```powershell
.\start-demo.ps1
```

**想要「装完 CLI 就能派活」，用 `start-fresh.ps1`**（也可以双击 `start-fresh.bat`）：

```powershell
.\start-fresh.ps1          # 加 -NoBrowser 不起浏览器
```

它比 `start-demo.ps1` 多做了「让活真的能被接手」的那一半，从零到一个能派活的平台一条命令：

1. 缺依赖就先跑 `setup.ps1`；
2. 准备好 `canonical.git`（`app.runtime` 从它读策略，worker 的首次领取也以它的 integration HEAD 为基线；幂等，已存在就不动），再起后端（强制认证），签操作员令牌；
3. 建项目与分组；
4. 登记管理员窗口并签它的令牌（适配器按**这台机器上真的装了的** CLI 选，优先 Codex）；
5. 起让活能跑完的几个环：校验/合并 `app.runtime`、工作树回收 `app.scheduler`、管理员 worker；
6. 起 Agent Office 并打开；
7. **对每个已经装好的 CLI** 登记一个窗口，并让办公室给它发凭据、起 worker；
8. 之后每 `-WatchInterval`（默认 60）秒重探一次：你在界面里装了新 CLI，它的窗口会自动登记并开工。

所以留给人的只有一件事：打开界面，右栏「Harness CLI」里装一个 CLI 并**登录**。装完最多一分钟，那个窗口就在名册里开工了。

两个注意点：

- **分配治理默认关**。`start-formal.ps1` 会设 `AP_ALLOCATION_REQUIRED_GROUPS`，它要求方案先完成传阅评审才允许开分配轮 —— 新机器上没人能审，于是「派了活永远没人接」（2026-11-01 实测）。`start-fresh.ps1` 默认不设，需要那一套正式治理时加 `-RequireAllocation`。
- **「已找到」只证明命令在**。没登录的窗口照样会领活，然后失败；三次尝试用尽会转成「待你处理」。真遇上就登录后从任务详情页重新打开它。

**不想开终端就双击 `start-demo.bat`**：缺依赖时它先跑 `setup.ps1`，然后做下面四件事，等界面能应答之后自动打开浏览器。跑第二次不会起第二个界面（端口上已经有界面就直接复用）。

`.bat` / `.ps1` 一律保持纯 ASCII：Windows 按当前代码页解析这两种文件，非 ASCII 字节会被读成别的东西，曾经因此让一个 `.ps1` 在 `param()` 里解析失败。仓库自带检查：

```powershell
.\checks-ascii.ps1      # 逐个文件数非 ASCII 字节，并用 PowerShell 解析器验一遍语法
```

`start-demo.ps1` 按顺序做四件事：

1. 以 `AP_AUTH_MODE=enforce` + `AP_ADMIN_SUBJECTS=codex-window-admin` 起后端（端口 `AP_PORT`，默认 8848）
2. 签发两个令牌文件：`data\office-operator.key`（人）与 `data\codex-window-admin.key`（管理员窗口）
3. 登记管理员窗口，并建一个演示项目 `demo-project` 与分组 `demo-group`（已存在就复用）
4. 带着 `OFFICE_FORMAL_UPSTREAM` / `TOKEN_FILE` / `ADMIN_TOKEN_FILE` / `PROJECT` / `GROUP` 起 Agent Office

跑完窗口里会打印两个地址与启动 worker 的命令。界面端口用 `OFFICE_PORT` 改（默认 4174）。加 `-NoBrowser` 可以不起浏览器。

**已经跑过 `start.bat` 的话**：它会以 `auth_mode=off` 占着 8848，脚本会明确报错让你先停掉，而不是偷偷连上去。

### 第一次打开界面看到什么

大厅（以及空项目里的办公室）有一段**「本机可用的工具」**：这台机器上装了哪个 CLI、官方从哪装、装什么命令、装完怎么自检、装完还差什么（登录或 provider）。三件事说清楚：

- **十六个都能接任务**：Codex、Claude Code、OpenCode、Pi、Qoder、CodeBuddy、Gemini CLI、Qwen Code、Cursor CLI、Continue CLI、Aider、GitHub Copilot CLI、Mistral Vibe、Amp、Crush、iFlow CLI —— 装上并登录，就能在平台上接任务；
- 「能驱动」由 `ADAPTER_TYPES` 推导，不是另写一张表：加适配器不用记得改第二处（`tests/test_harness_installers.py` 钉住了这一点）；
- 但能接任务不等于条件都一样：Amp 需要 `AMP_API_KEY`（否则会卡在设备登录）、Crush 的自动批准只能写进配置、Copilot 与 Vibe 的 JSON 字段未核实。**每条的契约、限制与证据等级写在 [`docs/notes/cli-adapters.md`](docs/notes/cli-adapters.md)**，代码在 `backend/app/adapter/harnesses/market_cli.py` 的一份规格表里。

命令全部来自各家自己的渠道（npm registry 元数据、PyPI 元数据、厂商文档页），平台不下载、不执行安装脚本，也不猜地址。

### 空白机器实测

在一台只装了 Python 3.11+ 与 Node 18+ 的机器上，从 `git clone` 开始的实际结果：

| 步骤 | 结果 |
|---|---|
| `.\setup.bat` | 建 `.venv`、装后端依赖、`npm ci` 装前端依赖，输出 `Setup complete.` |
| `.\start-demo.ps1` | 后端 `auth_mode=enforce`、两个令牌、项目与分组、`canonical.git`、界面全部就绪；`/api/formal/status` 返回 `configured:true, connected:true` |
| 数据放在哪 | 全部在这个克隆里：`data\state.db`（首次启动自动建）、`wt\`（工作树根）、`data\*.key`（令牌，不进仓库） |

没有预先存在的令牌、数据库或仓库：`data\`、`wt\` 由后端自己创建，`canonical.git` 由 `start-demo.ps1`、`start-fresh.ps1`（以及正式模式/worker 启动时）幂等创建。产品代码里没有写死的本机路径。


### Windows 正式 Harness 模式

本地基础演示默认使用 `AP_AUTH_MODE=off`，不需要令牌；真实 Harness worker 和正式 Office 网关必须使用强制认证。面试官如果要运行真实成员协作，需要先拥有平台已登记的 Harness 令牌文件，并放在本机 `data\*.key` 中。令牌内容不会写入仓库。

在仓库根目录执行：

```powershell
.\setup.bat
.\start-formal.ps1
```

`start-formal.ps1` 要求这些成员窗口和管理员窗口已经在平台登记（空白环境请直接用 `start-fresh.ps1`，它会登记所选 CLI 与平台助手）。脚本会先启动后端并确认 `/health` 返回 `auth_mode=enforce`，然后启动六个成员 worker 和 `codex-window-admin` 管理员 worker；若 `office-assistant` 已登记但缺少可用凭据，脚本会补签 `data\office-assistant.key` 并启动平台助手 worker，未登记则明确跳过。默认正式群组为 `office-formal`，默认地址为 `http://127.0.0.1:8848`。另开窗口运行 `start-office.bat` 后，按 `office/README.md` 配置正式 Office 环境变量。

没有平台登记的令牌时，请使用上面的本地基础演示或 `start-fresh.ps1`；不要把示例令牌或个人凭据提交到 GitHub。

## 在一台新电脑上装齐 Harness CLI

平台能驱动的每个 CLI，其官方安装入口都登记在
`backend/app/adapter/installers.py`，并通过一个只读接口暴露出来：

```text
GET /api/v1/harnesses/installers
```

它回答两个问题，都不需要先配好令牌：

1. **官方从哪里装** —— 厂商自己的文档页、按操作系统给出的安装命令、装完的验证命令。
   平台只把命令交给人复制执行，自己不下载、不运行任何安装脚本。
2. **这台机器上装了没有** —— 对每个 CLI 跑一次 `<命令> --version`，读一行的版本号。
   探测复用适配器自己的二进制解析（`PATH`、Codex 的安装目录、Qoder 的
   `~/.qoder-cn/bin`、npm 写的 `.cmd` 中间层），所以「探测说找不到」与
   「worker 起不来」是同一个判据，不会出现界面说缺、实际能跑的情况。

状态只有这五个，含义不重叠：

| 状态 | 意思 |
|---|---|
| `ready` | 找到命令，且版本号读得出来 |
| `missing` | `PATH` 与平台已知安装目录里都没有 |
| `version_failed` | 命令在，但版本读不出来（还不可用） |
| `unsupported` | 厂商没有这个系统/架构的官方版本 |
| `unknown` | 没有探测（只请求了安装方式，或问的是另一个系统） |

两点刻意不做：

- **不把「装好了」说成「能干活」。** 版本号读得出来只证明命令存在；登录、provider
  配置归人（接口里的 `login_note` 说清还差什么）。平台不读凭据，因此也不会
  声称某个窗口已经登录。
- **不猜地址。** 没有核实过的官方入口留空，界面写「平台不猜」，而不是填一个
  看起来合理的链接。

查看本机现状（后端跑起来之后）：

```powershell
# 只看安装方式，不跑任何子进程
Invoke-RestMethod 'http://127.0.0.1:8848/api/v1/harnesses/installers?probe_local=false'

# 探测这台机器（enforce 模式下需要带操作者令牌）
Invoke-RestMethod -Headers @{ Authorization = "Bearer $op" } `
  'http://127.0.0.1:8848/api/v1/harnesses/installers'
```

Agent Office 的右栏有一张对应的「Harness CLI」卡片：按状态分组（缺的排在前面）、
默认收起、每条给出官方文档与安装命令，并有一个「探测这台机器」按钮。进页面时
只取安装方式，按下按钮才真的去跑版本命令，因此打开面板不会卡住。

访问：

```text
Agent Office: http://127.0.0.1:4174
后端入口:     http://127.0.0.1:8848
健康检查:     http://127.0.0.1:8848/health
OpenAPI:       http://127.0.0.1:8848/docs
规范状态:      http://127.0.0.1:8848/spec/status
```

`/spec/status` 是手动查询；后端启动时也会在 lifespan 里跑同一套 docstate 检查。默认只告警（打印不一致的条目与修法），服务照常启动；设 `AP_SPEC_STRICT=1` 后，不一致会拒绝启动（退出码非零）。`AP_CHECK_SPEC=0` 可整体跳过启动检查。

### Linux / macOS

```bash
./setup.sh
./start-backend.sh
```

另开终端：

```bash
cd office
npm run dev
```

如果系统没有执行权限：

```bash
chmod +x setup.sh start-backend.sh
```

### 安装内容

- 后端运行依赖：`backend/requirements.txt`
- 后端测试与开发依赖：`backend/requirements-dev.txt`
- 前端锁定依赖：`office/package-lock.json`
- Windows 安装入口：`setup.bat`（内部以 Bypass 调 `setup.ps1`，避开默认执行策略）
- Linux/macOS 安装入口：`setup.sh`
- 运行期目录：仓库内 `.venv`、`data/` 和 `office/node_modules/`，均不提交

脚本使用自身目录定位，不依赖开发机绝对路径。它们会创建本地虚拟环境和依赖目录，但不会把依赖包本体塞进 Git 仓库；这比提交 `.venv` 或 `node_modules` 更适合跨 Windows、Linux、macOS 的公开项目。

## 平台自己的工具：MCP 为主路，`platform` 保底

有的窗口干不动活，不是因为模型笨，而是因为**它调不了工具**：这个 attempt 被路由到额度池里一条
CLI 顶替的模型（免费那档），那条通道只会回话，没有 `tool_calls` 可给。这是一条**通道**问题，
不是提示词问题 —— 所以在提示词里加"请使用工具"没有用。

平台因此提供同一张工具表的两种用法：

| | 谁在跑循环 | 什么时候用 |
|---|---|---|
| **MCP**（主路） | 窗口自己的 CLI | 模型能调工具 —— 平台只提供工具和执行 |
| **`platform` 基座**（保底） | 平台进程 | 模型连"调用"都产不出来 |

### 主路：MCP —— 窗口用自己的循环

```text
POST /api/v1/agenttools/mcp?task_id=<任务>&attempt_id=<尝试>
Authorization: Bearer <该窗口自己的平台令牌>
```

讲 JSON-RPC（`initialize` / `tools/list` / `tools/call`），工具带 JSON Schema 供客户端校验参数。
**worker 会自动把这份配置交给 CLI**，不需要人手工写：

| CLI | 怎么交给它 | 临时文件 |
|---|---|---|
| `claude` | `--mcp-config <文件>` | 写在临时目录，不进工作树、不进 argv |
| `opencode` | 走额度池时并进那份隔离配置；不走时写工作树里的 `opencode.json` | 声明为临时文件，跑完删除 |

没确认过机制的 CLI 不会"假装有工具"（`CliHarness.mcp_binding()` 返回 `None`）。

**四条边界，全部来自平台自己写下的事实，不由客户端声明：**

| 边界 | 从哪来 |
|---|---|
| 工作树 | `workspaces.path`（平台发给这次尝试的那一个） |
| 授权落点 | 这次尝试**认领时**的方案快照——方案后来改了也不会放大已开跑的范围 |
| 谁可以调 | 尝试的 `owner` 必须等于令牌主人，别人的窗口借用一律 403 |
| 还能不能调 | 任务当前尝试一变就关闭（409），上一轮不能再改树 |

拒绝是**内容**而不是传输错误：越界、凭据、命令被拦都以 `isError: true` 加一句能照着改的话返回。
`finish` 不在这条通道里——它是平台侧循环的交活动作，CLI 有自己的结束方式。

实测（本机、免费档 `opencode/flint-40b-free`、18 次模型调用、零计费）：opencode 用自己原来的
循环依次调用 `platform.create_file` / `platform.read_file` / `platform.run_command`，文件真落到
工作树，机器校验 1 → 0 通过，提交由平台完成。

### 保底：`platform` 基座 —— 平台替模型跑循环

基座 ID 是 `platform`（界面显示「平台工具」）。它和别的 Harness 走同一条路：
claim → 平台给它一个工作树 → 在里面跑一个进程 → 判范围 → 提交。

区别只有一个：**工具由平台执行**，模型只负责说下一步做什么，用的是一个 JSON 对象：

```json
{"thought": "先看看有什么", "tool": "list_files", "input": {"path": "docs"}}
{"thought": "写它", "tool": "create_file", "input": {"path": "docs/a.md", "content": "全文"}}
{"thought": "交活", "tool": "finish", "input": {"summary": "改了哪些文件、怎么验证的"}}
```

所以它不需要模型会 function calling —— 文本能写 JSON 就够。工具表很小，刻意的：
`list_files` / `read_file` / `grep` / `create_file` / `apply_edit` / `run_command` /
`git_read` / `finish`（`finish` 只有这条保底路有；MCP 那条没有，见上）。

### 两条路共用一套下限

三条下限写在 `backend/app/agenttools/floor.py` 里，越界一律**当场拒绝并把原因回灌给执行方**
（拒绝是观察，不是死路）：

| 下限 | 内容 |
|---|---|
| 路径 | 读写都在这次 attempt 的工作树里；写入还必须落在任务的 `exclusive_paths` 内 |
| 凭据 | `data/*.key`、`.env`、私钥按**文件名**拒绝，不进模型上下文，也不进目录清单 |
| 命令 | 批量删除 / 外网传输 / 系统操控按名单拦；`git` 写操作（commit、push、reset…）一律不跑 |

提交由平台做：工具表里没有 git 写，交活后由 `ScopedRunner` 核对范围再提交，
所以它不会把别人的改动顺手带走。

**这条规则对 MCP 那条同样成立**：拿到平台工具的窗口一律由平台提交。实测踩过——opencode 用平台的
`run_command` 去 `git commit`，被工具门槛拒了（那条通道故意没有 git 写），结果谁都没提交，交付被
判成"没有提交"而整单退回。给了平台工具就必须由平台提交，这是同一件事的两面。

**`platform` 保底路必须有一个池子里的模型。** 它没有自己的 provider，用哪个模型由人在额度池里指定
（`POST /api/v1/adapter/model-selection`，`model_mode=pool`）。没指定时进程退出并说清这一点，
不会假装交了个空活。

审阅用它时是**只读**的（`--read-only`）：写文件、改文件、跑命令都回一句「本次审阅不可用」，
只有读与搜能用 —— 会动手的审阅者不是审阅者。

一次真实运行的形状（本机实测，免费档 `codebuddy/hy3`，52 秒）：

```text
[platform] 模型通道：http://127.0.0.1:8848/api/v1/pool/v1 · codebuddy/hy3
[platform] 工作树：…/wt/2ae1
[platform] 授权落点：docs/platform-tools.md
[1] list_files → …
[2] create_file → 已写入 `docs/platform-tools.md`（7 行）。
[3] read_file → `docs/platform-tools.md` （7 行）：
[4] finish → …
```

启动一个窗口（和别的窗口一样，只是基座不同）：

```powershell
python -m app.adapter.formal_worker --url http://127.0.0.1:8848 `
  --token-file data\platform-member-1.key --harness-id platform-member-1 `
  --group <分组> --canonical-repo <repo>\canonical.git --worktree-root <repo>\wt --once
```

## Agent Office 能看什么

本地基础启动后，Office 可以访问平台入口、健康状态、规范状态和 API 文档。连接正式平台后，它还可以展示：

- 项目、任务和当前执行者
- attempt、租约和任务进度
- 验证、审核与合并状态
- Harness 注册信息和适配器状态
- 事件轨迹、输出摘要和对话
- 模型池、额度和实际用量

正式平台连接通过环境变量配置，令牌只从本地文件读取，不写入 README、源码或 Git。未配置正式平台时，界面应显示未连接状态，不伪造任务数据。

### 项目成员与长消息

- 项目成员按群持久化在 `group_members`（迁移 034/035）：`GET/POST/DELETE /api/v1/groups/{group_id}/members` 维护，`GET /api/v1/projects` 直接带 `group_ids` / `group_id` / `members`。升级时会把任务执行人、被指派人和已登记的 harness 审查者回填为成员；平台助手与配置的管理员主体不作为普通成员返回。
- Agent Office 大厅以平台 `/projects` 为事实源：空项目、换浏览器不会丢成员；新建项目时勾选的成员会写入平台，左栏「其它 N 个登记窗口未加入本项目」点开可以把已有窗口加入，成员窗口详情里可以「移出这个项目」，变更通过网关的 `POST/DELETE /api/formal/members` 落到当前 `X-Office-Group` 对应的群。
- **成员名册也是准入表**（2026-12-28 起）：群一旦有 `group_members` 行，非成员窗口不能再领活、claim/submit 评审，心跳/提交等 owner 写入也会被拒（403/`claim.harness_ineligible:not_in_group`）；管理员窗口（`AP_ADMIN_SUBJECTS`）与人类评审豁免。没有成员行的老项目/测试群保持不限制。角色 `role` 目前只是名册标签，管理员身份仍由 token 策略与 `AP_ADMIN_SUBJECTS` 决定。移除成员不会杀掉已起的 worker，仍需用停窗口/停止供给来结束它。
- 开工向导里选中的执行成员在提交目标时也会写入成员表；`start-fresh.ps1` 自动登记的窗口同样会记入当前项目，且 watch 循环只在新窗口首次出现时补成员，不会把人工移除的成员每分钟加回去。
- 同名项目按 `project_id` 区分：本机历史优先按平台项目 id 匹配，只有没有平台 id 的旧本地记录才回退按名称；旧任务只在名称唯一时并入对应项目。
- 群聊 / 私聊按 `since_seq` 游标分页（每页最多 500 条，返回 `messages / next_seq / has_more`）。Office、管理员/助手 worker、助手记忆与 `app.cli log` 都会翻页读完；定向消息可见性在 SQL 层过滤，不再占满页额导致游标卡死。手工调用时把返回的 `next_seq` 作为下一页 `since_seq`。

## 项目目录

```text
start-demo.ps1        一条命令从空白到「界面能用」（认证 + 令牌 + 项目/分组 + 界面）
backend/app/          FastAPI 服务、领域服务、数据库、worker、适配器
backend/tests/        单元、并发、集成和真实 Git 流程测试
backend/migrations/   SQLite schema migrations
office/               Agent Office 前端和本地预览网关
tools/                本地开发检查与合并辅助工具，以及平台自建产品 tools/doctor/
site/                 对外展示的静态单页站点（index.html + 录屏资源）
```

## 真实集成边界

本项目把“本地基础演示”和“接入真实执行环境”分开：

**本地基础演示包含：**

- FastAPI + SQLite 服务
- 任务状态与事件流
- Claim / Lease / Verify / Review / Merge 核心流程
- 本地 Agent Office
- 规范、纪律和前端构建检查

**需要额外配置的能力：**

- 真实 Codex、Claude Code、OpenCode 或其他 Harness CLI
- 模型服务和 provider key
- Buzz / Nostr relay
- 管理员 token、项目和群组配置
- 面向生产的远程数据库、密钥托管和多副本部署

这些集成不是本地零配置运行的前置条件。仓库不包含任何真实 token、API key 或私钥。

这里把“运维旁路”和“数据生命周期”的口径也写明，避免把未启动的模块当成已生效：

**运维旁路模块（外部 cron 可选工具，不随默认启动脚本拉起）**

- `python -m app.liveness`、`python -m app.alerts`、`python -m app.exporter`、`python -m app.buzz` 都保留实现与测试，但 `start-*.ps1` 和 scheduler periodic 默认**不启动**它们；需要时由外部定时器 / cron 单独调用。核心巡检仍由 scheduler sweeps 与 `periodic` 内置任务承担。
- 自动接管 `reclaim` / `take_over`（状态机与 `ClaimService` 中保留并有测试，`take_over` 现在也会写入记忆书粗账）目前**没有生产触发器**：租约过期实际走「先问人（awaiting_human），宽限期后转 stale，由人确认放行/改派」的路径；没有 sweep 或 HTTP 路由会自动打开接管窗口。如果后续要启用自动接管，需要在 scheduler 增加触发并在接口层暴露 `take_over`，同时同步修订 R10 §10 的说明。

**数据生命周期**

- 盘点 / 备份 / 清理统一走 `backend/app/data_lifecycle.py`，脚本入口：

```powershell
cd backend
python scripts/data_lifecycle.py inventory
python scripts/data_lifecycle.py backup
python scripts/data_lifecycle.py restore data/backups/20261216-120000 --target-dir data/restore/20261216-120000
python scripts/data_lifecycle.py prune --trace-days 30 --key-days 7
```

- 备份：用 SQLite 在线 backup API 导出 `state.db`，并复制 `data/archives/` 与 `data/assistant/` 到 `data/backups/<时间戳>/`，写 `manifest.json`。备份完成会跑 `PRAGMA integrity_check` 并记录 `state.db` 的 SHA-256；半截备份会清理并抛错。scheduler periodic 的 `data_backup` 默认每天自动做一次（`AP_DATA_BACKUP_SECONDS=0` 关），只保留最近 `AP_DATA_BACKUP_KEEP`（默认 7）份时间戳目录。`*.key` 是凭据，不复制进备份；可由 `python -m app.auth issue ... --rotate` 重签并吊销旧 token。
- 恢复：`restore` 先校验 manifest、SHA-256 与数据库完整性，再把备份展开到一个**新的空目录**（默认 `data/restore/<备份名>`），不直接覆盖线上数据；切换前先停服务，切好后再启动。备份不含 `*.key`，若当前 key 对应的 token 不在旧库里，需要在恢复后的库上重签并重启 worker。
- 清理（scheduler periodic 的 `data_lifecycle_prune`，默认每天一次，`AP_DATA_PRUNE_SECONDS=0` 可关；只作用于当前 `state.db` 所在的数据目录，不会按 `AP_DATA_DIR` 去删另一处）：
  - `data/assistant/trace/run-*.jsonl` 超过 `AP_ASSISTANT_TRACE_KEEP_DAYS`（默认 30 天）删除；
  - `data/assistant/live/<group>.json` 对应群已不存在时删除；
  - `data/*.key` 逐文件重查凭据表并带 mtime 宽限期：仍有效的凭据文件绝不碰；已吊销或表里查不到的文件必须同时存在超过 `key_keep_days` 才删，清理期间刚签发的新 key 不会被误删。
- 回收站到期清理项目（`data_lifecycle_prune` 之外由 `sweep_project_trash` 触发）时，会连同该项目的群、成员记录、任务与尝试一起清掉；`assistant/trace` 中属于该项目群的 trace 与 `assistant/live/<group>.json` 会移到 `data/archives/purged-projects/<project_id>/` 留档并写 manifest；已合入的仓库分支与 `task_events` 仍保留为审计事实，未合入 worktree 由 worktree 回收 sweep 清理。

## 设计要点

- 并发领取通过事务、条件更新和幂等记录共同约束，而非依赖客户端互斥。
- 租约描述执行者的存活期限，fencing epoch 阻止过期执行者继续写入，两者解决不同问题。
- 验证、人工审核和合并分阶段执行，后续阶段依赖前序阶段的结果与证据。
- 事件流记录状态变化，当前投影服务查询；两者在同一事务中提交，checkpoint + reducer 可把任务聚合投影重建到新库并逐表 diff。
- Harness 差异由注册信息和适配器协议承接，平台服务使用统一的任务协作接口。
- SQLite 便于本地运行和测试；多副本部署等生产需求需要重新评估存储与协调组件。

## 当前边界

当前版本的重点是协作平台核心链路、状态一致性、可恢复执行和 Agent Office 观察面。后端依赖安装、pytest 和真实 HTTP health 检查仍受运行机器网络条件影响；真实生产部署、高可用、第三方模型费用和云端密钥管理不属于本地演示范围。

平台工具（`backend/app/agenttools/`）这块的边界写清楚，免得当成"什么都支持"：

- **MCP 自动接线做了 `claude`、`opencode`、`codex`、`codebuddy`、`qoder`**。前两家的端到端路径跑过；后三家只到"配置被它自己认下来了"这一档 —— 命令行形状与配置文件内容有单测钉住，但"模型真的调到了平台工具"还需要一次真跑（见 `docs/notes/mcp-wiring.md` §7，那里把证据分成三档，不混着说）。
- **`pi` 不接**：它没有"这一次用这份配置"的入口（只能往 agent 目录写文件），而它的工具是 codemode / `tool_search` 那一套，服务端工具能不能被直接调到没有证据；它还只收 streamable HTTP。`mcp_binding()` 返回 `None` —— 不假装支持。
- **模型仍要能调工具**。MCP 救不了"通道本身给不出 `tool_calls`"那种情况（额度池里 CLI 顶替的免费档），那种只能走 `platform` 保底路。
- **写操作只在本任务的工作树内**，且必须有授权落点；提交、推送、切分支都不在工具手里。
