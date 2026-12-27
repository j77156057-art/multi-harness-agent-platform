// 替人在本机开一个 Harness 窗口 —— 就是把 start-formal.ps1 给某一个窗口做的那三件
// 事按需做一遍：发一份平台凭据、把凭据写到 data/<窗口>.key、起一个它自己的 worker。
//
// 多项目支持（2026-12-16 起）：一个窗口可以**同时**服务多个群 —— 每个群一个独立
// worker 进程（`--harness-id X --group G`）。worker 的状态全按群隔离（账本按
// (群, 窗口)、任务按群领取、工作树按 attempt），所以多个进程共用同一份凭据不会
// 抢活；以前"看到别的群在跑就 409"的做法让多项目里同一个窗口只能选一个项目干活。
// 现在按 (窗口, 群) 幂等：同一个群已经在跑就不重复起，别的群没有就再起一个。
//
// 三条纪律：
//   1. **只认平台上已经注册的窗口**：id 形状先校验，再问平台注没注册。浏览器给什么
//      都不能让这里执行任意命令（参数全由服务端拼，人只给一个 harness_id）。
//   2. **幂等**：同一个 (窗口, 群) 已经有活着的 worker 就不再起第二个；不同群各起
//      各的（进程数 = 这个窗口参与的项目数）。
//   3. **失败要说清**：发凭据失败、写文件失败、进程没起来，都原样报出来，不假装成功。
import {execFile, spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {createKeyedLock, probeFoundNothing} from './provision-lock.mjs';

const execFileAsync = promisify(execFile);
const PROBE_FAILED = '无法确认已有 worker 是否在运行（进程探测失败），未启动新 worker；请稍后重试';

// 一个窗口 id：与平台注册表同一种形状，且不许带路径分隔符。
const WINDOW_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const fail = (status, code) => Object.assign(new Error(code), {status, code});

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 从进程列表（每行 `pid commandLine`）里挑出属于这个窗口的 worker。
 *
 * 必须**精确匹配** `--harness-id <id>`：老的 `-like '*--harness-id codex-1*'`
 * 会把 `codex-10` 的 worker 也算到 `codex-1` 头上。返回 [{pid, group}]；
 * 同一个窗口可以在多个群各有一个 worker。
 */
export function parseWorkerProcesses(output, harnessId) {
  const flag = new RegExp(`--harness-id(?:\\s+|=)"?${escapeRegex(harnessId)}"?(?=\\s|$)`);
  const workers = [];
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const head = /^(\d+)\s+(.*)$/.exec(line);
    const pid = head ? Number(head[1]) : null;
    const command = head ? head[2] : line;
    if (!flag.test(command)) continue;
    const groupMatch = /--group(?:\s+|=)"?([^\s"']+)"?/.exec(command);
    workers.push({pid, group: groupMatch ? groupMatch[1] : ''});
  }
  return workers;
}

export function createWindowProvisioner({
  repoRoot,
  python,
  dataDir,
  canonicalRepo,
  worktreeRoot,
  group,
  upstream,
  tokenFile,
  // 测试注入：不碰真进程。生产不传。
  _deps = {},
}) {
  const root = path.resolve(repoRoot);
  const pythonExe = python || path.join(root, '.venv', 'Scripts', 'python.exe');
  const data = path.resolve(dataDir || path.join(root, 'data'));
  const repo = path.resolve(canonicalRepo || path.join(root, 'canonical.git'));
  const worktrees = path.resolve(worktreeRoot || path.join(root, 'wt'));
  // 办公室里这一轮起了哪些（key = `${harnessId}@${group}`，pid 留着方便停）。
  // 跨重启不保留：进程活不活由探测命令行判断，这个表只用来"停我自己起的"。
  const started = new Map();
  const withKeyLock = createKeyedLock();
  const killProcess = _deps.kill || ((pid) => process.kill(pid));

  const keyFileFor = (harnessId) => path.join(data, `${harnessId}.key`);

  function readKey(harnessId) {
    try {
      const text = fs.readFileSync(keyFileFor(harnessId), 'utf8').trim();
      return /^apt_[a-f0-9]{64}$/.test(text) ? text : '';
    } catch {
      return '';
    }
  }

  /// 这个窗口现在有哪些活着的 worker、各自服务哪个群。
  ///
  /// **直接看进程**，不看平台心跳：心跳 5 分钟才写一次，拿它判"还活着"会漏，
  /// 漏了就会给同一个群起第二个 worker —— 两个 worker 抢一条活，比没有更糟。
  /// 判据是命令行里的 `--harness-id <这个窗口>`（精确匹配）与 `--group <群>`。
  async function probeWorkers(harnessId) {
    if (_deps.probeWorkers) {
      try {
        return await _deps.probeWorkers(harnessId);
      } catch {
        throw fail(503, PROBE_FAILED);
      }
    }
    if (process.platform !== 'win32') {
      try {
        const {stdout} = await execFileAsync('pgrep', ['-af', '--', '--harness-id'], {
          timeout: 5000,
        });
        return parseWorkerProcesses(stdout, harnessId);
      } catch (error) {
        // Only exit code 1 (no matching process) is a safe empty answer. A
        // timeout/permission/missing-pgrep failure must not become a second worker.
        if (probeFoundNothing(error)) return [];
        throw fail(503, PROBE_FAILED);
      }
    }
    const script =
      "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*--harness-id*' } | " +
      'ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }';
    try {
      const {stdout} = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {timeout: 20000, windowsHide: true},
      );
      return parseWorkerProcesses(stdout, harnessId);
    } catch {
      // "Could not ask" is not "no worker is running". Starting another one on
      // a guess gives two workers the same queue; fail closed and let the caller
      // retry when the process table is readable again.
      throw fail(503, PROBE_FAILED);
    }
  }

  async function issueCredential(harnessId) {
    // 现成的入口：`python -m app.auth issue`。明文只打印这一次。
    let stdout;
    try {
      ({stdout} = await execFileAsync(
        pythonExe,
        ['-m', 'app.auth', 'issue', '--type', 'harness', '--id', harnessId, '--label', '办公室新增', '--rotate'],
        {cwd: path.join(root, 'backend'), timeout: 60000, windowsHide: true},
      ));
    } catch (error) {
      const detail = String(error?.stderr || error?.message || error).trim().slice(0, 400);
      throw fail(503, `签发凭据失败：${detail}`);
    }
    let payload;
    try {
      payload = JSON.parse(String(stdout).trim().split('\n').pop());
    } catch {
      throw fail(503, '签发凭据的返回读不懂（不是 JSON）');
    }
    const token = payload?.issued?.token;
    if (typeof token !== 'string' || !/^apt_[a-f0-9]{64}$/.test(token)) {
      throw fail(503, `签发凭据被拒：${payload?.refused || '没有拿到明文'}`);
    }
    fs.mkdirSync(data, {recursive: true});
    // 只给本人读：这是平台凭据，落在本机磁盘上。
    fs.writeFileSync(keyFileFor(harnessId), `${token}\n`, {mode: 0o600});
    return keyFileFor(harnessId);
  }

  function spawnWorker(harnessId, targetGroup) {
    if (_deps.spawnWorker) return _deps.spawnWorker(harnessId, targetGroup);
    const args = [
      '-m', 'app.adapter.formal_worker',
      '--url', upstream,
      '--group', targetGroup,
      '--canonical-repo', repo,
      '--worktree-root', worktrees,
      '--harness-id', harnessId,
      '--token-file', keyFileFor(harnessId),
    ];
    const child = spawn(pythonExe, args, {
      cwd: path.join(root, 'backend'),
      // 平台在 enforce 下才认证；worker 自己会拒绝在 off 下跑（先说清，别让它起来又死）。
      env: {...process.env, AP_AUTH_MODE: 'enforce'},
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    if (!child.pid) throw fail(503, 'worker 没能启动（没有 pid）');
    return child.pid;
  }

  return {
    /**
     * 让这个窗口在为这个群干活：没凭据就发、这个群没 worker 就起一个。
     *
     * 同一个窗口已经在别的群跑着**不是错误**：那是另一个项目的 worker，各领
     * 各群的活；这里只补上本次请求所在群的那一个。
     */
    async provision(harnessId, {group: targetGroup} = {}) {
      const id = String(harnessId || '');
      if (!WINDOW_ID.test(id)) throw fail(400, 'invalid_harness_id');
      const wanted = String(targetGroup || group || '');
      if (!wanted) throw fail(400, 'invalid_group');
      // Probe + spawn is one critical section per (window, group). Without it
      // two concurrent clicks both see "no worker" and both spawn one.
      return withKeyLock(`${id}@${wanted}`, async () => {
        const existing = await probeWorkers(id);
        const same = existing.find((item) => item.group === wanted);
        if (same) {
          return {
            harness_id: id,
            started: false,
            group: wanted,
            pid: same.pid || undefined,
            reason: '这个窗口在这个群已经有一个 worker 在跑',
          };
        }
        const notes = [];
        const otherGroups = existing.map((item) => item.group).filter(Boolean);
        if (otherGroups.length) {
          notes.push(`这个窗口还在为 ${otherGroups.join('、')} 干活；每个群各有一个 worker`);
        }
        let credential = 'reused';
        if (!readKey(id)) {
          await issueCredential(id);
          credential = 'issued';
          notes.push('已签发平台凭据');
        }
        let pid;
        try {
          pid = spawnWorker(id, wanted);
        } catch (error) {
          throw fail(503, `${notes.join('；')}${notes.length ? '；' : ''}${error.message}`);
        }
        started.set(`${id}@${wanted}`, pid);
        notes.push(`已为这个群启动 worker（pid ${pid}）`);
        return {
          harness_id: id,
          started: true,
          pid,
          group: wanted,
          credential,
          note: notes.join('；') + '。它接到活时平台会给它开自己的工作树。',
        };
      });
    },

    /**
     * 停掉这个窗口在**指定群**的 worker（不传 group 则停掉办公室为该窗口起的全部）。
     * 别人起的（比如 start-formal.ps1）不碰。
     */
    async stop(harnessId, {group: targetGroup} = {}) {
      const id = String(harnessId || '');
      if (!WINDOW_ID.test(id)) throw fail(400, 'invalid_harness_id');
      const prefix = `${id}@`;
      const keys = [...started.keys()].filter(
        (key) => key.startsWith(prefix) && (!targetGroup || key === `${id}@${targetGroup}`),
      );
      if (!keys.length) {
        const existing = await probeWorkers(id);
        const ours = [...started.keys()].filter((key) => key.startsWith(prefix));
        if (targetGroup && ours.length) {
          const otherGroups = ours.map((key) => key.slice(prefix.length));
          return {
            harness_id: id,
            stopped: false,
            reason: `这个窗口在别的群有办公室起的 worker（${otherGroups.join('、')}），这个群没有`,
          };
        }
        return {
          harness_id: id,
          stopped: false,
          reason: existing.length
            ? `这个窗口的 worker 不是办公室起的，不在这里停（它还在跑：${existing
                .map((item) => item.group || '未知群')
                .join('、')}）`
            : '这个窗口现在没有 worker 在跑',
        };
      }
      const pids = [];
      const failed = [];
      for (const key of keys) {
        const pid = started.get(key);
        try {
          killProcess(pid);
          pids.push(pid);
        } catch (error) {
          failed.push(`${pid}（${error.code || 'error'}）`);
        }
        started.delete(key);
      }
      if (!pids.length) {
        return {harness_id: id, stopped: false, reason: `停不掉（${failed.join('、')}）`};
      }
      return {
        harness_id: id,
        stopped: true,
        pid: pids[0],
        pids,
        ...(targetGroup ? {group: targetGroup} : {}),
      };
    },
  };
}
