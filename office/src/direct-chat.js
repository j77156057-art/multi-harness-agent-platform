// \u4e0e\u7ba1\u7406\u5458\u7684\u79c1\u804a\u7a97\u53e3\uff08\u72ec\u7acb\u9875\u9762\uff09\u3002
//
// \u5e73\u53f0\u53ea\u6709\u7fa4\u6d88\u606f\u4e00\u79cd\uff0c\u4f46\u5b83\u53ef\u4ee5\u5e26 `direct` \u7b7e\u540d\uff08R10 \u00a719\uff09\uff1a
// \u8fd9\u6837\u7684\u6d88\u606f\u53ea\u6709\u53d1\u9001\u65b9\u4e0e\u6536\u4ef6\u65b9\u770b\u5f97\u5230\uff0c\u5176\u4ed6\u6210\u5458\u8bfb\u4e0d\u5230\u3002
// \u8fd9\u4e2a\u9875\u9762\u5c55\u793a\u7684\u5c31\u662f\u8fd9\u7c7b\u6d88\u606f\uff1b\u53d1\u51fa\u53bb\u4e5f\u5e26 direct\uff0c\u6240\u4ee5\u5b83\u4e0d\u4f1a\u6cc4\u5230\u7fa4\u91cc\u3002
import './direct-chat.css';
// 视觉覆盖层：必须排在页面自己的 css **之后**（同权重、后加载者胜），
// 否则 direct-chat.css 顶部那两段 `:root` 会反压主题层的令牌。
import './moyu-theme.css?page';
import { escapeHtml } from './html-escape.js';
import { formalJson } from './formal-api.js';
import { fetchMessagesSince } from './message-pages.js';

const DIRECT_REF = 'direct';
const $ = (selector) => document.querySelector(selector);

const api = (route, body_) =>
  formalJson(`/api/formal${route}`, body_ ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Office-Formal': '1' },
    body: JSON.stringify(body_),
  } : {});

const state = { status: null, messages: [], messagesLoaded: false, messagesCursor: 0, error: null, sending: false };

/** \u7ba1\u7406\u5458\u7a97\u53e3\uff08\u5e73\u53f0\u914d\u7f6e\u7684\u90a3\u4e2a\uff09\u3002 */
function adminId() {
  return state.status?.admin?.identity || null;
}

function adminName() {
  const id = adminId();
  if (!id) return null;
  const hit = (state.status?.harnesses || []).find((item) => item.harness_id === id);
  return (hit && hit.name) || id;
}

/** \u53ea\u770b\u5b9a\u5411\u6d88\u606f\uff1a\u5e26 direct \u7b7e\u540d\u7684\u90a3\u4e9b\u3002 */
function directMessages() {
  const id = adminId();
  return state.messages
    .filter((message) => {
      const refs = Array.isArray(message.refs) ? message.refs : [];
      if (!refs.includes(DIRECT_REF)) return false;
      // 只看**与管理员之间**的那条线。这个页面写的是「与管理员的私聊」：
      // 别的定向线（平台助手的回答）也带 direct 签名，不按收件人挑就会混进来
      // （2026-10-29 实测：助手的回答出现在这个页面上）。
      const recipients = Array.isArray(message.recipients)
        ? message.recipients.map((item) => String(item || ''))
        : [];
      return recipients.includes(id) || String(message.sender_id || '') === id;
    })
    .sort((a, b) => Number(a.created_seq || 0) - Number(b.created_seq || 0));
}

function render() {
  const root = $('#directApp');
  // 每次重画都换掉整个 shell，所以先把「用户正在写什么、读到哪儿」留住：
  // 管理员的回话要过一次模型，比打字慢，不能一刷新就把草稿吞掉，也不能把
  // 正在往回翻的人拽回底部。
  const previousInput = $('#directInput');
  const draft = previousInput ? previousInput.value : '';
  const wasTyping = previousInput !== null && previousInput === document.activeElement;
  const previousList = $('#directList');
  const previousTop = previousList ? previousList.scrollTop : 0;
  const followTail = previousList
    ? previousList.scrollHeight - previousList.scrollTop - previousList.clientHeight < 24
    : true;
  const id = adminId();
  const name = adminName();
  const thread = directMessages();
  // 最后一条是我自己发的、还没人回 → 说一句「在等」。管理员回话要过一次模型（慢），
  // 不说的话，主人只看到自己那条消息挂着，会以为消息丢了。
  const waitingForReply = Boolean(thread.length) && thread[thread.length - 1].sender_type === 'human';
  root.innerHTML = `
    <div class="direct-shell">
      <header class="direct-head">
        <p class="direct-kicker">DIRECT CORRESPONDENCE / 定向通信</p>
        <h1>${name ? `与 ${escapeHtml(name)} 的私聊` : '私聊'}</h1>
        <p class="direct-recipient">${id ? `收件人：<b>${escapeHtml(id)}</b>` : '平台还没有配置管理员窗口。'}</p>
        <p class="direct-note">这是<b>定向消息</b>：仅您与管理员可见，其他成员无法读取（平台按收件人过滤）。管理员的回复同样以定向消息发送。</p>
      </header>
      <div class="direct-list" id="directList">
        ${
          thread.length
            ? thread
                .map((message) => {
                  const mine = message.sender_type === 'human';
                  const who = mine ? '你' : message.sender_id || '平台';
                  const at = String(message.created_at || '').replace('T', ' ').slice(5, 16);
                  return `<article class="direct-msg ${mine ? 'is-mine' : 'is-admin'}">
                    <header class="direct-meta"><b>${escapeHtml(who)}</b><time>${escapeHtml(at)}</time></header>
                    <p>${escapeHtml(message.body || '')}</p>
                  </article>`;
                })
                .join('')
            : `<p class="direct-empty">${state.error ? '暂时无法确认对话记录；读取恢复前不会把失败当成空对话。' : '暂无对话记录。发送的消息仅您与管理员可见。'}</p>`
        }
      </div>
      ${waitingForReply ? '<p class="direct-waiting">消息已送达，正在等待管理员回复。管理员可能正在处理其他任务，回复需经过一次模型调用，存在一定延迟。</p>' : ''}
      ${state.error ? `<p class="direct-error" role="alert"><span>${escapeHtml(state.error)}</span><button type="button" id="directRetry">重试</button></p>` : ''}
      <form class="direct-form" id="directForm">
        <input type="text" id="directInput" placeholder="向管理员发送消息（仅双方可见）" aria-label="私聊消息" />
        <button type="submit" ${id && !state.sending ? '' : 'disabled'}>${state.sending ? '发送中…' : '发送'}</button>
      </form>
    </div>`;

  const list = $('#directList');
  if (list) list.scrollTop = followTail ? list.scrollHeight : previousTop;
  const input = $('#directInput');
  if (input) {
    input.value = draft;
    if (wasTyping) input.focus();
  }

  $('#directRetry')?.addEventListener('click', () => void refresh());
  $('#directForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    // 按钮禁用之外再挡一次：Enter 连发也不能叠出两条相同消息。
    if (state.sending) return;
    const input = $('#directInput');
    const body = String(input.value || '').trim();
    if (!body || !id) return;
    state.sending = true;
    render();
    try {
      await api('/messages', { body, mentions: [id], refs: [DIRECT_REF], direct: true });
      state.sending = false;
      state.error = null;
      const sentInput = $('#directInput');
      if (sentInput) sentInput.value = '';
      await refresh();
    } catch (error) {
      // 不清输入框：render 会保留当前草稿，失败之后可以原样重试。
      state.sending = false;
      state.error = `发送失败：${String(error.message || error)}`;
      render();
    }
  });
}

async function refresh() {
  const since = state.messagesLoaded ? Math.max(0, Number(state.messagesCursor) || 0) : 0;
  const [statusResult, messagesResult] = await Promise.allSettled([
    api('/status'),
    fetchMessagesSince(
      (start, limit) => api(`/messages?since_seq=${start}&limit=${limit}`),
      { sinceSeq: since },
    ),
  ]);
  const errors = [];
  if (statusResult.status === 'fulfilled') state.status = statusResult.value;
  else errors.push(`窗口状态读取失败：${statusResult.reason?.message || statusResult.reason}`);
  if (messagesResult.status === 'fulfilled') {
    const page = messagesResult.value;
    const incoming = Array.isArray(page.messages) ? page.messages : [];
    if (state.messagesLoaded && since > 0) {
      // 旧测试替身可能忽略 since_seq 返回全量：只收 created_seq 更新的那一条。
      const byId = new Map();
      for (const message of state.messages) {
        const key = String((message && (message.message_id || `seq:${message.created_seq}`)) || '');
        if (key) byId.set(key, message);
      }
      for (const message of incoming) {
        const seq = Number((message && message.created_seq) || 0);
        if (seq && seq <= since) continue;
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
      Number(page.nextSeq) || 0,
      ...state.messages.map((message) => Number((message && message.created_seq) || 0)),
    );
    state.messagesLoaded = true;
  } else {
    errors.push(`消息读取失败：${messagesResult.reason?.message || messagesResult.reason}`);
  }
  // 只有对应请求成功才更新该域；失败时保留最后成功数据，并把原因明确摆出。
  state.error = errors.join('；');
  render();
}

void refresh();
// 私聊窗口每 15 秒刷新一次；页面在后台时不刷，回到前台立刻补一轮。
setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
