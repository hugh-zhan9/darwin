import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';

test('hardening limits have explicit defaults, reject invalid boundaries and preserve existing identity scope', t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json'), raw = { appId: 'cli_1234567890abcdef', ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', projects: { demo: dir }, stateDir: dir };
  const read = patch => { writeFileSync(path, JSON.stringify({ ...raw, ...patch })); return loadConfig(path, {}, false); };
  const defaults = read({});
  assert.deepEqual([defaults.retentionDays, defaults.cacheMaxBytes, defaults.maxConcurrentRuns, defaults.maxConcurrentPerAgent, defaults.maxQueuedRuns, defaults.taskMissedPolicy], [7, 1073741824, 2, 1, 20, 'skip']);
  for (const key of ['retentionDays', 'cacheMaxBytes', 'maxConcurrentRuns', 'maxConcurrentPerAgent']) {
    for (const value of [0, -1, 1.5, '2']) assert.throws(() => read({ [key]: value }), /整数/);
  }
  assert.throws(() => read({ maxQueuedRuns: -1 }), /整数/); assert.throws(() => read({ taskMissedPolicy: 'all' }), /skip/);
  let store = new Store(dir, defaults); store.bind('dm', 'session'); store.close();
  store = new Store(dir, read({ maxQueuedRuns: 0, retentionDays: 1, taskMissedPolicy: 'once' }));
  assert.equal(store.binding('dm'), 'session'); store.close();
});
