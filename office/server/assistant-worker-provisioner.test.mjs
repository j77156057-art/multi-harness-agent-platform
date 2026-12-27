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

console.log('assistant-worker-provisioner: ok');
