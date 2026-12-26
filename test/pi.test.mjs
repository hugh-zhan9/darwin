import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { PiAgent, piEnvironment } from '../src/agents/pi.mjs';
import { PiRpc } from '../src/agents/pi-rpc.mjs';
import { Gateway } from '../src/gateway.mjs';

function fixture(t, overrides = {}) {
  const dir = realpathSync(mkdtempSync('/tmp/god-pi-unit-'));
  const config = { projects: { p: dir }, ownerOpenId: 'owner', botOpenId: 'bot' };
  const store = new Store(dir, config), calls = [], clients = [], events = [], beforeStoreClose = [];
  const rpcFactory = (args, handlers) => {
    const options = JSON.parse(args[1]);
    const client = { child: { pid: process.pid }, handlers, options, closed: false, model: { provider: 'fixture', id: 'original' },
      request: async (type, fields) => {
        calls.push({ type, fields });
        if (type === 'get_state') return { sessionId: options.id, sessionFile: join(options.sessionDir, `${options.id}.jsonl`), isStreaming: false, model: client.model };
        if (type === 'get_available_models') return { models: [{ provider: 'fixture', id: 'chosen' }, { provider: 'one', id: 'duplicate' }, { provider: 'two', id: 'duplicate' }, { provider: '黑白', id: 'z-ai/glm-5.3' }] };
        if (type === 'set_model') { if (overrides.setModel) await overrides.setModel(); client.model = { provider: fields.provider, id: fields.modelId }; return client.model; }
        if (type === 'prompt' && overrides.prompt) return overrides.prompt(client, fields);
        if (type === 'abort') handlers.event({ type: 'agent_settled' });
      },
      control: async (type, fields) => { calls.push({ type, fields }); if (overrides.control) return overrides.control(type, fields); },
      send: message => calls.push({ type: 'ipc', message }),
      fail: () => {}, // Every replacement worker implements the same RPC interface.
      close: async () => { if (!client.closed) { client.closed = true; handlers.exited(); } },
    };
    clients.push(client);
    queueMicrotask(() => handlers.ipc({ type: 'god_ready', tools: options.mode === 'read' ? (options.fluxEnabled===false?['project_query']:['project_query', 'flux_skill', 'flux']) : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] }));
    return client;
  };
  const agent = new PiAgent({ config, store, rpcFactory, env: { HOME: dir }, timeoutMs: 40, ...(overrides.flux ? { flux: overrides.flux } : {}) });
  agent.markRead = id => store.markReadThread(id);
  agent.context = id => ({ active: true, mode: store.piSession(id.slice(3)).mode });
  agent.eventHandler = async e => events.push(e);
  t.after(async () => { for (const close of beforeStoreClose) await close(); await agent.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, config, store, agent, calls, clients, events, beforeStoreClose };
}

test('pi environment excludes bot secrets, node injection and arbitrary variables', () => {
  const env = piEnvironment({ HOME: '/home', USER: 'user', OPENAI_API_KEY: 'key', FEISHU_APP_SECRET: 'bot', NODE_OPTIONS: '--import malicious', UNKNOWN_SECRET: 'x' });
  assert.deepEqual(env, { HOME: '/home', USER: 'user', OPENAI_API_KEY: 'key', PI_OFFLINE: '1' });
});

test('pi task model defaults read current agent settings without changing them and honor gateway overrides', async t => {
  const f = fixture(t), dir = join(f.dir, '.pi/agent'), path = join(dir, 'settings.json');
  assert.deepEqual(f.agent.modelDefaults(), { provider: undefined, model: undefined });
  mkdirSync(dir, { recursive: true });
  const original = JSON.stringify({ defaultProvider: 'first', defaultModel: 'one', packages: ['never-load'] });
  writeFileSync(path, original);
  assert.deepEqual(f.agent.modelDefaults(), { provider: 'first', model: 'one' });
  assert.equal(readFileSync(path, 'utf8'), original); assert.equal(f.clients.length, 0);
  writeFileSync(path, JSON.stringify({ defaultProvider: 'second', defaultModel: 'two' }));
  assert.deepEqual(f.agent.modelDefaults(), { provider: 'second', model: 'two' });
  Object.assign(f.config, { piProvider: 'gateway', piModel: 'current' });
  assert.deepEqual(f.agent.modelDefaults(), { provider: 'gateway', model: 'current' });
  writeFileSync(path, '{ invalid private-setting');
  assert.throws(() => f.agent.modelDefaults(), error => /settings.json/.test(error.message) && !error.message.includes('private-setting'));
});

test('pi MCP preparation failure is explicitly not submitted and never starts a worker', async t => {
  const f = fixture(t), session = await f.agent.create(f.dir);
  f.agent.mcp.open = async () => { throw new Error('MCP unavailable'); };
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'do not submit' }]), error =>
    error.status === 'failed' && error.submitted === false && error.failureCode === 'preparation_failed');
  assert.equal(f.clients.length, 0);
  assert.equal((await f.agent.read(session.id)).status.type, 'idle');
});

test('pi model validation is exact, side-effect free, and switching preserves the session and tools', async t => {
  const f = fixture(t), session = await f.agent.create(f.dir, 'read');
  assert.equal(await f.agent.resolveModel(session.id, 'chosen'), 'fixture/chosen');
  await assert.rejects(f.agent.resolveModel(session.id, 'duplicate'), /重复/);
  await assert.rejects(f.agent.resolveModel(session.id, 'missing'), /不存在/);
  assert.equal(await f.agent.resolveModel(session.id, 'one/duplicate'), 'one/duplicate');
  assert.equal(f.calls.some(call => ['set_model', 'prompt'].includes(call.type)), false);
  assert.equal(await f.agent.resolveModel(session.id, 'z-ai/glm-5.3'), '黑白/z-ai/glm-5.3');
  assert.equal(await f.agent.resolveModel(session.id, '黑白/z-ai/glm-5.3'), '黑白/z-ai/glm-5.3');
  await f.agent.start(session.id, [{ type: 'text', text: 'question' }], () => {}, '黑白/z-ai/glm-5.3');
  assert.deepEqual(f.calls.slice(-3).map(call => call.type), ['set_model', 'god_begin', 'prompt']);
  assert.equal(f.clients.length, 1); assert.equal(f.clients[0].options.mode, 'read'); assert.equal((await f.agent.read(session.id)).model, '黑白/z-ai/glm-5.3');
});

test('pi holds concurrent starts while setting a model and never prompts when model setup fails', async t => {
  let release; const waiting = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { setModel: () => waiting }), session = await f.agent.create(f.dir);
  await f.agent.resume(session.id);
  const first = f.agent.start(session.id, [{ type: 'text', text: 'first' }], () => {}, 'fixture/chosen');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'race' }]), /失效|执行/);
  release(); await first;
  assert.equal(f.calls.filter(call => call.type === 'prompt').length, 1);
  f.clients[0].handlers.event({ type: 'agent_settled' });
  const request = f.clients[0].request;
  f.clients[0].request = async (type, fields) => { if (type === 'set_model') throw Object.assign(new Error('model rejected'), { rejected: true }); return request(type, fields); };
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'bad' }], () => {}, 'fixture/missing'), /model rejected/);
  assert.equal(f.calls.filter(call => call.type === 'prompt').length, 1); assert.equal(f.agent.clients.get(session.id).preparing, false);
});

test('uncertain pi model setup terminates the old worker before another model can start', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-pi-model-race-'));
  const config = { projects: { p: dir } }, store = new Store(join(dir, 'state'), config), clients = [];
  // Emulate the native concurrent line handlers and asynchronous model resolution.
  const script = `
    const fs=require('node:fs'),o=JSON.parse(process.argv[1]);let b='',model={provider:'fixture',id:'original'};
    const respond=(r,data)=>process.stdout.write(JSON.stringify({type:'response',id:r.id,success:true,data})+'\\n');
    process.send({type:'god_ready',tools:['read','bash','edit','write','grep','find','ls']});
    process.on('message',r=>process.send({type:'god_response',id:r.id,success:true}));
    process.stdin.setEncoding('utf8');process.stdin.on('data',data=>{b+=data;let i;while((i=b.indexOf('\\n'))>=0){
      const r=JSON.parse(b.slice(0,i));b=b.slice(i+1);
      if(r.type==='get_state')respond(r,{sessionId:o.id,sessionFile:o.sessionDir+'/'+o.id+'.jsonl',model,isStreaming:false});
      else if(r.type==='set_model'){
        const apply=()=>{model={provider:r.provider,id:r.modelId};if(r.modelId==='late-A')fs.writeFileSync(o.cwd+'/late-model-applied','bad');respond(r,model);};
        if(r.modelId==='late-A')setTimeout(apply,300);else apply();
      }else respond(r,{});
    }});process.stdin.on('end',()=>process.exit());`;
  const agent = new PiAgent({ config, store, env: {}, rpcFactory: (args, handlers) => {
    const rpc = new PiRpc(process.execPath, ['-e', script, args[1]], { ...handlers, timeoutMs: 1000 }); clients.push(rpc);
    const request = rpc.request.bind(rpc);
    rpc.request = (type, fields) => { if (type !== 'set_model' || fields.modelId !== 'late-A') return request(type, fields); rpc.timeoutMs = 30; const result = request(type, fields); rpc.timeoutMs = 1000; return result; };
    return rpc;
  } });
  agent.context = () => ({ active: true, mode: 'write' });
  t.after(async () => { await agent.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = await agent.create(dir);
  await assert.rejects(agent.start(session.id, [{ type: 'text', text: 'A' }], () => {}, 'fixture/late-A'), error => error.uncertain && error.status === 'failed');
  assert.equal(clients[0].closed, true); assert.equal((await agent.read(session.id)).status.type, 'idle');
  await agent.start(session.id, [{ type: 'text', text: 'B' }], () => {}, 'fixture/B');
  await delay(350);
  assert.equal(clients.length, 2); assert.equal((await clients[1].request('get_state')).model.id, 'B');
  assert.equal(existsSync(join(dir, 'late-model-applied')), false);
});

test('pi timeout becomes a completed failure with an actionable, credential-free explanation', async t => {
  const f = fixture(t), session = await f.agent.create(f.dir);
  await f.agent.start(session.id, [{ type: 'text', text: 'hello' }]);
  f.clients[0].handlers.event({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out: secret-provider-detail' } });
  f.clients[0].handlers.event({ type: 'agent_settled' });
  assert.equal((await f.agent.read(session.id)).status.type, 'idle');
  assert.equal((await f.agent.read(session.id)).turns[0].status, 'failed');
  assert.match(f.store.piSession(session.id.slice(3)).error, /接口响应超时/);
  assert.doesNotMatch(f.events.at(-1).error.message, /secret-provider-detail/);
  assert.equal(f.events.at(-1).error.code, 'provider_timeout');
  assert.equal(f.calls.filter(call => call.type === 'prompt').length, 1);
});

test('pi list boundaries, namespace, persisted read mode and missing history rejection', async t => {
  const f = fixture(t);
  assert.deepEqual((await f.agent.list(f.dir)).data, []);
  const read = await f.agent.create(f.dir, 'read'); assert.equal(f.store.threadMode(read.id), 'read');
  for (let i = 0; i < 10; i++) await f.agent.create(f.dir);
  const page = await f.agent.list(f.dir); assert.equal(page.data.length, 10); assert.equal(page.nextCursor, '10');
  assert.equal((await f.agent.list(f.dir, '10')).data.length, 1);
  await assert.rejects(f.agent.list(f.dir, '-1'), /游标/);
  await assert.rejects(f.agent.list(f.dir, '999999999999999999999'), /游标/);
  await assert.rejects(f.agent.read(read.id.slice(3)), /无效/);
  f.store.savePi({ id: read.id.slice(3), materialized: 1, session_file: join(f.dir, 'missing') });
  await assert.rejects(f.agent.resume(read.id), /原会话文件缺失/);
  assert.equal(f.clients.length, 0);
});

test('pi rejected prompt, uncertain prompt, late settle and concurrent starts do not replay', async t => {
  let behavior = 'reject';
  const f = fixture(t, { prompt: async client => {
    if (behavior === 'reject') throw Object.assign(new Error('rejected'), { rejected: true });
    if (behavior === 'unknown') throw Object.assign(new Error('timeout'), { uncertain: true });
  } });
  const session = await f.agent.create(f.dir);
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'one' }]), /rejected/);
  assert.equal((await f.agent.read(session.id)).turns[0].status, 'failed');
  behavior = 'unknown'; await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'two' }]), /timeout/);
  assert.equal((await f.agent.read(session.id)).status.type, 'unknown');
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'must not repeat' }]), /状态未知/);
  f.clients[0].handlers.event({ type: 'agent_settled' });
  assert.equal((await f.agent.read(session.id)).status.type, 'idle');
  behavior = 'hold';
  const results = await Promise.allSettled([f.agent.start(session.id, [{ type: 'text', text: 'a' }]), f.agent.start(session.id, [{ type: 'text', text: 'b' }])]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const run = (await f.agent.read(session.id)).turns[0].id;
  await f.agent.interruptAndWait(session.id, run);
  assert.deepEqual(f.calls.slice(-2).map(c => c.type), ['clear_queue', 'abort']);
  assert.equal(f.calls.filter(c => c.type === 'prompt').length, 3);
});

test('pi recovery distinguishes vanished, alive and unknown PID without adopting a process', async t => {
  const f = fixture(t); const session = await f.agent.create(f.dir);
  for (const pid of [null, process.pid]) {
    f.store.savePi({ id: session.id.slice(3), state: 'active', run_id: 'old', pid });
    assert.equal((await f.agent.read(session.id)).status.type, 'unknown');
    await assert.rejects(f.agent.resume(session.id), /状态未确认/);
  }
  f.store.savePi({ id: session.id.slice(3), state: 'active', run_id: 'old', pid: 2147483647 });
  assert.equal((await f.agent.read(session.id)).turns[0].status, 'interrupted');
  assert.equal(f.clients.length, 0);
});

test('pi tools reject stale/writable contexts and cancel only the matching Flux request', async t => {
  let resolveFlux; const cancelled = [];
  const flux = { execute: () => new Promise(resolve => { resolveFlux = resolve; }), cancel: (...args) => cancelled.push(args), close() {}, cancelRequest: key => cancelled.push(key) };
  const f = fixture(t, { flux }); const session = await f.agent.create(f.dir, 'read');
  await f.agent.start(session.id, [{ type: 'text', text: 'query' }]); const entry = f.agent.clients.get(session.id);
  const promise = f.agent.tool(session.id, entry, { type: 'god_tool', id: 'tool', runId: entry.run.id, name: 'flux', args: { args: ['list'] } });
  await delay(0); f.agent.forget(session.id, entry.run.id); resolveFlux({ stdout: 'late-secret' }); await promise;
  assert.ok(!JSON.stringify(f.calls).includes('late-secret'));
  assert.ok(cancelled.length);
  f.agent.context = () => ({ active: true, mode: 'write' });
  await f.agent.tool(session.id, entry, { type: 'god_tool', id: 'denied', runId: entry.run.id, name: 'project_query', args: { operation: 'list' } });
  assert.match(f.calls.at(-1).message.error, /失效/);
  f.agent.context = () => ({ active: true, mode: 'read' });
  await f.agent.tool(session.id, entry, { type: 'god_tool', id: 'old-first-delivery', runId: 'previous-run', name: 'flux', args: { args: ['deploy'] } });
  assert.match(f.calls.at(-1).message.error, /失效/);
});

test('pi RPC correlates out-of-order responses and preserves Unicode line separators', async () => {
  const script = `let b='';const rows=[];process.stdin.setEncoding('utf8');process.stdin.on('data',x=>{b+=x;let i;while((i=b.indexOf('\\n'))>=0){rows.push(JSON.parse(b.slice(0,i)));b=b.slice(i+1);if(rows.length===2){for(const r of rows.reverse())process.stdout.write(JSON.stringify({type:'response',id:r.id,success:true,data:r.type+'\\u2028ok'})+'\\n');}}});process.stdin.on('end',()=>process.exit());`;
  const rpc = new PiRpc(process.execPath, ['-e', script], { cwd: process.cwd(), env: {}, timeoutMs: 1000 });
  try { assert.deepEqual(await Promise.all([rpc.request('one'), rpc.request('two')]), ['one\u2028ok', 'two\u2028ok']); }
  finally { await rpc.close(); }
});

function gatewayFixture(t) {
  const f = fixture(t), sessions = new Map(), output = [], starts = [];
  Object.assign(f.config, { maxConcurrentRuns: 20, maxConcurrentPerAgent: 20 }); // Routing isolation, independent of admission limits.
  const agents = ['codex', 'pi'].map(id => ({ id, label: id, available: true, capabilities: { readOnly: true, steer: true, images: true },
    create: async (cwd, mode = 'write') => { const row = { id: (id === 'pi' ? 'pi:' : '') + randomUUID(), cwd, status: { type: 'idle' }, turns: [] }; sessions.set(row.id, row); if (mode === 'read') f.store.markReadThread(row.id); return row; },
    read: async key => { if (!sessions.has(key)) throw new Error('missing'); return sessions.get(key); },
    resume: async key => sessions.get(key), list: async cwd => ({ data: [...sessions.values()].filter(s => s.cwd === cwd && s.id.startsWith('pi:') === (id === 'pi')) }),
    start: async (key, input, accepted) => { const row = sessions.get(key), run = { id: randomUUID(), status: 'inProgress', items: [] }; row.turns.push(run); row.status.type = 'active'; starts.push({ key, input }); accepted(run.id); return run; },
    steer: async (key, runId, input) => starts.push({ key, input }),
    interruptAndWait: async key => { sessions.get(key).status.type = 'idle'; sessions.get(key).turns.at(-1).status = 'interrupted'; },
    interrupt: async key => { sessions.get(key).status.type = 'idle'; sessions.get(key).turns.at(-1).status = 'interrupted'; },
    unsubscribe: async () => {}, close() {}, forget() {},
  }));
  const messenger = { openTopic: async (chatId, rootMessageId) => ({ ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, rootMessageId, topicId: rootMessageId }), send: async (target, text) => output.push({ target, text }), progress: async () => {}, finish: async () => {}, acknowledge: async () => {} };
  messenger.card = async (target, card) => messenger.send(target, card.body.elements.map(element => element.content).join('\n'));
  const gateway = new Gateway({ config: f.config, store: f.store, agents, messenger });
  const incoming = (text, { owner = 'owner', topic, group = 'group', mention = true } = {}) => ({ sender: { sender_type: 'user', sender_id: { open_id: owner } }, message: { message_id: randomUUID(), chat_id: group, chat_type: 'group', thread_id: topic, message_type: 'text', content: JSON.stringify({ text }), mentions: mention ? [{ id: { open_id: 'bot' }, key: '@bot' }] : [] } });
  const input = async (text, options) => { gateway.receive(incoming(text, options)); await gateway.idle(); };
  f.beforeStoreClose.push(() => gateway.close());
  return { ...f, sessions, agents, gateway, messenger, input, output, starts };
}

test('group default changes only new topics; pi topics, old Codex and private contexts stay separate', async t => {
  const f = gatewayFixture(t);
  const settle=async row=>{const thread=f.sessions.get(row.thread_id),turn=thread.turns.at(-1);thread.status.type='idle';turn.status='completed';await f.gateway.agents.get(row.thread_id.startsWith('pi:')?'pi':'codex').eventHandler({type:'completed',sessionId:thread.id,runId:turn.id,status:'completed'});await f.gateway.idle();}; await f.input('/bind p');
  await f.input('/new'); const original = f.store.bindings().at(-1);
  await f.input('/cc pi', { owner: 'member' }); assert.equal(f.store.groupAgent('group'), 'codex');
  await f.input('/cc pi', { mention: false }); assert.equal(f.store.groupAgent('group'), 'codex');
  await f.input('/cc pi'); assert.equal(f.store.groupAgent('group'), 'pi');
  await f.input('/new'); const a = f.store.bindings().at(-1);
  await f.input('/new'); const b = f.store.bindings().at(-1);
  assert.notEqual(a.thread_id, b.thread_id); assert.ok(a.thread_id.startsWith('pi:'));
  assert.equal(f.store.selected(a.target), 'pi');
  await f.input('a', { topic: a.topic_id }); await settle(a); await f.input('b', { topic: b.topic_id }); await settle(b);
  await f.input('/cc codex'); await f.input('old pi', { topic: a.topic_id }); await settle(a); await f.input('old codex', { topic: original.topic_id });
  assert.deepEqual(f.starts.map(s => s.key), [a.thread_id, b.thread_id, a.thread_id, original.thread_id]);
  await f.input('/status ' + a.thread_id); assert.ok(f.output.some(o => o.target?.topicId === a.topic_id && o.text.includes('当前 agent：pi')));
  await f.input('/death ' + a.thread_id); assert.equal(f.store.route(a.thread_id), undefined); assert.ok(f.store.route(b.thread_id));
  await f.input('/resume ' + a.thread_id); assert.equal(f.store.selected(f.store.route(a.thread_id)), 'pi');
  await f.input('/sessions'); assert.ok(f.output.at(-1).text.includes(b.thread_id));
  f.store.select('dm', 'pi'); f.store.bind('dm', 'pi:' + randomUUID()); assert.notEqual(f.store.binding('dm'), f.store.binding(b.target));
  const reopened = new Store(f.dir, f.config); assert.equal(reopened.groupAgent('group'), 'codex'); assert.equal(reopened.binding(b.target), b.thread_id); reopened.close();
});

test('pi group read topics preserve member rules, idle sleep and original backend on wake', async t => {
  const f = gatewayFixture(t); await f.input('/bind p'); await f.input('/cc pi');
  await f.input('', { owner: 'member' }); const empty = f.store.bindings().at(-1);
  await f.input('/ask first', { owner: 'member' }); const spoken = f.store.bindings().at(-1);
  assert.equal(f.store.mode(empty.target), 'read'); assert.ok(spoken.thread_id.startsWith('pi:'));
  f.sessions.get(spoken.thread_id).status.type = 'idle'; f.sessions.get(spoken.thread_id).turns[0].status = 'completed';
  f.gateway.now = () => 400000;
  for (const entry of f.gateway.readTopics.values()) entry.lastActivity = 0;
  await f.gateway.sleepIdleReadTopics(); assert.equal(f.store.readWake(empty.thread_id), 1);
  await f.input('/cc codex'); await f.input('wake', { owner: 'member', topic: empty.topic_id });
  const replacement = f.store.binding(empty.target); assert.ok(replacement.startsWith('pi:')); assert.notEqual(replacement, empty.thread_id);
  assert.equal(f.store.threadMode(replacement), 'read');
  await f.input('continue', { owner: 'member', topic: spoken.topic_id }); assert.equal(f.store.binding(spoken.target), spoken.thread_id);
  const count = f.starts.length; await f.input('/stop', { owner: 'member', topic: spoken.topic_id }); assert.equal(f.starts.length, count);
  await f.input('/new'); const writable = f.store.bindings().at(-1); await f.input('deny', { owner: 'member', topic: writable.topic_id }); assert.equal(f.starts.length, count);
  await f.input('/cc pi', { topic: spoken.topic_id }); assert.match(f.output.at(-1).text, /群话题固定/);
});


test('pi malformed protocol values and throwing event consumers are isolated to the child', async () => {
  for (const value of ['null', '[]', '{"type":"message_end","message":{"role":"assistant","content":{}}}']) {
    let exited = false;
    const rpc = new PiRpc(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(value + '\n')});setInterval(()=>{},1000);`], {
      cwd: process.cwd(), env: {}, timeoutMs: 1000, event: () => { throw new Error('invalid event shape'); }, exited: () => { exited = true; },
    });
    await rpc.done; assert.equal(exited, true); assert.equal(rpc.closed, true);
    await assert.rejects(rpc.request('get_state'), /关闭/);
  }
});


test('rejected prompt with unconfirmed token release stays unknown and stoppable', async t => {
  let rejectRelease = true;
  const f = fixture(t, {
    prompt: async () => { throw Object.assign(new Error('prompt rejected'), { rejected: true }); },
    control: async type => { if (type === 'god_release' && rejectRelease) throw new Error('release timed out'); },
  });
  const session = await f.agent.create(f.dir);
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'rejected' }]), /prompt rejected/);
  assert.equal((await f.agent.read(session.id)).status.type, 'unknown');
  assert.ok(f.agent.clients.get(session.id).run);
  await assert.rejects(f.agent.start(session.id, [{ type: 'text', text: 'cannot repeat' }]), /状态未知/);
  rejectRelease = false;
  await f.agent.interruptAndWait(session.id, (await f.agent.read(session.id)).turns[0].id);
  assert.equal((await f.agent.read(session.id)).status.type, 'idle');
});

test('Gateway preserves known-unsubmitted evidence for rejected and uncertain set_model preparation', async t => {
  for (const rejected of [true, false]) await t.test(rejected ? 'set_model rejected' : 'set_model failed before prompt', async t => {
    const f = fixture(t, { setModel: () => { throw Object.assign(new Error('model preparation failed'), { rejected }); } });
    const session = await f.agent.create(f.dir);
    await f.agent.resume(session.id);
    f.clients[0].fail = () => {};
    f.store.select('owner', 'pi'); f.store.bind('owner', session.id);
    f.store.setSessionModel(session.id, 'fixture/chosen');
    const output = [];
    const gateway = new Gateway({ config: f.config, store: f.store, agents: [f.agent], log() {}, messenger: {
      async send(target, text) { output.push(text); },
      async card(target, card) { output.push(JSON.stringify(card)); },
    } });
    const messageId = `model-preparation-${rejected}`;
    gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
      message_id: messageId, chat_id: 'owner', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'run this task' }),
    } });
    await gateway.idle();
    const input = f.store.input(messageId), run = f.store.runRecord(input.runId);
    assert.equal(input.phase, 'failed'); assert.equal(input.submissionPhase, 'not_submitted');
    assert.equal(input.failureCode, 'preparation_failed'); assert.equal(input.turnId, undefined);
    assert.equal(run.state, 'failed'); assert.equal(gateway.runs.slots.size, 0);
    assert.ok(!f.calls.some(call => ['god_begin', 'prompt'].includes(call.type)));
    assert.ok(output.some(text => text.includes('本条输入未提交给模型')));
    gateway.runs.close();
  });
});

test('Gateway does not classify a post-god_begin prompt timeout as unsubmitted preparation', async t => {
  const f = fixture(t, { prompt: () => { throw new Error('prompt response lost'); } });
  const session = await f.agent.create(f.dir); f.store.select('owner', 'pi'); f.store.bind('owner', session.id);
  const output = [];
  const gateway = new Gateway({ config: f.config, store: f.store, agents: [f.agent], log() {}, messenger: {
    async send(target, text) { output.push(text); }, async card(target, card) { output.push(JSON.stringify(card)); },
  } });
  gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
    message_id: 'post-begin-lost', chat_id: 'owner', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'run this task' }),
  } });
  await gateway.idle();
  const input = f.store.input('post-begin-lost'), run = f.store.runRecord(input.runId);
  assert.equal(input.phase, 'accepted'); assert.equal(run.state, 'unknown');
  assert.equal(gateway.runs.slots.has(run.id), true);
  assert.ok(f.calls.some(call => call.type === 'god_begin')); assert.ok(f.calls.some(call => call.type === 'prompt'));
  assert.ok(!output.some(text => text.includes('本条输入未提交给模型')));
  gateway.runs.close();
});

test('Pi reserved ID does not acknowledge rejected or failed prompt; successful prompt retains receipt', async t => {
  for (const outcome of ['rejected', 'failed', 'success']) await t.test(outcome, async t => {
    const f = fixture(t, { prompt: () => {
      if (outcome !== 'success') throw Object.assign(new Error('prompt failed'), { rejected: outcome === 'rejected' });
    } });
    const session = await f.agent.create(f.dir); f.store.select('owner', 'pi'); f.store.bind('owner', session.id);
    const receipts = [];
    const gateway = new Gateway({ config: f.config, store: f.store, agents: [f.agent], log() {}, messenger: {
      async send() {}, async card() {}, async acknowledge(id) { receipts.push(id); },
    } });
    gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
      message_id: outcome, chat_id: 'owner', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'task' }),
    } });
    await gateway.idle();
    assert.ok(f.store.input(outcome).turnId);
    assert.equal(f.calls.filter(call => call.type === 'prompt').length, 1);
    assert.equal(receipts.length, outcome === 'success' ? 1 : 0);
    gateway.runs.close();
  });
});

test('disabled Pi worker declaration and forged IPC share the same allowlist',async t=>{
 let calls=0;const f=fixture(t,{flux:{execute:async()=>{calls++;return{};},cancel(){},close(){}}});f.agent.toolPolicy=()=>({fluxEnabled:false});
 const session=await f.agent.create(f.dir,'read');const turn=await f.agent.start(session.id,[{type:'text',text:'query'}]);
 assert.equal(f.clients[0].options.fluxEnabled,false);
 const entry=f.agent.clients.get(session.id);
 await f.agent.tool(session.id,entry,{type:'god_tool',id:'forged',runId:turn.id,name:'flux',args:{args:[]}});
 assert.equal(calls,0);assert.ok(f.calls.find(x=>x.type==='ipc'&&x.message.id==='forged').message.error);
});
