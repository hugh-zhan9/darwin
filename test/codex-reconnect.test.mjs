import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { CodexRpc } from '../src/rpc.mjs';
import { CodexAgent } from '../src/agents/codex.mjs';

async function fixture(t) {
  const root = mkdtempSync('/tmp/darwin-rpc-');
  const config = { socketPath: root + '/app.sock', timeoutMs: 500, log() {} };
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const messages = [], peers = [], received = Promise.withResolvers();
  const f = { config, messages, peers, received, initialize: () => 'ok' };
  ws.on('connection', peer => {
    peers.push(peer);
    peer.on('message', bytes => {
      const message = JSON.parse(bytes);
      messages.push(message);
      if (message.method === 'turn/start') received.resolve();
      if (message.method === 'initialize') {
        const action = f.initialize();
        if (action === 'hold') return;
        if (action === 'fail') return peer.send(JSON.stringify({ id: message.id, error: { message: 'offline' } }));
        peer.send(JSON.stringify({ id: message.id, result: { userAgent: 'fixture' } }));
      } else if (message.method === 'thread/list') peer.send(JSON.stringify({ id: message.id, result: { data: [] } }));
    });
  });
  t.after(async () => {
    f.rpc?.close();
    for (const peer of peers) peer.terminate();
    ws.close();
    await new Promise(resolve => http.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  f.listen = async () => { http.listen(config.socketPath); await once(http, 'listening'); };
  f.connect = async () => {
    const rpc = f.rpc = new CodexRpc(config);
    const agent = f.agent = new CodexAgent({ rpc, config, log() {} });
    await agent.initialize();
    rpc.startReconnecting(10);
  };
  return f;
}

test('Codex reconnects once after a dropped turn, never replaying it, even after a failed handshake', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.listen();
  await f.connect();
  const { rpc, agent, peers, messages } = f;
  const scheduled = new CodexAgent({ rpc, config: f.config, log() {} });
  const restored = once(rpc, 'reconnected');
  f.initialize = () => peers.length === 2 ? 'fail' : 'ok';
  const turn = assert.rejects(agent.start('session', []), /连接已关闭/);
  await f.received.promise;
  peers[0].terminate();
  await turn;
  assert.equal(agent.available, false);
  await assert.rejects(agent.list('/tmp'), /不可用/);
  await restored;
  assert.equal(agent.available, true);
  assert.equal(scheduled.available, true);
  assert.deepEqual(await scheduled.list('/tmp'), { data: [] });
  assert.equal(peers.length, 3);
  assert.deepEqual(messages.map(m => m.method), ['initialize', 'initialized', 'turn/start', 'initialize', 'initialize', 'initialized', 'thread/list']);
  const again = once(rpc, 'reconnected');
  peers.at(-1).terminate();
  await again;
  assert.equal(peers.length, 4);
  assert.equal(rpc.listenerCount('request'), 2);
});

test('offline startup recovers, closing during the next handshake prevents further attempts', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal(f.agent.available, false);
  const restored = once(f.rpc, 'reconnected');
  await f.listen();
  await restored;
  const started = Promise.withResolvers();
  f.initialize = () => { started.resolve(); return 'hold'; };
  f.peers.at(-1).terminate();
  await started.promise;
  assert.equal(f.agent.available, false);
  await assert.rejects(f.rpc.request('turn/steer'), /不可用/);
  const count = f.peers.length;
  f.rpc.close();
  await delay(70);
  assert.equal(f.peers.length, count);
  assert.equal(f.agent.available, false);
});

test('a tool result from the old connection cannot answer a reused server request ID', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.listen();
  await f.connect();
  const { agent, rpc, peers, messages } = f;
  const tool = Promise.withResolvers();
  agent.context = () => ({ active: true, mode: 'write', hasTool: () => true, callTool: () => tool.promise });
  const request = { id: 7, method: 'item/tool/call', params: { threadId: 'thread', turnId: 'turn', tool: 'fixture' } };
  const old = agent.handleRequest(request);
  const restored = once(rpc, 'reconnected');
  peers[0].terminate();
  await restored;
  tool.resolve('obsolete');
  await assert.rejects(old, /连接不可用/);
  agent.context = () => ({ active: true, mode: 'write', hasTool: () => true, callTool: () => 'current' });
  await agent.handleRequest({ ...request });
  await agent.list('/tmp');
  const replies = messages.filter(message => message.id === 7);
  assert.deepEqual(replies.map(reply => reply.result.contentItems[0].text), ['current']);
});
