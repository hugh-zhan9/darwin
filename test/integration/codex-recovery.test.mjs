import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexRpc } from '../../src/rpc.mjs';
import { Gateway } from '../../src/gateway.mjs';
import { Store } from '../../src/store.mjs';
import { socketAvailable } from '../../src/service-runner.mjs';

async function until(check) {
  const end = Date.now() + 10000;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(25); }
  throw new Error('recovery integration timed out');
}

test('real Codex 401 failure: private stop explains recovery, new/death leave the failed session without replay', { timeout: 30000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-failed-'));
  const home = join(root, 'home'), project = join(root, 'project'), socketPath = join(root, 'c.sock');
  mkdirSync(home); mkdirSync(project);
  let requests = 0;
  const server = createServer((req, res) => {
    requests++; req.resume(); res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-fixture-secret', type: 'invalid_request_error', code: 'invalid_api_key' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(home, 'config.toml'), `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Fixture"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n`);
  const backend = spawn('codex', ['app-server', '--listen', `unix://${socketPath}`], { env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: home, TMPDIR: '/tmp', NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', RUST_LOG: 'error' }, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let rpc, gateway, store, diagnostics = '';
  backend.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-4000); });
  t.after(async () => {
    gateway?.runs.close(); await gateway?.close(); rpc?.close(); store?.close();
    const exited = backend.exitCode !== null ? Promise.resolve() : new Promise(resolve => backend.once('exit', resolve));
    try { process.kill(-backend.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await Promise.race([exited, delay(1000)]);
    try { process.kill(-backend.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true });
  });
  await until(() => socketAvailable(socketPath));
  const config = { ownerOpenId: 'owner', botOpenId: 'bot', projects: { project }, socketPath };
  rpc = new CodexRpc({ ...config, log() {} }); await rpc.initialize();
  store = new Store(join(root, 'state'), config);
  const output = [], logs = [];
  const messenger = { send: async (_, text) => output.push(text), card: async (_, card) => output.push(JSON.stringify(card)), finish: async (_, __, text) => output.push(text), progress: async () => {}, acknowledge: async () => {} };
  gateway = new Gateway({ config, rpc, store, messenger, log: line => logs.push(line) });
  await gateway.dispatch('dm', '/new project');
  const first = store.binding('dm');
  const fail = async () => {
    await gateway.dispatch('dm', 'Reply briefly.');
    await until(() => store.runRecords().some(run => run.sessionId === store.binding('dm') && run.state === 'failed'));
    await gateway.idle();
    const thread = await gateway.current('dm');
    assert.equal(thread.status.type, 'systemError', diagnostics);
    assert.equal(thread.turns.at(-1).status, 'failed');
  };
  await fail();
  const count = requests;
  await gateway.dispatch('dm', '/stop'); assert.match(output.at(-1), /认证失败/); assert.match(output.at(-1), /\/death/);
  await gateway.dispatch('dm', '/new project'); assert.notEqual(store.binding('dm'), first); assert.equal(requests, count);
  await fail();
  const finalCount = requests;
  await gateway.dispatch('dm', '/death'); assert.equal(store.binding('dm'), undefined); assert.equal(requests, finalCount);
  assert.ok(logs.some(line => line.includes('agent.turn_failed')));
  assert.doesNotMatch(output.join('\n') + logs.join('\n'), /sk-fixture-secret/);
});
