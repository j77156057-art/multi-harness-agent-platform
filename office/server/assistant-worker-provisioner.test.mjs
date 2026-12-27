// 平台助手按项目群就位：别的群有助手不挡这个群；同群重复 ensure 不再起进程。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAssistantWorkerProvisioner } from './assistant-worker-provisioner.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-provisioner-'));
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'office-assistant.key'), 'apt_' + 'b'.repeat(64));

const processes = []; // [{group, anchored}]
const spawned = [];
let anchored = false;
const provisioner = createAssistantWorkerProvisioner({
  repoRoot: root,
  python: process.execPath,
  dataDir,
  upstream: 'http://127.0.0.1:8848',
  _deps: {
    waits: 2,
    runningFor: async (group) => processes.some((item) => item.group === group),
    spawnAssistant: (group) => {
      processes.push({ group });
      spawned.push(group);
      anchored = true; // 模拟首轮锚定完成
      return 9000 + spawned.length;
    },
    anchored: () => anchored,
  },
});

const first = await provisioner.ensure({ group: 'G-B' });
assert.equal(first.ready, true);
assert.equal(first.started, true);
assert.deepEqual(spawned, ['G-B']);

const again = await provisioner.ensure({ group: 'G-B' });
assert.equal(again.ready, true);
assert.equal(again.started, false);
assert.deepEqual(spawned, ['G-B'], '同一个群已经有已锚定的助手就不重复起');

const invalid = await provisioner.ensure({ group: 'bad group' });
assert.equal(invalid.ready, false);
assert.equal(invalid.started, false);

// 同一个群的并发 ensure 只起一个 worker；探测失败不当成"没有在跑"。
{
  const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-provisioner-race-'));
  const raceData = path.join(raceRoot, 'data');
  fs.mkdirSync(raceData, { recursive: true });
  fs.writeFileSync(path.join(raceData, 'office-assistant.key'), 'apt_' + 'd'.repeat(64));
  const processes = [];
  let spawns = 0;
  let raceAnchored = false;
  const racer = createAssistantWorkerProvisioner({
    repoRoot: raceRoot,
    python: process.execPath,
    dataDir: raceData,
    upstream: 'http://127.0.0.1:8848',
    _deps: {
      waits: 2,
      runningFor: async (group) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return processes.includes(group);
      },
      spawnAssistant: (group) => {
        spawns += 1;
        processes.push(group);
        raceAnchored = true;
        return 9000 + spawns;
      },
      anchored: () => raceAnchored,
    },
  });
  const results = await Promise.all([
    racer.ensure({ group: 'G-race' }),
    racer.ensure({ group: 'G-race' }),
  ]);
  assert.equal(spawns, 1, 'concurrent ensure for one group starts one assistant');
  assert.equal(results.filter((item) => item.ready).length, 2);
  assert.equal(results.filter((item) => item.started).length, 1);
}

{
  let spawns = 0;
  const failing = createAssistantWorkerProvisioner({
    repoRoot: root,
    python: process.execPath,
    dataDir,
    upstream: 'http://127.0.0.1:8848',
    _deps: {
      waits: 1,
      runningFor: async () => {
        throw new Error('process table unreadable');
      },
      spawnAssistant: () => {
        spawns += 1;
        return 9010;
      },
      anchored: () => false,
    },
  });
  const failed = await failing.ensure({ group: 'G-probe' });
  assert.equal(failed.ready, false);
  assert.equal(failed.started, false);
  assert.equal(spawns, 0, 'a failed probe must not spawn another assistant');
  assert.match(failed.reason, /process table unreadable/);
}

console.log('assistant-worker-provisioner: ok');
