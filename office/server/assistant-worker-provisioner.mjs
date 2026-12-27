// 为**当前项目群**就位一个平台助手 worker（office-assistant）。
//
// 为什么需要：助手 worker 启动后首轮只"锚定最新消息、不重放历史"（和 admin worker
// 同一条纪律）。多项目里默认启动脚本只在启动时的那个群起了助手；新项目的群没有
// worker，人在助手面板问一句，消息落群没人答。这里在把问题交给平台之前，先确保
// 这个群有自己的助手 worker 并锚定过，再发消息 —— 否则问题会被当成历史跳过。
//
// 和窗口 worker 一样：每个群一个进程（`--assistant-id office-assistant --group G`），
// 状态文件按群分开（见 backend/app/assistant/worker.py），共用同一份凭据。
import {execFile, spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {createKeyedLock, probeFoundNothing} from './provision-lock.mjs';

const execFileAsync = promisify(execFile);
const PROBE_FAILED = '无法确认助手 worker 是否在运行（进程探测失败），请稍后重试';

const ASSISTANT_ID = 'office-assistant';
const GROUP_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function createAssistantWorkerProvisioner({
  repoRoot,
  python,
  dataDir,
  upstream,
  _deps = {},
}) {
  const root = path.resolve(repoRoot);
  const pythonExe = python || path.join(root, '.venv', 'Scripts', 'python.exe');
  const data = path.resolve(dataDir || path.join(root, 'data'));
  const keyFile = path.join(data, `${ASSISTANT_ID}.key`);
  const stateFileFor = (group) =>
    path.join(data, 'assistant', `worker-state-${group}.json`);

  const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function parseAssistantProcesses(output, group) {
    const groupFlag = new RegExp(`--group(?:\\s+|=)"?${escapeRegex(group)}"?(?=\\s|$)`);
    const assistantFlag = new RegExp(`--assistant-id(?:\\s+|=)"?${escapeRegex(ASSISTANT_ID)}"?(?=\\s|$)`);
    return String(output || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && groupFlag.test(line) && assistantFlag.test(line)).length;
  }

  async function runningFor(group) {
    if (_deps.runningFor) return _deps.runningFor(group);
    if (process.platform !== 'win32') {
      try {
        const {stdout} = await execFileAsync('pgrep', ['-af', '--', '--assistant-id'], {
          timeout: 5000,
        });
        return parseAssistantProcesses(stdout, group) > 0;
      } catch (error) {
        if (probeFoundNothing(error)) return false;
        throw new Error(PROBE_FAILED);
      }
    }
    const script =
      "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*--assistant-id*' } | " +
      'ForEach-Object { $_.CommandLine }';
    try {
      const {stdout} = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {timeout: 20000, windowsHide: true},
      );
      return parseAssistantProcesses(stdout, group) > 0;
    } catch {
      throw new Error(PROBE_FAILED);
    }
  }

  function anchored(group) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFileFor(group), 'utf8'));
      return state && state.initialized === true;
    } catch {
      return false;
    }
  }

  function readKey() {
    try {
      const text = fs.readFileSync(keyFile, 'utf8').trim();
      return /^apt_[a-f0-9]{64}$/.test(text) ? text : '';
    } catch {
      return '';
    }
  }

  async function issueCredential() {
    const {stdout} = await execFileAsync(
      pythonExe,
      ['-m', 'app.auth', 'issue', '--type', 'harness', '--id', ASSISTANT_ID, '--label', '平台助手', '--rotate'],
      {cwd: path.join(root, 'backend'), timeout: 60000, windowsHide: true},
    );
    const payload = JSON.parse(String(stdout).trim().split('\n').pop());
    const token = payload?.issued?.token;
    if (typeof token !== 'string' || !/^apt_[a-f0-9]{64}$/.test(token)) {
      throw new Error(payload?.refused || '没有拿到明文');
    }
    fs.mkdirSync(data, {recursive: true});
    fs.writeFileSync(keyFile, `${token}\n`, {mode: 0o600});
  }

  function spawnAssistant(group) {
    if (_deps.spawnAssistant) return _deps.spawnAssistant(group);
    const child = spawn(
      pythonExe,
      [
        '-m',
        'app.assistant.worker',
        '--url',
        upstream,
        '--group',
        group,
        '--assistant-id',
        ASSISTANT_ID,
        '--token-file',
        keyFile,
      ],
      {
        cwd: path.join(root, 'backend'),
        env: {...process.env, AP_AUTH_MODE: 'enforce'},
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    if (!child.pid) throw new Error('助手 worker 没能启动（没有 pid）');
    return child.pid;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waits = () => _deps.waits ?? (process.env.NODE_ENV === 'test' ? 2 : 30);
  const isAnchored = (group) => (_deps.anchored ? _deps.anchored(group) : anchored(group));
  const withKeyLock = createKeyedLock();

  async function ensureLocked(wanted) {
    let running;
    try {
      running = await runningFor(wanted);
    } catch (error) {
      return {ready: false, started: false, reason: String(error?.message || error)};
    }
    if (running && isAnchored(wanted)) {
      return {ready: true, started: false, reason: '这个群的助手已经就位'};
    }
    let started = false;
    let pid = null;
    if (!running) {
      try {
        if (!readKey()) await issueCredential();
        pid = spawnAssistant(wanted);
        started = true;
      } catch (error) {
        return {ready: false, started: false, reason: String(error?.message || error)};
      }
    }
    for (let attempt = 0; attempt < waits(); attempt += 1) {
      await sleep(500);
      if (isAnchored(wanted)) {
        return {
          ready: true,
          started,
          pid,
          reason: started ? '已为这个群启动助手 worker' : '这个群的助手正在就位',
        };
      }
    }
    return {
      ready: false,
      started,
      pid,
      reason: started
        ? '助手 worker 已启动，但还没有锚定完成'
        : '这个群的助手 worker 在跑但还没锚定完成',
    };
  }

  return {
    /**
     * 确保这个群有一个已锚定的助手 worker。失败不抛异常 —— 返回 `{ready:false,
     * reason}`，调用方可以照旧把消息发出去（至少不比以前更差）。
     */
    async ensure({group}) {
      const wanted = String(group || '').trim();
      if (!GROUP_ID.test(wanted)) return {ready: false, started: false, reason: '群 id 不合法'};
      // Two questions for the same group must not both "see no worker" and
      // spawn one each. Different groups still run independently.
      return withKeyLock(wanted, () => ensureLocked(wanted));
    },
  };
}
