# Agent Office —— 办公室（数据版）

平台的**观察面**：看任务、方案、额度、事件、群聊，以及跟管理员对话。
它不派单、不改派、不审核、不合并 —— 那些是管理员 Harness 与成员自己的动作，
界面只提供**人自己的动作**（请求改派、请求解除尝试次数上限、请管理员派单、在群里说话，
以及 R10 §18 的几个处置动词：回答并恢复、放行、重新打开、取消这条活，
外加方案上的批准与驳回）。

裁决（`human.adjudicate`）、派单、细化、审查、管理链**不在群主面** ——
那是管理员面的事（R10 §39）。

## 连上真平台（第一次跑必看）

`npm run dev` / `npm run preview` 起的是**界面**，默认读不到任何任务 —— 界面会
在顶上写「未连接正式平台」。要看到真的东西，**先把这几行环境变量设上**：

```powershell
# Formal platform runs on 8848; Agent Office runs on 4174
$env:OFFICE_FORMAL_UPSTREAM = 'http://127.0.0.1:8848'
# Token files are local paths, never commit token contents.
$env:OFFICE_FORMAL_TOKEN_FILE = (Join-Path (Get-Location) 'data\formal-operator.key')
$env:OFFICE_FORMAL_ADMIN_TOKEN_FILE = (Join-Path (Get-Location) 'data\codex-window-admin.key')
# Select the project and group served by this preview.
$env:OFFICE_FORMAL_PROJECT = '<project-id>'
$env:OFFICE_FORMAL_GROUP = '<group-id>'
```

然后：

```powershell
npm ci
npm run build
npm run preview        # http://127.0.0.1:4174
```

- **令牌文件在哪**：`data/` 目录下的 `*.key`，一个文件一个身份。
  `formal-operator.key` 是**人**（操作员），`codex-window-admin.key` 是**管理员窗口**。
- **项目号/群号从哪来**：平台那边 `GET /api/v1/groups?project_id=<项目号>` 会列出
  群；请使用你有权访问的项目与群组标识。
- **忘了设会看到什么**：界面照常打开，但顶上写「未连接正式平台」，任务、方案、
  额度全是空的 —— 不是坏了，是没接上。

```
npm ci
npm run build          # 构建到 dist/
npm run dev            # 本地开发（走 server/ 里的网关）
npm run preview        # 预览构建产物（4174）
npm test               # Node 单测（网关、供给器、项目匹配纯函数）
npm run verify         # 跑 scripts/verify-*.mjs 全部冒烟脚本
```

## 目录

| 路径 | 是什么 |
|---|---|
| `src/main.js` | 应用外壳：顶栏、项目大厅、办公室、开工配置对话框 |
| `src/flat-office.*` | 办公室本体：任务表、任务详情、额度池、群聊、任务书、成员动态 |
| `src/outputs.*` | **独立窗口**：各个窗口做完活之后都说了什么（按窗口分组） |
| `observe.html` / `src/observe*` | **独立页面「运行观测」**：Token 用量、阶段耗时、窗口协作表现、Agent 网络与跨窗口时间线（顶栏「观测」进入） |
| `src/human-actions.js` | 「人自己的动作」的状态门控（抄后端守卫，冒烟脚本会逐个核对） |
| `src/project-workspace.*` | 项目大厅（项目列表、新建项目、连接 Harness） |
| `src/opening-host.js` / `src/opening-meta.js` | 开工向导的宿主（群主填目标，管理员 Harness 细化并分派）；纯常量单独拆出，主包只留常量 |
| `src/relay-workspace.js` | 转接项目视图（信箱、投递线、退回），只在打开转接项目时按需加载 |
| `src/admin-agent.js` | 平台助手：巡检与上报，**只读**，不代任何人做决定；首次悬停/聚焦/点击才加载 |
| `src/message-pages.js` | 群消息游标分页与增量读取（`since_seq` / `next_seq`，所有页读完） |
| `server/` | 预览层网关：把浏览器的 `/api/formal/*` 转到正式平台，并按群裁剪 |
| `contributions/office-opening-phone/` | 哈希锁定的组件，**不要改**（改动走它自己的流程） |
| `scripts/verify-*.mjs` | 冒烟脚本（见下） |

## 读数据的方式

界面只读平台的正式接口，不自造事实：

- `/api/formal/status` —— 项目、群、管理员、窗口名册；
- `/api/formal/tasks` —— 本项目的任务；
- `/api/formal/events` —— **本群**的事件流（成员动态、任务书里的"谁接过"都从这来）；
- `/api/formal/messages` —— 群消息（`mentions` 是平台的投递机制）；
- `/api/formal/plan` —— 方案定稿（任务书的原文）；
- `/api/formal/installers` —— 这台机器上装了哪些 Harness CLI、官方从哪装（见下）；
- `/api/formal/pool/usage` —— 运行观测页专用的轻量用量：只返回 `usage` 与 `timeline`，
  不做名册发现、余额探测与声明清单（完整的 `/api/formal/pool` 仍给办公室用）。

### 项目成员

- 成员关系按群持久化在平台：网关 `GET /status` 的 `project_members` 以 `/groups/{group}/members` 为准，只有成员接口读取失败时才回退到按任务历史推导。
- 左栏「其它 N 个登记窗口未加入本项目」点开后，可以在线窗口点「加入这个项目」；成员窗口详情里的「移出这个项目」走同一个成员表。它们分别调用 `POST /api/formal/members` 与 `DELETE /api/formal/members/{harness_id}`，由网关带上当前 `X-Office-Group` 转发给平台。加入仍会发一条 `add-member` 群消息让管理员把待领取任务改派给新成员；移出只解除成员关系，不会自动停掉它的 worker。
- 新建项目时勾选的成员同样写入平台，空项目与换浏览器后的成员表都不会丢。项目历史优先按平台 `project_id` 匹配，同名项目各自保留独立入口。
- **成员表也是准入表**（2026-12-28）：群有成员行时，非成员不能领活/评审/续租，移除成员后的下一次受保护写入会被拒（管理员窗口与人类评审豁免；空成员表的老项目不受限）。移出不会杀掉 worker，仍需停窗口。
- **新建项目的提交锁与幂等**：提交期间按钮禁用，只发一笔；浏览器带 `X-Office-Idempotency-Key`，网关对同键并发/重试只建一个项目（成功结果缓存 10 分钟，失败不缓存）。平台返回的 `failed_members` 不会写进本地名册，也不会为它们起 worker；主群创建失败时网关会尽力把半成品项目移入回收站并如实报告清理结果。

## 刷新之后还该在的东西

平台的状态以服务端为准，重载自己会重读；但有两类东西只存在浏览器里，丢了就是
"人正干到一半被清空"。分开存，因为它们的"该活多久"不一样：

| 存哪 | 存什么 | 为什么是这个范围 |
|---|---|---|
| `localStorage` | 项目历史与当前项目；CLI 探测结果（带探测时间） | 它们是**这台机器的事实**，跨标签页、跨天都成立 |
| `sessionStorage` | 表单草稿；视图状态（筛选 / 排序 / 每页 / 页码 / 看的是哪个会话 / 开合过的卡片） | 它们是**这一次在看什么、填到哪**，关掉标签页就该清 |

草稿由 `src/session-state.js` 管，**凭据一格都不落盘**：`data-draft` 的名字按词匹配
`key / token / secret / password / credential / auth / cookie` 就整格跳过（所以
`userkey-key` 永远不写），值里出现 `sk-…`、`ghp_…`、`AKIA…`、PEM 头、`Bearer …`
也跳过那一格 —— 有人把 key 贴进群聊时不会被存下来。新加输入框时照这条起名就行，
不用另写过滤。

视图状态在 `render()` 末尾写一次（换筛选、翻页、点会话都走它）；折叠卡片的开合是
唯一不经过 render 的变化，在 toggle 里单独写一次。恢复出来的会话若已经不存在
（窗口撤了、换了项目），退回任务表，不画半空的「未知」页。

## 装 CLI（新电脑的第一步）

右栏有一张「Harness CLI」卡，来源是平台的 `GET /harnesses/installers`
（网关里是 `/api/formal/installers`）。它按状态分组，**缺的排在前面**，每条给官方
文档、安装命令与验证命令。

界面刻意分成两步，不是一次读完：

- 进页面只取**安装方式**（`?probe_local=false`），立刻有内容，不跑子进程；
- 人点「探测这台机器」才真的去跑每个 CLI 的 `--version`。

状态词只有五个（`未安装 / 装了但读不到版本 / 已找到 / 这个系统官方不支持 / 还没探测`），
认不出的状态照实写出来。`还没探测` 不会被说成"缺"——那是替这台机器撒谎。
「已找到」只证明命令在：登录与 provider 配置平台查不到，卡片上会直接说需要人自己确认。

探测的是**运行后端的那台机器**，卡片里写明了这一点：人在自己笔记本上看办公室时，
看到的不是自己笔记本的安装状态。

## 内置终端（顶栏「终端」）

装 CLI 与登录原来是两步都要人自己开终端。登录还几乎都是**交互式**的（清单里
`login_note` 写着「运行 codex 并选择 Sign in with ChatGPT」「运行 claude 按浏览器提示
登录」），所以"点一下替你跑命令"的面板解决不了问题 —— 给的是一台**真 PTY**
（`node-pty` + `@xterm/xterm`），人能在里面跟着 CLI 自己的提示走。

- 顶栏「终端」打开；面板顶部三个按钮由 CLI 清单生成：**安装**（`install_command`）、
  **重探版本**（`verify_command`）、**登录**（运行该 CLI 本身 —— 清单里只有一句
  `login_note`，没有登录子命令原文，所以**不猜**子命令）；
- 按钮只是**把命令打进终端**，按回车仍由人自己按；面板里也能自由键入；
- 边界：**只有人能开**（harness / 管理员窗口 / 助手都拿不到这条路），不代跑任何命令；
- 会话留痕：输入输出脱敏后落 `data/terminals/<session>.log`（`apt_…`、`sk-…`、PEM 头
  都替换成 `<hidden>`），面板上明写这件事；
- 上限 2 个会话、空闲 15 分钟回收；关掉面板即结束会话。

实现要点（踩过的坑，别再重复）：

- Windows 上用 **ConPTY**，但 teardown **一律走 `taskkill /PID <pid> /T /F`**：
  `node-pty` 的 `kill()` 会去 spawn 一个枚举控制台进程表的 helper，服务端进程通常
  没有控制台，那个 helper 直接崩 `AttachConsole failed`（2026-11-01 实测）；
- 浏览器给 websocket 加不了自定义头，所以先 `POST /api/formal/terminal/ticket`
  换一张**一次性、60 秒**的票据，ws 只凭票建连；同源写校验仍在同一个位置；
- 面板按需 `import()`：xterm 是把首屏包撑大一倍的量级，不点它就不下载。

`node-pty` 装不上（少见，通常是缺编译工具链）时，`GET /api/formal/terminal/availability`
会回 `available:false` 并带原因，面板照实显示，其它功能不受影响。

设计稿：`docs/notes/terminal-design.md`。校验：`node scripts/verify-terminal-session.mjs`
（票据一次性/过期、日志脱敏、会话上限、空闲回收，以及一条真起 shell 的回显与 teardown）。

## 人自己的动作

这些按钮**按后端的状态守卫给出**（`src/human-actions.js` 与
`backend/app/human/service.py` 一一对应；后端仍是唯一裁判，409 照实显示）：

| 动作 | 网关路由 | 平台端点 |
|---|---|---|
| 回答并恢复 | `POST /api/formal/human/resume` | `POST /api/v1/human/resume` |
| 重新打开 | `POST /api/formal/human/reopen` | `POST /api/v1/human/reopen` |
| 放行回队列 | `POST /api/formal/human/release` | `POST /api/v1/human/release` |
| 取消这条活 | `POST /api/formal/human/cancel` | `POST /api/v1/human/cancel` |
| 驳回方案 | `POST /api/formal/plan/reject` | `POST /api/v1/plans/{id}/reject` |

预算用完的活放行时要显式带上**预算豁免**（R10 §8），所以对话框里会多问一次，
而不是让人从 409 里猜。豁免的口径是**不再限制这条活的尝试次数**（不是「只多给
一次」）—— 勾上之后平台不再用它拦住这条活被领走，界面上照实这么说。

## 自己的 API key（额度池里）

额度池卡片里有一块「自己的 API key」：加一个你自己的 provider key（名字、协议、
地址、模型、key 本体）。平台替人保管它 —— **key 永不出接口**（列表上只有
`sk-…abcd` 这样的遮罩）。

它排在免费档、计量档**之后**，而且平台**不会自己花**：免费与计量都拿不出额度时，
平台**来问**你 —— 右栏最上面出现一张「平台在问你一件事」的卡（三个按钮：先不用 /
同意用一次 / 以后都用它）。点了头，池子才会用那一档；「用一次」被那一次请求用掉
就失效。

没点头时，池子给 worker 的拒绝是 **409 `pool_user_key_pending`**（不是 500）：
worker 分得清"没这个模型"和"用户在等点头"，不会一直重试。

| 动作 | 网关路由 | 平台端点 |
|---|---|---|
| 列出（含未答的问题） | `GET /api/formal/user-keys` | `GET /api/v1/pool/user-keys` |
| 加一个 | `POST /api/formal/user-keys` | `POST /api/v1/pool/user-keys` |
| 点头（一次 / 一直 / 先不用） | `POST /api/formal/user-keys/{id}/approve` | `POST /api/v1/pool/user-keys/{id}/approve` |
| 删掉 | `DELETE /api/formal/user-keys/{id}` | `DELETE /api/v1/pool/user-keys/{id}` |

平台那边只给**人**（`pool:user_keys` 权限只含 human）：借别人的钱必须是人的决定。

## 各个窗口都说了什么

`/outputs.html` 是另一个独立窗口（从办公室右栏的「看他们说了什么」打开）。

平台记的是**结果**（谁接了、谁提交了、审没审过），但人真正想看的往往是**窗口自己
说的话** —— 测试怎么报的错、改了哪些文件、最后写了什么。这个页面把这些话按
窗口摊开；一条活做过几次，这里就摊几次（新的那次在前），同一条活的几轮收在
一起，不把标题重复三遍。默认只显示"做完了的"，切到「全部」也能看没做成的那些轮次。

分组用的是**这一次尝试是谁做的**，不是这条活现在的主人 —— 改派过之后这两者不是
一回事，而"谁当时说了什么"才是这里要的。

数据一次取回：浏览器只发一个请求（`GET /api/formal/outputs`），网关在服务端
并行取每条活每一次尝试的 `/tasks/{id}/output?attempt_id=…`。attempt_id 是算出来
的（`{task_id}.a{attempt_no}`），不用先捞一遍事件才知道有哪些尝试。
页面只读，不发任何写。

## 运行观测（顶栏「观测」）

`observe.html` 是只读的运行观测页，从顶栏「观测」进入。它把平台已有的只读接口
（`/status`、`/tasks?basic=1`、`/events?limit=400`、`/stats`、`/roster`、`/pool/usage`）
合成一屏：

- **关键指标**：Token 总量、模型调用、在线窗口、任务、合入与一次通过、阶段耗时；
- **Token 用量趋势**：近 6 / 12 / 24 小时的小时桶堆叠柱（输入、输出、成员自报），
  另有按窗口的用量排行、缓存命中率、模型与上游分布；
- **阶段耗时**：按事件时间戳估算最后一轮「领取 → 提交 → 校验通过 → 合入」的
  执行 / 校验 / 评审合入占比；
- **Agent 网络与协作质量**：中心是管理员窗口，外圈是名册里的窗口；连线是事件里
  跨窗口动作转换的次数（越粗越多）。协作质量来自 `group_stats` 的提交 / 返工 /
  合入 / 一次通过 / 中位领取用时；
- **跨窗口协作时间线与协作任务**：只把 harness 事件落在各窗口泳道里（人、调度器、
  merge worker 不进泳道）；下方任务列表支持按名称/编号搜索、按状态筛选，每条显示
  五阶段轨迹与最近动作。
- **窗口联动**：点上方联动条、窗口表名或网络节点会选中一个窗口：表格/网络高亮该
  窗口（无关节点变淡），协作时间线和最近动态切到该窗口，任务只留下它负责、被指派
  或参与过 harness 事件的条目。再点一次或点「全部窗口」取消。
- **无障碍与手机端**：时间线圆点是可聚焦按钮，键盘 Tab 聚焦即显示完整事件详情；
  趋势图下方有可展开的逐小时明细表；网络 SVG 用 `role="group"` 暴露内部按钮，时间线圆点命中区扩到约 25px；窄屏（≤720px）下网络图与泳道改用卡片 / 可展开列表，时间线展开状态与焦点在刷新后保留。

页面每 30 秒自动刷新（标签页隐藏时不刷），也可以手动刷新；只发 `GET`，没有任何写请求。
刷新按区域增量更新：数据没变的区域不重画，任务列表 / 质量列表的内部滚动、窗口滚动、
键盘焦点与输入框选区都会保留；只有内容变化的区域才替换。顶部「暂停刷新」可暂停自动
刷新（状态记在 sessionStorage），手动刷新仍然可用。
读失败的域保留上一次成功数据并显示顶部提示，不会把「没读到」显示成 0；**首次读取就失败**
时显示“未读到 / —”而不是空记录，并说明没有旧数据可保留。连续失败时自动刷新按指数退避
（带抖动，最多约 4 分钟），成功后恢复 30 秒。中文输入法组合期间不重画搜索框，
`compositionend` 后再按完整文本筛选。
口径边界：Token 分额度池与成员自报两本账；阶段耗时是事件时间戳的估算；
没有逐轮上下文构成或工具耗时明细 —— 那些需要平台侧先补逐轮遥测字段。
观测页的额度只读 `/api/formal/pool/usage`（后端 `GET /api/v1/pool/usage`，只返回
`usage` 与 `timeline`），不再为了一张趋势图触发完整的名册发现、余额探测与声明清单。
数据层纯函数在 `src/observe-data.js`（`src/observe-data.test.mjs` 单测），
整页冒烟在 `scripts/verify-observe.mjs`（含区域增量刷新、滚动/焦点保留、暂停刷新、
窗口联动、任务搜索、合成中文输入法事件、键盘查看时间线、逐小时明细、手机端展开态
保留、空态、首次全失败、局部失败保留旧值与对比度）。

## 与管理员对话：群里的与私聊

平台只有**群消息**一种，但它可以带 `direct` 签名（R10 §19）：**定向消息**只有发送方与收件方
看得到，其他成员读不到。

- **私聊窗口**（`office/direct.html`）：独立页面，只列定向消息，发出去也带 `direct`；办公室右栏有“开私聊窗口”入口；窗口自己每 15 秒刷新一次（管理员回话要过一次模型，慢），刷新时不会吞掉你正在写的草稿；
- **群聊带子**：只显示群里的话，定向的那些不混进来；
- **管理员回你**：需要用定向消息发回来，否则你在私聊窗口里看不到：

  ~~~bash
  python -m app.cli say --group <group> --author <admin> \
    --mention <你的 id> --direct --body "回复"
  ~~~

  你的 id 就在管理员收到那条消息的 `sender_id` 里（`app.cli log` 可以看到）。

- **自动回**：管理员 worker（`python -m app.admin.worker`）在跑的时候会自己答——
  它把问题连同**平台的任务账本**交给管理员自己的模型通道，答案仍是一条定向消息；
  同一问题只答一次。账本里没有的事它必须直说“不知道”，模型通道失败时它会私下
  说明失败原因，不会发一条看起来像回答的空话。

## 冒烟脚本

`npm run verify` 会跑 `scripts/verify-*.mjs`。它们分两类：

- **不依赖平台**的：API 全被拦截，验证界面的行为（版式不重叠、对话框关得掉、
  面板不代管理员做决定……）；
- **依赖在线平台**的：需要一个跑着的正式平台（默认 `http://127.0.0.1:4174` 的预览 +
  `http://127.0.0.1:8848` 的平台后端）。平台不可达时这些脚本会失败，那是环境问题，
  不是代码问题。

没有在线平台时 `npm run verify` 会以非零退出（那几条是环境依赖，不是代码失败）。

已知的环境依赖：脚本要 node + playwright；`verify-anchors` 还要 5197 端口的 dev
server；`verify-harness-connections` 断言本机 ollama 有 `qwen3:4b`；
`verify-project-workspace` 断言平台在册窗口的数量。

`verify-office-user-keys` 覆盖「自己的 API key」：列表上没有 key 本身 / 平台来问时
是一张人话卡片且三个按钮都在、且那张卡在右栏最上面 / 点头失败**看得见**（以前点完
跟没点一样）/ 点头打的是 approve+once 且问题消失 / 正在填的表单在重画后不丢 /
窄屏（<1180px）也够得着额度池。

## 环境变量

网关是服务端配置，故意**不带** `VITE_` 前缀（带前缀会进前端产物）：

```
OFFICE_FORMAL_UPSTREAM=http://127.0.0.1:8848
OFFICE_FORMAL_TOKEN_FILE=<操作员令牌文件>
OFFICE_FORMAL_ADMIN_TOKEN_FILE=<管理员令牌文件>
OFFICE_FORMAL_PROJECT=111
OFFICE_FORMAL_GROUP=office-formal
```

可选：`OFFICE_VITE_CACHE_DIR` 指定 Vite 优化依赖缓存目录（默认 `node_modules/.vite`）。
`start-fresh.ps1` 会把它设为当前实例的 `data\vite-cache`，这样多个隔离实例（或
共用 `node_modules` 的测试）不会互相锁 `.vite` 缓存；单独跑 `start-office` 不用设。

## 级联与懒加载约束（改样式或拆包前必读）

## 首屏、轮询与懒加载（2026-12 优化）

- **静态外壳**：`index.html` 直接输出顶栏、连接状态位与大厅骨架（`.ao-boot`），
  JS 启动后不会先闪一片空白；`#adminAgentBtn` 也先占位，面板脚本加载后不再挤动顶栏。
- **按需加载的 JS**：`admin-agent.js`（首次悬停/聚焦/点击）、`relay-workspace.js`
  （打开转接项目）、`opening-host.js` + opening-phone（首次开工/预取）、
  `flat-office.js`（进入项目）。它们的 **CSS 仍静态 import 在 `main.js` 原槽位**，
  不随 JS 懒注入，否则级联翻转。
- **大厅数据合并**：入口的 `/status` 传给大厅复用，不再重复请求；
  `/projects?include_trashed=1` 一次取回有效项目与回收站；`/tasks?basic=1` 只取大厅计数。
  历史卡与平台项目列表在数据到达前显示等高等骨架，避免「先空态、再内容」的整段跳动。
- **大厅请求并行**：`main.js` 在等 `/status` 返回前就发出大厅自己的只读请求
  （`/projects?include_trashed=1`、`/tasks?basic=1`、`/relay/overview`、`/installers?probe_local=false`），
  挂载后直接消费这些响应，不再等 `/status` 回来才串行请求；每条仍只发一次。
- **项目去重与焦点**：已经在项目历史里的平台项目（按 `platformProjectId` 精确匹配；
  无平台 ID 的旧记录仅在平台名称与本地同名记录都唯一时按名称匹配）不再重复列在
  「平台上已有的项目」。`render()` / 平台列表重画会记住焦点键并把键盘焦点送回原操作
  按钮，异步操作被禁用期间也会保留；当前项目卡带 `aria-current="true"`。
- **本地历史与平台对账**：只有 `/projects?include_trashed=1` 明确成功且返回 `projects`
  数组时才按平台 active + trashed 对账；500、断网、畸形/空响应保留全部本地记录与原有
  平台列表并显示错误。带 `platformProjectId` 的记录若已移入回收站或彻底不存在则移出
  本地历史（无平台 ID 的旧记录/转接项目永不因对账移除）；首屏预取疑似缺失时先重新请求
  一次确认，确认失败不动，只移除快照中 id 与平台 ID 仍一致的候选。纯函数在
  `src/project-matching.js`，冒烟脚本为 `scripts/verify-office-project-reconcile.mjs`。
- **只刷看得见的东西**：大厅/办公室/转接只刷新当前可见页；标签页隐藏时跳过 15 秒轮询，
  `visibilitychange` 回来补一轮；离开转接项目会 `destroy()` 它的轮询。助手名册只在助手
  面板打开时拉；任务输出只在选中且运行中每秒查一次。
- **消息增量**：首屏用 `fetchMessagesSince({sinceSeq: 0})` 翻完所有页，之后以返回的
  `nextSeq` 为游标只取新增（`>500` 条不重复搬历史）；办公室、私聊页共用这套合并/去重。
  刷新有单飞保护，定时轮询不会与手动刷新叠加。

改这些行为时，至少跑 `npm test`（含 `message-pages.test.mjs`）、`npm run build` 与
`node scripts/ci-stack.mjs`；冒烟脚本会核对首屏静态入口、懒加载面板与响应式布局。

2026-11-17 一轮实证（design 对比度门禁 + 四态对照实验）固化的顺序约束：

- **加载顺序即级联**：index 页 CSS 的实际顺序是 opening-host → flat-office →
  各组件 css → app-shell（main.js 的 import 顺序）。app-shell 里 `.ao-workspace
  .flat-*` 覆盖规则靠**在后**赢同特异性；flat-office 基础规则靠在后赢中间组件 css
  的元素级规则。任何改 import 顺序/合并文件/拆 chunk 的动作都会翻其中一处胜负。
- **flat-office.css 必须静态 import 在 main.js 原槽位**：flat-office.js 是懒加载
  chunk（主包 JS 344.7→134.2 kB），但懒 chunk 的 CSS 在 chunk 加载时才注入，晚于
  主 CSS → 级联翻转 → 计数粗体等元素落回 faint 色，对比度门禁红。JS 懒、CSS 不懒。
- **双 CSS 文件不合并**：把 app-shell 的 `.flat-*` 规则移进 flat-office.css（头部或
  尾部）、或把 flat-office.css 并进 app-shell，两个方向都实证翻序（中间组件 css
  与懒注入顺序参与胜负）。保序的唯一单文件化是按 import 序合并整页全部 CSS，
  收益不抵风险，维持双文件。
- **demo fixture 仅 demo 模式构造**（`ensureDemoRuntime`）：连平台时不构造本地样例，
  省启动开销；`state.source === 'demo'` 分支才触发。
- **冒烟脚本约定**：跳过必须自己说明原因（退出码 2 + `<脚本>: 跳过 —— <原因>`），
  单个脚本 5 分钟无退出即熔断记失败并点名；创建项目后开工向导可能已自动打开，
  脚本点 `#aoStartBtn` 前要容忍 dialog 已开；review-gate 这类静态扫描按语法单元
  （fetch 调用括号配平）取上下文，不要用「±N 字符窗口」——LF 行尾下会跨调用借词。
- **CI 真栈隔离**：ci-stack 起栈前探测 8848/4174，被占直接报端口与换端口变量；
  栈内要隔离 HOME（上游发现读 `Path.home()` 下的各家 CLI 配置）、XDG_DATA_HOME
  与 PATH（CLI stub），否则开发机的真配置会掩盖 CI 的缺口。
