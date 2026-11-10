import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ensureBackend } from '../src/service-runner.mjs';

function fixture(t, script = 'process.exit(7)') {
  const dir = mkdtempSync('/tmp/god-daemon-');
  const root = join(dir, 'root'), codexHome = join(dir, 'codex');
  mkdirSync(join(root, '.state'), { recursive: true });
  mkdirSync(join(codexHome, 'app-server-control'), { recursive: true });
  const config = { stateDir: join(dir, 'state'), socketPath: join(codexHome, 'app-server-control/app-server-control.sock') };
  const calls = join(dir, 'calls'), executable = join(dir, 'fake-codex.mjs');
  writeFileSync(executable, `#!${process.execPath}\nimport {appendFileSync} from 'node:fs';\nappendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2))+'\\n');\n${script}\n`, { mode: 0o755 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { root, config, calls, options: { root, codexBin: executable, env: { ...process.env, CODEX_HOME: codexHome }, startupTimeoutMs: 5000 } };
}

test('missing default socket delegates to daemon once; failure never starts raw backend or writes PID', async t => {
  const f = fixture(t);
  await assert.rejects(ensureBackend(f.config, f.options), /daemon/);
  assert.deepEqual(readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse), [['app-server', 'daemon', 'start']]);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('dangling default socket is preserved when daemon cannot start', async t => {
  const f = fixture(t), target = join(f.root, 'missing/socket');
  symlinkSync(target, f.config.socketPath);
  await assert.rejects(ensureBackend(f.config, f.options), /daemon/);
  assert.equal(readlinkSync(f.config.socketPath), target);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('legacy live or unknown backend blocks managed startup without changing its marker', async t => {
  const f = fixture(t), marker = join(f.root, '.state/codex-app-server.pid');
  for (const value of [String(process.pid), 'starting']) {
    writeFileSync(marker, value);
    await assert.rejects(ensureBackend(f.config, f.options), /未重复启动/);
    assert.equal(readFileSync(marker, 'utf8'), value);
  }
  assert.equal(existsSync(f.calls), false);
});

test('daemon success without a ready protocol is not reported as a usable backend', async t => {
  const f = fixture(t, 'process.exit(0)');
  await assert.rejects(ensureBackend(f.config, f.options), /Codex/);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('daemon timeout and missing executable fail without raw startup or PID changes', async t => {
  const f = fixture(t, 'setInterval(() => {}, 1000)');
  await assert.rejects(ensureBackend(f.config, { ...f.options, startupTimeoutMs: 2000 }), /daemon/);
  assert.deepEqual(readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse), [['app-server', 'daemon', 'start']]);
  await assert.rejects(ensureBackend(f.config, { ...f.options, codexBin: join(f.root, 'missing') }), /daemon/);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('daemon startup validates initialize and subsequent calls reuse the live backend', async t => {
  const { createServer } = await import('node:http');
  const { WebSocketServer } = await import('ws');
  const f = fixture(t, `import {existsSync} from 'node:fs';
    import {setTimeout} from 'node:timers/promises';
    while (!existsSync(process.env.READY_FILE)) await setTimeout(10);`);
  const ready = join(f.root, 'ready');
  f.options.env.READY_FILE = ready;
  f.options.startupTimeoutMs = 5000;
  const http = createServer(), ws = new WebSocketServer({ server: http });
  let initialized = 0;
  ws.on('connection', client => client.on('message', bytes => {
    const msg = JSON.parse(bytes);
    if (msg.method === 'initialize') { initialized++; client.send(JSON.stringify({ id: msg.id, result: { userAgent: 'fixture' } })); }
  }));
  t.after(async () => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    if (http.listening) await new Promise(resolve => http.close(resolve));
  });
  // The daemon fixture returns only after its endpoint is listening.
  const timer = setInterval(() => {
    if (!existsSync(f.calls)) return;
    clearInterval(timer);
    http.listen(f.config.socketPath, () => writeFileSync(ready, 'ready'));
  }, 10);
  t.after(() => clearInterval(timer));
  await ensureBackend(f.config, f.options);
  await ensureBackend(f.config, { ...f.options, codexBin: '/must-not-run' });
  assert.equal(initialized, 2);
  assert.deepEqual(readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse), [['app-server', 'daemon', 'start']]);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('default home mismatch never treats the reserved default address as a custom backend', async t => {
  const f = fixture(t);
  f.options.env.HOME = f.root;
  f.config.socketPath = join(f.root, '.codex/app-server-control/app-server-control.sock');
  await assert.rejects(ensureBackend(f.config, f.options), /CODEX_HOME/);
  assert.equal(existsSync(f.calls), false);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('home aliases and a missing control directory still belong to daemon', async t => {
  const f = fixture(t), actualHome = f.options.env.CODEX_HOME;
  const alias = join(f.root, 'alias');
  symlinkSync(actualHome, alias);
  rmSync(join(actualHome, 'app-server-control'), { recursive: true });
  f.options.env.CODEX_HOME = alias;
  await assert.rejects(ensureBackend(f.config, f.options), /daemon/);
  assert.deepEqual(readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse), [['app-server', 'daemon', 'start']]);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});

test('unset CODEX_HOME uses HOME and never creates an unmanaged default backend', async t => {
  const f = fixture(t);
  delete f.options.env.CODEX_HOME;
  f.options.env.HOME = f.root;
  f.config.socketPath = join(f.root, '.codex/app-server-control/app-server-control.sock');
  await assert.rejects(ensureBackend(f.config, f.options), /daemon/);
  assert.deepEqual(readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse), [['app-server', 'daemon', 'start']]);
  assert.equal(existsSync(join(f.root, '.state/codex-app-server.pid')), false);
});
