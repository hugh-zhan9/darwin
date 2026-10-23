import test from 'node:test';
import assert from 'node:assert/strict';
import { migratedConfig, verifyAppHealth, installationEnvironment } from '../scripts/install-app.mjs';
import { Service } from '../src/service.mjs';

test('application migration keeps authorization and session scope while moving tasks out of the checkout', () => {
  const raw = { appId: 'app', projects: { work: '~/work' }, stateDir: '~/state', tasksDir: './tasks', piModel: 'model' };
  const loaded = { ...raw, projects: { work: '/home/owner/work' }, stateDir: '/home/owner/state', socketPath: '/home/owner/codex.sock', claudeBin: '/tools/claude', appSecret: 'do-not-save' };
  const migrated = migratedConfig(raw, loaded, '/data');
  assert.deepEqual(migrated, { ...raw, projects: loaded.projects, stateDir: loaded.stateDir, socketPath: loaded.socketPath, claudeBin: loaded.claudeBin, tasksDir: '/data/tasks' });
  assert.equal(migrated.appSecret, undefined);
  assert.equal(raw.tasksDir, './tasks');
});

test('application upgrade refreshes PATH while preserving the installed backend identity', () => {
  const previous = { PATH: '/old/node/bin', HOME: '/owner', CODEX_HOME: '/owner/codex', CLAUDE_CONFIG_DIR: '/owner/claude', LANG: 'zh_CN.UTF-8' };
  const current = { PATH: '/new/node/bin', HOME: '/other', CODEX_HOME: '/other/codex', CLAUDE_CONFIG_DIR: '/other/claude', LANG: 'en_US.UTF-8' };
  const env = installationEnvironment(current, previous, '/owner', '/owner/god');
  assert.equal(env.PATH, current.PATH);
  assert.equal(env.HOME, '/owner');
  assert.equal(env.CODEX_HOME, previous.CODEX_HOME);
  assert.equal(env.CLAUDE_CONFIG_DIR, previous.CLAUDE_CONFIG_DIR);
  assert.equal(env.LANG, previous.LANG);
  assert.equal(installationEnvironment({}, previous, '/owner', '/owner/god').PATH, previous.PATH);
  const defaults = installationEnvironment(current, { PATH: '/old/bin' }, '/owner', '/owner/god');
  assert.equal(Object.hasOwn(defaults, 'CODEX_HOME'), false);
  assert.equal(Object.hasOwn(defaults, 'CLAUDE_CONFIG_DIR'), false);
  assert.equal(installationEnvironment(current, undefined, '/owner', '/owner/god').CODEX_HOME, current.CODEX_HOME);
});


test('application verification waits for a current connected heartbeat before probing doctor', async () => {
  const snapshots = [
    { ready: true, health: { state: 'current', feishu: 'connecting' } },
    { ready: true, health: { state: 'stale', feishu: 'connected' } },
    { ready: false, health: { state: 'current', feishu: 'connected' } },
    { ready: true, health: { state: 'current', feishu: 'connected' } },
  ];
  let current, calls = 0;
  const service = { timeoutMs: 1000, until: Service.prototype.until, status() { return current = snapshots.shift(); } };
  await verifyAppHealth(service, () => {
    calls++;
    assert.equal(current?.ready, true);
    assert.equal(current?.health.state, 'current');
    assert.equal(current?.health.feishu, 'connected');
    return { ok: true, runtime: { feishu: 'connected' } };
  });
  assert.equal(calls, 1);
  assert.equal(snapshots.length, 0);
});

test('application verification fails on connection timeout without calling doctor', async () => {
  let calls = 0;
  const service = { timeoutMs: 1, until: Service.prototype.until, status: () => ({ ready: true, health: { state: 'current', feishu: 'connecting' } }) };
  await assert.rejects(verifyAppHealth(service, () => { calls++; return { ok: true, runtime: { feishu: 'connected' } }; }), /飞书连接/);
  assert.equal(calls, 0);
});

test('application verification retains doctor failures after the connection is ready', async () => {
  for (const report of [{ ok: false, runtime: { feishu: 'connected' } }, { ok: true, runtime: { feishu: 'connecting' } }]) {
    const service = { timeoutMs: 1000, until: Service.prototype.until, status: () => ({ ready: true, health: { state: 'current', feishu: 'connected' } }) };
    await assert.rejects(verifyAppHealth(service, () => report), /健康检查未通过/);
  }
});
