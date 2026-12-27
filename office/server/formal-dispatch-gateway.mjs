import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWindowProvisioner } from './window-provisioner.mjs';
import { createAdminWorkerProvisioner } from './admin-worker-provisioner.mjs';
import { createAssistantWorkerProvisioner } from './assistant-worker-provisioner.mjs';
import { createTerminalSessions } from './terminal-session.mjs';
import { clearRelayProject, readRelayOverview, writeRelayProject } from './relay-overview.mjs';
import { WebSocketServer } from 'ws';

import { parseTranscript } from '../src/cli-transcript.js';

const PREFIX='/api/formal';
const fail=(status,message)=>Object.assign(new Error(message),{status});
// 一条**项目目标**指定的管理员窗口：目标带着机器可读的那一份（project-goal-json:<json>），
// 里面的 "admin" 就是人挑的管理员。不是目标消息就返回空串。
const goalAdministrator=refs=>{
  if(!Array.isArray(refs))return '';
  for(const ref of refs){
    const text=String(ref||'');
    if(!text.startsWith('project-goal-json:'))continue;
    try{
      const envelope=JSON.parse(text.slice('project-goal-json:'.length));
      const admin=String(envelope?.admin||'').trim();
      if(admin)return admin;
    }catch{continue;}
  }
  return '';
};
const ident=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(s);
// 开工向导把本次选中的执行成员放在目标信封里（project-goal-json:<json> 的 members）。
// 经向导开工的项目没有走「新建项目」勾选成员那一步；把它们同步进平台成员表，
// 持久化成员空着时 /status 才不会把这些真正接活的窗口当成未加入。
const goalMembers=refs=>{
  if(!Array.isArray(refs))return [];
  const out=new Set();
  for(const ref of refs){
    const text=String(ref||'');
    if(!text.startsWith('project-goal-json:'))continue;
    try{
      const envelope=JSON.parse(text.slice('project-goal-json:'.length));
      for(const raw of Array.isArray(envelope?.members)?envelope.members:[]){
        const id=String(raw||'').trim();
        if(id&&ident(id))out.add(id);
      }
    }catch{continue;}
  }
  return [...out].slice(0,100);
};
// 分配：一条任务在轮次里被定给了谁。轮次读面的形状是
// `{rounds:[{round_id,group_id,state,tasks[],applications[],assignments[]}]}`，
// assignments 上带 `allocation_id / task_id / harness_id / state / revision / claimed_at`。
const findAssignment=(rounds,taskId)=>{
  for(const round of Array.isArray(rounds)?rounds:[]){
    for(const item of Array.isArray(round?.assignments)?round.assignments:[]){
      if(String(item?.task_id||'')===String(taskId))return {round,assignment:item};
    }
  }
  return null;
};
// 只有「邀请出去/已接受，但还没人拿它开工」的分配撤得掉（§39 硬规则 7）。
// `claimed_at` 一非空就说明工作树已经开出来了 —— 那时该走的是取消/释放，不是撤销。
const isRevocable=(assignment)=>{
  if(!assignment)return false;
  const state=String(assignment.state||'');
  if(state!=='invited'&&state!=='accepted')return false;
  return assignment.claimed_at===null||assignment.claimed_at===undefined||assignment.claimed_at==='';
};
const BASE_HARNESSES=new Set(['codex','claude-code','opencode','qoder','codebuddy','platform']);
// 声明出来的基座（`adapters/cli.json`）：平台知道它们（`known_bases()` 读声明表），
// 办公室本地照着它登记 —— 「加一个新 harness 不用改代码」在本地这一侧也成立。
// 模板由平台给（与 `GenericCliAdapter` 造注册表的是同一份），这里不自己拼。
const declaredBaseTemplates=(members)=>Array.isArray(members?.base_adapters)?members.base_adapters:[];
// Administrator identity is *not* a gateway constant any more (R10-fix-15): the
// platform delegates it through ``AP_ADMIN_SUBJECTS``, and the opening guide lets
// the owner pick which registered window that is. This variable is an optional
// assertion — set ``OFFICE_FORMAL_ADMIN_SUBJECT`` to fail loudly if the credential
// file holds somebody else's token. Unset means "trust whoever the platform
// authenticates, then let ``AP_ADMIN_SUBJECTS`` decide what they may do".
const ADMIN_ID=process.env.OFFICE_FORMAL_ADMIN_SUBJECT||null;
// Base-harness registration templates (R10 §6). These mirror the platform's own
// pinned registrations (backend/app/adapter/harnesses/*.py). They live on the
// server so the browser only ever names a harness_id: provider/adapter/version
// and the administrator identity stay out of client reach.
const BASE_ADAPTERS={
  'codex':{name:'Codex CLI',provider:'openai',adapter:'codex-exec',adapter_version:'1.0.0',capabilities:['coding'],registration_version:'reg-001'},
  'claude-code':{name:'Claude Code',provider:'anthropic',adapter:'claude-print',adapter_version:'1.0.0',capabilities:['coding'],registration_version:'reg-001'},
  'opencode':{name:'OpenCode',provider:'sst',adapter:'opencode-run',adapter_version:'1.0.0',capabilities:['coding'],registration_version:'reg-001'},
  'qoder':{name:'Qoder CLI CN',provider:'qoder',adapter:'qoderclicn-print',adapter_version:'1.0.0',capabilities:['coding'],registration_version:'reg-001'},
  'codebuddy':{name:'CodeBuddy',provider:'tencent',adapter:'codebuddy-print',adapter_version:'1.0.0',capabilities:['coding'],registration_version:'reg-001'},
  // 平台自己的工具：不是某个 CLI，而是平台替模型执行工具的那条路（见
  // `backend/app/agenttools/`）。放进这张表的用处只有一个 —— 窗口创建时能选到它，
  // 不需要人先手工登记一次基座。
  'platform':{name:'平台工具',provider:'pool',adapter:'platform-tools',adapter_version:'1.0.0',capabilities:['coding'],registration_version:'reg-001'},
  // The administrator is an external Harness window chosen in the opening guide
  // (R10-fix-15). `office-admin` used to be registered here as an extra harness;
  // it is the platform assistant's model identity, not a window, and no Harness
  // CLI answers to that id -- the backend's refine call resolves the model channel
  // from the administrator's own identity, so a non-window id fails closed.
  // This table only holds *base* registrations; windows are added through
  // POST /harnesses, and the administrator credential lives in
  // OFFICE_FORMAL_ADMIN_TOKEN_FILE (currently qoder-window-admin.key).
};
const windowIdFor=(base, value)=>typeof base==='string' && typeof value==='string' &&
  new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}-(member|window)-[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`).test(value);

// 验收（acceptance）只是**只读摘要**：页面要显"结论 / 退回次数 / 终态原因 / 缺口"。
//
// 平台那份 acceptance receipt 很大：每轮都带 `checks`、`changed_files`、`frozen`，
// 缺口里还带 `skeleton_context`（命中词前后的原文），一条活能到几十 KB。整份
// 塞给浏览器没有用，还会把任务列表拖慢。所以只放评审要看的那几项，并按上限截断：
//   · rounds 最多留最近 5 轮
//   · gaps 最多 8 条
//   · 每条文本最多 120 字
// 截掉多少条写进 `acceptance_truncated`，页面照着说"还有 N 条，见接口"。
// 完整内容走 `GET /api/formal/tasks/{id}/acceptance`（平台原样返回，最多 10 条回执）。
const ACCEPTANCE_LIMITS = Object.freeze({ rounds: 5, gaps: 8, text: 120 });

/** 一条文本字段：超长就截断并**明确标出来**（别让人以为原文就这么点）。 */
const acceptanceText = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > ACCEPTANCE_LIMITS.text
    ? `${text.slice(0, ACCEPTANCE_LIMITS.text)}…（已截断）`
    : text;
};

/** 缺口只留：哪项检查、哪个文件/词/行、平台写的那句原因。 */
const acceptanceGap = (gap = {}) => ({
  check: acceptanceText(gap.check),
  path: acceptanceText(gap.path),
  token: acceptanceText(gap.token),
  line: Number.isInteger(gap.line) ? gap.line : null,
  detail: acceptanceText(gap.detail),
});

/** 轮次只留：第几轮、结论、commit、缺口条数（不放 checks/changed_files）。 */
const acceptanceRound = (round = {}) => ({
  round: Number.isInteger(round.round) ? round.round : null,
  verdict: acceptanceText(round.verdict),
  commit: acceptanceText(round.commit),
  gap_count: Array.isArray(round.gaps) ? round.gaps.length : 0,
});

/**
 * 任务行 + 平台的 `/tasks/{id}/acceptance` 返回 → 页面上屏的验收摘要。
 *
 * `payload` 是平台接口原样返回（可能读不到，那就是 null）。任务行上已经有
 * `acceptance_state / acceptance_retries / acceptance_receipt_id`，优先信它；
 * `finish_reason`、`rounds`、`gaps` 只在回执里有。
 */
export function acceptanceView(task = {}, payload = null) {
  const latest = Array.isArray(payload?.receipts) ? payload.receipts[0] : null;
  const gaps = Array.isArray(latest?.gaps) ? latest.gaps : [];
  const rounds = Array.isArray(latest?.rounds) ? latest.rounds : [];
  const keptRounds = rounds.slice(-ACCEPTANCE_LIMITS.rounds);
  return {
    acceptance_state: task.acceptance_state ?? latest?.attempt_state ?? null,
    acceptance_retries: task.acceptance_retries ?? latest?.retries ?? null,
    acceptance_receipt_id: task.acceptance_receipt_id ?? latest?.receipt_id ?? null,
    finish_reason: latest?.finish_reason ?? null,
    acceptance_rounds: keptRounds.map(acceptanceRound),
    acceptance_gaps: gaps.slice(0, ACCEPTANCE_LIMITS.gaps).map(acceptanceGap),
    acceptance_truncated: {
      rounds_omitted: Math.max(rounds.length - keptRounds.length, 0),
      gaps_omitted: Math.max(gaps.length - ACCEPTANCE_LIMITS.gaps, 0),
    },
  };
}

export function createFormalGateway(config={}){
  const enabled=Boolean(config.upstream&&config.tokenFile&&config.project&&config.group);
  let upstream;
  if(enabled){
    upstream=new URL(config.upstream);
    if(upstream.protocol!=='http:'||upstream.hostname!=='127.0.0.1'||upstream.username||upstream.password||upstream.pathname!=='/'||upstream.search||upstream.hash)
      throw new Error('formal upstream must be loopback HTTP');
    if(!ident(config.project)||!ident(config.group))throw new Error('invalid formal scope');
  }
  // A second credential, for the administrator harness subject. It is optional:
  // without it the admin-only routes answer 503 and every owner route keeps
  // working exactly as before.
  const adminEnabled=Boolean(config.adminTokenFile);
  const memberEnabled=Boolean(config.memberTokenFile);
  const json=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
  // Project creation is three platform calls (project -> primary group ->
  // members). Same-key concurrent callers share one execution; successes are
  // cached briefly so a retry after a lost response returns the same project
  // instead of creating a second one. Failed attempts are not cached.
  const projectCreateCache=new Map();
  const projectCreateInFlight=new Map();
  const PROJECT_CREATE_CACHE_MS=10*60*1000;
  async function createProjectIdempotent(key,fingerprint,work){
    if(!key)return work();
    const now=Date.now();
    for(const [cachedKey,item] of projectCreateCache){if(item.expiresAt<=now)projectCreateCache.delete(cachedKey);}
    const cached=projectCreateCache.get(key);
    if(cached){
      if(cached.fingerprint!==fingerprint)throw fail(409,'idempotency_conflict');
      return cached.result;
    }
    const pending=projectCreateInFlight.get(key);
    if(pending){
      if(pending.fingerprint!==fingerprint)throw fail(409,'idempotency_conflict');
      return pending.promise;
    }
    const promise=(async()=>{
      try{
        const result=await work();
        if(result.status>=200&&result.status<300){
          projectCreateCache.set(key,{fingerprint,result,expiresAt:Date.now()+PROJECT_CREATE_CACHE_MS});
        }
        return result;
      }finally{
        projectCreateInFlight.delete(key);
      }
    })();
    projectCreateInFlight.set(key,{fingerprint,promise});
    return promise;
  }
  // One credential rescue helper: a file path is any string that is not already
  // a token, so both shapes work and a mis-typed `[object Object]` fails loudly
  // instead of silently becoming a path.
  function readCredential(value){
    if(typeof value!=='string')throw fail(503,'administrator_credential_unavailable');
    const trimmed=value.trim();
    if(/^apt_[a-f0-9]{64}$/.test(trimmed))return trimmed;
    if(!trimmed||trimmed.startsWith('['))throw fail(503,'administrator_credential_unavailable');
    return fs.readFileSync(trimmed,'utf8');
  }
  async function call(path,body,credential,method,timeoutMs){    // `undefined` = the operator; `null`/`''` used to mean "open" by accident,
    // so an explicit call site must pass a credential and defaulting is done here,
    // once.
    const source=credential===undefined?config.tokenFile:credential;
    const token=readCredential(source).trim();
    if(process.env.ADMIN_DEBUG_ROUTES){console.error('ADMIN-DEBUG call',path,'cred type',typeof credential,'first',String(credential).slice(0,6));}
    if(!/^apt_[a-f0-9]{64}$/.test(token)){throw fail(503,'administrator_credential_unavailable');}
    let response;
    try{response=await fetch(new URL('/api/v1'+path,upstream),{method:method||(body?'POST':'GET'),
      headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(timeoutMs||10000),redirect:'error'});}
    catch{throw fail(503,'formal_backend_unavailable');}
    // 1 MB was too tight for a read that pages 200 events: one attempt's output
    // once went into the event log and the task history grew past it, so the
    // office's task read answered 502. The cap stays (a runaway upstream must
    // not be forwarded), but it has to fit a real event page.
    const text=await response.text();if(text.length>8388608)throw fail(502,'response_too_large');
    let data;try{data=JSON.parse(text);}catch{throw fail(502,'invalid_backend_response');}
    if(!response.ok)throw fail(response.status,data.error?.code||'backend_rejected');
    return data;
  }
  /**
   * 转接那两条路由的调用：**不吞**平台给的原因。
   *
   * `call()` 把失败压成一个码（`formal_backend_unavailable` 那种），对读接口够用；
   * 但"这封信为什么没写进去"必须原样给到界面 —— 平台回的是
   * `{"error": {code, message, details}}`，其中 `details.known` 就是"你能选谁"。
   * 换成一句码，人就只能猜。
   */
  async function callRaw(path,method,body,credential){
    const token=readCredential(credential===undefined?config.tokenFile:credential).trim();
    if(!/^apt_[a-f0-9]{64}$/.test(token))throw fail(503,'administrator_credential_unavailable');
    let response;
    try{
      response=await fetch(new URL('/api/v1'+path,upstream),{
        method,
        headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},
        ...(body?{body:JSON.stringify(body)}:{}),
        signal:AbortSignal.timeout(15000),
        redirect:'error',
      });
    }catch{throw fail(503,'formal_backend_unavailable');}
    const text=await response.text();
    let data;try{data=JSON.parse(text);}catch{throw fail(502,'invalid_backend_response');}
    return {status:response.status,ok:response.ok,data};
  }
  /**
   * 让**平台**把机器写的文本洗成人话（一次问一批）。
   *
   * 结论第一句常常是"FD-0b0bcc415aa9fe2f（attempt .a1）· 提交 32f84d6" ——
   * 人读到的是编号，不是"这件事"。失败原因常常是 `HarnessLeaseLost` 这种
   * 给日志看的错误码。规则在平台的翻译服务里（单一出处），界面不自己造一套。
   * 平台够不着就照旧显示原文，不让这一屏白掉。
   *
   * @param {string[]} texts 要洗的原文
   * @param {string} kind 平台那边的分类（text=自由文本 / reason=失败原因）
   * @returns {Promise<Map<string,string>>} 原文 → 人话
   */
  async function translateBatch(texts, kind) {
    const wanted = [...new Set((texts || []).filter(Boolean).map((text) => String(text)))];
    if (!wanted.length) return new Map();
    try {
      const result = await call('/wording/translate', { texts: wanted, kind });
      // 钥匙用**发出去的原文**。平台回显的 original 与它一致；但平台那边也会
      // 去掉首尾空白再回显，所以两种都存一份，省得按哪种都找不回来。
      const map = new Map();
      for (const row of result.texts || []) {
        const original = String(row.original || '');
        const text = String(row.text || '');
        if (!original) continue;
        map.set(original, text);
        const trimmed = original.trim();
        if (trimmed && trimmed !== original) map.set(trimmed, text);
      }
      return map;
    } catch {
      // 平台够不着：照旧。
      return new Map();
    }
  }

  /** 输出窗口：结论（自由文本）与失败原因（错误码）分别洗。 */
  async function humanizeRows(rows) {
    const texts = [];
    const reasons = [];
    for (const row of rows || []) {
      for (const attempt of row.attempts || []) {
        for (const item of attempt.texts || []) {
          const text = String(item.text || '');
          if (text) texts.push(text);
        }
        const reason = String(attempt.reason || '');
        if (reason) reasons.push(reason);
      }
    }
    const [cleaned, spoken] = await Promise.all([
      translateBatch(texts, 'text'),
      translateBatch(reasons, 'reason'),
    ]);
    for (const row of rows || []) {
      for (const attempt of row.attempts || []) {
        for (const item of attempt.texts || []) {
          const next = cleaned.get(String(item.text || ''));
          if (next) item.text = next;
        }
        const next = spoken.get(String(attempt.reason || ''));
        if (next) attempt.reason = next;
      }
    }
  }

  /**
   * 方案正文：管理员写的方案也是机器写的，里面有 `exclusive_paths`、
   * `FD-…` 这类标记。给人看的那一份要洗过 —— 批准之前，人读的就是这份。
   */
  async function humanizePlan(plan) {
    const draft = plan && plan.draft;
    const doc = draft && draft.document;
    if (!doc || !doc.markdown) return;
    const cleaned = await translateBatch([String(doc.markdown)], 'text');
    const next = cleaned.get(String(doc.markdown));
    if (next) doc.markdown = next;
  }

  // The scope (who the operator is, and which group this gateway serves) does
  // not change between requests, but it was re-fetched on **every** call: the
  // office's harness screens ask for one task and one output per window, so a
  // dozen windows turned into ~50 upstream calls per cycle -- and the browser's
  // per-origin connection limit then starved the platform assistant's panel,
  // which never got to render.  A few seconds of caching is the difference
  // between a live observation surface and a frozen one.
  let scopeCache=null,scopeCacheAt=0;
  const SCOPE_TTL_MS=5000;
  const scope=async()=>{
    const now=Date.now();
    if(scopeCache&&now-scopeCacheAt<SCOPE_TTL_MS)return scopeCache;
    const [auth,groups]=await Promise.all([call('/auth/whoami'),call('/groups?project_id='+encodeURIComponent(config.project))]);
    if(auth.mode!=='enforce'||auth.subject?.type!=='human')throw fail(503,'formal_authentication_required');
    if(!groups.groups?.some(g=>g.group_id===config.group&&g.project_id===config.project))throw fail(503,'formal_group_not_configured');
    scopeCache=auth.subject.id;scopeCacheAt=now;
    return scopeCache;
  };
  /**
   * 请求头指过来的那个群，平台上**真的能用**吗？
   *
   * 两条判据：群存在，且它所属的项目**不在回收站**（回收站里的项目不该还能干活）。
   * 为什么要验：不验的话，随便一个请求头就能让这个界面去读别的群 —— 库里什么都有，
   * 但这个 office 是"人看着的那个项目"的观察面，不该凭一个头就换台。
   *
   * 缓存 15 秒：一个页面一次刷新会发好几个请求，每个都问两遍平台太浪费。
   */
  const groupCache=new Map();
  const GROUP_TTL_MS=15000;
  const ensureGroup=async(candidate)=>{
    if(candidate===config.group)return candidate;   // 启动时那个已经验过了
    const hit=groupCache.get(candidate);
    if(hit&&Date.now()-hit.at<GROUP_TTL_MS){
      if(!hit.ok)throw fail(403,'group_not_available');
      return candidate;
    }
    let ok=false;
    try{
      const groups=await call('/groups');
      const row=(groups.groups||[]).find(g=>g.group_id===candidate);
      if(row){
        const projects=await call('/projects?include_trashed=1');
        const project=(projects.projects||[]).find(p=>p.project_id===row.project_id);
        ok=Boolean(project)&&!project.trashed_at;
      }
    }catch{ok=false;}
    groupCache.set(candidate,{ok,at:Date.now()});
    if(!ok)throw fail(403,'group_not_available');
    return candidate;
  };
  // The administrator's own credential, verified by the platform rather than by
  // us: whoami must come back as a *harness* subject. A human token pasted into
  // the admin slot therefore cannot borrow the harness's authority, and an admin
  // token that the platform does not know is refused before any write. The id
  // itself is whatever `AP_ADMIN_SUBJECTS` delegated; `OFFICE_FORMAL_ADMIN_SUBJECT`
  // is an optional extra assertion for deployments that want one pinned.
  let adminToken=null;
  let adminId=null;
  const adminScope=async()=>{
    if(!adminEnabled)throw fail(503,'formal_admin_not_configured');
    // The identity and the credential are cached separately on purpose. Returning
    // the cached *token* from here used to make the second administrator action in
    // one process send `reviewer_harness_id: "apt_..."`, which the platform
    // correctly refused as `identity_mismatch` (audit seq 386).
    if(adminId)return adminId;
    const token=readCredential(config.adminTokenFile).trim();
    if(!/^apt_[a-f0-9]{64}$/.test(token))throw fail(503,'administrator_credential_unavailable');
    const auth=await call('/auth/whoami',undefined,token);
    if(auth.mode!=='enforce'||auth.subject?.type!=='harness')throw fail(503,'formal_admin_authentication_required');
    if(ADMIN_ID&&auth.subject.id!==ADMIN_ID)throw fail(503,'formal_admin_identity_mismatch');
    adminToken=token;
    adminId=auth.subject.id;
    return adminId;
  };
  // 普通成员的申请身份固定在这个办公室进程里，不由浏览器选择。
  // 令牌只读在服务端；平台 whoami 同时确认“是这个 harness、就是这个 id”。
  let memberToken=null,memberId=null;
  const memberScope=async()=>{
    if(!memberEnabled)throw fail(503,'formal_member_not_configured');
    if(memberId)return memberId;
    const token=readCredential(config.memberTokenFile).trim();
    if(!/^apt_[a-f0-9]{64}$/.test(token))throw fail(503,'member_credential_unavailable');
    const auth=await call('/auth/whoami',undefined,token);
    if(auth.mode!=='enforce'||auth.subject?.type!=='harness')throw fail(503,'formal_member_authentication_required');
    if(config.memberId&&auth.subject.id!==config.memberId)throw fail(503,'formal_member_identity_mismatch');
    memberToken=token;memberId=auth.subject.id;
    return memberId;
  };
  const safeTask=(t,acceptance)=>({task_id:t.task_id,title:t.title,group_id:t.group_id,status:t.status,owner:t.owner,
    // 归属：平台任务行上已经有这一格（人派单与管理员细化都会写）。网关早先按白名单
    // 收字段，把它漏在了外面 —— 前端只能退回去猜标题前缀，D-1 因此一直没真正修好。
    project_label:t.project_label??null,
    assigned_harness_ids:JSON.parse(t.assigned_harness_ids_json||'[]'),attempt_id:t.current_attempt_id,
    attempt_no:t.attempt_no,max_attempts:t.max_attempts,budget_override_by:t.budget_override_by,
    escalated_at:t.escalated_at,state_changed_seq:t.state_changed_seq,
    registration_version:t.registration_version,receipt_id:t.last_receipt_id,epoch:t.current_epoch,
    // Why the task fell over: the office's「失败与接手」panel says why, not
    // just "abandoned".  It is the platform's own last abandon/release reason.
    last_failure:t.last_failure||null,
   // The lineage: which task this one takes over (a platform fact).
   supersedes:t.supersedes||null,
   // 时间戳：办公室要按"最近更新"排序、要让人看见一条活多久没动了。
   created_at:t.created_at||null,updated_at:t.updated_at||null,
   // 黑板「已做多久」：当前还没释放的那次领取。为空表示这条活现在没有计时
   // 起点（待领取，或早就交出去了）——页面显示「—」，不拿 0 分钟冒充。
   claimed_at:t.claimed_at||null,
   // 验收（只读展示）：结论、退回次数、回执 id、终态原因、截断后的轮次/缺口。
   // 整份 receipt **不透传**，上限见 acceptanceView（最多 5 轮 / 8 条 / 每条 120 字）。
   acceptance_state:acceptance?.acceptance_state??t.acceptance_state??null,
   acceptance_retries:acceptance?.acceptance_retries??t.acceptance_retries??null,
   acceptance_receipt_id:acceptance?.acceptance_receipt_id??t.acceptance_receipt_id??null,
   finish_reason:acceptance?.finish_reason??null,
   acceptance_rounds:acceptance?.acceptance_rounds||[],
   acceptance_gaps:acceptance?.acceptance_gaps||[],
   acceptance_truncated:acceptance?.acceptance_truncated||null});
  /**
   * 把**工单**和平台追加的**现场报告**拆开。
   *
   * 上一轮没做完时，平台会把上一次尝试的现场报告（错误、CLI 自己的话、动过哪些
   * 文件）**追加到工单后面**，让接手的人能接着做 —— 那是给干活的人看的，不是给
   * 人看的。真数据里那条工单有 2957 字，后面 2900 字是一坨机器 JSON。
   *
   * 所以这里按平台自己的标记拆开：工单还给工单，现场报告单独一个字段。
   *
   * 标记来自平台（backend/app/adapter/formal_worker.py 的 build_goal 与
   * backend/app/admin/worker.py 的 _goal_with_handoff）。平台哪天改了这句话，
   * 这里就拆不开 —— 退回今天的样子（工单里带机器那坨），**不会丢东西**。
   */
  const HANDOFF_MARKER='The previous attempt did NOT finish; here is its breakpoint report.';
  const HANDOFF_JSON_MARKER='Breakpoint report (verbatim):';
  function splitHandoff(spec){
    const source=spec||{};
    const goal=String(source.goal||'');
    const at=goal.indexOf(HANDOFF_MARKER);
    if(at<0)return source;
    const human=goal.slice(0,at).trim();
    const rest=goal.slice(at);
    const jsonAt=rest.indexOf(HANDOFF_JSON_MARKER);
    const raw=jsonAt>=0?rest.slice(jsonAt+HANDOFF_JSON_MARKER.length).trim():'';
    let report=null;
    try{report=JSON.parse(raw);}catch{report=null;}
    return {...source,goal:human,handoff:report,handoff_raw:raw};
  }

  /**
   * 现场报告里的失败原因 → 人话。
   *
   * 走**平台**的规则表（跟输出页的失败原因同一条路）：认得出的换成人话，认不出的
   * 原样留着（宁可原样，也不要编一个错的说法）。平台够不着就照旧显示原文。
   */
  async function humanizeHandoff(spec){
    const report=spec&&spec.handoff;
    if(!report||!report.error)return spec;
    try{
      const result=await call('/wording/translate',{texts:[String(report.error)],kind:'reason'});
      const row=(result.texts||[])[0];
      if(row&&row.translated&&row.text)return {...spec,handoff:{...report,error_human:row.text}};
    }catch{
      // 平台够不着：照旧。
    }
    return spec;
  }

  async function handle(req,res){
    if(!(req.url===PREFIX||req.url.startsWith(PREFIX+'/')))return false;
    try{
      const host=req.headers.host;
      if(![`127.0.0.1:${req.socket.localPort}`,`localhost:${req.socket.localPort}`].includes(host))throw fail(421,'invalid_host');
      if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))throw fail(403,'loopback_only');
      if(req.headers.origin&&req.headers.origin!==`http://${host}`)throw fail(403,'invalid_origin');
      if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))throw fail(403,'cross_site_request');
      const url=new URL(req.url,`http://${host}`),route=url.pathname.slice(PREFIX.length);
      // 只有这两条路由带查询串：消息的游标，和任务列表的 basic 开关
      // （basic=1 跳过逐任务的校验回执，手机那种只读列表不该付这个代价）。
      // Which routes may carry a query string. `/tasks/{id}/output` also accepts
   // `attempt_id`: "the real log of *this* failure" is the failed attempt, not
   // whatever attempt happens to be running now.
   const outputRoute=/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/output$/.test(route);
   // `/installers` 带自己的两个开关（要不要跑版本命令、问哪个系统），在它自己那段里逐个校验；
   // 这里是**全局**白名单，漏了它就会在进路由之前被 400 掉。
   if(url.search&&!['/messages','/tasks','/events','/installers','/allocation/rounds','/allocation/candidates','/allocation/assignment','/projects','/project-creation-requests'].includes(route)&&!outputRoute)throw fail(400,'unexpected_query');
   if(outputRoute&&url.search){
     for(const key of url.searchParams.keys())if(key!=='attempt_id')throw fail(400,'unexpected_query');
     const attemptParam=url.searchParams.get('attempt_id')||'';
     if(attemptParam&&!/^[A-Za-z0-9._-]{1,120}$/.test(attemptParam))throw fail(400,'invalid_attempt_id');
   }
      if(process.env.ADMIN_DEBUG_ROUTES){console.error('ADMIN-DEBUG ROUTE',req.method,route,req.url);}
      // 这个 office 实例默认绑一个群，但界面上**可以切到别的项目**（项目现在真的在平台上）。
      // 群由请求头 `X-Office-Group` 指定；不指定就用启动时那个 —— 默认行为完全不变。
      const requestedGroup=String(req.headers['x-office-group']||'').trim();
      if(requestedGroup&&!ident(requestedGroup))throw fail(400,'invalid_group');
      const groupId=requestedGroup||config.group;
      if(!enabled){if(req.method==='GET'&&route==='/status'){json(res,200,{configured:false,connected:false});return true;}throw fail(503,'formal_gateway_not_configured');}
      // 写操作（POST / DELETE）都要求同源 + 显式标记：DELETE 也会改注册表。
      if(['POST','DELETE'].includes(req.method)&&(req.headers['x-office-formal']!=='1'||req.headers.origin!==`http://${host}`))throw fail(403,'same_origin_write_required');
      const operator=await scope();
      // 只有"用户点名要另一个群"时才去平台核一遍（默认那个启动时已经验过）。
      if(requestedGroup)await ensureGroup(groupId);
      const admin={accounted:false};
      // Lazily verified, so the administrator credential is only read on the
      // routes that actually act as the administrator harness. Returns the
      // verified harness id *and* its token, which is what `call()` needs.
      const asAdmin=async()=>{
        if(!admin.accounted){admin.id=await adminScope();admin.token=adminToken;admin.accounted=true;}
        return admin.id;
      };
      const applicant={accounted:false};
      const asApplicant=async()=>{
        if(applicant.accounted)return applicant;
        if(memberEnabled){applicant.id=await memberScope();applicant.token=memberToken;}
        else{applicant.id=await asAdmin();applicant.token=adminToken;}
        applicant.accounted=true;
        return applicant;
      };
      if(req.method==='GET'&&route==='/status'){
        const members=await call('/harnesses');
        const listed=members.harnesses||[];
        // The administrator identity is read from the *credential the platform
        // authenticated*, never from a constant: the owner picks the window in the
        // opening guide, and the refine call resolves its CLI from that same id.
        // A broken admin credential must not take `/status` down with it — every
        // owner route still works — so the failure is reported next to the null.
        let adminIdentity=null,adminError=null;
        if(adminEnabled){
          try{adminIdentity=await adminScope();}
          catch(error){adminError=String(error?.message||error);}
        }
        let applicantIdentity=null,applicantError=null;
        if(memberEnabled||adminEnabled){
          try{applicantIdentity=memberEnabled?await memberScope():await adminScope();}
          catch(error){applicantError=String(error?.message||error);}
        }
        // 后台的 harness 注册表是全局的：所有项目共用同一批登记窗口。成员关系以
        // 平台持久化的 group_members 为准；只有旧后端读不到成员表时才从本群任务推导。
        const scoped=await call('/groups/'+encodeURIComponent(groupId)+'/tasks');
        if((scoped.tasks||[]).some(t=>t.group_id&&t.group_id!==groupId))throw fail(502,'task_scope_mismatch');
        // 成员表成功返回（包括空数组）就以它为准：空项目/把成员移光也是真实的 0，
        // 不能拿任务历史补回来 —— 否则 DELETE 完一刷新，被移出的人又从旧任务里复活。
        let persistedMembers=null;
        try{
          const roster=await call('/groups/'+encodeURIComponent(groupId)+'/members');
          if(Array.isArray(roster&&roster.members)){
            persistedMembers=roster.members
              .map(row=>typeof row==='string'?row:String(row&&row.harness_id||''))
              .filter(Boolean);
          }
        }catch{
          // 旧后端没有成员接口 / 读取失败：回退到任务推导，不拖垮 /status。
        }
        const seen=new Set();
        if(persistedMembers!==null){
          for(const id of persistedMembers) seen.add(id);
        }else{
          // The raw `/tasks` payload carries `assigned_harness_ids_json`; only the
          // gateway's own `safeTask()` parses it. Reading the raw row directly is
          // how the roster briefly came back empty.
          const targets=t=>Array.isArray(t.assigned_harness_ids)?t.assigned_harness_ids
            :JSON.parse(t.assigned_harness_ids_json||'[]');
          for(const t of scoped.tasks||[]){
            for(const id of targets(t)) if(id) seen.add(id);
            if(t.owner) seen.add(t.owner);
            if(t.reviewer_harness_id) seen.add(t.reviewer_harness_id);
          }
        }
        json(res,200,{configured:true,connected:true,project_id:config.project,group_id:groupId,operator,operator_type:'human',
          // `identity` 是网关当前**以谁的管理员身份**动作——由平台配置决定，不是常量。
          // 拿不到（凭据坏了/未配置）就是 null 加一条 `error`：前端据此不显示管理员
          // 结论，而不是拿一个过期的 id 去猜。
          admin:{configured:adminEnabled,identity:adminIdentity,error:adminError},
          applicant:{configured:memberEnabled||adminEnabled,identity:applicantIdentity,error:applicantError},
          project_members:[...seen].sort(),
          harnesses:listed.filter(h=>h.registration_version).map(h=>({harness_id:h.harness_id,
          name:h.name||h.harness_id,status:h.status,registration_version:h.registration_version,
          provider:h.provider,
          // 平台承认的管理员（AP_ADMIN_SUBJECTS 白名单）：界面据此提醒
          // 「这个窗口当管理员不生效」，而不是让人以为目标被受理了。
          is_admin:!!h.is_admin,
          // `credential_count` 是平台那边"这个窗口能不能真的领活"的依据：
          // 登记在册但没有凭据的窗口领不了任务，派给它的活会永远停在 ready。
          credential_count:Number(h.credential_count||0),
          capabilities:JSON.parse(h.capabilities_json||'[]'),running_tasks:h.running_tasks})),
          base_adapters:[
            ...Object.entries(BASE_ADAPTERS).map(([id,t])=>({harness_id:id,name:t.name,provider:t.provider,
              adapter:t.adapter,adapter_version:t.adapter_version,capabilities:t.capabilities})),
            ...declaredBaseTemplates(members),
          ].filter(t=>!listed.some(h=>h.harness_id===t.harness_id&&h.registration_version))});return true;
      }
      if(req.method==='DELETE'&&/^\/harnesses\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(route)){
        // 删掉**自己加的**窗口：只删实例窗口（`<base>-member-<slot>` /
        // `<base>-window-<slot>`），基座是 CLI 本身，平台会拒绝并说清原因。
        const id=route.slice('/harnesses/'.length);
        const result=await call('/harnesses/'+encodeURIComponent(id),undefined,undefined,'DELETE');
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/harnesses'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>12000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        const fields=['source_harness_id','instance_id','name'];
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k))||
          fields.some(k=>typeof body[k]!=='string'||!body[k].trim()))throw fail(400,'invalid_harness_registration');
        const listed=await call('/harnesses');
        // 基座 id 以**平台知道的**为准：内置那几家 + 声明出来的。
        const knownBases=new Set([...BASE_HARNESSES,...declaredBaseTemplates(listed).map(t=>t.harness_id)]);
        if(!ident(body.source_harness_id)||!knownBases.has(body.source_harness_id)||
          !ident(body.instance_id)||body.name.length>120)
          throw fail(400,'invalid_harness_registration');
        if(!windowIdFor(body.source_harness_id,body.instance_id))
          throw fail(400,'instance_id_must_be_member_or_window');
        const source=listed.harnesses?.find(item=>item.harness_id===body.source_harness_id);
        if(!source||!source.registration_version)throw fail(404,'source_harness_not_registered');
        const capabilities=JSON.parse(source.capabilities_json||'[]');
        const registration={
          registered_by:operator,
          harness_id:body.instance_id,
          name:body.name.trim(),
          provider:source.provider,
          adapter:source.adapter,
          adapter_version:source.adapter_version,
          capabilities:Array.isArray(capabilities)?capabilities:[],
          max_parallel_tasks:Number(source.max_parallel_tasks)||1,
          status:'online',
          registration_version:source.registration_version,
        };
        const result=await call('/harnesses',registration);
        json(res,200,{...result,source_harness_id:body.source_harness_id,instance_id:body.instance_id});return true;
      }
      if(req.method==='POST'&&route==='/base-harnesses'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='harness_id')||typeof body.harness_id!=='string'||!body.harness_id.trim())
          throw fail(400,'invalid_base_registration');
        const members=await call('/harnesses');
        // 内置那几家用本地模板；声明出来的用**平台给的**模板（同一份，别自己拼）。
        const template=BASE_ADAPTERS[body.harness_id]||
          declaredBaseTemplates(members).find(t=>t.harness_id===body.harness_id);
        if(!template)throw fail(400,'unknown_base_harness');
        const registration={registered_by:operator,harness_id:body.harness_id,name:template.name,
          provider:template.provider,adapter:template.adapter,
          adapter_version:template.adapter_version||'1.0.0',
          capabilities:template.capabilities||['coding'],max_parallel_tasks:1,status:'online',
          registration_version:template.registration_version||'reg-001'};
        const result=await call('/harnesses',registration);
        json(res,200,{...result,harness_id:body.harness_id,name:template.name,provider:template.provider});return true;
      }
      if(req.method==='GET'&&route==='/tasks'){
        // `?basic=1` 跳过逐任务的校验回执：44 条任务就是 44 个额外请求，平台在
        // 写库时读会被阻塞，手机那种每几秒一轮的只读列表不该付这个代价。
        // 正式任务观察面板要看校验回执，走默认路径。
        const basic=url.searchParams.get('basic')==='1';
        if([...url.searchParams.keys()].some(k=>k!=='basic'))throw fail(400,'unexpected_query');
        const result=await call('/groups/'+encodeURIComponent(groupId)+'/tasks');
        const tasks=await Promise.all(result.tasks.map(async t=>{
          if(basic)return {...safeTask(t),verification:null};
          const id=encodeURIComponent(t.task_id);
          // 验收摘要：只有**真进过验收**的活才补一次回执读取（没进验收的不付这个请求）。
          // 平台列表行上已经有 state/retries/receipt_id；finish_reason/rounds/gaps 只在回执里。
          const acceptanceRaw=t.acceptance_state
            ?await call('/tasks/'+id+'/acceptance').catch(()=>null)
            :null;
          return {...safeTask(t,acceptanceView(t,acceptanceRaw)),...(await call('/tasks/'+id+'/verification'))};
        }));
        json(res,200,{tasks});return true;
      }
      if(req.method==='GET'&&route==='/stats'){
        // 能力报表的**真值**：平台按群聚合事件、领取窗口与评审记录，办公室不再
        // 自己采样（采样只在页面开着时有效、换浏览器就丢）。只读，原样透传。
        if([...url.searchParams.keys()].length)throw fail(400,'unexpected_query');
        json(res,200,await call('/groups/'+encodeURIComponent(groupId)+'/stats'));return true;
      }
      if(req.method==='GET'&&route==='/ledger/books'){
        // 本群每个窗口的**任务账本**（平台替它记着的待办清单）。
        //
        // 一次全取，不按窗口逐个问：登记窗口比真有清单的多得多，逐个问会发一串
        // 空请求。平台只放行**人**读这一面（窗口读别人的账等于隔离失效），所以
        // 这里用操作者自己的凭据，不用管理员/成员身份。
        if([...url.searchParams.keys()].length)throw fail(400,'unexpected_query');
        const books=await call('/ledger/books?group_id='+encodeURIComponent(groupId));
        json(res,200,books);return true;
      }
      if(req.method==='GET'&&route==='/outputs'){
        // **每个窗口都说了什么**：一次请求看完本群所有活、每一次尝试的 CLI 原话。
        //
        // 为什么要放在服务端而不是让浏览器自己去问：一条活一次请求，几十条活
        // 就是几十个往返，浏览器那边先把页面卡住。服务端并行取，浏览器只等一次。
        //
        // attempt_id 是**算出来的**（`{task_id}.a{attempt_no}`，见
        // backend/app/claim/service.py），所以不需要先捞一遍事件才知道有哪些
        // 尝试 —— 直接按 1..attempt_no 枚举即可；平台对不存在的 attempt 会回
        // `{output: null}`，那种直接跳过。
        const MAX_ATTEMPTS=8; // 一条活最多摊开多少次尝试（平台的 max_attempts 通常是 3）
        const group=await call('/groups/'+encodeURIComponent(groupId)+'/tasks');
        const taskIds=new Set((group.tasks||[]).map(t=>t.task_id));
        // 每一轮**真正的结果**在事件里，不在 attempt 的状态列上 ——
        // 那列在提交之后就停在 verifying/in_progress 不动了（真数据实测：一条
        // 已经 merged 的活，它的 attempt 状态还是 verifying）。事件才记着
        // 这一轮是"交上去了"还是"放弃了"，以及为什么放弃。
        //
        // 事件**整群一次取**（平台的 /events 一页 1000 条，这个群的历史
        // 一次就装得下），而不是逐条活去取：逐活取要多发 40 个请求，
        // 真平台上这一下就是 3.7 秒。取回来再按本群的活裁掉。
        const outcomes=new Map();
        let since=0;
        for(let page=0;page<10;page+=1){
          const res=await call('/events?since_seq='+since+'&limit=1000').catch(()=>null);
          const events=(res&&res.events)||[];
          for(const evt of events){
            if(!taskIds.has(evt.aggregate_id))continue;
            const aid=evt.payload&&evt.payload.attempt_id;
            if(!aid)continue;
            const name=String(evt.event_name||'');
            const reason=String((evt.payload&&evt.payload.reason)||'');
            if(name==='submit_result')outcomes.set(evt.aggregate_id+'|'+aid,{outcome:'交上去了',reason:''});
            else if(name==='abandon')outcomes.set(evt.aggregate_id+'|'+aid,{outcome:'放弃了',reason});
            else if(name==='release')outcomes.set(evt.aggregate_id+'|'+aid,{outcome:'放开了',reason});
            else if(name==='claim_for_revision'||name==='reassign')outcomes.set(evt.aggregate_id+'|'+aid,{outcome:'被换掉了',reason});
            else if(!outcomes.has(evt.aggregate_id+'|'+aid))outcomes.set(evt.aggregate_id+'|'+aid,{outcome:'',reason:''});
          }
          if(!res||!res.has_more)break;
          since=Number(res.next_seq||since);
        }
        const rows0=(group.tasks||[]).map(async t=>{
          const total=Number(t.attempt_no||0);
          if(!total)return null;
          const from=Math.max(1,total-MAX_ATTEMPTS+1);
          const attempts=await Promise.all(Array.from({length:total-from+1},(_,i)=>from+i).map(async n=>{
            const attemptId=`${t.task_id}.a${n}`;
            const out=await call('/tasks/'+encodeURIComponent(t.task_id)+'/output?attempt_id='+encodeURIComponent(attemptId)).catch(()=>null);
            const output=out&&out.output?out.output:null;
            if(!output)return null;
            const stdout=String(output.stdout||'');
            const stderr=String(output.stderr||'');
            if(!stdout.trim()&&!stderr.trim())return null;
            const round=outcomes.get(t.task_id+'|'+attemptId)||{outcome:'',reason:''};
            // 机器日志在**服务端**就拆成人话与"做了哪些步"：浏览器只要结论，
            // 不用把几十万字的会话日志拉过去再自己拆（真数据里一条活的 stdout
            // 能有 26 KB，几十条活就是几百 KB）。
            const transcript=parseTranscript(stdout);
            return {
              attempt_no:n,
              attempt_id:attemptId,
              attempt_status:output.attempt_status||null,
              outcome:round.outcome,
              reason:round.reason,
              harness_id:output.harness_id||null,
              current:Boolean(output.current),
              // 人话：它说了什么（最后一段在前）与它做了哪些步。
              texts:transcript.texts.map((item)=>({kind:item.kind,text:item.text})),
              tools:transcript.tools.slice(-12).map((item)=>({label:item.label,status:item.status})),
              // 原始记录只留尾巴，给想看原文的人（展开才看）。
              stdout_tail:stdout.slice(-2000),
              stderr:stderr.slice(-1500),
            };
          }));
          const live=attempts.filter(Boolean);
          if(!live.length)return null;
          return {
            task_id:t.task_id,
            title:t.title||t.task_id,
            status:t.status,
            owner:t.owner||null,
            updated_at:t.updated_at||null,
            attempt_total:total,
            attempts:live,
          };
        });
        const rows=(await Promise.all(rows0)).filter(Boolean);
        // 结论里常有编号（FD-…、attempt .a1、commit 的 hash、exclusive_paths）——
        // 让**平台**统一洗成人话（规则在平台的翻译服务里，界面不自己造一套）。
        await humanizeRows(rows);
        json(res,200,{outputs:rows,project_id:config.project,group_id:groupId});return true;
      }
      if(req.method==='GET'&&route==='/user-keys'){
        // 用户自己的 API key：平台替用户保管，但**不自己花** —— 要用得用户点头。
        const result=await call('/pool/user-keys');
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/user-keys'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body))throw fail(400,'invalid_json');
        const result=await call('/pool/user-keys',{
          label:String(body.label||''),
          protocol:String(body.protocol||'openai_chat'),
          base_url:String(body.base_url||''),
          key:String(body.key||''),
          models:Array.isArray(body.models)?body.models.map(String):[],
        });
        json(res,200,result);return true;
      }
      const keyId=/^\/user-keys\/([A-Za-z0-9_-]+)(\/(approve|deny))?$/.exec(route);
      if(keyId){
        const id=encodeURIComponent(keyId[1]);
        if(req.method==='DELETE'&&!keyId[2]){
          const result=await call('/pool/user-keys/'+id,undefined,undefined,'DELETE');
          json(res,200,result);return true;
        }
        if(req.method==='POST'&&keyId[3]){
          // keyId[2] 是 "/approve"（带斜杠），keyId[3] 才是动作名 —— 拼 URL 用后者，
          // 否则会拼成 ".../k123//approve"，平台那边是 404（点"同意"一点反应也没有）。
          let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>2000)throw fail(413,'body_too_large');}
          let body={};if(raw.trim()){try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}}
          const result=await call('/pool/user-keys/'+id+'/'+keyId[3],{mode:String(body.mode||'once')});
          json(res,200,result);return true;
        }
      }
      if(req.method==='POST'&&(route==='/wording/translate'||route==='/wording/summarize')){
        // 平台自己的"翻译"：机器写的文本 → 人话。界面只负责显示。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>200000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body))throw fail(400,'invalid_json');
        // 规则层很快；模型层要跑管理员那台 CLI（几十秒），所以给更长的时限。
        const timeoutMs=route.endsWith('/summarize')?120000:10000;
        const result=await call('/'+route.replace(/^\//,''),body,undefined,undefined,timeoutMs);
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/events'){
        // 群范围内的事件流：成员的动态表、成员的求助都从这里读。
        // 平台的 /events 返回本主体能看到的全部事件，所以这里必须自己裁到
        // 本群的任务上（否则别的项目的事件会混进来）。
        for(const key of url.searchParams.keys())if(key!=='limit')throw fail(400,'unexpected_query');
        const limit=Math.min(1000,Math.max(1,Number(url.searchParams.get('limit'))||300));
        const groupTasks=await call('/groups/'+encodeURIComponent(groupId)+'/tasks');
        const taskIds=new Set((groupTasks.tasks||[]).map(t=>t.task_id));
        // 平台的事件页是按 seq 升序的（最旧的在前面），而这个群可能已经超过
        // 一页。用本群任务的 state_changed_seq 定位最新的一段，再裁到本群的任务上。
        const maxSeq=Math.max(0,...(groupTasks.tasks||[]).map(t=>Number(t.state_changed_seq||0)));
        const since=Math.max(0,maxSeq-limit);
        const page=await call('/events?since_seq='+since+'&limit='+limit);
        const events=(page.events||[]).filter(e=>taskIds.has(e.aggregate_id));
        json(res,200,{events,next_seq:page.next_seq,has_more:page.has_more});return true;
      }
      if(req.method==='GET'&&route==='/relay/overview'){
        // 转接的信箱概况（只读）：线程几跳、谁在里面、哪封退回、为什么。
        // 为什么不在群聊面板里看：转接消息带 direct 签名，群聊面板按 §19 过滤掉它们，
        // 所以转接得有自己的地方；这里只读磁盘，不碰平台、不写文件。
        json(res,200,readRelayOverview({root:relayRoot}));return true;
      }
      if(req.method==='POST'&&route==='/relay/project'){
        // 转接项目名写进仓库：信在哪，项目就在哪。只写名字与时间，不记成员、不记凭据。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
        const name=String((body&&body.name)||'').trim();
        if(!name||name.length>80)throw fail(400,'invalid_relay_project');
        try{ json(res,200,writeRelayProject({root:relayRoot,name})); }
        catch(error){ throw fail(500, String(error&&error.message||'relay_project_write_failed')); }
        return true;
      }
      if(req.method==='DELETE'&&route==='/relay/project'){
        // 只清仓库里那份项目说明，信箱里的信一封都不动 —— 那些是真发生过的事。
        try{ json(res,200,clearRelayProject({root:relayRoot})); }
        catch(error){ throw fail(500, String(error&&error.message||'relay_project_clear_failed')); }
        return true;
      }
      if(req.method==='GET'&&route==='/relay/roster'){
        // 收件人候选：谁是窗口、谁是人。**来源只有一个** —— 平台的库。
        // 界面若自己猜一份，就会出现"能选、投递时说不认识"。
        const answer=await callRaw('/relay/roster','GET');
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='POST'&&route==='/relay/letters'){
        // 人写一封信。作者是**令牌主体本人**（平台按这个身份写「来自 …」），
        // 这里没有、也不接受"替哪个窗口写"的字段。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>200000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
        const answer=await callRaw('/relay/letters','POST',body);
        // 预检没过时把平台那份原样交回去：里面有原因、也有可选的名单。
        // 换成一句 `unknown_recipient` 就等于把"改哪个字"这条线索丢了。
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&route==='/terminal/availability'){
        // 这台机器上终端到底能不能用。不能就照实说原因（多半是 node-pty 没装上），
        // 界面据此显示「终端不可用」，而不是给一个点了没反应的按钮。
        json(res,200,terminal.availability());return true;
      }
      if(req.method==='POST'&&route==='/terminal/ticket'){
        // 浏览器给 websocket 加不了自定义头，所以先用一次正常的同源写换一张
        // **一次性、60 秒**的票据；ws 只凭票建连。上面那道同源校验仍是这扇门的门闩。
        const availability=terminal.availability();
        if(!availability.available){
          json(res,503,{error:'terminal_unavailable',message:availability.reason});return true;
        }
        json(res,200,{...terminal.issueTicket(),shell:availability.shell});return true;
      }
      if(req.method==='POST'&&route==='/harnesses/provision'){
        // 让人在办公室点一下就把新窗口变成**能干活**：发凭据、写 key、起 worker。
        // 人只给一个 harness_id；要跑什么命令全由服务端拼（见 window-provisioner）。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='harness_id')||typeof body.harness_id!=='string')
          throw fail(400,'invalid_provision_request');
        return await provisionRoute(body.harness_id,res,groupId);
      }
      if(req.method==='POST'&&route==='/harnesses/stop'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='harness_id')||typeof body.harness_id!=='string')
          throw fail(400,'invalid_stop_request');
        try{ json(res,200,await provisioner.stop(body.harness_id,{group:groupId})); }
        catch(error){ throw fail(error.status||503, error.message||'window_stop_failed'); }
        return true;
      }
      // 项目成员关系：成员表是当前项目群的事实源，浏览器只给 harness_id。
      // 一律用 operator（人）凭据转发，不能借用管理员/窗口的身份写成员。
      if(req.method==='POST'&&route==='/members'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='harness_id')||typeof body.harness_id!=='string'||!ident(body.harness_id))
          throw fail(400,'invalid_member_id');
        const answer=await callRaw('/groups/'+encodeURIComponent(groupId)+'/members','POST',{harness_id:body.harness_id});
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='DELETE'&&route.startsWith('/members/')){
        let harnessId='';
        try{harnessId=decodeURIComponent(route.slice('/members/'.length));}
        catch{throw fail(400,'invalid_member_id');}
        if(!ident(harnessId))throw fail(400,'invalid_member_id');
        const answer=await callRaw('/groups/'+encodeURIComponent(groupId)+'/members/'+encodeURIComponent(harnessId),'DELETE');
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&route==='/availability'){        // 谁现在能用、用的哪个模型、最近有没有失败（平台侧的事实）。
        const availability=await call('/adapter/availability');
        json(res,200,availability);return true;
      }
      if(req.method==='GET'&&/^\/harnesses\/[A-Za-z0-9_-]{1,100}\/runs$/.test(route)){
        // 这个窗口**自己**跑过的 CLI 会话：干活的那一半 + 对话的那一半（审阅方案、
        // 细化需求、回答问题）。只读，透传平台 —— 办公室不自己造一份。
        const harnessId=route.split('/')[2];
        const runs=await call('/harnesses/'+harnessId+'/runs');
        json(res,200,runs);return true;
      }
      if(req.method==='GET'&&/^\/harnesses\/[A-Za-z0-9_.-]{1,100}\/credentials$/.test(route)){
        // 这个窗口手上有**几条**平台凭据、**哪条在用**。
        //
        // 平台只存哈希，回的是指纹（哈希前 12 位）；凭据明文只在本机
        // data/<窗口>.key 里。用人的凭据读：凭据归人管，窗口自己拿不到这一面。
        const harnessId=route.split('/')[2];
        const list=await call('/harnesses/'+encodeURIComponent(harnessId)+'/credentials');
        json(res,200,list);return true;
      }
      if(req.method==='POST'&&/^\/harnesses\/[A-Za-z0-9_.-]{1,100}\/credentials\/revoke$/.test(route)){
        // 人指定吊销**一条**：浏览器只给指纹。谁在操作由平台按 token 认
        // （decided_by 由服务端填），不让浏览器自称身份。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body!=='object')throw fail(400,'invalid_revoke_request');
        if(Object.keys(body).some(k=>!['fingerprint','reason','force'].includes(k)))
          throw fail(400,'invalid_revoke_request');
        if(typeof body.fingerprint!=='string'||!/^sha256:[0-9a-f]{6,64}$/.test(body.fingerprint.trim()))
          throw fail(400,'invalid_revoke_request');
        if(body.reason!==undefined&&(typeof body.reason!=='string'||body.reason.length>300))
          throw fail(400,'invalid_revoke_request');
        if(body.force!==undefined&&typeof body.force!=='boolean')throw fail(400,'invalid_revoke_request');
        const harnessId=route.split('/')[2];
        const result=await call('/harnesses/'+encodeURIComponent(harnessId)+'/credentials/revoke',
          {fingerprint:body.fingerprint.trim(),decided_by:await scope(),
            reason:body.reason||'',force:body.force===true});
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/installers'){
        // 「这台电脑上还缺哪个 CLI、官方的安装地址是什么」。
        //
        // 平台是对着**跑后端的那台机器**探测的（问 PATH 与已知安装目录、
        // 读一行版本号）。人在办公室点「重新探测」时，探的就是这台机器 ——
        // 所以界面必须说清是哪台，不能让人以为探的是自己面前的笔记本。
        for(const key of url.searchParams.keys()){
          if(key!=='probe_local'&&key!=='platform')throw fail(400,'unexpected_query');
        }
        const params=new URLSearchParams();
        const probeLocal=url.searchParams.get('probe_local');
        if(probeLocal!==null)params.set('probe_local',probeLocal==='true'||probeLocal==='1'?'true':'false');
        const platformParam=url.searchParams.get('platform');
        if(platformParam)params.set('platform',platformParam);
        const query=params.toString();
        const installers=await call('/harnesses/installers'+(query?'?'+query:''),undefined,undefined,undefined,60000);
        json(res,200,installers);return true;
      }
      if(req.method==='POST'&&route==='/model-selection'){
        // 人给某个窗口指定「用自带模型 / 用额度池的哪个模型」。平台照办：
        // 下一轮这个窗口干活时就按它安排。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body))throw fail(400,'invalid_json');
        const result=await call('/adapter/model-selection',{
          harness_id:String(body.harness_id||''),
          model_mode:String(body.model_mode||'cli'),
          model_id:body.model_id==null?'':String(body.model_id),
        });
        json(res,200,result);return true;
      }
      if(route==='/agent/project-creation-requests'&&['GET','POST'].includes(req.method)){
        const actor=await asApplicant(),agentId=actor.id,actorToken=actor.token;
        if(req.method==='GET'){
          const answer=await callRaw('/project-creation-requests','GET',undefined,actorToken);
          const rows=(answer.data.requests||[]).filter(row=>row.requested_by_type==='harness'&&row.requested_by_id===agentId);
          json(res,answer.status,{requests:rows});return true;
        }
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body))throw fail(400,'invalid_json');
        const text=(key,max)=>{const value=String(body[key]||'').trim();if(!value||value.length>max)throw fail(400,'invalid_application_field');return value;};
        const projectId=text('project_id',120),requestedGroupId=text('group_id',120);
        if(!ident(projectId)||!ident(requestedGroupId))throw fail(400,'invalid_application_id');
        const answer=await callRaw('/groups/'+encodeURIComponent(groupId)+'/project-creation-requests','POST',{
          project_id:projectId,project_name:text('project_name',120),
          group_id:requestedGroupId,group_name:text('group_name',120),
          purpose:text('purpose',2000),scope:text('scope',2000),expected_output:text('expected_output',2000),
          requested_kind:'harness',requested_by:agentId,
        },actorToken);
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&route==='/project-creation-requests'){
        const status=String(url.searchParams.get('status')||'').trim();
        if(status&&!['pending','approved','rejected'].includes(status))throw fail(400,'invalid_request_status');
        const answer=await callRaw('/project-creation-requests'+(status?'?status='+encodeURIComponent(status):''),'GET');
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='POST'&&/^\/project-creation-requests\/PCR-[a-f0-9]{32}\/(approve|reject)$/.test(route)){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>12000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body))throw fail(400,'invalid_json');
        const reason=String(body.reason||'').trim();
        if(route.endsWith('/reject')&&!reason)throw fail(400,'rejection_reason_required');
        const decision={decided_by:operator,reason};
        for(const field of ['project_id','project_name','group_id','group_name']){
          if(body[field]!==undefined)decision[field]=String(body[field]||'').trim();
        }
        const answer=await callRaw(route,'POST',decision);
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&route==='/projects'){
        // 平台上的项目（= 界面里的项目，现在没有云端，两者就是同一件事）。
        // 默认只给"没在回收站"的；`include_trashed=1` 把回收站里的也带出来，
        // 界面据此算"还剩几天可找回"。只读。
        const include=url.searchParams.get('include_trashed')==='1';
        const answer=await callRaw('/projects'+(include?'?include_trashed=1':''),'GET');
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='POST'&&route==='/projects'){
        // 新建项目：id **在服务端随机生成**，不让人填、也不让浏览器决定。
        // 名字只是标签 —— 同名不冲突，改名字也不动 id。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
        const name=String((body&&body.name)||'').trim();
        if(!name||name.length>120)throw fail(400,'invalid_project_name');
        const requestedMembers=Array.isArray(body&&body.members)
          ? [...new Set(body.members.map(id=>String(id||'').trim()).filter(Boolean))] : [];
        if(requestedMembers.length>100||requestedMembers.some(id=>!ident(id)))throw fail(400,'invalid_project_members');
        const idemHeader=req.headers['x-office-idempotency-key'];
        let idemKey=null;
        if(idemHeader!==undefined){
          idemKey=String(idemHeader);
          if(!/^[A-Za-z0-9._:-]{8,100}$/.test(idemKey))throw fail(400,'invalid_idempotency_key');
        }
        const fingerprint=JSON.stringify({name,members:requestedMembers});
        const result=await createProjectIdempotent(idemKey,fingerprint,async()=>{
          const projectId='proj-'+crypto.randomUUID().replace(/-/g,'').slice(0,12);
          const created=await callRaw('/projects','POST',{project_id:projectId,name});
          if(created.status>=400)return {status:created.status,data:created.data};
          // 每个项目自带一个群：平台上的任务、消息都挂在群上，没有群的项目什么都干不了。
          const groupId=projectId+'-g1';
          let group;
          try{
            group=await callRaw('/projects/'+encodeURIComponent(projectId)+'/groups','POST',{group_id:groupId,name:name+' · 主群'});
          }catch(error){
            group={status:error.status||503,ok:false,data:{error:{message:String(error.message||error)}}};
          }
          if(group.status>=400){
            // 群没建起来：这个项目干不了活。尽力把半成品移进回收站（不物理删），
            // 失败就照实说；否则它会以“没有群的项目”留在大厅里，没有修复入口。
            let cleanup;
            try{
              const trashed=await callRaw('/projects/'+encodeURIComponent(projectId)+'/trash','POST');
              cleanup=trashed.ok?{ok:true,status:trashed.status}:{ok:false,status:trashed.status,error:String(trashed.data?.error?.message||trashed.data?.error||'')};
            }catch(error){
              cleanup={ok:false,error:String(error.message||error)};
            }
            const cleanupText=cleanup.ok===true
              ? '，已把这次半成品项目移入回收站'
              : '，而且清理半成品项目也失败了（'+(cleanup.error||('HTTP '+(cleanup.status||'?')))+'；项目 id '+projectId+'）';
            return {status:group.status,data:{error:{code:'project_group_failed',message:'项目没建成：主群创建失败（'+(group.data?.error?.message||'')+'）'+cleanupText},details:{project_id:projectId,cleanup}}};
          }
          // 成员关系持久化到平台（不再只活在浏览器 localStorage）：空项目也能记住谁属于它。
          const failedMembers=[];
          for(const harnessId of requestedMembers){
            try{
              const added=await callRaw('/groups/'+encodeURIComponent(groupId)+'/members','POST',{harness_id:harnessId});
              if(added.status>=400) failedMembers.push(harnessId);
            }catch{ failedMembers.push(harnessId); }
          }
          return {status:200,data:{project_id:projectId,group_id:groupId,name,members:requestedMembers.filter(id=>!failedMembers.includes(id)),failed_members:failedMembers}};
        });
        json(res,result.status,result.data);return true;
      }
      if(req.method==='POST'&&/^\/projects\/[A-Za-z0-9_-]{1,120}\/(rename|trash|restore)$/.test(route)){
        // 改名只改给人看的名字（id 不动）；移除 = 进回收站，一周内可找回。
        const [,projectId,action]=/^\/projects\/([A-Za-z0-9_-]{1,120})\/(rename|trash|restore)$/.exec(route);
        let body={};
        if(action==='rename'){
          let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)throw fail(413,'body_too_large');}
          try{body=JSON.parse(raw||'{}');}catch{throw fail(400,'invalid_json');}
          const name=String((body&&body.name)||'').trim();
          if(!name||name.length>120)throw fail(400,'invalid_project_name');
          body={name};
        }
        const answer=await callRaw('/projects/'+encodeURIComponent(projectId)+'/'+action,'POST',
          action==='rename'?body:undefined);
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&route==='/plan'){
        // 方案定稿：给人看的那一份（草稿 + 传阅记录），以及由人点「批准并派单」。
        const plan=await call('/groups/'+encodeURIComponent(groupId)+'/plans');
        // 批准之前人读的就是这一份，所以先把方案里的机器标记洗成人话。
        await humanizePlan(plan);
        json(res,200,plan);return true;
      }
      if(req.method==='GET'&&route==='/allocation/rounds'){
        // 分配轮的读面：这一轮要分哪些活、谁申请了、分了给谁。
        // 后端一直有写侧（开轮、申请、裁决、接受），读面是后补的；补了读面但界面没接，
        // 于是"有一轮在等我申请/等我定"这件事，只有 curl 看得到。这里把它接出来。
        // 必须钉死在 groupId 上：别的项目的轮次不该出现在这个项目里。
        const state=String(url.searchParams.get('state')||'').trim();
        if(state&&!/^[a-z_]{1,32}$/.test(state))throw fail(400,'invalid_allocation_state');
        const rounds=await call('/allocation/rounds?group_id='+encodeURIComponent(groupId)
          +(state?'&state='+encodeURIComponent(state):''));
        json(res,200,{rounds:(rounds.rounds||[]).filter(r=>String(r.group_id||'')===groupId)});
        return true;
      }
      if(req.method==='GET'&&route==='/allocation/candidates'){
        // 一个任务的候选集（裁决页的输入）。只读，裁决本身仍要 allocation:decide。
        const roundId=String(url.searchParams.get('round_id')||'').trim();
        const taskId=String(url.searchParams.get('task_id')||'').trim();
        if(!ident(roundId)||!ident(taskId))throw fail(400,'invalid_allocation_query');
        const result=await call('/allocation/candidates?round_id='+encodeURIComponent(roundId)
          +'&task_id='+encodeURIComponent(taskId));
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&(route==='/allocation/decision'||route==='/allocation/decision/defer')){
        // **人**裁决：定给某个候选，或者"先不分配"（两者都要一句话说明）。
        // decided_by 用 operator —— 平台按令牌主体记账，界面不替人选身份。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.round_id!=='string'||typeof body.task_id!=='string')
          throw fail(400,'invalid_allocation_fields');
        const reason=String(body.reason||'').slice(0,2000);
        const target=route==='/allocation/decision'?'/allocation/decision':'/allocation/decision/defer';
        const payload=route==='/allocation/decision'
          ? {round_id:body.round_id,task_id:body.task_id,application_id:String(body.application_id||''),
             decided_by:operator,expected_revision:Number(body.expected_revision||0),reason}
          : {round_id:body.round_id,task_id:body.task_id,decided_by:operator,reason};
        if(route==='/allocation/decision'&&(!payload.application_id||!(payload.expected_revision>=1)))
          throw fail(400,'invalid_allocation_fields');
        if(route==='/allocation/decision/defer'&&!reason.trim())throw fail(400,'allocation_reason_required');
        const answer=await callRaw(target,'POST',payload);
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&route==='/allocation/assignment'){
        // 这条活现在定给了谁 —— 裁决是单向门的那一半，这里补上"看一眼现状"的那一半。
        //
        // 为什么不让界面自己从 `/allocation/rounds` 里翻：那个读面默认只看开着的轮
        // （`state=open`），而**裁决过以后轮就是 decided**，界面照 `state=open` 取会一条都
        // 找不到 —— 恰恰是最需要撤销的时候找不到。所以这里按 task 现查，并顺手算出
        // "能不能撤"：只有 invited / accepted **且还没被 Claim** 的才撤得掉（§39 硬规则 7）。
        const taskId=String(url.searchParams.get('task_id')||'').trim();
        if(!ident(taskId))throw fail(400,'invalid_allocation_query');
        const task=await call('/tasks/'+encodeURIComponent(taskId));
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        const rounds=await call('/allocation/rounds?group_id='+encodeURIComponent(groupId));
        const found=findAssignment(rounds.rounds||[],taskId);
        json(res,200,{
          task_id:taskId,
          assignment:found?found.assignment:null,
          round_id:found?found.round.round_id:null,
          revocable:Boolean(found&&isRevocable(found.assignment)),
        });
        return true;
      }
      if(req.method==='POST'&&route==='/allocation/revoke'){
        // **人**撤回一份还没被接走的分配：裁决给错了人、或者那人一直没接，都得有一条退路。
        //
        // 这里不收 `expected_revision`：那是乐观锁的入参，界面读到的轮次快照可能是几十秒前的，
        // 拿旧值去撞只会让人看到"修订号不对"这种看不懂的话。撤销是**危险动作**，正确的做法
        // 是写之前现读一次现状，用当下的修订号提交；真正的闸门（已 Claim 不许撤、轮次状态）
        // 仍在平台那边判，这里不复制它的规则。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.task_id!=='string'||!ident(body.task_id))
          throw fail(400,'invalid_allocation_fields');
        const reason=String(body.reason||'').trim().slice(0,2000);
        // 理由必填：撤一份授权之后总得有人能回答"当时为什么撤"。平台那边也要求非空，
        // 但在这里先挡一次，好让界面拿到一句人话而不是 400 里的字段名。
        if(!reason)throw fail(400,'allocation_reason_required');
        const task=await call('/tasks/'+encodeURIComponent(body.task_id));
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        const rounds=await call('/allocation/rounds?group_id='+encodeURIComponent(groupId));
        const found=findAssignment(rounds.rounds||[],body.task_id);
        if(!found)throw fail(409,'assignment_not_found');
        if(!isRevocable(found.assignment))throw fail(409,'assignment_not_revocable');
        const answer=await callRaw('/revoke','POST',{
          allocation_id:found.assignment.allocation_id,
          expected_revision:Number(found.assignment.revision||0),
          revoked_by:operator,
          reason,
        });
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='POST'&&route==='/task/budget_override'){
        // **人**给一次机会：这条活的尝试预算用完了，只有人能说"再给一次"。
        // 平台不给自己豁免，管理员 harness 也不代劳。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.task_id!=='string'||!ident(body.task_id))throw fail(400,'invalid_task_fields');
        const result=await call('/human/attempt_budget_override',{task_id:body.task_id,decided_by:operator,reason:body.reason||''});
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/task/help/resolve'){
        // 帮手销假（`needs_help → in_progress`）。平台侧 `task:resolve_help` 只放
        // HARNESS，且 `bind_declared` 要求调用者的身份就是体里那个 `harness_id`；
        // 所以身份取**办公室进程里的成员凭证**（服务端读盘），不收浏览器自报的 id。
        // 求助者本人不必在线，谁把忙帮完谁来关。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.task_id!=='string'||!ident(body.task_id))throw fail(400,'invalid_task_fields');
        if(typeof body.help_id!=='string'||!ident(body.help_id))throw fail(400,'invalid_help_fields');
        const harnessId=await memberScope();
        const result=await call(
          '/adapter/resolve_help',
          {task_id:body.task_id,help_id:body.help_id,harness_id:harnessId},
          memberToken,
        );
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/plan/approve'){
        // **人**的最终审核：用 operator 身份（人类）批准计划 → 任务才可被领取。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.plan_id!=='string'||!ident(body.plan_id))throw fail(400,'invalid_plan_fields');
        // 平台的批准接口有一条**逃生口**：goal 里提到的路径不在 exclusive_paths 里时，
        // 人可以显式放行（allow_out_of_contract_paths=true）。放行清单会写进
        // plan.approve 事件的 scope_override，事后查得到 —— 平台那头一直在，
        // 这里以前把它丢了，于是人只剩两条路：把只读引用也塞进契约（等于授权
        // 执行者去改别人的文件），或者直接绕过办公室调平台（不留这层痕迹）。
        // 原样转发，不做解释性改写：开关只认人显式给的那一个。
        const approveBody={decided_by:operator};
        if(body.allow_out_of_contract_paths===true)approveBody.allow_out_of_contract_paths=true;
        const result=await call('/plans/'+encodeURIComponent(body.plan_id)+'/approve',approveBody);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/plan/reject'){
        // 驳回是批准的**对称面**：人不能只会点头。R10 §10 有 `draft | plan.reject`
        // 这条边（落到 draft_rejected），旧的人操作面里本来就有「驳回计划」。
        // 原因必填 —— 没有原因的驳回在平台的决策记录里只剩一个动作。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.plan_id!=='string'||!ident(body.plan_id)||
          typeof body.reason!=='string'||!body.reason.trim())throw fail(400,'invalid_plan_fields');
        const result=await call('/plans/'+encodeURIComponent(body.plan_id)+'/reject',
          {decided_by:operator,reason:body.reason.trim()});
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/pool'){
        // 平台自己的额度池：池子里有哪些额度、谁的额度被谁花了。
        // 池子的接口只认 harness 主体，所以这里用管理员 harness 的凭据读。
        // 冷启动那一次要问三个 CLI 的名册（各 spawn 一次），10 秒不够 —— 超时了
        // 办公室会以为「池子是空的」。
        const pool=await call('/pool/status',undefined,config.adminTokenFile,undefined,30000);
        json(res,200,pool);return true;
      }
      if(req.method==='GET'&&route==='/pool/usage'){
        // 运行观测页只要用量与小时桶：不调 /pool/status，免得为了一张图表每次
        // 刷新都重新做名册发现、余额探测与声明清单。
        if([...url.searchParams.keys()].length)throw fail(400,'unexpected_query');
        const usage=await call('/pool/usage',undefined,config.adminTokenFile,undefined,15000);
        json(res,200,usage);return true;
      }
      if(req.method==='POST'&&route==='/pool/declaration'){
        // 人给「CLI 自己说它能用」的模型定档：免费还是收费由人说了算。平台写进
        // 声明（沿用同一家的调用约定）后重探一遍，立刻就能选。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body))throw fail(400,'invalid_json');
        const result=await call('/pool/declaration',{
          cli:String(body.cli||''),
          model:String(body.model||''),
          tier:String(body.tier||''),
        },undefined,'POST',30000);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/pool/roster-probe'){
        // 并行探测各家 CLI 都有什么模型；探完一家就记一家，界面轮询下面的 GET。
        const result=await call('/pool/roster-probe',{},undefined,'POST',30000);
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/pool/roster-probe'){
        const result=await call('/pool/roster-probe',undefined,undefined,undefined,30000);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/pool/model-test'){
        // 测一个模型能不能用：真的调一次（花一次额度）。超时给足 —— 走 CLI 的模型
        // 要 spawn 一个进程，慢的那家能到十几秒。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.model!=='string'||!body.model.trim()||body.model.length>200)
          throw fail(400,'invalid_model_test_request');
        const result=await call('/pool/model-test',{model:body.model.trim()},undefined,'POST',180000);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/pool/upstream-tier'){
        // 非 CLI 上游（各家 CLI 自己配置里那几条）的档位：它们的默认值在代码里，
        // 这里让人一句话覆盖它，或撤回到默认。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.name!=='string'||typeof body.tier!=='string'||
           !body.name.trim()||body.name.length>120)
          throw fail(400,'invalid_upstream_tier_request');
        const result=await call('/pool/upstream-tier',{name:body.name.trim(),tier:body.tier.trim().toLowerCase()},undefined,'POST',30000);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/pool/upstream-tier/withdraw'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.name!=='string'||!body.name.trim()||body.name.length>120)
          throw fail(400,'invalid_upstream_tier_request');
        const result=await call('/pool/upstream-tier/withdraw',{name:body.name.trim()},undefined,'POST',30000);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/pool/declaration/withdraw'){
        // 撤掉一条定档：档位是人说的一句话，人会点错。撤的只是**人写的声明**；
        // 它若盖住了内置档位，撤完内置那条照原样回来。
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>4000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.cli!=='string'||typeof body.model!=='string'||
           !body.cli.trim()||!body.model.trim()||body.cli.length>100||body.model.length>200)
          throw fail(400,'invalid_withdraw_request');
        const result=await call('/pool/declaration/withdraw',{cli:body.cli.trim(),model:body.model.trim()},undefined,'POST',30000);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/pool/probe'){
        // 人点的「重新探一遍」：平台清掉发现缓存，重读一遍各家 CLI 的额度，
        // 回一份新的清单（新增的免费额度、变成收费的额度都要看得见）。
        const pool=await call('/pool/probe',undefined,config.adminTokenFile,'POST',30000);
        json(res,200,pool);return true;
      }
      if(req.method==='GET'&&route==='/assistant/runs'){
        // 助手这一轮做了什么（引擎写在服务器本地的 trace，这里读成摘要）。
        // 必须带当前群：trace 目录不按群分文件夹，不带群会把别的项目的助手过程摆过来。
        const result=await call('/assistant/runs?group_id='+encodeURIComponent(groupId));
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/assistant/live'){
        // 助手**此刻**在干什么（收到没、在忙什么、答完没）。
        // 没有它，办公室只知道"问完了"，不知道"它收到了没有"——
        // 人只能对着一个不动的面板等（2026-11-18 真机走查实测）。
        const result=await call('/groups/'+encodeURIComponent(groupId)+'/assistant/live');
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/roster'){
        // 本群的名册：谁在线、在忙什么、谁是管理员。助手与办公室读的是同一份。
        const result=await call('/groups/'+encodeURIComponent(groupId)+'/roster');
        json(res,200,result);return true;
      }
      if(req.method==='GET'&&route==='/messages'){
        const sinceRaw=url.searchParams.get('since_seq')||'0';
        const limitRaw=url.searchParams.get('limit')||'100';
        if(!/^\d+$/.test(sinceRaw)||!/^\d+$/.test(limitRaw))throw fail(400,'invalid_message_cursor');
        const since=Number(sinceRaw),limit=Number(limitRaw);
        if(!Number.isSafeInteger(since)||!Number.isSafeInteger(limit)||limit<1||limit>500)throw fail(400,'invalid_message_cursor');
        const result=await call('/groups/'+encodeURIComponent(groupId)+'/messages?since_seq='+since+'&limit='+limit);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&['/human/resume','/human/reopen','/human/reopen_for_changes','/human/confirm_release','/human/release','/human/cancel','/human/adjudicate','/human/merge'].includes(route)){
        const action=route.slice('/human'.length);
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        const allowed=action==='/cancel'?['task_id','reason']
          :action==='/release'?['task_id','reason','budget_override']
          :action==='/adjudicate'?['task_id','question','options']
          // 打回返工：**理由必填**（推翻一个已经通过的审阅，事后要答得出为什么）。
          // 默认是放行 —— 人不同意才走这条，所以界面上只有"打回"，没有"同意"。
          :action==='/reopen_for_changes'?['task_id','reason']
          // 确认放行：**不改状态**，只留一条「人看过并点头」的痕迹（`task_decisions`）。
          // note 可留空 —— 它是"我为什么认为可以合入"，不是必填的理由。
          :action==='/confirm_release'?['task_id','note']
          // 合入：二次确认是**手抄要合的那个 commit**（§17「需二次确认」）。
          // reason 可留空；平台会把人是谁记进事件。
          :action==='/merge'?['task_id','confirm_commit','reason']
          :['task_id','answer'];
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>!allowed.includes(k))||
          typeof body.task_id!=='string'||!ident(body.task_id))throw fail(400,'invalid_task_action');
        if(body.confirm_commit!==undefined&&(typeof body.confirm_commit!=='string'||!/^[0-9a-f]{7,40}$/.test(body.confirm_commit.trim())))throw fail(400,'invalid_task_action');
        if(action==='/merge'&&typeof body.confirm_commit!=='string')throw fail(400,'invalid_task_action');
        if(body.answer!==undefined&&typeof body.answer!=='string')throw fail(400,'invalid_task_action');
        if(body.reason!==undefined&&typeof body.reason!=='string')throw fail(400,'invalid_task_action');
        if(body.budget_override!==undefined&&typeof body.budget_override!=='boolean')throw fail(400,'invalid_task_action');
        if(body.question!==undefined&&typeof body.question!=='string')throw fail(400,'invalid_task_action');
        if(body.options!==undefined&&(!Array.isArray(body.options)||body.options.length>20||body.options.some(option=>typeof option!=='string')))throw fail(400,'invalid_task_action');
        if(body.note!==undefined&&typeof body.note!=='string')throw fail(400,'invalid_task_action');
        if(action==='/adjudicate'&&(typeof body.question!=='string'||!body.question.trim()))throw fail(400,'invalid_task_action');
        if(action==='/reopen_for_changes'&&(typeof body.reason!=='string'||!body.reason.trim()))throw fail(400,'human_reason_required');
        const payload={task_id:body.task_id,decided_by:operator,
          ...(body.answer!==undefined?{answer:body.answer}:{}),...(body.reason!==undefined?{reason:body.reason}:{}),
          ...(body.confirm_commit!==undefined?{confirm_commit:body.confirm_commit.trim()}:{}),
          ...(body.budget_override!==undefined?{budget_override:body.budget_override}:{}),
          ...(body.question!==undefined?{question:body.question}:{}),...(body.options!==undefined?{options:body.options}:{}),
          ...(body.note!==undefined?{note:body.note}:{})};
        const result=await call(route,payload);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/messages'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        const fields=['body','mentions','task_id','refs','direct'];
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k))||typeof body.body!=='string'||!body.body.trim())throw fail(400,'invalid_message_fields');
        if(body.mentions!==undefined&&!Array.isArray(body.mentions))throw fail(400,'invalid_message_fields');
        if(body.refs!==undefined&&!Array.isArray(body.refs))throw fail(400,'invalid_message_fields');
        // 一条**项目目标**交到哪个群，就得先让管理员在这个群里**就位**。顺序反了，目标
        // 会被管理员 worker 当成历史目标跳过（它首轮只锚定、不重放）—— 群里没人管，
        // 界面却显示"已开工"（2026-11-17 真机走查实测到的静默失败）。
        const goalAdmin=goalAdministrator(body.refs);
        if(goalAdmin){
          const ready=await adminProvisioner.ensure({harnessId:goalAdmin,group:groupId});
          if(!ready.ready)throw fail(503,'admin_worker_not_ready: '+String(ready.reason||''));
        }
        // 问到平台助手（office-assistant 的定向消息）：先确保这个群有已锚定的
        // 助手 worker，否则新项目的问题会被首轮锚定当历史跳过。失败不拦消息。
        if(body.direct&&Array.isArray(body.mentions)&&body.mentions.includes('office-assistant')){
          try{ await assistantProvisioner.ensure({group:groupId}); }catch{ /* 保持旧行为：消息照发 */ }
        }
        // 向导里选中的成员同时写入本群成员表（幂等；失败不拦目标本身）。
        for(const member of goalMembers(body.refs)){
          try{ await callRaw('/groups/'+encodeURIComponent(groupId)+'/members','POST',{harness_id:member}); }
          catch{ /* 成员落表失败不拦目标：管理员仍可据信封里的成员派活 */ }
        }
        const result=await call('/groups/'+encodeURIComponent(groupId)+'/messages',{author_kind:'human',author_id:operator,
          body:body.body,mentions:body.mentions||[],...(body.task_id?{task_id:body.task_id}:{}),refs:body.refs||[],
          ...(body.direct?{direct:true}:{})});
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&(route==='/review/claim'||route==='/review/submit')){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>200000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||typeof body.task_id!=='string'||typeof body.attempt_id!=='string')throw fail(400,'invalid_review_fields');
        const task=await call('/tasks/'+encodeURIComponent(body.task_id));
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        // Reviewer identity: 0 means the administrator harness (the platform
        // then enforces review_policy=cross_provider against the task owner),
        // 1 means the human operator (kind=human, so the policy check is the
        // owner's deliberate override).
        const actor=body.as===1?'human':'admin';
        if(body.as!==undefined&&body.as!==0&&body.as!==1)throw fail(400,'invalid_review_fields');
        if(process.env.ADMIN_DEBUG_ROUTES){console.error('DEBUG review actor',route,actor,JSON.stringify(body));}
        if(route==='/review/claim'){
          const fields=['task_id','attempt_id','review_id','as'];
          if(Object.keys(body).some(k=>!fields.includes(k)))throw fail(400,'invalid_review_fields');
          if(actor==='human'){
            const result=await call('/human/review/claim',{task_id:body.task_id,attempt_id:body.attempt_id,...(body.review_id?{review_id:body.review_id}:{}),decided_by:operator});
            json(res,200,result);return true;
          }
          const who=await asAdmin();
          const result=await call('/review/claim',{task_id:body.task_id,attempt_id:body.attempt_id,...(body.review_id?{review_id:body.review_id}:{}),reviewer_harness_id:who},admin.token);
          json(res,200,result);return true;
        }
        const fields=['task_id','attempt_id','review_id','verdict','reviewed_commit','review_revision','findings','as'];
        if(Object.keys(body).some(k=>!fields.includes(k))||typeof body.review_id!=='string'||typeof body.verdict!=='string'||typeof body.reviewed_commit!=='string')throw fail(400,'invalid_review_fields');
        if(!Array.isArray(body.findings||[]))throw fail(400,'invalid_review_fields');
        const payload={task_id:body.task_id,attempt_id:body.attempt_id,review_id:body.review_id,
          verdict:body.verdict,reviewed_commit:body.reviewed_commit,
          review_revision:body.review_revision??1,findings:body.findings||[]};
        const configuredAdmin=await asAdmin();
        const result=actor==='human'
          ?await call('/human/review/submit',{...payload,decided_by:operator})
          :await call('/review/submit',{...payload,reviewer_harness_id:configuredAdmin},admin.token);        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/admin/refine'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>40000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(process.env.ADMIN_DEBUG_ROUTES){console.error('DEBUG refine body',raw.slice(0,200));}
        const fields=['requirement','max_tasks','answers'];
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k))||
          typeof body.requirement!=='string'||!body.requirement.trim()||body.requirement.length>4000)throw fail(400,'invalid_refine_fields');
        if(body.max_tasks!==undefined&&(!Number.isInteger(body.max_tasks)||body.max_tasks<1||body.max_tasks>8))throw fail(400,'invalid_refine_fields');
        if(body.answers!==undefined&&(!Array.isArray(body.answers)||body.answers.length>8||body.answers.some(a=>typeof a!=='string')))throw fail(400,'invalid_refine_fields');
        const result=await call('/adapter/admin/refine',{group_id:groupId,requirement:body.requirement,
          max_tasks:body.max_tasks??3,answers:body.answers||[]},config.adminTokenFile);
        json(res,200,result);return true;
      }
      if(req.method==='POST'&&route==='/admin/dispatch'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        const fields=['request_id','title','goal','harness_id','exclusive_paths','acceptance'];
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k))||fields.some(k=>!(k in body)))throw fail(400,'invalid_fields');
        const result=await call('/groups/'+encodeURIComponent(groupId)+'/dispatch',{...body,decided_by:await asAdmin()});
        const task=await call('/tasks/'+encodeURIComponent(result.task_id));
        if(task.group_id!==groupId)throw fail(502,'task_scope_mismatch');
        json(res,200,{...result,task:safeTask(task)});return true;
      }
      // 候选经验、人类确认和注入审计：复用操作人凭据，并按任务所属群隔离。
      if(req.method==='GET'&&route==='/experience-injection'){
        json(res,200,await call('/experience-injection'));return true;
      }
      if(req.method==='POST'&&route==='/experience-injection'){
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='enabled')||typeof body.enabled!=='boolean')throw fail(400,'invalid_experience_switch');
        const answer=await callRaw('/experience-injection','POST',{enabled:body.enabled,decided_by:operator});
        json(res,answer.status,answer.data);return true;
      }
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/experiences$/.test(route)){
        const id=route.split('/')[2],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        json(res,200,await call('/tasks/'+id+'/experiences'));return true;
      }
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/experience-injections$/.test(route)){
        const id=route.split('/')[2],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        json(res,200,await call('/tasks/'+id+'/experience-injections'));return true;
      }
      if(req.method==='POST'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/experiences\/exp-[a-f0-9]{24}\/decision$/.test(route)){
        const id=route.split('/')[2],experienceId=route.split('/')[4],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>20000)throw fail(413,'body_too_large');}
        let body;try{body=JSON.parse(raw);}catch{throw fail(400,'invalid_json');}
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>k!=='action')||!['confirm','ignore','revoke'].includes(body.action))throw fail(400,'invalid_experience_decision');
        const answer=await callRaw('/tasks/'+id+'/experiences/'+experienceId+'/decision','POST',{action:body.action,decided_by:operator});
        json(res,answer.status,answer.data);return true;
      }
      // 任务 id 的形状**不由这条网关决定**：平台的派单允许任意 id（`plan-create --task T-1`、
      // 开工时生成的 `FD-<hex>`、演示用的 `FLOW-1101-2` 都合法）。这里以前写死成
      // `FD-[a-f0-9]{16}`，后果是别的形状一律 404 —— 界面点开一条活看到的是
      // 「动作记录 暂无记录」「没有 CLI 原话」，像那条活什么都没发生过（2026-11-01
      // 完整流程自检实测）。认形状没有收益：越权由下面的 `task.group_id` 比对来挡，
      // 这里只需要挡掉明显不是 id 的东西（斜杠、空白、控制字符、超长）。
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(route)){
        const id=route.split('/').at(-1),task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        // 改动与事件是**锦上添花**：平台那边算不出 diff（提交不在正式仓库里、
        // 正式仓库路径不对）时，它会回 500 —— 那是"没有改动"，不是"这条活
        // 坏了"。所以这两样各自失败就各自空着，不能把整条详情一起带崩
        // （那会让人以为这条活坏了，其实只是看不到 diff）。
        const diff=await call('/tasks/'+id+'/diff?include_patch=true').catch(()=>null);
        const events=await call('/tasks/'+id+'/events?limit=200').catch(()=>({events:[]}));
        // 规格（工单/验收/路径）一起给：办公室要让人**看着工单**做决定。
        // 工单里可能夹着平台追加的**现场报告**（一坨机器 JSON）—— 拆开，
        // 人看的是工单，机器那部分单独摆（见 splitHandoff）；里面的失败原因
        // 顺手翻成人话（见 humanizeHandoff）。
        const spec=await humanizeHandoff(splitHandoff(task.spec||{}));
        // 人在这一版上留过的决定（目前是「确认放行」那一条留痕）。同样是**锦上添花**：
        // 读不到就空着，不能因为一条审计痕迹把整条任务详情带崩。
        const decisions=await call('/tasks/'+id+'/decisions').catch(()=>({decisions:[]}));
        // 验收摘要（只读展示）：详情与列表用同一个 acceptanceView，字段不会两处不一致。
        const acceptanceRaw=task.acceptance_state
          ?await call('/tasks/'+id+'/acceptance').catch(()=>null)
          :null;
        json(res,200,{task:{...safeTask(task,acceptanceView(task,acceptanceRaw)),...(task.spec?{spec}:{})},diff,events,decisions});return true;
      }
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/output$/.test(route)){
        // The harness CLI's own output, as it streams. Read-only, and scoped to
        // this group exactly like the task route above.
        const id=route.split('/')[2],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        const attemptParam=url.searchParams.get('attempt_id')||'';
        const output=await call('/tasks/'+id+'/output'+(attemptParam?'?attempt_id='+encodeURIComponent(attemptParam):''));
        json(res,200,{output:output.output||null});return true;
      }
      // 任务的**证据面**：审核记录与取证报告。
      //
      // 这两份后端一直有（`/tasks/{id}/reviews`、`/tasks/{id}/forensics`），但界面只显示
      // "审核状态"，看不到谁在什么时候说了什么；取证更是完全没上屏。所以补这两条只读路由，
      // 让"这条活为什么被卡住"能从证据上回答，而不是靠猜。
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/acceptance$/.test(route)){
        const id=route.split('/')[2],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        // **完整**验收内容：平台原样返回（最多 10 条回执），供页面「已截断，完整内容看接口」时查看。
        // 列表/详情里的 acceptance_* 是截断过的摘要；这里是原样，不截断。
        const acceptance=await call('/tasks/'+id+'/acceptance');
        json(res,200,acceptance);return true;
      }
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/reviews$/.test(route)){
        const id=route.split('/')[2],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        const reviews=await call('/tasks/'+id+'/reviews');
        json(res,200,reviews);return true;
      }
      if(req.method==='GET'&&/^\/tasks\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/forensics$/.test(route)){
        const id=route.split('/')[2],task=await call('/tasks/'+id);
        if(task.group_id!==groupId)throw fail(404,'task_not_in_group');
        const forensics=await call('/tasks/'+id+'/forensics');
        json(res,200,forensics);return true;
      }
      // 注意：这里**没有**人类的派单路由。
      //
      // 办公室是观察面：派单是管理员 Harness 的动作（`/admin/dispatch`，用管理员
      // 凭据）。曾经存在过一条以人类身份（operator）调用平台派单接口的路由，它没
      // 有任何前端调用者，却是"一个目标 × 9 个窗口"那批历史任务的来源——每个
      // harness 都收到一模一样的"做一个游戏"。按"不得恢复人工派单"，这条写入
      // 面已经撤掉：现在只有管理员能派单，而且派的是**细化之后**的子任务。
      throw fail(404,'formal_route_not_allowed');
    }catch(error){json(res,error.status||503,{error:error.status?error.message:error.code||'formal_gateway_unavailable',...(error.status?{}:{detail:String(error.message||error)})});return true;}
  }
  // 「让这个窗口能干活」：发凭据 + 起它自己的 worker。
  //
  // 只给**平台上已经注册**的窗口开：先问注册表，注册表里没有就是 404 —— 浏览器
  // 给什么 id 都不能让本机去跑一个没登记的东西。
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  // 转接信箱的位置：默认 <repo>/relay。换目录时用 OFFICE_RELAY_ROOT 指过去 ——
  // 必须和 relay worker 的 `--root` 指同一个地方，否则界面读的是另一份信箱
  // （会显示"没有线程"，而信其实在别处）。
  const relayRoot = process.env.OFFICE_RELAY_ROOT
    ? path.resolve(process.env.OFFICE_RELAY_ROOT)
    : path.join(repoRoot, 'relay');
  const provisioner=createWindowProvisioner({
    repoRoot,
    python:config.pythonPath,
    canonicalRepo:config.canonicalRepo,
    worktreeRoot:config.worktreeRoot,
    // 默认落在启动时绑的那个群；真正起 worker 时由请求带上来的群覆盖（见 provisionRoute）。
    group:config.group,
    upstream:config.upstream,
    tokenFile:config.tokenFile,
  });
  // 管理员 worker：一个 worker 一次只服务一个群，所以**每个项目群**都得有自己的那一个。
  // 目标交到哪个群，就得先让管理员在这个群里就位（见 admin-worker-provisioner.mjs
  // 顶上那段为什么）。
  const adminProvisioner=createAdminWorkerProvisioner({
    repoRoot,
    python:config.pythonPath,
    dataDir:path.join(repoRoot,'data'),
    upstream:config.upstream,
  });
  // 平台助手 worker：同样一进程一个群。只在一个群里起过助手时，新项目的助手
  // 面板问了也没人答；把问题交出去之前先让这个群的助手就位并锚定。
  const assistantProvisioner=createAssistantWorkerProvisioner({
    repoRoot,
    python:config.pythonPath,
    dataDir:path.join(repoRoot,'data'),
    upstream:config.upstream,
  });
  // 内置终端：只在人点开时起一个本机 shell（见 docs/notes/terminal-design.md）。
  // 它不给 harness 开，也不代跑任何清单里的命令 —— 命令要么人点按钮、要么人自己敲。
  const terminal = createTerminalSessions({
    repoRoot,
    dataDir: path.join(repoRoot, 'data'),
  });
  async function provisionRoute(harnessId,res,targetGroup){
    const registered=await call('/harnesses');
    const listed=(registered.harnesses||[]).map(item=>String(item.harness_id||''));
    if(!listed.includes(harnessId))throw fail(404,'harness_not_registered');
    try{
      // 拉起 worker 时服务**这个请求所在的群**（界面上切到哪个项目就是哪个）。
    // 没带头就是启动时那个 —— 老行为不变。
    const result=await provisioner.provision(harnessId,{group:targetGroup});
      json(res,200,result);return true;
    }catch(error){
      throw fail(error.status||503,error.message||'window_provision_failed');
    }
  }
  // ---------------------------------------------------------------- 内置终端
  //
  // 走 websocket，所以它不在 handle() 里：vite 的 http server 会先到 upgrade 事件。
  // 三重门（与 HTTP 那一侧同一套口径）：只认 loopback、Origin 必须是本站、票据一次性。
  const terminalServer = new WebSocketServer({ noServer: true });

  function refuseSocket(socket, status, code) {
    try {
      socket.write(`HTTP/1.1 ${status} ${code}\r\nConnection: close\r\n\r\n`);
    } catch {
      // 对端已经走了。
    }
    try { socket.destroy(); } catch {}
  }

  function sendJson(ws, payload) {
    if (ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(payload)); return true; } catch { return false; }
  }

  function attachSession(ws, cols, rows) {
    const opened = terminal.openSession({ cols, rows });
    if (!opened.ok) {
      sendJson(ws, { type: 'exit', reason: opened.reason, message: opened.message });
      try { ws.close(); } catch {}
      return;
    }
    const session = opened.session;
    sendJson(ws, {
      type: 'ready',
      session_id: session.id,
      shell: opened.shell,
      log: path.relative(repoRoot, opened.logPath),
      max_sessions: 2,
    });
    session.term.onData((data) => sendJson(ws, { type: 'data', data }));
    session.term.onExit(({ exitCode }) => {
      terminal.close(session.id, 'exit');
      sendJson(ws, { type: 'exit', code: exitCode, reason: 'exit' });
      try { ws.close(); } catch {}
    });
    ws.on('message', (raw) => {
      let message = null;
      try { message = JSON.parse(String(raw)); } catch { return; }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'input' && typeof message.data === 'string') {
        terminal.write(session.id, message.data.slice(0, 4096));
        return;
      }
      if (message.type === 'resize') {
        terminal.resize(session.id, message.cols, message.rows);
        return;
      }
      if (message.type === 'close') {
        terminal.close(session.id, 'closed');
        sendJson(ws, { type: 'exit', reason: 'closed' });
        try { ws.close(); } catch {}
      }
    });
    ws.on('close', () => terminal.close(session.id, 'closed'));
    // 空闲回收：终端是救急用的，占着不放会一直挂一个 shell。
    const sweeper = setInterval(() => {
      terminal.sweepIdle();
      if (!terminal._sessions.has(session.id)) {
        sendJson(ws, { type: 'exit', reason: 'idle', message: 'terminal closed after being idle' });
        try { ws.close(); } catch {}
        clearInterval(sweeper);
      }
    }, 30000);
    if (typeof sweeper.unref === 'function') sweeper.unref();
    ws.on('close', () => clearInterval(sweeper));
  }

  /** @returns {boolean} 这条 upgrade 请求是不是我们的（不是就交回给 vite 自己的 HMR）。 */
  function handleUpgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return false; }
    if (url.pathname !== PREFIX + '/terminal') return false;
    const remote = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      refuseSocket(socket, 403, 'loopback_only');
      return true;
    }
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host || ''}`) {
      refuseSocket(socket, 403, 'invalid_origin');
      return true;
    }
    if (!terminal.consumeTicket(url.searchParams.get('ticket') || '')) {
      refuseSocket(socket, 403, 'invalid_ticket');
      return true;
    }
    const cols = Number(url.searchParams.get('cols')) || 100;
    const rows = Number(url.searchParams.get('rows')) || 30;
    terminalServer.handleUpgrade(req, socket, head, (ws) => attachSession(ws, cols, rows));
    return true;
  }

  return {handle, handleUpgrade};
}

export function formalGatewayPlugin(config){
  const configure=server=>{
    const gateway=createFormalGateway(config);
    server.middlewares.use((req,res,next)=>void gateway.handle(req,res).then(handled=>{if(!handled)next();}));
    // 内置终端是 websocket，走的是 http server 的 upgrade 事件（不是中间件）。
    // 认不出来的路径一律交回去，vite 自己的 HMR 还要用同一台服务器。
    if(server.httpServer)server.httpServer.on('upgrade',(req,socket,head)=>{
      try{ if(gateway.handleUpgrade(req,socket,head))return; }
      catch(error){
        try{socket.write('HTTP/1.1 500 terminal_failed\r\nConnection: close\r\n\r\n');socket.destroy();}catch{}
      }
      // vite 的 HMR 自己会处理剩下的 upgrade；这里不碰。
    });
  };
  return {name:'local-formal-dispatch',configureServer:configure,configurePreviewServer:configure};
}
