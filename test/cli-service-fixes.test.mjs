import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { main, parse } from '../bin/darwin.mjs';
import { workbenchURL } from '../packages/god-core/client.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { removeProject } from '../packages/god-core/local-config.mjs';
import { CodexAgent } from '../src/agents/codex.mjs';
import { TelegramChannel } from '../src/channels/telegram.mjs';
import { runGateway } from '../src/cli.mjs';
import { loadConfig } from '../src/config.mjs';
import { Feishu } from '../src/feishu.mjs';
import { Gateway } from '../src/gateway.mjs';
import { doctor, readHealth, writeHealth } from '../src/health.mjs';
import { ensureBackend } from '../src/service-runner.mjs';
import { Service } from '../src/service.mjs';
import { Store } from '../src/store.mjs';

function fixture(t, extra = {}) {
  const root = realpathSync(mkdtempSync('/tmp/god-fixes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const config = { appId: 'cli_fixture', ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: root },
    stateDir: join(root, '.state'), socketPath: join(root, 'codex.sock'), ...extra };
  writeFileSync(configPath, JSON.stringify(config));
  return { root, configPath, config };
}

test('Workbench closes cleanly after the port is already in use', async t => {
  const { config } = fixture(t);
  const occupied = createServer().listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => occupied.close());
  const workflow = new EventEmitter();
  const server = new WorkbenchServer({ gateway: { config, workflow }, port: occupied.address().port });
  await assert.rejects(server.start(), { code: 'EADDRINUSE' });
  await server.close();
  assert.equal(workflow.listenerCount('changed'), 0);
  assert.equal(existsSync(join(config.stateDir, 'workbench.json')), false);
});

test('CLI check reports an invalid source and does not report success', t => {
  const { configPath } = fixture(t, { sources: [{ id: 'broken', provider: 'github' }] });
  const hook = `import { registerHooks } from 'node:module';
    const rpc = "import { EventEmitter } from 'node:events'; export class CodexRpc extends EventEmitter { async initialize() {} close() {} }";
    registerHooks({ resolve(specifier, context, next) {
      return specifier.endsWith('/rpc.mjs') ? { url: 'data:text/javascript,' + encodeURIComponent(rpc), shortCircuit: true } : next(specifier, context);
    }});`;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    'src/cli.mjs', 'check', '--config', configPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /broken.*来源缺少 host/);
  assert.doesNotMatch(result.stdout, /连接正常/);
});

test('CLI shuts down hot-loaded Telegram and releases state when Workbench close throws', async t => {
  const { configPath, config } = fixture(t);
  const env = { FEISHU_APP_SECRET: 'fixture-secret', TELEGRAM_BOT_TOKEN: 'fixture-telegram-token' };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const listeners = new Set(process.listeners(signal));
    t.after(() => {
      for (const listener of process.listeners(signal)) if (!listeners.has(listener)) process.removeListener(signal, listener);
    });
  }
  t.mock.method(CodexAgent.prototype, 'initialize', async function () { this.rpc.close(); });
  t.mock.method(Feishu.prototype, 'start', async () => {});
  const feishuClose = t.mock.method(Feishu.prototype, 'close', () => {});
  const hot = new TelegramChannel({ config: {}, token: env.TELEGRAM_BOT_TOKEN });
  t.mock.method(Gateway.prototype, 'restore', async function () { this.channels.adapters.set('["telegram","default"]', hot); });
  t.mock.method(WorkbenchServer.prototype, 'start', async () => { throw new Error(`startup ${env.TELEGRAM_BOT_TOKEN}`); });
  t.mock.method(WorkbenchServer.prototype, 'close', async () => { throw new Error('close failure'); });
  const storeClose = t.mock.method(Store.prototype, 'close');
  const log = t.mock.method(console, 'error', () => {});

  await assert.rejects(runGateway(['start', '--config', configPath]), /close failure/);
  assert.equal(hot.connectionStatus(), 'stopped');
  assert.equal(feishuClose.mock.callCount(), 0);
  assert.equal(storeClose.mock.callCount(), 1);
  assert.equal(existsSync(join(config.stateDir, 'instance.lock')), false);
  const failure = log.mock.calls.find(call => call.arguments[0].includes('"event":"gateway.start_failed"'));
  assert.equal(JSON.parse(failure.arguments[0]).error, 'startup [redacted]');
});

test('Telegram startup getMe is bounded by a 10-second abort signal', async t => {
  const timeout = new AbortController();
  const timeoutCall = t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  let signal;
  const adapter = new TelegramChannel({ config: {}, token: 'fixture', fetchFn: (url, options) => {
    assert.match(url, /\/getMe$/);
    signal = options.signal;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const starting = assert.rejects(adapter.start(() => {}, () => {}), /Telegram API 请求失败或已取消/);
  t.after(async () => { adapter.close(); await starting; });
  assert.deepEqual(timeoutCall.mock.calls.map(call => call.arguments), [[10000]]);
  timeout.abort();
  assert.equal(signal.aborted, true);
  await starting;
});

test('Codex daemon and custom launcher receive neither channel nor memory credentials', async t => {
  for (const managed of [true, false]) {
    const { root, config } = fixture(t);
    const codexBin = join(root, 'codex');
    writeFileSync(codexBin, `#!/bin/sh
printf '%s\\n' "$1 $2" "$KEEP" "\${FEISHU_APP_SECRET-unset}" "\${TELEGRAM_BOT_TOKEN-unset}" "\${HINDSIGHT_API_TOKEN-unset}" > environment.txt
`, { mode: 0o700 });
    const env = { HOME: root, PATH: '/usr/bin:/bin', KEEP: 'kept', FEISHU_APP_SECRET: 'fixture',
      TELEGRAM_BOT_TOKEN: 'fixture', HINDSIGHT_API_TOKEN: 'fixture' };
    if (managed) config.socketPath = join(root, '.codex/app-server-control/app-server-control.sock');
    await assert.rejects(ensureBackend(config, { root, codexBin, env, startupTimeoutMs: 2000 }),
      managed ? /无法连接 Codex/ : /Codex 后端启动失败/);
    assert.deepEqual(readFileSync(join(root, 'environment.txt'), 'utf8').trimEnd().split('\n'),
      [managed ? 'app-server daemon' : 'app-server --listen', 'kept', 'unset', 'unset', 'unset']);
  }
});

test('custom Codex launch does not leave starting on log open or spawn failure', async t => {
  const { root, config } = fixture(t);
  const log = join(config.stateDir, 'codex-app-server.log');
  const pid = join(config.stateDir, 'codex-app-server.pid');
  mkdirSync(log, { recursive: true });
  await assert.rejects(ensureBackend(config, { root, codexBin: join(root, 'missing') }), { code: 'EISDIR' });
  assert.equal(existsSync(pid), false);
  rmSync(log, { recursive: true });
  await assert.rejects(ensureBackend(config, { root, codexBin: undefined }), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.equal(existsSync(pid), false);
});

test('uninstalled service status and logs work without a data root', async t => {
  const { root } = fixture(t);
  const missing = join(root, 'not-installed');
  const service = new Service({ root: missing, home: root, platform: 'darwin',
    run: () => ({ status: 113, stderr: 'Could not find service' }) });
  assert.equal(service.status().installed, false);
  assert.equal(service.status().state, 'stopped');
  assert.equal(service.logs(), '暂无日志。\n');
  assert.throws(() => service.config(), { code: 'ENOENT' });
  await assert.rejects(service.mutate('install'), { code: 'ENOENT' });
  assert.equal(existsSync(missing), false);
});

test('Darwin check and doctor launch the CLI even without .env', async t => {
  const { root } = fixture(t);
  const cliEntry = join(root, 'cli.mjs'), output = join(root, 'called.txt');
  writeFileSync(cliEntry, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`);
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  for (const command of ['check', 'doctor']) {
    const flags = command === 'doctor' ? ['--json'] : [];
    await main([command, ...flags], { root, cliEntry });
    assert.equal(process.exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), [command, '--config', join(root, 'config.json'), ...flags]);
  }
});

test('delivery links require strict UUIDs in both Darwin and the Workbench client', async t => {
  const { root } = fixture(t);
  const origin = 'http://127.0.0.1:12345';
  writeFileSync(join(root, 'workbench.json'), JSON.stringify({ origin, bootstrap: 'b'.repeat(32), pid: process.pid }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ url: origin + '/#ticket=' + 't'.repeat(40) }));
  const deliveryId = 'Aa123456-1234-5678-9abc-0123456789ab';
  assert.equal(parse(['ui', '--delivery', deliveryId]).deliveryId, deliveryId);
  assert.equal(new URL(await workbenchURL(root, { deliveryId })).searchParams.get('delivery'), deliveryId);
  for (const malformed of ['a'.repeat(36), '-'.repeat(36), '']) {
    assert.throws(() => parse(['ui', '--delivery', malformed]), /darwin ui/);
    await assert.rejects(workbenchURL(root, { deliveryId: malformed }), { code: 'invalid_delivery' });
  }
});

test('doctor errors on missing default AGY and reports only enabled Hindsight', async t => {
  const { root, config } = fixture(t);
  const opts = { env: { HOME: root, PATH: '' }, rpcFactory: () => ({ initialize: async () => {}, close() {} }),
    probeFeishu: async () => {}, snapshot: () => ({ state: 'unknown' }) };
  const apiUrl = 'http://127.0.0.1:1';
  const report = await doctor({ ...config, defaultAgent: 'agy', agyBin: join(root, 'missing'),
    memory: { hindsight: { apiUrl } } }, opts);
  assert.equal(report.ok, false);
  assert.equal(report.checks.find(check => check.name === 'AGY CLI').state, 'error');
  const memoryCheck = report => report.checks.find(check => check.name === 'Hindsight 记忆');
  assert.equal(memoryCheck(report).state, 'unverified');
  assert.equal(memoryCheck(await doctor({ ...config, memory: { hindsight: { enabled: true } } }, opts)).state, 'unverified');
  assert.equal(memoryCheck(await doctor({ ...config, memory: { hindsight: { enabled: false, apiUrl } } }, opts)), undefined);
});

test('health snapshot includes the active Telegram adapter status only when present', t => {
  const { config } = fixture(t);
  const adapters = new Map();
  const gateway = { channels: { adapters }, store: { runRecords: () => [] }, agents: new Map(), runs: { slots: new Set(), queue: [] } };
  const feishu = { connectionStatus: () => 'connected' }, scheduler = { tasks: new Map(), running: new Set() };
  assert.equal(Object.hasOwn(writeHealth(config, gateway, feishu, scheduler), 'telegram'), false);
  adapters.set('["telegram","custom"]', { channel: 'telegram', connectionStatus: () => 'reconnecting' });
  writeHealth(config, gateway, feishu, scheduler);
  const snapshot = readHealth(config.stateDir);
  assert.equal(snapshot.telegram, 'reconnecting');
  assert.equal(snapshot.feishu, 'connected');
});

test('project removal refuses a project referenced by evolution targets', t => {
  const { root, configPath, config: raw } = fixture(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  raw.projects.q = repo;
  raw.evolution = { targets: { god: { project: 'q', files: [{ from: 'source', to: join(root, 'installed') }],
    verify: [['true']], install: [['god:copy']], health: [['true']] } } };
  const original = JSON.stringify(raw);
  writeFileSync(configPath, original);
  const config = loadConfig(configPath, {}, false);
  const store = new Store(config.stateDir, config);
  t.after(() => store.close());
  const workflow = { config, db: { all: () => [] }, g: { store }, changed() {}, projects: () => config.projects };
  assert.throws(() => removeProject(workflow, { id: 'q' }), {
    status: 409, code: 'project_in_use', message: '请先移除自迭代配置中关联该项目的目标。',
  });
  assert.equal(readFileSync(configPath, 'utf8'), original);
});
