// Admin worker provisioning: one (harness, group) worker, even under concurrent ensure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAdminWorkerProvisioner } from './admin-worker-provisioner.mjs';

const TOKEN = 'apt_' + 'c'.repeat(64);
const ADMIN = 'codex-window-admin';
const GROUP = 'G-admin';

function setup(deps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-provisioner-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, `${ADMIN}.key`), TOKEN);
  const provisioner = createAdminWorkerProvisioner({
    repoRoot: root,
    python: process.execPath,
    dataDir,
    upstream: 'http://127.0.0.1:8848',
    _deps: deps,
  });
  return provisioner;
}

{
  const state = { running: false, anchored: false, spawns: 0 };
  const provisioner = setup({
    runningFor: async () => {
      // Give the concurrent caller a window to also see "not running".
      await new Promise((resolve) => setTimeout(resolve, 20));
      return state.running;
    },
    anchored: () => state.anchored,
    spawnAdminWorker: () => {
      state.spawns += 1;
      state.running = true;
      state.anchored = true;
      return 5000 + state.spawns;
    },
    sleep: async () => {},
    waitAttempts: 3,
  });
  const [first, second] = await Promise.all([
    provisioner.ensure({ harnessId: ADMIN, group: GROUP }),
    provisioner.ensure({ harnessId: ADMIN, group: GROUP }),
  ]);
  assert.equal(state.spawns, 1, 'two concurrent ensure calls must spawn one worker');
  assert.equal([first, second].filter((item) => item.ready).length, 2);
  assert.equal([first, second].filter((item) => item.started).length, 1);
}

{
  let spawns = 0;
  const provisioner = setup({
    runningFor: async () => true,
    anchored: () => false,
    spawnAdminWorker: () => {
      spawns += 1;
      return 6000 + spawns;
    },
    sleep: async () => {},
    waitAttempts: 3,
  });
  const result = await provisioner.ensure({ harnessId: ADMIN, group: GROUP });
  assert.equal(result.ready, false);
  assert.equal(result.started, false);
  assert.equal(spawns, 0, 'a live unanchored worker is waited for, never duplicated');
  assert.match(result.reason, /不再启动第二个/);
  assert.match(result.reason, /未完成锚定/);
}

{
  let spawns = 0;
  const checks = { anchored: 0 };
  const provisioner = setup({
    runningFor: async () => true,
    anchored: () => {
      checks.anchored += 1;
      return checks.anchored > 1;
    },
    spawnAdminWorker: () => {
      spawns += 1;
      return 7001;
    },
    sleep: async () => {},
    waitAttempts: 3,
  });
  const result = await provisioner.ensure({ harnessId: ADMIN, group: GROUP });
  assert.equal(result.ready, true);
  assert.equal(result.started, false);
  assert.equal(spawns, 0);
}

{
  let spawns = 0;
  const provisioner = setup({
    runningFor: async () => {
      throw new Error('process table unreadable');
    },
    anchored: () => false,
    spawnAdminWorker: () => {
      spawns += 1;
      return 7002;
    },
    sleep: async () => {},
    waitAttempts: 1,
  });
  const result = await provisioner.ensure({ harnessId: ADMIN, group: GROUP });
  assert.equal(result.ready, false);
  assert.equal(result.started, false);
  assert.equal(spawns, 0, 'a failed probe must not be read as "no worker"');
  assert.match(result.reason, /process table unreadable/);
}

console.log('admin-worker-provisioner: ok');
