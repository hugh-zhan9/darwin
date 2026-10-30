import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexRpc } from '../../src/rpc.mjs';
import { Gateway } from '../../src/gateway.mjs';
import { Store } from '../../src/store.mjs';

async function until(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(50); }
  throw new Error('timed out waiting for Codex test condition');
}

test('real Codex exports a file through Gateway and delivers original bytes', { timeout: 60000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-export-'));
  // macOS Unix-domain sockets have a short path limit.
  const socketPath = join(root, 'c.sock');
  const home = join(root, 'codex-home');
  const project = join(root, 'project');
  mkdirSync(home); mkdirSync(project);
  let inferenceRequests = 0, commandPending = true;
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = '';
    try {
      for await (const chunk of req) raw += chunk;
    } catch (error) {
      // Teardown can cancel an in-flight model request.
      if (req.aborted && error.code === 'ECONNRESET') return;
      throw error;
    }
    inferenceRequests++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    const texts = []; const collect = value => { if (typeof value === 'string') texts.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(collect); }; collect(JSON.parse(raw));
    const token = [...texts.join('\n').matchAll(/"token":"([a-f0-9]{32})"/g)].at(-1)?.[1];
    assert.ok(token);
    const replyText = '导出完成\n```god-file\n' + JSON.stringify({ token, path: 'export.csv' }) + '\n```';
    const item = { id: 'msg_test', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: replyText, annotations: [] }] };
    emit({ type: 'response.created', response: { id: 'resp_test', status: 'in_progress', output: [] } });
    if (commandPending) {
      commandPending = false;
      const body = JSON.parse(raw), names = body.tools.map(tool => tool.name);
      const name = ['exec_command', 'shell_command', 'shell'].find(name => names.includes(name));
      assert.ok(name, JSON.stringify(names));
      const command = `printf 'amount\\n42\\n' > '${project}/export.csv'`;
      const args = name === 'shell' ? { command: ['/bin/sh', '-c', command], workdir: project } : name === 'shell_command' ? { command, workdir: project } : { cmd: command, workdir: project };
      const call = { id: `fc_${inferenceRequests}`, type: 'function_call', name, call_id: `call_${inferenceRequests}`, arguments: JSON.stringify(args) };
      emit({ type: 'response.output_item.done', output_index: 0, item: call });
      emit({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [call], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end(); return;
    }
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
    emit({ type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    emit({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: replyText });
    emit({ type: 'response.output_item.done', output_index: 0, item });
    emit({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  writeFileSync(join(home, 'config.toml'), `model = "fixture-model"\nmodel_provider = "fixture"\napproval_policy = "never"\nsandbox_mode = "read-only"\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`);
  const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: home, TMPDIR: tmpdir(), NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', RUST_LOG: 'error' };
  const backend = spawn('codex', ['app-server', '--listen', `unix://${socketPath}`], { env, detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let diagnostics = '';
  backend.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-4000); });
  let gatewayRpc, store;
  t.after(async () => {
    if (diagnostics) console.error('isolated backend diagnostics:', diagnostics);
    gatewayRpc?.close(); store?.close();
    const exited = new Promise(resolve => backend.once('exit', resolve));
    process.kill(-backend.pid, 'SIGTERM');
    await Promise.race([exited, delay(1000)]);
    try { process.kill(-backend.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    rmSync(socketPath, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  await until(() => { if (backend.exitCode !== null) throw new Error(diagnostics); return existsSync(socketPath); });
  gatewayRpc = new CodexRpc({ socketPath, env });
  await gatewayRpc.initialize();
  const config = { projects: { test: project }, ownerOpenId: 'fixture', botOpenId: 'bot', allowedGroupIds: [] };
  store = new Store(join(root, 'state'), config);
  const replies = [], approvals = [], files = [];
  gatewayRpc.on('request', request => approvals.push(request.method));
  const messenger = {
    sendFile: async (target, file, valid) => { assert.equal(valid(), true); files.push({ target, file }); },
    send: async (chat, text) => replies.push({ chat, text }), progress: async () => {}, finish: async () => {},
  };
  messenger.card = async (target, card) => messenger.send(target, card.body.elements.map(element => element.content).join('\n'));
  const gateway = new Gateway({ config, rpc: gatewayRpc, store, messenger });
  await gateway.dispatch('dm', '/new test');
  const threadId = store.binding('dm');
  assert.ok(threadId);
  await gateway.dispatch('dm', '导出 CSV 发给我');
  await until(() => files.length === 1); await gateway.idle();
  assert.deepEqual(files[0].target, store.target('dm')); assert.equal(files[0].file.name, 'export.csv');
  assert.equal(files[0].file.bytes.toString(), 'amount\n42\n');
  assert.ok(replies.some(reply => reply.text === '导出完成'));
  assert.ok(!replies.some(reply => reply.text.includes('god-file')));
  assert.deepEqual(approvals, []);
});
