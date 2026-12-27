/**
 * 办公室 · 数据版（flat office）
 *
 * 3D 场景那套（角色、动作、动画适配）先搁置：它要做的事很多，而**屏幕上
 * 真正要回答的问题**其实只有几个——
 *
 *   · 现在有几条活，谁在做，卡在哪
 *   · 哪条活失败了，**为什么**失败
 *   · 平台现在有谁能用、额度池里还有什么
 *   · 有没有一份方案在等我（人）的最终审核
 *   · 我（人）现在能做什么
 *
 * 所以这一版把**平台真状态**直接铺在页面上：任务表、选中任务的详情与事件
 * 轨迹、CLI 原话、平台状态、以及**人自己的动作**。3D 场景仍在
 * `?scene=3d` 里（后期慢慢打磨），两版共用同一套数据源。
 *
 * 规矩不变：这是**观察面**。除了标注为"人"的动作，这里不替任何人改状态。
 */

import { baseHarnessOf, isAdministratorHarness, isPlatformAssistantHarness } from './harness-roles.js';
import { fullTime, minuteTime, shortTime } from './time-format.js';
import { createOfficeReadRuntime } from './office-read-runtime.js';
import { createOfficeReadFixture } from './office-read-fixture.js';
import { ACTION_HINT, ACTION_LABEL, CANCEL_STATES, humanDecisionActions, releaseNeedsOverride } from './human-actions.js';
import { STATE_LABEL, DONE_STATES, eventLabel as eventLabelLocal } from './state-labels.js';
// 人话从**平台**来（平台才是这些文本的出处）：失败原因是平台写的、事件名是平台的
// 事件、窗口登记名在平台的注册表里。平台够不着时用本地兜底。
import { humanize, summarize, translated, wordingVersion } from './wording.js';
import { headlineText, parseTranscript, readableText, shortenPath } from './cli-transcript.js';
import { escapeHtml } from './html-escape.js';
import {
  drivenLine,
  guidanceOnly,
  hostLine,
  installGroupsHtml,
  summaryLine,
} from './harness-install.js';
import { readInstallCache, writeInstallCache } from './install-cache.js';
// 每个请求要说清"问的是哪个群"（项目现在真的在平台上）。见 office-scope.js。
import { withGroup } from './office-scope.js';
// 刷新之后还该在的：没提交完的草稿、刚才看到哪一页（凭据一格都不落盘）。
import { forgetDraft, readDrafts, readViewState, writeDrafts, writeViewState } from './session-state.js';
import { fetchMessagesSince } from './message-pages.js';

const escape = escapeHtml;

// 状态词（STATE_LABEL）从 `state-labels.js` 来 —— 与「各窗口说了什么」那个
// 独立页面共用一份，两个页面的说法不会各说各话。

const FAILED_STATES = new Set(['abandoned', 'stale', 'cancelled']);

//: 审阅结论的说法（平台记的是 `approved` / `changes_requested` 这种机器词）。
//: 审核记录上屏时才需要它 —— 任务状态另有 `STATE_LABEL`，两套不混用。
const VERDICT_LABEL = {
  approved: '通过',
  changes_requested: '需要返修',
  rejected: '不通过',
};
//: 账本条目状态的说法。前两档是过程，后三档是收尾（其中两档**必须带原因**）。
//: 「做了一部分」这一档存在的理由：只写"未完成"会把已经做完的那部分也抹掉。
const LEDGER_STATUS_LABEL = {
  todo: '没开始',
  doing: '在做',
  done: '已完成',
  partial: '做了一部分',
  dropped: '放弃',
};
// 分配（谁来做这条活）的状态说法。机器的词是 invited/accepted/...，
// 人要看的是"还没答复 / 已经答应 / 已经开工"。
const CLAIM_STATE_LABEL = {
  invited: '已邀请，还没答复',
  accepted: '已经答应',
  declined: '已谢绝',
  revoked: '已撤销',
  expired: '已过期',
};
// 「待领取」= 平台已经**放出来**、等窗口来接的活。
//
// `draft` 不在里面：草案还挂在方案上（方案没被人批准之前，谁都领不动它）。
// 把它算成「待领取」，界面就会说「5 条没人领」—— 而事实上那不是没人领，是
// 还没到能领的时候（2026-10-29 实测：一个没批准方案的 5 条草案，被助手报成
// 「5 条没人领」，看着像活堆着没人干）。
const WAITING_STATES = new Set(['ready', 'queued']);
//: 草案：方案的草稿任务，等方案批准。
const DRAFT_STATES = new Set(['draft']);
//: 方案被驳回后留下的草稿：终态，不会再跑。
const REJECTED_STATES = new Set(['draft_rejected']);

// 平台助手（后台那个**有模型、有只读工具**的助手主体）。
//
// 它不是一个要被勾选或注册的窗口：它在工作区域里**常驻**，随手能问 ——
// 新建项目时不用另外选，平台注册表里有没有某个窗口也跟它无关。
//
// 以前左栏那一行「平台助手」指向的是 `office-admin`（管理员窗口，做巡检与上报），
// 平台没注册它时整行就消失 —— 名字与职责都串了：巡检面板是"巡检与上报"，
// 能读日志、调记录、回答问题的是这个助手主体。
const ASSISTANT_ID = 'office-assistant';
  // 展开了哪几条（按消息 id 记）：办公室每 15 秒整块重画，展开状态得自己留着，
  // 否则一点「展开全文」就被下一次重画收回去。
  const expandedMessages = new Set();

  // 「正在干活」的样子：这些状态说明这个窗口手上有活。
  const WORKING_TASK_STATES = new Set([
    'claimed', 'in_progress', 'working', 'executing', 'submitting', 'awaiting_review',
  ]);


/** 状态的"紧急度"：越靠前越该先被人看见。 */
const STATUS_RANK = {
  abandoned: 0, stale: 0, blocked: 0, needs_help: 0, escalated: 0, awaiting_human: 0,
  changes_requested: 1, plan_drift: 1, impl_drift: 1, awaiting_review: 1,
  claimed: 2, in_progress: 2, verifying: 2, reclaiming: 2,
  ready: 3, queued: 3, draft: 3,
  merging: 4, approved: 4, merged: 4, cancelled: 4,
};

// 事件 payload 里**只给机器看**的字段：哈希、commit、内部编号。
// 真数据里 `approve` 事件的 payload 就是它们（findings_hash / reviewed_commit /
// review_id）—— 摆出来像玄学，人读不出发生了什么。机器字段藏进 title 里
// （鼠标悬停可见），给人看的字段才摆出来。
const MACHINE_ONLY_FIELDS = new Set([
  'findings_hash',
  'reviewed_commit',
  'revert_commit',
  'reverted_commit',
  'commit',
  'branch',
  'receipt_id',
  'decision_id',
  'review_id',
  'claim_request_id',
  'registration_version',
  'fencing_epoch',
  'workspace_id',
  'boot_id',
  'fingerprint',
  'attempt_id',
  'event_id',
  'plan_id',
  'snapshot_id',
]);

/** payload 里的字段名（认识的给中文，不认识的照实写英文键）。 */
const FIELD_LABEL = {
  attempt_id: '第几次尝试',
  attempt_no: '第几次尝试',
  attempt_budget_override: '不再限制尝试次数',
  branch: '分支',
  budget_override_by: '谁解除了次数上限',
  claim_request_id: '领取请求',
  commit: 'commit',
  completion: '成员自述',
  decided_by: '谁决定的',
  decision_id: '裁决',
  failure_reason: '失败原因',
  fencing_epoch: '安全代号',
  findings_hash: '问题清单哈希',
  previous_status: '上一步状态',
  receipt_id: '回执',
  registration_version: '注册版本',
  reminder_no: '第几次提醒',
  interval_minutes: '提醒间隔（分钟）',
  plan_dependencies_unmet: '未满足的依赖',
  reason: '原因',
  registration_version: '注册版本',
  review_id: '评审',
  review_revision: '评审第几轮',
  reviewed_commit: '被审的 commit',
  revert_commit: '回滚用的 commit',
  reverted_commit: '被回滚的 commit',
  revised_from: '从哪条改派过来',
  unchanged_sweeps: '连续几轮没进展',
  waited_seconds: '等了（秒）',
  workspace_id: '工作区',
  boot_id: '启动 id',
  fingerprint: '指纹',
  claim_request_id: '领取请求',
};

/** 额度档位：free -> reserve（兜底，不自动动用）-> metered。 */
const TIER_LABEL = { free: '免费', reserve: '兜底', metered: '计量', user: '你自己的' };


// 转义统一走 `html-escape.js`（那里是照这份抄的原始实现，别再手抄第二份）。
const timeOf = (value) => fullTime(value, '—');

/**
 * 事件行里的**短时间**：`10/18 20:20`。
 *
 * 事件列表那一列很窄，完整的 `2026/10/18 20:20:08` 放不下（窄屏会横向溢出）。
 * 完整时间留在 title 里。
 */
const timeShort = (value) => shortTime(value, '—');

/** 只要到分钟：额度曲线上的刻度，精确到秒没有意义。 */
const timeMinute = (value) => minuteTime(value, '—');

/** 项目的任务范围：开工回执里的 taskIds ∪ 标题前缀「项目名 · 」。 */
function projectScope() {
  try {
    const raw = localStorage.getItem('agent-office.active-project.v1');
    const projects = JSON.parse(localStorage.getItem('agent-office.projects.v1') || '[]');
    const project = projects.find((item) => item && item.id === raw) || null;
    if (!project) return null;
    const ids = new Set((project.taskIds || []).map(String));
    const name = String(project.name || '').trim();
    return {
      id: project.id,
      name,
      // 归属先看平台**单独给的那一格**（`project_label`），读不到才回退到老前缀。
      //
      // 以前平台靠改写标题（加「项目名 · 」前缀）来表达归属 —— 那是平台为了自己
      // 分堆去改人写的字。现在归属有自己的字段，标题原样；老的活还带着前缀，
      // 所以这一段回退要留着，否则升级后旧任务的归属会全部消失。
      matches: (task) => {
        if (ids.has(String(task.task_id))) return true;
        const label = String(task.project_label || '').trim();
        if (label && label === name) return true;
        return Boolean(name) && String(task.title || '').startsWith(`${name} · `);
      },
    };
  } catch {
    return null;
  }
}

/** 一眼看清"现在怎样"：草案 / 待领取 / 进行中 / 待审 / 失败 / 已完成。 */
function countBy(tasks) {
  const counts = { draft: 0, waiting: 0, active: 0, review: 0, help: 0, failed: 0, done: 0 };
  for (const task of tasks) {
    const status = String(task.status || '');
    if (DRAFT_STATES.has(status)) counts.draft += 1;
    else if (WAITING_STATES.has(status)) counts.waiting += 1;
    else if (['claimed', 'in_progress', 'verifying'].includes(status)) counts.active += 1;
    else if (['awaiting_review', 'changes_requested', 'escalated', 'awaiting_human'].includes(status)) counts.review += 1;
    // 求助是「有人被卡住、等人来帮」，既不是待领取也不是执行中；单独一档，
    // 和筛选条上的「待协助」同一个口径。
    else if (status === 'needs_help') counts.help += 1;
    else if (FAILED_STATES.has(status) || REJECTED_STATES.has(status)) counts.failed += 1;
    else if (status === 'merged') counts.done += 1;
  }
  return counts;
}

export function mountFlatOffice({ root, project: projectOf, onStart, onStatus, onAddMember, onRemoveMember }) {
  //: 当前项目在存储里的标识。草稿与视图状态都按它分区 —— 换项目后旧的那份
  //: 不该被读出来（办公室只挂载一次，切项目不重载页面，sessionStorage 同一份）。
  const scopeKey = () => String(((projectOf && projectOf()) || {}).id || '');
  // 「刚才看到哪一页」在重载之后接上：筛选、排序、每页条数、第几页、看的哪个
  // 会话、哪些折叠卡片开着。没存过就是 `{}`，下面每一项各自的默认值原样生效。
  const restoredView = readViewState(scopeKey());
  /**
   * 这个窗口现在**正在干活**吗。
   *
   * 平台给的事实：名下有未释放的活（running_tasks），或最近一轮的状态还在
   * 「执行中」那一档。只认这些，不看注册表里的 status —— 那是注册那一刻的
   * 声明，进程停了它也不变（拿它当"在忙"会一直亮着转圈）。
   *
   * 它住在 mountFlatOffice 里面：`state` 是这个函数的局部变量，外面的
   * 函数看不到它（写在外面就是 ReferenceError —— 2026-11-18 真机走查实测）。
   */
  /**
   * 这条消息是谁说的：用户 / 管理员 / 其他成员 / 平台助手。
   *
   * 它住在 mountFlatOffice 里面：`state` 是这个函数的局部变量，外面的
   * 函数看不到它（写在外面就是 ReferenceError —— 2026-11-18 真机走查实测）。
   */
  /** 这个窗口正在工作吗（手上有活，或正在回一条私聊）。 */
  function isWorkingSender(message) {
    const senderId = String((message && message.sender_id) || '');
    if (!senderId) return false;
    if (senderId === ASSISTANT_ID || /assistant/i.test(senderId)) {
      // 助手：看它的**此刻状态**（收到没、在忙没），不只是历史轮次。
      const live = state.assistantLive;
      if (live && !live.stale) {
        return ['received', 'running', 'answering'].includes(String(live.state || ''));
      }
      const runs = state.assistantRuns || [];
      const latest = runs[0];
      return Boolean(latest && String(latest.status || '') === 'running');
    }
    const info = (state.availability || []).find((item) => item.harness_id === senderId);
    if (!info) return false;
    if (Number(info.running_tasks || 0) > 0) return true;
    return WORKING_TASK_STATES.has(String(info.last_task_status || ''));
  }

  function senderRole(message) {
    const mine = String((message && message.sender_type) || '') === 'human';
    if (mine) return '你（用户）';
    const senderId = String((message && message.sender_id) || '');
    if (senderId === ASSISTANT_ID || /assistant/i.test(senderId)) return '平台助手';
    const adminId = (state.status && state.status.admin && state.status.admin.identity) || '';
    if (adminId && senderId === adminId) return '管理员';
    return senderId ? '其他成员' : '平台助手';
  }

  function isWindowBusy(harnessId) {
    const id = String(harnessId || '');
    if (!id) return false;
    const row = (state.availability || []).find((item) => item.harness_id === id);
    if (!row) return false;
    if (Number(row.running_tasks || 0) > 0) return true;
    return WORKING_TASK_STATES.has(String(row.last_task_status || ''));
  }

  const state = {
    tasks: [],
    selected: null,
    detail: null,
    output: null,
    // 候选经验只在人点「加载」后读取；切任务时不把上一条的经验带过去。
    experiences: {
      taskId: '',
      loaded: false,
      loading: false,
      data: null,
      injection: null,
      error: '',
      actionError: '',
      busy: '',
    },
    availability: [],
    // 分配轮（§39）：后端一直有写侧，读面是后补的；界面接上之前，
    // 「有一轮在等我定人」只有 curl 看得到。读不到就是空，不编。
    allocation: { rounds: [], loaded: false },
    // 项目创建申请：读取与动作分开记错，失败时不清空最后一次成功的列表。
    projectRequests: {
      rows: [],
      loaded: false,
      loading: false,
      error: '',
      actionError: '',
      busy: '',
    },
    // Agent 自己的申请：与人工审批分栏，提交失败时草稿原样保留。
    agentApplications: {
      rows: [],
      loaded: false,
      loading: false,
      for: '',
      error: '',
      actionError: '',
      busy: false,
    },
    // 当前看的是哪个会话：tasks=项目任务、group=项目群聊、assistant=平台助手、
    // window=某个窗口（id 是它的 harness_id）。
    view: restoredView.view || { kind: 'tasks', id: null },
    // 第二批数据（窗口名单、群消息、额度池）到了没有：没到的时候左栏要说
    // 「正在读取…」，不能让它看起来像"这个项目里没有窗口"。
    loaded: false,
    // 群消息是**更晚**一批到的（它在额度池那一个 Promise.all 里）。单独记，
    // 否则在两者之间，左栏会把「还没读到」说成「暂无消息」。
    messagesLoaded: false,
    // 当前筛选下的活（任务表算好的）：详情里的紧凑列表要用同一份，
    // 免得详情里摆着一条被筛选掉的活。
    filtered: [],
    // 读过的任务书（spec）：窗口页的活清单点开才去读，读过一次记一分钟。
    windowSpecs: {},
    // **还没保存的模型挑选**（按窗口）：办公室每 15 秒重画一次，只存在 DOM 里的
    // 选择会被重画抹掉 —— 人挑好模型，过一会儿就没了。
    modelPicks: {},
    pool: null,
    // 这台机器上装了哪些 Harness CLI、官方从哪装（平台只读探测的结果）。
    // 初次进页面不主动探（六个版本命令要几秒），人点「探测」才去问。
    installs: null,
    installsChecking: false,
    installsError: null,
    // 池子状态是什么时候读到的：定时刷新早发起、晚落地，**旧**的不能盖掉新的
    // （否则刚定档的清单会被下一轮刷新抹掉）。
    poolAt: 0,
    plan: null,
    status: null,
    scope: null,
    filter: restoredView.filter || 'all',
    // 列表的看法：'person' = 按窗口归堆（谁忙谁闲），'time' = 平铺按时间排。
    groupBy: restoredView.groupBy || 'person',
    error: null,
    // 各数据域分别记错误；任何失败都保留该域最后一次成功结果。
    errors: { events: '', availability: '', messages: '', pool: '', plan: '', ledger: '' },
    // 上一件「成功了但还没说完」的事（比如刚给某个窗口开好新成员）。
    // 与 error 分开：成功和失败摆同一个框里，人会以为是失败。
    memberNote: '',
    // 哪一行的「改档」按钮是展开的（按模型 id）；重画之后要还在。
    tierEdit: null,
    // 定档/改档/撤档之后的那句话说在这里（与 error 分开）。
    modelNote: '',
    // 「测试模型」那一页：这一轮探测到哪了（平台回的快照，不做假动画）、
    // 选了哪家当范围、每家选了哪个模型、每家的测试结论。
    //
    // 测试结论必须存在 state 里：一次测试可能要十几秒，中间页面会重画好几轮，
    // 直接写进 DOM 会被下一轮抹掉 —— 人就看不到"成功/失败"了。
    rosterProbe: null,
    modelTestGroup: '',
    modelTestPick: {},
    modelTestResults: {},
    modelTesting: {},
    messages: [],
    // 已同步到的消息游标：首屏从 0 读全，此后只取新增（>500 条时不重复搬历史）。
    messagesCursor: 0,
    userKeys: [],
    userKeyPending: null,
    // 本群各窗口的任务账本（平台替窗口记着的清单）。读不到时保留上一份。
    ledgerBooks: [],
    // 方案原文那句人话（平台翻的）；跟着方案原文走，方案换了就重翻。
    briefSummary: '',
    briefSummaryFor: '',
    // 哪些折叠卡片是开着的。
    //
    // 右栏每 15 秒重画一次（为了看到新数据）。不记住这件事，用户刚点开
    // 「额度池」，下一轮刷新就"啪"地合上了 —— 正在看的东西会从手里跑掉。
    // 人点开过 / 点收起的折叠块。**两个都要记**：只记"点开"的话，默认展开的
    // 那一组被人收起后会在下一次重画里自己弹开 —— 那也是一种"页面自己动"。
    openFolds: new Set(restoredView.openFolds || []),
    closedFolds: new Set(restoredView.closedFolds || []),
    source: 'platform',
    sort: restoredView.sort || 'updated',
    page: restoredView.page || 1,
    pageSize: restoredView.pageSize || 20,
    failureOutput: null,
    // 当前这条活定给了谁（`/allocation/assignment` 的读面）。null = 还没读到。
    assignment: null,
    allEvents: false,
    events: [],
    chatExpanded: false,
    // 群聊里**我展开过**的那几条（message_id）。办公室每 15 秒整块重画一次，
    // 不记下来，读到一半的长消息每 15 秒自己收回去一次。
    chatOpen: new Set(),
    // 助手面板要不要滚到最新（刚进面板、刚发完一句时）。
    assistantScrollBottom: false,
    // 提问送不出去时的实话（空 = 没问题）。
    assistantError: '',
    // 助手这一轮做了什么（引擎 trace 的摘要，只读）。
    assistantRuns: [],
    // 助手**此刻**的状态（收到没 / 在忙什么 / 答完没）。没有它，办公室只知道
    // "问完了"，不知道"它收到了没有" —— 人只能对着一个不动的面板等。
    assistantLive: null,
    // 本群名册：谁在线、在忙什么、谁是管理员。
    roster: null,
  };

  // 用户**正在输入**的东西。
  //
  // 办公室每 15 秒整块重画一次（为了看到新数据）。重画会把输入框一起换掉，
  // 所以人家正在填的 key 会在半路上消失 —— 这不是"小毛病"，是这东西没法用。
  // 重画之前存下来（值、光标、焦点），重画之后放回去。
  //
  // 输入框只要带 `data-draft="名字"`，就会被记住；名字自己起，别重复。
  //
  // 这份记忆现在是**两层**：内存里的这份管 15 秒重画，sessionStorage 里的那份管
  // 整页重载（刷新、换标签页、开发时热重载）。所以重画不丢只是下限，重载不丢才是
  // "能正常填完"。
  //
  // 落盘的只有**不是凭据**的那几格（`session-state.js` 里按字段名和内容双档过滤）：
  // `userkey-key` 永远不写。刷新之后地址还在、只补 key 就够了。
  const drafts = { fields: readDrafts(scopeKey()), focus: '', start: 0, end: 0 };

  // 打一封字就落一次盘太浪费；攒 250 毫秒。落盘写的是**整份**记忆，所以删掉的那格
  // 自然跟着消失（不需要单独的删除路径）。
  let draftSaveTimer = null;

  function persistDraftsSoon() {
    if (draftSaveTimer) return;
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      writeDrafts(drafts.fields, scopeKey());
    }, 250);
  }

  /** 提交成功后把这一格真正忘掉：内存 + 存储。 */
  function dropDraft(name) {
    delete drafts.fields[name];
    forgetDraft(name, scopeKey());
  }

  /** 重画之前：把用户填过的东西存下来（值 + 光标位置）。 */
  function captureDrafts() {
    root.querySelectorAll('[data-draft]').forEach((field) => {
      drafts.fields[field.dataset.draft] = field.value;
    });
    const active = document.activeElement;
    if (active && active.dataset && active.dataset.draft && root.contains(active)) {
      drafts.focus = active.dataset.draft;
      drafts.start = active.selectionStart ?? null;
      drafts.end = active.selectionEnd ?? null;
    }
    // 重画顺手落一次盘：万一在这之后立刻整页重载，最后敲的那几个字也在。
    persistDraftsSoon();
  }

  /** 重画之后：把值、光标和焦点放回去。 */
  function restoreDrafts() {
    root.querySelectorAll('[data-draft]').forEach((field) => {
      const saved = drafts.fields[field.dataset.draft];
      if (saved !== undefined && field.value !== saved) field.value = saved;
    });
    if (!drafts.focus) return;
    const field = root.querySelector(`[data-draft="${drafts.focus}"]`);
    if (!field || typeof field.focus !== 'function') return;
    field.focus();
    if (drafts.start !== null && typeof field.setSelectionRange === 'function') {
      try {
        field.setSelectionRange(drafts.start, drafts.end);
      } catch {
        // 不是文本框（select 之类）就放着。
      }
    }
  }

  // 各栏的滚动位置。
  //
  // 重画会把这些栏整个换掉，滚动位置也就没了：用户滚到额度池看额度，下一次
  // 刷新就"啪"地回到顶上 —— 跟刚才那个"正在填的表单被抹掉"是同一类毛病。
  const scrollState = new Map();
  const SCROLLING_PANES = ['.flat-convs', '.flat-rail', '.flat-tasks', '.flat-detail', '.flat-chat-list', '.flat-project-request-list'];

  function captureScroll() {
    for (const selector of SCROLLING_PANES) {
      const pane = root.querySelector(selector);
      if (pane) scrollState.set(selector, { top: pane.scrollTop, left: pane.scrollLeft });
    }
  }

  function restoreScroll() {
    for (const [selector, position] of scrollState) {
      const pane = root.querySelector(selector);
      if (!pane) continue;
      pane.scrollTop = position.top;
      pane.scrollLeft = position.left;
    }
  }

  function currentViewState() {
    return {
      filter: state.filter,
      sort: state.sort,
      groupBy: state.groupBy,
      pageSize: Number(state.pageSize) || 20,
      page: Number(state.page) || 1,
      view: state.view,
      openFolds: [...state.openFolds],
      closedFolds: [...state.closedFolds],
    };
  }

  /** 把某个项目存下来的视图装回 state（切项目时与首次挂载共用同一口径）。 */
  function applyViewState(restored) {
    state.view = restored.view || { kind: 'tasks', id: null };
    state.filter = restored.filter || 'all';
    state.sort = restored.sort || 'updated';
    state.groupBy = restored.groupBy || 'person';
    state.page = restored.page || 1;
    state.pageSize = restored.pageSize || 20;
    state.openFolds = new Set(restored.openFolds || []);
    state.closedFolds = new Set(restored.closedFolds || []);
  }

  /**
   * 把「刚才看到哪一页」落进 sessionStorage。
   *
   * 放在 `render()` 末尾，而不是每个事件处理器里各写一次：换筛选、改排序、翻页、
   * 点开某个会话、开合折叠卡片**最终都会走 render()** —— 只在一个地方写，就不会
   * 因为漏了某条路径而出现"这一种状态不跨刷新"。代价是每次重画多一次
   * `JSON.stringify`（对象只有十来个短字段），可以忽略。
   */
  function persistViewState() {
    writeViewState(currentViewState(), scopeKey());
  }

  /**
   * 恢复出来的窗口页要先确认**那个窗口还在**。
   *
   * 换了项目、或者那个窗口被撤掉之后，存下来的 harness_id 会指着一个不存在的人：
   * 画出来是半空一页（标题是机器 id，事实全是「未知」），比回到任务表更难懂。
   * 名单还没读到时不动 —— 那会儿"找不到"不说明它不在了。
   */
  function ensureViewStillExists() {
    if (state.view.kind !== 'window' || !state.loaded) return;
    const id = state.view.id;
    const known = (state.availability || []).some((item) => item && item.harness_id === id);
    if (!known) state.view = { kind: 'tasks', id: null };
  }
  // 本地样例（不连平台）：给没有平台的人看界面用。连着平台时不构造，
  // 省掉启动时的一次 fixture 生成与 ingest。
  let demoRuntime = null;
  const ensureDemoRuntime = () => {
    if (!demoRuntime) {
      const demoFixture = createOfficeReadFixture();
      demoRuntime = createOfficeReadRuntime();
      demoRuntime.configure(demoFixture.scope);
      demoRuntime.ingest(demoFixture);
    }
    return demoRuntime;
  };

  const requestApi = async (base, route, body_) => {
    // 每个请求都带上"我问的是哪个群"：项目现在真的在平台上，切项目就是换群。
    // 没有平台群的老项目不加这个头，网关照旧用它启动时绑的那个。
    const headers = withGroup(
      body_ ? { 'Content-Type': 'application/json', 'X-Office-Formal': '1' } : {},
    );
    const response = await fetch(`${base}${route}`, {
      cache: 'no-store',
      headers,
      ...(body_ ? { method: 'POST', body: JSON.stringify(body_) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data && typeof data.error === 'object' ? data.error : null;
      const text = detail
        ? [detail.code, detail.message].filter(Boolean).join('：')
        : String(data.error || `请求失败（${response.status}）`);
      throw new Error(text);
    }
    return data;
  };

  const api = (route, body_) => requestApi('/api/formal', route, body_);
  const fetchMessageDelta = (sinceSeq) =>
    fetchMessagesSince(
      (since, limit) => api(`/messages?since_seq=${since}&limit=${limit}`),
      { sinceSeq },
    );
  // 经验确认也走办公室网关：由服务端带真实操作人凭据，浏览器不保存密钥。
  const experienceApi = (route, body_) => requestApi('/api/formal', route, body_);

  /** 删掉一个东西（DELETE 也要带同源写的那个头）。 */
  const apiDelete = async (route) => {
    const response = await fetch(`/api/formal${route}`, {
      method: 'DELETE',
      cache: 'no-store',
      // DELETE 与 GET/POST 一样属于当前项目群，必须带同一个 X-Office-Group。
      headers: withGroup({ 'X-Office-Formal': '1' }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data && typeof data.error === 'object' ? data.error : null;
      const text = detail
        ? [detail.code, detail.message].filter(Boolean).join('：')
        : String(data.error || `请求失败（${response.status}）`);
      throw new Error(text);
    }
    return data;
  };

  // ------------------------------------------------- 与管理员对话（@提及）
  //
  // 平台现有的通道是**群消息 + @mention**（R10 §19）：没有第二种私信。
  // 所以"直接和管理员说话"在这里就是：一条 @管理员 的群消息，加上一个把
  // 「我 @ 给管理员的」和「管理员回我的」挑出来看的面板。不假装是私聊。

  const ADMIN_THREAD_REFS = ['to-admin', 'reassign-request', 'dispatch-request'];
  // 定向消息的签名（R10 §19）：只有发送方与收件方看得到。
  const DIRECT_REF = 'direct';
  /** 这条消息发给了谁（平台的投递记录）。空数组 = 没定向给别人。 */
  function messageRecipients(message) {
    const raw = Array.isArray(message && message.recipients) ? message.recipients : [];
    return raw.map((item) => String(item || '')).filter(Boolean);
  }
  // 「这条要改目标」的签名（R10 §19）：成员窗口提，管理员听见并带给群主。
  const GOAL_CHANGE_REF = 'goal-change';
// 还在跑的状态：这些不是「上一轮」，是「现在正在做」。
const RUNNING_STATUSES = new Set(['claimed', 'in_progress', 'verifying']);

  /** 平台配置的管理员窗口（事实，不是猜的）。 */
  /**
   * 本项目的人 —— **一份口径**，左栏与右栏都用它。
   *
   * 平台口径（`/status` 的 `project_members`）优先：现在它是本群持久化的成员表。
   * 空项目/成员被移光时平台返回空数组，此时回退到前端自己记的成员（人勾的那些）。
   *
   * 绝不退到「平台上登记的全部窗口」：登记是**全局**的（每个项目共用同一批
   * 窗口），拿它当成员表，新项目一打开就凭空多出十个人（2026-11-18）。
   */
  function projectMemberIdSet() {
    const platformMembers = (state.status && state.status.project_members) || [];
    const localMembers = (((projectOf && projectOf()) || {}).members || []);
    return new Set(
      (platformMembers.length ? platformMembers : localMembers).map((id) => String(id)),
    );
  }

  /** 成员增删成功后立刻同步 `/status` 的成员列表，不等下一轮 15 秒刷新。 */
  function syncStatusMembers(harnessId, present) {
    const id = String(harnessId || '');
    if (!id || !state.status) return;
    const current = Array.isArray(state.status.project_members)
      ? state.status.project_members.map((item) => String(item))
      : [];
    const next = present
      ? Array.from(new Set([...current, id]))
      : current.filter((item) => item !== id);
    state.status = { ...state.status, project_members: next };
  }

  function adminIdentity() {
    return (state.status && state.status.admin && state.status.admin.identity) || null;
  }

  function applicantIdentity() {
    return (state.status && state.status.applicant && state.status.applicant.identity) || null;
  }

  function adminName() {
    const id = adminIdentity();
    if (!id) return null;
    const roster = (state.status && state.status.harnesses) || [];
    const hit = roster.find((item) => item.harness_id === id);
    return (hit && hit.name) || id;
  }

  /**
   * 窗口的名字。
   *
   * 平台上登记的名字是给人看的（"Codex 窗口"），id 是给机器看的
   * （"codex-window"）。界面上要**名字**：一串 id 对第一次用的人没有意义。
   * 名册里没有就退回 id —— 总比空着强。
   */
  function harnessName(id) {
    if (!id) return '';
    const roster = (state.status && state.status.harnesses) || [];
    const hit = roster.find((item) => item.harness_id === id);
    return (hit && hit.name) || id;
  }

  /**
   * 这轮对话：我 @ 给管理员的，加上从第一条这样的消息开始、
   * 管理员发的那些。
   *
   * 为什么不把管理员在这个群里的所有话都摆进来：群是多项目共用的，
   * 管理员以前的工作回执（不要求我们之间有任何关系的那些）不是
   * “我和管理员的对话”。从我第一条开始，才是这轮对话。
   */
  function adminThread() {
    const adminId = adminIdentity();
    if (!adminId) return { items: [], started: false };
    const ordered = [...state.messages].sort(
      (a, b) => Number(a.created_seq || 0) - Number(b.created_seq || 0),
    );
    const isAdmin = (message) => message.sender_id === adminId;
    const isDirect = (message) =>
      (Array.isArray(message.refs) ? message.refs : []).includes(DIRECT_REF);
    // 定向消息要看**发给谁**：私聊有两个对方（管理员、助手），都只带 direct
    // 签名 —— 只按「有没有 direct」挑，助手回我的话就会跑到与管理员的对话里
    // （2026-10-29 实测：两个线程串成一锅）。收件人是平台记下的事实。
    const toAdmin = (message) => messageRecipients(message).includes(adminId);
    const isMine = (message) =>
      !isAdmin(message) &&
      ((Array.isArray(message.refs) ? message.refs : []).some((ref) => ADMIN_THREAD_REFS.includes(ref)) ||
        // 助手代转达的消息：direct 且收件人里有管理员 → 也是这条线上的。
        (isDirect(message) && toAdmin(message)));
    const mine = ordered.filter(isMine);
    const started = mine.length > 0;
    const from = started ? Math.min(...mine.map((message) => Number(message.created_seq || 0))) : null;
    const items = ordered.filter(
      (message) => isAdmin(message) ? from === null || Number(message.created_seq || 0) >= from : isMine(message),
    );
    return { items, started };
  }

  /** 对话框挂在 body 上：办公室每次刷新都会重画，挂在里面会被一起收走。 */
  function buildAdminDialog() {
    const dialog = document.createElement('dialog');
    dialog.className = 'flat-dialog flat-admin-chat';
    dialog.id = 'flatAdminChat';
    dialog.setAttribute('aria-label', '与管理员对话');
    dialog.innerHTML = `
      <header class="flat-dialog-head">
        <div>
          <h2 id="flatAdminChatTitle">与管理员对话</h2>
          <p class="flat-note">发出去的是项目群里的 <b>@管理员</b>：管理员会收到这条消息，他的回话也在群里。不是只有你们俩能看的私聊。</p>
        </div>
        <button type="button" class="flat-dialog-close" data-act="close-admin-chat" aria-label="关闭对话">×</button>
      </header>
      <div class="flat-dialog-list" id="flatAdminChatList"></div>
      <form class="flat-dialog-form" id="flatAdminChatForm">
        <input type="text" id="flatAdminChatInput" placeholder="向管理员发送消息…" aria-label="给管理员的消息" />
        <button type="submit">发送</button>
      </form>`;
    document.body.append(dialog);
    dialog.addEventListener('close', () => {
      const input = dialog.querySelector('#flatAdminChatInput');
      if (input) input.value = '';
    });
    // 这个对话框挂在 body 上（不跟着办公室重画），所以办公室的点击委托听不到它。
    // 关闭按钮必须自己处理，否则对话框关不掉。
    dialog.addEventListener('click', (event) => {
      if (event.target.closest('[data-act="close-admin-chat"]')) {
        dialog.close();
        return;
      }
      if (event.target === dialog) dialog.close();
    });
    dialog.querySelector('#flatAdminChatForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = dialog.querySelector('#flatAdminChatInput');
      const body = String(input.value || '').trim();
      const adminId = adminIdentity();
      if (!body || !adminId) return;
      input.value = '';
      try {
        // 定向消息：只有我与管理员看得到（R10 §19）。mention 让管理员**收到**，
        // direct 让其他成员看不到；refs 里的 direct 让这条在本面板里可查。
        await api('/messages', { body, mentions: [adminId], refs: [DIRECT_REF], direct: true });
        await refresh();
      } catch (error) {
        state.error = String(error.message || error);
        render();
      }
    });
    return dialog;
  }

  const adminDialog = buildAdminDialog();

  /** 面板打开时把线程刷新一遍。 */
  function syncAdminDialog() {
    const title = adminDialog.querySelector('#flatAdminChatTitle');
    const list = adminDialog.querySelector('#flatAdminChatList');
    const name = adminName();
    if (title) title.textContent = name ? `与 ${name} 对话` : '与管理员对话';
    if (!list) return;
    const adminId = adminIdentity();
    if (!adminId) {
      list.innerHTML = '<p class="flat-empty">平台尚未配置管理员窗口。</p>';
      return;
    }
    const { items: thread, started } = adminThread();
    if (!thread.length) {
      list.innerHTML = '<p class="flat-empty">尚未与管理员沟通。发送的消息将出现在项目群聊中，并通知管理员。</p>';
      return;
    }
    const shown = thread.slice(-40);
    const dropped = thread.length - shown.length;
    list.innerHTML = (dropped > 0
        ? `<p class="flat-note">还有 ${dropped} 条早先的，这里只列最后 ${shown.length} 条。</p>`
        : '') +
      shown
        .map((message) => {
        const mine = message.sender_type === 'human';
        // 「代转达」的消息作者是**助手**（平台的作者必须等于令牌主体，
        // 助手不能冒用人的身份），但它替人转的话要看得出来。
        const relayed = (Array.isArray(message.refs) ? message.refs : []).includes(
          'assistant-relay',
        );
        const who = mine
          ? '你'
          : message.sender_id === adminId
            ? adminName() || message.sender_id
            : relayed
              ? `平台助手（代转达）`
              : message.sender_id || '平台';
        const at = String(message.created_at || '').replace('T', ' ').slice(0, 16);
        // 三态：我发的 / 管理员发的 / 平台代转达的。三者挤成两态时，
        // 代转达那条会被当成管理员的话 —— 那是**别人**的话，看错身份就找错人了。
        const tone = mine ? ' is-mine' : relayed ? ' is-relayed' : ' is-admin';
        return `<article class="flat-thread-msg${tone}">
          <b>${escape(who)}</b><span class="flat-thread-at">${escape(at)}</span>
          <p title="${escape(message.body || '')}">${escape(message.body || '')}</p></article>`;
      })
      .join('');
    // 列表刚改完时高度还没有，这时设 scrollTop 会被截掉；等一帧。
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  }

  // ------------------------------------------------ 任务书 / 成员动态

  /** 任务书：方案定稿的正文（人看的那一份）。 */
  /** 方案的标题；平台默认写「方案定稿」—— 那句没有信息量，当它不存在。 */
  function planTitleOf(plan) {
    const document = (plan && plan.document) || {};
    const title = String(document.title || '').trim();
    return title && title !== '方案定稿' ? title : '';
  }

  /**
   * 一句话说清这份方案要干什么：取正文里第一条任务的标题。
   *
   * 任务标题形如「大项目协作 · 大项目 · Pi CLI 第二轮复盘真实经历落盘」，前两段
   * 是项目名（也就是方案标题），和卡片上的上下文重复 —— 去掉它，只留那句真正
   * 区分这条活的话。取不到就退回方案标题，再取不到就不摆这一行。
   */
  function planHeadline(plan) {
    const document = (plan && plan.document) || {};
    const markdown = String(document.markdown || '');
    const heading = /^###\s+(?:\d+[.、]\s*)?(.+)$/m.exec(markdown);
    let headline = heading ? heading[1].trim() : '';
    // 任务标题是「项目名 · 项目标题 · 这条活的名字」。前两段说的是"哪个项目"，
    // 页头和这张卡的上下文已经交代过了；只留最后一段，否则一行里同一个项目名
    // 出现两次（实测：「大项目协作 · 大项目 · Pi CLI 第二轮复盘真实经历落盘」）。
    // 少于三段就原样保留 —— 不知道结构的时候不猜。
    const segments = headline
      .split('·')
      .map((part) => part.trim())
      .filter(Boolean);
    if (segments.length >= 3 && segments[0] === String(projectName() || '').trim()) {
      headline = segments[segments.length - 1];
    }
    return headline || planTitleOf(plan);
  }

  /**
   * 方案正文（markdown）-> 右栏里能读的 HTML。
   *
   * 只认四种行：标题、列表项、空行、正文段。不做行内解析（`**粗**`、反引号
   * 原样留着）—— 这是一份要人批准的文件，**保真**比好看重要：把 `**` 抠掉
   * 反而让人分不清哪句是原文。
   *
   * 每行都先 escape 再包标签：正文来自管理员模型，不能让它往页面里塞标签。
   */
  function planMarkdownHtml(plan) {
    const markdown = String(((plan || {}).document || {}).markdown || '');
    if (!markdown.trim()) return '<p class="flat-note">这份方案还没有正文。</p>';
    const out = [];
    // 行内只认两种标记：`**粗**` 与 `` `代码` ``。先 escape 再套标签 —— 正文来自
    // 管理员模型，替换只发生在已转义的文本上，塞不进标签。
    const inline = (text) =>
      escape(text)
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/`([^`]+)`/g, '<code>$1</code>');
    let inList = false;
    const closeList = () => {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
    };
    for (const raw of markdown.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line.trim()) {
        closeList();
        continue;
      }
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        closeList();
        const level = Math.min(6, heading[1].length + 2);
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        continue;
      }
      const item = /^[-*]\s+(.*)$/.exec(line);
      if (item) {
        if (!inList) {
          out.push('<ul>');
          inList = true;
        }
        out.push(`<li>${inline(item[1])}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
    closeList();
    return out.join('');
  }

  function taskBrief() {
    const plan = state.plan && state.plan.draft ? state.plan.draft : null;
    const doc = plan && plan.document ? plan.document : null;
    return {
      planId: plan ? plan.plan_id : null,
      title: (doc && doc.title) || '任务书',
      markdown: doc && typeof doc.markdown === 'string' ? doc.markdown : '',
    };
  }

  /**
   * 成员的动态：全部从**平台的事件日志**算，不是本机积累的观察值。
   *
   * 归属说明：提交、放弃是事件的 actor（就是那个人）；返修与通过是
   * 发生在任务上的，归到该任务**当前持有者**。
   */
  function memberStats() {
    const events = state.events || [];
    const tasks = state.tasks || [];
    const ownerOf = new Map(tasks.map((task) => [task.task_id, task.owner]));
    const titleOf = new Map(tasks.map((task) => [task.task_id, task.title || task.task_id]));
    const rows = new Map();
    const roster = (state.status && state.status.harnesses) || [];
    const adminId = (state.status && state.status.admin && state.status.admin.identity) || null;
    // **在这个群里干过活的窗口**，哪怕它已经不在名册里了。
    //
    // 以前"算不算成员"只问注册表，于是被删掉的窗口（它不在名册里了，但它做过
    // 的事还在账上）从成员动态里彻底消失 —— 后端群名册特意把它留着并标
    // `removed`，前端这一侧把那个区分抹掉了。判据改成**账本**：
    // 事件里的 actor（不是人）与任务的持有者，都是窗口。
    const windowActors = new Set();
    for (const event of events) {
      const id = String(event.actor_id || '');
      if (id && String(event.actor_type || '') !== 'human') windowActors.add(id);
    }
    for (const task of tasks) {
      const owner = String(task.owner || '');
      if (owner) windowActors.add(owner);
    }
    // 只算**在簿的窗口**：平台自己的执行者（sweeper / merge-worker 之类）、
    // 群主、管理员与平台助手都不是“成员”。
    const isMember = (id) => {
      if (!id) return false;
      if (id === adminId) return false;
      if (isAdministratorHarness({ harness_id: id }, adminId)) return false;
      if (isPlatformAssistantHarness({ harness_id: id })) return false;
      if (windowActors.has(id)) return true;
      return roster.some((item) => item.harness_id === id);
    };
    const ensure = (id) => {
      if (!isMember(id)) return null;
      if (!rows.has(id)) {
        rows.set(id, { id, name: id, submissions: 0, reworks: 0, abandons: 0, passed: 0, durations: [], active: 0, queued: 0 });
      }
      return rows.get(id);
    };
    const startedAt = new Map();
    for (const event of events) {
      const kind = String(event.event_name || '');
      const actor = event.actor_id;
      const taskId = event.aggregate_id;
      const owner = ownerOf.get(taskId) || actor;
      if (kind === 'claim' || kind === 'start' || kind === 'claim_for_revision') {
        startedAt.set(taskId, Date.parse(event.created_at) || 0);
        continue;
      }
      if (kind === 'submit_result' || kind === 'resubmit') {
        const row = ensure(actor);
        if (!row) continue;
        row.submissions += 1;
        const started = startedAt.get(taskId);
        const at = Date.parse(event.created_at) || 0;
        if (started && at > started) row.durations.push(Math.round((at - started) / 1000));
        continue;
      }
      if (kind === 'request_changes' || kind === 'reopen_for_changes') {
        const row = ensure(owner);
        if (row) row.reworks += 1;
        continue;
      }
      if (kind === 'approve' || kind === 'verify_passed' || kind === 'merge_success') {
        const row = ensure(owner);
        if (row) row.passed += 1;
        continue;
      }
      if (kind === 'abandon') {
        const row = ensure(actor);
        if (row) row.abandons += 1;
      }
    }
    // 在手 / 排队：任务列表里的现状（事实）。
    for (const task of tasks) {
      const owner = task.owner;
      if (!owner) continue;
      const row = ensure(owner);
      if (!row) continue;
      if (['claimed', 'in_progress', 'verifying'].includes(task.status)) row.active += 1;
      if (task.status === 'ready') row.queued += 1;
    }
    for (const [id, row] of rows) {
      const hit = roster.find((item) => item.harness_id === id);
      row.name = (hit && hit.name) || id;
    }
    return [...rows.values()]
      .map((row) => {
        const sorted = [...row.durations].sort((a, b) => a - b);
        const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
        const total = row.submissions + row.reworks + row.abandons;
        return { ...row, median, total, score: total ? row.submissions / total : null };
      })
      .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (a.median ?? 1e9) - (b.median ?? 1e9) || b.submissions - a.submissions);
  }

  /**
   * 成员的求助：平台事件里的求助，去掉已经有结论的。
   *
   * 平台上求助只有一个发出名：`request_help`。R10 §10 里登记的旧名
   * `help_requested` 从来没有写入方；万一某个旧库里还留着，后端读接口
   * （`_event_page`）会把它折成 `request_help` 再出来。所以这里只认一个名字 ——
   * 两个都认会让"旧名还在用"这件事在页面上永远成立。
   */
  function helpRequests() {
    const events = state.events || [];
    const titleOf = new Map((state.tasks || []).map((task) => [task.task_id, task.title || task.task_id]));
    const requested = new Map();
    const settled = new Set();
    for (const event of events) {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
      const helpId = payload.help_id;
      if (!helpId) continue;
      if (event.event_name === 'request_help') {
        requested.set(helpId, {
          helpId,
          taskId: event.aggregate_id,
          title: titleOf.get(event.aggregate_id) || event.aggregate_id,
          owner: event.actor_id,
          reason: typeof payload.reason === 'string' ? payload.reason : '',
          at: event.created_at,
        });
      }
      if (['help_accepted', 'help_rejected', 'help_resolved'].includes(event.event_name)) settled.add(helpId);
    }
    return [...requested.values()].filter((item) => !settled.has(item.helpId));
  }

  /**
   * 谁接过这条活：从平台事件里的领取事件看。
   * 当前持有者为空时（放弃、被取消、被改派后的旧任务），
   * 这里能看出谁接过它。
   */
  function holdersOf(taskId) {
    const names = [];
    for (const event of state.events || []) {
      if (event.aggregate_id !== taskId) continue;
      if (!['claim', 'start', 'claim_for_revision', 'take_over'].includes(event.event_name)) continue;
      if (event.actor_id && names[names.length - 1] !== event.actor_id) names.push(event.actor_id);
    }
    return names;
  }

  /**
   * 这条活现在是谁在做。
   *
   * 真数据实测踩到的坑：合入之后平台把 owner 清空了，于是"已完成"的活在列表里
   * 写着"没人做（之前是 OpenCode）"—— 一件做完的事说成没人做，读者会以为它
   * 还在等人。所以先看这条任务**处在什么状态**，再说人。
   */
  /**
   * 标题拆成**主句**与**副句**。
   *
   * 管理员写的标题常是"修开工链路：lucide 解析、开工自测、目标截断、向导文案" ——
   * 冒号前是"这件事是什么"，冒号后是"怎么做"（一串技术枚举）。一屏里三条
   * 这么长的标题叠着，看的人只会觉得是日志。主句当标题，副句降成一行小字。
   */
  function titleParts(task) {
    const title = listTitle(task);
    const cut = title.indexOf('：');
    if (cut <= 0 || cut > 24) return { main: title, sub: '' };
    const main = title.slice(0, cut).trim();
    const sub = title.slice(cut + 1).trim();
    if (!main || !sub || sub.length > 80) return { main: title, sub: '' };
    return { main, sub };
  }

  function whoWord(task, holds) {
    const status = String(task.status || '');
    const by = holds.before ? `（此前由 ${holds.before} 执行）` : '';
    // 「交上去了」和「做完了」不是一件事：平台把 awaiting_review / approved 也算进
    // DONE_STATES（意思是"这一轮有产出"），但人这会儿还要审、还要确认合入 —— 一句
    // 「已完成」会和同一屏的「待处理 1 / 完成了 0」打架，详情里也会把一条还没审的活
    // 说成做完了（2026-11-01 完整流程自检实测）。所以按状态分开说。
    if (status === 'awaiting_review') return `已提交，等待审核${by}`;
    if (status === 'approved') return `审核通过，等待确认合入${by}`;
    if (DONE_STATES.has(status)) {
      return holds.before ? `已完成（此前由 ${holds.before} 执行）` : '已完成';
    }
    if (['abandoned', 'stale', 'cancelled'].includes(status)) {
      return holds.before ? `未完成（此前由 ${holds.before} 执行）` : '未完成';
    }
    if (holds.now) return `${holds.now} 执行中`;
    if (holds.before) return `当前无人执行（此前由 ${holds.before} 执行）`;
    if (Number(task.attempt_no || 0) > 0) return `当前无人执行（已尝试 ${task.attempt_no} 次）`;
    return '尚无人领取';
  }

  /** 谁在拿着这条活（拿不了就说谁接过）。 */
  function detailHolds(task) {
    const holds = whoHolds(task);
    const attempt = attemptWord(task);
    return `${whoWord(task, holds)} · ${attempt}`;
  }

  /**
   * 尝试次数的说法。
   *
   * "第 1/3 次尝试"是平台的说法；"第 1 次尝试（最多 3 次）"是人的话 ——
   * 后者直接回答了"还能再做几次"。
   */
  function attemptWord(task) {
    const used = Number(task.attempt_no || 0);
    const max = Number(task.max_attempts || 0);
    // 「第 0 次尝试」是句废话 —— 一次都没试过就别数了。
    if (!used) return '尚未开始尝试';
    if (!max) return `已尝试 ${used} 次`;
    return `第 ${used} 次尝试（最多 ${max} 次）`;
  }

  /**
   * 谁手上：现在谁在做（**id**）、之前是谁做的（**id**）。
   *
   * 分组要按 id 归堆（两个人可能同名，名字不能当钥匙），所以这里给的是 id；
   * 要人看的名字由 `whoHolds` 那一层换。
   */
  function holderIds(task) {
    if (task.owner) return { now: task.owner, before: null };
    const holders = holdersOf(task.task_id);
    return { now: null, before: holders.length ? holders[holders.length - 1] : null };
  }

  function whoHolds(task) {
    const ids = holderIds(task);
    return {
      now: ids.now ? harnessName(ids.now) : null,
      before: ids.before ? harnessName(ids.before) : null,
    };
  }

  /**
   * 按「谁」把活归堆。
   *
   * 现在谁在做就归谁；已完成、未完成的归**最后做的那个人** —— 一条活做完没人
   * 接手，它还是那个人的活。没人碰过的归「尚无人领取」。
   *
   * 每堆带三个数：手上（在做的）、已完成、未完成。**忙闲是从"手上"推出来的**，
   * 不是猜的：手上有人在做的活就是忙碌，没有就是空闲。
   */
  function groupByPerson(tasks) {
    const groups = new Map();
    for (const task of tasks || []) {
      const ids = holderIds(task);
      const key = ids.now || ids.before || '';
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          name: key ? harnessName(key) : '尚无人领取',
          tasks: [],
          active: 0,
          done: 0,
          submitted: 0,
          failed: 0,
          waiting: 0,
        };
        groups.set(key, group);
      }
      group.tasks.push(task);
      const status = String(task.status || '');
      if (['claimed', 'in_progress', 'verifying'].includes(status)) group.active += 1;
      // 「交上去了」不等于「做完了」：在这个窗口手上交出去、还在等审核的活，
      // 记成「已完成」会让这一堆的数字和顶部的「待处理」对不上（2026-11-01 实测）。
      else if (status === 'awaiting_review' || status === 'approved') group.submitted += 1;
      else if (DONE_STATES.has(status)) group.done += 1;
      else if (FAILED_STATES.has(status) || REJECTED_STATES.has(status)) group.failed += 1;
      // 「待领取」只算真等在那儿的（ready/queued）。草案与被驳回的草稿不在里面 ——
      // 它们领不了，说成「待领取」会让人以为活堆着没人干。
      else if (WAITING_STATES.has(status)) group.waiting += 1;
    }
    const list = [...groups.values()];
    // 顺序是一句话：**谁在干活 → 活还缺人 → 谁有空**。
    const rank = (group) => (group.active > 0 ? 0 : group.key ? 2 : 1);
    list.sort((a, b) => {
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.active !== b.active) return b.active - a.active;
      return b.tasks.length - a.tasks.length;
    });
    return list;
  }

  /** 这一堆是忙是闲（依据：手上有几条在做的活）。 */
  function groupMood(group) {
    if (group.active > 0) return { text: '忙碌', kind: 'is-busy' };
    if (!group.key) return { text: group.waiting ? '待领取' : '没人接', kind: 'is-waiting' };
    return { text: '空闲', kind: 'is-idle' };
  }

  /** 这一堆的数：手上几条、交上去等审几条。
   *
   * 只报**还要动作**的那几档。以前这里还挂着「已完成 N 条 · 未完成 N 条」——
   * 那是**本组内**的计数，却和页头按全项目算的「未完成 24 / 完成了 12」并排
   * 出现，同一个屏两套数（2026-11-26 走查实测：5 条 vs 12 条）。而且每行自带
   * 状态 chip，这两个数在组头是重复的。
   */
  function groupFacts(group) {
    const bits = [];
    if (group.active) bits.push(`进行中 ${group.active} 条`);
    if (group.waiting) bits.push(`待领取 ${group.waiting} 条`);
    if (group.submitted) bits.push(`已交、等审核 ${group.submitted} 条`);
    // 什么数都没有时只说条数：以前写「都还没到能领的时候」，但这一堆里可能有
    // 已完成、已放弃的（它们不需要谁去领），那句话是错的。
    if (!bits.length) bits.push(`共 ${group.tasks.length} 条`);
    return bits.join(' · ');
  }

  /** 审核结论的说人话（事件名 -> 人话）。 */
  const REVIEW_VERDICT = {
    approve: '通过',
    request_changes: '退回返修',
    reopen_for_changes: '退回重做',
    verify_passed: '自动校验通过',
    merge_success: '已合入',
    merge_conflict: '合并冲突',
    merge_conflict_needs_owner: '合并冲突（需人工决定）',
  };

  /**
   * 任务书里的每一条任务：现在谁拿着、接过几次、交了几次、审核结论。
   *
   * 全部取自**平台事件日志**：领取、提交、审核、合入都是事件。
   */
  function briefTasks() {
    const events = state.events || [];
    const byTask = new Map();
    for (const event of events) {
      if (!byTask.has(event.aggregate_id)) byTask.set(event.aggregate_id, []);
      byTask.get(event.aggregate_id).push(event);
    }
    const CLAIM_EVENTS = ['claim', 'start', 'claim_for_revision', 'take_over'];
    const SUBMIT_EVENTS = ['submit_result', 'resubmit'];
    const REVIEW_EVENTS = ['approve', 'request_changes', 'reopen_for_changes', 'verify_passed', 'merge_success', 'merge_conflict', 'merge_conflict_needs_owner'];
    return (state.tasks || []).map((task) => {
      const list = byTask.get(task.task_id) || [];
      const claims = list.filter((e) => CLAIM_EVENTS.includes(e.event_name));
      const submits = list.filter((e) => SUBMIT_EVENTS.includes(e.event_name));
      const reviews = list.filter((e) => REVIEW_EVENTS.includes(e.event_name));
      const durations = [];
      for (const submit of submits) {
        const at = Date.parse(submit.created_at) || 0;
        const claim = [...claims].reverse().find((c) => (Date.parse(c.created_at) || 0) <= at);
        if (claim) durations.push(Math.max(0, Math.round((at - (Date.parse(claim.created_at) || 0)) / 1000)));
      }
      const sorted = [...durations].sort((a, b) => a - b);
      return {
        task,
        claims,
        submits,
        lastReview: reviews.length ? reviews[reviews.length - 1] : null,
        median: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
      };
    });
  }

  /** 任务书的内容：先是任务清单（谁在做、执行情况），后面是方案原文。 */
  function briefBody(brief) {
    const rows = briefTasks();
    if (!rows.length) {
      return '<p class="flat-empty">暂无任务。管理员细化后，这里将显示任务详情。</p>';
    }
    const done = rows.filter((r) => ['merged', 'approved', 'done'].includes(r.task.status)).length;
    const running = rows.filter((r) => ['claimed', 'in_progress', 'verifying', 'awaiting_review'].includes(r.task.status)).length;
    const cards = rows
      .map((row) => {
        const task = row.task;
        const holds = whoHolds(task);
        const owner = holds.now
          ? `${holds.now}（执行中）`
          : holds.before
            ? `当前无人执行（此前由 ${holds.before} 执行）`
            : Number(task.attempt_no || 0) > 0
              ? `当前无人执行（已交接 ${task.attempt_no} 次，接收方不在近期记录中）`
              : '尚无人领取';
        const history = row.claims.map((c) => c.actor_id).filter((v, i, a) => a.indexOf(v) === i);
        const who = (id) => (id ? harnessName(id) : '');
        const verdict = row.lastReview
          ? `${REVIEW_VERDICT[row.lastReview.event_name] || row.lastReview.event_name}（${who(row.lastReview.actor_id) || '平台'}）`
          : '尚无审核结论';
        const submitter = row.submits.length
          ? row.submits.map((s) => s.actor_id).filter((v, i, a) => a.indexOf(v) === i).map(who).join('、')
          : null;
        // 合并冲突要说清**冲在哪些文件上**：光说「冲突」主人无从裁决
        // （平台把冲突文件写在事件 payload 里，这里只是把它摆出来）。
        const conflictFiles =
          row.lastReview && Array.isArray(row.lastReview.payload?.conflicts)
            ? row.lastReview.payload.conflicts.filter(Boolean)
            : [];
        return `<section class="flat-brief-task">
          <header>
            <span class="flat-chip flat-chip-${escape(task.status)}">${escape(STATE_LABEL[task.status] || task.status)}</span>
            <b>${escape(task.title || task.task_id)}</b>
            <span class="flat-mono" title="任务编号 ${escape(task.task_id)}">${escape(translated(task.task_id) || task.task_id)}</span>
          </header>
          <dl>
            <dt>执行方</dt>
            <dd>${escape(owner)}${history.length ? `· 接手：${escape(history.map(who).join(' → '))}` : ''}· 第 ${escape(task.attempt_no ?? 0)}/${escape(task.max_attempts ?? 0)} 次尝试</dd>
            <dt>执行情况</dt>
            <dd>交了 ${row.submits.length} 次${submitter ? `（${escape(submitter)}）` : ''}；${escape(verdict)}${row.median !== null ? `；接手到交付 ${row.median}s` : ''}</dd>
            ${conflictFiles.length ? `<dt>冲突的文件</dt><dd>${escape(conflictFiles.join('、'))}</dd>` : ''}
            ${task.last_failure && task.last_failure.reason ? `<dt>没完成的原因</dt><dd>${escape(reasonText(task.last_failure.reason))}</dd>` : ''}
          </dl>
        </section>`;
      })
      .join('');
    const original = brief.markdown
      ? `<h3 class="flat-brief-sub">方案原文</h3><pre class="flat-brief">${escape(brief.markdown)}</pre>`
      : '';
    const unclaimed = unclaimedTasks();
    const dispatchNote = unclaimed.length
      ? `<p class="flat-brief-action">另有 <b>${unclaimed.length}</b> 条任务尚未领取。
         <button type="button" data-act="ask-admin-dispatch">让管理员派出去</button>
         <span class="flat-note">这是一条 @管理员 的群消息；派给谁由管理员自己决定，办公室不代点。</span></p>`
      : '<p class="flat-brief-action flat-note">暂无待领取的任务：或已全部领取，或已收尾。</p>';
    return `${dispatchNote}<p class="flat-note">共 ${rows.length} 条任务：进行中 ${running} · 已完成 ${done}。每条均标明当前执行者、接手次数、提交次数与审核结论。</p>
      <p class="flat-note">当前持有者与尝试次数是平台自己的字段，一定准；接过的人与交付次数取自**近期这一段事件**，这个群的事件已经超过一页，更早的接手记录不在窗口里。</p>
      <p class="flat-brief-summary" data-brief-summary${state.briefSummary ? '' : ' hidden'}>${escape(state.briefSummary || '')}</p>${cards}${original}`;
  }

  /**
   * 请管理员把没人接的活派出去。
   *
   * 平台的派单是**管理员的权**（R10 §22：群主只说目标，管理员细化并派单）。
   * 所以办公室不能自己派（那是替管理员点钮），只能把请求送到群里、
   * @ 到管理员，让管理员自己决定派给谁。
   */
  async function askAdminToDispatch(taskIds) {
    const adminId = adminIdentity();
    if (!adminId) {
      state.error = '平台尚未配置管理员窗口，请求无法送达。';
      render();
      return;
    }
    const ids = (taskIds || []).filter(Boolean);
    const lines = ids.map((id) => {
      const task = (state.tasks || []).find((item) => item.task_id === id);
      return `- ${id}${task && task.title ? `（${task.title}）` : ''}`;
    });
    const body = ids.length
      ? `以下任务尚无人领取，请分派：\n${lines.join('\n')}`
      : '本项目暂无待领取的任务。';
    try {
      await api('/messages', { body, mentions: [adminId], refs: ['to-admin', 'dispatch-request'] });
      await refresh();
    } catch (error) {
      state.error = String(error.message || error);
      render();
    }
  }

  /** 这个项目里尚无人领取的活。 */
  function unclaimedTasks() {
    return (state.tasks || []).filter((task) => !task.owner && task.status === 'ready');
  }

  function buildPanelDialog(id, label) {
    const dialog = document.createElement('dialog');
    dialog.className = 'flat-dialog';
    dialog.id = id;
    dialog.setAttribute('aria-label', label);
    dialog.innerHTML = `
      <header class="flat-dialog-head">
        <div><h2></h2><p class="flat-note"></p></div>
        <button type="button" class="flat-dialog-close" data-flat-close aria-label="关闭">×</button>
      </header>
      <div class="flat-dialog-list"></div>`;
    document.body.append(dialog);
    dialog.addEventListener('click', (event) => {
      if (event.target.closest('[data-flat-close]')) dialog.close();
      else if (event.target === dialog) dialog.close();
    });
    return dialog;
  }

  const briefDialog = buildPanelDialog('flatBrief', '任务书');
  const memberDialog = buildPanelDialog('flatMembers', '成员动态');
  const joinDialog = buildPanelDialog('flatJoinWindows', '未加入本项目的窗口');
  joinDialog.classList.add('is-compact', 'flat-join-dialog');
  // 点「加入这个项目」：先写平台成员表，再发通知（与窗口页的加入按钮同一动作）。
  joinDialog.addEventListener('click', (event) => {
    const button = event.target.closest('[data-act="join-window"]');
    if (!button) return;
    const harnessId = String(button.dataset.harness || '');
    if (!harnessId) return;
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = '正在加入…';
    button.setAttribute('aria-busy', 'true');
    const errorBox = joinDialog.querySelector('[data-join-error]');
    if (errorBox) errorBox.textContent = '';
    void addMemberToProject(harnessId).then((result) => {
      if (result.ok) {
        joinDialog.close();
        render();
      } else {
        button.disabled = false;
        button.textContent = originalLabel;
        button.removeAttribute('aria-busy');
        if (errorBox) errorBox.textContent = String(state.error || '加入失败');
      }
    });
  });
  // 任务书对话框同样挂在 body 上，自己处理其中的按钮。
  briefDialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-act="ask-admin-dispatch"]')) {
      void askAdminToDispatch(unclaimedTasks().map((task) => task.task_id));
    }
  });

  /**
   * 处置对话框：一次把该问的问清楚。
   *
   * 为什么要有它：这几条动作的入参不是同一套 —— 回答/重开要的是**答复**
   * （写进决策行，R10 §18），取消/放行要的是**原因**，放行在预算用完时还要
   * 显式带上**预算豁免**（R10 §8）。让人自己填一个空白 textarea，猜不出
   * 哪个字段是哪个，于是每个动作问一次、一次只问它要的东西。
   */
  const decisionDialog = document.createElement('dialog');
  decisionDialog.className = 'flat-dialog is-compact';
  decisionDialog.id = 'flatDecision';
  decisionDialog.setAttribute('aria-label', '任务处置');
  decisionDialog.innerHTML = `
    <header class="flat-dialog-head">
      <div><h2></h2><p class="flat-note"></p></div>
      <button type="button" class="flat-dialog-close" data-decision-close aria-label="关闭">×</button>
    </header>
    <div class="flat-dialog-list">
      <label class="flat-field"><span data-decision-label></span>
        <textarea data-decision-text rows="3"></textarea>
      </label>
      <label class="flat-check" data-decision-override-wrap hidden>
        <input type="checkbox" data-decision-override /> 不再限制尝试次数
        <span class="flat-note">这条活的尝试次数已经用完了。勾上之后平台不再拦它领活；不勾，平台不放行它。</span>
      </label>
      <div class="flat-dialog-actions">
        <button type="button" data-decision-cancel>取消</button>
        <button type="button" data-decision-confirm>确认</button>
      </div>
    </div>`;
  document.body.append(decisionDialog);

  /** 打开处置对话框；确认时 resolve {text, override}，取消时 resolve null。 */
  function askDecision({ title, note, label, placeholder, override }) {
    return new Promise((resolve) => {
      decisionDialog.querySelector('h2').textContent = title;
      decisionDialog.querySelector('.flat-note').textContent = note || '';
      decisionDialog.querySelector('[data-decision-label]').textContent = label;
      const text = decisionDialog.querySelector('[data-decision-text]');
      text.value = '';
      text.placeholder = placeholder || '';
      const wrap = decisionDialog.querySelector('[data-decision-override-wrap]');
      const box = decisionDialog.querySelector('[data-decision-override]');
      wrap.hidden = !override;
      box.checked = false;
      const finish = value => {
        decisionDialog.close();
        decisionDialog.removeEventListener('close', onClose);
        resolve(value);
      };
      const onClose = () => {
        decisionDialog.removeEventListener('close', onClose);
        resolve(null);
      };
      decisionDialog.addEventListener('close', onClose);
      decisionDialog.querySelector('[data-decision-confirm]').onclick = () =>
        finish({ text: text.value.trim(), override: box.checked });
      decisionDialog.querySelector('[data-decision-cancel]').onclick = () => decisionDialog.close();
      decisionDialog.querySelector('[data-decision-close]').onclick = () => decisionDialog.close();
      if (!decisionDialog.open) decisionDialog.showModal();
      text.focus();
    });
  }

  // 项目创建会真的新增项目与主群：批准前把四个创建参数原样回显，并明确让人确认。
  const projectRequestDialog = document.createElement('dialog');
  projectRequestDialog.className = 'flat-dialog is-compact flat-project-request-dialog';
  projectRequestDialog.id = 'flatProjectRequestDecision';
  projectRequestDialog.setAttribute('aria-label', '项目创建申请审批');
  projectRequestDialog.innerHTML = `
    <header class="flat-dialog-head">
      <div><h2></h2><p class="flat-note"></p></div>
      <button type="button" class="flat-dialog-close" data-project-request-close aria-label="关闭">×</button>
    </header>
    <form class="flat-dialog-list" data-project-request-form>
      <dl class="flat-project-request-confirm">
        <div><dt>项目 ID</dt><dd><input data-confirm-field="project_id" aria-label="项目 ID"></dd></div>
        <div><dt>项目名称</dt><dd><input data-confirm-field="project_name" aria-label="项目名称"></dd></div>
        <div><dt>主群 ID</dt><dd><input data-confirm-field="group_id" aria-label="主群 ID"></dd></div>
        <div><dt>主群名称</dt><dd><input data-confirm-field="group_name" aria-label="主群名称"></dd></div>
      </dl>
      <label class="flat-field"><span data-project-request-reason-label></span>
        <textarea data-project-request-reason rows="3"></textarea>
      </label>
      <label class="flat-check" data-project-request-confirm-wrap>
        <span><input type="checkbox" data-project-request-confirm data-request-confirm /> 我已核对并确认创建上述项目与主群</span>
      </label>
      <p class="flat-project-request-action-error" data-project-request-dialog-error role="alert"></p>
      <div class="flat-dialog-actions">
        <button type="button" data-project-request-cancel>取消</button>
        <button type="submit" data-project-request-submit>确认</button>
      </div>
    </form>`;
  document.body.append(projectRequestDialog);
  let activeProjectRequestDecision = null;

  function syncProjectRequestDialog() {
    const decision = activeProjectRequestDecision;
    if (!decision) return;
    const busy = Boolean(state.projectRequests.busy);
    const approve = decision.mode === 'approve';
    const checked = projectRequestDialog.querySelector('[data-project-request-confirm]').checked;
    const reason = projectRequestDialog.querySelector('[data-project-request-reason]').value.trim();
    const changed = ['project_id', 'project_name', 'group_id', 'group_name'].some((field) => {
      const input = projectRequestDialog.querySelector(`[data-confirm-field="${field}"]`);
      return String(input?.value || '').trim() !== String(decision.row[field] || '');
    });
    const submit = projectRequestDialog.querySelector('[data-project-request-submit]');
    submit.disabled = busy || (approve && (!checked || (changed && !reason))) || (!approve && !reason);
    projectRequestDialog.querySelector('[data-project-request-reason-label]').textContent = changed
      ? '修订理由（必填）'
      : approve ? '审批说明（选填）' : '拒绝原因（必填）';
    submit.textContent = busy ? '正在提交…' : approve ? '确认批准并创建' : '确认拒绝';
    projectRequestDialog.querySelector('[data-project-request-cancel]').disabled = busy;
    projectRequestDialog.querySelector('[data-project-request-close]').disabled = busy;
    projectRequestDialog.querySelector('[data-project-request-dialog-error]').textContent = state.projectRequests.actionError;
    projectRequestDialog.querySelectorAll('[data-confirm-field]').forEach((input) => { input.disabled = busy; });
  }

  function openProjectRequestDecision(requestId, mode) {
    const row = state.projectRequests.rows.find((item) => String(item.request_id || '') === requestId);
    if (!row || String(row.status || '') !== 'pending' || state.status?.operator_type !== 'human') return;
    activeProjectRequestDecision = { row, mode };
    state.projectRequests.actionError = '';
    const approve = mode === 'approve';
    projectRequestDialog.querySelector('h2').textContent = approve ? '批准创建项目' : '拒绝项目创建申请';
    projectRequestDialog.querySelector('.flat-dialog-head .flat-note').textContent = approve
      ? '批准后平台会按下列参数创建项目与主群。请逐项核对。'
      : '拒绝不会创建项目或主群；原因会留在审批记录里。';
    for (const field of ['project_id', 'project_name', 'group_id', 'group_name']) {
      projectRequestDialog.querySelector(`[data-confirm-field="${field}"]`).value = String(row[field] || '');
    }
    projectRequestDialog.querySelector('[data-project-request-reason-label]').textContent = approve
      ? '审批说明（选填）'
      : '拒绝原因（必填）';
    const reason = projectRequestDialog.querySelector('[data-project-request-reason]');
    reason.toggleAttribute('data-approve-reason', approve);
    reason.toggleAttribute('data-reject-reason', !approve);
    reason.value = '';
    reason.placeholder = approve ? '例如：用途与范围明确，同意创建' : '例如：当前预算不支持另建项目';
    projectRequestDialog.querySelector('[data-project-request-confirm-wrap]').hidden = !approve;
    projectRequestDialog.querySelector('[data-project-request-confirm]').checked = false;
    projectRequestDialog.querySelector('[data-project-request-submit]').dataset.act = approve
      ? 'confirm-approve-request'
      : 'confirm-reject-request';
    syncProjectRequestDialog();
    if (!projectRequestDialog.open) projectRequestDialog.showModal();
    reason.focus();
  }

  projectRequestDialog.querySelector('[data-project-request-confirm]').addEventListener('change', () => {
    state.projectRequests.actionError = '';
    syncProjectRequestDialog();
  });
  projectRequestDialog.querySelectorAll('[data-confirm-field]').forEach((input) => {
    input.addEventListener('input', () => syncProjectRequestDialog());
  });
  projectRequestDialog.querySelector('[data-project-request-reason]').addEventListener('input', () => {
    if (!state.projectRequests.busy) {
      state.projectRequests.actionError = '';
      syncProjectRequestDialog();
    }
  });
  projectRequestDialog.querySelector('[data-project-request-cancel]').addEventListener('click', () => projectRequestDialog.close());
  projectRequestDialog.querySelector('[data-project-request-close]').addEventListener('click', () => projectRequestDialog.close());
  projectRequestDialog.addEventListener('click', (event) => {
    if (event.target === projectRequestDialog && !state.projectRequests.busy) projectRequestDialog.close();
  });
  projectRequestDialog.addEventListener('close', () => {
    if (!state.projectRequests.busy) activeProjectRequestDecision = null;
  });
  projectRequestDialog.querySelector('[data-project-request-form]').addEventListener('submit', async (event) => {
    event.preventDefault();
    const decision = activeProjectRequestDecision;
    if (!decision || state.projectRequests.busy) return;
    const reason = projectRequestDialog.querySelector('[data-project-request-reason]').value.trim();
    const approve = decision.mode === 'approve';
    const confirmed = projectRequestDialog.querySelector('[data-project-request-confirm]').checked;
    const revisions = Object.fromEntries(['project_id', 'project_name', 'group_id', 'group_name'].map((field) => [
      field,
      projectRequestDialog.querySelector(`[data-confirm-field="${field}"]`).value.trim(),
    ]));
    const changed = Object.keys(revisions).some((field) => revisions[field] !== String(decision.row[field] || ''));
    if ((approve && (!confirmed || (changed && !reason))) || (!approve && !reason)) {
      state.projectRequests.actionError = approve && !confirmed
        ? '请先核对并勾选确认创建参数。'
        : changed && approve ? '修订创建参数必须填写修订理由。' : '拒绝原因不能为空。';
      syncProjectRequestDialog();
      render();
      return;
    }
    const requestId = String(decision.row.request_id || '');
    state.projectRequests.busy = `${decision.mode}:${requestId}`;
    state.projectRequests.actionError = '';
    syncProjectRequestDialog();
    render();
    try {
      await api(`/project-creation-requests/${encodeURIComponent(requestId)}/${decision.mode}`, { reason, ...revisions });
      // 不以本地改行冒充结果：创建与审批状态都以平台重新返回的列表为准。
      await loadProjectCreationRequests();
      activeProjectRequestDecision = null;
      projectRequestDialog.close();
    } catch (error) {
      // 动作失败不碰旧 rows；错误同时留在对话框和申请区，避免静默失败。
      state.projectRequests.actionError = `${approve ? '批准' : '拒绝'}失败：${String(error.message || error)}`;
    } finally {
      state.projectRequests.busy = '';
      syncProjectRequestDialog();
      render();
    }
  });

  function openPanel(dialog, { title, note, body }) {
    dialog.querySelector('.flat-dialog-head h2').textContent = title;
    dialog.querySelector('.flat-dialog-head .flat-note').textContent = note || '';
    const list = dialog.querySelector('.flat-dialog-list');
    const keepScroll = list.scrollTop;
    list.innerHTML = body;
    // 刷新时不把滚动位置拉回去：用户正看着中间那一条。
    if (keepScroll) list.scrollTop = keepScroll;
    if (!dialog.open) dialog.showModal();
  }

  /**
   * 任务书是**活的**：新增任务、新的接手与审核结论都要自己长出来。
   * 办公室每 15 秒刷一次平台，对话框打开时就重算一遍。
   */
  function syncBriefDialog() {
    if (!briefDialog.open) return;
    const brief = taskBrief();
    openPanel(briefDialog, {
      title: brief.title,
      note: brief.planId ? `方案 ${brief.planId}（给人看的那一份）` : '',
      body: briefBody(brief),
    });
  }

  // ---------------------------------------------------------------- 渲染

  /** 排序：人挑的顺序，不是数据自带的顺序。 */
  function sortTasks(tasks) {
    const by = state.sort;
    const copy = tasks.slice();
    copy.sort((a, b) => {
      if (by === 'title') return String(a.title || a.task_id).localeCompare(String(b.title || b.task_id), 'zh-CN');
      if (by === 'status') {
        const diff = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
        if (diff) return diff;
      }
      if (by === 'attempts') {
        const diff = Number(b.attempt_no || 0) - Number(a.attempt_no || 0);
        if (diff) return diff;
      }
      // 默认：最近更新的在前（没有时间戳的退回状态序号）。
      const at = Date.parse(a.updated_at || '') || 0;
      const bt = Date.parse(b.updated_at || '') || 0;
      if (at !== bt) return bt - at;
      return Number(b.state_changed_seq || 0) - Number(a.state_changed_seq || 0);
    });
    return copy;
  }

  function render() {
    // 重画之前先把**用户正在输入的东西**存下来：办公室每 15 秒重画一次，
    // 不存的话，正在填的表单（"加一个 key"）会被抹掉半截。
    captureDrafts();
    captureScroll();
    // 恢复出来的会话如果已经不存在了，先退回任务表再画。
    ensureViewStillExists();
    const scope = state.scope;
    const counts = countBy(state.tasks);
    const filtered = state.tasks.filter((task) => {
      if (state.filter === 'all') return true;
      if (state.filter === 'failed') return FAILED_STATES.has(task.status);
      if (state.filter === 'waiting') return WAITING_STATES.has(task.status);
      if (state.filter === 'active') return ['claimed', 'in_progress', 'verifying'].includes(task.status);
      // 求援中的活单独一档：它不属于"执行中"（人已经停手等人搭把），
      // 也不属于"待处理"（那不是等评审）。管理员看这一档就知道谁卡住了。
      if (state.filter === 'help') return task.status === 'needs_help';
      if (state.filter === 'review') return ['awaiting_review', 'changes_requested', 'escalated', 'awaiting_human'].includes(task.status);
      return true;
    });

    state.filtered = filtered;
    const sorted = sortTasks(filtered);
    const size = Math.max(1, Number(state.pageSize) || 20);
    const pages = Math.max(1, Math.ceil(sorted.length / size));
    if (state.page > pages) state.page = pages;
    const start = (state.page - 1) * size;
    const pageTasks = sorted.slice(start, start + size);

    root.replaceChildren();
    root.append(
      header(counts),
      body(pageTasks, { total: sorted.length, start, pages, size, all: state.tasks.length }),
      rail(),
    );
    // 底下**不再**挂群聊条：群聊已经是左栏的一个会话，中间那栏铺开它。
    // 同一份消息摆两处只是重复，左栏那一行还带着「最后一条」的摘要。
    restoreDrafts();
    restoreScroll();
    // 助手面板：进了面板或刚发完一句时，滚到最新那条（对话是往下长的）。
    if (state.assistantScrollBottom) {
      state.assistantScrollBottom = false;
      const pane = root.querySelector('.flat-detail');
      if (pane) pane.scrollTop = pane.scrollHeight;
    }
    const sourceSelect = root.querySelector('#flatSourceSelect');
    if (sourceSelect) sourceSelect.value = state.source;
    root.dataset.flatState = 'ready';
    // **这一屏画过几次**（只加不减）。轮询每 15 秒一轮，数据没变时不该重画 ——
    // 有这个计数，就能用一条查询验证"没变就不画"（`#aoWorkspace[data-flat-renders]`
    // 隔 20 秒读两次应当相等），而不是靠肉眼觉得"好像没闪"。
    root.dataset.flatRenders = String(Number(root.dataset.flatRenders || 0) + 1);
    if (adminDialog.open) syncAdminDialog();
    syncBriefDialog();
    // 这一屏的状态记下来：刷新回来还是这一页（页码已在上面夹进有效范围）。
    persistViewState();
    // 需要人处理的事**不再弹**：左栏那一行带红点，点进去是一页。浮层以前压在
    // 内容上（正好盖住模型清单），而且"关掉"不等于有结论。
  }

  /**
   * 项目名（给人看的那一份）。
   *
   * 平台上的项目名有时带内部批注（"重开-112（平台项目 112）"）—— 那是写给
   * 运维看的括号说明，界面上留着就像日志。去掉括号里的话，名字本身留下。
   */
  function projectName() {
    const name = String((state.scope && state.scope.name) || '').trim() || '本项目';
    return name.replace(/[（(][^（()）]{0,30}[)）]\s*$/, '').trim() || name;
  }

  /**
   * 「今天」这一段人话。
   *
   * 顶上原来给的是**计数徽章** —— 那是**总共**几条，不是今天，而且得自己加。
   * 这里补一段话：这个项目**今天**发生了什么。
   *
   * 每句都是平台上的事实算出来的：
   *   · 今天新来的 —— 任务 created_at 落在今天；
   *   · 今天做完的 —— 状态是已完成、updated_at 落在今天；
   *   · 今天未完成的 —— 状态是未完成、updated_at 落在今天；
   *   · 现在在干的 —— 状态是 claimed/in_progress/verifying；
   *   · 额度 —— 平台给的 24 小时用量时间线。额度是**全平台**的，不是这个项目的；
   *     时间线盖不满今天的时候就说"最近一天"，不假装它是"今天"。
   *
   * "今天"按**本机时区**算：办公室跑在人的浏览器里，他说的"今天"就是他那边
   * 的今天（平台的时间戳是 UTC，直接比会差八小时）。
   */
  function todayStory() {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const isToday = (stamp) => {
      const at = Date.parse(stamp || '');
      return Number.isFinite(at) && at >= dayStart;
    };
    const tasks = state.tasks || [];
    const fresh = tasks.filter((task) => isToday(task.created_at));
    const done = tasks.filter((task) => DONE_STATES.has(String(task.status)) && isToday(task.updated_at));
    const failed = tasks.filter((task) => FAILED_STATES.has(String(task.status)) && isToday(task.updated_at));
    const working = tasks.filter((task) => ['claimed', 'in_progress', 'verifying'].includes(String(task.status)));
    const windows = new Set(working.map((task) => task.owner).filter(Boolean));

    const bits = [];
    if (fresh.length) bits.push(`新接手 ${fresh.length} 条任务`);
    if (done.length) bits.push(`完成 ${done.length} 条`);
    if (failed.length) bits.push(`未完成 ${failed.length} 条`);

    const sentences = [];
    if (bits.length) {
      sentences.push(`今天${bits.join('、')}。`);
    } else {
      // 今天没动静 —— 也要说清楚"多久没动静了"，否则人不知道是刚清空还是躺了三天。
      const latest = tasks.reduce((best, task) => {
        const at = Date.parse(task.updated_at || '') || 0;
        return at > best.at ? { at, task } : best;
      }, { at: 0, task: null });
      sentences.push(latest.task
        ? `本项目今天暂无进展 —— 最新一条更新于 ${timeAgo(latest.task.updated_at)}。`
        : '本项目今天暂无进展。');
    }
    if (working.length) {
      sentences.push(`${windows.size || working.length} 个窗口正在执行任务。`);
    }
    // 额度是全平台的用量，单独一句，别混进"这个项目"的账里。
    const timeline = state.pool && state.pool.timeline;
    if (timeline && Array.isArray(timeline.buckets) && timeline.buckets.length) {
      const from = Date.parse(timeline.buckets[0].at);
      const covered = Number.isFinite(from) && from <= dayStart;
      const used = timeline.buckets
        .filter((bucket) => Date.parse(bucket.at) >= dayStart)
        .reduce((sum, bucket) => sum + Number(bucket.requests || 0), 0);
      sentences.push(covered
        ? `额度池今天用了 ${used} 次。`
        : `额度池最近一天用了 ${used} 次。`);
    }
    return sentences.join('');
  }

  function domainErrorNotices() {
    const labels = {
      events: '事件记录',
      availability: '窗口名册',
      messages: '项目消息',
      pool: '额度池',
      plan: '项目方案',
    };
    return Object.entries(state.errors)
      .filter(([, message]) => Boolean(message))
      .map(([key, message]) => `<div class="flat-domain-error" role="alert">
        <b>${labels[key]}读取失败</b><span>${escape(message)}；已保留该域最后成功数据，不按空数据处理。</span>
        <button type="button" data-act="retry-refresh">重试</button>
      </div>`)
      .join('');
  }

  function header(counts) {
    const wrap = document.createElement('header');
    wrap.className = 'flat-head';
    const status = state.status || {};
    // 顶部第一句要回答两个问题：**这是哪儿**，**我现在该看什么**。
    // 没有它，一进来就是一屏表格 —— 知道在看，但不知道该干什么。
    const waiting = (state.tasks || []).filter((task) =>
      ['awaiting_human', 'escalated'].includes(String(task.status)),
    );
    const waitingOnMe = waiting.length;
    const working = (state.tasks || []).filter((task) =>
      ['claimed', 'in_progress', 'verifying'].includes(String(task.status)),
    ).length;
    // 主角是"现在该干什么"，不是"一共有多少条"。所以先说人话，再给数字。
    // 一个任务都没有的项目：顶部这句话就是**唯一的路标** —— 说清现在是什么，
    // 再说清第一步点哪里。空项目下还说「左边是所有正在做的事」是骗人的：那里一条都没有。
    const emptyProject = !(state.tasks || []).length;
    // 「等你审」和「等你答」是两件事，但都是**现在真的有人在等**：`counts.review` 里
    // 除了审的（awaiting_review / changes_requested）还有等你回答的（awaiting_human /
    // escalated），后者已经算进 waitingOnMe，所以我减掉它，剩下的才是"只有审核在等你"。
    // 以前这一档没写，同一屏就会出现「待处理 1」配「本项目暂无需要你处理的任务」——
    // 自相矛盾（2026-11-01 完整流程自检实测）。
    const toReview = Math.max(0, Number(counts.review || 0) - waitingOnMe);
    const guide = waitingOnMe
      ? `有 <b>${waitingOnMe}</b> 条任务需要你处理${toReview ? `，另有 ${toReview} 条等待审核` : ''}。`
      : toReview
        ? `有 <b>${toReview}</b> 条任务已提交、等待审核${working ? `，另有 ${working} 条正在执行` : ''}。`
        : working
          ? `有 <b>${working}</b> 条任务正在执行${counts.done ? `，其中 ${counts.done} 条已完成` : ''}。`
          : emptyProject
            ? '当前项目尚无任务。顶部「开工配置」可以写下目标，管理员据此细化并分派。'
            : '没有需要你处理的任务。';
    // 计数条只列**有值**的那几档：七格里五格是 0 的时候，它占掉整行宽度却什么
    // 也没说（2026-11-26 走查实测：1/0/0/0/0/24/12，中间四个 0 在视觉上最响）。
    const totalTasks = (state.tasks || []).length;
    const countItems = [
      ['草案', counts.draft, ''],
      ['待领取', counts.waiting, ''],
      ['执行中', counts.active, ''],
      ['待处理', counts.review, 'is-review'],
      ['待协助', counts.help, ''],
      ['未完成', counts.failed, 'is-failed'],
      ['完成了', counts.done, ''],
    ].filter(([, value]) => Number(value) > 0);
    wrap.innerHTML = `
      <div class="flat-head-main">
        <h1>${escape(projectName())}</h1>
        <p class="flat-guide">${guide}</p>
        <p class="flat-today">${escape(todayStory())}</p>
      </div>
      <ul class="flat-counts">
        ${
          countItems.length
            ? countItems
                .map(
                  ([label, value, cls]) =>
                    `<li class="${cls} has-value"><span>${label}</span><b>${value}</b></li>`,
                )
                .join('')
            : `<li class="is-quiet"><span>任务</span><b>${totalTasks}</b></li>`
        }
      </ul>
      <div class="flat-source">
        <label for="flatSourceSelect" title="现在看的是哪一份数据：正式平台上的，还是本机的样例">看的数据</label>
        <select id="flatSourceSelect" title="正式平台上的项目 / 本机的样例数据">
          <option value="platform">正式平台</option>
          <option value="demo">本地样例</option>
        </select>
      </div>
      ${
        state.error
          ? `<div class="flat-error">
              <b>刚才那一下没成：</b>${escape(state.error)}
              <span class="flat-error-actions"><button type="button" data-act="retry-refresh">重试</button><button type="button" data-act="dismiss-error">知道了</button></span>
            </div>`
          : ''
      }
      ${domainErrorNotices()}
      ${
        state.memberNote
          ? `<div class="flat-note-row">
              ${escape(state.memberNote)}
              <button type="button" data-act="dismiss-member-note">知道了</button>
            </div>`
          : ''
      }`;
    return wrap;
  }

  /**
   * 列表里的一条活。
   *
   * `hideWho` 用于按人归堆的视图：块头已经写了是谁，这里就不用每行再写一遍。
   * 「尚无人领取」那一堆例外 —— 那里没有名字，行里得说清「当前无人执行」。
   */
  function taskRow(task, { hideWho = false } = {}) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className =
      'flat-task flat-task-' + escape(task.status || 'ready') +
      (state.selected?.task_id === task.task_id ? ' is-selected' : '');
    const reason = task.last_failure?.reason ? ` · ${reasonText(task.last_failure.reason)}` : '';
    const stamp = task.updated_at ? ` · ${escape(timeAgo(task.updated_at))}更新` : '';
    // 黑板：只有**当前那次领取还没释放**时才有计时起点。有人接着但算不出起点
    // （历史任务，claim 早已释放）时写「已做 —」；无人领取就不加这一段，
    // 免得每一行都挂一条没有意义的「—」。绝不拿 0 分钟或负数冒充。
    const worked = workedFor(task) || (task.owner ? '已做 —' : '');
    const holds = whoHolds(task);
    const who = whoWord(task, holds);
    const parts = titleParts(task);
    const whoPart = hideWho ? '' : escape(who);
    row.innerHTML = `
      <span class="flat-chip flat-chip-${escape(task.status)}">${escape(STATE_LABEL[task.status] || task.status)}</span>
      <span class="flat-task-title">${escape(parts.main)}</span>
      ${parts.sub ? `<span class="flat-task-sub">${escape(parts.sub)}</span>` : ''}
      <span class="flat-task-meta">${isRunning(task) ? '<i class="flat-pulse" title="正在执行"></i>' : ''}${whoPart}${whoPart ? ' · ' : ''}${escape(attemptWord(task))}${escape(reason)}</span>
      <span class="flat-task-foot">${stamp}${worked ? ` · ${worked}` : ''}${reason ? `<span class="flat-task-jump" data-jump="log" data-task="${escape(task.task_id)}">看最后一次输出 ↓</span>` : ''}</span>`;
    row.addEventListener('click', (event) => {
      if (event.target.closest('[data-jump="log"]')) return;
      void select(task.task_id);
    });
    return row;
  }

  /**
   * 左栏：会话列表（电脑版微信那一列）。
   *
   * 人在这个项目里打交道的是**几个对象**：项目本身、项目群聊、平台助手，还有每一个
   * 窗口（管理员与成员）。列成一栏，点谁看谁 —— 先看到"我跟谁在来往"，再点进去看
   * "它现在在做什么"。
   *
   * 每行的状态摘要都是**平台上的事实**算出来的（手上的活、在跑的活、上一次在干什么、
   * 能不能接活），不猜。
   */
  function conversations() {
    const list = document.createElement('section');
    list.className = 'flat-convs';

    const head = document.createElement('div');
    head.className = 'flat-convs-head';
    head.textContent = '会话';
    list.append(head);

    const addRow = (kind, id, name, status, onClick, dot = false, busy = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      const on = state.view.kind === kind && (state.view.id || null) === (id || null);
      button.className = 'flat-conv' + (on ? ' is-on' : '');
      // 窗口行带上自己的身份：名单的顺序会变（谁在线、谁先被读到），
      // 按位置找窗口就会找错人；按身份找才是那一个窗口。
      if (id) button.dataset.harness = id;
      // 红点 = **还有事没结论**：处理掉或说了「先不管」才消失（不是"看过了"就消失）。
      button.innerHTML = `<b>${escape(name)}${
        dot ? '<i class="flat-conv-dot" title="有待你处理的事"></i>' : ''
      }${
        busy
          ? '<i class="flat-spinner" role="status" aria-label="正在工作" title="正在工作"></i>'
          : ''
      }</b><span>${escape(status)}</span>`;
      // 右键这一行 = 「给这一家再开一个窗口」。只在窗口行上有（项目任务/群聊
      // 那两行不是 Harness，右键没意义）。
      if (kind === 'window' && id) {
        button.dataset.addMemberFrom = id;
        button.title = '右键可以给这一家再开一个窗口';
      }
      button.addEventListener('click', onClick || (() => {
        state.view = { kind, id: id || null };
        render();
      }));
      list.append(button);
      return button;
    };

    const counts = countBy(state.tasks || []);
    // 需要你处理的事排在最上面：它是唯一一类"卡住等你一句话"的东西，
    // 埋在一串窗口中间就没人看。红点只在这一行、只在这类事真有结论时才灭。
    const attention = attentionCount();
    addRow(
      'alerts',
      null,
      '需要你处理',
      attention ? `${attention} 件事在等你` : '没有待你处理的事',
      () => {
        state.view = { kind: 'alerts', id: null };
        render();
      },
      attention > 0,
    );
    addRow('tasks', null, '项目任务', `${(state.tasks || []).length} 条任务 · ${counts.waiting} 条待领取`);
    const groupMessages = (state.messages || []).filter(
      (message) => !(Array.isArray(message.refs) ? message.refs : []).includes(DIRECT_REF),
    );
    const last = groupMessages.slice(-1)[0];
    // 消息比窗口名单**晚一步**到（它们不在同一批 Promise 里）。这中间如果说
    // 「暂无消息」，就是把「还没读到」说成了「没有」—— 2026-10-29 截图里抓到过：
    // 群里明明有 65 条，左栏那一行写着「暂无消息」。
    addRow(
      'group',
      null,
      '项目群聊',
      last
        ? oneLine(readableMessageBody(last) || last.body || '')
        : state.errors.messages
          ? '消息读取失败 · 保留当前记录'
          : state.messagesLoaded
            ? '暂无消息'
            : '正在读取…',
    );

    const adminId = adminIdentity();
    const roster = state.availability || [];
    // 窗口名单是第二批才到的（要探每个 CLI 的配置，慢）。这段时间说清楚在读，
    // 别让左栏空着像"这个项目里没有窗口"。
    if (state.errors.availability) {
      addRow('window', null, '窗口名册读取失败', '保留当前名单，不重写成空');
    } else if (!state.loaded && !roster.length) {
      addRow('window', null, '窗口名单', '正在读取…');
    }
    // 平台助手**常驻**：工作区域里一直有它，不用在新建项目时勾选，也不依赖平台
    // 注册表里有没有某个窗口（以前这里要找得到 `office-admin` 才显示这一行）。
    // 助手正在跑这一轮 → 名字旁边转圈（"它在算，别再发一遍"）。
    const assistantBusy = Boolean(
      state.assistantLive &&
        !state.assistantLive.stale &&
        ['received', 'running', 'answering'].includes(String(state.assistantLive.state || '')),
    );
    addRow('assistant', ASSISTANT_ID, '平台助手', assistantStatusText(), () => {
      state.view = { kind: 'assistant', id: ASSISTANT_ID };
      state.assistantScrollBottom = true;
      render();
      // 助手面板才需要名册与现场细节：进入时立刻补一次，不等 3 秒定时器。
      void refreshAssistantLive();
    }, false, assistantBusy);
    if (adminId) {
      // 登记名里常常已经带了「管理员」（"Codex · 管理员"）—— 再前缀一次就成了
      // 「管理员 · Codex · 管理员」，同一个词说两遍。已经说了就不再前缀。
      const registered = harnessName(adminId);
      const label = registered.includes('管理员') ? registered : `管理员 · ${registered}`;
      // 管理员也在干活：它替这个项目改派、审阅、回答，同样要转起来。
      addRow('window', adminId, label, windowStatusText(adminId), null, false, isWindowBusy(adminId));
    }
    // 左栏列的是**本项目的会话**，不是平台上登记的全部窗口。
    //
    // 以前这里遍历整个名册，于是平台上一共登记了几个窗口，新项目一打开左栏
    // 就跟着冒出几行（管理员、Claude Code、CodeBuddy、Arch、Backend……）。
    // 那些窗口是别的项目的人，或者是还没加入本项目的登记窗口 —— 把它们
    // 摆进「本项目的会话」里，人看到的就是「这个项目凭空多了十个人」（2026-11-18）。
    //
    // 判定：**本项目的人**。
    //
    // 平台口径（`/status` 的 `project_members`）是权威：那是本群任务真正提到
    // 过的窗口（网关那条规矩：全局登记但本群没活的窗口不算成员）。
    // 前端自己记的成员只作**兜底**：平台还没建群、这个项目一个窗口都没起过
    // 活时（刚建好的项目），平台那份是空的 —— 那时只有前端知道人勾了谁。
    //
    // 不用 `/roster`：它和左栏不在同一个请求里，渲染时可能还没到，
    // 那时这个项目看起来就像「一个人都没有」。
    const projectMembers = projectMemberIdSet();
    const outsiders = [];
    for (const item of roster) {
      const id = String(item.harness_id || '');
      if (!id || id === adminId) continue;
      // 平台助手已经有自己那一行（上面那个常驻的「平台助手」）。名单里再列一遍，
      // 左栏就会出现两个平台助手 —— 同一个东西被当成两个对象。
      if (id === ASSISTANT_ID) continue;
      // `office-admin` 是平台助手的**模型身份**，不是窗口：没有任何 CLI 响应这个
      // id，列出来只会让人以为项目里还有第三个管理员（见 harness-roles.js）。
      if (isPlatformAssistantHarness(item)) continue;
      // 不是本项目成员的登记窗口：不占一行 —— 它不是本项目的会话。
      // （别的管理员窗口也在此列：它不是本项目的管理员，更不是本项目的成员。）
      // 折成一行说明，放在「查看成员执行情况」那一页里能看全。
      if (!projectMembers.has(id)) {
        outsiders.push(id);
        continue;
      }
      const status = windowStatusText(id);
      // 正在工作的窗口要**看得见在忙**：以前这一行只有一句静态状态，
      // 分不出"它正在跑我的活"和"它闲着"。
      const busy = isWindowBusy(id);
      addRow(
        'window',
        id,
        harnessName(id),
        status,
        null,
        busy,
      );
    }
    // 没加入本项目的登记窗口只说一句，不一个个列出来：它们不是本项目的会话，
    // 一个个列出来会让「本项目有十个人」这种错觉成立。
    if (outsiders.length) {
      const outsiderRow = addRow(
        'window',
        null,
        `其它 ${outsiders.length} 个登记窗口未加入本项目`,
        '点开可以查看并加入',
        () => openJoinWindows(),
      );
      outsiderRow.dataset.act = 'open-outsiders';
    }
    return list;
  }

  /** 左栏「其它 N 个登记窗口未加入本项目」点开后的列表：可以真把窗口加入本项目。 */
  function openJoinWindows() {
    const adminId = adminIdentity();
    const projectMembers = projectMemberIdSet();
    const rows = [];
    for (const item of state.availability || []) {
      const id = String(item.harness_id || '');
      if (!id || id === adminId || id === ASSISTANT_ID || isPlatformAssistantHarness(item)) continue;
      if (projectMembers.has(id)) continue;
      rows.push(item);
    }
    const entries = rows
      .map((item) => ({
        item,
        id: String(item.harness_id || ''),
        joinable: item.status === 'online' && !isAdministratorHarness(item, adminId),
      }))
      .sort((a, b) => Number(b.joinable) - Number(a.joinable) || a.id.localeCompare(b.id));
    const body = entries.length
      ? `<p class="flat-note">这些窗口已经登记在本机，但还没有加入本项目。加入后会写入平台成员表，管理员会把还没人领的活改派给它；管理员窗口和平台助手不能作为普通成员加入。</p>
         <ul class="flat-list flat-join-list">${entries.map(({ item, id, joinable }) => {
           const name = harnessName(id) || id;
           const status = windowStateText(id);
           return `<li class="flat-join-item ${joinable ? 'is-joinable' : 'is-disabled'}"><div class="flat-join-main"><b>${escape(name)}</b><span>${escape(status)}${joinable ? '' : ' · 不能作为普通成员加入'}</span></div>${
             joinable
               ? `<button type="button" data-act="join-window" data-harness="${escape(id)}">加入这个项目</button>`
               : ''
           }</li>`;
         }).join('')}</ul>
         <p class="flat-note flat-join-error" data-join-error role="alert"></p>`
      : '<p class="flat-empty">当前没有尚未加入本项目的登记窗口。</p>';
    openPanel(joinDialog, {
      title: '未加入本项目的窗口',
      note: '加入后由平台持久化；管理员窗口与平台助手不算普通成员。',
      body,
    });
  }

  /** 大数字加千分位：token 到百万级，不分组根本读不出来。 */
  function groupDigits(value) {
    const number = Number(value || 0);
    if (!Number.isFinite(number)) return '0';
    return String(Math.trunc(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** 一行摘要：只截断，不解释截断（解释留给展开正文的地方）。 */
  function oneLine(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > 26 ? `${value.slice(0, 26)}…` : value;
  }

  /**
   * 这个窗口的 token 度量。
   *
   * 平台的用量账里 **consumer 就是 `harness/<id>`** —— 所以「这个窗口烧了多少」不用
   * 另算，读那一格就行。小时桶里也有每个 consumer 的 token，用来回答「每小时多少」。
   */
  function windowMetrics(harnessId) {
    const pool = state.pool || {};
    const usage = pool.usage || {};
    const consumers = usage.consumers || {};
    const entry = consumers[`harness/${harnessId}`] || null;
    // **两笔账**：额度池记的（entry）与成员自报的（entry.reported）。
    // 后者是成员用自带模型跑的活 —— 平台不在那条链路上，用量由成员自己的 CLI 报上来。
    const reported = (entry && entry.reported) || null;
    const buckets = (pool.timeline && pool.timeline.buckets) || [];
    let lastHour = null;
    let reportedHour = null;
    for (const bucket of buckets) {
      const spent = (bucket.consumer_tokens || {})[`harness/${harnessId}`];
      if (spent && (!lastHour || String(bucket.at) > String(lastHour.at))) {
        lastHour = { at: bucket.at, ...spent };
      }
      const reportedSpent = (bucket.reported_consumer_tokens || {})[`harness/${harnessId}`];
      if (reportedSpent && (!reportedHour || String(bucket.at) > String(reportedHour.at))) {
        reportedHour = { at: bucket.at, ...reportedSpent };
      }
    }
    return { entry, reported, lastHour, reportedHour };
  }

  /** 这个窗口现在怎么样（一行话）。全部是平台上的事实。 */
  function windowStatusText(harnessId) {
    const info = (state.availability || []).find((item) => item.harness_id === harnessId);
    // 它做过的活：现在是它的，**或者**最后领过它的是它（合入后平台会清空 owner，
    // 只看 now 会让窗口页永远是空的 —— 与任务表的归堆口径必须一致）。
    const mine = (state.tasks || []).filter((task) => {
      const holders = holderIds(task);
      return holders.now === harnessId || holders.before === harnessId;
    });
    const running = mine.filter((task) => isRunning(task));
    if (running.length) {
      return `执行中：${clip(titleParts(running[0]).main || running[0].title || '', 18)}`;
    }
    if (info && info.last_attempt_status && info.last_task_id) {
      // 这条活**现在**怎么样，看**任务**的状态：attempt 行不随任务收口往前走
      // （合入/放弃之后它仍停在 verifying / in_progress），只看 attempt 会把一条
      // 早已结束的活说成「执行中」（2026-10-29 实测：一条已放弃的活，窗口页写着
      // 「最近一次尝试 …（执行中）」）。
      const status = String(info.last_task_status || info.last_attempt_status);
      const label = STATE_LABEL[status] || status;
      if (RUNNING_STATUSES.has(status)) return '执行中';
      // 「上一轮：已完成」是噪音：做完了就是空闲，六个窗口各写一遍同一句话，
      // 却没有一个字能帮人做决定（2026-11-26 走查）。只有**没做成**才值得
      // 挂在名字下面 —— 那说明这个窗口刚栽过，下一轮可能要人看一眼。
      if (DONE_STATES.has(status)) return '空闲';
      return `上一轮：${label}`;
    }
    if (mine.length) return `手上有 ${mine.length} 条任务`;
    if (info && info.status === 'offline') return '进程没在跑';
    if (info && info.usable === false) return '暂时无法领取任务';
    return '空闲';
  }

  /**
   * 这个窗口在不在跑（平台上的**在场**事实，不是注册时的声明）。
   *
   * 注册表里的在线是窗口当初报「我上线了」时写下的，进程被关掉它不会变 ——
   * 所以「在线」这个字眼只能配着「进程还在跑」这句话才不算撒谎。
   */
  function windowStateText(info) {
    if (!info) return '未知';
    if (info.live === false) {
      const age = Number(info.presence_age_seconds);
      return Number.isFinite(age) && age > 0
        ? `离线（进程没在跑，${Math.round(age / 60)} 分钟前还在）`
        : '离线（进程没在跑）';
    }
    if (info.status === 'degraded') return '在线（自报降级）';
    return '在线';
  }

  /**
   * 平台助手：工作区域里**常驻**的那一块。
   *
   * 两部分，缺一不可：
   *   · **项目速览** —— 任务有没有下发、成员领了没有、现在到哪一步。这些是平台上
   *     的事实，前端直接算：模型不在、助手没在跑，这一块照样给。
   *   · **问它一句** —— 定向私聊给后台助手主体（`office-assistant`）。它有只读
   *     工具：能读平台日志、调取任务记录，回答你关于这个项目的问题。
   *
   * 面板里没有分派、处置、审核这类动作：那些是管理员窗口与人的事。
   */
  function assistantPane() {
    const panel = document.createElement('section');
    panel.className = 'flat-detail flat-assistant';

    const tasks = state.tasks || [];
    const counts = countBy(tasks);
    const waiting = tasks.filter((task) => WAITING_STATES.has(String(task.status)));
    // 没人领 = 状态还在排队，但**没有持有者** —— 这就是「任务下发了没人接」。
    const unclaimed = waiting.filter((task) => !holderIds(task).now);
    const working = tasks.filter((task) => isRunning(task));
    const byWindow = new Map();
    for (const task of working) {
      const who = holderIds(task).now || '未指定执行者';
      byWindow.set(who, (byWindow.get(who) || 0) + 1);
    }

    const head = document.createElement('div');
    head.className = 'flat-detail-head';
    head.innerHTML = `
      <div>
        <h2>平台助手</h2>
        <p class="flat-summary">它读平台日志、调取记录，回答你关于这个项目的问题。</p>
      </div>
      <div class="flat-detail-actions">
        <button type="button" data-act="assistant-detail">巡检与上报详情</button>
      </div>`;
    panel.append(head);

    // ---- 项目速览（平台事实） ----
    const facts = document.createElement('dl');
    facts.className = 'flat-facts';
    const rows = [
      ['任务', `${tasks.length} 条：草案 ${counts.draft} · 待领取 ${counts.waiting} · 执行中 ${counts.active} · 待处理 ${counts.review} · 未完成 ${counts.failed} · 已完成 ${counts.done}`],
      ['还没人领', unclaimed.length
        ? `${unclaimed.length} 条：${unclaimed.slice(0, 3).map((task) => task.title || task.task_id).join('、')}${unclaimed.length > 3 ? ' 等' : ''}`
        : '没有（排队的活都有人领了）'],
      ['正在做', byWindow.size
        ? [...byWindow.entries()].map(([who, count]) => `${harnessName(who) || who}（${count} 条）`).join('、')
        : '当前没有窗口在执行'],
    ];
    if (!tasks.length) rows.push(['本项目', '还没有任务 —— 助手只能回答平台上的事，没有活可查。']);
    for (const [key, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      facts.append(dt, dd);
    }
    const overview = document.createElement('section');
    overview.className = 'flat-spec';
    overview.innerHTML = '<h3>项目速览</h3>';
    overview.append(facts);
    panel.append(overview);

    // ---- 它此刻在干什么（送达 / 处理中 / 已答完） ----
    // 这一块是为了回答"我那句话**送到了没有**"：以前面板上只有一条静态的
    // 对话记录，人发完只能干等，分不清"它在算"和"它没收到"。
    const live = state.assistantLive;
    if (live) {
      const section = document.createElement('section');
      section.className = 'flat-spec flat-assistant-live';
      const labels = {
        received: '已经收到你的问题，正在准备',
        running: '正在查证（这一步可能要一会儿）',
        answering: '正在写回答',
        done: '这一轮答完了',
        failed: '这一轮没能答上来',
      };
      const title = document.createElement('h3');
      title.textContent = '此刻';
      section.append(title);
      const line = document.createElement('p');
      line.className = 'flat-note';
      const stateText = live.stale
        ? '（最后一条状态是旧的，助手可能已经不在跑这一轮）'
        : labels[live.state] || '状态未知';
      line.textContent = stateText;
      section.append(line);
      if (live.question) {
        const asked = document.createElement('p');
        asked.className = 'flat-assistant-live-question';
        asked.textContent = `正在处理：${live.question}`;
        section.append(asked);
      }
      if (live.state === 'done' && live.answer) {
        const answered = document.createElement('p');
        answered.className = 'flat-assistant-live-answer';
        answered.textContent = live.answer;
        section.append(answered);
      }
      if (live.state === 'failed' && live.error) {
        const failed = document.createElement('p');
        failed.className = 'flat-assistant-live-error';
        failed.textContent = `没答上来：${live.error}`;
        section.append(failed);
      }
      panel.append(section);
    }

    // ---- 本群名册（谁在线、在忙什么） ----
    const roster = state.roster;
    if (roster && (roster.members || []).length) {
      const section = document.createElement('section');
      section.className = 'flat-spec flat-assistant-roster';
      const title = document.createElement('h3');
      title.textContent = '本群窗口';
      section.append(title);
      const list = document.createElement('ul');
      list.className = 'flat-roster-list';
      for (const row of roster.members || []) {
        const item = document.createElement('li');
        const name = document.createElement('b');
        name.textContent = row.name || row.harness_id;
        item.append(name);
        if (row.is_admin) {
          const tag = document.createElement('em');
          tag.className = 'flat-roster-tag';
          tag.textContent = '管理员';
          item.append(tag);
        }
        const what = document.createElement('span');
        what.className = 'flat-roster-what';
        const doing = row.current_task
          ? `正在做：${row.current_task.title || row.current_task.task_id}`
          : row.last_task_title
            ? `最近：${row.last_task_title}`
            : '没有在领活';
        what.textContent = `${row.live ? '在跑' : '没在跑'} · ${doing}`;
        item.append(what);
        list.append(item);
      }
      section.append(list);
      panel.append(section);
    }

    // ---- 它这一轮做了什么（引擎 trace 的摘要） ----
    // 折起来：它默认不是要看的东西，但「它自己动了几步、看到了什么」该随时能翻。
    const trace = document.createElement('details');
    trace.className = 'flat-spec flat-assistant-trace';
    const runs = state.assistantRuns || [];
    // 优先给**最近一次完整跑完**的那轮：中途停掉的那次信息不全（没跑完、
    // 模型没记上），看完它不如看完上一次。
    const latest = runs.find((run) => run.status === 'done') || runs[0];
    const summary = document.createElement('summary');
    summary.textContent = latest
      ? `它最近一次做完的一轮（${(latest.steps || []).length} 步 · ${latest.model || '模型未记上'}）`
      : '它这一轮做了什么';
    trace.append(summary);
    if (!latest) {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = '还没有可看的记录（助手还没在这一轮里动过手）。';
      trace.append(empty);
    } else {
      const head = document.createElement('p');
      head.className = 'flat-note';
      head.textContent = `状态 ${latest.status || '未知'} · 引用 ${latest.self_check || '未记上'}`;
      trace.append(head);
      const list = document.createElement('ol');
      list.className = 'flat-assistant-steps';
      for (const step of latest.steps || []) {
        const row = document.createElement('li');
        const what = document.createElement('b');
        what.textContent = step.tool || step.kind || '一步';
        row.append(what);
        if (step.thought) {
          const thought = document.createElement('p');
          thought.className = 'flat-assistant-thought';
          thought.textContent = step.thought;
          row.append(thought);
        }
        if (step.observation) {
          const observation = document.createElement('p');
          observation.className = 'flat-note';
          observation.textContent = `看到：${step.observation}`;
          row.append(observation);
        }
        list.append(row);
      }
      trace.append(list);
    }
    panel.append(trace);

    // ---- 对话（我问的 + 它答的，按时间交替） ----
    const ask = document.createElement('section');
    ask.className = 'flat-spec flat-assistant-ask';
    ask.innerHTML = '<h3>对话</h3>';
    // 口径要说清楚：助手读的是**本群**的任务表（同一个群里还并着别的项目），
    // 上面那份速览才是**本项目**的口径。两个数字不一样不是谁算错了。
    const scope = document.createElement('p');
    scope.className = 'flat-note';
    scope.textContent = '助手读的是本群的任务表；同一个群里还并着别的项目，所以它的计数可能比上面的本项目多。本项目的口径看「项目速览」。';
    ask.append(scope);

    const thread = document.createElement('div');
    thread.className = 'flat-assistant-thread';
    const turns = assistantThread();
    if (!turns.length) {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = '还没有对话。问一句，它会记住这次谈话；若一直没有回答，多半是后台助手没有在运行。';
      thread.append(empty);
    }
    for (const message of turns) {
      const mine = String(message.sender_type || '') === 'human';
      const senderId = String(message.sender_id || '');
      const item = document.createElement('article');
      item.className = 'flat-assistant-turn ' + (mine ? 'is-mine' : 'is-assistant');
      const who = document.createElement('p');
      who.className = 'flat-assistant-who';
      const label = document.createElement('b');
      label.textContent = senderRole(message);
      // 正在工作的人：**名字旁边转圈**，一眼看出"它正在答、还没答完"，
      // 而不是对着一个空面板猜它有没有收到（2026-11-18 真机走查：发过去的对话
      // 既不知道送达没有，也不知道对方有没有开始答）。
      if (isWorkingSender(message)) {
        const busy = document.createElement('span');
        busy.className = 'flat-spinner';
        busy.setAttribute('role', 'status');
        busy.setAttribute('aria-label', '正在工作');
        label.append(' ', busy);
      }
      const when = document.createElement('span');
      when.className = 'flat-note';
      when.textContent = timeAgo(message.created_at || message.created);
      who.append(label, when);
      // 全文一直都在 DOM 里：长了只是**收起来**（看不清就点开），不是截断。
      const full = String(message.body || '').trim();
      const body = document.createElement('div');
      body.className = 'flat-assistant-text is-collapsible';
      const text = document.createElement('p');
      text.className = 'flat-assistant-body';
      text.textContent = full;
      body.append(text);
      const key = String(message.message_id || message.created_seq || '');
      const long = full.length > 140 || full.indexOf('\n') >= 0;
      if (long) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'flat-assistant-expand';
        const open = expandedMessages.has(key);
        toggle.textContent = open ? '收起' : '展开全文';
        toggle.setAttribute('aria-expanded', String(open));
        toggle.addEventListener('click', () => {
          if (expandedMessages.has(key)) expandedMessages.delete(key);
          else expandedMessages.add(key);
          render();
        });
        body.classList.toggle('is-open', open);
        body.append(toggle);
      }
      item.append(who, body);
      thread.append(item);
    }
    ask.append(thread);

    const presets = document.createElement('div');
    presets.className = 'flat-assistant-presets';
    for (const question of ['现在进度怎么样？', '有哪些任务还没人领？', '最近失败的活卡在哪一步？']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = question;
      button.dataset.act = 'assistant-preset';
      button.dataset.question = question;
      presets.append(button);
    }
    ask.append(presets);
    const form = document.createElement('div');
    form.className = 'flat-assistant-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'flatAssistantQuestion';
    input.className = 'flat-assistant-input';
    input.setAttribute('data-draft', 'assistant-question');
    input.placeholder = '问一句…（它记得这次谈话）';
    input.setAttribute('aria-label', '问平台助手');
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'primary';
    send.dataset.act = 'assistant-send';
    send.textContent = '发送';
    form.append(input, send);
    ask.append(form);
    if (state.assistantError) {
      const failure = document.createElement('p');
      failure.className = 'flat-assistant-error';
      failure.textContent = state.assistantError;
      ask.append(failure);
    }
    const note = document.createElement('p');
    note.className = 'flat-note';
    note.textContent = '提问以定向私聊发给后台助手；它只读不改，回答里会写明依据。';
    ask.append(note);
    panel.append(ask);

    return panel;
  }

  /** 这条私聊里的对话（我问的 + 它答的），按时间排。 */
  function assistantThread() {
    return (state.messages || [])
      .filter((message) => {
        const refs = Array.isArray(message.refs) ? message.refs : [];
        if (!refs.includes(DIRECT_REF)) return false;
        // 只算**与助手之间**的那条线：发给我的（收件人是助手）或它回我的。
        // 管理员的定向私聊是另一条线，混进来就成了串台。
        const toAssistant = messageRecipients(message).includes(ASSISTANT_ID);
        const fromAssistant = String(message.sender_id || '') === ASSISTANT_ID;
        return toAssistant || fromAssistant;
      })
      .sort((a, b) => Number(a.created_seq || 0) - Number(b.created_seq || 0));
  }

  /** 助手发来的定向消息（它回的是私聊，所以只有这一条线程）。 */
  function assistantAnswers() {
    return (state.messages || []).filter(
      (message) => String(message.sender_id || '') === ASSISTANT_ID,
    );
  }

  /** 左栏那一行的状态：它最近一次回答是什么时候。 */
  function assistantStatusText() {
    const answers = assistantAnswers();
    if (!answers.length) return '随时能问';
    return `最近回答 · ${timeAgo(answers[answers.length - 1].created_at || answers[answers.length - 1].created)}`;
  }

  /** 问一句：定向私聊发给后台助手主体。 */
  async function askAssistant(question) {
    const text = String(question || '').trim();
    if (!text) return;
    state.assistantScrollBottom = true;
    state.assistantError = '';
    try {
      await api('/messages', { body: text, mentions: [ASSISTANT_ID], direct: true });
    } catch (error) {
      // 问不出去就说出来：静默失败会让人以为助手不理人。
      state.assistantError = `这句话没能送出去：${String(error.message || error)}`;
      render();
      return;
    }
    await refresh();
  }

  /** 中间那一栏：按选中的会话给内容。 */
  function conversationPane(filtered, pager) {
    const pane = document.createElement('section');
    pane.className = 'flat-main';
    if (state.view.kind === 'group') {
      pane.append(chat());
      return pane;
    }
    if (state.view.kind === 'assistant') {
      pane.append(assistantPane());
      return pane;
    }
    if (state.view.kind === 'window') {
      pane.append(windowPane(state.view.id));
      return pane;
    }
    if (state.view.kind === 'alerts') {
      pane.append(alertsPane());
      return pane;
    }
    if (state.view.kind === 'model-test') {
      pane.append(modelTestPane());
      return pane;
    }
    // 项目任务：选中一条活就看详情，没选就看任务表。
    if (state.selected) {
      pane.append(detail());
      return pane;
    }
    pane.append(taskTable(filtered, pager));
    return pane;
  }

    // 档位的中文说法（界面上到处都要用，别处写一遍就散了一地）。
  const TIER_WORDS = {
    free: '免费',
    metered: '付费',
    reserve: '兜底',
    user: '自有 Key',
  };

  const tierWord = (tier) => TIER_WORDS[String(tier || '')] || String(tier || '未知');

  // 上次探到的清单放在浏览器里：刷新页面、关掉再开，都还记得上一次是什么样。
  const POOL_SNAPSHOT_KEY = 'agent-office.pool-models.v1';

  function poolSnapshot() {
    try {
      const raw = window.localStorage.getItem(POOL_SNAPSHOT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function savePoolSnapshot(pool) {
    try {
      window.localStorage.setItem(
        POOL_SNAPSHOT_KEY,
        JSON.stringify({
          at: Date.now(),
          models: ((pool && pool.models) || []).map((item) => ({
            id: String(item.id),
            tier: String(item.tier || ''),
            label: poolModelLabel(item).label,
          })),
          rosters: (pool && pool.rosters) || {},
        }),
      );
    } catch {
      // 存不下就算了：探针照样能报，只是没法跟「上次」比。
    }
  }

  /**
   * 这次的清单与上次的比：**多了什么**、**谁换了档**、**CLI 还能用但没人定档的**。
   *
   * 档位会变 —— 某个免费额度改成收费，只改一行配置。所以「免费」不是永久的，
   * 得有个探针能重新读一遍，再把变化说出来。
   */
  function comparePool(pool) {
    const list = (pool && pool.models) || [];
    const snapshot = poolSnapshot();
    const before = (snapshot && snapshot.models) || [];
    const added = list
      .filter((item) => !before.some((old) => old.id === String(item.id)))
      .map((item) => ({
        id: String(item.id),
        label: poolModelLabel(item).label,
        tier: String(item.tier || ''),
      }));
    const retyped = list
      .map((item) => {
        const old = before.find((entry) => entry.id === String(item.id));
        if (!old || old.tier === String(item.tier || '')) return null;
        return {
          id: String(item.id),
          label: poolModelLabel(item).label,
          before: tierWord(old.tier),
          after: tierWord(item.tier),
        };
      })
      .filter(Boolean);
    // CLI 自己的名册里有、池子里没有的：CLI 还能跑它，但**没人说它免费还是收费**
    // —— 平台不猜，所以不给用；但人要看得见它存在。
    const undeclared = [];
    const rosters = (pool && pool.rosters) || {};
    for (const [cli, names] of Object.entries(rosters)) {
      for (const name of names || []) {
        const id = `${cli}/${String(name).split('/').pop()}`;
        if (!list.some((item) => String(item.id) === id)) {
          undeclared.push({ cli, name: String(name), id });
        }
      }
    }
    // 名册本身也变了（CLI 新增了模型）：上一次探到时没有它。
    const previousRosters = (snapshot && snapshot.rosters) || {};
    const newRosterEntries = [];
    for (const [cli, names] of Object.entries(rosters)) {
      const known = previousRosters[cli] || [];
      for (const name of names || []) {
        if (!known.includes(name)) newRosterEntries.push({ cli, name: String(name) });
      }
    }
    return {
      added,
      retyped,
      undeclared,
      newRosterEntries,
      first: before.length === 0,
      total: list.length,
      at: Date.now(),
    };
  }

  /** 探针的结果怎么说给人听：多了什么、谁换了档、正用着的那个变了没有。 */
  function poolProbeNote(harnessId) {
    const probe = state.poolProbe;
    if (!probe) return '';
    // 长名单压短：八十个模型名摆出来没有人看得下去 —— 说清有几个、举几个例子。
    const cap = (names, limit = 5) =>
      names.length > limit ? `${names.slice(0, limit).join('、')}…还有 ${names.length - limit} 个` : names.join('、');
    const bits = [];
    if (probe.first) {
      bits.push(`首次探测到 ${probe.total} 个模型`);
    } else if (!probe.added.length && !probe.retyped.length) {
      bits.push('与上次探测结果一致');
    } else {
      if (probe.added.length) {
        bits.push(`新增 ${probe.added.length} 个：${cap(probe.added.map((item) => item.label))}`);
      }
      if (probe.retyped.length) {
        bits.push(
          `${probe.retyped.length} 个档位变更：${cap(
            probe.retyped.map((item) => `${item.label}（${item.before} → ${item.after}）`),
          )}`,
        );
      }
    }
    if (probe.newRosterEntries && probe.newRosterEntries.length && !probe.first) {
      bits.push(
        `各家 CLI 新增：${cap(probe.newRosterEntries.map((item) => `${item.cli} 的 ${item.name}`))}`,
      );
    }
    if (probe.undeclared && probe.undeclared.length) {
      bits.push(
        `另有 ${probe.undeclared.length} 个模型 CLI 声明可用但平台未标注档位（免费或收费尚无人声明）：${cap(
          probe.undeclared.map((item) => `${item.cli} 的 ${item.name}`),
        )}`,
      );
    }
    const info = (state.availability || []).find((item) => item.harness_id === harnessId);
    const chosen = info && info.model_id ? String(info.model_id) : '';
    const changed = probe.retyped.find((item) => item.id === chosen);
    if (changed) {
      bits.push(
        `该窗口正在使用「${changed.label}」${
          changed.after === '付费' ? '现按量计费' : '档位已变更'
        } —— 平台将停止使用，需重新确认授权。`,
      );
    }
    return bits.join('；');
  }

  /**
   * 重新探一遍池子：平台清掉发现缓存重读一遍，回来再与上次的清单比。
   *
   * 探一次要问二十几个上游，所以**只有人点了才探**；平时 15 秒的自动刷新
   * 读的是缓存。
   */
  async function probePool() {
    const fresh = await api('/pool/probe', {}).catch(() => null);
    if (!fresh) {
      state.error = '重新探测失败：平台未返回结果。';
      render();
      return;
    }
    state.pool = fresh;
    state.poolAt = Date.now();
    state.poolProbe = comparePool(fresh);
    savePoolSnapshot(fresh);
    state.error = null;
    render();
  }

  /** 收下平台回的额度池清单（定档、改档、撤档、重探都会回一份新的）。 */
  function applyPool(pool) {
    if (!pool) return;
    state.pool = pool;
    state.poolAt = Date.now();
    state.poolProbe = comparePool(pool);
    savePoolSnapshot(pool);
  }

  /** 这个窗口此刻选的是哪个额度池模型（不是池子模型就返回空串）。 */
  function currentPoolModelOf(harnessId) {
    const info = (state.availability || []).find((item) => item.harness_id === harnessId);
    if (!info || String(info.model_mode || '') !== 'pool') return '';
    return String(info.model_id || '');
  }

  /** 展开/收起某一行的改档按钮。 */
  function editTier(button) {
    state.tierEdit = String(button.dataset.modelId || '') || null;
    render();
  }

  /**
   * 改档：同一条声明会被覆盖，所以再声明一次就是改档。
   *
   * 改的若是**这个窗口正在用的模型**，平台对"能不能花"的判断也跟着变：把一条
   * 正在用的模型改成收费，却留着窗口继续用，就等于让它按量计费而没人点过头。
   * 所以那一档切换时先退回窗口自带模型，并说明为什么。
   */
  async function retierModel(button) {
    const harnessId = String(button.dataset.harness || '');
    const cli = String(button.dataset.cli || '');
    const model = String(button.dataset.model || '');
    const tier = String(button.dataset.tier || '');
    const modelId = `${cli}/${String(model).split('/').pop()}`;
    button.disabled = true;
    try {
      const result = await api('/pool/declaration', {cli, model, tier});
      if (!result || !result.pool) throw new Error('平台没有回新的额度池清单');
      applyPool(result.pool);
      state.tierEdit = null;
      if (currentPoolModelOf(harnessId) === modelId) {
        if (tier === 'metered') {
          await applyModelChoice({harnessId, mode: 'cli', modelId: '', paidConsent: false});
          state.modelNote = `${modelId} 已按收费定档。这个窗口原本在用它，先切回窗口自带模型 —— 按量计费要你点头才花。`;
        } else {
          state.modelNote = `${modelId} 已按免费定档，这个窗口继续用它。`;
        }
      } else {
        state.modelNote = `${modelId} 已按${tier === 'metered' ? '收费' : '免费'}定档。`;
      }
      render();
    } catch (error) {
      button.disabled = false;
      state.error = `改档失败：${String((error && error.message) || error)}`;
      render();
    }
  }

  /**
   * 非 CLI 上游改档：`claude-provider`、`opencode:1`、`minimax` 这些写在各家 CLI
   * 自己配置里的额度，档位本来是代码里的默认值。这里把人那一句话写成覆盖。
   *
   * 与 CLI 那几家一样：改的若是**这个窗口正在用的模型**且改成收费，先切回窗口
   * 自带模型 —— 按量计费要人点头才花。
   */
  async function retierUpstream(button) {
    const harnessId = String(button.dataset.harness || '');
    const name = String(button.dataset.upstream || '');
    const tier = String(button.dataset.tier || '');
    if (!name || !tier) return;
    button.disabled = true;
    try {
      const result = await api('/pool/upstream-tier', {name, tier});
      if (!result || !result.pool) throw new Error('平台没有回新的额度池清单');
      applyPool(result.pool);
      state.tierEdit = null;
      const usesIt = (state.pool.models || []).some(
        (item) => String(item.upstream) === name && String(item.id) === currentPoolModelOf(harnessId),
      );
      if (usesIt && tier === 'metered') {
        await applyModelChoice({harnessId, mode: 'cli', modelId: '', paidConsent: false});
        state.modelNote = `${name} 已按收费定档。这个窗口原本在用它，先切回窗口自带模型 —— 按量计费要你点头才花。`;
      } else {
        state.modelNote = `${name} 已按${TIER_WORDS[tier] || tier}定档。`;
      }
      render();
    } catch (error) {
      button.disabled = false;
      state.error = `改档失败：${String((error && error.message) || error)}`;
      render();
    }
  }

  /** 撤掉非 CLI 上游的档位：回到代码默认。 */
  async function withdrawUpstream(button) {
    const name = String(button.dataset.upstream || '');
    if (!name) return;
    button.disabled = true;
    try {
      const result = await api('/pool/upstream-tier/withdraw', {name});
      if (!result || !result.pool) throw new Error('平台没有回新的额度池清单');
      applyPool(result.pool);
      state.tierEdit = null;
      state.modelNote = result.withdrawn
        ? `已撤掉 ${name} 的档位，它回到原来那一档。`
        : `${name} 没有可撤的覆盖 —— 它现在用的就是原来那一档。`;
      render();
    } catch (error) {
      button.disabled = false;
      state.error = `撤档失败：${String((error && error.message) || error)}`;
      render();
    }
  }

  /** 撤档：撤掉**人写的那条**声明，模型回到「没定档」。 */
  async function withdrawModel(button) {
    const harnessId = String(button.dataset.harness || '');
    const cli = String(button.dataset.cli || '');
    const model = String(button.dataset.model || '');
    const modelId = `${cli}/${String(model).split('/').pop()}`;
    button.disabled = true;
    try {
      const result = await api('/pool/declaration/withdraw', {cli, model});
      if (!result || !result.pool) throw new Error('平台没有回新的额度池清单');
      applyPool(result.pool);
      state.tierEdit = null;
      if (!result.withdrawn) {
        state.modelNote = `${modelId} 没有可撤的声明 —— 它用的是内置档位。`;
      } else if (currentPoolModelOf(harnessId) === modelId) {
        await applyModelChoice({harnessId, mode: 'cli', modelId: '', paidConsent: false});
        state.modelNote = `已撤掉 ${modelId} 的档位。这个窗口原本在用它，已切回窗口自带模型。`;
      } else {
        state.modelNote = `已撤掉 ${modelId} 的档位，它回到「没定档」。`;
      }
      render();
    } catch (error) {
      button.disabled = false;
      state.error = `撤档失败：${String((error && error.message) || error)}`;
      render();
    }
  }

  /**
   * 中途把一个窗口加进这个项目：**先落平台成员表，再通知管理员**。
   *
   * 成员关系是平台事实（刷新/换浏览器还在）；通知只是让管理员知道，并把**还没人领
   * 的活**改派给它（已经在跑的活不换人 —— 换人是人按条决定的）。持久化失败就不
   * 发通知、不动本地；通知失败不回滚成员，但把原因如实摆出来。
   * 返回 `{ok, notified}` 给“再开一个窗口”的流程等待结果。
   */
  async function addMemberToProject(harnessId) {
    const id = String(harnessId || '').trim();
    if (!id) return { ok: false, notified: false };
    const adminId = adminIdentity();
    const name = harnessName(id) || id;
    state.memberNote = '';
    try {
      await api('/members', { harness_id: id });
    } catch (error) {
      state.error = `加入失败：成员关系没能保存：${String((error && error.message) || error)}`;
      render();
      return { ok: false, notified: false };
    }
    // 成员关系已经写进平台：立刻同步本地项目/向导与状态栏，不等下一轮刷新。
    syncStatusMembers(id, true);
    onAddMember?.(id);
    state.error = null;
    render();
    try {
      await api('/messages', {
        body: `${name} 中途加入了这个项目。`,
        mentions: adminId ? [adminId] : [],
        refs: [
          'add-member',
          `add-member-json:${id}`,
          ...(adminId ? ['to-admin'] : []),
        ],
      });
      const notified = Boolean(adminId);
      if (notified) {
        state.memberAdded = id;
        state.memberNote = `${name} 已加入项目，并已通知管理员。`;
      } else {
        state.memberNote = `${name} 已加入项目；当前没有管理员窗口可通知。`;
      }
      render();
      return { ok: true, notified };
    } catch (error) {
      state.error = `${name} 已加入项目，但没能通知管理员：${String((error && error.message) || error)}`;
      render();
      return { ok: true, notified: false };
    }
  }

  /**
   * 把一个窗口移出本项目：只删除成员关系，它做过的任务与历史保留。
   * 必须先通过平台接口落盘；失败时不动本地成员，并如实显示原因。
   */
  async function removeMemberFromProject(harnessId) {
    const id = String(harnessId || '').trim();
    if (!id) return false;
    const name = harnessName(id) || id;
    state.memberNote = '';
    try {
      await apiDelete(`/members/${encodeURIComponent(id)}`);
    } catch (error) {
      state.error = `移出失败：${String((error && error.message) || error)}`;
      render();
      return false;
    }
    syncStatusMembers(id, false);
    onRemoveMember?.(id);
    if (state.memberAdded === id) state.memberAdded = '';
    state.error = null;
    state.memberNote = `${name} 已移出项目；已有任务与历史保留。`;
    render();
    return true;
  }

  /** 收费模型要人点头：问一次，答了才算。 */
  const paidModelDialog = buildPanelDialog('flatPaidModel', '确认使用收费模型');

  function askPaidConsent(label) {
    return new Promise((resolve) => {
      paidModelDialog.querySelector('h2').textContent = '该模型按量计费';
      paidModelDialog.querySelector('.flat-note').textContent =
        `「${label}」按调用次数计费。使用需你确认 —— 否则继续使用该窗口自带的模型。`;
      const list = paidModelDialog.querySelector('.flat-dialog-list');
      list.innerHTML = `<p class="flat-brief-action">
          <button type="button" data-paid="yes">确认使用（知晓计费）</button>
          <button type="button" data-paid="no">不用</button>
        </p>`;
      const onClick = (event) => {
        const yes = event.target.closest('[data-paid="yes"]');
        const no = event.target.closest('[data-paid="no"]');
        if (!yes && !no) return;
        paidModelDialog.removeEventListener('click', onClick);
        paidModelDialog.close();
        resolve(Boolean(yes));
      };
      paidModelDialog.addEventListener('click', onClick);
      paidModelDialog.showModal();
    });
  }

/**
   * 额度池里一个模型怎么念给人听。
   *
   * 池子里的模型 id 是给机器看的（`opencode-cli/opencode/beam-free`），人要的是
   * 「**哪家的什么模型**」—— 所以从额度名（`upstream`，形如 `qoder:Qwen3.8-Flash`）
   * 里切出那家 harness，剩下的就是它内部模型的名字。
   */
  function poolModelLabel(entry) {
    const id = String((entry && entry.id) || '');
    const owner = String((entry && (entry.upstream || entry.owned_by)) || '');
    const head = owner.split(':')[0] || owner;
    const prefixed = head && id.toLowerCase().startsWith(`${head.toLowerCase()}/`);
    const model = prefixed ? id.slice(head.length + 1) : id;
    // 「谁家的 · 哪个模型」：属主与模型之间用间隔号，不写成"X 的 Y"——
    // 中文里"claude-provider 的 xxx"读起来像半句没说完的话。
    if (String((entry && entry.tier) || '') === 'user') {
      return {harness: '自有 Key', model, label: `自有 Key · ${model}`};
    }
    return {harness: head, model, label: head ? `${head} · ${model}` : model};
  }

  // 额度池的档位，按人看的顺序：先不花钱的，再花钱的，最后是兜底与自己掏钱的。
  const POOL_TIER_GROUPS = [
    {
      tier: 'free',
      title: '免费额度',
      mark: '免费',
      hint: '不产生额外费用：使用各家 CLI 自带的免费额度。',
    },
    {
      tier: 'metered',
      title: '付费额度',
      mark: '付费',
      hint: '按量计费：按调用次数计费 —— 需你确认后方可使用。',
    },
    {
      tier: 'reserve',
      title: '兜底额度',
      mark: '兜底',
      hint: '订阅额度：平台不会自行使用，需你点名后才会启用。',
    },
    {
      tier: 'user',
      title: '自有 Key',
      mark: '你的 key',
      hint: '自有 API Key：平台不会自行使用，需你先确认授权。',
    },
  ];

  /**
   * 这个窗口用哪个模型 —— **能选，选了平台照办**。
   *
   * 两个来源：**自带**（这个窗口自己的 CLI 配置里那个）与**额度池**（池子里的某个
   * 模型，写清楚是哪家的什么模型、属于哪一档额度）。选完存进平台的登记，下一轮
   * 这个窗口干活时平台就按它安排 —— 不是列出来给人看而已。
   */
  function modelChoiceBlock(harnessId) {
    const info = (state.availability || []).find((item) => item.harness_id === harnessId) || null;
    // 人刚刚挑的（还没保存）优先；没有就显示平台上登记着的那个。
    const pick = state.modelPicks[harnessId] || null;
    const mode = pick ? pick.mode : info ? String(info.model_mode || 'cli') : 'cli';
    const modelId = pick ? pick.modelId : info ? String(info.model_id || '') : '';
    const models = (state.pool && state.pool.models) || [];
    const rosters = (state.pool && state.pool.rosters) || {};
    const section = document.createElement('section');
    section.className = 'flat-spec flat-model';
    section.dataset.harness = harnessId;
    const cliRow = `<label class="flat-model-row"><input type="radio" name="flatModelMode" value="cli" ${
      mode === 'pool' ? '' : 'checked'
    }>
        <span>窗口自带模型</span><span class="flat-model-hint">这个窗口自己的配置${
          info && info.model ? `（${escape(info.model)}）` : ''
        }</span></label>`;
    // 按**额度属主**分组：谁家的额度、谁家的模型 —— 摊平成一长串谁都看不清。
    const groups = new Map();
    const groupOf = (key) => {
      if (!groups.has(key)) groups.set(key, { key, models: [], undeclared: [] });
      return groups.get(key);
    };
    for (const item of models) {
      const owner = String(item.upstream || item.owned_by || '');
      const key = owner.split(':')[0] || owner;
      groupOf(key).models.push(item);
    }
    for (const [cli, names] of Object.entries(rosters)) {
      const group = groupOf(cli);
      for (const name of names || []) {
        const id = `${cli}/${String(name).split('/').pop()}`;
        if (models.some((item) => String(item.id) === id)) continue;
        group.undeclared.push({ id, name: String(name) });
      }
    }
    const declaredKeys = new Set(
      ((state.pool && state.pool.declarations) || []).map(
        (entry) => `${entry.cli}/${String(entry.model).split('/').pop()}`,
      ),
    );
    // 人给**非 CLI 上游**写过档位的那些（`claude-provider`、`opencode:1`…）：
    // 他们的默认档位在代码里，所以只有这份清单能说明这一行可以撤。
    const upstreamTiers = new Set(
      ((state.pool && state.pool.upstream_tiers) || []).map((entry) => String(entry.name || '')),
    );
    const groupHtml = [...groups.values()]
      .map((group) => {
        const rows = [];
        const cliGroup = Object.prototype.hasOwnProperty.call(rosters, group.key);
        for (const item of group.models) {
          const label = poolModelLabel(item);
          const tier = String(item.tier || '');
          const mark = POOL_TIER_GROUPS.find((entry) => entry.tier === tier);
          const id = String(item.id);
          // 声明的写法是 CLI 自己那种（`opencode/beam-free`），不是短名。
          const cliModel = String(item.upstream || '').includes(':')
            ? String(item.upstream).split(':').slice(1).join(':')
            : String(item.model || label.model);
          // 上游的名字就是它自己的身份（`opencode:1` 与 `opencode:local` 同属一组，
          // 但要各改各的档，所以按行取，不按组取）。
          const upstreamName = String(item.upstream || '');
          // 用户自己的 key 那一档不是"价格"，是"这笔钱是用户的"，不给改。
          const editable = tier !== 'user';
          const editing = editable && state.tierEdit === id;
          const editor = editing
            ? cliGroup
              ? `<span class="flat-model-edit">
                 <button type="button" data-act="retier-model" data-harness="${escape(harnessId)}" data-cli="${escape(group.key)}" data-model="${escape(cliModel)}" data-tier="free">按免费</button>
                 <button type="button" data-act="retier-model" data-harness="${escape(harnessId)}" data-cli="${escape(group.key)}" data-model="${escape(cliModel)}" data-tier="metered">按收费</button>
                 ${
                   declaredKeys.has(id)
                     ? `<button type="button" data-act="withdraw-model" data-harness="${escape(harnessId)}" data-cli="${escape(group.key)}" data-model="${escape(cliModel)}">撤档</button>`
                     : '<span class="flat-model-hint">内置档位，撤不了</span>'
                 }
                 <button type="button" data-act="edit-tier" data-model-id="">收起</button>
               </span>`
              : `<span class="flat-model-edit">
                 <button type="button" data-act="retier-upstream" data-harness="${escape(harnessId)}" data-upstream="${escape(upstreamName)}" data-tier="free">按免费</button>
                 <button type="button" data-act="retier-upstream" data-harness="${escape(harnessId)}" data-upstream="${escape(upstreamName)}" data-tier="metered">按收费</button>
                 <button type="button" data-act="retier-upstream" data-harness="${escape(harnessId)}" data-upstream="${escape(upstreamName)}" data-tier="reserve">按兜底</button>
                 ${
                   upstreamTiers.has(upstreamName)
                     ? `<button type="button" data-act="withdraw-upstream" data-harness="${escape(harnessId)}" data-upstream="${escape(upstreamName)}">撤档</button>`
                     : '<span class="flat-model-hint">代码默认档位，撤不了</span>'
                 }
                 <button type="button" data-act="edit-tier" data-model-id="">收起</button>
               </span>`
            : editable
              ? `<span class="flat-model-edit"><button type="button" data-act="edit-tier" data-model-id="${escape(id)}">改档</button></span>`
              : '';
          rows.push(
            `<label class="flat-model-row"><input type="radio" name="flatModelMode" value="pool" data-model-id="${escape(id)}" ${
              modelId === id ? 'checked' : ''
            }>
              <span>${escape(label.model)}</span><em class="flat-model-mark is-${escape(tier)}">${escape(
                mark ? mark.mark : '未知',
              )}</em>${editor}</label>`,
          );
        }
        for (const entry of group.undeclared) {
          // CLI 自己说它能用，但**没人说它免费还是收费** —— 平台不猜。
          //
          // 以前这里只有「标成免费 / 标成收费」两个按钮：定完档，这个模型仍然
          // 不在本窗口的选项里，得再回来点一次单选、再按一次保存。于是五十多个
          // 模型"看得见、选不了"。现在两个按钮就是人的那句话本身：按免费/按收费
          // **用它** —— 定档、选中、保存一次做完。
          rows.push(
            `<p class="flat-model-row is-undeclared"><span>${escape(entry.name)}</span>
              <em class="flat-model-mark is-unknown">没定档</em>
              <button type="button" data-act="use-undeclared" data-harness="${escape(harnessId)}" data-cli="${escape(group.key)}" data-model="${escape(entry.name)}" data-tier="free">按免费用它</button>
              <button type="button" data-act="use-undeclared" data-harness="${escape(harnessId)}" data-cli="${escape(group.key)}" data-model="${escape(entry.name)}" data-tier="metered">按收费用它</button>
            </p>`,
          );
        }
        const label = group.key === 'user' ? '自有 Key' : group.key;
        const summary = `${label}（${group.models.length} 个可用${
          group.undeclared.length ? ` · ${group.undeclared.length} 个没定档，定一下就能用` : ''
        }）`;
        return `<details class="flat-model-owner" data-fold="model-${escape(group.key)}"${
          state.openFolds.has(`model-${group.key}`) ? ' open' : ''
        }>
          <summary>${escape(summary)}</summary>
          ${rows.join('')}
        </details>`;
      })
      .join('');
    const undeclaredTotal = [...groups.values()].reduce((sum, group) => sum + group.undeclared.length, 0);
    // 池子还没读到的时候别报「0 家」—— 那不是「池子是空的」，是「还在读」。
    const poolPending = !state.pool;
    const picked = models.find((item) => String(item.id) === modelId);
    const current =
      mode === 'pool'
        ? `额度池：${picked ? poolModelLabel(picked).label : modelId || '（所选模型已不在额度池中）'}`
        : `窗口自带模型${info && info.model ? `（${info.model}）` : ''}`;
    const probe = poolProbeNote(harnessId);
    section.innerHTML = `<h3>该窗口使用的模型</h3>
      <p class="flat-note">当前使用：${escape(current)}</p>
      ${cliRow}
      <details class="flat-model-list" data-fold="model-list"${
        state.openFolds.has('model-list') ? ' open' : ''
      }>
        <summary>${
          poolPending
            ? '额度池中的模型（正在读取…）'
            : `额度池里的模型（${groups.size} 家 · ${models.length} 个可用${
                undeclaredTotal ? ` · ${undeclaredTotal} 个还没定档` : ''
              }）`
        }</summary>
        <p class="flat-model-hint">按额度归属分组：各家的额度与模型。每档档位由额度方自行声明 —— 免费额度也可能改为收费；点「重新探一遍」重新读取，有变化会提示。</p>
        ${groupHtml}
      </details>
      <p class="flat-model-actions">
        <button type="button" data-act="save-model-choice" data-harness="${escape(harnessId)}">保存</button>
        <button type="button" data-act="probe-pool">重新探一遍</button>
        <button type="button" data-act="add-own-model">接入自己的模型</button>
        ${probe ? `<span class="flat-model-probe">${escape(probe)}</span>` : ''}
      </p>
      ${
        state.modelNote
          ? `<div class="flat-note-row">${escape(state.modelNote)}
              <button type="button" data-act="dismiss-model-note">知道了</button>
            </div>`
          : ''
      }`;
    return section;
  }

  /**
   * 把「这个窗口用哪个模型」存到平台，然后读回来重画。
   *
   * 保存失败要说清楚是哪一步没成 —— 人以为已经换了模型，下一轮却在用旧的，
   * 那比报错更糟。
   */
  /** 把「这个窗口用哪个模型」发到平台，并把可用性读回来。 */
  async function applyModelChoice({harnessId, mode, modelId, paidConsent}) {
    await api('/model-selection', {
      harness_id: harnessId,
      model_mode: mode,
      model_id: modelId,
      paid_consent: Boolean(paidConsent),
    });
    const availability = await api('/availability').catch(() => null);
    if (availability && Array.isArray(availability.availability)) {
      state.availability = availability.availability;
    }
    // 存上了：接下来显示的是平台登记里的那个，不再是「刚刚挑的」。
    delete state.modelPicks[harnessId];
    state.error = null;
    render();
  }

  /**
   * 「接入自己的模型」：把自己的 provider 地址与 key 填进去，登记后这个模型
   * 就能**指给任何窗口**用 —— 平台替窗口转发，窗口自己的 CLI 不必连得到那个
   * provider（这正是「塞给其他 harness 用」的意思）。
   */
  function openOwnModelForm() {
    const form = document.querySelector('.flat-userkeys-form');
    if (!form) {
      state.error = '这一页没有「你自己的 key」表单，请到额度池那一片登记';
      render();
      return;
    }
    form.scrollIntoView({behavior: 'smooth', block: 'center'});
    const first = form.querySelector('[data-userkey-label]');
    if (first) first.focus();
  }

  async function saveModelChoice(button) {
    const harnessId = String(button.dataset.harness || '');
    const pane = button.closest('.flat-model');
    const picked = pane ? pane.querySelector('input[name="flatModelMode"]:checked') : null;
    const mode = picked && picked.value === 'pool' ? 'pool' : 'cli';
    const modelId = mode === 'pool' ? String((picked && picked.dataset.modelId) || '') : '';
    const entry = ((state.pool && state.pool.models) || []).find(
      (item) => String(item.id) === modelId,
    );
    const tier = entry ? String(entry.tier || '') : '';
    // 按量计费的先问一句：人没点头就不发（服务端还会再拒一次，两道闸门）。
    if (tier === 'metered') {
      const yes = await askPaidConsent(poolModelLabel(entry).label);
      if (!yes) return;
    }
    button.disabled = true;
    try {
      await applyModelChoice({harnessId, mode, modelId, paidConsent: tier === 'metered'});
    } catch (error) {
      button.disabled = false;
      state.error = `模型选择未能保存：${String((error && error.message) || error)}`;
      render();
    }
  }

  /**
   * 用一个**还没定档**的模型：先按人点的那个按钮定档，再当成本窗口的选择存下去。
   *
   * 为什么合成一步：模型不在池子的可路由清单里时，选了也不会真走池子 —— 平台会
   * 直接退回窗口自带的模型，人却以为换成了。以前"定档"和"选用"是两个不相干的
   * 按钮，五十多个模型因此看得见、选不了。现在点「按免费用它 / 按收费用它」就是
   * 人对档位的那一句话：定档、选中、保存一起完成。
   */
  async function useUndeclaredModel(button) {
    const harnessId = String(button.dataset.harness || '');
    const cli = String(button.dataset.cli || '');
    const model = String(button.dataset.model || '');
    const tier = String(button.dataset.tier || '');
    if (!harnessId || !cli || !model || !tier) return;
    const modelId = `${cli}/${String(model).split('/').pop()}`;
    const label = tier === 'metered' ? '按收费用它' : '按免费用它';
    button.disabled = true;
    button.textContent = '正在设置…';
    try {
      const declared = await api('/pool/declaration', {cli, model, tier});
      if (!declared || !declared.pool) throw new Error('平台没有回新的额度池清单');
      state.pool = declared.pool;
      state.poolAt = Date.now();
      state.poolProbe = comparePool(declared.pool);
      savePoolSnapshot(declared.pool);
      const entry = (state.pool.models || []).find((item) => String(item.id) === modelId);
      if (!entry) throw new Error(`定档之后额度池里仍然没有 ${modelId}`);
      // 人已经按了"按收费用它"——那一句就是收费的点头；免费的不必再问。
      await applyModelChoice({
        harnessId,
        mode: 'pool',
        modelId,
        paidConsent: String(entry.tier || '') === 'metered',
      });
    } catch (error) {
      button.disabled = false;
      button.textContent = label;
      state.error = `这个模型没能用上：${String((error && error.message) || error)}`;
      render();
    }
  }

/**
   * 「模型用不了」的迹象。
   *
   * 限流、额度用尽、通道连不上、认证被拒、服务端 5xx、超时 —— 这几类换个模型
   * 就能继续。产物不合规、输出不是 JSON 那类**不在此列**：换模型也不解决，
   * 混进来只会让人以后无视这个弹窗。
   */
  const MODEL_TROUBLE = /rate[\s_-]?limit|too many requests|\b429\b|quota|insufficient|额度用尽|额度用完|余额不足|connection[\s_-]?refused|connection[\s_-]?reset|econnrefused|stream disconnected|failed to connect|no route to host|error sending request|provider\.transport|unauthorized|invalid[\s_-]?api[\s_-]?key|\b401\b|\b50[0234]\b|service unavailable|timed?[\s_-]?out|模型用不了|ChannelUnavailable/i;

  /** 记下"这个窗口这次的这件事我处理过了"，免得弹窗一直弹。 */
  const TROUBLE_DISMISSED_KEY = 'agent-office.model-trouble-dismissed.v1';

  function dismissedTroubles() {
    try {
      const raw = localStorage.getItem(TROUBLE_DISMISSED_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(list) ? list.map(String) : []);
    } catch {
      return new Set();
    }
  }

  function rememberTroubleDismissed(signature) {
    if (!signature) return;
    const set = dismissedTroubles();
    set.add(signature);
    try {
      localStorage.setItem(TROUBLE_DISMISSED_KEY, JSON.stringify([...set].slice(-80)));
    } catch {
      // 存不下就只是会再弹一次，不影响正事。
    }
  }

  /**
   * 哪些窗口的模型现在用不了了。
   *
   * 两个来源，都是平台上**已经记着**的事实：
   *   · 成员：它那条活被放回队列时写下的失败原因（平台自己补了一句"模型用不了：
   *     …"，带的是 CLI 说的那一句）；
   *   · 管理员与平台助手：它们在群里报的失败（原文里就有限流/连接的说法）。
   *
   * 成员的传阅意见之类的正文**不参与**判断：那里也常出现 429 这类字眼，那是
   * 在讨论，不是它自己的模型坏了。
   */
  function modelTroubleWindows() {
    const found = new Map();
    const adminId = adminIdentity();
    const note = (harnessId, why, when) => {
      const id = String(harnessId || '');
      if (!id) return;
      const existing = found.get(id);
      if (existing) {
        existing.count += 1;
        return;
      }
      found.set(id, { harnessId: id, why: String(why || ''), when: String(when || ''), count: 1 });
    };
    for (const task of state.tasks || []) {
      const raw = String(task.last_failure?.reason || '');
      if (!MODEL_TROUBLE.test(raw)) continue;
      // 模型坏掉的时候，这条活记在**最后持有它**的窗口上（合入后平台会清 owner）。
      const holders = holderIds(task);
      note(holders.now || holders.before, troubleReason(reasonText(raw)), task.last_failure?.at || '');
    }
    // 管理员与助手在群里报的失败：只看最近一小段，且只认它们自己发的。
    // 成员的消息不参与：传阅意见里讨论到「429」是在讨论额度，不是它自己的
    // 模型坏了 —— 成员那条由它自己的任务失败来说。
    const recent = (state.messages || []).slice(-40);
    for (const message of recent) {
      if (String(message.sender_type || '') !== 'harness') continue;
      const sender = String(message.sender_id || '');
      if (!sender) continue;
      // 只认管理员与平台助手：它们报的失败会带原始原因。
      const isAdminSender = Boolean(adminId) && sender === adminId;
      const isAssistantSender = sender === ASSISTANT_ID || /assistant/i.test(sender);
      if (!isAdminSender && !isAssistantSender) continue;
      // 判据读**原文**：`readableMessageBody` 默认只取第一行，而失败原因往往
      // 写在第二行之后（"这一条没有答上来。\n原因：… stream disconnected …"）——
      // 拿那句摘要去判，永远判不出模型坏了。展示才用人话。
      const body = String(message.body || '');
      if (!MODEL_TROUBLE.test(body)) continue;
      // 展示用尾巴那一截（见 troubleReason）：摘要只截 26 字，放在这一页上看不到成因。
      note(sender, troubleReason(body), message.created_at);
    }
    return [...found.values()];
  }

  /** 这次这件事的指纹：换一次失败就是新的一件事，处理过的不再打扰。 */
  function troubleSignature(entry) {
    return `${entry.harnessId}|${String(entry.why || '').slice(0, 60)}|${entry.when || ''}`;
  }

  /**
   * 一条消息/一句失败里"为什么用不了"的那一句。
   *
   * 取**尾巴**：成因往往写在后半段（"这一条没有答上来。原因：… connection refused"），
   * 从头截断只会剩下 "AdminHarnessE…"，等于没写。所以在"需要你处理"这一页上
   * 最多留 160 字、优先留后面那半。
   */
  function troubleReason(text) {
    const flat = String(text || '').replace(/\s+/g, ' ').trim();
    if (!flat) return '';
    // 原始失败常常是**半截 JSON**（`…ailed","error":{"message":"stream disconnected…"}`）：
    // 里面那句 message 才是"为什么用不了"，把机器结构整段摆给人看等于没说。
    const quoted = /"message"\s*:\s*"([^"]{4,300})"/.exec(flat);
    const base = quoted ? quoted[1] : flat;
    const marker = base.lastIndexOf('原因');
    const tail = marker >= 0 ? base.slice(marker) : base;
    return tail.length > 160 ? `…${tail.slice(-160)}` : tail;
  }

  /** 一个窗口的"换成哪个模型"：按额度属主分组，每条标出档位。 */
  function troublePicker(harnessId) {
    const models = (state.pool && state.pool.models) || [];
    const groups = new Map();
    for (const item of models) {
      const owner = String(item.upstream || item.owned_by || '');
      const key = owner.split(':')[0] || owner;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const options = [...groups.entries()]
      .map(([owner, items]) => {
        const rows = items
          .map((item) => {
            const label = poolModelLabel(item).label;
            const tier = String(item.tier || '');
            const mark = POOL_TIER_GROUPS.find((entry) => entry.tier === tier);
            return `<option value="${escape(item.id)}">${escape(label)} · ${escape(
              mark ? mark.mark : '未知档位',
            )}</option>`;
          })
          .join('');
        return `<optgroup label="${escape(owner === 'user' ? '你自己的 Key' : owner)}">${rows}</optgroup>`;
      })
      .join('');
    if (!options) {
      return '<p class="flat-empty">额度池里现在没有可选的模型（点「重新探一遍」看看）。</p>';
    }
    return `<select data-trouble-select="${escape(harnessId)}" aria-label="换成哪个模型">
        <option value="">选一个额度池里的模型…</option>${options}
      </select>`;
  }

  /**
   * 「需要你处理」这一页里的事。
   *
   * 现在只有一类：某个窗口的模型用不了了。以后要加别的（等不到人拍板的方案、
   * 成员一直在等的求助），在这里加一条就行 —— 左栏那个红点看的是这份清单，
   * 不是某一类，这样"还有事没处理"只有一个出处。
   */
  function attentionItems() {
    return openModelTroubles().map((entry) => ({
      kind: 'model-trouble',
      signature: troubleSignature(entry),
      harnessId: entry.harnessId,
      title: harnessName(entry.harnessId) || entry.harnessId,
      why: entry.why,
      count: entry.count,
      when: entry.when,
    }));
  }

  /**
   * 需要人处理的事有几件 —— 左栏那个红点只看这一句。
   *
   * 它随「处理掉」或「先不管」一起消失：两条路都记在
   * `agent-office.model-trouble-dismissed.v1` 里，所以红点不是"看过了就没了"，
   * 而是"这件事有结论了才没了"。
   */
  /**
   * 分配轮里**还没定人**的活：一轮一条，一条一块。
   *
   * 为什么也算「需要你处理」：这一轮开着，成员申请了，人没定 —— 就没有分配、
   * 没有邀请、没有人能开工。它和"模型坏了"是同一类东西：**卡在等我一句话**。
   */
  function allocationPending() {
    const rounds = (state.allocation && state.allocation.rounds) || [];
    const out = [];
    for (const round of rounds) {
      if (String(round.state || '') !== 'open') continue;
      const assigned = new Set(
        (round.assignments || []).map((item) => String(item.task_id || '')).filter(Boolean),
      );
      for (const task of round.tasks || []) {
        const taskId = String(task.task_id || '');
        if (!taskId || assigned.has(taskId)) continue;
        const applications = (round.applications || []).filter(
          (app) =>
            String(app.state || '') !== 'withdrawn' &&
            (app.task_ids || []).map(String).includes(taskId),
        );
        out.push({ round, task, applications });
      }
    }
    return out;
  }

  /**
   * 需要人处理的事有几件 —— 左栏那个红点只看这一句。
   *
   * 它随「处理掉」或「先不管」一起消失：两条路都记在
   * `agent-office.model-trouble-dismissed.v1` 里，所以红点不是"看过了就没了"，
   * 而是"这件事有结论了才没了"。分配轮的那几条不同：它们靠**真的裁决**消失
   * （定给人、或者写明为什么先不分配），没有"先不管"。
   */
  function projectCreationPending() {
    return state.projectRequests.rows.filter((row) => String(row.status || '') === 'pending');
  }

  function projectCreationRequestRow(row) {
    const status = String(row.status || '');
    const statusLabel = { pending: '待批准', approved: '已批准', rejected: '已拒绝' }[status] || status || '未知状态';
    const requestId = String(row.request_id || '');
    const requesterType = String(row.requested_by_type || '');
    const requesterKind = { human: '人', harness: 'Harness' }[requesterType] || requesterType;
    const canDecide = status === 'pending' && state.status?.operator_type === 'human';
    const busy = Boolean(state.projectRequests.busy);
    const fact = (label, value, className = '') => `<div class="${className}"><dt>${label}</dt><dd>${escape(String(value || '—'))}</dd></div>`;
    return `<article class="flat-project-request is-${escape(status || 'unknown')}" data-request-id="${escape(requestId)}">
      <header class="flat-project-request-head">
        <div><span class="flat-project-request-status">${escape(statusLabel)}</span><h4>${escape(String(row.project_name || row.project_id || '未命名项目'))}</h4></div>
        <time datetime="${escape(String(row.created_at || ''))}" title="created_at：${escape(String(row.created_at || '—'))}">${escape(timeOf(row.created_at))}</time>
      </header>
      <dl class="flat-project-request-facts">
        ${fact('申请人', `${String(row.requested_by_id || '—')}${requesterKind ? ` · ${requesterKind}` : ''}`)}
        ${fact('用途 purpose', row.purpose, 'is-wide')}
        ${fact('范围 scope', row.scope, 'is-wide')}
        ${fact('预期产出 expected_output', row.expected_output, 'is-wide')}
        ${fact('审批说明 decision_reason', row.decision_reason, 'is-wide')}
      </dl>
      ${row.original ? `<dl class="flat-project-request-original"><dt>原申请参数</dt><dd>${escape(String(row.original.project_id || '—'))} · ${escape(String(row.original.project_name || '—'))} / ${escape(String(row.original.group_id || '—'))} · ${escape(String(row.original.group_name || '—'))}</dd><dt>最终参数</dt><dd>${escape(String(row.project_id || '—'))} · ${escape(String(row.project_name || '—'))} / ${escape(String(row.group_id || '—'))} · ${escape(String(row.group_name || '—'))}</dd></dl>` : ''}
      ${status === 'approved' ? `<p class="flat-project-request-created"><b>创建结果</b> 已创建项目 <code>${escape(String(row.project_id || '—'))}</code> · 已创建主群 <code>${escape(String(row.group_id || '—'))}</code></p>` : ''}
      ${canDecide ? `<div class="flat-project-request-actions">
        <button type="button" data-act="open-approve-request" data-request="${escape(requestId)}" ${busy ? 'disabled' : ''}>批准创建</button>
        <button type="button" data-act="open-reject-request" data-request="${escape(requestId)}" ${busy ? 'disabled' : ''}>拒绝</button>
        ${busy ? '<span class="flat-note">正在提交审批…</span>' : ''}
      </div>` : ''}
    </article>`;
  }

  function projectCreationRequestsBlock() {
    const requests = state.projectRequests;
    const rows = requests.rows;
    const pending = projectCreationPending().length;
    const readState = requests.error
      ? `<div class="flat-project-request-error" data-project-requests-error role="alert">
          <span>读取失败：${escape(requests.error)}。${rows.length ? '以下保留上次成功读取的数据。' : '暂时无法确认有没有申请。'}</span>
          <button type="button" data-act="retry-project-requests" ${requests.loading ? 'disabled' : ''}>${requests.loading ? '正在重试…' : '重试'}</button>
        </div>`
      : '';
    const content = rows.length
      ? `<div class="flat-project-request-list" aria-label="项目创建申请列表">${rows.map(projectCreationRequestRow).join('')}</div>`
      : !requests.loaded
        ? '<p class="flat-empty" data-project-requests-loading>正在读取项目创建申请…</p>'
        : requests.error
          ? ''
          : `<p class="flat-empty" data-project-requests-empty>${state.source === 'demo' ? '本地样例不提供项目创建申请。' : '暂无项目创建申请。'}</p>`;
    return `<section class="flat-spec flat-alert flat-project-requests" data-project-requests aria-busy="${requests.loading ? 'true' : 'false'}">
      <header class="flat-project-requests-head">
        <div><h3>项目创建申请${pending ? ` · ${pending} 条待批准` : ''}</h3><p class="flat-note">申请只登记意图；人工批准后才创建项目与主群。${requests.loading && rows.length ? ' 正在刷新…' : ''}</p></div>
        <button type="button" data-act="refresh-project-requests" ${requests.loading ? 'disabled' : ''}>${requests.loading ? '正在读取…' : '刷新'}</button>
      </header>
      <div class="flat-project-request-errors" data-request-error>
        ${requests.actionError ? `<p class="flat-project-request-error" data-project-requests-action-error role="alert">${escape(requests.actionError)}</p>` : ''}
        ${readState}
      </div>
      ${content}
    </section>`;
  }

  function attentionCount() {
    return attentionItems().length + allocationPending().length + projectCreationPending().length;
  }

  /** 这一页：需要你处理的事，一件一块。处理完就没了。 */
  function alertsPane() {
    const pane = document.createElement('section');
    pane.className = 'flat-main flat-alerts';
    const items = attentionItems();
    const pendingAllocations = allocationPending();
    const pendingRequests = projectCreationPending().length;
    const total = items.length + pendingAllocations.length + pendingRequests;
    const head = document.createElement('header');
    head.className = 'flat-detail-head';
    head.innerHTML = `<div>
        <h2>需要你处理</h2>
        <p class="flat-summary">${
          total
            ? `${total} 件事在等你。${
                items.length ? '「模型用不了」处理完或「先不管」之后红点会消失；' : ''
              }${pendingAllocations.length ? '分配要定下来（或者写明为什么先不分配）才会算完；' : ''}${
                pendingRequests ? '项目创建申请要由人逐项核对后批准或拒绝。' : ''
              }`
            : '现在没有需要你处理的事。'
        }</p>
      </div>`;
    pane.append(head);
    const requestsBlock = document.createElement('div');
    requestsBlock.innerHTML = projectCreationRequestsBlock();
    pane.append(requestsBlock.firstElementChild);
    for (const item of items) {
      const block = document.createElement('section');
      block.className = 'flat-spec flat-alert';
      block.dataset.signature = item.signature;
      block.dataset.harness = item.harnessId;
      block.innerHTML = `
        <h3>${escape(item.title)}</h3>
        <p class="flat-note">它的模型用不了了${item.count > 1 ? `（${item.count} 条活都卡在这）` : ''}。${escape(item.why)}</p>
        <p class="flat-note">换成额度池里的模型就能继续 —— 你选完，下一轮这个窗口就按它跑，活不用重做。</p>
        <div class="flat-alert-pick">
          <label>换成 ${troublePicker(item.harnessId)}</label>
          <button type="button" data-act="apply-trouble-model" data-harness="${escape(item.harnessId)}">就用这个模型</button>
          <button type="button" data-act="dismiss-trouble" data-harness="${escape(
            item.harnessId,
          )}" data-signature="${escape(item.signature)}">先不管</button>
        </div>
        <p class="flat-trouble-error" data-trouble-error="${escape(item.harnessId)}"></p>`;
      pane.append(block);
    }
    for (const entry of pendingAllocations) {
      const block = allocationBlock(entry);
      pane.append(block);
      void loadAllocationCandidates(block);
    }
    return pane;
  }

  /**
   * 一条活的分配块：候选是谁、定给谁、或者先不分配（要写原因）。
   *
   * 候选来自 `round.applications`（快照冻结下来的那一份），所以人看到的就是
   * "当时摆在桌面上的有谁"—— 这也正是裁决时平台记进 `compared_json` 的那份。
   */
  function allocationCandidateHtml(app, name) {
    const material = app.material_version ? ` · 材料 v${app.material_version}` : '';
    const revision = app.revision ? `申请第 ${app.revision} 版${material}` : '申请版本未记';
    return `<label class="flat-alloc-cand">
      <input type="radio" name="${escape(name)}" value="${escape(app.application_id)}">
      <span>${escape(harnessName(app.harness_id) || app.harness_id)}</span>
      <small>${escape(revision)}${app.state ? ` · ${escape(app.state)}` : ''}</small>
      ${app.reason ? `<small>${escape(app.reason)}</small>` : ''}
    </label>`;
  }

  function allocationBlock({ round, task, applications }) {
    const block = document.createElement('section');
    block.className = 'flat-spec flat-allocation';
    block.dataset.round = String(round.round_id || '');
    block.dataset.task = String(task.task_id || '');
    block.dataset.revision = String(round.revision || 1);
    const named = (task.assigned_harness_ids || []).map((id) => harnessName(id) || id);
    const name = `alloc-cand-${String(task.task_id || '').replace(/[^\w-]/g, '_')}`;
    block.innerHTML = `
      <h3>${escape(task.title || task.task_id)}</h3>
      <p class="flat-note">这一轮分配还没定人。${
        named.length ? `方案里原本写的是：${escape(named.join('、'))}。` : ''
      }候选来自成员自己交的申请；定下来只是**邀请**，他自己接受之后才算他的活。</p>
      <div class="flat-alloc-cands" data-alloc-candidates>${applications.map((app) => allocationCandidateHtml(app, name)).join('')}</div>
      <p class="flat-alloc-sync" data-alloc-sync role="status">正在核对平台最新申请…</p>
      <label class="flat-alloc-reason">理由（选填；「先不分配」时必填）
        <input type="text" data-alloc-reason maxlength="200" placeholder="例：等他把手上那条收尾">
      </label>
      <div class="flat-alert-pick">
        <button type="button" data-act="alloc-decide" ${applications.length ? '' : 'hidden'}>定给他</button>
        <button type="button" data-act="alloc-defer">先不分配</button>
      </div>
      <p class="flat-trouble-error" data-alloc-error></p>`;
    return block;
  }

  /** 用裁决读面核对最新候选；失败时保留轮次快照，不把读失败说成无人申请。 */
  async function loadAllocationCandidates(block) {
    if (!block || block.dataset.candidatesLoading === '1') return;
    const roundId = String(block.dataset.round || '');
    const taskId = String(block.dataset.task || '');
    const list = block.querySelector('[data-alloc-candidates]');
    const note = block.querySelector('[data-alloc-sync]');
    const decide = block.querySelector('[data-act="alloc-decide"]');
    if (!list || !note || !roundId || !taskId) return;
    const picked = list.querySelector('input[type="radio"]:checked')?.value || '';
    block.dataset.candidatesLoading = '1';
    if (decide) decide.disabled = true;
    note.textContent = '正在核对平台最新申请…';
    try {
      const data = await api(`/allocation/candidates?round_id=${encodeURIComponent(roundId)}&task_id=${encodeURIComponent(taskId)}`);
      if (!block.isConnected) return;
      if (!Array.isArray(data.candidates)) throw new Error('平台回包缺少 candidates');
      const candidates = data.candidates;
      const name = `alloc-cand-${taskId.replace(/[^\w-]/g, '_')}`;
      list.innerHTML = candidates.length
        ? candidates.map((app) => allocationCandidateHtml(app, name)).join('')
        : '<p class="flat-empty">平台确认：这一轮还没有成员申请这条活。可以写明原因，先不分配。</p>';
      if (picked) {
        const previous = [...list.querySelectorAll('input[type="radio"]')].find((input) => input.value === picked);
        if (previous) previous.checked = true;
      }
      if (decide) decide.hidden = candidates.length === 0;
      note.textContent = candidates.length
        ? `已核对平台最新候选，共 ${candidates.length} 个；申请与材料版本如下。`
        : '已核对平台最新候选：空。';
    } catch (error) {
      if (!block.isConnected) return;
      // 快照来自已成功读取的分配轮；保留它，但明确它尚未完成最新核对。
      note.innerHTML = `最新申请核对失败：${escape(String((error && error.message) || error))}。当前显示轮次快照。<button type="button" data-act="alloc-candidates-retry">重试</button>`;
    } finally {
      block.dataset.candidatesLoading = '';
      if (decide) decide.disabled = false;
    }
  }

  /**
   * 人裁决：定给某个候选，或者"先不分配"。
   *
   * `expected_revision` 送的是**这一轮的** revision（不是我读到的时候的版本猜测）：
   * 平台用它挡住"两个人同时定、后一个把前一个覆盖掉"。过期了就重读再让人定。
   */
  async function decideAllocation(button, { defer }) {
    const block = button.closest('.flat-allocation');
    if (!block) return;
    const roundId = String(block.dataset.round || '');
    const taskId = String(block.dataset.task || '');
    const revision = Number(block.dataset.revision || 0);
    const reasonInput = block.querySelector('[data-alloc-reason]');
    const reason = reasonInput ? String(reasonInput.value || '').trim() : '';
    const note = block.querySelector('[data-alloc-error]');
    button.disabled = true;
    try {
      if (defer) {
        if (!reason) throw new Error('「先不分配」要写一句为什么 —— 没有理由的延后，下一个人只能重猜。');
        await api('/allocation/decision/defer', { round_id: roundId, task_id: taskId, reason });
      } else {
        const picked = block.querySelector('input[type="radio"]:checked');
        if (!picked) throw new Error('先选一个候选。');
        await api('/allocation/decision', {
          round_id: roundId,
          task_id: taskId,
          application_id: String(picked.value || ''),
          expected_revision: revision,
          reason,
        });
      }
      await refresh();
    } catch (error) {
      // 回灌到这一块自己身上，别把整页换掉：人还要接着看别的块。
      if (note) note.textContent = `没能定下来：${String((error && error.message) || error)}`;
      button.disabled = false;
    }
  }

  /**
   * 人撤回一份**还没被接走**的分配。
   *
   * 两步：先点一次把按钮换成「确认撤销」，再点才发。不是为了多点一下，而是这件事
   * 之后得重来一遍（撤完这条活要重新裁决），而且理由必填 —— 半年后有人问"这活
   * 当初怎么又换人了"，得答得出来。
   *
   * 已经开工的（`claimed_at` 非空）这里根本不显示按钮：撤一份正在跑的活要换用取消/释放，
   * 否则工作区里的东西就成了孤儿。这条规则平台那边也判一遍，界面只是不引诱人点。
   */
  async function revokeAssignment(button) {
    const block = button.closest('.flat-assignment');
    if (!block) return;
    const taskId = String(button.dataset.task || '');
    const reasonInput = block.querySelector('[data-assignment-reason]');
    const reason = reasonInput ? String(reasonInput.value || '').trim() : '';
    const note = block.querySelector('[data-assignment-error]');
    if (!reason) {
      if (note) note.textContent = '撤销要写一句理由：撤完之后这条活得重新裁决，理由要留着。';
      if (reasonInput) reasonInput.focus();
      return;
    }
    if (button.dataset.confirm !== '1') {
      button.dataset.confirm = '1';
      button.textContent = '确认撤销（撤完要重新裁决）';
      if (note) note.textContent = '再点一下才会真的撤销。';
      return;
    }
    button.disabled = true;
    try {
      await api('/allocation/revoke', { task_id: taskId, reason });
      // 撤完把这条活的现状重新读一遍：分配块要么变成"已撤销"，要么整块消失。
      await select(taskId);
    } catch (error) {
      // 回灌到这一块自己身上；按钮退回未确认状态，别让人以为点过就撤了。
      if (note) note.textContent = `没能撤销：${String((error && error.message) || error)}`;
      button.dataset.confirm = '0';
      button.textContent = '撤销这份授权';
      button.disabled = false;
    }
  }

  /**
   * 人不同意"已经过审"的那一版：写原因打回返工。
   *
   * 两步确认（和撤销授权一致）：第一次点只把按钮换成「确认打回」，第二次才发。理由是**必填**的
   * —— 它要进事件流，成为"这版都过了为什么又返工"的答案。
   */
  async function returnForChanges(button) {
    const block = button.closest('.flat-approved');
    if (!block) return;
    const taskId = String(button.dataset.task || '');
    const reasonInput = block.querySelector('[data-approved-reason]');
    const reason = reasonInput ? String(reasonInput.value || '').trim() : '';
    const note = block.querySelector('[data-approved-error]');
    if (!reason) {
      if (note) note.textContent = '打回要写一句原因：它会回到返修，理由也会留在记录里。';
      if (reasonInput) reasonInput.focus();
      return;
    }
    if (button.dataset.confirm !== '1') {
      button.dataset.confirm = '1';
      button.textContent = '确认打回（它会回到返修）';
      if (note) note.textContent = '再点一下才会真的打回。';
      return;
    }
    button.disabled = true;
    try {
      await api('/human/reopen_for_changes', { task_id: taskId, reason });
      // 先把任务表刷一遍（状态已经变了），再重读这条活：只重读详情的话，
      // `state.selected` 还是旧列表里那份 approved，那块会赖在界面上不走。
      await refresh();
      await select(taskId);
    } catch (error) {
      if (note) note.textContent = `没能打回：${String((error && error.message) || error)}`;
      button.dataset.confirm = '0';
      button.textContent = '打回返工';
      button.disabled = false;
    }
  }

  /**
   * 人点头：**只留痕，不改状态**（`task_decisions` 的 `approved_release`）。
   *
   * 一次点击就够 —— 它不推进任何东西，误点的代价只是多一条"我看过了"，所以不做两步确认；
   * 备注选填（它是"我为什么认为可以合入"，不是必填的理由）。成功后重读这条活，
   * 让那块变成"某某已确认"，按钮消失，避免人以为自己没点成功又点一遍。
   */
  async function confirmRelease(button) {
    const block = button.closest('.flat-approved');
    if (!block) return;
    const taskId = String(button.dataset.task || '');
    const noteInput = block.querySelector('[data-approved-note]');
    const note = noteInput ? String(noteInput.value || '').trim() : '';
    const error = block.querySelector('[data-approved-error]');
    button.disabled = true;
    try {
      await api('/human/confirm_release', { task_id: taskId, note });
      await select(taskId);
    } catch (requestError) {
      if (error) error.textContent = `没能记下这次确认：${String((requestError && requestError.message) || requestError)}`;
      button.disabled = false;
    }
  }

  /**
   * 人给某个窗口挑了模型：存进平台登记，这件事就算处理过了。
   *
   * 返回**存上没有**（true/false）：调用方里「需要你处理」那页只管自己那块，
   * 而管理员细化连续失败的弹窗要在真的存上之后才关门、记 dismissed —— 所以
   * 结果得说出来。原有的 `void applyTroubleModel(...)` 调用不受影响。
   */
  async function applyTroubleModel(button) {
    const harnessId = String(button.dataset.harness || '');
    const block = button.closest('.flat-alert') || button.closest('.flat-trouble');
    const select = block ? block.querySelector('[data-trouble-select]') : null;
    const modelId = select ? String(select.value || '') : '';
    const note = block ? block.querySelector(`[data-trouble-error="${harnessId}"]`) : null;
    if (!modelId) {
      if (note) note.textContent = '先选一个模型。';
      return false;
    }
    const entry = ((state.pool && state.pool.models) || []).find((item) => String(item.id) === modelId);
    const tier = entry ? String(entry.tier || '') : '';
    if (tier === 'metered') {
      const yes = await askPaidConsent(poolModelLabel(entry).label);
      if (!yes) return false;
    }
    button.disabled = true;
    try {
      await api('/model-selection', {
        harness_id: harnessId,
        model_mode: 'pool',
        model_id: modelId,
        paid_consent: tier === 'metered',
      });
      // 这件事处理过了：同一个失败不再弹（下次是新的失败就还会弹）。
      // 一个窗口可能同时有几件事记着（一条活 + 它自己在群里报的失败），
      // 全都得记上 —— 只记一条，回来还会弹。
      for (const item of modelTroubleWindows()) {
        if (item.harnessId === harnessId) rememberTroubleDismissed(troubleSignature(item));
      }
      if (block) block.remove();
      if (note) note.textContent = '';
      const availability = await api('/availability').catch(() => null);
      if (availability && Array.isArray(availability.availability)) {
        state.availability = availability.availability;
      }
      render();
      return true;
    } catch (error) {
      button.disabled = false;
      if (note) note.textContent = `没能存上：${String((error && error.message) || error)}`;
      return false;
    }
  }

  /** 「先不管」：这件事有结论了（不处理），左栏的红点跟着消失。 */
  function dismissTrouble(button) {
    const signature = String(button.dataset.signature || '');
    if (!signature) return;
    rememberTroubleDismissed(signature);
    render();
  }

  /** 还没处理过的那些：处理过的不再占着这一页，也不再让红点亮着。 */
  function openModelTroubles() {
    const dismissed = dismissedTroubles();
    return modelTroubleWindows().filter((entry) => !dismissed.has(troubleSignature(entry)));
  }

  // ── 管理员细化连续失败：弹窗让人二选一 ──────────────────────────────
  //
  // 群里「管理员 Harness 细化失败」的消息**连着**出现（trailing 连续段，从最新
  // 一条往前数、遇到任何别的消息即断 —— 与后端 admin/worker.py 的
  // `_consecutive_refine_failures` 同一个口径）到第 3 次时，弹一个模态对话框：
  // 改用窗口自带模型，或者从额度池里另换一个。连续 2 次时群里已经有文字警告
  // （worker.py 里 streak>=2 补的那句）；弹窗打断人这件事留到第 3 次。
  // 阈值做成常量：要调只改这一处。
  const REFINE_FAIL_PREFIX = '管理员 Harness 细化失败';
  const REFINE_FAIL_STREAK_MODAL = 3;
  //: 一条失败消息多久之后就不再算"现在正在失败"。
  //:
  //: 连续段只看消息，不看时间，于是**恢复之后弹窗还挂着**：2026-11-26 走查实测
  //: 群里最后一条失败停在凌晨 01:58，下午三点页面照样弹「已连续失败 360 次」，
  //: 而管理员早就用新模型细化成功了。过期的告警比没有告警更坏 —— 它让人一直
  //: 在对的地方找个已经不在的问题，还挡住整页。
  const REFINE_FAIL_RECENT_MS = 2 * 60 * 60 * 1000;

  /**
   * 本群最新的细化失败**连续段**。
   *
   * 数据源是办公室本来就在拉的群消息（`/messages?since_seq=0&limit=500`），
   * 不加后端字段：失败消息落在本群最新的一小段里，500 条足够盖住一个连续段。
   * 万一连续段真长过 500 条，数字停在 500 —— 照样过阈值，"要不要弹"这个判断
   * 不受影响。后端那次计数带 `LIMIT 200`，是同一个折衷。
   */
  function refineFailureStreak() {
    const ordered = [...(state.messages || [])].sort(
      (a, b) => Number(a.created_seq || 0) - Number(b.created_seq || 0),
    );
    let streak = 0;
    let newest = null;
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const body = String(ordered[index].body || '');
      if (!body.startsWith(REFINE_FAIL_PREFIX)) break;
      streak += 1;
      if (!newest)
        newest = {
          body,
          createdSeq: Number(ordered[index].created_seq || 0),
          at: String(ordered[index].created_at || ''),
        };
    }
    return { streak, newest };
  }

  /**
   * 最新那条失败里带的池模型尾注：`…（池模型 qoder/Qwen3.8-Flash）`。
   * 取**最后一次**出现 —— streak>=2 的文案里模型名只出现在末段。旧消息没有
   * 这个尾注（尾注是后来才加上的）就写「未知模型」：不猜，猜错更糟。
   */
  function refineFailureModel(body) {
    const notes = [...String(body || '').matchAll(/（池模型\s*([^）]+)）/g)];
    const last = notes[notes.length - 1];
    return last ? last[1].trim() : '未知模型';
  }

  /**
   * 这次弹窗的指纹，与「模型用不了」那套共用一个记忆（`TROUBLE_DISMISSED_KEY`）。
   * 签名含 **连续次数** 与 **最新那条失败的 seq**：次数涨一 → 新的一件事；
   * 换了模型又失败（新的一条失败消息）→ 新的一件事 —— 都要重新弹。
   */
  function refineFailureSignature(streak, createdSeq) {
    return `refine-fail|${String(adminIdentity() || '')}|${streak}|${createdSeq}`;
  }

  /** 弹窗挂在 body 上（与任务书对话框同一理由：办公室每次重画不收走它）。 */
  const refineFailDialog = document.createElement('dialog');
  refineFailDialog.className = 'flat-dialog is-compact';
  refineFailDialog.id = 'flatRefineFail';
  refineFailDialog.setAttribute('aria-label', '管理员窗口连续细化失败');
  document.body.append(refineFailDialog);

  function openRefineFailDialog({ adminId, streak, newest, signature }) {
    const model = refineFailureModel(newest.body);
    // 复用「需要你处理」那页的件：`.flat-alert` 框、`troublePicker` 的分档下拉
    // （按额度属主分组、标免费/付费/兜底）、`[data-trouble-error]` 报错行 ——
    // 「就用这个池模型」走的还是 `applyTroubleModel` 本身（含付费档先问一遍）。
    refineFailDialog.innerHTML = `
      <header class="flat-dialog-head">
        <div>
          <h2>管理员窗口连续细化失败</h2>
          <p class="flat-note">管理员窗口已连续细化失败 <b>${escape(String(streak))}</b> 次（池模型 <b>${escape(model)}</b>）。这条目标还压在队列里，平台会自动重试 —— 但模型不换，它就一直失败。</p>
        </div>
        <button type="button" class="flat-dialog-close" data-refine-close aria-label="关闭">×</button>
      </header>
      <div class="flat-dialog-list">
        <div class="flat-alert">
          <p class="flat-note"><b>改用窗口自带模型</b>：回到管理员窗口自己 CLI 配置里的那个模型，本机直连、不走额度池。立刻能动，用的还是它自己那份额度。</p>
          <div class="flat-alert-pick">
            <button type="button" data-refine-cli data-harness="${escape(adminId)}">改用窗口自带模型</button>
          </div>
          <p class="flat-note"><b>更换池模型</b>：从额度池里另挑一个，下一轮细化就按它跑。标了「付费」的会先再问你一次才用。</p>
          <div class="flat-alert-pick">
            <label>换成 ${troublePicker(adminId)}</label>
            <button type="button" data-refine-pool data-harness="${escape(adminId)}">就用这个池模型</button>
          </div>
          <p class="flat-trouble-error" data-trouble-error="${escape(adminId)}"></p>
        </div>
        <div class="flat-dialog-actions">
          <button type="button" data-refine-dismiss>知道了，稍后处理</button>
        </div>
      </div>`;
    refineFailDialog.dataset.refineSignature = signature;
    if (!refineFailDialog.open) refineFailDialog.showModal();
  }

  /**
   * 每轮刷新读完群消息后查一次：够 3 次就弹。
   * 弹过的（签名记住了）不再弹；次数涨了、或换了模型又失败 —— 签名变了，再弹。
   */
  function maybeShowRefineFailDialog() {
    if (state.source === 'demo') return;
    if (refineFailDialog.open) return;
    const adminId = adminIdentity();
    if (!adminId) return;
    const { streak, newest } = refineFailureStreak();
    if (!newest || streak < REFINE_FAIL_STREAK_MODAL) return;
    // 只有"现在还在失败"才值得打断人：最新一条失败超过两小时就当已恢复。
    const newestAt = Date.parse(String(newest.at || ''));
    if (!Number.isFinite(newestAt) || Date.now() - newestAt > REFINE_FAIL_RECENT_MS) return;
    const signature = refineFailureSignature(streak, newest.createdSeq);
    if (dismissedTroubles().has(signature)) return;
    openRefineFailDialog({ adminId, streak, newest, signature });
  }

  /** 二选一之一：管理员窗口回到自带模型（本机直连，mode `cli`）。 */
  async function applyRefineFailCli(button) {
    const adminId = adminIdentity();
    const note = refineFailDialog.querySelector('[data-trouble-error]');
    if (!adminId) {
      if (note) note.textContent = '平台尚未配置管理员窗口，改不了。';
      return;
    }
    button.disabled = true;
    try {
      await api('/model-selection', {
        harness_id: adminId,
        model_mode: 'cli',
        paid_consent: false,
      });
      rememberTroubleDismissed(String(refineFailDialog.dataset.refineSignature || ''));
      refineFailDialog.close();
      // 名单里「当前使用」那个字样要跟着换，照 applyTroubleModel 的路子重读一遍。
      const availability = await api('/availability').catch(() => null);
      if (availability && Array.isArray(availability.availability)) {
        state.availability = availability.availability;
      }
      state.memberNote = '管理员窗口已改用窗口自带模型：下一轮细化就按它跑。';
      render();
    } catch (error) {
      button.disabled = false;
      if (note) note.textContent = `没能存上：${String((error && error.message) || error)}`;
    }
  }

  /** 二选一之二：换一个池模型 —— 存的动作照走 applyTroubleModel（含付费确认）。 */
  async function applyRefineFailPool(button) {
    const saved = await applyTroubleModel(button);
    if (!saved) return;
    rememberTroubleDismissed(String(refineFailDialog.dataset.refineSignature || ''));
    refineFailDialog.close();
    state.memberNote = '管理员窗口已登记新的池模型：下一轮细化就按它跑。';
    render();
  }

  refineFailDialog.addEventListener('click', (event) => {
    const cli = event.target.closest('[data-refine-cli]');
    if (cli) {
      void applyRefineFailCli(cli);
      return;
    }
    const pool = event.target.closest('[data-refine-pool]');
    if (pool) {
      void applyRefineFailPool(pool);
      return;
    }
    if (event.target.closest('[data-refine-dismiss]') || event.target.closest('[data-refine-close]')) {
      refineFailDialog.close();
      return;
    }
    // 点在遮罩上（对话框自己的空白处）也关 —— 关了记 dismissed，见 close。
    if (event.target === refineFailDialog) refineFailDialog.close();
  });

  refineFailDialog.addEventListener('close', () => {
    // 关掉（×、Esc、遮罩、知道了）都算"这条先不弹"：同一个签名不再打扰。
    // 失败次数涨了、或换了模型又失败 —— 签名变了，还会再弹。
    rememberTroubleDismissed(String(refineFailDialog.dataset.refineSignature || ''));
    refineFailDialog.dataset.refineSignature = '';
  });

  /**
   * 一条活的**任务书**：目标原文、验收标准、只允许改的路径。
   *
   * 目标原文不在任务列表里（`/tasks` 的行只有 title/status/owner/…），
   * 它在 `/tasks/{id}` 的 `spec.goal` 里 —— 所以**点开才去读**，读过一次
   * 记一分钟。读不到就说读不到，不能给一个空框让人以为这条活没有目标。
   */
  async function loadTaskSpec(taskId) {
    const cached = state.windowSpecs[taskId];
    if (cached && Date.now() - cached.at < 60000) return { spec: cached.spec, error: '' };
    try {
      const data = await api(`/tasks/${encodeURIComponent(taskId)}`);
      const spec = (data && data.task && data.task.spec) || null;
      state.windowSpecs[taskId] = { at: Date.now(), spec };
      return { spec, error: '' };
    } catch (error) {
      // 失败不进入一分钟缓存；有旧规格就继续展示，但必须同时说明更新失败。
      return {
        spec: cached ? cached.spec : null,
        error: String((error && error.message) || error),
      };
    }
  }

  // ── 验收记录（只读展示）───────────────────────────────────────────
  //
  // 平台会给每条活记下验收结论（retry_fixed / abandoned / …）、退回次数、终态原因
  // 和本轮缺口。网关只放**截断后的摘要**（最多 5 轮 / 8 条 / 每条 120 字），完整内容
  // 仍在 `/api/formal/tasks/{id}/acceptance`。这里不猜、不留白：没有状态就写「未验收」，
  // 没有终态原因就写「平台未记录」。
  const ACCEPT_STATE_CONCLUSION = {
    passed: '通过',
    retry_fixed: '退回后修回',
    abandoned: '已放弃',
    unjudgeable: '无法判定',
  };
  const ACCEPT_CHECK_LABEL = {
    delivery_path_exists: '交付路径缺失',
    content_min_length: '正文长度不足',
    banned_token: '出现禁止词',
  };
  const ACCEPT_VERDICT_LABEL = { pass: '通过', fail: '未通过', unjudgeable_no_text: '没有可判定的正文' };

  /** 验收结论那句人话；没有验收状态就明确说「未验收」（不能空着）。 */
  function acceptanceConclusion(task) {
    const state = String((task && task.acceptance_state) || '');
    const retries = Number(task && task.acceptance_retries);
    if (!state) return '未验收';
    if (state === 'passed') return '通过';
    if (state === 'retry_fixed') {
      return Number.isFinite(retries) ? `退回 ${retries} 次后修回` : '退回后修回';
    }
    return ACCEPT_STATE_CONCLUSION[state] || state;
  }

  /** 退回次数；未验收的不写「0 次」（那是"没记"，不是"退了 0 次"）。 */
  function acceptanceRetriesLine(task) {
    const state = String((task && task.acceptance_state) || '');
    if (!state) return '退回次数：未验收，不适用';
    const retries = task && task.acceptance_retries;
    if (retries === null || retries === undefined || retries === '') return '退回次数：平台未记录';
    return `退回次数：${retries} 次`;
  }

  /** 终态原因；空值显式写「平台未记录」，不留白。 */
  function acceptanceFinishLine(task) {
    const reason = String((task && task.finish_reason) || '').trim();
    return `终态原因：${reason || '平台未记录'}`;
  }

  /** 一条缺口一句话：哪项检查没过（带上路径/禁用词/行号）。 */
  function acceptanceGapSentence(gap) {
    if (!gap || typeof gap !== 'object') return String(gap || '（平台未给出细节）');
    const label = ACCEPT_CHECK_LABEL[String(gap.check || '')] || String(gap.check || '未通过检查');
    const extras = [
      gap.path ? `路径 ${gap.path}` : '',
      gap.token ? `禁用词「${gap.token}」` : '',
      gap.line !== null && gap.line !== undefined ? `第 ${gap.line} 行` : '',
    ].filter(Boolean).join('，');
    const detail = String(gap.detail || '').trim();
    if (detail) return `${label}：${detail}`;
    return extras ? `${label}：${extras}` : `${label}（平台未给出细节）`;
  }

  /** 一轮验收：第几轮、结论、commit 前 12 位、缺口条数。 */
  function acceptanceRoundSentence(round) {
    const verdict = ACCEPT_VERDICT_LABEL[String((round && round.verdict) || '')]
      || String((round && round.verdict) || '未记结论');
    const commit = String((round && round.commit) || '');
    const gaps = Number(round && round.gap_count);
    const parts = [`第 ${round && round.round !== null && round.round !== undefined ? round.round : '?'} 轮`, verdict];
    if (commit) parts.push(commit.slice(0, 12));
    if (Number.isFinite(gaps)) parts.push(`缺口 ${gaps} 条`);
    return parts.join(' · ');
  }

  /** 卡片上的那一行（展开可见）：结论 + 退回次数 + 终态原因。 */
  function acceptanceCardLine(task) {
    return `<p class="flat-note">验收</p>
      <p class="flat-wtask-goal" data-acceptance-card>验收结论：${escape(acceptanceConclusion(task))} · ${escape(acceptanceRetriesLine(task))} · ${escape(acceptanceFinishLine(task))}</p>`;
  }

  /**
   * 折叠起来的卡片也要能一眼看到验收结论：一个短徽标，四档。
   * 沿用现有 `.flat-chip` 的颜色语义（绿=通过、黄=退回修回、红=放弃、灰=未验收），
   * 不新造视觉；文字压到一行，放在状态之后、标题之前。
   */
  function acceptanceBadge(task) {
    const state = String((task && task.acceptance_state) || '');
    const retries = Number(task && task.acceptance_retries);
    let tone = 'none';
    let text = '未验收';
    let hint = '没有进入自动验收';
    if (state === 'passed') {
      tone = 'pass';
      text = '已通过';
      hint = '自动验收通过';
    } else if (state === 'retry_fixed') {
      tone = 'retry';
      text = Number.isFinite(retries) ? `退回 ${retries} 次后修回` : '退回后修回';
      hint = `验收结论：${text}`;
    } else if (state === 'abandoned') {
      tone = 'abandoned';
      text = '已放弃';
      hint = `验收结论：已放弃（退回 ${Number.isFinite(retries) ? retries : 0} 次）`;
    } else if (state === 'unjudgeable') {
      tone = 'none';
      text = '无法判定';
      hint = '没有可判定的正文';
    }
    return `<span class="flat-chip flat-chip-accept flat-chip-accept-${tone}" data-acceptance-badge title="${escape(hint)}">${escape(text)}</span>`;
  }

  /**
   * 详情里的「验收记录」：结论、退回次数、终态原因、轮次、缺口。
   * 风格沿用现有 `flat-spec` / `flat-note` / `flat-list`，不另造一套视觉。
   */
  function acceptanceRecordBlock(task) {
    if (!task || typeof task !== 'object') return '';
    const state = String(task.acceptance_state || '');
    const rounds = Array.isArray(task.acceptance_rounds) ? task.acceptance_rounds : [];
    const gaps = Array.isArray(task.acceptance_gaps) ? task.acceptance_gaps : [];
    const truncated = task.acceptance_truncated || {};
    const receiptId = String(task.acceptance_receipt_id || '');
    const gapsOmitted = Number(truncated.gaps_omitted) || 0;
    const roundsOmitted = Number(truncated.rounds_omitted) || 0;
    const truncatedLine = gapsOmitted || roundsOmitted
      ? `<p class="flat-note" data-acceptance-truncated>已截断：另有 ${[
          roundsOmitted ? `${roundsOmitted} 轮` : '',
          gapsOmitted ? `${gapsOmitted} 条缺口` : '',
        ].filter(Boolean).join(' / ')}未显示，完整内容看接口 <code>GET /api/formal/tasks/${escape(String(task.task_id || ''))}/acceptance</code>。</p>`
      : '';
    return `<section class="flat-spec" data-acceptance-record>
      <h3>验收记录</h3>
      <p><b data-acceptance-conclusion>验收结论：${escape(acceptanceConclusion(task))}</b></p>
      <p class="flat-note" data-acceptance-meta>${escape(acceptanceRetriesLine(task))} · ${escape(acceptanceFinishLine(task))}</p>
      <p class="flat-note">验收回执：<code>${escape(receiptId || '平台未记录')}</code></p>
      ${!state ? '<p class="flat-note">这条活没有进入自动验收（派单时未开启，或还没到验收环节）。</p>' : ''}
      ${rounds.length ? `<p class="flat-note">验收轮次（页面显示最近 ${rounds.length} 轮）</p><ul class="flat-list" data-acceptance-rounds>${rounds.map((round) => `<li>${escape(acceptanceRoundSentence(round))}</li>`).join('')}</ul>` : ''}
      ${gaps.length ? `<p class="flat-note">缺口（${gaps.length} 条）</p><ul class="flat-list" data-acceptance-gaps>${gaps.map((gap) => `<li>${escape(acceptanceGapSentence(gap))}</li>`).join('')}</ul>` : ''}
      ${state && !gaps.length ? '<p class="flat-empty">本轮没有缺口。</p>' : ''}
      ${truncatedLine}
    </section>`;
  }

  /**
   * 窗口页里的一条活：收起时是「状态 + 标题 + 做到第几次 + 现在什么状态」，
   * 点开就是**这条活完整的目标原文**（不截断）+ 验收标准 + 只允许改的路径 +
   * 动作记录。
   */
  function windowTaskCard(task) {
    const card = document.createElement('details');
    card.className = 'flat-wtask';
    // 展开状态要活过 15 秒一次的重画：办公室靠 data-fold 记住哪些折叠是开着的。
    const foldKey = `wtask:${String(task.task_id || '')}`;
    card.dataset.fold = foldKey;
    const summary = document.createElement('summary');
    summary.innerHTML = `<span class="flat-chip flat-chip-${escape(task.status)}">${escape(STATE_LABEL[task.status] || task.status)}</span>
      ${acceptanceBadge(task)}
      <b>${escape(titleParts(task).main || task.title || task.task_id)}</b>
      <span class="flat-wtask-meta">${escape(attemptWord(task))} · ${escape(statusSentence(task))}</span>`;
    card.append(summary);
    const body = document.createElement('div');
    body.className = 'flat-wtask-body';
    body.textContent = '正在读取任务详情…';
    card.append(body);
    const load = async () => {
      if (card.dataset.loaded || card.dataset.loading) return;
      card.dataset.loading = '1';
      const { spec, error: specError } = await loadTaskSpec(task.task_id);
      card.dataset.loading = '';
      if (!card.open) return;
      card.dataset.loaded = '1';
      const goal = String((spec && spec.goal) || '').trim();
      const acceptance = spec && Array.isArray(spec.acceptance)
        ? spec.acceptance.map((item) => (item && item.description) || JSON.stringify(item)).filter(Boolean)
        : [];
      const paths = spec && Array.isArray(spec.exclusive_paths) ? spec.exclusive_paths : [];
      const events = (state.events || []).filter((event) => event.aggregate_id === task.task_id);
      body.innerHTML = `
        ${specError ? `<p class="flat-domain-error" role="alert"><b>任务规格读取失败</b><span>${escape(specError)}${spec ? '；当前显示最后成功读取的内容。' : '；无法确认平台是否提供。'}</span></p>` : ''}
        <p class="flat-note">任务目标</p>
        <p class="flat-wtask-goal">${goal ? escape(goal) : specError ? '（读取失败，暂不能确认）' : '（平台未提供该任务的目标）'}</p>
        ${acceptanceCardLine(task)}
        ${acceptance.length ? `<p class="flat-note">验收标准</p><ul class="flat-list">${acceptance.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>` : ''}
        ${paths.length ? `<p class="flat-note">允许修改的路径</p><ul class="flat-list">${paths.map((path) => `<li><code>${escape(path)}</code></li>`).join('')}</ul>` : ''}
        <p class="flat-note">动作记录${events.length ? `（${events.length} 步）` : ''}</p>
        ${events.length ? `<ol class="flat-events">${events.map((event) => eventRow(event, { subject: taskTitleOf(event.aggregate_id) })).join('')}</ol>` : '<p class="flat-empty">暂无该任务的记录。</p>'}`;
      if (specError) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'flat-back';
        retry.textContent = '重新读取任务规格';
        retry.addEventListener('click', () => {
          delete state.windowSpecs[task.task_id];
          delete card.dataset.loaded;
          void load();
        });
        body.append(retry);
      }
      // 证据面：审核记录与取证。后端一直有、界面从来没有入口 ——
      // 「这条活为什么被卡住」本该能从证据上回答，不该靠猜。
      // 两块都**展开才去读**（取证可能是几十 KB 的日志尾巴）。
      body.append(evidenceFold(task.task_id, 'reviews', '审核记录', reviewList));
      body.append(evidenceFold(task.task_id, 'forensics', '取证（CLI 原始输出）', forensicsView));
    };
    card.addEventListener('toggle', () => {
      if (card.open) void load();
    });
    // 重画之前它是展开的：重画之后仍然是展开的，而且照样把任务书读出来。
    if (state.openFolds.has(foldKey)) {
      card.open = true;
      void load();
    }
    return card;
  }

  /**
   * 一块"展开才去读"的证据面：审核记录、取证都用它。
   *
   * 为什么懒加载：取证读的是 CLI 自己的输出尾巴，可能几十 KB；每张开一条活就全读一遍，
   * 会把"看任务表"这个动作拖住。展开才读，读失败照实说（读不到 ≠ 没有）。
   */
  function evidenceFold(taskId, kind, title, render) {
    const box = document.createElement('details');
    box.className = 'flat-evidence';
    box.dataset.fold = `evidence:${kind}:${taskId}`;
    box.innerHTML = `<summary>${escape(title)}</summary>
      <p class="flat-note" data-evidence-note>展开才去读。</p>`;
    box.addEventListener('toggle', () => {
      if (!box.open || box.dataset.loaded) return;
      box.dataset.loaded = '1';
      const note = box.querySelector('[data-evidence-note]');
      api(`/tasks/${encodeURIComponent(taskId)}/${kind}`)
        .then((data) => {
          if (note) note.remove();
          box.append(render(data || {}));
        })
        .catch((error) => {
          box.dataset.loaded = '';
          if (note) note.textContent = `读不到：${String((error && error.message) || error)}`;
        });
    });
    return box;
  }

  /** 审核记录：谁审的、什么结论、什么时候。没有记录就照实说"未记上"。 */
  function reviewList(data) {
    const list = document.createElement('div');
    const reviews = Array.isArray(data.reviews) ? data.reviews : [];
    if (!reviews.length) {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = data.note || '这条任务还没有审阅记录（未记上）。';
      list.append(empty);
      return list;
    }
    const note = document.createElement('p');
    note.className = 'flat-note';
    note.textContent = `${reviews.length} 条审阅记录（最多显示最近 10 条）。`;
    list.append(note);
    const ul = document.createElement('ul');
    ul.className = 'flat-list';
    for (const review of reviews) {
      const li = document.createElement('li');
      const who = harnessName(review.reviewer_harness_id) || review.reviewer_harness_id || '某人';
      const verdict = review.verdict ? VERDICT_LABEL[String(review.verdict)] || String(review.verdict) : '尚无结论';
      const when = review.completed_seq ? `第 ${review.completed_seq} 条事件` : '未完成';
      const findings = Array.isArray(review.findings) ? review.findings : [];
      li.innerHTML = `<b>${escape(who)}</b> · ${escape(verdict)} · ${escape(review.status || '')} · ${escape(when)}${
        review.same_provider ? ` · 同厂商审阅（${escape(review.provider_confirmed_by || '')} 开的通道）` : ''
      }${
        findings.length
          ? `<ul class="flat-list">${findings
              .slice(0, 6)
              .map((item) => `<li>${escape(typeof item === 'string' ? item : JSON.stringify(item))}</li>`)
              .join('')}</ul>`
          : ''
      }`;
      ul.append(li);
    }
    list.append(ul);
    return list;
  }

  /**
   * 取证：这次的 CLI 到底打印了什么。
   *
   * 平台在这条路由里**已经把像凭据的行遮掉了**（`cli_output.redact`），所以这里拿到的
   * 就是可以给人看的文本；遮了几行也一并显示 —— 人得知道"这不是原文全貌"。
   */
  function forensicsView(data) {
    const box = document.createElement('div');
    const item = data.forensics;
    if (!item) {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = '这条任务还没有可取的 CLI 输出（没跑过，或者日志已经被回收）。';
      box.append(empty);
      return box;
    }
    const who = harnessName(item.harness_id) || item.harness_id || '某个窗口';
    const head = document.createElement('p');
    head.className = 'flat-note';
    head.textContent = `${who} 的第 ${item.attempt_no || '?'} 次尝试（${item.attempt_status || '状态未记'}）${
      item.current ? ' · 现在这一次' : ' · 不是当前这次'
    }`;
    box.append(head);
    for (const side of ['stdout', 'stderr']) {
      const part = item[side] || {};
      const text = String(part.text || '').trim();
      const title = document.createElement('p');
      title.className = 'flat-note';
      title.textContent = `${side}：${text ? `${part.returned_lines || 0} 行 / ${part.bytes || 0} 字节` : '空'}${
        part.redacted_lines ? ` · 已遮 ${part.redacted_lines} 行疑似凭据` : ''
      }`;
      box.append(title);
      if (text) {
        const pre = document.createElement('pre');
        pre.className = 'flat-forensics';
        // 只给人看，不解析：这是 CLI 的原话，任何"美化"都会改掉证据。
        pre.textContent = text.length > 12000 ? `${text.slice(0, 12000)}\n…（后面还有 ${text.length - 12000} 字）` : text;
        box.append(pre);
      }
    }
    return box;
  }

  /**
   * 这个窗口自己的 CLI 会话。
   *
   * 干活时的输出已经能看到（任务详情里的「成员输出」）。这里补的是**对话**
   * 那一半：它审阅方案、细化需求、回答问题时也真的跑着自己的 CLI，那些会话
   * 现在同样留下了 transcript，按「它说了什么 / 它做了什么」呈现 —— 与它在
   * 终端里自己显示的那份是同一段输出。
   *
   * 读不到就说读不到，不拿平台自己的记录冒充它的会话。
   */
  function cliSessionsPanel(harnessId) {
    const box = document.createElement('section');
    box.className = 'flat-spec flat-cli-sessions';
    box.innerHTML = '<h3>它自己的 CLI 会话</h3><p class="flat-note">正在读它跑过的 CLI…</p>';
    api(`/harnesses/${encodeURIComponent(harnessId)}/runs`).then((data) => {
      const runs = (data && data.runs) || [];
      box.innerHTML = '<h3>它自己的 CLI 会话</h3>';
      if (!runs.length) {
        const empty = document.createElement('p');
        empty.className = 'flat-empty';
        empty.textContent = (data && data.note) || '这个窗口还没有留下 CLI 运行记录。';
        box.append(empty);
        return;
      }
      const note = document.createElement('p');
      note.className = 'flat-note';
      note.textContent = `共 ${runs.length} 次运行（干活与对话都在内）—— 这是它自己的 CLI 打印的。`;
      box.append(note);
      const list = document.createElement('div');
      list.className = 'flat-wtasks';
      for (const run of runs) list.append(cliSessionCard(run, harnessId));
      box.append(list);
    }).catch(() => {
      box.innerHTML = '<h3>它自己的 CLI 会话</h3>';
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = '（暂时读不到它的 CLI 运行记录）';
      box.append(empty);
    });
    return box;
  }

  /**
   * 它的平台凭据：这个窗口手上有几条、哪条在用、哪些可以收回。
   *
   * 为什么要有这一块：平台只存凭据的哈希（`auth_tokens.token_hash`），所以凭据
   * 一旦签发出去，**唯一还能指认它的东西就是指纹**。而一个窗口每被重新签发一次
   * 就多一条仍然有效的凭据 —— 以前没有任何界面能说出哪条是哪条，也就无从收回。
   *
   * 三条边界：① 显示的只有指纹，凭据原文只在本机那个 key 文件里；② 哪条在用是
   * 按窗口自己的 key 文件认出来的，不是猜的；③ **正在用的那条不给按钮** ——
   * 吊销它会让这个窗口的下一次请求被平台拒绝，而重签是"开窗口"那一步的事，
   * 办公室不在这里替它换。
   */
  function windowCredentialsPanel(harnessId) {
    const box = document.createElement('section');
    box.className = 'flat-spec flat-credentials';
    let lastNote = '';

    const stamp = (value) => {
      // 平台存的是 UTC；这里换成这台机器的时间，否则"我刚签发的凭据"会显示成八小时前。
      const date = new Date(String(value || ''));
      if (Number.isNaN(date.getTime())) return String(value || '').slice(5, 16).replace('T', ' ');
      const pad = (number) => String(number).padStart(2, '0');
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
        date.getMinutes(),
      )}`;
    };

    const rowOf = (row) => {
      const status =
        row.status === 'in_use' ? '在用' : row.status === 'revoked' ? '已吊销' : '仍有效';
      const when = stamp(row.created_at);
      // 加粗行只说"现在是什么状态、什么时候"，理由另起一行淡化：
      // 三个时间加一句话挤在一行里，会让已经作废的那条比在用的那条更响。
      const headline =
        row.status === 'revoked'
          ? `${status} · ${stamp(row.revoked_at)} 吊销 · ${when} 签发`
          : `${status} · ${when} 签发`;
      const element = document.createElement('div');
      element.className =
        'flat-cred' +
        (row.status === 'in_use' ? ' flat-cred-live' : '') +
        (row.status === 'revoked' ? ' flat-cred-dead' : '');
      element.dataset.fingerprint = String(row.fingerprint || '');
      element.innerHTML = `
        <div class="flat-cred-main">
          <b>${escape(headline)}</b>
          <span>指纹 ${escape(String(row.fingerprint || ''))}${
            row.label ? ` · 标签：${escape(String(row.label))}` : ''
          }${row.key_file ? ` · 文件 ${escape(String(row.key_file))}` : ' · 本机没有它的 key 文件'}</span>
          ${
            row.status === 'revoked' && row.revoked_reason
              ? `<span>原因：${escape(String(row.revoked_reason))}</span>`
              : ''
          }
        </div>
        ${row.status === 'valid' ? '<button type="button" data-revoke="1">吊销</button>' : ''}`;
      return element;
    };

    const paint = (data) => {
      const rows = (data && data.credentials) || [];
      box.innerHTML = '<h3>它的平台凭据</h3>';

      const explain = document.createElement('p');
      explain.className = 'flat-note';
      explain.textContent =
        '平台只保存凭据的哈希，这里显示的是指纹；凭据原文只在本机 key 文件里。重签一次就多一条，旧的仍能开工。';
      box.append(explain);

      if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'flat-empty';
        empty.textContent = (data && data.note) || '这个窗口还没有平台凭据。';
        box.append(empty);
      } else {
        // 人打开这一块，先想知道"它现在用哪条"，所以按状态排：在用 → 仍有效 →
        // 已吊销；同一档里新的在前。收回去的那些留在最下面，看得见但不抢眼。
        const rank = (row) => (row.status === 'in_use' ? 0 : row.status === 'valid' ? 1 : 2);
        const ordered = [...rows].sort((left, right) => {
          const byRank = rank(left) - rank(right);
          if (byRank !== 0) return byRank;
          return String(right.created_at || '').localeCompare(String(left.created_at || ''));
        });
        const list = document.createElement('div');
        list.className = 'flat-creds';
        for (const row of ordered) list.append(rowOf(row));
        box.append(list);

        const live = rows.filter((row) => row.status === 'in_use').length;
        const keeper = document.createElement('p');
        keeper.className = 'flat-note';
        keeper.textContent = live
          ? '正在使用的那一条没有按钮：吊销它，它的下一次请求就会被平台拒绝。要换一份凭据，得重新开这个窗口。'
          : '没有一条在用：这台机器上找不到这个窗口能用的凭据文件，它现在开不了工。';
        box.append(keeper);
      }

      if (lastNote) {
        const row = document.createElement('p');
        row.className = 'flat-note-row';
        row.textContent = lastNote;
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.textContent = '知道了';
        clear.addEventListener('click', () => {
          lastNote = '';
          row.remove();
        });
        row.append(clear);
        box.append(row);
      }
    };

    const load = () =>
      api(`/harnesses/${encodeURIComponent(harnessId)}/credentials`)
        .then(paint)
        .catch((error) => {
          box.innerHTML = '<h3>它的平台凭据</h3>';
          const empty = document.createElement('p');
          empty.className = 'flat-empty';
          empty.textContent = `暂时读不到它的凭据（${String((error && error.message) || '').trim() || '平台没有回应'}）。`;
          box.append(empty);
        });

    // 吊销是这一块唯一的写动作：只提交**指纹**，不提交凭据，也不自称是谁在操作
    // （平台按人自己的 token 认身份）。
    box.addEventListener('click', (event) => {
      const button = event.target.closest('[data-revoke]');
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      const item = button.closest('.flat-cred');
      const fingerprint = item && item.dataset.fingerprint;
      if (!fingerprint) return;
      button.disabled = true;
      button.textContent = '正在吊销…';
      api(`/harnesses/${encodeURIComponent(harnessId)}/credentials/revoke`, {
        fingerprint,
        // 不编理由：平台自己会记下"谁在什么时候收的"。界面再写一句就是自说自话。
      })
        .then((result) => {
          lastNote = (result && result.note) || '已吊销。';
        })
        .catch((error) => {
          lastNote = `没能吊销：${String((error && error.message) || '').trim() || '平台拒绝了这次请求'}`;
        })
        .then(() => load());
    });

    box.innerHTML = '<h3>它的平台凭据</h3><p class="flat-note">正在读它的凭据…</p>';
    void load();
    return box;
  }

  /** 一次 CLI 运行：它说了什么、它做了什么。 */
  function cliSessionCard(run, harnessId) {
    const card = document.createElement('details');
    card.className = 'flat-wtask flat-cli-session';
    // 折叠状态要记住：办公室每 15 秒重画一次，用户刚展开想读这段会话，
    // 下一轮就被"啪"地合上 —— 正在看的东西从手里跑掉。
    const foldKey = `cli-session:${harnessId}:${(run && run.kind) || ''}:${(run && run.key) || ''}`;
    card.dataset.fold = foldKey;
    const stdout = String((run && run.stdout) || '');
    const transcript = parseTranscript(stdout);
    const tools = foldRepeats(transcript.tools.slice(-6).reverse(), (tool) => tool.label);
    const headline = transcript.isJson ? readableText(headlineText(transcript)) : '';
    const steps = transcript.isJson ? [] : recentSteps(stdout, 6);
    const at = String((run && run.at) || '').replace('T', ' ').slice(5, 16);
    const kb = run && run.stdout_bytes ? ` · ${Math.max(1, Math.round(Number(run.stdout_bytes) / 1024))} KB` : '';
    const rawKey = `${foldKey}:raw`;
    card.innerHTML = `
      <summary>
        <b>${escape(String((run && run.label) || '一次运行'))}</b>
        <span class="flat-note">${escape(at)}${escape(kb)}</span>
      </summary>
      <div class="flat-wtask-body">
        ${
          headline
            ? `<p class="flat-note">它最后说了</p><pre class="flat-output">${escape(headline)}</pre>`
            : steps.length
              ? `<p class="flat-note">它刚做的（最近 ${steps.length} 步）</p><ul class="flat-list flat-live-steps">${[
                  ...steps,
                ]
                .reverse()
                .map(
                  (step) =>
                    `<li><span>${escape(clip(step.text, 140))}${
                      step.count > 1 ? ` <em>×${step.count}</em>` : ''
                    }</span></li>`,
                )
                .join('')}</ul>`
              : '<p class="flat-empty">（这一段没有可读的文字）</p>'
        }
        ${
          tools.length
            ? `<p class="flat-note">它做了什么（最近 ${tools.length} 步）</p><ul class="flat-list outputs-tools">${tools
                .map(
                  (tool) =>
                    `<li><span>${escape(tool.text)}${tool.count > 1 ? ` <em>×${tool.count}</em>` : ''}</span></li>`,
                )
                .join('')}</ul>`
            : ''
        }
        ${
          run && run.redacted_lines
            ? `<p class="flat-note">其中 ${Number(run.redacted_lines)} 行含疑似凭据，平台已遮挡。</p>`
            : ''
        }
        ${
          stdout
            ? `<details class="outputs-more-block" data-fold="${escape(rawKey)}"${
                state.openFolds.has(rawKey) ? ' open' : ''
              }><summary>查看原始记录</summary><pre class="outputs-raw">${escape(
                shortenPath(stdout.slice(-4000)),
              )}</pre></details>`
            : ''
        }
      </div>`;
    if (state.openFolds.has(foldKey)) card.open = true;
    return card;
  }

  const AGENT_APPLICATION_FIELDS = ['project_id', 'project_name', 'group_id', 'group_name', 'purpose', 'scope', 'expected_output'];

  async function loadAgentApplications() {
    const scope = scopeKey();
    const requests = state.agentApplications;
    if (requests.loading) return false;
    requests.loading = true;
    try {
      const data = await api('/agent/project-creation-requests');
      if (scope !== scopeKey()) return false;
      if (!Array.isArray(data.requests)) throw new Error('平台回包缺少 requests');
      requests.rows = data.requests;
      requests.loaded = true;
      requests.error = '';
      requests.actionError = '';
      return true;
    } catch (error) {
      if (scope === scopeKey()) requests.error = String(error.message || error);
      return false;
    } finally {
      if (scope === scopeKey()) requests.loading = false;
    }
  }

  function agentApplicationRow(row) {
    const status = String(row.status || '');
    const label = { pending: '待批准', approved: '已批准', rejected: '已拒绝' }[status] || status || '未知状态';
    return `<article class="flat-agent-application is-${escape(status || 'unknown')}" data-agent-request-id="${escape(String(row.request_id || ''))}">
      <header><span>${escape(label)}</span><h4>${escape(String(row.project_name || row.project_id || '未命名项目'))}</h4><time>${escape(timeOf(row.created_at))}</time></header>
      <dl>
        <div><dt>用途</dt><dd>${escape(String(row.purpose || '—'))}</dd></div>
        <div><dt>范围</dt><dd>${escape(String(row.scope || '—'))}</dd></div>
        <div><dt>预期产出</dt><dd>${escape(String(row.expected_output || '—'))}</dd></div>
        <div><dt>当前决定与原因</dt><dd>${escape(String(row.decision_reason || '—'))}</dd></div>
      </dl>
      ${row.original ? `<dl class="flat-project-request-original"><dt>原申请参数</dt><dd>${escape(String(row.original.project_id || '—'))} · ${escape(String(row.original.project_name || '—'))} / ${escape(String(row.original.group_id || '—'))} · ${escape(String(row.original.group_name || '—'))}</dd><dt>最终参数</dt><dd>${escape(String(row.project_id || '—'))} · ${escape(String(row.project_name || '—'))} / ${escape(String(row.group_id || '—'))} · ${escape(String(row.group_name || '—'))}</dd></dl>` : ''}
      ${status === 'approved' ? `<p class="flat-project-request-created"><b>创建结果</b> 项目 <code>${escape(String(row.project_id || '—'))}</code> · 主群 <code>${escape(String(row.group_id || '—'))}</code></p>` : ''}
    </article>`;
  }

  function agentApplicationsBlock() {
    const requests = state.agentApplications;
    const field = (name, label, placeholder, wide = false) => `<label class="${wide ? 'is-wide' : ''}"><span>${label}</span><input data-draft="agent-${name}" data-agent-field="${name}" placeholder="${escape(placeholder)}" ${requests.busy ? 'disabled' : ''}></label>`;
    return `<section class="flat-spec flat-agent-applications" data-agent-applications>
      <h3>发起建项目 / 建群申请</h3>
      <p class="flat-note">你只能提交申请，不能自行批准。提交后进入人工待批队列；失败不会清空已填内容。</p>
      <form data-agent-application-form class="flat-agent-application-form">
        ${field('project_id', '项目 ID', '例如 P-new-project')}
        ${field('project_name', '项目名称', '例如：新交付项目')}
        ${field('group_id', '主群 ID', '例如 G-new-project')}
        ${field('group_name', '主群名称', '例如：新交付项目主群')}
        ${field('purpose', '用途（必填）', '为什么需要这个项目', true)}
        ${field('scope', '范围（必填）', '允许做什么、明确不做什么', true)}
        ${field('expected_output', '预期产出（必填）', '批准后希望看到什么结果', true)}
        <button type="submit" data-act="submit-agent-application" ${requests.busy ? 'disabled' : ''}>${requests.busy ? '正在提交…' : '提交申请'}</button>
      </form>
      <div data-agent-application-error>
        ${requests.actionError ? `<p class="flat-project-request-error" role="alert">${escape(requests.actionError)}</p>` : ''}
        ${requests.error ? `<div class="flat-project-request-error" role="alert"><span>读取失败：${escape(requests.error)}。${requests.rows.length ? '已保留旧数据与当前输入。' : '当前输入仍保留。'}</span><button type="button" data-act="retry-agent-applications" ${requests.loading ? 'disabled' : ''}>重试</button></div>` : ''}
      </div>
      <section class="flat-agent-application-history" aria-label="我的申请状态">
        <h3>我的申请状态</h3>
        ${requests.rows.length
          ? `<div class="flat-agent-application-list">${requests.rows.map(agentApplicationRow).join('')}</div>`
          : !requests.loaded
            ? '<p class="flat-empty">正在读取我的申请…</p>'
            : requests.error
              ? ''
              : '<p class="flat-empty">你还没有提交过申请。</p>'}
      </section>
    </section>`;
  }

  async function submitAgentApplication() {
    const requests = state.agentApplications;
    if (requests.busy) return;
    const body = {};
    for (const name of AGENT_APPLICATION_FIELDS) {
      const input = root.querySelector(`[data-agent-field="${name}"]`);
      body[name] = String(input?.value || '').trim();
    }
    if (AGENT_APPLICATION_FIELDS.some((name) => !body[name])) {
      requests.actionError = '项目、主群、用途、范围和预期产出都要填写，当前内容已保留。';
      render();
      return;
    }
    requests.busy = true;
    requests.actionError = '';
    render();
    try {
      await api('/agent/project-creation-requests', body);
      const refreshed = await loadAgentApplications();
      if (!refreshed) throw new Error(`申请已提交，但列表刷新失败：${requests.error}`);
      for (const name of AGENT_APPLICATION_FIELDS) {
        dropDraft(`agent-${name}`);
        const input = root.querySelector(`[data-agent-field="${name}"]`);
        if (input) input.value = '';
      }
      requests.actionError = '';
    } catch (error) {
      // 不回填、不清空：失败时表单里的每个字都保持用户刚才填的样子。
      requests.actionError = String(error.message || error);
    } finally {
      requests.busy = false;
      render();
    }
  }

  function windowPane(harnessId) {
    const panel = document.createElement('section');
    panel.className = 'flat-detail flat-window';
    const info = (state.availability || []).find((item) => item.harness_id === harnessId) || null;
    // 这个项目里的成员：与左栏共用一份口径（平台持久化成员优先，空时回退本地）。
    const projectMembers = projectMemberIdSet();
    const name = harnessName(harnessId) || harnessId;
    // 它做过的活：现在是它的，**或者**最后领过它的是它（合入后平台会清空 owner，
    // 只看 now 会让窗口页永远是空的 —— 与任务表的归堆口径必须一致）。
    const mine = (state.tasks || []).filter((task) => {
      const holders = holderIds(task);
      return holders.now === harnessId || holders.before === harnessId;
    });
    const running = mine.filter((task) => isRunning(task));
    const done = mine.filter((task) => DONE_STATES.has(String(task.status)));
    const failed = mine.filter((task) => FAILED_STATES.has(String(task.status)));
    const isAssistant = isPlatformAssistantHarness({ harness_id: harnessId });

    const facts = [];
    facts.push(['状态', info ? windowStateText(info) : '未知']);
    // 还没在这个项目里的窗口：给一个「加入这个项目」——中途来的人也得能干活。
    const isMember = projectMembers.has(harnessId);
    // 管理员窗口与平台助手不算「要加进来的成员」，也不提供「移出项目」。
    const isAdminWindow = isAdministratorHarness({ harness_id: harnessId }, adminIdentity());
    const joinable =
      Boolean(info) && !isMember && !isAdminWindow && !isAssistant && info.status === 'online';
    const removableMember = isMember && !isAdminWindow && !isAssistant;
    if (info && info.model) facts.push(['使用的模型', info.model]);
    if (info && info.degraded) facts.push(['降级', '该窗口当前处于降级状态']);
    if (info && info.usable === false) {
      const why = (info.reasons || []).map((r) => r.detail || r.code).filter(Boolean).join('；');
      facts.push(['无法领取任务的原因', why || '平台未登记凭据']);
    }
    facts.push(['本项目里的任务', `${mine.length} 条（执行中 ${running.length}、已完成 ${done.length}、未完成 ${failed.length}）`]);
    if (info && info.last_task_id) {
      // 同一条口径：说这条活**现在**的状态，不是那条 attempt 行的旧状态。
      const status = String(info.last_task_status || info.last_attempt_status || '');
      facts.push([
        '最近一次尝试',
        `${info.last_task_id}（${STATE_LABEL[status] || status || '未知'}）`,
      ]);
    }

    panel.innerHTML = `
      <div class="flat-detail-head">
        <div>
          <h2>${escape(name)}</h2>
          <p class="flat-summary">${escape(windowStatusText(harnessId))}</p>
        </div>
        <div class="flat-detail-actions">
          ${state.memberAdded === harnessId ? '<span class="flat-note">已通知管理员</span>' : ''}
          ${isAssistant ? '<button type="button" data-act="assistant-detail">巡检与上报详情</button>' : ''}
          ${
            joinable
              ? `<button type="button" data-act="add-member" data-harness="${escape(harnessId)}">加入这个项目</button>`
              : ''
          }
          ${
            isMember
              ? `<span class="flat-note">已在这个项目里</span>${
                  removableMember
                    ? `<button type="button" data-act="remove-member" data-harness="${escape(harnessId)}" title="移出后不再算作本项目成员；已有任务与历史保留">移出项目</button>`
                    : ''
                }`
              : ''
          }
          ${
            isAssistant
              ? ''
              : `<button type="button" data-act="provision-window" data-harness="${escape(harnessId)}">让它能干活</button>
                 <button type="button" data-act="stop-window" data-harness="${escape(harnessId)}">停掉它的 worker</button>`
          }
        </div>
      </div>
      <dl class="flat-facts">${facts.map(([k, v]) => `<dt>${escape(k)}</dt><dd>${escape(v)}</dd>`).join('')}</dl>`;

    if (harnessId === applicantIdentity() && state.source === 'platform') {
      panel.insertAdjacentHTML('beforeend', agentApplicationsBlock());
      if (state.agentApplications.for !== harnessId && !state.agentApplications.loading) {
        state.agentApplications.for = harnessId;
        void loadAgentApplications().then(() => render());
      }
    }

    // 现在正在做什么：读它正在跑的那条活的实时日志（与任务详情同一个端点）。
    if (running.length) {
      const task = running[0];
      const box = document.createElement('section');
      box.className = 'flat-spec flat-live';
      box.innerHTML = `<h3>当前正在执行</h3>
        <p class="flat-note">${escape(task.title || task.task_id)}</p>
        <pre class="flat-output">正在读它写的日志…</pre>`;
      panel.append(box);
      api(`/tasks/${encodeURIComponent(task.task_id)}/output`).then((data) => {
        const raw = data && data.output ? data.output : data;
        const stdout = typeof raw === 'string' ? raw : String(raw?.stdout || raw?.text || '');
        const pre = box.querySelector('.flat-output');
        if (!pre) return;
        if (!stdout) {
          pre.textContent = '（尚无输出）';
          return;
        }
        const steps = recentSteps(stdout);
        pre.textContent = steps.length
          ? steps.map((step) => step.text).join('\n')
          : readableText(headlineText(parseTranscript(stdout))) || stdout.slice(-1500);
      }).catch(() => {
        const pre = box.querySelector('.flat-output');
        if (pre) pre.textContent = '（暂时无法读取其日志）';
      });
    } else {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = '该窗口当前没有进行中的任务。';
      panel.append(empty);
      // 「没在跑」时把**启动它的那条命令**摆出来。
      //
      // 走到这一步的人已经装好、登录好了，卡住他的最后一件事是"那我怎么让它开工"
      // —— 这句话以前只出现在启动脚本的控制台里，关掉就没了。命令就是仓库脚本用的
      // 那一条（见 start-demo.ps1 最后打印的那行），这里不另造一种写法。
      const offline = info && (info.live === false || info.status === 'offline');
      if (offline) {
        const group = (state.status && state.status.group_id) || '<分组>';
        const box = document.createElement('section');
        box.className = 'flat-spec';
        box.innerHTML = `<h3>它现在没在跑</h3>
          <p class="flat-note">在你自己的终端里启动它。令牌文件就是签发这个窗口令牌时保存的那个
          （本仓库的脚本按约定放在 <code>data\\${escape(harnessId)}.key</code>）。</p>
          <pre class="flat-output">python -m app.adapter.formal_worker --url http://127.0.0.1:8848 --token-file data\\${escape(harnessId)}.key --harness-id ${escape(harnessId)} --group ${escape(group)}</pre>
          <p class="flat-note">跑起来之后这个页面会显示它的在场状态；它领到活就能在这里看到实时输出。</p>`;
        panel.append(box);
      }
    }

    // 这个窗口的活：**详细清单**。每条一张可展开的卡片 —— 收起时是
    // 「状态 + 标题 + 做到第几次」，点开就是这条活完整的目标原文。
    if (mine.length) {
      const section = document.createElement('section');
      section.className = 'flat-spec';
      const list = document.createElement('div');
      list.className = 'flat-wtasks';
      for (const task of [...mine].reverse()) list.append(windowTaskCard(task));
      section.innerHTML = '<h3>它做过的任务（展开可查看任务详情）</h3>';
      section.append(list);
      panel.append(section);
    }

    // 它自己的 CLI 会话：干活有（上面的「当前正在执行」），**对话也要有**。
    //
    // 这个窗口就是一台真的 CLI（Claude Code / Codex / OpenCode / Pi / Qoder
    // / CodeBuddy）。它审阅方案时同样在跑自己的 CLI，同样说了话、调了工具 ——
    // 但那些输出以前不留，于是这个面板只剩平台的记录，看不到它自己的会话。
    panel.append(cliSessionsPanel(harnessId));

    // token 度量：**两笔账**，各管各的。
    //   · 额度池记的 —— 走额度池的调用，平台自己记的（consumer = `harness/<id>`）。
    //   · 成员自报的 —— 成员用自带模型跑的活，平台不在那条链路上，用量由成员自己的
    //     CLI 报上来，平台从它的原始输出里解析。
    const metrics = windowMetrics(harnessId);
    const poolEntry = metrics.entry;
    const reportedEntry = metrics.reported;
    if (poolEntry || reportedEntry) {
      const rows = [];
      if (poolEntry && Number(poolEntry.requests || 0) > 0) {
        const total = Number(poolEntry.prompt_tokens || 0) + Number(poolEntry.completion_tokens || 0);
        rows.push(
          [
            '额度池：消耗总 token',
            `${groupDigits(total)}（输入 ${groupDigits(poolEntry.prompt_tokens)} · 输出 ${groupDigits(poolEntry.completion_tokens)} · 命中缓存 ${groupDigits(poolEntry.cached_tokens)}）`,
          ],
          [
            '额度池：缓存命中率',
            poolEntry.cache_hit_rate == null
              ? '（无数据）'
              : `${Math.round(Number(poolEntry.cache_hit_rate) * 100)}%`,
          ],
          [
            '额度池：每秒生成 token',
            poolEntry.generation_rate == null
              ? '（无数据）'
              : `${poolEntry.generation_rate} token/秒`,
          ],
          [
            '额度池：最近一小时 token',
            metrics.lastHour
              ? `${groupDigits(Number(metrics.lastHour.prompt_tokens || 0) + Number(metrics.lastHour.completion_tokens || 0))}（${String(metrics.lastHour.at).slice(0, 13).replace('T', ' ')} 那个小时）`
              : '（这一小时没有记录）',
          ],
        );
      }
      if (reportedEntry && Number(reportedEntry.requests || 0) > 0) {
        const total =
          Number(reportedEntry.prompt_tokens || 0) + Number(reportedEntry.completion_tokens || 0);
        rows.push(
          [
            '成员自报：消耗总 token',
            `${groupDigits(total)}（输入 ${groupDigits(reportedEntry.prompt_tokens)} · 输出 ${groupDigits(reportedEntry.completion_tokens)} · 命中缓存 ${groupDigits(reportedEntry.cached_tokens)}）`,
          ],
          [
            '成员自报：缓存命中率',
            reportedEntry.cache_hit_rate == null
              ? '（无数据）'
              : `${Math.round(Number(reportedEntry.cache_hit_rate) * 100)}%`,
          ],
          [
            '成员自报：最近一小时 token',
            metrics.reportedHour
              ? `${groupDigits(Number(metrics.reportedHour.prompt_tokens || 0) + Number(metrics.reportedHour.completion_tokens || 0))}（${String(metrics.reportedHour.at).slice(0, 13).replace('T', ' ')} 那个小时）`
              : '（这一小时没有记录）',
          ],
        );
      }
      if (rows.length) {
        const box = document.createElement('section');
        box.className = 'flat-spec';
        box.innerHTML = `<h3>用量</h3>
          <dl class="flat-facts">${rows
            .map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(value)}</dd>`)
            .join('')}</dl>
          <p class="flat-note">两笔账各管各的：走额度池的调用由平台记账；成员用自带模型跑的那部分，用量由成员自己的 CLI 报上来，平台从它的原始输出里解析。命中率 = 命中缓存的 token ÷ 总输入（总输入含缓存）。认不出的写「无数据」，不填 0。</p>`;
        panel.append(box);
      }
    }

    // 该窗口使用的模型：自带，还是额度池里的某个模型。选了就照办。
    panel.append(modelChoiceBlock(harnessId));

    // 它的平台凭据：几条、哪条在用、哪些能收回。放在模型之后、动作记录之前 ——
    // 它回答的是"这个窗口凭什么能开工"，与"它做过什么"是前后两步。
    panel.append(windowCredentialsPanel(harnessId));

    // 它的轨迹：平台事件里 actor 是它的那几条。
    const trace = (state.events || [])
      .filter((event) => event.actor_id === harnessId)
      .slice(-8)
      .reverse();
    const traceBox = document.createElement('section');
    traceBox.className = 'flat-spec';
    traceBox.innerHTML = `<h3>它做过的动作</h3>
      <p class="flat-note">平台记录的本窗口动作：领取过哪些任务、做过哪些修改、何时出现问题。最新在前。</p>
      ${
        trace.length
          ? `<ol class="flat-events">${trace
              .map((event) =>
                eventRow(event, {
                  subject: taskTitleOf(event.aggregate_id),
                  jumpTaskId: knownTaskId(event.aggregate_id),
                }),
              )
              .join('')}</ol>`
          : '<p class="flat-empty">暂无动作记录。</p>'
      }`;
    panel.append(traceBox);

    return panel;
  }

  /**
   * 左栏窗口行右键：给这一家 Harness 再开一个窗口。
   *
   * 为什么在这里做：开屏那个清单只报"几家 Harness、各几个窗口"—— 那一步是
   * 决定"这个项目用谁"；具体再开几个窗口，是进了项目、看着这个项目的情况才
   * 决定的事。所以新增入口放在这里，右键那一家就行。
   *
   * 名字按人说的来：`<Harness 名> · 新增1`、`新增2`。
   */
  function addMemberMenu() {
    const menu = document.createElement('div');
    menu.className = 'flat-ctxmenu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    document.body.append(menu);
    let target = '';
    const close = () => {
      menu.hidden = true;
      target = '';
    };
    // 用 pointerdown 关，不用 click：右键之后浏览器还会补一个事件，
    // 用 click 会把**刚打开**的菜单立刻关掉（菜单弹不出来就是这么来的）。
    // pointerdown 时菜单还没建出来，所以这一下不会误关。
    document.addEventListener('pointerdown', (event) => {
      if (menu.hidden) return;
      if (menu.contains(event.target)) return;
      close();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
    window.addEventListener('resize', close);
    root.addEventListener('scroll', close, true);
    menu.addEventListener('click', (event) => {
      const button = event.target.closest('[data-ctx-add]');
      if (!button) return;
      const harnessId = target;
      close();
      if (harnessId) void addMemberWindow(harnessId);
    });
    return {
      open(harnessId, x, y) {
        target = harnessId;
        const brand = baseHarnessOf(harnessId);
        menu.innerHTML = `<button type="button" data-ctx-add>给「${escape(
          brandLabelOf(brand, harnessId),
        )}」再开一个窗口</button>`;
        menu.hidden = false;
        // 贴边时往里收一点，别让菜单跑到屏幕外。
        const rect = menu.getBoundingClientRect();
        const left = Math.min(x, window.innerWidth - rect.width - 8);
        const top = Math.min(y, window.innerHeight - rect.height - 8);
        menu.style.left = `${Math.max(8, left)}px`;
        menu.style.top = `${Math.max(8, top)}px`;
        const first = menu.querySelector('button');
        if (first) first.focus();
      },
      close,
    };
  }

  const memberMenu = addMemberMenu();

  /** 这一家 Harness 叫什么（名册里的登记名优先，否则退回来实例名去掉后缀）。 */
  function brandLabelOf(brand, sampleId) {
    // 品牌自己那条登记（`qoder` → 「Qoder CLI CN」）在平台的注册表里；
    // 窗口名单（availability）里只有实例，没有品牌这一条。
    const registered = (state.status && state.status.harnesses) || [];
    const own = registered.find((item) => String(item.harness_id || '') === brand);
    if (own && own.name) return own.name;
    const roster = (state.availability || []);
    const sample = roster.find((item) => String(item.harness_id || '') === sampleId);
    const name = String((sample && sample.name) || '');
    if (name) return name.split('·')[0].trim() || brand;
    return brand;
  }

  /**
   * 「让它能干活」：发凭据（没有的话）+ 起它自己的 worker（服务**这个项目所在的群**）。
   *
   * 这一步失败不能说成成功 —— 人以为窗口能用了，实际领不到活。所以结果照平台的原话报。
   */
  async function provisionWindow(harnessId, button) {
    const name = harnessName(harnessId) || harnessId;
    button.disabled = true;
    try {
      const started = await api('/harnesses/provision', { harness_id: harnessId });
      state.memberNote = started && started.started
        ? `${name} 已经能接活了：${String(started.note || '')}`
        : `${name}：${String((started && started.reason) || '它本来就在跑')}。`;
    } catch (error) {
      state.memberNote = `${name} 还没能开始干活：${String((error && error.message) || error)}`;
    }
    await refresh();
  }

  /**
   * 「停掉它的 worker」：先问一句，再说结果。
   *
   * 为什么不直接停：这是**杀本机进程**。停掉之后这个窗口立刻领不到活，而界面上看状态还是
   * 在线 —— 差别不在那一行里。所以必须先问，停了也要把"现在领不到活"说出来。
   */
  function askStopWindow(button, harnessId) {
    const name = harnessName(harnessId) || harnessId;
    const host = button.parentElement;
    if (!host || host.querySelector('[data-act="stop-window-confirm"]')) return;
    const box = document.createElement('span');
    box.className = 'flat-stop-confirm';
    box.innerHTML = `停掉 ${escape(name)} 的 worker？它马上领不到活。
      <button type="button" data-act="stop-window-confirm" data-harness="${escape(harnessId)}">确定停掉</button>
      <button type="button" data-act="stop-window-cancel">取消</button>`;
    host.append(box);
    button.disabled = true;
    host.querySelector('[data-act="stop-window-cancel"]')?.addEventListener('click', () => {
      box.remove();
      button.disabled = false;
    });
  }

  /** 真的要停：只停**办公室自己起的**那个；别人起的照实说不归这里管。 */
  async function stopWindow(harnessId, button) {
    const name = harnessName(harnessId) || harnessId;
    button.disabled = true;
    try {
      const result = await api('/harnesses/stop', { harness_id: harnessId });
      state.memberNote = result && result.stopped
        ? `${name} 的 worker 已经停掉（pid ${result.pid}）；它现在领不到活。`
        : `${name}：${String((result && result.reason) || '没有可停的 worker')}。`;
    } catch (error) {
      state.memberNote = `${name} 没能停掉：${String((error && error.message) || error)}`;
    }
    await refresh();
  }

  /**
   * 给这一家再开一个窗口：写进平台注册表，然后加进这个项目。
   *
   * 说清楚两件做不到的事（不假装）：新窗口**还没有凭据**、也**还没有 worker**
   * 在跑 —— 平台从浏览器里签不了凭据，也不会替人起进程。所以它注册完会显示
   * 「暂时无法领取任务」，要人按现有流程给它配凭据、起 worker。
   */
  async function addMemberWindow(harnessId) {
    const brand = baseHarnessOf(harnessId);
    const label = brandLabelOf(brand, harnessId);
    const roster = state.availability || [];
    // 同品牌已有的窗口：取一个没被占的号，再数一下已经叫「新增」的有几个。
    const used = new Set(
      roster
        .map((item) => String(item.harness_id || ''))
        .filter((id) => baseHarnessOf(id) === brand),
    );
    let slot = 1;
    while (used.has(`${brand}-member-${slot}`)) slot += 1;
    const instanceId = `${brand}-member-${slot}`;
    const created = roster.filter((item) =>
      String((item && item.name) || '').includes('新增'),
    ).length;
    const name = `${label} · 新增${created + 1}`;
    state.memberNote = '';
    try {
      await api('/harnesses', {
        source_harness_id: brand,
        instance_id: instanceId,
        name,
      });
    } catch (error) {
      state.error = `没能给「${label}」开新窗口：${String((error && error.message) || error)}`;
      render();
      return;
    }
    // 注册成功：先加进这个项目（与「加入这个项目」同一个动作），并**等它落盘**。
    // 成员关系没保存就不往下起 worker —— 不然界面说它能干活，它却不属于本项目。
    const joined = await addMemberToProject(instanceId);
    if (!joined.ok) {
      state.error = `新窗口已注册，但没能加进项目：${String(state.error || '未知原因').replace(/^加入失败：/, '')}`;
      await refresh();
      return;
    }
    // 再让它**真能干活**：没凭据就签发、没 worker 就起一个它自己的。
    // 这一步失败不能说成成功——人以为新窗口能用了，实际领不到活。
    try {
      const started = await api('/harnesses/provision', { harness_id: instanceId });
      state.memberNote = started && started.started
        ? `${name} 已经能接活了：${String(started.note || '')}`
        : `${name} 已加进项目；${String((started && started.reason) || '它本来就在跑')}。`;
    } catch (error) {
      state.memberNote = `${name} 已加进项目，但还没能开始干活：${String(
        (error && error.message) || error,
      )}（凭据或 worker 没起来，它现在领不到活）`;
    }
    // 开启通知管理员失败时保留 addMemberToProject 写下的错误，不能抹成成功。
    if (joined.notified) state.error = null;
    state.memberAdded = joined.notified ? instanceId : '';
    await refresh();
  }

  function body(filtered, pager) {
    const wrap = document.createElement('div');
    wrap.className = 'flat-body';
    wrap.append(conversations(), conversationPane(filtered, pager));
    return wrap;
  }

  /** 任务表：筛选、按人归堆、分页。（现在住在中间那一栏） */
  function taskTable(filtered, pager) {
    const list = document.createElement('section');
    list.className = 'flat-tasks';
    // 一条任务都没有时，「全部 / 待领取 / 执行中 / 按人 / 排序 / 每页」全是**没有对象的
    // 开关**：第一次用的人一进来先面对八个按钮，却不知道该按哪个。没有活可筛就收起来。
    const hasAnyTask = (state.tasks || []).length > 0;
    const bar = document.createElement('div');
    bar.className = 'flat-taskbar';
    const filters = document.createElement('div');
    filters.className = 'flat-filters';
    for (const [key, label] of [
      ['all', '全部'],
      ['waiting', '待领取'],
      ['active', '执行中'],
      ['review', '待处理'],
      ['help', '待协助'],
      ['failed', '未完成'],
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-pressed', String(state.filter === key));
      button.addEventListener('click', () => {
        state.filter = key;
        state.page = 1;
        render();
      });
      filters.append(button);
    }
    bar.append(filters);

    // 排序与每页条数：人自己决定先看哪一片。
    const sortWrap = document.createElement('div');
    sortWrap.className = 'flat-sort';
    const sortLabel = document.createElement('label');
    sortLabel.setAttribute('for', 'flatSort');
    sortLabel.textContent = '排序';
    const sortSelect = document.createElement('select');
    sortSelect.id = 'flatSort';
    for (const [value, label] of [
      ['updated', '最近更新'],
      ['status', '状态紧急度'],
      ['attempts', '尝试次数'],
      ['title', '标题'],
    ]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      option.selected = state.sort === value;
      sortSelect.append(option);
    }
    const sizeLabel = document.createElement('label');
    sizeLabel.setAttribute('for', 'flatPageSize');
    sizeLabel.textContent = '每页';
    const sizeSelect = document.createElement('select');
    sizeSelect.id = 'flatPageSize';
    for (const value of [20, 50, 200]) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = String(value);
      option.selected = Number(state.pageSize) === value;
      sizeSelect.append(option);
    }
    sortWrap.append(sortLabel, sortSelect, sizeLabel, sizeSelect);

    // 两种看法：**按人**归堆（谁忙谁闲）or 平铺按时间排。
    // 默认按人 —— 办公室的日常问题是"今天该找谁""这个窗口是不是压了一堆活"，
    // 这两个问题按状态排答不上来。
    const viewWrap = document.createElement('div');
    viewWrap.className = 'flat-view';
    for (const [value, label] of [['person', '按人'], ['time', '按时间']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-pressed', String(state.groupBy === value));
      button.addEventListener('click', () => {
        state.groupBy = value;
        state.page = 1;
        render();
      });
      viewWrap.append(button);
    }

    // 工具（看法、排序、每页）排成一行靠右，别各占一行散在下面。
    const tools = document.createElement('div');
    tools.className = 'flat-tools';
    tools.append(viewWrap, sortWrap);
    bar.append(tools);

    if (hasAnyTask) list.append(bar);

    if (!filtered.length) {
      const loadFailed = Boolean(state.error) && !state.loaded && !hasAnyTask;
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = loadFailed
        ? '任务暂时无法读取，请重试；这与项目中没有任务不同。'
        : hasAnyTask
          ? '当前筛选条件下没有任务。'
          : '当前项目暂无任务。'
      list.append(empty);
      if (hasAnyTask || loadFailed) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'flat-back';
        action.dataset.act = loadFailed ? 'retry-refresh' : 'show-all-tasks';
        action.textContent = loadFailed ? '重新读取任务' : '查看全部任务';
        list.append(action);
      }
      if (!hasAnyTask && !loadFailed) {
        // 一个任务都没有时，这一栏是**最大的一块空白**，也是第一次用的人最先看的
        // 地方：把三步（装 CLI → 登录 → 配置目标）整块摆在这里，而不是只留一个按钮。
        list.append(firstRunPanel());
      }
    }

    // 列表：按「人」归堆（默认），或者平铺按时间排。
    if (state.groupBy === 'person') {
      for (const group of groupByPerson(filtered)) {
        const box = document.createElement('section');
        box.className = 'flat-group';
        box.dataset.group = group.key || 'none';
        const mood = groupMood(group);
        const facts = groupFacts(group);
        const head = document.createElement('header');
        head.className = 'flat-group-head';
        head.innerHTML = `
          <span class="flat-group-name">${escape(group.name)}</span>
          <span class="flat-group-mood ${mood.kind}">${escape(mood.text)}</span>
          ${facts ? `<span class="flat-group-facts">${escape(facts)}</span>` : ''}`;
        box.append(head);
        const groupBody = document.createElement('div');
        groupBody.className = 'flat-group-body';
        for (const task of group.tasks) groupBody.append(taskRow(task, { hideWho: Boolean(group.key) }));
        box.append(groupBody);
        list.append(box);
      }
    } else {
      for (const task of filtered) list.append(taskRow(task));
    }
    const pagerBar = document.createElement('div');
    pagerBar.className = 'flat-pager';
    const from = pager.total ? pager.start + 1 : 0;
    const to = Math.min(pager.start + pager.size, pager.total);
    pagerBar.innerHTML = `
      <span>第 ${from}–${to} 条，共 ${pager.total} 条${pager.all !== pager.total ? `（本筛选内 ${pager.total} / 全部 ${pager.all}）` : ''}</span>
      <span class="flat-pager-btns">
        <button type="button" data-act="page-prev" ${state.page <= 1 ? 'disabled' : ''}>上一页</button>
        <span>${state.page} / ${pager.pages}</span>
        <button type="button" data-act="page-next" ${state.page >= pager.pages ? 'disabled' : ''}>下一页</button>
      </span>`;
    // 没有东西可翻的时候，这一行只剩「第 0–0 条，共 0 条」和两个点不动的按钮。
    if (hasAnyTask) list.append(pagerBar);

    return list;
  }

  /**
   * 详情上方的紧凑活列表：换看另一条活不用先回任务表。
   *
   * 用的是**任务表同一份筛选结果**（state.filtered）—— 详情里不该摆着
   * 一条被筛选掉的活。超过 12 条只摆前 12 条，剩下的说一句。
   */
  function taskSwitcherHtml() {
    const all = state.filtered || [];
    const current = state.selected ? state.selected.task_id : '';
    let list = all.slice(0, 12);
    // 当前正在看的那条**必须在列表里**：它排在 12 条之外的话，既不会被标出来，
    // 也点不回来。把它换到末位。
    if (current && !list.some((task) => task.task_id === current)) {
      const hit = all.find((task) => task.task_id === current);
      if (hit) list = [...list.slice(0, 11), hit];
    }
    if (list.length < 2) return '';
    const more = all.length - list.length;
    return `<section class="flat-switcher">
      <p class="flat-note">本项目的任务（点选即可切换）</p>
      <div class="flat-switcher-row">${list
        .map(
          (task) => `<button type="button" class="flat-switch${
            task.task_id === current ? ' is-on' : ''
          }" data-open-task="${escape(task.task_id)}">
            <b>${escape(titleParts(task).main || task.title || task.task_id)}</b>
            <span>${escape(STATE_LABEL[task.status] || task.status)}</span>
          </button>`,
        )
        .join('')}</div>
      ${more > 0 ? `<p class="flat-note">还有 ${more} 条，用「← 返回任务表」看全部。</p>` : ''}
    </section>`;
  }

  /**
   * 这一版人确认过没有 —— 读回 `task_decisions` 里那条 `approved_release` 留痕。
   *
   * 为什么要读回来：默认通过意味着"不打回就是同意"，如果界面上确认完什么也不变，人下次
   * 打开这条活还是看到同一颗按钮，会以为自己没点过（或者重复点）。痕迹要看得见才算留住了。
   */
  function releaseConfirmation() {
    const raw = state.detail && state.detail.decisions;
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.decisions) ? raw.decisions : [];
    const hit = rows.find((row) => String(row?.scope || '') === 'approved_release');
    return hit || null;
  }

  /**
   * 审阅通过了，人还留着一次否决权（R10 §10 的 `approved → changes_requested`）。
   *
   * 口径（人拍的）：**默认通过** —— approved 之后合入照常走，不必等人点"同意"；但"人真的
   * 看过并点头"这件事要留痕（`task_decisions` 的 `approved_release`），否则事后分不清
   * "人看过"和"人没看"。所以这一块两颗按钮各管一头：确认**只留痕、不改状态**，
   * 打回才会动状态。理由只在打回时必填。
   */
  function approvedReviewBlock(task) {
    if (String(task.status || '') !== 'approved') return '';
    const confirmed = releaseConfirmation();
    const confirmedLine = confirmed
      ? `<p class="flat-note">${escape(String(confirmed.actor || '你'))} 已确认这一版可以合入${
          confirmed.answer && String(confirmed.answer) !== 'confirmed'
            ? `：${escape(String(confirmed.answer))}`
            : '（没写备注）'
        }。合入照常进行。</p>`
      : '';
    return `<section class="flat-spec flat-approved">
      <h3>管理员审过了，这一版默认放行</h3>
      <p class="flat-note">合入会照常进行，不需要你再点一次「同意」。${
        confirmed ? '' : '不过留一条「我看过」的痕迹，事后能分清是人点头放行的、还是没人看就过了。'
      }</p>
      ${confirmedLine}
      ${
        confirmed
          ? ''
          : `<label class="flat-alloc-reason">确认的话可以写一句依据（选填）
               <input type="text" data-approved-note maxlength="200" placeholder="例：验收标准第 1~3 条我核过了">
             </label>
             <div class="flat-alert-pick">
               <button type="button" data-act="confirm-release" data-task="${escape(task.task_id)}">我确认，可以合入</button>
             </div>`
      }
      <p class="flat-note">若你不同意，写清原因打回 —— 它会回到返修，原因会记进这条活的记录里。</p>
      <label class="flat-alloc-reason">不同意的话，写清为什么
        <input type="text" data-approved-reason maxlength="200" placeholder="例：第 3 条验收标准没对上">
      </label>
      <div class="flat-alert-pick">
        <button type="button" data-act="return-for-changes" data-task="${escape(task.task_id)}" data-confirm="0">打回返工</button>
      </div>
      <p class="flat-trouble-error" data-approved-error></p>
    </section>`;
  }

  /**
   * 这条活定给了谁 —— 以及**能不能撤回**。
   *
   * 为什么要有这一块：裁决是单向的（一轮一任务一条裁决），定错人、或者对方一直不接，
   * 以前界面上没有任何退路，只能去 CLI 调 `/revoke`。后端那条边早就有了（`assignment:revoke`，
   * 只覆盖尚未 Claim 的分配），缺的是"看得见 + 能点"。
   *
   * 为什么撤销只在这里、不在「需要你处理」那一列：撤一份授权是**纠错**，不是待办 ——
   * 待办会一直在那儿，而"这条活当初定给谁"只有点开这条活才说得清。
   */
  function assignmentBlock(task) {
    const data = state.assignment;
    if (!data || !data.assignment) return '';
    const item = data.assignment;
    const who = harnessName(item.harness_id) || item.harness_id || '某个窗口';
    const claimed = Boolean(item.claimed_at);
    const stateLabel = CLAIM_STATE_LABEL[String(item.state || '')] || String(item.state || '');
    const revocable = Boolean(data.revocable);
    const verdict = claimed
      ? '这条活已经开工了：撤销只覆盖**还没被接走**的分配。要收口请用上面的取消或释放。'
      : revocable
        ? '撤销只是收回这份授权：不动产出、不删任务，撤完这条活要重新裁决。'
        : '这份分配现在撤不了（状态已经变了）。刷新一下再看。';
    return `<section class="flat-spec flat-assignment" data-assignment="${escape(item.allocation_id || '')}">
      <h3>这条活定给了谁</h3>
      <p>${escape(who)} · ${escape(stateLabel)}${claimed ? ' · 已开工' : ' · 还没开工'}</p>
      <p class="flat-note">${verdict}</p>
      ${
        revocable && !claimed
          ? `<label class="flat-alloc-reason">撤销理由（必填；事后要能回答"当时为什么撤"）
               <input type="text" data-assignment-reason maxlength="200" placeholder="例：定错人了，改给另一个窗口">
             </label>
             <div class="flat-alert-pick">
               <button type="button" data-act="alloc-revoke" data-task="${escape(task.task_id)}" data-confirm="0">撤销这份授权</button>
             </div>`
          : ''
      }
      <p class="flat-trouble-error" data-assignment-error></p>
    </section>`;
  }

  function currentHumanIdentity() {
    return String(state.status?.operator || 'office-operator');
  }

  async function loadExperiences(taskId = state.selected?.task_id) {
    const id = String(taskId || '');
    const panel = state.experiences;
    if (!id || panel.taskId !== id || panel.loading) return;
    panel.loading = true;
    panel.error = '';
    panel.actionError = '';
    render();
    try {
      const [candidates, injection] = await Promise.all([
        experienceApi(`/tasks/${encodeURIComponent(id)}/experiences`),
        experienceApi('/experience-injection'),
      ]);
      if (!Array.isArray(candidates?.experiences)) throw new Error('平台回包缺少 experiences');
      if (typeof injection?.enabled !== 'boolean') throw new Error('平台回包缺少总开关状态');
      if (panel.taskId !== id) return;
      panel.data = candidates;
      panel.injection = injection;
      panel.loaded = true;
    } catch (error) {
      if (panel.taskId === id) panel.error = String(error.message || error);
    } finally {
      if (panel.taskId === id) {
        panel.loading = false;
        render();
      }
    }
  }

  async function decideExperience(button) {
    const panel = state.experiences;
    const taskId = String(state.selected?.task_id || '');
    const experienceId = String(button.dataset.experience || '');
    const action = String(button.dataset.decision || '');
    if (!taskId || panel.taskId !== taskId || !experienceId || panel.busy) return;
    if (!['confirm', 'ignore', 'revoke'].includes(action)) return;
    panel.busy = `${experienceId}:${action}`;
    panel.actionError = '';
    render();
    try {
      await experienceApi(
        `/tasks/${encodeURIComponent(taskId)}/experiences/${encodeURIComponent(experienceId)}/decision`,
        { action, decided_by: currentHumanIdentity() },
      );
    } catch (error) {
      if (panel.taskId === taskId) {
        panel.busy = '';
        panel.actionError = `经验操作失败：${String(error.message || error)}`;
        render();
      }
      return;
    }
    if (panel.taskId !== taskId) return;
    panel.busy = '';
    await loadExperiences(taskId);
  }

  async function toggleExperienceInjection() {
    const panel = state.experiences;
    const taskId = String(state.selected?.task_id || '');
    if (!taskId || panel.taskId !== taskId || !panel.injection || panel.busy) return;
    const enabled = !panel.injection.enabled;
    panel.busy = 'switch';
    panel.actionError = '';
    render();
    try {
      await experienceApi('/experience-injection', {
        enabled,
        decided_by: currentHumanIdentity(),
      });
    } catch (error) {
      if (panel.taskId === taskId) {
        panel.busy = '';
        panel.actionError = `总开关操作失败：${String(error.message || error)}`;
        render();
      }
      return;
    }
    if (panel.taskId !== taskId) return;
    panel.busy = '';
    await loadExperiences(taskId);
  }

  function experiencesBlock(task) {
    const panel = state.experiences;
    const taskId = String(task.task_id || '');
    const items = panel.loaded && Array.isArray(panel.data?.experiences) ? panel.data.experiences : [];
    const disabled = panel.loading || Boolean(panel.busy);
    const enabled = panel.injection?.enabled === true;
    const switchBlock = panel.loaded && panel.injection
      ? `<div class="flat-experience-switch">
          <p class="flat-note" data-experience-switch-status>总开关：<b>${enabled ? '已开启' : '已关闭'}</b>（默认关闭）。${enabled ? '仅已确认经验会注入。' : '当前不注入任何候选经验。'}</p>
          <button type="button" data-act="toggle-experience-injection" aria-pressed="${enabled ? 'true' : 'false'}" ${disabled ? 'disabled' : ''}>${panel.busy === 'switch' ? '正在更新…' : enabled ? '关闭总开关' : '开启总开关'}</button>
        </div>`
      : '';
    const rows = items.map((item) => {
      const id = String(item.experience_id || '');
      const confirmation = item.confirmation && typeof item.confirmation === 'object' ? item.confirmation : null;
      const status = String(confirmation?.status || 'pending');
      const statusLabel = {
        pending: '未确认',
        confirmed: '已确认',
        ignored: '已忽略',
        revoked: '已撤销',
      }[status] || status;
      const statusClass = ['confirmed', 'ignored', 'revoked'].includes(status) ? ` is-${status}` : '';
      const source = [item.source || '未记录', item.source_task_id ? `任务 ${item.source_task_id}` : '']
        .filter(Boolean)
        .join(' · ');
      const decisionFact = confirmation
        ? `${confirmation.decided_by || '未记录操作人'} · ${timeOf(confirmation.decided_at)}`
        : '尚未人工确认，默认不注入。';
      const actionButton = (action, label) => {
        const busy = panel.busy === `${id}:${action}`;
        return `<button type="button" data-act="experience-decision" data-experience="${escape(id)}" data-decision="${action}" aria-label="${label}经验 ${escape(id)}" ${disabled ? 'disabled' : ''}>${busy ? '正在提交…' : label}</button>`;
      };
      return `<article class="flat-experience${statusClass}" data-experience-row="${escape(id)}">
        <header><span class="flat-experience-status">${escape(statusLabel)}</span><span class="flat-mono" title="经验编号 ${escape(id)}">${escape(id)}</span></header>
        <dl>
          <div><dt>根因</dt><dd>${escape(item.root_cause || '—')}</dd></div>
          <div><dt>做法</dt><dd>${escape(item.action || '—')}</dd></div>
          <div><dt>最近结果</dt><dd>${escape(item.result || '—')}</dd></div>
          <div><dt>出现次数</dt><dd>${escape(item.occurrence_count ?? 0)} 次</dd></div>
          <div><dt>来源</dt><dd>${escape(source)}</dd></div>
          <div><dt>确认状态</dt><dd>${escape(statusLabel)} · ${escape(decisionFact)}</dd></div>
        </dl>
        <div class="flat-experience-actions">
          ${status === 'confirmed'
            ? actionButton('revoke', '撤销')
            : `${actionButton('confirm', '确认注入')}${actionButton('ignore', '忽略')}`}
        </div>
      </article>`;
    }).join('');
    return `<section class="flat-spec flat-experiences" data-experiences="${escape(taskId)}" aria-busy="${panel.loading ? 'true' : 'false'}">
      <div class="flat-experience-head">
        <div><h3>候选经验</h3><p class="flat-note">注入层级：管理员派单。默认不注入；只有总开关开启且单条经验已确认，才会进入派单提示。</p></div>
        ${panel.loaded ? `<button type="button" data-act="refresh-experiences" ${disabled ? 'disabled' : ''}>${panel.loading ? '正在刷新…' : '刷新候选'}</button>` : ''}
      </div>
      ${!panel.loaded && !panel.loading && !panel.error
        ? '<button type="button" class="flat-experience-load" data-act="load-experiences">加载候选经验</button>'
        : ''}
      ${panel.loading ? '<p class="flat-empty" role="status">正在读取候选经验和总开关…</p>' : ''}
      ${panel.error ? `<div class="flat-experience-error" data-experience-error role="alert"><span>候选经验读取失败：${escape(panel.error)}${panel.loaded ? '；以下保留上次成功读取的数据。' : ''}</span><button type="button" data-act="retry-experiences" ${panel.loading ? 'disabled' : ''}>重试</button></div>` : ''}
      ${panel.actionError ? `<div class="flat-experience-error" data-experience-action-error role="alert"><span>${escape(panel.actionError)}</span></div>` : ''}
      ${switchBlock}
      ${panel.loaded && !items.length && !panel.loading ? '<p class="flat-empty" data-experience-empty>暂无候选经验。</p>' : ''}
      ${items.length ? `<div class="flat-experience-list">${rows}</div>` : ''}
    </section>`;
  }

  function detail() {
    const panel = document.createElement('section');
    panel.className = 'flat-detail';
    if (!state.selected) {
      const hint = document.createElement('p');
      hint.className = 'flat-empty';
      hint.textContent = '选择一条任务以查看其规格、动作记录与 CLI 原话。';
      panel.append(hint);
      return panel;
    }
    const task = state.selected;
    const detailData = state.detail || {};
    const rawEvents = detailData.events;
    const events = Array.isArray(rawEvents)
      ? rawEvents
      : Array.isArray(rawEvents?.events)
        ? rawEvents.events
        : [];
    const diff = detailData.diff || {};
    const files = Array.isArray(diff.files) ? diff.files : [];
    const spec = detailData.task?.spec || {};
    const acceptance = Array.isArray(spec.acceptance)
      ? spec.acceptance.map((item) => item.description || JSON.stringify(item)).join('；')
      : spec.acceptance || '';
    const paths = Array.isArray(spec.exclusive_paths) ? spec.exclusive_paths : [];
    // 验收字段在任务行上（列表已由网关放行）；详情里那条任务更全，同 id 时以它为准。
    const detailTask = detailData.task && detailData.task.task_id === task.task_id ? detailData.task : null;
    const acceptanceTask = detailTask ? { ...task, ...detailTask } : task;

    panel.innerHTML = `
      <button type="button" class="flat-back" data-act="back-tasks">← 返回任务表</button>
      ${taskSwitcherHtml()}
      <div class="flat-detail-head">
        <div>
          <span class="flat-chip flat-chip-${escape(task.status)}">${escape(STATE_LABEL[task.status] || task.status)}</span>
          <h2>${escape(titleParts(task).main)}</h2>
          ${titleParts(task).sub ? `<p class="flat-detail-sub">${escape(titleParts(task).sub)}</p>` : ''}
          <p class="flat-summary">${escape(statusSentence(task))}</p>
          <p class="flat-mono">${escape(detailHolds(task))}</p>
        </div>
        <div class="flat-detail-actions">${humanActions(task)}</div>
      </div>
      ${lineageBlock(task)}
      ${assignmentBlock(task)}
      ${experiencesBlock(task)}
      ${approvedReviewBlock(task)}
      ${acceptanceRecordBlock(acceptanceTask)}
      ${spec.goal ? `<section class="flat-spec"><h3>任务目标</h3><p>${escape(spec.goal)}</p></section>` : ''}
      ${handoffBlock(spec)}
      ${acceptance ? `<section class="flat-spec"><h3>验收标准</h3><p>${escape(acceptance)}</p></section>` : ''}
      ${paths.length ? `<section class="flat-spec"><h3>允许修改的路径</h3><ul>${paths.map((p) => `<li><code>${escape(p)}</code></li>`).join('')}</ul></section>` : ''}
      ${files.length ? `<section class="flat-spec"><h3>这次改了什么</h3><ul>${files.map((f) => `<li><code>${escape(typeof f === 'string' ? f : f.path || JSON.stringify(f))}</code></li>`).join('')}</ul></section>` : ''}
      <section class="flat-spec"><h3>动作记录</h3>
        <p class="flat-note">${events.length ? `一共 ${events.length} 步，新的在最上面。点开每一步看细节。` : '暂无记录。'}</p>
        <ol class="flat-events">${events
          .slice(-(state.allEvents ? events.length : 14))
          .reverse()
          .map(eventRow)
          .join('')}</ol>
        ${events.length > 14
          ? `<button type="button" data-act="events-all">${state.allEvents ? '只看最近 14 条' : `看全部 ${events.length} 条`}</button>`
          : ''}
      </section>
      ${isFailed(task) ? failureLog(task) : ''}
      ${showLiveOutput() ? liveOutputBlock() : ''}
      <details class="flat-tech">
        <summary>技术信息（任务编号等）</summary>
        <p>任务编号 ${escape(task.task_id)}</p>
      </details>
      <p class="flat-detail-foot">以上就是该任务的全部记录。想看整体，去右栏的「待办事项」和「查看成员执行情况」。</p>`;
    return panel;
  }

  /**
   * 路径只留文件名。
   *
   * 界面上印一整条 `C:\path\to\repo\.worktrees\mavis\data\...`
   * 是给写代码的人看的，不是给看进度的人看的 —— 而且它把整张卡片撑变形了。
   * 完整路径留在 title 里（鼠标悬上去能看到）。
   */
  function fileNameOf(path) {
    const text = String(path || '').trim();
    if (!text) return '';
    const parts = text.split(/[\\/]/);
    return parts[parts.length - 1] || text;
  }

  /**
   * 相对时间：「5 天前」比「2026/10/19 04:59:31」好读。
   * 超过一周才给绝对时间 —— 那时候"几周前"也没多大意义了。
   */
  function timeAgo(value) {
    const when = new Date(value);
    if (Number.isNaN(when.getTime())) return '';
    const seconds = Math.max(0, (Date.now() - when.getTime()) / 1000);
    if (seconds < 60) return '刚刚';
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
    if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)} 天前`;
    return timeOf(value);
  }

  /**
   * 黑板上的「已做多久」：从**当前那次领取**算起（平台的 `task_claims.claimed_at`）。
   * 没有 claimed_at 就是没有计时起点（还没人领，或已经交出去了），页面显示「—」；
   * 起点在未来（两边时钟偏差）也按「—」处理 —— 不显示 0 分钟，更不显示负数。
   */
  function workedFor(task) {
    if (!task.claimed_at) return '';
    const start = new Date(task.claimed_at);
    if (Number.isNaN(start.getTime())) return '';
    const seconds = (Date.now() - start.getTime()) / 1000;
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    if (seconds < 60) return '已做 <1 分钟';
    if (seconds < 3600) return `已做 ${Math.floor(seconds / 60)} 分钟`;
    if (seconds < 86400) return `已做 ${Math.floor(seconds / 3600)} 小时`;
    return `已做 ${Math.floor(seconds / 86400)} 天`;
  }

  /**
   * 列表里的标题：**去掉项目名前缀**。
   *
   * 平台给的任务标题是「项目名 · 任务名」，那是给跨项目的地方看的。在这个
   * 页面里每条都带一遍同样的前缀，只会让真正的任务名淹没在重复里 ——
   * 页面顶上已经写了这是哪个项目。
   */
  function listTitle(task) {
    const title = String(task.title || task.task_id);
    const name = String((state.scope && state.scope.name) || '').trim();
    const prefix = name ? `${name} · ` : '';
    const trimmed = prefix && title.startsWith(prefix) ? title.slice(prefix.length) : title;
    // 平台的任务标题是「项目名 · 任务名」。scope 手里只有项目 id，对不上名字时
    // 就按**第一段**剥 —— 否则一屏里三条任务顶着同一个长标题，像复制粘贴的。
    const withoutProject =
      trimmed === title && title.includes(' · ') ? title.slice(title.indexOf(' · ') + 3).trim() : trimmed;
    return stripHarnessSuffix(withoutProject);
  }

  /**
   * 标题末尾的「（qoder）」这种窗口名：详情里已经说清是谁做的，
   * 列表里再挂一遍只是噪音 —— 而且它是机器名，不是标题的一部分。
   */
  function stripHarnessSuffix(title) {
    const roster = (state.status && state.status.harnesses) || [];
    const known = new Set();
    for (const item of roster) {
      if (item && item.harness_id) known.add(String(item.harness_id));
      if (item && item.name) known.add(String(item.name));
    }
    const match = /[（(]([^（()）]{1,40})[）)]\s*$/.exec(title);
    if (!match) return title;
    const inner = match[1].trim();
    if (!known.has(inner)) return title;
    return title.slice(0, match.index).trim();
  }

  /**
   * 失败原因说人话。
   *
   * 平台给的答案优先（`POST /wording/translate`）—— 那是这些文本的出处；
   * 平台够不着时用本地兜底。兜底认不出的**原样留着**（宁可原样，也不要编一个
   * 错的说法）。
   */
  //: 成员 worker 写进事件里的那几句固定英文 → 人话。认不出的照原样（不猜）。
  const FAILURE_DETAIL_TEXT = {
    'the harness cli failed before it could deliver': '编程工具自己退出了，没交出改动',
    'the platform refused the submission (out of scope)': '平台拒收：改动超出了工单允许的范围',
  };

  //: 失败类名 → 人话（`human_failure_reason` 会写成 `CliFailed：<工具原话>`）。
  const FAILURE_CLASS_TEXT = {
    CliFailed: '编程工具报错',
    HarnessTimeout: '执行超时',
    GitError: '仓库操作失败',
    WorktreeCapacityExceeded: '没有空闲工位',
    HarnessLeaseLost: '租约已失效',
  };

  function reasonText(reason) {
    const text = String(reason || '').trim();
    if (!text) return '';
    // 先认**已知的机器句式**，再问平台。顺序不能反：平台的译文缓存里可能就存着
    // 原文（它同样没处理这条），那样整句带着 40 位 sha 直接透到列表上。
    // 2026-11-26 走查：同一条原因重复 6 行，每行拖一个 sha，行高是别人的两倍。
    if (/no committed change against base/i.test(text)) {
      return '这一轮没提交任何改动（说了内容，但改动没落到工作树）';
    }
    if (/uncommitted changes?:/i.test(text)) {
      return '这一轮有改动没提交（工作树里还留着未提交的文件）';
    }
    // `平台接收了这个窗口的交付：…` 这层前缀是投递链路的说法，人只需要后半句。
    const delivered = /^平台接收了这个窗口的交付[：:]\s*/.exec(text);
    if (delivered) {
      return reasonText(text.slice(delivered[0].length));
    }
    const fromPlatform = translated(text);
    if (fromPlatform) return fromPlatform;
    // 成员 worker 包过的失败原因：`retryable failure (CliFailed): the harness CLI
    // failed before it could deliver`。整句是给日志看的，人只关心"这一轮成没成、
    // 还有没有下一次"。里面那几句固定英文按意思说，认不出的照原样留着（别编）。
    const retry = /^retryable failure\s*\(([^)]+)\)\s*[:：]\s*(.*)$/i.exec(text);
    if (retry) {
      const raw = retry[2].trim();
      const why = FAILURE_DETAIL_TEXT[raw.toLowerCase()] || raw;
      return why ? `这一轮没跑成（可重试）：${why}` : '这一轮没跑成（可重试）';
    }
    // `human_failure_reason` 的写法：`CliFailed：<工具自己说的那句>`。
    const named = /^(CliFailed|HarnessTimeout|GitError|WorktreeCapacityExceeded|HarnessLeaseLost)\s*[:：]\s*(.*)$/.exec(text);
    if (named) {
      const label = FAILURE_CLASS_TEXT[named[1]] || '执行失败';
      const detail = named[2].trim();
      return detail ? `${label}：${detail}` : label;
    }
    const worker = /^formal worker error:\s*(\w+)/i.exec(text);
    if (worker) return `平台内部出错了（${worker[1]}）`;
    const exit = /^harness CLI exited (\d+)$/.exec(text);
    if (exit) return `窗口命令已退出（退出码 ${exit[1]}）`;
    if (/^harness timeout:/.test(text)) return '窗口执行超时，未在时限内完成';
    if (/quota|rate.?limit|insufficient/i.test(text)) return '额度已用尽';
    if (/^(provider|upstream)/i.test(text)) return '模型服务异常';
    return text;
  }

  /** 事件名说人话：平台翻过就用平台的，没翻过用本地那张表。 */
  function eventName(event) {
    const name = String(event?.event_name || '');
    if (!name) return '';
    return translated(name) || eventLabelLocal(name);
  }

  /**
   * 一句话：**这条活现在怎么样了**。
   *
   * 状态词是给筛选和计数用的（"等你处理"），但选中一条活之后，人想知道的是
   * "所以现在该怎么办"。这句话就是那个答案。
   */
  function statusSentence(task) {
    const who = whoHolds(task);
    const failure = reasonText(task.last_failure?.reason);
    switch (String(task.status)) {
      case 'awaiting_human':
        return '该任务正在等待你的回答。回答后将交回执行成员继续处理。';
      case 'escalated':
        return '该任务已阻塞，平台已转交由你处理：可重新分派，或直接取消。';
      case 'ready':
        return '该任务尚无人领取。可请管理员分派。';
      case 'queued':
        return '该任务正在排队，等待可用资源。';
      case 'claimed':
        return '已有人领取，正在准备执行。';
      case 'in_progress':
        return `${who.now || '有人'}正在执行该任务。`;
      case 'verifying':
        return '已完成提交，正在自动校验结果。';
      case 'awaiting_review':
        return '已完成提交，正在等待审核。';
      case 'changes_requested':
        return '审核方要求返工，正在退回。';
      case 'approved':
        return '审核通过，正在合入主分支。';
      case 'merging':
        return '正在合入主分支。';
      case 'merged':
        return '已合入主分支，任务完成。';
      case 'abandoned':
        return failure ? `任务已放弃：${failure}` : '任务已放弃。';
      case 'stale':
        return '执行窗口失联，任务已阻塞。';
      case 'cancelled':
        return '任务已取消，不会再继续执行。';
      case 'plan_drift':
        return '需求已变更，该任务需重新确认。';
      case 'impl_drift':
        return '执行结果与需求不符，需人工确认。';
      case 'blocked':
        return '该任务因异常无法继续。';
      case 'needs_help':
        return '执行成员正在求助，等待协助。';
      case 'reclaiming':
        return '正在重新分派该任务。';
      case 'draft':
        return '任务还在方案里：方案被人批准之后它才会放出来。';
      case 'draft_rejected':
        return '这条任务所在的方案被驳回了，它不会再执行。';
      default:
        return '该任务仍在进行中。';
    }
  }

    /** 这条事件真的落在办公室已知的一条活上吗（方案级事件的聚合号不是活）。 */
  function knownTaskId(taskId) {
    const id = String(taskId || '');
    if (!id) return '';
    return (state.tasks || []).some((task) => String(task.task_id) === id) ? id : '';
  }

  /**
   * 活的名字（人起的）。
   *
   * 取自办公室已经有的任务表；取不到就退回编号 —— **不编**。
   */
  function taskTitleOf(taskId) {
    const id = String(taskId || '');
    if (!id) return '';
    const task = (state.tasks || []).find((item) => String(item.task_id) === id);
    if (!task) return id;
    const title = String(listTitle(task) || '').trim();
    return title && title !== id ? title : id;
  }

/**
   * 事件的折叠键：同一条事件在重画之后还得是同一个键。
   *
   * 用聚合号 + 序号 + 事件名 + 时间拼：序号没有时（本地样例就没有），
   * 事件名加时间也能把两条不同的动作分开。
   */
  function eventFoldKey(event) {
    const id = String(event.aggregate_id || '');
    const seq = event.seq == null ? '' : String(event.seq);
    const name = String(event.event_name || '');
    const at = String(event.created_at || '');
    return `event:${id}:${seq}:${name}:${at}`;
  }

/**
   * 一条事件：标题行是骨架，**payload 才是这件事的细节**。
   * "改派给了谁"、"为什么失败"都在 payload 里，光看事件名等于没看见。
   */
  function eventRow(event, options = {}) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
    const hint = eventHint(event);
    const fields = payload ? payloadFields(payload) : [];
    // 动作 + 对象才是一句话：「批改了「收一条真实任务」」—— 只写「批改了」没人读得懂。
    const subject = options.subject ? `<span class="flat-event-subject">${escape(options.subject)}</span>` : '';
    // 动作与活之间要**有路**：点这一行就能去看那条活的详情。
    const jump = options.jumpTaskId
      ? `<button type="button" class="flat-event-jump" data-open-task="${escape(options.jumpTaskId)}">查看任务详情</button>`
      : '';
    // 事件列表是给人看"这条活经历了什么"的：时间、人话的动作、谁做的。
    // 事件编号（seq）留在 title 里 —— 它是给查问题的人看的，不是给人读的。
    const who = actorName(event);
    // 同一条事件在重画之后还得是同一个键，否则用户展开的那一行会被合上。
    const foldKey = eventFoldKey(event);
    return `<li class="flat-event">
      <details data-fold="${escape(foldKey)}"${state.openFolds.has(foldKey) ? ' open' : ''}>
        <summary title="事件编号 ${escape(event.seq ?? '')} · ${escape(timeOf(event.created_at))}${event.event_name && eventName(event) !== event.event_name ? ` · 原文 ${escape(event.event_name)}` : ''}">
          <span class="flat-event-seq">${escape(timeShort(event.created_at))}</span>
          <b>${escape(eventName(event))}</b>
          ${subject}
          <em>${escape(who)}</em>
          ${hint ? `<span class="flat-event-hint">${escape(hint)}</span>` : ''}
          ${jump}
        </summary>
        ${fields.length
          ? `<dl class="flat-event-payload">${fields
              .map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(value)}</dd>`)
              .join('')}</dl>`
          : '<p class="flat-empty">该事件没有可展示的细节。</p>'}
      </details>
    </li>`;
  }

  /** 事件是谁做的：人写"你"，窗口写它的登记名。 */
  function actorName(event) {
    const id = String(event.actor_id || '');
    if (!id) return '';
    if (String(event.actor_type || '') === 'human') return '你';
    if (id === 'office-operator') return '你';
    return harnessName(id);
  }

  /** 事件名旁边那一句话：先说人话，让人知道要不要点开。 */
  function eventHint(event) {
    const payload = event.payload || {};
    if (typeof payload.reason === 'string' && payload.reason.trim()) return clip(payload.reason, 48);
    if (payload.completion && typeof payload.completion.summary === 'string') {
      return clip(payload.completion.summary, 48);
    }
    if (typeof payload.previous_status === 'string') return `上一步是 ${STATE_LABEL[payload.previous_status] || payload.previous_status}`;
    if (typeof payload.failure_reason === 'string' && payload.failure_reason.trim()) {
      return clip(payload.failure_reason, 48);
    }
    return '';
  }

  /** payload 的字段表：键换成中文（认识的），值原样（长的截断并说明）。 */
  function payloadFields(payload) {
    const rows = [];
    for (const [key, value] of Object.entries(payload)) {
      // 机器字段不摆（哈希、commit、内部编号）—— 它们对人没有意义。
      if (MACHINE_ONLY_FIELDS.has(key)) continue;
      rows.push([FIELD_LABEL[key] || key, clip(formatValue(value), 600)]);
    }
    return rows;
  }

  /** 值怎么变成人话：对象/数组不硬转 JSON 巨兽，能摘要就摘要。 */
  function formatValue(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'boolean') return value ? '是' : '否';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      if (!value.length) return '（空）';
      const items = value.map((item) => (item && typeof item === 'object' ? JSON.stringify(item) : String(item)));
      return `${value.length} 项：${items.join('、')}`;
    }
    if (typeof value === 'object') {
      const files = Array.isArray(value.changed_files) ? value.changed_files : null;
      const commit = typeof value.commit === 'string' ? value.commit : '';
      const fileNote = files ? `；改了 ${files.length} 个文件` : '';
      const summary = value.summary ?? value.text ?? value.message;
      if (typeof summary === 'string' && summary.trim()) return summary + fileNote;
      // 成员自述的正文在 harness_output.final_message 里；但 opencode 的"最后一句"
      // 是它自己的事件流（JSON），那不是给人看的话——改说改了哪些文件。
      const final =
        value.harness_output && typeof value.harness_output.final_message === 'string'
          ? value.harness_output.final_message.trim()
          : '';
      if (final && !final.startsWith('{') && !final.startsWith('[')) return final + fileNote;
      const parts = [];
      if (files) parts.push(`改了 ${files.length} 个文件：${files.join('、')}`);
      if (commit) parts.push(`commit ${commit}`);
      if (final) parts.push(`（CLI 的最后一句话是它自己的事件流，${final.length} 字）`);
      if (parts.length) return parts.join('；');
      return JSON.stringify(value);
    }
    return String(value);
  }

  /** 太长的值截断，但要**说清楚被截了多少**——不假装是全文。 */
  function clip(text, limit) {
    const value = String(text ?? '');
    if (value.length <= limit) return value;
    return `${value.slice(0, limit)}…（全文 ${value.length} 字，这里只显示前 ${limit} 字）`;
  }

  /**
   * 「CLI 原话」要不要显示：失败的那一轮归"真实日志"，但**正在重跑的这一轮**
   * 说的是另一回事——它在跑，就该看得见。
   */
  function showLiveOutput() {
    if (!state.output) return false;
    if (!isFailed(state.selected)) return true;
    return state.output?.output?.current === true;
  }

  /**
   * 这条活的**来路**。
   *
   * 两段：跨任务的**改派**（管理员取消旧的、派一条新的——两步各自留痕，
   * 平台没有结构化的"谁接替谁"字段，链接在管理员自己写的那句群里说明里，
   * 所以这里标出来它是"管理员的说法"），和本条活**每一次尝试**
   * （谁领的、什么时候、结果如何、从哪一轮改过来）。
   * 以前这些散在事件流里，要一条条读。
   */
  /**
   * 「上一次未完成，窗口回传的现场信息」。
   *
   * 上一轮失败时，平台把现场报告（错误、CLI 自己的话、动过哪些文件）**追加到工单
   * 后面** —— 那是给**干活的人**看的：接手的人要靠它接着做。人看它没用：真数据里
   * 那条工单有 2957 字，后面 2900 字是一整份 CLI 报错转储。
   *
   * 所以把它单独摆出来，并且**用人话说一句**：谁做的、哪儿错了、有没有产出。
   * 这些都是现场报告里的**结构化字段**——不用问模型（问模型反而会编）。
   * 原文收在后面，想查的人自己展开。
   */
  function handoffBlock(spec) {
    const report = spec && spec.handoff;
    if (!report || typeof report !== 'object') return '';
    const bits = [];
    const who = report.failed_harness ? harnessName(report.failed_harness) : '';
    if (who) bits.push(`上一次由 ${who} 执行`);
    // 网关已经翻过一遍（平台的规则表）；翻不出来就用本地兜底。
    const error = report.error_human || reasonText(report.error || '');
    if (error) bits.push(error);
    const touched = Array.isArray(report.files_touched) ? report.files_touched : [];
    bits.push(touched.length ? `改动 ${touched.length} 个文件` : '未产出文件');
    // 它自己最后说的话：CLI 的原话是一段机器日志（JSON 行），用办公室现成的
    // 解析器挑出那句**人话**（"API Error: 503 No available accounts"），
    // 原话收在后面 —— 跟输出页用的是同一个解析器。
    const said = String(report.cli_stdout_tail || report.cli_stderr_tail || '').trim();
    const saidHuman = said ? readableText(headlineText(parseTranscript(said))) : '';
    return `<section class="flat-spec flat-handoff">
      <h3>上一次未完成，窗口回传的现场信息</h3>
      <p>${escape(bits.join('，'))}。</p>
      ${saidHuman ? `<p class="flat-handoff-said">其最后输出为：${escape(saidHuman)}</p>` : ''}
      ${said ? `<details class="flat-tech"><summary>看它自己的原话</summary><pre>${escape(said.slice(-1200))}</pre></details>` : ''}
      ${spec.handoff_raw ? `<details class="flat-tech"><summary>看原始现场（机器记的）</summary><pre>${escape(spec.handoff_raw)}</pre></details>` : ''}
    </section>`;
  }

  function lineageBlock(task) {
    const events = detailEvents();
    const attempts = attemptChain(events);
    const chain = reassignChain(task.task_id);
    if (!attempts.length && !chain.before.length && !chain.after.length) return '';

    const nodes = [];
    for (const item of chain.before) nodes.push({ id: item.taskId, edge: item.edge });
    nodes.push({ id: task.task_id, current: true });
    for (const item of chain.after) nodes.push({ id: item.taskId, edge: item.edge });
    const chainHtml = nodes.length > 1
      ? `<p class="flat-chain">${nodes
          .map((node, index) => {
            // 链上写**这条活叫什么**，不写它的编号 —— 编号是给查问题的人看的。
            const task = (state.tasks || []).find((item) => item.task_id === node.id);
            const label = task ? listTitle(task) : node.id;
            const mark = node.current ? ' is-current' : '';
            const tip = node.current ? '（本条）' : '';
            return `${index ? '<span class="flat-arrow">▶</span>' : ''}<span class="flat-node${mark}" title="${escape(node.id)}">${escape(label)}${tip}</span>`;
          })
          .join('')}</p>
        <p class="flat-note">${escape(chainNote(chain))}</p>`
      : '';

    const attemptHtml = attempts.length
      ? `<h4>该任务的每一次尝试</h4>
        <ol class="flat-attempts">${attempts
          .map((row) => `<li>
            <span class="flat-attempt-no" title="${escape(row.id || '')}">${row.no != null ? `第 ${row.no} 次` : '第 ? 次'}</span>
            <span class="flat-attempt-owner">${escape(row.owner || '领取方未知')}</span>
            <span class="flat-attempt-outcome">${escape(row.outcome || '（无记录）')}</span>
            <span class="flat-attempt-at">${escape(timeOf(row.at))}</span>
            ${row.revisedFrom ? `<span class="flat-attempt-from">由上一轮转入</span>` : ''}
          </li>`)
          .join('')}</ol>`
      : '';

    // 什么也没有就别画一个空框（"任务来源与交接"里只留一个标题，看着像坏了）。
    if (!chainHtml && !attemptHtml) return '';
    return `<section class="flat-spec flat-lineage">
      <h3>任务来源与交接</h3>
      ${chainHtml}
      ${attemptHtml}
    </section>`;
  }

  /** 详情里那一份事件流。 */
  function detailEvents() {
    const raw = state.detail && state.detail.events;
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw?.events)) return raw.events;
    return [];
  }

  /**
   * 每次尝试一行：谁领的、什么时候、结果如何、从哪一轮改过来。
   * 事件流是按 seq 排的，所以"最后一次提到这个 attempt 的事"就是它的结果。
   */
  function attemptChain(events) {
    const rows = new Map();
    let lastAttempt = '';
    for (const event of events) {
      const name = event?.event_name;
      const attemptId = event?.payload?.attempt_id || '';
      if (attemptId) lastAttempt = attemptId;
      const target = attemptId || (name === 'release' || name === 'human.release' ? lastAttempt : '');
      if (!target) continue;
      if (!rows.has(target)) {
        rows.set(target, { id: target, no: null, owner: '', at: '', outcome: '', revisedFrom: '' });
      }
      const row = rows.get(target);
      if (!row.at) row.at = event.created_at || '';
      if (name === 'claim' || name === 'claim_for_revision') {
        if (row.no == null) row.no = event.payload?.attempt_no ?? null;
        row.owner = event.actor_id || row.owner;
        row.revisedFrom = event.payload?.revised_from || row.revisedFrom;
        row.outcome = '领了';
      } else if (name === 'start') {
        row.outcome = '开工了';
      } else if (name === 'submit_result') {
        row.outcome = '已提交';
      } else if (name === 'verify_passed') {
        row.outcome = '校验通过';
      } else if (name === 'abandon') {
        row.outcome = `未提交：${reasonText(event.payload?.reason) || '（没写理由）'}`;
      } else if (name === 'release' || name === 'human.release') {
        row.outcome = `退回队列：${event.payload?.reason || '（没写理由）'}`;
      }
    }
    // 被要求返修的那一轮：平台把返修记在评审上，链接在下一轮的 revised_from。
    for (const row of rows.values()) {
      if (!row.revisedFrom) continue;
      const previous = rows.get(row.revisedFrom);
      if (!previous) continue;
      previous.outcome =
        previous.outcome === '已提交'
          ? '已提交，但被要求返修'
          : `${previous.outcome || '已执行'}，随后被要求返修`;
    }
    return [...rows.values()].sort((a, b) => (a.no ?? 99) - (b.no ?? 99));
  }

  /**
   * 跨任务的改派链：读管理员自己写的那句群里说明。
   * 平台没有结构化的"谁接替谁"，所以这是**管理员的说法**，不是平台的字段。
   */
  function reassignChain(taskId) {
    const edges = [];
    // 平台字段优先：新派出去的任务都带 `supersedes`（它写在任务的**快照**里，
    // 也就是任务自己的契约里）。
    for (const task of state.tasks) {
      if (task && task.supersedes) {
        edges.push({ from: task.supersedes, to: task.task_id, source: 'platform' });
      }
    }
    // 旧数据回落到管理员在群里写的那句话（那时平台还没这个字段）。
    for (const message of state.messages) {
      const body = String(message.body || '');
      if (!body.includes('改派')) continue;
      const match = body.match(/(FD-[a-f0-9]{16})\s*→\s*(FD-[a-f0-9]{16})/);
      if (!match) continue;
      if (edges.some((edge) => edge.from === match[1] && edge.to === match[2])) continue;
      edges.push({ from: match[1], to: match[2], body, at: message.created_at, source: 'message' });
    }
    const seen = new Set([taskId]);
    const before = [];
    let current = taskId;
    for (let step = 0; step < 12; step += 1) {
      const edge = edges.find((item) => item.to === current && !seen.has(item.from));
      if (!edge) break;
      seen.add(edge.from);
      before.unshift({ taskId: edge.from, edge });
      current = edge.from;
    }
    const after = [];
    current = taskId;
    for (let step = 0; step < 12; step += 1) {
      const edge = edges.find((item) => item.from === current && !seen.has(item.to));
      if (!edge) break;
      seen.add(edge.to);
      after.push({ taskId: edge.to, edge });
      current = edge.to;
    }
    return { before, after };
  }

  /** 链上的那条边是平台记的，还是管理员在群里说的。 */
  function chainNote(chain) {
    const edge = chain.before[chain.before.length - 1]?.edge || chain.after[0]?.edge;
    if (!edge) return '';
    if (edge.source === 'platform') {
      return '改派是平台记的：任务自己的快照里写着它接替了哪一条。';
    }
    return '改派是管理员在群里说明的：' + String(edge.body || '').slice(0, 160);
  }

  /** 这条活是不是"这次没干成"：平台记了失败理由，或者状态本身就是失败态。 */
  function isFailed(task) {
    return Boolean(task?.last_failure?.reason) || FAILED_STATES.has(String(task?.status || ''));
  }

  /** 失败那一轮的 attempt id：从事件里拿（abandon/release 的 payload 带 attempt_id）。 */
  function failedAttemptId(detailData) {
    const raw = detailData?.events;
    const events = Array.isArray(raw) ? raw : Array.isArray(raw?.events) ? raw.events : [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.event_name !== 'abandon' && event?.event_name !== 'release') continue;
      const attemptId = event?.payload?.attempt_id;
      if (attemptId) return String(attemptId);
    }
    return null;
  }

  /**
   * 本次失败的真实日志：失败那一轮 attempt 的 stdout/stderr **原样**。
   * 平台给的失败理由是一句话，理由背后是 harness 真的说过的话——这里把它原样端上来。
   */
  function failureLog(task) {
    const source = state.failureOutput?.output || state.output?.output || null;
    const stderr = String(source?.stderr || '');
    const stdout = String(source?.stdout || '');
    const facts = [
      source?.attempt_id ? `第 ${source.attempt_id} 次尝试` : '',
      source?.harness_id ? `窗口 ${harnessName(source.harness_id)}` : '',
      source?.attempt_status ? `当时的状态 ${source.attempt_status}` : '',
      source?.updated_at ? `时间 ${timeOf(source.updated_at)}` : '',
    ].filter(Boolean).join(' · ');
    return `<section class="flat-spec flat-fail-log" id="flatFailLog">
      <h3>最后一次输出</h3>
      ${task.last_failure?.reason ? `<p class="flat-note">平台记下的原因：${escape(task.last_failure.reason)}</p>` : ''}
      ${task.last_failure?.at ? `<p class="flat-note">失败于 ${escape(timeOf(task.last_failure.at))}</p>` : ''}
      ${facts ? `<p class="flat-note">${escape(facts)}</p>` : ''}
      ${stderr ? `<h4>报错内容</h4><pre class="flat-output">${escape(stderr.slice(-4000))}</pre>` : ''}
      ${stdout ? `<h4>输出内容</h4><pre class="flat-output">${escape(stdout.slice(-4000))}</pre>` : ''}
      ${!stderr && !stdout ? '<p class="flat-empty">本轮没有留下任何输出（进程被终止，或未产生输出）。</p>' : ''}
    </section>`;
  }

  /** CLI 原话：平台的 /output 形状是 {output: {stdout, stderr}}，两边都容一下。 */
  function outputText() {
    const raw = state.output && typeof state.output === 'object'
      ? state.output.output || state.output
      : state.output;
    const text = typeof raw === 'string' ? raw : String(raw?.stdout || raw?.text || '');
    return text.slice(-4000) || '（尚无输出）';
  }

  /**
   * 「成员输出」：机器日志先给人话（结论 + 做了什么），原文收在后面。
   * 和「各个窗口都说了什么」那个页面用的是同一个解析器（`cli-transcript.js`）。
   */
  /**
   * 这条活**正在跑**吗？
   *
   * 正在跑的活是"活"的：有人在做，输出文件在长。页面上要能看出它在自己动
   * （心跳点 + 持续刷新的输出），而不是一条静止的记录。
   */
  function isRunning(task) {
    if (!task) return false;
    if (['claimed', 'in_progress', 'verifying'].includes(String(task.status))) return true;
    if (DONE_STATES.has(String(task.status))) return false;
    return ['abandoned', 'stale', 'cancelled', 'escalated', 'awaiting_human'].includes(String(task.status))
      ? false
      : Boolean(task.owner);
  }

  /** 正在跑的那条活，输出文件最后一次被写是什么时候。 */
  function liveStamp() {
    const raw = state.output && typeof state.output === 'object'
      ? state.output.output || state.output
      : null;
    const at = raw && raw.updated_at ? String(raw.updated_at) : '';
    if (!at) return '尚无输出';
    const ago = timeAgo(at);
    return ago === '刚刚' ? '刚刚还在动' : `${ago}还有动静`;
  }

  function liveOutputBlock() {
    const raw = state.output && typeof state.output === 'object'
      ? state.output.output || state.output
      : state.output;
    const stdout = typeof raw === 'string' ? raw : String(raw?.stdout || '');
    const transcript = parseTranscript(stdout);
    const running = isRunning(state.selected);
    const title = running ? '当前正在执行' : '成员输出';
    const stamp = running
      ? `<p class="flat-live-stamp"><i class="flat-pulse"></i>${escape(liveStamp())} · 每 4 秒自动刷新</p>`
      : '';
    if (transcript.isJson && transcript.texts.length) {
      const tools = foldRepeats(transcript.tools.slice(-6).reverse(), (tool) => tool.label);
      // 「（当前这一轮）」只在**还在跑**的时候说：一条已经合入的活也说"当前这一轮"，
      // 人会把历史输出当成正在发生的事（2026-11-01 实测）。
      const currentNote = running && state.output?.output?.current ? '（当前这一轮）' : '';
      return `<section class="flat-spec flat-live" id="flatLive">${stamp}
        <h3>${title}${currentNote}</h3>
        <p class="flat-note">它最后说了</p>
        <pre class="flat-output">${escape(readableText(headlineText(transcript)) || '（这段里没有可读的文字）')}</pre>
        ${tools.length ? `<p class="flat-note">它做了什么（最近 ${tools.length} 步）</p><ul class="flat-list outputs-tools">${tools.map((tool) => `<li><span>${escape(tool.text)}${tool.count > 1 ? ` <em>×${tool.count}</em>` : ''}</span></li>`).join('')}</ul>` : ''}
        <details class="outputs-more-block"><summary>查看原始记录</summary><pre class="outputs-raw">${escape(stdout.slice(-4000))}</pre></details>
      </section>`;
    }
    // 不是结构化日志（就是一段纯文本）：**别把整段倒出来**。
    //
    // 活的输出是每几秒长一行的，一屏几十行几乎一样 —— 看着像卡带，人根本
    // 读不出"它做到哪了"。这里只给**最近几步**，连着重复的折成一条（×N）。
    const steps = recentSteps(stdout);
    return `<section class="flat-spec flat-live" id="flatLive">${stamp}
      <h3>${title}</h3>
      ${
        steps.length
          ? `<p class="flat-note">它刚做的（最近 ${steps.length} 步，新的在上面）</p>
             <ul class="flat-list flat-live-steps">${[...steps]
               .reverse()
               .map(
                 (step) =>
                   `<li><span>${escape(clip(step.text, 140))}${
                     step.count > 1 ? ` <em>×${step.count}</em>` : ''
                   }</span></li>`,
               )
               .join('')}</ul>`
          : '<p class="flat-empty">尚无输出。</p>'
      }
      ${stdout ? '<details class="outputs-more-block"><summary>查看原始记录</summary><pre class="outputs-raw">' + escape(shortenPath(stdout.slice(-4000))) + '</pre></details>' : ''}
    </section>`;
  }

  /**
   * 最近的若干步：**连着重复的折成一条**。
   *
   * worker 干活时日志是一行行长出来的，其中常常连着好几行一样（进度、重试、
   * 同一句话重复打印）。整段倒出来，人只看到一片重复 —— 所以这里按"连续
   * 相同"折叠（×N），再只留最后几步。
   */
  function recentSteps(stdout, limit = 8) {
    const lines = String(stdout || '')
      .split(/\r?\n/)
      // 绝对路径压成短形式：人要的是「在哪儿做了什么」，不是那条路径。
      .map((line) => shortenPath(line).trim())
      .filter(Boolean);
    return foldRepeats(lines, (line) => line).slice(-limit);
  }

  /** 连续相同的折成一条（×N）。 */
  function foldRepeats(items, keyOf) {
    const folded = [];
    for (const item of items) {
      const text = String(keyOf(item) ?? '');
      const last = folded[folded.length - 1];
      if (last && last.key === stepKey(text)) {
        last.count += 1;
        last.text = text;
        continue;
      }
      folded.push({ text, key: stepKey(text), count: 1, item });
    }
    return folded;
  }

  /**
   * 一行日志的"内容"（**把计数拿掉**）。
   *
   * worker 写出来的东西常常是"第 12 步：改代码"这样带计数的行 —— 逐行看每一行
   * 都不同，但**说的是同一件事**。只按原文比，看不出重复；所以比的是去掉计数
   * 之后的内容。
   */
  function stepKey(text) {
    return String(text || '')
      .replace(/^\s*(第\s*)?\d+\s*(步|行|次|个|项)?\s*[：:、,，.。\-–]?\s*/, '')
      .replace(/[\s#]*\d+\s*$/, '')
      .trim();
  }

  /** 人自己的动作。平台与管理员 harness 都不代劳这些。 */
  function humanActions(task) {
    const spent = Number(task.attempt_no || 0) >= Number(task.max_attempts || 0);
    const buttons = [];
    // 尚无人领取的：请管理员派出去。派给谁是管理员的决定，
    // 办公室只负责把这个请求送到管理员面前（群里的 @mention）。
    if (!task.owner && task.status === 'ready') {
      buttons.push(
        `<button type="button" data-act="ask-dispatch" title="这是一条 @管理员 的群消息；派给谁由管理员决定">交给管理员分派</button>`,
      );
    }
    if (spent) {
      buttons.push(
        `<button type="button" data-act="override">追加一次尝试</button>`,
      );
    }
    buttons.push(`<button type="button" data-act="reassign">请管理员改派</button>`);
    // 处置动词：回答提问、放行、重开、取消。
    //
    // 这些是**人自己的动作**（R10 §18），旧的人操作面里有过（已随 Vue 控制台
    // 一起删掉），迁到 Agent Office 时整批丢了：于是"等人回答"的任务在界面上
    // 是个死状态 —— 人只能发条群消息，平台不会把它当成决策。
    // 状态集合见 `human-actions.js`，与后端守卫一一对应；后端仍是唯一裁判。
    //
    // 按钮上写的是**人话**：平台那边叫"放行回队列"，人只知道"重新分派"。
    for (const action of humanDecisionActions(task)) {
      const label = ACTION_LABEL[action] || action;
      const hint = ACTION_HINT[action] || '';
      buttons.push(
        `<button type="button" data-act="decide-${action}" title="${escape(hint)}">${escape(label)}</button>`,
      );
    }
    // 审批通过 = **可以合**，不是已经合。合入主树不可撤销（只能 revert），所以
    // 这一步由人亲手按，并且要**把手要合的那个 commit 抄一遍**（§17 的二次确认）。
    //
    // 本地样例（demo）不摆这个按钮：那里没有真仓库，按下去只会得到"读不到提交信息"。
    if (task.status === 'approved' && state.source !== 'demo') {
      buttons.push(
        `<button type="button" data-act="merge-confirm" title="会要求你把要合进主树的那一版 commit 抄一遍；抄对了才会合">确认合入</button>`,
      );
    }
    return buttons.join('');
  }

  /**
   * 额度来源的名字。
   *
   * 用户自己加的 key 在平台那边叫 `user:k6d9cea` —— 那是机器名，界面上没人
   * 看得懂。这里换成「你的 key「我的测试 key」」：池子里的每一份额度都要说清
   * 是谁的钱。
   */
  function poolSourceName(name) {
    const text = String(name || '');
    if (!text.startsWith('user:')) return text;
    const keyId = text.slice('user:'.length);
    const key = (state.userKeys || []).find((item) => item.id === keyId);
    return key ? `你的 Key「${key.label || '未命名'}」` : '自有 Key';
  }

  /**
   * 这台机器上装了哪些 Harness CLI。
   *
   * 平台那一侧只做两件事：给出官方安装方式（纯数据，很快），以及在人对它说
   * 「探一下」之后跑每条 CLI 的 `--version`（六个子进程，几秒）。所以：
   *
   *   · 进页面时只取**安装方式**（`probe_local=false`），界面立刻有内容；
   *   · 状态默认是「还没探测」—— 不探测就说「缺」，等于替这台机器撒谎；
   *   · 只有人点了按钮才真的去跑版本命令。
   */
  async function loadInstalls({ probe = false } = {}) {
    if (probe) {
      state.installsChecking = true;
      state.installsError = null;
      render();
    }
    try {
      const data = await api(`/installers${probe ? '' : '?probe_local=false'}`);
      if (data && Array.isArray(data.installers)) {
        state.installs = data;
        state.installsError = null;
        // 探过就存下来：页面重载不该让「已探到 7 个」退回「还没探测」。
        if (probe) writeInstallCache(data);
      }
    } catch (error) {
      // 读不到就说读不到（可能是旧后端没有这条路），不假装成"没装"。
      state.installsError = String(error.message || error);
    } finally {
      state.installsChecking = false;
    }
    render();
  }

  /**
   * 「装 CLI」这张卡：**谁缺、官方从哪装**。
   *
   * 放在右栏靠前的位置，因为它是新电脑上的第一步 —— 没有 CLI，
   * 后面的窗口、任务、传阅都无从谈起。
   *
   * 空项目里不摆这张卡：那一屏的「开始使用」已经把同一份清单摆得更完整
   * （带三步顺序、默认展开缺的那几组）。同一份东西同屏出现两次，人只会问
   * "这两处是不是不一样"。
   */
  function installCard() {
    const payload = state.installs;
    if (!payload && !state.installsError) {
      return `<section class="flat-card"><h3>Harness CLI</h3><p class="flat-empty">正在读取各 CLI 的官方安装方式…</p></section>`;
    }
    if (state.installsError) {
      return `<section class="flat-card"><h3>Harness CLI</h3>
        <p class="flat-empty">读不到安装清单：${escape(state.installsError)}</p>
        <p class="flat-note">这条路要平台后端一起更新；本地样例模式没有安装清单。</p></section>`;
    }
    const lists = installGroupsHtml(payload, {
      openKeys: state.openFolds,
      closedKeys: state.closedFolds,
    });
    const open = state.openFolds.has('installs');
    const missing = Number((payload.summary && payload.summary.missing) || 0);
    // 同上：没探过就不写「重新」。这一块与「开始使用」那一屏用同一套说法。
    const probeLabel = state.installsChecking
      ? '正在探测…'
      : guidanceOnly(payload)
        ? '探测这台机器'
        : '重新探测这台机器';
    return `<section class="flat-card flat-card-fold">
      <details data-fold="installs"${open ? ' open' : ''}>
        <summary>Harness CLI · ${escape(summaryLine(payload))}</summary>
        <p class="flat-note">${escape(hostLine(payload))}${
          guidanceOnly(payload) ? '' : ' 安装后需要重开终端，PATH 才会生效。'
        }</p>
        <p class="flat-note">安装命令给人在自己的终端里执行；平台不会替你下载或运行安装脚本。</p>
        ${lists}
        <p class="flat-inline-actions">
          <button type="button" data-act="installs-probe" ${state.installsChecking ? 'disabled' : ''}>${probeLabel}</button>
        </p>
        ${
          missing
            ? `<p class="flat-note">还有 ${missing} 个没装：装完再点一次「探测这台机器」，状态会跟着变。</p>`
            : ''
        }
      </details>
    </section>`;
  }

  /**
   * 「开始使用」—— 空项目里那一屏。
   *
   * 第一次用的人面对的是三件事，按顺序是：**这台电脑上有没有可执行的 CLI、
   * 它们登录了没有、然后才是要做的事**。原先这里是「暂无任务」加一个「配置目标」
   * 按钮 —— 等于把人直接推到第三步，而前两步一个字都没说。
   *
   * 安装方式一律来自平台（`/installers`）：官方地址、安装命令、自检命令、装完还
   * 差什么。平台不下载、不执行安装脚本，这里也只把命令摆给人看。
   */
  function firstRunPanel() {
    const wrap = document.createElement('section');
    wrap.className = 'flat-firstrun';
    const payload = state.installs;
    let guide;
    if (state.installsError) {
      guide = `读不到安装清单：${state.installsError}。这条路要平台后端一起更新。`;
    } else if (!payload) {
      guide = '正在读取各 CLI 的官方安装方式…';
    } else {
      guide = summaryLine(payload);
    }
    // 分组默认收起，只有「装了但读不到版本」「未安装」这两组默认展开 —— 那才是
    // 人现在要动的事。「还没探测」那一组是"十六个全没查过"，展开就是一整屏文字，
    // 而它指向的动作是点「探测这台机器」，不是逐条读命令。
    const lists = payload
      ? installGroupsHtml(payload, {
          openKeys: state.openFolds,
          closedKeys: state.closedFolds,
        })
      : '';
    // 按钮上的动词跟着事实走：还没探过就不该写「重新」。
    // （`guidance_only` = 只有官方安装方式、这台机器还没被探测过。）
    const probed = Boolean(payload) && !guidanceOnly(payload);
    const probeLabel = state.installsChecking
      ? '正在探测…'
      : probed
        ? '重新探测这台机器'
        : '探测这台机器';
    wrap.innerHTML = `
      <h2>开始使用</h2>
      <p class="flat-note">这个项目还没有任务。下面三步把运行环境准备好，已经具备的步骤可以跳过。</p>
      <section class="flat-firstrun-step">
        <h3><span>1</span>安装 Harness CLI</h3>
        <p class="flat-note">平台通过各家 CLI 执行任务；缺少 CLI 就没有可用的执行成员。安装命令请在你自己打开的终端里执行，平台不会替你下载或运行安装脚本。</p>
        <p class="flat-note">${escape(guide)}${payload ? ` ${escape(drivenLine(payload))}` : ''}</p>
        ${lists}
        ${
          probed
            ? ''
            : `<p class="flat-note">本机是否已安装需要探测；探测会运行多条版本命令并重绘这份清单，因此不自动执行。</p>`
        }
        <p class="flat-inline-actions">
          <button type="button" data-act="installs-probe" ${state.installsChecking ? 'disabled' : ''}>${probeLabel}</button>
        </p>
      </section>
      <section class="flat-firstrun-step">
        <h3><span>2</span>登录并配置模型</h3>
        <p class="flat-note">命令在 PATH 上不等于可用：每个 CLI 首次使用都需要登录或填写 provider，具体见上一步每条末尾的说明。登录状态平台读不到，需要你自己确认。</p>
      </section>
      <section class="flat-firstrun-step">
        <h3><span>3</span>配置开工</h3>
        <p class="flat-note">在「开工配置」中指定管理员与成员窗口，用一句话描述要做的事；管理员据此拆解并分派任务。</p>
        <button type="button" class="flat-start" data-act="start-project">配置目标</button>
        <p class="flat-note">任务将在此处展示：当前执行者、执行进度与失败原因。</p>
      </section>`;
    return wrap;
  }

  /**
   * 额度池：名字只是轮廓；**明细**（有哪些模型、什么档位、谁花了多少）点开才是真的。
   * 额度池是"谁的钱"的问题，所以明细里必须有消费者，而不只是源名。
   */
  function poolCard() {
    const pool = state.pool || {};
    const upstreams = pool.upstreams || [];
    const models = pool.models || [];
    const usage = pool.usage || {};
    const usedUpstreams = usage.upstreams || {};
    const consumers = usage.consumers || {};
    const modelsByUpstream = new Map();
    for (const model of models) {
      const key = model.upstream || model.owned_by || '?';
      if (!modelsByUpstream.has(key)) modelsByUpstream.set(key, []);
      modelsByUpstream.get(key).push(model);
    }
    if (!upstreams.length) {
      return state.errors.pool
        ? `<section class="flat-card"><h3>额度池</h3><p class="flat-empty">额度池读取失败：${escape(state.errors.pool)}</p><p class="flat-note">当前没有可显示的旧数据；不会把失败写成“暂无额度来源”。</p></section>`
        : '<section class="flat-card"><h3>额度池</h3><p class="flat-empty">暂无额度来源记录。</p></section>';
    }
    const items = upstreams.map((source) => {
      const name = source.name || '?';
      const own = modelsByUpstream.get(name) || [];
      const used = usedUpstreams[name] || null;
      const tiers = [...new Set(own.map((model) => model.tier).filter(Boolean))];
      const consumersHere = used?.consumers || {};
      // 次数一律兜底：平台没给这个数的时候显示 0，而不是 "undefined 次"。
      const usedCount = Number(used?.requests || 0);
      return `<details class="flat-pool-item" data-fold-key="pool:${escape(name)}">
        <summary>
          <b>${escape(poolSourceName(name))}</b>
          <span>${own.length ? `${own.length} 个模型` : '尚未探测到模型'}</span>
          <em>${used ? `已用 ${usedCount} 次` : '尚无人使用'}</em>
        </summary>
        <dl class="flat-facts">
          <dt>上游地址</dt><dd><code>${escape(source.base_url || '—')}</code></dd>
          <dt>来源</dt><dd>${escape(source.origin || '—')}</dd>
          ${source.note ? `<dt>备注</dt><dd>${escape(source.note)}</dd>` : ''}
        </dl>
        ${own.length
          ? `<h4>模型${tiers.length ? `（${tiers.map((tier) => escape(TIER_LABEL[tier] || tier)).join(' / ')}）` : ''}</h4>
             <ul class="flat-pool-models">${own
               .map((model) => `<li><code>${escape(model.id)}</code><span class="flat-tier flat-tier-${escape(model.tier || 'free')}">${escape(TIER_LABEL[model.tier] || model.tier || '')}</span></li>`)
               .join('')}</ul>`
          : '<p class="flat-empty">该额度来源尚未探测到模型。</p>'}
        ${used
          ? `<h4>已用额度</h4>
             <p class="flat-note">${usedCount} 次请求 · 输入 ${Number(used.prompt_tokens || 0)} / 输出 ${Number(used.completion_tokens || 0)} 个字（token）</p>
             ${Object.keys(consumersHere).length
               ? `<p class="flat-note">谁用过：${Object.entries(consumersHere).map(([who, count]) => `${escape(harnessName(who))} × ${count}`).join('，')}</p>`
               : ''}`
          : ''}
        ${upstreamTimeline(name)}
      </details>`;
    });
    const consumerItems = Object.entries(consumers).map(([who, value]) => {
      const usedHere = Object.entries(value.upstreams || {});
      return `<li><b>${escape(harnessName(who))}</b>：${Number(value.requests || 0)} 次 · ${usedHere.map(([name, count]) => `${escape(name)} × ${count}`).join('，') || '—'}</li>`;
    });
    return `<section class="flat-card flat-card-fold">
      <details data-fold="pool"${state.openFolds.has('pool') ? ' open' : ''}>
        <summary>额度池 · ${upstreams.length} 个额度来源，已用 ${Number(usage.requests || 0)} 次</summary>
        <p class="flat-note">谁还有多少额度、谁花了多少 —— 要看才展开。</p>
        ${inventoryBlock()}
        ${timelineBlock()}
        ${items.join('')}
        ${consumerItems.length
          ? `<details class="flat-pool-item" data-fold-key="pool:consumers"><summary><b>谁用了额度</b><span>${consumerItems.length} 个成员</span></summary><ul class="flat-pool-consumers">${consumerItems.join('')}</ul></details>`
          : '<p class="flat-note">尚无人从额度池借用额度。</p>'}
        ${userKeysBlock()}
        <p class="flat-model-actions">
          <button type="button" data-act="open-model-test">测试模型</button>
        </p>
      </details>
    </section>`;
  }

  /**
   * 「测试模型」这一页：先挑池子，点刷新并行探测各家的模型，探完一家显示一家；
   * 选一个模型点「测试」，平台真的调它一次，成功就说成功，失败给原因。
   */
  function modelTestPane() {
    const pane = document.createElement('section');
    pane.className = 'flat-main flat-model-test';
    const probe = state.rosterProbe;
    const entries = (probe && probe.entries) || [];
    const picked = state.modelTestPick || {};
    const group = state.modelTestGroup || '';

    // 「池子」= 这一次要探/要测的范围。默认全部；也能只看某一家，免得在一长串里找。
    const clis = entries.length
      ? entries.map((entry) => entry.cli)
      : Object.keys((state.pool && state.pool.rosters) || {});
    const visible = entries.filter((entry) => !group || entry.cli === group);

    const header = document.createElement('header');
    header.className = 'flat-detail-head';
    header.innerHTML = `<div>
        <h2>测试模型</h2>
        <p class="flat-summary">先选池子，点「刷新」让平台并行去问各家 CLI 都有什么模型 —— 探完一家就先显示那一家。选中一个模型点「测试」，平台会真的调用它一次（会花一次额度），成功就说成功，失败给原因。</p>
      </div>
      <div class="flat-detail-actions">
        <label class="flat-model-test-scope">池子
          <select data-act="model-test-scope">
            <option value="">全部（${clis.length} 家）</option>
            ${clis
              .map(
                (cli) =>
                  `<option value="${escape(cli)}"${
                    group === cli ? ' selected' : ''
                  }>${escape(poolSourceName(cli))}</option>`,
              )
              .join('')}
          </select>
        </label>
        <button type="button" data-act="start-roster-probe">刷新</button>
      </div>`;
    pane.append(header);

    if (probe && probe.running) {
      const note = document.createElement('p');
      note.className = 'flat-note';
      note.textContent = `正在探测：已探完 ${probe.summary.finished} / ${probe.summary.total} 家（已列出 ${probe.summary.models} 个模型）…`;
      pane.append(note);
    } else if (probe && probe.entries && probe.entries.length) {
      const note = document.createElement('p');
      note.className = 'flat-note';
      note.textContent = `探测完成：${probe.summary.ok} / ${probe.summary.total} 家列出了模型，共 ${probe.summary.models} 个。`;
      pane.append(note);
    }

    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = (probe && probe.note) || '还没有探测结果。点右上角「刷新」让平台去问各家 CLI。';
      pane.append(empty);
      return pane;
    }

    for (const entry of visible) {
      const block = document.createElement('section');
      block.className = 'flat-spec flat-probe';
      block.dataset.cli = entry.cli;
      const stateWord =
        entry.status === 'done'
          ? `${entry.models.length} 个模型 · ${entry.seconds}s`
          : entry.status === 'running' || entry.status === 'pending'
            ? '正在探测…'
            : entry.status === 'empty'
              ? '没列出模型'
              : '探测失败';
      const rows =
        entry.status === 'done'
          ? entry.models
              .map((name) => {
                const short = name.split('/').pop();
                const modelId = `${entry.cli}/${short}`;
                const tier = ((state.pool && state.pool.models) || []).find(
                  (item) => String(item.id) === modelId,
                );
                const isPicked = picked[entry.cli] === name;
                return `<label class="flat-probe-row">
                  <input type="radio" name="probeModel" value="${escape(modelId)}" data-cli="${escape(
                    entry.cli,
                  )}" data-model="${escape(name)}"${isPicked ? ' checked' : ''}>
                  <span>${escape(short)}</span>
                  ${
                    tier
                      ? `<em class="flat-model-mark is-${escape(String(tier.tier || ''))}">${escape(
                          TIER_WORDS[String(tier.tier || '')] || String(tier.tier || ''),
                        )}</em>`
                      : '<em class="flat-model-mark is-unknown">未定档</em>'
                  }
                </label>`;
              })
              .join('')
          : '';
      block.innerHTML = `<h3>${escape(poolSourceName(entry.cli))}
          <span class="flat-note">${escape(stateWord)}</span></h3>
        ${entry.error ? `<p class="flat-trouble-error">${escape(entry.error)}</p>` : ''}
        ${rows ? `<div class="flat-probe-rows">${rows}</div>` : ''}
        ${
          picked[entry.cli]
            ? `<div class="flat-probe-run">
                 <span class="flat-note">要测：<b>${escape(String(picked[entry.cli]).split('/').pop())}</b></span>
                 <button type="button" data-act="test-model" data-model="${escape(
                   `${entry.cli}/${String(picked[entry.cli]).split('/').pop()}`,
                 )}"${state.modelTesting[entry.cli] ? ' disabled' : ''}>${
                   state.modelTesting[entry.cli] ? '正在测试…' : '测试'
                 }</button>
               </div>`
            : ''
        }
        ${
          state.modelTestResults[entry.cli]
            ? `<p class="${
                state.modelTestResults[entry.cli].ok ? 'flat-probe-ok' : 'flat-trouble-error'
              }" data-test-result="${escape(entry.cli)}">${escape(
                state.modelTestResults[entry.cli].text,
              )}</p>`
            : `<p class="${'flat-trouble-error'}" data-test-result="${escape(entry.cli)}"></p>`
        }`;
      pane.append(block);
    }
    return pane;
  }

  /** 点「测试」：真的调一次这个模型，结论写进 state（重画之后也还在）。 */
  async function testModel(button) {
    const modelId = String(button.dataset.model || '');
    if (!modelId) return;
    const cli = modelId.split('/')[0];
    state.modelTesting = {...state.modelTesting, [cli]: true};
    delete state.modelTestResults[cli];
    render();
    try {
      const result = await api('/pool/model-test', {model: modelId});
      state.modelTestResults = {
        ...state.modelTestResults,
        [cli]: {model: modelId, ok: Boolean(result.ok), text: testResultText(result)},
      };
    } catch (error) {
      state.modelTestResults = {
        ...state.modelTestResults,
        [cli]: {
          model: modelId,
          ok: false,
          text: `没测成：${String((error && error.message) || error)}`,
        },
      };
    } finally {
      state.modelTesting = {...state.modelTesting, [cli]: false};
      render();
    }
  }

  /** 一句结论：成功就说成功（耗时、它回了什么），失败就把原因原样摆出来。 */
  function testResultText(result) {
    const how = result.declared === false ? '（这个模型还没定档：直接问了它自己的 CLI 一次）' : '';
    if (result.ok) {
      return `成功 · ${result.seconds}s${how} · 它回了：${result.reply || '（空回答）'}`;
    }
    return `失败 · ${result.seconds}s${how} · ${result.error}`;
  }

  /** 校对：拉一次探测状态（界面每轮刷新都用它，不做假动画）。 */
  async function refreshRosterProbe() {
    const state_ = await api('/pool/roster-probe').catch(() => null);
    if (!state_) return null;
    state.rosterProbe = state_;
    return state_;
  }

  /**
   * 「等你处理的事」—— 右栏的第一张卡。
   *
   * 右栏原来第一张是"要做的事"（全部 9 件事的摘要），真正**要人动手**的那几件
   * 藏在列表里。把它顶到最上面，点一下就跳到那条活 —— 这一屏的第一张卡就
   * 是"我现在该干什么"。
   */
  function waitingCard() {
    const waiting = (state.tasks || []).filter((task) =>
      ['awaiting_human', 'escalated'].includes(String(task.status)),
    );
    if (!waiting.length) return '';
    const rows = waiting
      .slice(0, 5)
      .map((task) => {
        const parts = titleParts(task);
        const ago = task.updated_at ? timeAgo(task.updated_at) : '';
        const waited = ago && ago !== '刚刚' ? ` · 已经等了 ${ago.replace(/前$/, '')}` : '';
        return `<li><button type="button" data-act="open-task" data-task="${escape(task.task_id)}">
            <b>${escape(parts.main)}</b>
            <span>${escape(STATE_LABEL[task.status] || task.status)} · ${escape(
              task.last_failure?.reason ? reasonText(task.last_failure.reason) : '等你给个说法',
            )}${escape(waited)}</span>
          </button></li>`;
      })
      .join('');
    return `<section class="flat-card flat-card-waiting">
        <h3>${cardIcon('bell')}等你处理</h3>
        <ul class="flat-list flat-waiting-list">${rows}</ul>
      </section>`;
  }

  /**
   * 平台**来问**你一件事时，摆在右栏最上面的一张卡。
   *
   * 为什么单独一张卡、放在最上面：平台在等一个决定的时候，那件事是**现在**
   * 唯一重要的事。埋在额度池那张长卡片的底下（要展开、要滚到底），
   * 等于没有这一问 —— 人看不到，平台就一直等着。
   */
  function askCard() {
    const pending = state.userKeyPending || null;
    if (!pending) return '';
    return `<section class="flat-card flat-card-ask">
      <h3>平台需要你确认</h3>
      <div class="flat-userkey-ask">
        <p><b>免费额度已用尽。</b>要不要用它自己添加的 Key 继续执行？</p>
        <p class="flat-note">用的是你的 key「${escape(pending.label || '未命名')}」${
          pending.model ? `（模型 ${escape(pending.model)}）` : ''
        }。经你确认后才会使用；未确认前不会启用。</p>
        <div class="flat-dialog-actions">
          <button type="button" data-act="deny-user-key" data-key="${escape(pending.key_id)}">先不用</button>
          <button type="button" data-act="approve-user-key" data-key="${escape(pending.key_id)}" data-mode="once">同意用一次</button>
          <button type="button" data-act="approve-user-key" data-key="${escape(pending.key_id)}" data-mode="always">以后都用它</button>
        </div>
      </div>
    </section>`;
  }

  /**
   * 用户自有 API Key。
   *
   * 这一块是**人自己的钱**：加进来之后平台替它保管，但平台**不会自己花** ——
   * 免费额度用完时，平台会**来问**你，点了头才用。
   *
   * 「平台来问你了」那张卡片**不在这里**：它挂在右栏最上面（`askCard`）——
   * 埋在这张长卡片的底下，谁都找不到。
   */
  /**
   * 小图标（内联 SVG）。
   *
   * 右栏六张卡长得一模一样，是"看不出这是哪个产品"的大头 —— 一张卡一个身份，
   * 眼睛才有地方落。图标都是线稿，跟整体的细线风格一致。
   */
  const CARD_ICONS = {
    brief: '<path d="M8 6h11M8 12h11M8 18h7"/><circle cx="4" cy="6" r="1.3"/><circle cx="4" cy="12" r="1.3"/><circle cx="4" cy="18" r="1.3"/>',
    people: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19c.6-3 2.7-4.5 5.5-4.5s4.9 1.5 5.5 4.5"/><path d="M16 5.4a3 3 0 0 1 0 5.7M18 19c-.2-2.2-1.1-3.6-2.8-4.3"/>',
    chat: '<path d="M4 5.5h16v10H9.5L4.5 19z"/>',
    gauge: '<path d="M4 17.5a8 8 0 1 1 16 0"/><path d="M12 17.5l4.2-5.2"/>',
    workers: '<circle cx="8" cy="8" r="3"/><path d="M2.5 19c.6-3 2.7-4.5 5.5-4.5"/><circle cx="17" cy="9" r="2.4"/><path d="M15.5 19c.3-2.4 1.6-3.6 3.5-3.9"/>',
    stamp: '<path d="M5 19.5h14M6.5 16.5h11v-3.2l-2.8-.9-1-4.9a2 2 0 0 0-4 0l-1 4.9-2.2.7z"/>',
    ledger: '<path d="M6 4.5h11a2 2 0 0 1 2 2v13H8a2 2 0 0 1-2-2z"/><path d="M9 8.5h6M9 12h6M9 15.5h4"/>',
    bell: '<path d="M6.5 9.5a5.5 5.5 0 1 1 11 0c0 3.6 1.4 5 1.4 5H5.1s1.4-1.4 1.4-5z"/><path d="M10 18a2.1 2.1 0 0 0 4 0"/>',
    key: '<circle cx="8" cy="12" r="3.6"/><path d="M11.6 12H21l-2 2.2M17.5 12v2.6"/>',
  };

  const cardIcon = (name) =>
    `<svg class="flat-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${CARD_ICONS[name] || ''}</svg>`;

  function userKeysBlock() {
    const keys = state.userKeys || [];
    // 协议名是人给 key 起的**机器名**（「openai_chat」），界面上要让人看懂。
    const protocolName = (protocol) =>
      ({
        openai_chat: 'OpenAI 兼容',
        openai_responses: 'OpenAI Responses',
        anthropic: 'Anthropic',
      })[protocol] || '其他';
    const rows = keys.length
      ? keys
          .map(
            (key) => `<li class="flat-userkey">
              <b>${escape(key.label || '未命名')}</b>
              <span>${escape(protocolName(key.protocol))} · ${escape(key.base_url || '')}</span>
              <span class="flat-note">${
                key.approval === 'always'
                  ? '已同意一直使用'
                  : key.approval === 'once'
                    ? '已同意用一次'
                    : '还没同意使用'
              }${key.requests ? ` · 已用 ${key.requests} 次` : ''}</span>
              <button type="button" data-act="drop-user-key" data-key="${escape(key.id)}">删掉</button>
            </li>`,
          )
          .join('')
      : '<p class="flat-empty">尚未添加自有 Key。</p>';
    return `<section class="flat-userkeys">
      <h3>自有 API Key</h3>
      <p class="flat-note">平台代为保管，但<b>不会自行使用</b> —— 免费额度用尽时会征求你的确认。</p>
      <ul class="flat-list flat-userkeys-list">${rows}</ul>
      <details class="flat-userkeys-add" data-fold="userkey-add"${
        state.openFolds.has('userkey-add') ? ' open' : ''
      }>
        <summary>加一个 key</summary>
        <div class="flat-userkeys-form">
          <label>名字<input data-draft="userkey-label" data-userkey-label placeholder="例如：我的 OpenAI" maxlength="60" /></label>
          <label>协议<select data-draft="userkey-protocol" data-userkey-protocol>
            <option value="openai_chat">OpenAI 兼容（/v1/chat/completions）</option>
            <option value="openai_responses">OpenAI Responses</option>
            <option value="anthropic">Anthropic（/v1/messages）</option>
          </select></label>
          <label>地址<input data-draft="userkey-base" data-userkey-base placeholder="https://api.openai.com/v1" /></label>
          <label>模型（可以留空，让平台去问）<input data-draft="userkey-models" data-userkey-models placeholder="gpt-4.1, o3" /></label>
          <label>key<input data-draft="userkey-key" data-userkey-key type="password" placeholder="sk-..." autocomplete="off" /></label>
          <label>额外请求头（可选，JSON）<input data-draft="userkey-headers" data-userkey-headers placeholder='{"User-Agent":"Mozilla/5.0 ..."}' /></label>
          <button type="button" data-act="add-user-key">加进来</button>
          <p class="flat-note" data-userkey-error></p>
        </div>
      </details>
    </section>`;
  }

  /**
   * 额度用掉的**时间分布**：一根柱子一小时。
   * 只给总数是不行的——"是不是刚刚把某个窗口的额度打满了"是关于时间的问题。
   */
  function sparkline(buckets, pick) {
    const values = buckets.map((bucket) => Math.max(0, Number(pick(bucket) || 0)));
    const peak = Math.max(1, ...values);
    const bars = buckets
      .map((bucket, index) => {
        const value = values[index];
        const height = value ? Math.max(14, Math.round((value / peak) * 100)) : 2;
        const when = bucket.at ? timeMinute(bucket.at) : '—';
        return `<i class="${value ? 'has' : ''}" style="height:${height}%" title="${escape(when)} · ${value} 次"></i>`;
      })
      .join('');
    return `<div class="flat-spark">${bars}</div>`;
  }

  /** 什么时候用得最多。 */
  function peakNote(buckets, pick) {
    let best = null;
    for (const bucket of buckets) {
      const value = Number(pick(bucket) || 0);
      if (!best || value > best.value) best = { value, at: bucket.at };
    }
    if (!best || !best.value) return '该时段无用量';
    return `高峰 ${timeMinute(best.at)}（${best.value} 次）`;
  }

  /**
   * 额度档位库存：每档有多少模型、平台花了多少、**还剩多少**。
   * 问得到余额的档位才给数字；问不到的（免费档、按量计费）老实说"没有余额"。
   */
  function inventoryBlock() {
    const inventory = state.pool && state.pool.inventory;
    if (!inventory || !Array.isArray(inventory.tiers)) return '';
    const rows = inventory.tiers.map((tier) => {
      const balance = tier.balance;
      const spend = tier.spend || {};
      let gauge = '';
      let detail = '';
      if (balance && balance.known) {
        const interval = balance.interval || {};
        const weekly = balance.weekly || {};
        const percent = weekly.remaining_percent ?? interval.remaining_percent;
        if (percent != null) {
          gauge = `<div class="flat-gauge"><i style="width:${Math.max(0, Math.min(100, Number(percent)))}%"></i><span>${escape(percent)}%</span></div>`;
        }
        const parts = [];
        if (interval.remaining_percent != null) parts.push(`本时段还剩 ${interval.remaining_percent}%`);
        if (weekly.remaining_percent != null) parts.push(`本周还剩 ${weekly.remaining_percent}%`);
        const resets = [];
        if (interval.resets_at) resets.push(`本时段 ${timeMinute(interval.resets_at)} 重置`);
        if (weekly.resets_at) resets.push(`本周 ${timeMinute(weekly.resets_at)} 重置`);
        detail = `<p class="flat-note">${escape(parts.join(' · '))}${resets.length ? `；${escape(resets.join('，'))}` : ''}</p>
          <p class="flat-note">来源 ${escape(balance.source || '')} · ${escape(timeMinute(balance.checked_at))} 查的</p>`;
      } else if (balance && balance.known === false) {
        detail = `<p class="flat-note">无法查询余额：${escape(balance.reason || '')}</p>`;
      }
      // 计量档的**钱**：每条 provider 自己的余额（provider 自己报的数字）。
      const balances = Array.isArray(tier.balances) ? tier.balances : [];
      if (balances.length) {
        const known = balances.filter((item) => item.known);
        const unknown = balances.filter((item) => !item.known);
        detail += `<p class="flat-note">余额：${known.length
          ? known
              .map((item) => {
                if (item.remaining != null) {
                  return `${item.upstream} ${item.unit || ''} ${item.remaining}`.trim();
                }
                const amounts = (item.balances || [])
                  .map((line) => `${line.currency} ${line.total}`)
                  .join('，');
                return `${item.upstream} ${amounts}`;
              })
              .join('；')
          : '该档位的 Provider 均无可查询余额的接口'}</p>`;
        // 账号层面的用量：provider 自己报的（平台只是它的一个调用方）。
        const daily = known
          .flatMap((item) => (item.daily || []).map((row) => ({ ...row, unit: item.unit })))
          .slice(-3);
        if (daily.length) {
          detail += `<p class="flat-note">账号近几日用量（由 Provider 自报）：${escape(
            daily
              .map(
                (row) =>
                  `${row.date} ${row.requests} 次 · ${
                    row.actual_cost != null ? row.actual_cost : row.cost
                  } ${row.unit || ''}`,
              )
              .join('；'),
          )}</p>`;
        }
        if (unknown.length) {
          detail += `<p class="flat-note">${escape(
            unknown.map((item) => `${item.upstream}：${item.reason || '问不到'}`).join('；'),
          )}</p>`;
        }
      }
      return `<div class="flat-tier-row">
        <div class="flat-tier-head">
          <b>${escape(tier.label || tier.tier)}</b>
          <span>${tier.models} 个模型 · 平台已用 ${spend.requests || 0} 次${
            spend.prompt_tokens || spend.completion_tokens
              ? ` · prompt ${spend.prompt_tokens || 0} / completion ${spend.completion_tokens || 0} tokens`
              : ''
          }${spend.tokens_unknown ? ` · 有 ${spend.tokens_unknown} 次的 token 没记上` : ''}${
            spend.credits ? ` · ${spend.credits} credits（provider 记的是 credits，不是 token）` : ''
          }</span>
        </div>
        ${gauge}
        ${detail}
        <p class="flat-note">${escape(tier.note || '')}</p>
      </div>`;
    });
    return `<div class="flat-inventory">
      <h4>额度档位库存</h4>
      ${rows.join('')}
    </div>`;
  }

  /** 池子整体：最近 N 小时的用量。 */
  function timelineBlock() {
    const timeline = state.pool && state.pool.timeline;
    if (!timeline || !Array.isArray(timeline.buckets) || !timeline.buckets.length) return '';
    const buckets = timeline.buckets;
    const total = buckets.reduce((sum, bucket) => sum + Number(bucket.requests || 0), 0);
    const first = buckets[0].at;
    const last = buckets[buckets.length - 1].at;
    return `<div class="flat-timeline">
      <div class="flat-timeline-head">
        <span>最近 ${timeline.hours || buckets.length} 小时的用量</span>
        <em>${escape(peakNote(buckets, (bucket) => bucket.requests))}</em>
      </div>
      ${sparkline(buckets, (bucket) => bucket.requests)}
      <div class="flat-timeline-axis"><span>${escape(timeMinute(first))}</span><span>${escape(timeMinute(last))}</span></div>
      <p class="flat-note">这段时间共 ${total} 次请求${
        timeline.outside_window ? `；更早的还有 ${timeline.outside_window} 次，不在这个窗口里` : ''
      }。</p>
    </div>`;
  }

  /** 某个额度源自己的曲线：它的额度是什么时候没的。 */
  function upstreamTimeline(name) {
    const timeline = state.pool && state.pool.timeline;
    if (!timeline || !Array.isArray(timeline.buckets)) return '';
    const pick = (bucket) => (bucket.upstreams || {})[name] || 0;
    const total = timeline.buckets.reduce((sum, bucket) => sum + Number(pick(bucket) || 0), 0);
    if (!total) return '';
    return `<h4>用量分布</h4>
      ${sparkline(timeline.buckets, pick)}
      <p class="flat-note">${escape(peakNote(timeline.buckets, pick))}；这段时间共 ${total} 次。</p>`;
  }

  /**
   * 「任务账本」：平台替每个窗口记着的清单。
   *
   * 与「待办事项」不是一回事：那张卡是**平台的活**（谁领了、跑到哪一步），
   * 这里是**窗口自己列的待办**。会话一压缩，模型就忘了自己列过什么 —— 这份
   * 不跟着丢，因为它在平台这边，不在它的上下文里。
   *
   * 只摆还需要人知道的：未收尾的（没开始/在做）和**带原因**的收尾（做了一部分/
   * 放弃）。已完成只留计数 —— 一条绿勾占一行，会把真正要看的挤下去。
   */
  function ledgerCard() {
    const books = (state.ledgerBooks || []).filter((book) => Number(book.total || 0) > 0);
    if (!books.length) return '';
    const sum = (key) => books.reduce((total, book) => total + Number(book[key] || 0), 0);
    const booksHtml = books
      .map((book) => {
        const counts = book.counts || {};
        // 每本账最多摊开 6 条：右栏是"一眼看完"的地方，不是日志页。
        const pending = (book.items || []).filter((item) => item.status !== 'done');
        const shown = pending.slice(0, 6);
        const more = pending.length - shown.length;
        const items = shown
          .map((item) => {
            // 来源标记只给「不是窗口自己记的」那两类：平台替你记的粗账、人手写
            // 的条目。窗口自己记的是默认，每行都标一个反而全是噪音。
            const src =
              item.source === 'platform' ? '平台' : item.source === 'human' ? '人' : '';
            return `<li class="flat-ledger-item is-${escape(item.status)}"${
              src ? ` data-source="${escape(item.source)}"` : ''
            }>
              <span class="flat-ledger-tag is-${escape(item.status)}">${escape(
                LEDGER_STATUS_LABEL[item.status] || item.status,
              )}</span>
              <b>#${escape(String(item.seq))}${
                // 标记放在序号后、标题前：放标题尾巴上会被右栏挤成孤立的一行，
                // 看着像标签掉了；放在前面，折行时标题跟着走，标记不会孤悬。
                src ? `<span class="flat-ledger-src">${src}</span>` : ''
              } ${escape(item.title)}</b>
              ${item.reason ? `<span class="flat-ledger-reason">${escape(item.reason)}</span>` : ''}
            </li>`;
          })
          .join('');
        return `<div class="flat-ledger-book">
          <p class="flat-ledger-head"><b>${escape(harnessName(book.harness_id))}</b>
            <span>未完成 ${Number(book.open || 0)} · 已完成 ${Number(counts.done || 0)} · 部分 ${Number(counts.partial || 0)} · 放弃 ${Number(counts.dropped || 0)}</span>
          </p>
          ${items ? `<ul class="flat-list flat-ledger-items">${items}</ul>` : '<p class="flat-note">这本账全部收尾了。</p>'}
          ${more > 0 ? `<p class="flat-note">另有 ${more} 条没列出。</p>` : ''}
        </div>`;
      })
      .join('');
    return `<section class="flat-card flat-card-fold flat-card-ledger">
      <details data-fold="ledger"${state.openFolds.has('ledger') ? ' open' : ''}>
        <summary>${cardIcon('ledger')}任务账本 · ${
          sum('open') ? `${sum('open')} 条未完成` : '全部收尾'
        }</summary>
        ${
          state.errors.ledger
            ? `<p class="flat-note">最近一次没读到（下面是上一份）：${escape(state.errors.ledger)}</p>`
            : ''
        }
        ${
          // 一句来源说明：这张清单里既有平台按任务自动记的（开工 → 收尾），
          // 也有窗口自己拆的步骤。不说这一句，人会以为"我没让它记过"。
          booksHtml
            ? '<p class="flat-note">标「平台」「人」的不是窗口记的，其余是。</p>'
            : ''
        }
        ${booksHtml}
      </details>
    </section>`;
  }

  function rail() {
    const wrap = document.createElement('aside');
    wrap.className = 'flat-rail';
    // 管理员窗口与平台助手不是"能领活的成员"：它们审稿与协调，不干活。
    const adminId = (state.status && state.status.admin && state.status.admin.identity) || null;
    // 这一栏在**项目视图**里，旁边就是"本项目 N 条任务""待办事项" —— 所以它得是
    // **本项目的人**。以前这里直接用全局的 availability，于是这一栏数的是
    // "这台机器上所有能干活的人"，和同一屏里按项目算的其它数字两套口径（2026-11-19）。
    const memberIds = projectMemberIdSet();
    const notMember = (item) => !memberIds.has(String(item.harness_id));
    const notWorker = (item) =>
      isAdministratorHarness(item, adminId) || isPlatformAssistantHarness(item);
    const usable = state.availability.filter(
      (item) => item.usable && !notMember(item) && !notWorker(item),
    );
    // 「范围外」只数**别的窗口**：管理员与平台助手不是成员，但它们确实在这个
    // 项目里（管理员管这个项目，助手协调这个项目），算进去会让人以为项目里
    // 多了一个没登记的人。
    const outsideCount = state.availability.filter(
      (item) => item.usable && notMember(item) && !notWorker(item),
    ).length;
    // 这个项目里已经勾好的成员（新建项目时在表单里选的）。成员要等「开工配置」
    // 确认、目标提交之后才在平台上生效 —— 所以确认之前这里确实是 0 个。
    // 说成「请去指定成员」是冤枉人：人已经指定过了。
    const pickedMembers = (() => {
      const project = projectOf && projectOf();
      return project && Array.isArray(project.members) ? project.members.length : 0;
    })();
    const plan = state.plan && state.plan.draft ? state.plan.draft : null;
    const admin = adminName();
    const { items: thread, started } = adminThread();
    const brief = taskBrief();
    const helps = helpRequests();
    const unclaimed = unclaimedTasks();
    const waiting = (state.tasks || []).filter((task) =>
      ['awaiting_human', 'escalated'].includes(String(task.status)),
    );
    const requestCounts = { pending: 0, approved: 0, rejected: 0 };
    for (const row of state.projectRequests.rows) {
      if (Object.hasOwn(requestCounts, String(row.status || ''))) requestCounts[String(row.status)] += 1;
    }
    const requestSummary = state.projectRequests.error
      ? state.projectRequests.rows.length
        ? `读取失败 · 保留 ${state.projectRequests.rows.length} 条旧数据`
        : '读取失败'
      : !state.projectRequests.loaded
        ? '正在读取…'
        : state.projectRequests.rows.length
          ? `${requestCounts.pending} 待批 · ${requestCounts.approved} 已批准 · ${requestCounts.rejected} 已拒绝`
          : '暂无申请';
    const decisions = attentionCount() + waiting.length + helps.length + (plan ? 1 : 0) + (state.userKeyPending ? 1 : 0);

    wrap.innerHTML = `
      <header class="flat-rail-head">
        <p class="flat-rail-kicker">待你决策</p>
        <div class="flat-rail-lead${decisions ? ' has-value' : ' is-zero'}"><strong>${decisions}</strong><span>${decisions ? '件' : '件 · 暂无'}</span></div>
        <ul class="flat-rail-ledger" aria-label="运维摘要">
          <li><span>可执行成员</span><b>${usable.length}</b></li>
        </ul>
      </header>
      ${askCard()}
      ${waitingCard()}
      ${
        // 没有待批的申请时，这张卡只有「暂无申请」四个字 —— 一块常驻的空白。
        // 真有申请要人批才出现（历史记录在顶部「项目列表」里看）。
        requestCounts.pending > 0
          ? `<section class="flat-card flat-project-requests-summary">
        <h3>${cardIcon('stamp')}项目创建申请</h3>
        <p class="flat-note">${escape(requestSummary)}</p>
        <button type="button" data-act="open-project-requests">查看申请与审批记录</button>
      </section>`
          : ''
      }
      ${plan ? `<section class="flat-card flat-card-plan">
        <p class="flat-card-kicker">需要你决策</p>
        <h3>${cardIcon('stamp')}待批准的方案</h3>
        ${
          // 以前这三行是「方案 plan-667c… · 1 条任务」+「plan-667c…-1.md」：
          // 两个机器标识，没有一句说这份方案**要做什么**。批不批，人得先知道批什么。
          // 现在给第一条任务的名字（去掉与方案标题重复的前缀），机器号不出现在卡上。
          planHeadline(plan)
            ? `<p><b>${escape(planHeadline(plan))}</b></p>`
            : ''
        }
        <p class="flat-note">${escape((plan.document || {}).tasks || 0)} 条任务${
          planTitleOf(plan) ? ` · ${escape(planTitleOf(plan))}` : ''
        }</p>
        <details class="flat-plan-full" data-fold="plan-full"${
          state.openFolds.has('plan-full') ? ' open' : ''
        }>
          <summary>查看方案全文</summary>
          <div class="flat-plan-body">${planMarkdownHtml(plan)}</div>
        </details>
        <button type="button" data-act="approve-plan">批准，开始做</button>
        <button type="button" data-act="reject-plan" title="驳回方案：退回管理员修订后重新提交">驳回方案</button>
      </section>` : ''}
      ${
        // 有方案正文才摆这张卡；只有任务数时，中间的任务表已经把同一件事说完了。
        brief.planId
          ? `<section class="flat-card flat-card-brief">
               <h3>${cardIcon('brief')}待办事项</h3>
               <p><b>${escape(brief.title)}</b></p>
               <p class="flat-note">${(state.tasks || []).length} 条任务${unclaimed.length ? `（${unclaimed.length} 条尚未领取）` : ''}</p>
               <button type="button" data-act="open-brief">查看全部待办</button>
             </section>`
          : ''
      }
      ${ledgerCard()}
      <section class="flat-card flat-card-members">
        <h3>${cardIcon('people')}成员求助</h3>
        ${helps.length
          ? `<p class="flat-note">${helps.length} 条求助待处理</p>
             <ul class="flat-list">${helps.slice(0, 4).map((item) => `<li><b>${escape(item.owner || '未知')}</b><span>${escape(clip(item.reason || '（没写原因）', 40))}</span><span>${escape(clip(item.title, 28))}</span><button type="button" data-act="resolve-help" data-task="${escape(item.taskId)}" data-help="${escape(item.helpId)}" title="帮手把忙帮完后关掉这条求助，任务回到进行中">已解决</button></li>`).join('')}</ul>`
          : '<p class="flat-empty">暂无待处理求助。</p>'}
        <button type="button" data-act="open-members">查看成员执行情况</button>
      </section>
      <section class="flat-card flat-card-admin">
        <h3>${cardIcon('chat')}与管理员对话</h3>
        ${admin
          ? `<p><b>${escape(admin)}</b></p>
             <p class="flat-note">${!started
               ? '尚未与管理员沟通。发送一条消息，管理员即可收到。'
               : thread.length
                 ? `本轮对话 ${thread.length} 条。`
                 : '尚未发送消息。发送后管理员即可收到。'}</p>
             <p class="flat-note">用哪一个都行：「查看对话」在办公室里弹出一层，「独立窗口」另开一页、可以一直留着。</p>
             <button type="button" data-act="open-admin-chat">查看对话</button>
             <button type="button" data-act="open-direct-window">开独立窗口</button>`
          : '<p class="flat-empty">平台还没配置管理员窗口。</p>'}
      </section>
      ${(state.tasks || []).length ? installCard() : ''}
      ${poolCard()}
      <section class="flat-card flat-card-fold">
        <details data-fold="workers"${state.openFolds.has('workers') ? ' open' : ''}>
          <summary>可执行成员 · ${usable.length} 个</summary>
          ${outsideCount ? `<p class="flat-note">另有 ${outsideCount} 个登记窗口未加入本项目。</p>` : ''}
          <ul class="flat-list">${usable
            .map((item) => `<li><b>${escape(harnessName(item.harness_id))}</b><span>${escape(item.model || '模型未登记')}</span></li>`)
            .join('') || `<li class="flat-empty">${
              pickedMembers
                ? `已选 ${pickedMembers} 个成员窗口，在「开工配置」确认后生效。`
                : '暂无可执行成员窗口：请在顶部「开工配置」中指定管理员与成员。'
            }</li>`}</ul>
        </details>
        <button type="button" data-act="open-outputs" title="另开一个窗口，查看各成员的执行输出">查看成员输出</button>
      </section>`;
    return wrap;
  }

  /**
   * 群聊摘要：最近群里在说什么。
   *
   * 群聊里 180 条消息，大多是平台的回执（管理员窗口 121 条、你 55 条、成员 4 条）。
   * 人真正要知道的只有三件事：**一共多少、谁说的、最近一条是什么**。
   *
   * 每句都是算出来的，不猜：
   *   · 条数与分工 —— 按 sender_type 和平台名册算；
   *   · 最近一条 —— 时间 + 那句话（洗过机器标记；任务号换成任务名、窗口 id 换成登记名）；
   *   · 今天有没有新动静 —— 按本机时区的今天算（跟顶上那段「今天」一个口径）。
   */
  function chatDigest() {
    const messages = state.messages || [];
    if (!messages.length) return '';
    const adminId = state.status && state.status.admin && state.status.admin.identity;
    let you = 0, admin = 0, others = 0;
    for (const message of messages) {
      if (message.sender_type === 'human') you += 1;
      else if (adminId && message.sender_id === adminId) admin += 1;
      else others += 1;
    }
    const adminName = adminId ? harnessName(adminId) : '管理员窗口';
    const who = [];
    if (admin) who.push(`${adminName} ${admin} 条`);
    if (you) who.push(`你 ${you} 条`);
    if (others) who.push(`其他成员 ${others} 条`);

    const last = messages[messages.length - 1];
    const today = new Date();
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const fresh = messages.filter((message) => {
      const at = Date.parse(message.created_at || '');
      return Number.isFinite(at) && at >= dayStart;
    });

    const bits = [`群里 ${messages.length} 条消息：${who.join('、')}`];
    if (fresh.length) {
      bits.push(`今天新增 ${fresh.length} 条 —— 最后一条为 ${timeAgo(last.created_at)}`);
    } else {
      bits.push(`今天暂无新消息 —— 最后一条为 ${timeAgo(last.created_at)}`);
    }
    const said = readableMessageBody(last, { firstLineOnly: true });
    if (said) bits.push(said);
    return `${bits.join('。')}。`;
  }

  /**
   * 消息正文（人话版）。
   *
   * 正文是机器写的（"管理员 Harness 改派：FD-… → FD-…（… → opencode）"），所以：
   * 先让平台把机器标记洗掉，再把**任务号**换成任务名、**窗口 id**换成登记名 ——
   * 人读到的是"哪条活、哪个窗口"，不是编号。
   *
   * 改派那条消息里前后两个编号常常是**同一条活的两代**（接替关系），换出来的
   * 名字也就一样 —— 那就只留一个，别摆成"甲 → 甲"。
   *
   * `maxLength`：默认只留一句（摘要、左栏那一行用得上）。群聊那一栏传 `0` ——
   * 那里的正文靠 4 行截断 + 「展开全文」来收敛，**不能先砍到 140 字**：一砍，
   * 「展开全文」就永远展不出东西来（2026-10-29 的实测：真实长消息 1000+ 字，
   * 砍到 140 字后连四行都填不满，折叠等于没做）。
   */
  function readableMessageBody(message, { firstLineOnly = false, maxLength = 140 } = {}) {
    const raw = String((message && message.body) || '').trim();
    if (!raw) return '';
    // 0 = 不截断（群聊要整段原文）。
    const limit = Number(maxLength) > 0 ? Number(maxLength) : 0;
    const washed = translated(raw) || raw;
    let text = firstLineOnly ? washed.split('\n')[0].trim() : washed;
    // 任务号 → 任务名（人起的名字）
    const names = new Map();
    for (const task of state.tasks || []) {
      const id = String(task.task_id || '');
      if (!id) continue;
      names.set(id, listTitle(task));
      names.set(id.slice(3, 10), listTitle(task));
    }
    // 同一条活的两代（接替关系）：「甲 → 乙」其实是同一条活，只留一个名字 ——
    // 不然会摆成「甲 → 甲」，那句话等于没说。
    for (const [idA, titleA] of names) {
      if (!text.includes(idA)) continue;
      for (const [idB, titleB] of names) {
        if (idA === idB || titleA !== titleB || !text.includes(idB)) continue;
        text = text.split(`${idA} → ${idB}`).join(`「${titleA}」`);
        text = text.split(`${idA} -> ${idB}`).join(`「${titleA}」`);
      }
    }
    for (const [id, title] of names) {
      if (!id || !text.includes(id)) continue;
      text = text.split(id).join(`「${title}」`);
    }
    // 窗口 id → 登记名。**长的先换**：codex-window-admin 与 codex 都登记着，
    // 先换短的会把长的截成"Codex CLI-window-admin"。
    // 前后都不能再接字母/数字/横线 —— 免得把 codex-window-admin 截断，
    // 也免得把 "pi" 换成 "Pi CLI" 时顺手改掉 "pipe" 里的 pi。
    const roster = [...((state.status && state.status.harnesses) || [])]
      .filter((harness) => harness.harness_id && String(harness.harness_id).length >= 2)
      .sort((a, b) => String(b.harness_id).length - String(a.harness_id).length);
    for (const harness of roster) {
      const id = String(harness.harness_id);
      const name = harness.name || id;
      // 前后都不能再接字母/数字/横线 —— 免得把 codex-window-admin 截断。
      text = text.replace(
        new RegExp(`(^|[^A-Za-z0-9_-])${id}(?![A-Za-z0-9_-])`, 'g'),
        (match, before) => `${before}${name}`,
      );
    }
    // `limit` 为 0 就是「整段都要」（群聊那一栏）：不能因为它小于长度就把正文砍空。
    return limit > 0 && text.length > limit ? `${text.slice(0, limit)}…` : text;
  }

  /**
   * 「同一件事」怎么认。
   *
   * 平台上同一次失败会被写成十几条独立消息：除了正文里那个时间戳，它们一字
   * 不差。按字面比，一条都合并不掉（`collab-big-g1` 里那条
   * `admin harness call exited 1` 就是 11 条，正文各带各的时间戳，21 天里
   * 没人看得出它们是同一件事）。所以比较之前先把**唯一会变的那一段**抹平：
   * ISO 时间戳换成占位符、连续空白压成一个空格。
   *
   * 只抹时间戳，**不抹 hex 也不抹数字** —— 这条是量出来的，不是省事：
   * 把 `\b[0-9a-f]{7,}\b` 和 `\d+` 也归一化，全库会多合并 9 组，而那 9 组
   * 是**真的不同**的事：
   *
   *   已向 qoder-member-1 派发任务… / 已向 qoder-member-2 派发任务…   （两个成员）
   *   管理员 Harness 改派：FD-9431c1… → FD-554d39… / FD-2af478… → FD-9b32…  （两条不同的活）
   *   回路闸门自检第 1 封 / 第 5 封                                     （两次不同的自检）
   *
   * 误合并会把两条不同的错误说成一条，比不合并更糟。宁可少合并。
   *
   * 全库实测：只抹时间戳 → 20 组被合并，其中 4 组原文不同（差异**只有**时间戳）；
   * 再加 hex/数字 → 29 组，13 组原文不同（多出来的 9 组就是上面那类误合并）。
   *
   * 抹平只发生在**比较键**上 —— 屏幕上显示的仍然是原文。
   */
  function chatRepeatKey(message) {
    const sender = `${(message && message.sender_type) || ''}:${(message && message.sender_id) || ''}`;
    const body = String((message && message.body) || '')
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '〈时间〉')
      .replace(/\s+/g, ' ')
      .trim();
    return `${sender}\u0000${body}`;
  }

  /**
   * 相邻、同一发送者、同一件事 → 压成一条。
   *
   * 只合并**相邻**的：同一句话今天说一次、明天说一次是两次真事，中间隔着别的
   * 消息就更不能并。也不跨发送者 —— 两个窗口都在报同一个错，那是两件事。
   */
  function collapseChatRepeats(messages) {
    const rows = [];
    for (const message of messages) {
      const key = chatRepeatKey(message);
      const at = String((message && message.created_at) || '').replace('T', ' ').slice(5, 16);
      const last = rows[rows.length - 1];
      if (last && last.key === key) {
        last.items.push({ at, message });
        continue;
      }
      rows.push({ key, message, items: [{ at, message }] });
    }
    return rows;
  }

  /**
   * 「展开全文」只在正文**真被截断**时才出现 —— 所以必须在节点进了 DOM 之后量。
   *
   * 技术日志（`harness call exited` / `ERROR …` / `Traceback` 那些）默认就是收着的：
   * 它们正是被 4 行 clamp 截住的那批消息，不需要再额外判断正文里有没有这些词。
   *
   * 列表收着的时候（`.flat-chat-list{display:none}`）量出来全是 0，那就先不量：
   * 展开群聊会重画一次，那一帧再量。
   *
   * **已知前提（本轮不处理）**：这是**一次性**测量，只在重画后的那一帧跑。
   * 所以窗口从宽拉窄、而这一屏又恰好没有重画时，原来没被截断的消息可能已经被
   * 截断了却没有「展开全文」，反过来（变宽后不再截断的仍挂着按钮）也一样。
   * 这批数据实测 1440 → 900 → 768 是 29 / 11 且双向对账 0 失配，没暴露出来。
   * 要彻底解决得挂 resize 监听（或 `ResizeObserver`），那是另一个话题，
   * 这里只把前提写清楚，不顺手加。
   */
  function armChatClamp(list) {
    if (!list.clientHeight) return;
    for (const item of list.querySelectorAll('.flat-msg')) {
      const body = item.querySelector('p');
      if (!body) continue;
      const more = item.querySelector('.flat-msg-more');
      if (body.scrollHeight <= body.clientHeight + 1) {
        if (more) more.remove();
        continue;
      }
      if (more) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'flat-msg-more';
      button.textContent = '展开全文';
      button.setAttribute('aria-expanded', 'false');
      body.after(button);
    }
  }

  /** 重画之后，把我**展开过**的那几条照原样摊开。 */
  function applyChatOpen(list) {
    if (!state.chatOpen.size) return;
    for (const item of list.querySelectorAll('.flat-msg')) {
      const key = item.dataset.msgKey || '';
      if (!key || !state.chatOpen.has(key)) continue;
      item.classList.add('is-open');
      const button = item.querySelector('.flat-msg-more');
      if (!button) continue;
      button.textContent = '收起';
      button.setAttribute('aria-expanded', 'true');
    }
  }

  /** 群聊：办公室的对话就在平台的群里（不是本地的假消息）。 */
  /**
   * 项目群聊：收起来只占一条。
   *
   * 之前是把消息横着摆在一条 190px 的带子里，消息被切一半、还有一条
   * 横向滚动条——那不算“放在这里”。现在收成一条带子，需要看完整
   * 历史时才展开（纵向滚动）。正文默认 4 行，长了给「展开全文」；
   * 同一个人连着说的几句只在第一句上写名字和时间；同一件事被报成
   * 十几条的，压成一条「重复 N 次 · 展开」。
   */
  function chat() {
    const wrap = document.createElement('section');
    wrap.className = 'flat-chat' + (state.chatExpanded ? ' is-expanded' : '');
    const head = document.createElement('div');
    head.className = 'flat-chat-head';
    const title = document.createElement('h3');
    title.textContent = '项目群聊';
    const count = document.createElement('span');
    count.className = 'flat-chat-count';
    count.textContent = state.messages.length ? `${state.messages.length} 条` : '暂无消息';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'flat-chat-toggle';
    toggle.dataset.act = 'chat-toggle';
    toggle.textContent = state.chatExpanded ? '收起 ▾' : '展开 ▴';
    toggle.setAttribute('aria-expanded', String(Boolean(state.chatExpanded)));
    head.append(title, count, toggle);
    wrap.append(head);
    const digest = document.createElement('p');
    digest.className = 'flat-chat-digest';
    digest.textContent = chatDigest();
    if (digest.textContent) wrap.append(digest);
    const list = document.createElement('div');
    list.className = 'flat-chat-list';
    if (!state.messages.length) {
      const empty = document.createElement('p');
      empty.className = 'flat-empty';
      empty.textContent = '群内暂无消息。';
      list.append(empty);
    }
    // 定向消息不属于群聊（只有发送方与收件方看得到），不能混进来。
    const groupMessages = state.messages.filter(
      (message) => !(Array.isArray(message.refs) ? message.refs : []).includes(DIRECT_REF),
    );
    // 40 条真实消息里，同一次失败会被平台写成十几条 —— 先按「同一件事」压成组，
    // 再取最后 40 组：重复刷屏挤不掉真实历史。
    const rows = collapseChatRepeats(groupMessages).slice(-40);
    // 「同一个人连着说」的上一句是谁（sender_type:sender_id）。组首才画 meta。
    let prevSender = '';
    for (const row of rows) {
      // 一组 1 条时 `row.message` 就是那一条；多条时它是组里的第一条（拿人名用）。
      const message = row.message;
      const item = document.createElement('article');
      const isHuman = message.sender_type === 'human';
      // 成员窗口提的「要改目标」：群里一眼要看见（这是等群主拍板的事）。
      const isGoalChange = (Array.isArray(message.refs) ? message.refs : []).includes(
        GOAL_CHANGE_REF,
      );
      const senderKey = `${message.sender_type || ''}:${message.sender_id || ''}`;
      const isCont = Boolean(prevSender) && prevSender === senderKey;
      prevSender = senderKey;
      item.className =
        'flat-msg' +
        (isHuman ? ' is-human' : '') +
        (isGoalChange ? ' is-goal-change' : '') +
        (isCont ? ' is-cont' : ' is-turn-start');
      // 展开状态按 message_id 记：重画之后还认得出来是同一条。
      item.dataset.msgKey = String(message.message_id || `${senderKey}#${row.items[0].at}`);
      const who = isHuman ? '你' : harnessName(message.sender_id) || '平台';
      const body = readableMessageBody(message, { maxLength: 0 }) || message.body || '';
      // meta（名字 + 时间）只留在这一轮的第一条上：40 条消息里一半的字是重复的名字。
      const meta = isCont
        ? ''
        : `<b>${escape(who)}</b><span class="flat-msg-at">${escape(row.items[0].at)}</span>`;
      const flag = isGoalChange ? '<em class="flat-msg-flag">要改目标</em>' : '';
      const count = row.items.length;
      // 重复组的展开状态也记在 `state.chatOpen` 里（前缀 `dup:` 区分）。
      // 同一个界面上两个展开控件（「展开全文」和重复组的「展开」）必须一个脾气：
      // 15 秒一重画，只保住一个、另一个自己收回去，用的人只会觉得是 bug。
      const dupKey = `dup:${item.dataset.msgKey}`;
      const dupOpen = count > 1 && state.chatOpen.has(dupKey);
      const dup = count > 1 ? `<em class="flat-msg-dup">重复 ${count} 次</em>` : '';
      const dupMore =
        count > 1
          ? `<button type="button" class="flat-msg-dup-more" aria-expanded="${String(
              dupOpen,
            )}">${dupOpen ? '收起' : '展开'}</button>`
          : '';
      // 合并掉的那几条：点「展开」才出现，只给时间 + 正文，不再重复 badge。
      const dupList =
        count > 1
          ? `<div class="flat-msg-dup-list"${dupOpen ? '' : ' hidden'}>${row.items
              .slice(1)
              .map(
                (entry) =>
                  `<div class="flat-msg-dup-item"><span class="flat-msg-at">${escape(
                    entry.at,
                  )}</span><div class="flat-msg-dup-body">${escape(
                    readableMessageBody(entry.message, { maxLength: 0 }) ||
                      entry.message.body ||
                      '',
                  )}</div></div>`,
              )
              .join('')}</div>`
          : '';
      item.innerHTML = `${meta}${flag}${dup}${dupMore}<p>${escape(body)}</p>${dupList}`;
      list.append(item);
    }
    // 点击用**委托**挂在列表上：40 条各挂一个 listener，重画一次就散一地。
    list.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const more = target.closest('.flat-msg-more');
      if (more) {
        const item = more.closest('.flat-msg');
        if (!item) return;
        const open = !item.classList.contains('is-open');
        item.classList.toggle('is-open', open);
        more.textContent = open ? '收起' : '展开全文';
        more.setAttribute('aria-expanded', String(open));
        const key = item.dataset.msgKey || '';
        if (!key) return;
        if (open) state.chatOpen.add(key);
        else state.chatOpen.delete(key);
        return;
      }
      const dupMore = target.closest('.flat-msg-dup-more');
      if (dupMore) {
        const item = dupMore.closest('.flat-msg');
        const extra = item ? item.querySelector('.flat-msg-dup-list') : null;
        if (!extra) return;
        const open = Boolean(extra.hidden);
        extra.hidden = !open;
        dupMore.textContent = open ? '收起' : '展开';
        dupMore.setAttribute('aria-expanded', String(open));
        // 展开后追加的那几条落在滚动区**下方**：不滚一下，用户视角就是
        // "点了没反应"（QA 实测：`scrollTop` 一直是 0，而第一条追加项在
        // 底部 9257 那里）。只滚到「刚好露出第一条」，所以用 `nearest` ——
        // `center` 会把这条上面的组头/正文顶出可视区，看着像跳了一段。
        //
        // 收起也必须处理：拿掉几千像素内容后，浏览器会把越界的 `scrollTop`
        // **夹到新的上限**，观感就是"一点收起，页面被弹到列表最底部，刚才
        // 那组不见了"（实测 5808 → 5437，而新的 maxScrollTop 正好 5437）。
        // 把锚点钉回**用户刚点的那一组**（`item`，带 badge 和按钮的那个容器；
        // 不是 `extra` —— 收起后它是隐藏的，滚它没意义）。
        // 这跟"收起时不许滚"不矛盾：那条要禁的是**无条件滚到底**，而这里
        // 恰好相反 —— 把人留在自己刚操作的地方。
        if (open) {
          if (extra.firstElementChild) {
            extra.firstElementChild.scrollIntoView({ block: 'nearest' });
          }
        } else {
          item.scrollIntoView({ block: 'nearest' });
        }
        // 和「展开全文」同一条心智：展开过的，重画之后还是展开的。
        const key = item.dataset.msgKey || '';
        if (!key) return;
        if (open) state.chatOpen.add(`dup:${key}`);
        else state.chatOpen.delete(`dup:${key}`);
      }
    });
    wrap.append(list);
    // 「有没有被截断」只有进了 DOM 才量得出来：排到下一帧，这一屏画完再量。
    requestAnimationFrame(() => {
      if (!list.isConnected) return;
      // 量之前先记住「刚才是不是贴在底部」。插「展开全文」会把内容撑高几十像素，
      // 而把它拉到最底的那行代码（`chat-toggle` 处理器里）**已经跑过了** ——
      // 撑高之后再没人把滚动条拉回去，用户看到的是"点开群聊停在倒数第三行"。
      // 量完自己再钉一次，只在本来就贴着底的时候钉（人在翻历史就别抢他位置）。
      const wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 4;
      armChatClamp(list);
      applyChatOpen(list);
      if (wasAtBottom) list.scrollTop = list.scrollHeight;
    });
    const form = document.createElement('form');
    form.className = 'flat-chat-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '在项目群聊中发言（@ 管理员即可直接通知管理员）';
    input.setAttribute('aria-label', '群聊消息');
    input.dataset.draft = 'chat';
    const send = document.createElement('button');
    send.type = 'submit';
    send.textContent = '发送';
    form.append(input, send);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const body = String(input.value || '').trim();
      if (!body) return;
      input.value = '';
      dropDraft('chat');
      try {
        // 在群里手动 @ 了管理员，就真的建一条 mention（不只是文字）：
        // 平台靠 mention 建投递记录，管理员才收得到。
        const adminId = adminIdentity();
        const mentions =
          adminId && (body.includes(`@${adminId}`) || body.includes('@管理员')) ? [adminId] : [];
        await api('/messages', { body, mentions, refs: mentions.length ? ['to-admin'] : [] });
        await refresh();
      } catch (error) {
        state.error = String(error.message || error);
        render();
      }
    });
    wrap.append(form);
    return wrap;
  }

  // ---------------------------------------------------------------- 交互

  async function select(taskId) {
    state.selected = state.tasks.find((task) => task.task_id === taskId) || null;
    state.detail = null;
    state.output = null;
    state.failureOutput = null;
    Object.assign(state.experiences, {
      taskId: String(taskId || ''),
      loaded: false,
      loading: false,
      data: null,
      injection: null,
      error: '',
      actionError: '',
      busy: '',
    });
    // 这条活定给了谁：**每次看一条就现读一次**，不从全局的分配轮快照里翻 ——
    // 那个快照只读"开着的轮"（`state=open`），裁决过之后轮就 decided 了，
    // 恰恰在最想撤销的时候一条都翻不到。
    state.assignment = null;
    render();
    try {
      const [detailData, outputData, assignmentData] = await Promise.all([
        api(`/tasks/${encodeURIComponent(taskId)}`),
        api(`/tasks/${encodeURIComponent(taskId)}/output`).catch(() => null),
        // 读不到就当"不知道"，不把失败说成"没人被分到"。
        api(`/allocation/assignment?task_id=${encodeURIComponent(taskId)}`).catch(() => null),
      ]);
      state.detail = detailData;
      state.output = outputData;
      state.assignment = assignmentData;
      // 「本次失败的真实日志」要看的是**失败那一轮**，不是正在重跑的那一轮。
      const failedAttempt = failedAttemptId(detailData);
      if (failedAttempt && outputData?.output?.attempt_id !== failedAttempt) {
        const failed = await api(
          `/tasks/${encodeURIComponent(taskId)}/output?attempt_id=${encodeURIComponent(failedAttempt)}`,
        ).catch(() => null);
        if (failed) state.failureOutput = failed;
      }
    } catch (error) {
      state.error = String(error.message || error);
    }
    render();
  }

  async function doAction(action, payload) {
    try {
      await api(payload.route, payload.body);
      await refresh();
      return true;
    } catch (error) {
      state.error = String(error.message || error);
      render();
      // 失败要说出来 —— 调用方（取消那条活）要靠这个知道**没成**，
      // 别让它以为动作已经落地了。
      return false;
    }
  }

  // ---------------------------------------------------- 自有 API Key

  /** 把用户自己加的 key 读回来（只读列表与遮罩，key 本身不在这条路上）。 */
  async function loadUserKeys() {
    try {
      const result = await api('/user-keys');
      state.userKeys = result.keys || [];
      state.userKeyPending = result.pending || null;
    } catch (error) {
      // 没连平台的时候这一段没有意义，不该在顶上报错。
      state.userKeys = [];
      state.userKeyPending = null;
    }
  }

  // ---------------------------------------------------- 任务账本（记忆书）

  /**
   * 读本群各窗口的账本。
   *
   * 读失败时**保留上一份**并记错误：账本刚被写过、下一轮读失败，不该因此把
   * 清单从屏幕上抹掉 —— "忘掉"正是这个功能要防的事。空数组只有真的读到空
   * 才会覆盖（读失败走 catch，碰不到 `state.ledgerBooks`）。
   */
  async function loadLedgerBooks() {
    const scope = scopeKey();
    try {
      const result = await api('/ledger/books');
      if (scope !== scopeKey()) return;
      state.ledgerBooks = Array.isArray(result.books) ? result.books : [];
      state.errors.ledger = '';
    } catch (error) {
      if (scope === scopeKey()) state.errors.ledger = String((error && error.message) || error);
    }
  }

  async function addUserKey() {
    const form = root.querySelector('.flat-userkeys-form');
    if (!form) return;
    const error = form.querySelector('[data-userkey-error]');
    const value = (selector) => String(form.querySelector(selector)?.value || '').trim();
    const label = value('[data-userkey-label]');
    const key = value('[data-userkey-key]');
    if (!label || !key) {
      if (error) error.textContent = '名称与 Key 均为必填。';
      return;
    }
    const models = value('[data-userkey-models]')
      .split(/[,，\s]+/)
      .filter(Boolean);
    // 额外请求头：有的网关先看 User-Agent / 会话头才肯答（Cloudflare error 1010
    // 就是这一类）。按 JSON 写，填错就说填错，不让它悄悄生效。
    let headers = {};
    const rawHeaders = value('[data-userkey-headers]');
    if (rawHeaders) {
      try {
        const parsed = JSON.parse(rawHeaders);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        headers = Object.fromEntries(
          Object.entries(parsed).map(([name, val]) => [String(name), String(val)]),
        );
      } catch (problem) {
        if (error) error.textContent = '额外请求头要写成 JSON 对象，例如 {"User-Agent": "Mozilla/5.0 ..."}。';
        return;
      }
    }
    try {
      await api('/user-keys', {
        label,
        protocol: value('[data-userkey-protocol]') || 'openai_chat',
        base_url: value('[data-userkey-base]'),
        key,
        models,
        ...(Object.keys(headers).length ? { headers } : {}),
      });
      if (error) error.textContent = '';
      form.querySelector('[data-userkey-key]').value = '';
      form.querySelector('[data-userkey-models]').value = '';
      // 加过了：草稿清掉（否则重画会把刚加过的 key 又填回表单里）。
      dropDraft('userkey-key');
      dropDraft('userkey-models');
      await refresh();
    } catch (problem) {
      if (error) error.textContent = String(problem.message || problem);
    }
  }

  async function dropUserKey(keyId) {
    if (!keyId) return;
    try {
      await apiDelete(`/user-keys/${encodeURIComponent(keyId)}`);
      await refresh();
    } catch (error) {
      state.error = String(error.message || error);
      render();
    }
  }

  async function answerUserKey(keyId, mode) {
    if (!keyId) return;
    try {
      await api(`/user-keys/${encodeURIComponent(keyId)}/${mode === 'none' ? 'deny' : 'approve'}`, {
        mode: mode === 'none' ? 'none' : mode,
      });
      await refresh();
    } catch (error) {
      state.error = String(error.message || error);
      render();
    }
  }

  // 左栏窗口行右键：给这一家 Harness 再开一个窗口。
  // 只认带 `data-add-member-from` 的行（窗口行）；别的地方右键照旧。
  //
  // 两个事件都接：`contextmenu` 是标准那一个；有的内嵌浏览器只发
  // `mousedown(button=2)` 不发 `contextmenu`，只接一个就会出现"右键没反应"。
  const openMemberMenuAt = (event) => {
    const row = event.target.closest?.('[data-add-member-from]');
    if (!row) return;
    // 行本身是个 <button>：不拦掉的话右键可能顺带触发它的点击（切换视图）。
    event.preventDefault();
    event.stopPropagation();
    memberMenu.open(String(row.dataset.addMemberFrom || ''), event.clientX, event.clientY);
  };
  root.addEventListener('contextmenu', openMemberMenuAt);
  root.addEventListener('mousedown', (event) => {
    if (event.button !== 2) return;
    openMemberMenuAt(event);
  });

  // 有人正在打字：立刻记进内存，并攒着落盘（`persistDraftsSoon` 自己节流）。
  // `input` 与 `change` 都听：文本框走 input，下拉框在老浏览器上只发 change。
  const noteDraft = (event) => {
    const field = event.target.closest?.('[data-draft]');
    if (!field) return;
    drafts.fields[field.dataset.draft] = field.value;
    persistDraftsSoon();
  };
  root.addEventListener('input', noteDraft);
  root.addEventListener('change', noteDraft);

  // 记住哪些折叠卡片是开着的（右栏每 15 秒重画一次，不记住就会"啪"地合上）。
  // 两种键都认：`data-fold`（整张卡）与 `data-fold-key`（卡里面的分组，例如
  // 「装 CLI」按状态分的那几组）—— 只认前者时，卡里的分组一重画就合上。
  root.addEventListener('toggle', (event) => {
    const fold = event.target.closest?.('details[data-fold], details[data-fold-key]');
    if (!fold) return;
    const key = fold.dataset.fold || fold.dataset.foldKey;
    if (!key) return;
    if (fold.open) {
      state.openFolds.add(key);
      state.closedFolds.delete(key);
    } else {
      state.openFolds.delete(key);
      state.closedFolds.add(key);
    }
    // 开合卡片是**唯一不经过 render()** 的视图变化：不在这里立刻写一次，就得等
    // 下一轮 15 秒重画才落盘 —— 这中间刷新一下就白开了。
    persistViewState();
  }, true);

  root.addEventListener('change', (event) => {
    // 模型清单里的挑选：记进 state（重画之后还在）。
    const modelRadio = event.target.closest('input[name="flatModelMode"]');
    if (modelRadio) {
      const block = modelRadio.closest('.flat-model');
      const harnessId = block ? String(block.dataset.harness || '') : '';
      if (harnessId) {
        state.modelPicks[harnessId] = {
          mode: modelRadio.value === 'pool' ? 'pool' : 'cli',
          modelId: String(modelRadio.dataset.modelId || ''),
        };
      }
      return;
    }
    const source = event.target.closest('#flatSourceSelect');
    if (source) {
      state.source = source.value === 'demo' ? 'demo' : 'platform';
      void refresh();
      return;
    }
    const sort = event.target.closest('#flatSort');
    if (sort) {
      state.sort = sort.value || 'updated';
      state.page = 1;
      render();
      return;
    }
    const size = event.target.closest('#flatPageSize');
    if (size) {
      state.pageSize = Number(size.value) || 20;
      state.page = 1;
      render();
    }
  });

  // 助手的提问框：回车就发（Shift+回车留着换行）。
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    const input = event.target;
    if (!input || input.id !== 'flatAssistantQuestion') return;
    event.preventDefault();
    void askAssistant(input.value);
  });

  root.addEventListener('change', (event) => {
    const field = event.target;
    if (!field) return;
    if (field.dataset && field.dataset.act === 'model-test-scope') {
      state.modelTestGroup = String(field.value || '');
      render();
      return;
    }
    if (field.name === 'probeModel' && field.dataset.cli) {
      // 每家只记一个：人要测的是"这一家的这个模型"。
      state.modelTestPick = {...state.modelTestPick, [field.dataset.cli]: String(field.dataset.model || '')};
      render();
    }
  });

  root.addEventListener('click', (event) => {    // 任务行里的「看本次失败的真实日志」：选那条活，再把日志滚到眼前。
    const jump = event.target.closest('[data-jump="log"]');
    if (jump) {
      const taskId = jump.dataset.task;
      if (taskId) {
        void select(taskId).then(() => {
          document.getElementById('flatFailLog')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      }
      return;
    }
    // 「换看某条活」的按钮没有 data-act，只有 data-open-task —— 必须在
    // data-act 过滤**之前**处理，否则点了没反应。
    const openTask = event.target.closest('button[data-open-task]');
    if (openTask) {
      // 这个按钮在 <summary> 里：不阻止默认行为的话，点它会顺手把这一行展开。
      event.preventDefault();
      state.view = { kind: 'tasks', id: null };
      void select(openTask.dataset.openTask);
      return;
    }
    const button = event.target.closest('button[data-act]');
    if (!button) return;
    if (button.dataset.act === 'retry-refresh') {
      // 保留当前内容并禁用按钮，直到这次真实请求给出成功或失败结果。
      state.error = null;
      button.disabled = true;
      button.textContent = '正在重试…';
      void refresh();
      return;
    }
    if (button.dataset.act === 'open-project-requests') {
      state.view = { kind: 'alerts', id: null };
      render();
      root.querySelector('[data-project-requests]')?.scrollIntoView({ block: 'start' });
      return;
    }
    if (['refresh-project-requests', 'retry-project-requests'].includes(button.dataset.act)) {
      button.disabled = true;
      button.textContent = '正在读取…';
      void loadProjectCreationRequests().then(() => render());
      return;
    }
    if (button.dataset.act === 'submit-agent-application') {
      event.preventDefault();
      void submitAgentApplication();
      return;
    }
    if (button.dataset.act === 'retry-agent-applications') {
      void loadAgentApplications().then(() => render());
      return;
    }
    if (button.dataset.act === 'open-approve-request' || button.dataset.act === 'open-reject-request') {
      openProjectRequestDecision(String(button.dataset.request || ''), button.dataset.act === 'open-approve-request' ? 'approve' : 'reject');
      return;
    }
    // 一次新的动作开始：把上一条"没成"的提示收起来（这次要是再失败，会写新的）。
    if (state.error) {
      state.error = null;
      render();
    }
    if (button.dataset.act === 'save-model-choice') {
      void saveModelChoice(button);
      return;
    }
    if (button.dataset.act === 'add-own-model') {
      openOwnModelForm();
      return;
    }
    if (button.dataset.act === 'probe-pool') {
      void probePool();
      return;
    }
    if (button.dataset.act === 'use-undeclared') {
      void useUndeclaredModel(button);
      return;
    }
    if (button.dataset.act === 'edit-tier') {
      // 这些按钮挂在 <label> 里（那一行同时是单选项）：不拦住的话，点「改档」
      // 会顺带把这一行选上。
      event.preventDefault();
      editTier(button);
      return;
    }
    if (button.dataset.act === 'retier-model') {
      event.preventDefault();
      void retierModel(button);
      return;
    }
    if (button.dataset.act === 'withdraw-model') {
      event.preventDefault();
      void withdrawModel(button);
      return;
    }
    if (button.dataset.act === 'retier-upstream') {
      event.preventDefault();
      void retierUpstream(button);
      return;
    }
    if (button.dataset.act === 'withdraw-upstream') {
      event.preventDefault();
      void withdrawUpstream(button);
      return;
    }
    if (button.dataset.act === 'dismiss-model-note') {
      state.modelNote = '';
      render();
      return;
    }
    if (button.dataset.act === 'add-member') {
      button.disabled = true;
      void addMemberToProject(String(button.dataset.harness || ''));
      return;
    }
    if (button.dataset.act === 'remove-member') {
      button.disabled = true;
      void removeMemberFromProject(String(button.dataset.harness || ''));
      return;
    }
    if (button.dataset.act === 'provision-window') {
      void provisionWindow(String(button.dataset.harness || ''), button);
      return;
    }
    if (button.dataset.act === 'stop-window') {
      askStopWindow(button, String(button.dataset.harness || ''));
      return;
    }
    if (button.dataset.act === 'stop-window-confirm') {
      void stopWindow(String(button.dataset.harness || ''), button);
      return;
    }
    if (button.dataset.act === 'dismiss-error') {
      // 按钮写着「知道了」，按了就得真的消失。以前只 render() 不清 state，
      // 于是提示一直挂着 —— 人点了没反应，只能以为没点上。
      state.error = null;
      render();
      return;
    }
    if (button.dataset.act === 'dismiss-member-note') {
      state.memberNote = '';
      render();
      return;
    }
    if (button.dataset.act === 'show-all-tasks') {
      state.filter = 'all';
      state.page = 1;
      render();
      return;
    }
    if (button.dataset.act === 'back-tasks') {
      // 从详情回到任务表（会话式的主从切换）。
      state.selected = null;
      state.detail = null;
      state.output = null;
      state.failureOutput = null;
      render();
      return;
    }
    if (button.dataset.act === 'open-assistant' || button.dataset.act === 'assistant-detail') {
      // 巡检与上报的详细面板是另一块（顶栏那个按钮），这里把它叫起来。
      document.getElementById('adminAgentBtn')?.click();
      return;
    }
    if (button.dataset.act === 'assistant-preset') {
      // 常用问题：点了就是问（不让人再抄一遍）。
      void askAssistant(button.dataset.question || button.textContent);
      return;
    }
    if (button.dataset.act === 'assistant-send') {
      const input = root.querySelector('#flatAssistantQuestion');
      const question = input ? input.value : '';
      if (!String(question || '').trim()) {
        input?.focus();
        return;
      }
      void askAssistant(question);
      return;
    }
    if (button.dataset.act === 'start-project') {
      // 空项目里的那一步：把第一次用的人直接送到「开工配置」（写一句要做的事）。
      onStart?.();
      return;
    }
    if (button.dataset.act === 'page-prev') {
      state.page = Math.max(1, state.page - 1);
      render();
      return;
    }
    if (button.dataset.act === 'installs-probe') {
      // 人的动作：现在去问这台机器上有没有这些命令。
      void loadInstalls({ probe: true });
      return;
    }
    if (button.dataset.act === 'events-all') {
      state.allEvents = !state.allEvents;
      render();
      return;
    }
    if (button.dataset.act === 'chat-toggle') {
      state.chatExpanded = !state.chatExpanded;
      render();
      if (state.chatExpanded) {
        const list = root.querySelector('.flat-chat-list');
        if (list) list.scrollTop = list.scrollHeight;
      }
      return;
    }
    if (button.dataset.act === 'open-task' && button.dataset.task) {
      // 「等你处理」那一张：点一下就跳到那条活。
      void select(button.dataset.task);
      return;
    }
    if (button.dataset.act === 'open-brief') {
      const brief = taskBrief();
      openPanel(briefDialog, {
        title: brief.title,
        note: brief.planId ? `方案 ${brief.planId}（给人看的那一份）` : '',
        body: briefBody(brief),
      });
      // 方案原文是"源码一样"的段落：让**平台**翻成一句人话（翻不出来就还是原文）。
      // 摘要存在 state 里 —— 只写进 DOM 的话，下一次刷新（15 秒）就把它抹掉了。
      if (brief.markdown) {
        if (state.briefSummaryFor !== brief.markdown) {
          state.briefSummaryFor = brief.markdown;
          state.briefSummary = '';
          void summarize(brief.markdown).then((summary) => {
            if (summary && state.briefSummaryFor === brief.markdown) {
              state.briefSummary = summary;
              render();
            }
          });
        }
      }
      return;
    }
    if (button.dataset.act === 'resolve-help' && button.dataset.task && button.dataset.help) {
      // 帮手销假：接口不接受浏览器自报的身份，网关用进程里的成员凭证去调。
      // 成功后 refresh() 会让这条求助从卡上消失（`help_resolved` 就是"有结论了"）。
      void doAction('/task/help/resolve', {
        route: '/task/help/resolve',
        body: { task_id: button.dataset.task, help_id: button.dataset.help },
      });
      return;
    }
    if (button.dataset.act === 'open-members') {
      const rows = memberStats();
      const body = rows.length
        ? `<table class="flat-table">
             <thead><tr><th>成员</th><th>在手</th><th>排队</th><th>提交</th><th>返修</th><th>放弃</th><th>通过率</th><th>中位耗时</th></tr></thead>
             <tbody>${rows.map((row) => `<tr>
                <td>${escape(row.name)}</td>
                <td>${row.active}</td>
                <td>${row.queued}</td>
                <td>${row.submissions}</td>
                <td>${row.reworks}</td>
                <td>${row.abandons}</td>
                <td>${row.score === null ? '未知' : Math.round(row.score * 100) + '%'}</td>
                <td>${row.median === null ? '未知' : row.median + 's'}</td>
              </tr>`).join('')}</tbody>
           </table>`
        : '<p class="flat-empty">还没有可核验的跳转。</p>';
      openPanel(memberDialog, {
        title: '成员动态',
        note: '全部从平台事件日志算：提交与放弃归事件的 actor，返修与通过归任务当前持有者。这是观测指标，不是能力认证。',
        body,
      });
      return;
    }
    if (button.dataset.act === 'open-direct-window') {
      // 独立窗口（另开一个标签页）：与管理员的定向消息。
      window.open('/direct.html', 'agent-office-direct', 'width=820,height=760');
      return;
    }
    if (button.dataset.act === 'add-user-key') {
      void addUserKey();
      return;
    }
    if (button.dataset.act === 'drop-user-key') {
      void dropUserKey(button.dataset.key);
      return;
    }
    if (button.dataset.act === 'approve-user-key') {
      void answerUserKey(button.dataset.key, button.dataset.mode || 'once');
      return;
    }
    if (button.dataset.act === 'deny-user-key') {
      void answerUserKey(button.dataset.key, 'none');
      return;
    }
    if (button.dataset.act === 'open-outputs') {
      // 独立窗口（另开一个标签页）：每个窗口做完活之后都说了什么。
      window.open('/outputs.html', 'agent-office-outputs', 'width=980,height=860');
      return;
    }
    if (button.dataset.act === 'open-admin-chat') {
      // 用 show() 而不是 showModal()：这个面板是**边聊边看**的，不是必须处理完
      // 才能做别的事的表单。模态会把整页推进 inert —— 2026-11-05 的 human-sim
      // 里「批准，开始做」就是这样被它拦了 15 次（P2-8）。
      // 层叠交给 CSS 的 fixed + z-index；不再进 top layer，所以点得到后面的按钮。
      if (!adminDialog.open) adminDialog.show();
      syncAdminDialog();
      return;
    }
    if (button.dataset.act === 'open-model-test') {
      state.view = { kind: 'model-test', id: null };
      void refreshRosterProbe().then(() => render());
      return;
    }
    if (button.dataset.act === 'start-roster-probe') {
      button.disabled = true;
      button.textContent = '正在探测…';
      void api('/pool/roster-probe', {})
        .then((snapshot) => {
          state.rosterProbe = snapshot;
          render();
        })
        .catch((error) => {
          state.error = `探测失败：${String((error && error.message) || error)}`;
          render();
        });
      return;
    }
    if (button.dataset.act === 'test-model') {
      void testModel(button);
      return;
    }
    if (button.dataset.act === 'apply-trouble-model') {
      void applyTroubleModel(button);
      return;
    }
    if (button.dataset.act === 'dismiss-trouble') {
      dismissTrouble(button);
      return;
    }
    if (button.dataset.act === 'alloc-candidates-retry') {
      void loadAllocationCandidates(button.closest('.flat-allocation'));
      return;
    }
    if (button.dataset.act === 'alloc-decide') {
      void decideAllocation(button, { defer: false });
      return;
    }
    if (button.dataset.act === 'alloc-defer') {
      void decideAllocation(button, { defer: true });
      return;
    }
    if (button.dataset.act === 'alloc-revoke') {
      void revokeAssignment(button);
      return;
    }
    if (['load-experiences', 'retry-experiences', 'refresh-experiences'].includes(button.dataset.act)) {
      void loadExperiences();
      return;
    }
    if (button.dataset.act === 'experience-decision') {
      void decideExperience(button);
      return;
    }
    if (button.dataset.act === 'toggle-experience-injection') {
      void toggleExperienceInjection();
      return;
    }
    if (button.dataset.act === 'return-for-changes') {
      void returnForChanges(button);
      return;
    }
    if (button.dataset.act === 'confirm-release') {
      void confirmRelease(button);
      return;
    }
    if (button.dataset.act === 'close-admin-chat') {
      adminDialog.close();
      return;
    }
    if (button.dataset.act === 'page-next') {
      state.page += 1;
      render();
      return;
    }
    const task = state.selected;
    if (button.dataset.act === 'override' && task) {
      void doAction('/task/budget_override', {
        route: '/task/budget_override',
        body: { task_id: task.task_id, reason: '人工解除尝试次数上限：尝试预算已用完' },
      });
      return;
    }
    if (button.dataset.act === 'ask-dispatch' && task) {
      void askAdminToDispatch([task.task_id]);
      return;
    }
    if (button.dataset.act === 'reassign' && task) {
      const adminId = adminIdentity();
      void doAction('/messages', {
        route: '/messages',
        body: {
          body: [
            `请将该任务改派给仍有额度的窗口：${task.title || task.task_id}（${task.task_id}）`,
            `上次执行方：${task.owner || '无人持有'}`,
            task.last_failure?.reason ? `失败原因：${task.last_failure.reason}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          // 这条是**说给管理员听的**：mention 让它进他的收件箱，
          // refs 让它出现在"与管理员对话"面板里。
          mentions: adminId ? [adminId] : [],
          task_id: task.task_id,
          refs: ['to-admin', 'reassign-request'],
        },
      });
      return;
    }
    if (button.dataset.act === 'approve-plan') {
      const draft = state.plan && state.plan.draft;
      if (!draft) return;
      void doAction('/plan/approve', { route: '/plan/approve', body: { plan_id: draft.plan_id } });
    }
    if (button.dataset.act === 'reject-plan') {
      const draft = state.plan && state.plan.draft;
      if (!draft) return;
      void (async () => {
        const answer = await askDecision({
          title: '驳回方案',
          note: `方案 ${draft.plan_id}：驳回之后它会退回给管理员，改一版再来找你。`,
          label: '驳回原因（平台将记录）',
          placeholder: '例如：范围太大，先做核心链路',
        });
        if (!answer) return;
        if (!answer.text) {
          state.error = '驳回方案需说明原因 —— 平台会记录该说明，供后续修订参考。';
          render();
          return;
        }
        await doAction('/plan/reject', {
          route: '/plan/reject',
          body: { plan_id: draft.plan_id, reason: answer.text },
        });
      })();
      return;
    }
    const decision = button.dataset.act && button.dataset.act.startsWith('decide-')
      ? button.dataset.act.slice('decide-'.length)
      : '';
    if (button.dataset.act === 'merge-confirm' && task) {
      // 二次确认：先把**要合的那一版**读出来给人看，再让他抄一遍。
      //
      // 为什么不让人凭记忆填：合进主树之后只能靠 revert 撤回，而"抄错一位"在
      // 40 位哈希上几乎必然发生。所以界面把真值摆出来，人只需要照着敲 —— 这一步
      // 的价值不是校验知识，而是**逼人看清自己要合的是哪一版**。
      void (async () => {
        state.error = null;
        let detail = null;
        try {
          detail = await api(`/tasks/${encodeURIComponent(task.task_id)}`);
        } catch (error) {
          state.error = `读不到这条活的提交信息：${error.message}`;
          render();
          return;
        }
        const diff = (detail && detail.diff) || {};
        const commit = String(diff.head_commit || '');
        const branch = String(diff.branch || '');
        if (!commit) {
          state.error = '平台还没有这条活的提交（没有可合的内容）。';
          render();
          return;
        }
        const answer = await askDecision({
          title: '确认合入主树',
          note:
            `要合进主树的是 ${commit}${branch ? `（分支 ${branch}）` : ''}。`
            + '合入之后只能靠 revert 撤回，所以请把这串 commit 抄一遍再确认。',
          label: '要合入的 commit（照上面抄）',
          placeholder: commit,
        });
        if (!answer) return;
        const typed = String(answer.text || '').trim().toLowerCase();
        if (typed.length < 7 || !commit.toLowerCase().startsWith(typed)) {
          state.error = `确认串与要合的那一版不一致（要合的是 ${commit}）。没有合入任何东西。`;
          render();
          return;
        }
        await doAction('/human/merge', {
          route: '/human/merge',
          body: { task_id: task.task_id, confirm_commit: typed },
        });
      })();
      return;
    }
    if (decision && task) {
      void (async () => {
        const spec = {
          resume: {
            title: '回答问题',
            note: '你的回答会记录在平台，执行成员可见；该任务将交回其继续处理。',
            label: '你的回答（可留空，建议写明）',
            route: '/human/resume',
          },
          reopen: {
            title: '重新打开任务',
            note: '清除当前执行者，该任务回到「待领取」，任何成员均可领取。',
            label: '重新打开的原因（可留空）',
            route: '/human/reopen',
          },
          release: {
            title: '重新分派',
            note: '该任务将回到「待领取」列表，等待下一轮分派。',
            label: '重新分派的原因（可留空）',
            route: '/human/release',
          },
          cancel: {
            title: '取消任务',
            note: '取消即终止：该任务不会再被执行。',
            label: '取消原因（必填）',
            route: '/human/cancel',
          },
        }[decision];
        if (!spec) return;
        const needsOverride = decision === 'release' && releaseNeedsOverride(task);
        const answer = await askDecision({
          title: spec.title,
          note: spec.note,
          label: spec.label,
          placeholder: decision === 'cancel' ? '例如：任务方向有误，先暂停' : '',
          override: needsOverride,
        });
        if (!answer) return;
        if (decision === 'cancel' && !answer.text) {
          state.error = '取消任务需说明原因 —— 平台会记录该说明。';
          render();
          return;
        }
        if (needsOverride && !answer.override) {
          // 平台会回 409（R10 §8），但让人自己读那个码不如直接说清楚。
          state.error = '该任务的尝试次数已用尽。重新分派前需勾选「不再限制尝试次数」。';
          render();
          return;
        }
        if (decision === 'cancel' && !CANCEL_STATES.has(String(task.status))) {
          // 列表里的状态可能已经过期了（这条活刚被别人收口）。先问一句，别把一个
          // 早就结束的活再取消一遍，也别因此去惊动管理员。
          state.error = '该任务状态已变更（可能已被处理），无需取消。请刷新后查看。';
          render();
          return;
        }
        const body = { task_id: task.task_id };
        if (decision === 'resume' || decision === 'reopen') {
          if (answer.text) body.answer = answer.text;
        } else if (decision === 'release') {
          body.reason = answer.text;
          if (needsOverride && answer.override) body.budget_override = true;
        } else {
          body.reason = answer.text;
        }
        const ok = await doAction(spec.route, { route: spec.route, body });
        // 只有**真的取消了**才去通知管理员 —— 取消失败还去发消息，等于谎报。
        if (decision === 'cancel' && ok) await notifyAdminOfCancel(task, answer.text);
      })();
    }
  });

  /**
   * 取消一条活之后，**必须**给管理员发一条群消息。
   *
   * 为什么：管理员 worker 只认三种群消息（`project-goal` / `project-goal-answer` /
   * `reassign-request`）。取消不在其中 —— 不通知他，他就在一份已经不成立的计划
   * 上继续干活（方案快照里那条还在、分配轮照旧收口）。
   *
   * 这条消息带 `task-cancelled` 标记，管理员那边会就**这一条原本要做的部分**重新
   * 细化一版（或者确认不用再做了），其余按原计划继续。
   */
  async function notifyAdminOfCancel(task, reason) {
    const adminId = adminIdentity();
    const title = task.title || task.task_id;
    // 机器读的那份（任务号 + 原因 + 标题）放 refs 里；正文是人话。
    const envelope = {
      task_id: task.task_id,
      title,
      reason: String(reason || '').trim(),
    };
    try {
      await doAction('/messages', {
        route: '/messages',
        body: {
          body: [
            `取消任务：${envelope.reason}`,
            `（这一条：${title}）`,
            '管理员将针对原计划内容重新细化，或确认不再执行；其余部分按原计划继续。',
          ].join('\n'),
          // mention 让它进管理员的收件箱，refs 让它出现在「与管理员对话」面板里。
          mentions: adminId ? [adminId] : [],
          task_id: task.task_id,
          refs: [
            'to-admin',
            'task-cancelled',
            `task-cancelled:${task.task_id}`,
            `task-cancelled-json:${JSON.stringify(envelope)}`,
          ],
        },
      });
    } catch (error) {
      // 活已经取消了（那一步成功了），通知失败不能把取消本身说成没成 —— 但得让人
      // 知道管理员**没**被通知到。
      state.error = `任务已取消，但未能通知管理员：${error.message}`;
      render();
    }
  }

  // ---------------------------------------------------------------- 数据

  /**
   * 把这一屏要显示的机器文本一次问平台要回来。
   *
   * 只问**没问过**的（`wording.js` 里有缓存），所以每 15 秒的刷新不会变成
   * 每 15 秒一次请求。
   */
  async function loadWording() {
    const texts = [];
    for (const task of state.tasks || []) {
      if (task.last_failure?.reason) texts.push(task.last_failure.reason);
      if (task.task_id) texts.push(task.task_id);
    }
    for (const event of state.events || []) {
      if (event?.event_name) texts.push(event.event_name);
    }
    const plan = state.plan && state.plan.draft ? state.plan.draft : null;
    const path = plan && plan.document ? plan.document.markdown_path : '';
    if (path) texts.push(path);
    if (texts.length) await humanize(texts);
    // 群聊的消息正文也是机器写的（"管理员 Harness 改派：FD-… → FD-…"）。
    // 只问**最近这几十条**（下面就摆这些），问过的走缓存，不重复问。
    const recent = (state.messages || []).slice(-40).map((message) => String(message.body || '')).filter(Boolean);
    if (recent.length) await humanize(recent, 'text');
  }

  async function loadProjectCreationRequests() {
    const scope = scopeKey();
    const requests = state.projectRequests;
    if (requests.loading) return false;
    requests.loading = true;
    try {
      const data = await api('/project-creation-requests');
      if (scope !== scopeKey()) return false;
      if (!Array.isArray(data.requests)) throw new Error('平台回包缺少 requests');
      requests.rows = data.requests;
      requests.loaded = true;
      requests.error = '';
      return true;
    } catch (error) {
      // 只记错误，绝不用空数组覆盖旧数据；首次失败时 loaded 仍保持 false。
      if (scope === scopeKey()) requests.error = String(error.message || error);
      return false;
    } finally {
      if (scope === scopeKey()) requests.loading = false;
    }
  }

  async function runRefresh(options) {
    // 人点了刷新 → 顺手**重探一遍**池子（新增的免费额度、变成收费的额度都要知道）。
    // 平时 15 秒的自动刷新不探：探一次要问二十几个上游。
    const wantProbe = Boolean(options && options.probe);
    // 换项目时，上一份「正在看哪条活 / 哪个窗口」不能跟过来。
    //
    // 办公室实例只挂载一次（main.js：`if (!office && !officePending)`），切项目
    // 只换 activeProject，state 始终是同一个对象。实测（2026-11-26）：从「大项目
    // 协作」切到「协作演练」后，页面标题已经换成新项目，中间却还停在上一个项目的
    // 任务详情上 —— 等于把 A 区的东西摆进 B 区。读接口那边每个查询都带 group_id，
    // 数据没有串；串的是**界面自己的记忆**。
    const scopeId = String(((projectOf && projectOf()) || {}).id || '');
    // 旧项目的请求可能在新项目刷新之后才落地：落地时若已经换了项目，整轮丢弃，
    // 否则 A 项目的 `/tasks`、`/messages` 会覆盖 B 项目的 state（写入的是旧数据）。
    const refreshScopeId = scopeId;
    const isStale = () =>
      String(((projectOf && projectOf()) || {}).id || '') !== refreshScopeId;
    if (state.projectId && scopeId && state.projectId !== scopeId) {
      // 旧项目最后的状态先落回它自己的桶；再把新项目存过的视图装回 state。
      // 不这样做的话，B 会继承 A 的筛选/页码，下一次 render() 的
      // `persistViewState()` 又会把 A 的视图写进 B 的桶，覆盖 B 原来那份。
      writeViewState(currentViewState(), state.projectId);
      applyViewState(readViewState(scopeId));
      // 下面这些都属于上一个项目：不清就会在新项目标题下显示旧数据（读失败时
      // 保留旧值的策略只在同一项目内成立），或让两个项目的读数混在一张表里。
      state.selected = null;
      state.detail = null;
      state.output = null;
      state.failureOutput = null;
      state.experiences = {
        taskId: '',
        loaded: false,
        loading: false,
        data: null,
        injection: null,
        error: '',
        actionError: '',
        busy: '',
      };
      state.assignment = null;
      state.tasks = [];
      state.events = [];
      state.allEvents = false;
      state.chatOpen = new Set();
      state.messages = [];
      state.messagesLoaded = false;
      state.messagesCursor = 0;
      state.availability = [];
      state.loaded = false;
      state.roster = null;
      state.rosterProbe = null;
      state.status = null;
      state.scope = null;
      state.allocation = { rounds: [], loaded: false };
      state.plan = null;
      state.briefSummary = '';
      state.briefSummaryFor = '';
      // 按窗口缓存的任务书属于上一个项目，留着会在新项目里被误命中。
      state.windowSpecs = {};
      // 账本属于上一个项目：不清就会把 A 区窗口的清单摆进 B 区（这正是
      // 「不同区域的历史混进来」那一类问题）。
      state.ledgerBooks = [];
      state.assistantLive = null;
      state.assistantRuns = [];
      state.assistantError = '';
      state.modelPicks = {};
      state.modelTestPick = {};
      state.modelTestResults = {};
      state.modelTesting = {};
      state.modelTestGroup = '';
      state.tierEdit = null;
      state.modelNote = '';
      state.memberNote = '';
      // 项目创建申请/Agent 申请是按项目会话读的：旧 rows 不能挂在 B 的待批栏下。
      Object.assign(state.projectRequests, {
        rows: [],
        loaded: false,
        loading: false,
        error: '',
        actionError: '',
        busy: '',
      });
      Object.assign(state.agentApplications, {
        rows: [],
        loaded: false,
        loading: false,
        for: '',
        error: '',
        actionError: '',
        busy: false,
      });
      state.errors = { events: '', availability: '', messages: '', pool: '', plan: '', ledger: '' };
      state.error = null;
      // 指纹也必须清：否则「新项目恰好也是空任务表」会被判成数据没变，整屏跳过
      // 重画，标题与表格还停在上一个项目的画面上。
      state.quickSignature = '';
      state.viewSignature = '';
      // 输入框里的半句话也属于上一个项目：换成这个项目自己的（多半是空的）。
      // 先把这个项目可能还在 250ms 防抖里没落盘的字写回它自己的桶，再换新项目的
      // 桶；然后把 DOM 输入框改成新项目的值 —— 不能只是清空，否则紧接着的
      // `captureDrafts()` 会把 DOM 里的空串当成新项目的草稿，把新项目自己存的
      // 那份也覆盖掉。
      writeDrafts(drafts.fields, state.projectId);
      drafts.fields = readDrafts(scopeId);
      drafts.focus = '';
      root.querySelectorAll('[data-draft]').forEach((field) => {
        const saved = drafts.fields[field.dataset.draft];
        field.value = saved === undefined ? '' : saved;
      });
    }
    if (scopeId) state.projectId = scopeId;
    let probed = null;
    if (wantProbe) {
      probed = await api('/pool/probe', {}).catch(() => null);
      if (isStale()) return;
    }
    try {
      const scope = projectScope() || (projectOf && projectOf());
      state.scope = scope;
      if (state.source === 'demo') {
        const snapshot = ensureDemoRuntime().snapshot();
        state.tasks = snapshot.tasks || [];
        state.messages = snapshot.messages || [];
        state.status = { connected: false, group_id: '（本地样例）' };
        state.availability = [];
        state.pool = null;
        state.plan = null;
        state.ledgerBooks = [];
        Object.assign(state.projectRequests, { rows: [], loaded: true, loading: false, error: '', actionError: '', busy: '' });
        Object.assign(state.agentApplications, { rows: [], loaded: true, loading: false, for: '', error: '', actionError: '', busy: false });
        state.error = null;
        state.errors = { events: '', availability: '', messages: '', pool: '', plan: '' };
        render();
        return;
      }
      // 先把**任务表**画出来，再去补右栏与群聊：额度池要问 provider 的余额
      // （几秒），等它回来才出第一屏，看着就像卡住了。
      //
      // 但**事件**必须跟任务表一起到：按人归堆要知道每条活是谁接的（从领取事件
      // 看），分两批到的话第一屏会先摆成"一堆没人接"，等事件到了再重排 —— 一闪。
      const projectRequestsRead = loadProjectCreationRequests();
      const [statusResult, tasksResult, eventsResult] = await Promise.allSettled([
        api('/status'),
        api('/tasks'),
        api('/events?limit=400'),
      ]);
      if (isStale()) return;
      // 任务请求失败不能伪装成「暂无任务」：保留可读错误与重试入口。
      if (tasksResult.status === 'rejected') {
        throw new Error(`任务读取失败：${tasksResult.reason?.message || tasksResult.reason || '网络不可用'}`);
      }
      const status = statusResult.status === 'fulfilled' ? statusResult.value : state.status;
      const tasks = tasksResult.value;
      const events = eventsResult.status === 'fulfilled' ? eventsResult.value : { events: state.events };
      if (statusResult.status === 'rejected') state.error = '平台状态读取失败，任务数据可能不是最新；请重试。';
      else {
        state.status = status;
        if (String(state.error || '').startsWith('平台状态读取失败') || String(state.error || '').startsWith('任务读取失败：')) {
          state.error = null;
        }
      }
      if (eventsResult.status === 'fulfilled') {
        state.events = events.events || [];
        state.errors.events = '';
      } else {
        state.errors.events = String(eventsResult.reason?.message || eventsResult.reason);
      }
      const all = tasks.tasks || [];
      state.tasks = scope ? all.filter(scope.matches) : all;
      // 这里**不**清 state.error：一次失败的提示要留到人下一次动手为止。
      // 每 15 秒把它抹掉，等于"点了没反应" —— 提示闪过就没了，人只记得没反应。
      // 不自动选中第一条活：默认给人看**任务表**，点开哪条再看哪条
      // （会话式的用法：先看列表，再点进去）。
      //
      // 这一笔是"先把任务表画出来"（额度池要问二十几个上游，几秒）。但它以前
      // **每轮都画**，于是每 15 秒页面都会自己刷一下、把展开的折叠块合上 —— 人
      // 看到的就是"我刚打开想看的东西被刷掉了"。所以它只在**任务这一部分真的
      // 变了**时才画：首次加载，或确实有新任务/状态变化。
      const quick = quickSignature();
      if (!state.loaded || quick !== state.quickSignature) {
        state.quickSignature = quick;
        render();
      }
      const poolReadAt = Date.now();
      // 窗口名单与状态栏**先**落地：池子那一次读可能要十几秒（冷启动要问各家
      // CLI 的名册），把它和名单放在同一个 Promise.all 里，慢的那个会把快的
      // 一起拖住 —— 名单空着、状态栏没数。
      const availability = await api('/availability')
        .then((value) => ({ value }))
        .catch((error) => ({ error }));
      if (isStale()) return;
      if (availability.error) {
        state.errors.availability = String(availability.error.message || availability.error);
      } else {
        state.availability = availability.value.availability || [];
        state.errors.availability = '';
        state.loaded = true;
      }
      // 安装清单**自己一段、自己重绘**：它不该等额度池那几秒（那边一问就是二十几个
      // 上游）才跟着出现。没读到就让它自己说没读到，别一直挂着「正在读取」。
      // 读到的安装方式不会每 15 秒变，所以只取一次；失败时等人点「探测」再重试。
      //
      // 探测（跑每条 CLI 的 `--version`）**只由人点**，进页面不探。
      // 以前空项目会顺带探一次，理由是「人正等着知道缺哪个 CLI」。但探测是六个子进程，
      // 回来之后这块要整块重画 —— 人正在看的清单被自己换掉，看到的就是「页面又自己
      // 刷了一下」。清单里缺哪个，人点一下「探测」就能知道；页面不替他决定。
      //
      // 探过的结果存了一份在浏览器里（`install-cache`）：页面重载不该让它退回
      // 「还没探测」，否则人看到的是「探完了过一会又变回去」。
      if (!state.installs && !state.installsError) {
        const cachedInstalls = readInstallCache();
        state.installs = cachedInstalls ? cachedInstalls.payload : null;
        if (!state.installs) void loadInstalls();
      }
      // 顶栏的状态：平台连不连得上、几个窗口**在跑**（平台上的在场事实，不猜）。
      // 「在跑」只认进程报过到：注册表里的在线是注册那一刻的声明，进程停了它不会变。
      const online = state.availability.filter((item) => item.status === 'online').length;
      onStatus?.({
        connected: Boolean(status?.connected),
        online,
        offline: state.availability.length - online,
      });
      const failed = (error) => ({ __error: String((error && error.message) || error) });
      // 首屏从 0 读全（翻完所有页），之后只带上一轮游标取增量。
      const messageSince = state.messagesLoaded
        ? Math.max(0, Number(state.messagesCursor) || 0)
        : 0;
      // 名册只服务助手面板；不在那一页时不每轮都拉。
      const needAssistantRoster = state.view && state.view.kind === 'assistant';
      const [pool, plan, messages, live, roster, runs] = await Promise.all([
        probed ? Promise.resolve(probed) : api('/pool').catch(failed),
        api('/plan').catch(failed),
        fetchMessageDelta(messageSince).catch(failed),
        // 助手此刻的状态：收到没、在忙什么、答完没。读不到就留旧值。
        api('/assistant/live').catch(failed),
        // 本群名册：谁在线、在忙什么、谁是管理员。
        needAssistantRoster ? api('/roster').catch(failed) : Promise.resolve(null),
        // 助手这一轮做了什么（引擎写在服务器本地的 trace，这里读成摘要）。
        api('/assistant/runs').catch(() => ({ runs: [] })),
        loadUserKeys(),
        // 本群各窗口的任务账本（平台替窗口记着的清单）。
        loadLedgerBooks(),
        // 分配轮：有没有一轮开着、哪条活还没定人。读不到就当没有，不编。
        api('/allocation/rounds?state=open')
          .then((data) => {
            if (!isStale()) state.allocation = { rounds: data.rounds || [], loaded: true };
          })
          .catch(() => {
            if (!isStale()) state.allocation = { rounds: [], loaded: false };
          }),
        projectRequestsRead,
      ]);
      if (isStale()) return;
      // 这一轮读到的池子是**发起时**的状态：要是这期间有人定过档（探针/定档
      // 写进去的更新鲜），就别用这份旧的盖上去。
      if (pool.__error) {
        state.errors.pool = pool.__error;
      } else {
        state.errors.pool = '';
        if (poolReadAt >= state.poolAt) {
          state.pool = pool;
          state.poolAt = poolReadAt;
        }
      }
      if (probed) {
        // 探过了：把与上次的差别记下来（多了什么、谁换了档、谁还没定档）。
        state.poolProbe = comparePool(probed);
        savePoolSnapshot(probed);
      }
      if (plan.__error) state.errors.plan = plan.__error;
      else {
        state.plan = plan;
        state.errors.plan = '';
      }
      if (messages.__error) state.errors.messages = messages.__error;
      else {
        const incoming = Array.isArray(messages.messages) ? messages.messages : [];
        if (state.messagesLoaded && messageSince > 0) {
          // 增量合并：按 message_id 去重；旧测试替身忽略 since_seq 返回全量时，
          // 按 created_seq 过滤掉已读行，避免重复追加或旧消息覆盖新状态。
          const byId = new Map();
          for (const message of state.messages) {
            const key = String((message && (message.message_id || `seq:${message.created_seq}`)) || '');
            if (key) byId.set(key, message);
          }
          for (const message of incoming) {
            const seq = Number((message && message.created_seq) || 0);
            if (seq && seq <= messageSince) continue;
            const key = String((message && message.message_id) || `seq:${seq}`);
            if (key) byId.set(key, message);
          }
          state.messages = [...byId.values()].sort(
            (a, b) => Number((a && a.created_seq) || 0) - Number((b && b.created_seq) || 0),
          );
        } else {
          state.messages = incoming;
        }
        state.messagesCursor = Math.max(
          Number(state.messagesCursor) || 0,
          Number(messages.nextSeq) || 0,
          ...state.messages.map((message) => Number((message && message.created_seq) || 0)),
        );
        state.errors.messages = '';
        // 只有成功才宣布“读到了”；失败保留旧消息，不把失败翻译成暂无消息。
        state.messagesLoaded = true;
        // 群消息刚落地：管理员细化连续失败到阈值的话，该弹窗了
        // （弹过的不再弹 —— 见 maybeShowRefineFailDialog 的签名记忆）。
        maybeShowRefineFailDialog();
      }
      state.assistantRuns = runs.runs || [];
      // 助手此刻在干什么：读到就更新；读失败就**保留上一份**（不把失败说成
      // "它没在动" —— 那会把一次网络抖动说成平台停摆）。
      if (!live.__error) state.assistantLive = live.live || null;
      if (roster && !roster.__error) state.roster = roster || null;
      state.events = events.events || [];
      // 人话从平台来（问过的会缓存，不会每 15 秒问一次）。
      await loadWording();
      if (isStale()) return;
    } catch (error) {
      if (!isStale()) state.error = String(error.message || error);
    }
    // **数据没变就别重画。**
    //
    // 15 秒一轮的重画会把正在看的东西刷掉：展开的折叠块合上、刚滚到的位置
    // 弹回去、正在读的一行字消失 —— 而多数时候平台上的东西一个字都没变。
    // 所以先算一份"这一屏依赖什么"的指纹，跟上一轮一样就**整块跳过**。
    // 指纹只覆盖**视图真的用到**的东西：少写一项会导致该刷不刷，多写一项
    // 会让"没变"被判成"变了"（等于没修）。
    const signature = viewSignature();
    if (signature === state.viewSignature) return;
    state.viewSignature = signature;
    render();
  }

  // 单飞：定时轮询撞上上一轮未归时不叠加；手动刷新（probe）等在途跑完后补一次，
  // 避免「点刷新没探池」「慢接口越堆越多」。
  let refreshInFlight = null;
  let refreshInFlightScope = '';
  let refreshQueued = null;
  let refreshQueuedProbe = false;
  const refreshScopeKey = () => String(((projectOf && projectOf()) || {}).id || '');
  function refresh(options) {
    const wantProbe = Boolean(options && options.probe);
    const scope = refreshScopeKey();
    if (refreshInFlight) {
      // Same project + ordinary refresh: share the in-flight request. A probe
      // request or a project switch must eventually run again: the old result
      // is discarded as stale, so returning the old promise would leave the new
      // project waiting for the next 15-second timer.
      if (refreshInFlightScope === scope && !wantProbe) return refreshInFlight;
      if (refreshQueued) {
        refreshQueuedProbe = refreshQueuedProbe || wantProbe;
        return refreshQueued;
      }
      refreshQueuedProbe = wantProbe;
      const runNext = () => {
        refreshQueued = null;
        const probe = refreshQueuedProbe;
        refreshQueuedProbe = false;
        return refresh(probe ? { probe: true } : {});
      };
      refreshQueued = refreshInFlight.then(runNext, runNext);
      return refreshQueued;
    }
    refreshInFlightScope = scope;
    let current;
    current = runRefresh(options).finally(() => {
      if (refreshInFlight === current) {
        refreshInFlight = null;
        refreshInFlightScope = '';
      }
    });
    refreshInFlight = current;
    return refreshInFlight;
  }

  /**
   * **任务这一部分**变没变 —— 首屏那一笔只依赖它。
   *
   * 与 `viewSignature` 分开：首屏抢在额度池之前画，那时池子还没有新数据，
   * 拿整屏指纹去比一定"不等"，等于没判断。
   */
  function quickSignature() {
    return [
      state.tasks.map((task) => `${task.task_id}:${task.status}:${task.owner || ''}:${task.updated_at || ''}`).join('|'),
      (state.events || []).length,
      state.status ? `${state.status.connected ? 1 : 0}:${state.status.group_id || ''}` : '-',
      state.error || '',
      state.errors.events,
      state.errors.availability,
    ].join('#');
  }

  /**
   * 这一屏依赖什么 —— 一份紧凑指纹。
   *
   * 只取**会影响画面**的量：任务与它们的状态/归属/时间、事件最后一条的序号、
   * 窗口名单的在线状态、额度池、方案、群消息条数与最后序号、助手跑过的轮次、
   * 当前读的是哪份数据、以及"译文缓存又长了几条"。
   *
   * 刻意不含 `state.selected` / `state.view` 这类**人点出来的**状态：它们变的时候
   * 调用方本来就直接 render()，不靠这一轮轮询。
   */
  function viewSignature() {
    const tasks = (state.tasks || []).map(
      (task) =>
        `${task.task_id}:${task.status}:${task.owner || ''}:${task.attempt_no || 0}:${task.updated_at || ''}`,
    );
    const events = state.events || [];
    const lastEvent = events.length ? `${events.length}:${events[events.length - 1]?.seq ?? ''}` : '0';
    const windows = (state.availability || []).map(
      (item) => `${item.harness_id}:${item.status || ''}:${item.usable ? 1 : 0}:${item.model || ''}`,
    );
    const pool = state.pool
      ? `${(state.pool.upstreams || []).length}:${(state.pool.models || []).length}:${
          ((state.pool.usage || {}).requests || 0)
        }`
      : '-';
    const plan = state.plan && state.plan.draft ? String(state.plan.draft.plan_id || 'draft') : '-';
    const messages = state.messages || [];
    const lastMessage = messages.length ? `${messages.length}:${messages[messages.length - 1]?.created_seq ?? ''}` : '0';
    const runs = (state.assistantRuns || []).length;
    // 助手的**此刻**状态与本群名册：面板要跟着它们变（收到没、在忙谁、答完没）。
    const live = state.assistantLive;
    const liveSignature = live
      ? `${live.state || ''}:${live.run_id || ''}:${live.updated_at || ''}:${live.stale ? 1 : 0}`
      : '-';
    const roster = state.roster;
    const rosterSignature = roster
      ? (roster.members || [])
          .map((row) => `${row.harness_id}:${row.live ? 1 : 0}:${row.running_tasks || 0}:${row.last_task_status || ''}`)
          .join('|')
      : '-';
    // 分配轮：只要有"还没定人"的活，这一屏就要重画（左侧红点与那一页都靠它）。
    const allocation = allocationPending()
      .map((item) => `${item.round.round_id}:${item.task.task_id}:${(item.applications || []).length}`)
      .join('|');
    const installs = state.installs
      ? (state.installs.installers || [])
          .map((row) => `${row.harness_id}:${row.status}:${row.version || ''}`)
          .join('|')
      : state.installsError || '-';
    const projectRequests = `${state.projectRequests.loaded ? 1 : 0}:${state.projectRequests.loading ? 1 : 0}:${
      state.projectRequests.error
    }:${state.projectRequests.actionError}:${state.projectRequests.busy}:${JSON.stringify(state.projectRequests.rows)}`;
    const agentApplications = `${state.agentApplications.loaded ? 1 : 0}:${state.agentApplications.loading ? 1 : 0}:${
      state.agentApplications.error
    }:${state.agentApplications.actionError}:${state.agentApplications.busy ? 1 : 0}:${JSON.stringify(state.agentApplications.rows)}`;
    // 账本：条目状态一改（窗口自己回写"做完了/放弃了"）这一屏就要跟着变。
    const ledger = (state.ledgerBooks || [])
      .map((book) => `${book.harness_id}:${book.total}:${book.open}:${book.updated_at || ''}`)
      .join('|');
    const projectMembers = Array.isArray(state.status?.project_members)
      ? state.status.project_members.map(String).sort().join(',')
      : '-';
    return [
      state.source,
      state.loaded ? 1 : 0,
      state.messagesLoaded ? 1 : 0,
      state.status ? `${state.status.connected ? 1 : 0}:${state.status.group_id || ''}:${state.status.operator_type || ''}` : '-',
      tasks.join('|'),
      lastEvent,
      windows.join('|'),
      pool,
      plan,
      lastMessage,
      runs,
      liveSignature,
      rosterSignature,
      allocation,
      installs,
      projectRequests,
      agentApplications,
      ledger,
      projectMembers,
      state.error || '',
      Object.values(state.errors).join('|'),
      state.memberNote || '',
      // 译文是异步补上的：数据一样、译文刚到，也必须重画一次。
      wordingVersion(),
    ].join('#');
  }

  /**
   * 盯着**正在跑**的那条活。
   *
   * 平台的 `/output` 读的是 worker 正在写的那个日志文件的尾巴，所以它本来就是
   * 活的 —— 办公室以前只是**点开时取一次**，之后就冻住了。现在每 4 秒取一次，
   * 而且**只换那一块**（不整页重画，免得把人正在看的东西刷掉）。
   */
  /**
   * 助手这一条线的快刷：只换「此刻状态」与「本群名册」两块。
   *
   * 不整页重画：15 秒一轮的整块刷新会换掉人正在看的东西（展开的折叠块合上、
   * 滚到的位置弹回去）。所以这里只在助手面板开着时重画那一块。
   */
  async function refreshAssistantLive() {
    const inAssistantView = Boolean(state.view && state.view.kind === 'assistant');
    const [live, roster] = await Promise.all([
      api('/assistant/live').catch(() => null),
      // Only the assistant pane reads the group roster; don't poll it every 3s
      // while the user is looking at tasks or chat.
      inAssistantView ? api('/roster').catch(() => null) : Promise.resolve(null),
    ]);
    let changed = false;
    if (live && !live.error) {
      const before = JSON.stringify(state.assistantLive || null);
      state.assistantLive = live.live || null;
      if (JSON.stringify(state.assistantLive || null) !== before) changed = true;
    }
    if (roster && !roster.error) {
      const before = JSON.stringify(state.roster || null);
      state.roster = roster;
      if (JSON.stringify(state.roster || null) !== before) changed = true;
    }
    if (!changed) return;
    // 面板开着就重画它（面板本来就是重画型的）。
    if (state.view.kind === 'assistant') {
      render();
      return;
    }
    // 没开面板也要让**左栏**那一行跟上：助手在跑的时候它旁边该转圈。
    // 只换那一行 —— 整页重画会把人正在看的东西刷掉。
    const convs = root.querySelector('.flat-convs');
    if (!convs) return;
    const fresh = conversations();
    if (fresh) {
      convs.replaceWith(fresh);
    }
  }

  async function refreshLive() {
    const task = state.selected;
    if (!task || !isRunning(task) || document.hidden || root.hidden) return;
    const taskId = task.task_id;
    const data = await api(`/tasks/${encodeURIComponent(task.task_id)}/output`).catch(() => null);
    if (!data || !state.selected || state.selected.task_id !== taskId) return;
    const before = String((state.output && state.output.output && state.output.output.stdout) || '');
    state.output = data;
    const after = String((data && data.output && data.output.stdout) || '');
    const box = root.querySelector('#flatLive');
    if (!box) return;
    if (after === before) {
      // 没有新字，但"还有动静"的时间变了 —— 只改那一行。
      const stamp = box.querySelector('.flat-live-stamp');
      if (stamp) stamp.innerHTML = `<i class="flat-pulse"></i>${escape(liveStamp())} · 每 4 秒自动刷新`;
      return;
    }
    box.outerHTML = liveOutputBlock();
  }

  // 页面在后台、或办公室被大厅/转接页盖住时，不轮询。回到前台或重新进入
  // 办公室时再补一轮；这样隐藏标签页不再持续耗网络与 CPU。
  const timer = setInterval(() => {
    if (!document.hidden && !root.hidden) void refresh();
  }, 15000);
  // 助手这一条线**单独**跑得更勤（3 秒）：整块刷新 15 秒一次，人发完一句
  // 要等十几秒才看见"它收到了"——这个等待本身就是"不知道送达没有"。
  // 这一轮只换助手相关的两块（现场状态与名册），不整页重画。
  const assistantTimer = setInterval(() => {
    if (!document.hidden && !root.hidden && state.view.kind === 'assistant') {
      void refreshAssistantLive();
    }
  }, 3000);
  // 正在跑的活 4 秒一轮（只有选中它的时候才有请求）。
  const liveTimer = setInterval(() => {
    if (!document.hidden && !root.hidden) void refreshLive();
  }, 4000);
  // 「测试模型」那一页：探测在跑的时候才去问一次（探完一家就长出来一格）。
  // 不在那一页、或者已经探完，就不发请求。
  const probeTimer = setInterval(() => {
    if (document.hidden || root.hidden) return;
    const probing = state.rosterProbe && state.rosterProbe.running;
    if (!probing || state.view.kind !== 'model-test') return;
    void refreshRosterProbe().then((snapshot) => {
      if (snapshot) render();
    });
  }, 800);
  const onVisibilityChange = () => {
    if (document.hidden || root.hidden) return;
    void refresh();
    if (state.view.kind === 'assistant') void refreshAssistantLive();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  root.innerHTML = `
    <div class="flat-loading" role="status" aria-label="正在读取项目任务与交付状态">
      <div class="flat-loading-head" aria-hidden="true"><span class="flat-skeleton"></span></div>
      <div class="flat-loading-body" aria-hidden="true">
        <div class="flat-loading-nav"></div>
        <div class="flat-loading-main"><span class="flat-skeleton"></span><span class="flat-skeleton"></span><span class="flat-skeleton"></span><span class="flat-skeleton"></span></div>
        <div class="flat-loading-rail"></div>
      </div>
    </div>`;
  void refresh();

  return {
    refresh,
    stop: () => {
      clearInterval(timer);
      clearInterval(assistantTimer);
      clearInterval(liveTimer);
      clearInterval(probeTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
