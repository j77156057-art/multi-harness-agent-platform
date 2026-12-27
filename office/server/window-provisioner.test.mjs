// 多项目 worker：同一个窗口按群各有一个 worker，不再因为别的群在跑就 409。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWindowProvisioner, parseWorkerProcesses } from './window-provisioner.mjs';

const TOKEN = 'apt_' + 'a'.repeat(64);

// 1) 精确解析：codex-1 不能把 codex-10 的 worker 算进来；多个群都读出来。
{
  const output = [
    `101 C:\\python.exe -m app.adapter.formal_worker --harness-id codex-1 --group G-A --token-file data/codex-1.key`,
    `202 C:\\python.exe -m app.adapter.formal_worker --harness-id codex-1 --group G-B --token-file data/codex-1.key`,
    `303 C:\\python.exe -m app.adapter.formal_worker --harness-id codex-10 --group G-A --token-file data/codex-10.key`,
  ].join('\n');
  assert.deepEqual(parseWorkerProcesses(output, 'codex-1'), [
    { pid: 101, group: 'G-A' },
    { pid: 202, group: 'G-B' },
  ]);
  assert.deepEqual(parseWorkerProcesses(output, 'codex-10'), [{ pid: 303, group: 'G-A' }]);
}

// 2) provision：同群幂等；别的群已在跑也能为新群再起一个；stop 只停本群。
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-provisioner-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'codex.key'), TOKEN);

  const workers = [];
  const spawned = [];
  const killed = [];
  let nextPid = 4000;
  const provisioner = createWindowProvisioner({
    repoRoot: root,
    python: process.execPath,
    dataDir,
    canonicalRepo: path.join(root, 'canonical.git'),
    worktreeRoot: path.join(root, 'wt'),
    group: 'G-A',
    upstream: 'http://127.0.0.1:8848',
    tokenFile: TOKEN,
    _deps: {
      probeWorkers: async () => workers.map((item) => ({ ...item })),
      spawnWorker: (harnessId, group) => {
        const pid = ++nextPid;
        workers.push({ pid, group });
        spawned.push(`${harnessId}@${group}`);
        return pid;
      },
      kill: (pid) => {
        killed.push(pid);
        const index = workers.findIndex((item) => item.pid === pid);
        if (index >= 0) workers.splice(index, 1);
      },
    },
  });

  const first = await provisioner.provision('codex', { group: 'G-A' });
  assert.equal(first.started, true);
  assert.equal(first.group, 'G-A');
  assert.deepEqual(spawned, ['codex@G-A']);

  const again = await provisioner.provision('codex', { group: 'G-A' });
  assert.equal(again.started, false, '同一个群已经有 worker 就不重复起');
  assert.equal(spawned.length, 1);

  const other = await provisioner.provision('codex', { group: 'G-B' });
  assert.equal(other.started, true, '另一个群没有 worker，应当再起一个（以前会 409）');
  assert.equal(other.group, 'G-B');
  assert.match(other.note, /G-A/);
  assert.deepEqual(spawned, ['codex@G-A', 'codex@G-B']);

  const stopped = await provisioner.stop('codex', { group: 'G-A' });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.group, 'G-A');
  assert.deepEqual(killed, [4001]);
  assert.deepEqual(
    workers.map((item) => item.group),
    ['G-B'],
    '停 G-A 不能把 G-B 的 worker 一起停掉',
  );

  const notHere = await provisioner.stop('codex', { group: 'G-A' });
  assert.equal(notHere.stopped, false, 'G-A 已经停了，G-B 的还在跑');
  assert.match(notHere.reason, /G-B/);

  const rest = await provisioner.stop('codex');
  assert.equal(rest.stopped, true);
  assert.equal(rest.pid, 4002);
  assert.equal(workers.length, 0);
}

console.log('window-provisioner: ok');
