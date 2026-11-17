import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../../src/store.mjs';
import { PiAgent } from '../../src/agents/pi.mjs';
import { PiMcp } from '../../src/agents/pi-mcp.mjs';

test('real pi worker and HTTP MCP: discovery, scoped credentials, tool result, completion guard and cancellation', { timeout: 60000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-pi-mcp-'));
  const agentDir = join(root, 'agent'); mkdirSync(agentDir);
  const modelRequests = [], mcpCalls = [], sockets = new Set();
  let scenario = 'ok', callSent = false, pendingCall;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (req.url === '/mcp') {
      assert.equal(req.headers.authorization, 'mcp-private-key');
      if (!('id' in body)) { res.writeHead(202).end(); return; }
      let result;
      if (body.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
      else if (body.method === 'tools/list') result = { tools: ['get_runs', 'delete_runs'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) };
      else if (body.method === 'tools/call') {
        mcpCalls.push(body.params);
        if (scenario === 'hold') { pendingCall = res; return; }
        result = { content: [{ type: 'text', text: scenario === 'bad' ? 'upstream denied' : 'ran 7 km' }], isError: scenario === 'bad' };
      } else { res.writeHead(400).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })); return;
    }
    assert.equal(req.headers.authorization, 'Bearer model-private-key');
    modelRequests.push(body);
    const useTool = scenario !== 'skip' && !callSent; callSent = true;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'local', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    emit({ role: 'assistant' });
    if (useTool) emit({ tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'mcp__fixture__get_runs', arguments: '{}' } }] });
    else emit({ content: '完整跑步报告：7 公里，明天休息。' });
    emit({}, useTool ? 'tool_calls' : 'stop'); res.end('data: [DONE]\n\n');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'local' }));
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: url + '/v1', api: 'openai-completions', apiKey: 'model-private-key', models: [{ id: 'local', input: ['text'], reasoning: false, contextWindow: 64000, maxTokens: 1024 }] } } }));
  const config = { projects: { test: root } }, store = new Store(join(root, 'state'), config), events = [];
  const agent = new PiAgent({ config, store, env: { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir }, mcpServers: { fixture: { type: 'http', url: url + '/mcp', headers: { Authorization: 'mcp-private-key' } } }, extraTools: ['mcp__fixture__get_*'], requireMcpResult: true });
  agent.context = id => ({ active: true, mode: store.piSession(id.slice(3)).mode });
  agent.eventHandler = async event => events.push(event);
  t.after(async () => { await agent.close(); store.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const until = async check => { const end = Date.now() + 10000; while (Date.now() < end) { if (check()) return; await delay(20); } throw new Error('fixture timeout'); };
  const session = await agent.create(root);
  const start = async mode => { scenario = mode; callSent = false; return agent.start(session.id, [{ type: 'text', text: mode }]); };
  const finished = async turn => {
    const matching = () => events.filter(event => event.type === 'completed' && event.sessionId === session.id && event.runId === turn.id);
    await until(() => store.piSession(session.id.slice(3)).state === 'idle' && matching().length > 0);
    assert.equal(matching().length, 1, 'one completion for the exact original session and turn');
    return matching()[0];
  };
  assert.equal((await finished(await start('ok'))).status, 'completed');
  assert.deepEqual(mcpCalls.map(call => call.name), ['get_runs']);
  assert.ok(JSON.stringify(modelRequests.at(-1).messages).includes('ran 7 km'));
  assert.ok(!JSON.stringify(modelRequests).includes('mcp-private-key'));
  assert.ok(!JSON.stringify(agent.mcp.definitions).includes('mcp-private-key'));
  assert.ok(modelRequests[0].tools.some(tool => tool.function.name === 'mcp__fixture__get_runs'));
  assert.ok(!modelRequests[0].tools.some(tool => tool.function.name.includes('delete_runs')));
  for (const mode of ['skip', 'bad']) {
    const result = await finished(await start(mode));
    assert.equal(result.status, 'failed');
    assert.match(result.error.message, /未成功读取 MCP/);
  }
  const turn = await start('hold'); await until(() => pendingCall);
  await agent.interruptAndWait(session.id, turn.id);
  assert.equal((await finished(turn)).status, 'interrupted');
  assert.equal(agent.clients.get(session.id).tools.size, 0);
  pendingCall.end();
  await agent.unsubscribe(session.id);
  assert.equal(agent.clients.size, 0);
  assert.equal((await finished(await start('ok'))).status, 'completed', 'MCP reconnects after releasing the last owned worker');
  const denied = new PiMcp({ fixture: { type: 'http', url: url + '/mcp', headers: { Authorization: 'mcp-private-key' } } }, ['mcp__fixture__absent']);
  await assert.rejects(denied.open(), /工具发现失败/);
  await denied.close();
});
