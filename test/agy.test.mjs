import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgyAgent, agyEnvironment, resolveAgyBin } from '../src/agents/agy.mjs';
import { AgentDiscovery } from '../src/agents/discovery.mjs';
import { loadConfig } from '../src/config.mjs';
import { Gateway } from '../src/gateway.mjs';
import { doctor } from '../src/health.mjs';
import { Scheduler, validateTask } from '../src/scheduler.mjs';
import { Store } from '../src/store.mjs';

const summary = { goal: '交接目标', progress: '当前进度', changes: '代码改动', verification: '测试已通过', remaining: '待审查' };
const prompt = text => [{ type: 'text', text }];
const owner = { senderId: 'owner', chatType: 'p2p' };

function fakeAcp(executable, trace, behavior) {
  writeFileSync(executable, '#!' + process.execPath + '\n' + `
const { appendFileSync, existsSync } = require('node:fs');
const { createInterface } = require('node:readline');
const trace = ${JSON.stringify(trace)}, behavior = ${JSON.stringify(behavior)};
const record = row => appendFileSync(trace, JSON.stringify(row) + '\\n');
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const reply = (id, result = {}) => send({ id, result });
const update = value => send({ method: 'session/update', params: { sessionId: 'native-agy', update: value } });
const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
let waiting, permissionId = 0;
const permission = kind => send({ method: 'session/request_permission', id: 'permission-' + ++permissionId, params: {
  toolCall: { kind }, options: [...(kind === 'other' ? [] : [{ kind: 'reject_once', optionId: 'no' }]),
    { kind: 'allow_once', optionId: 'yes' }, { kind: 'allow_always', optionId: 'always' }]
} });
record({ args: process.argv.slice(2), cwd: process.cwd(), botSecret: process.env.FEISHU_APP_SECRET ?? null, pid: process.pid });
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  record(msg);
  if (msg.method === 'initialize') {
    if (behavior !== 'timeout') reply(msg.id, { protocolVersion: 1 });
  } else if (msg.method === 'session/new') {
    reply(msg.id, { sessionId: behavior === 'bad-new' ? null : 'native-agy', models: { currentModelId: behavior === 'bad-model' ? 'two models' : 'gemini-default' } });
  } else if (msg.method === 'session/resume') {
    reply(msg.id, behavior === 'bad-resume' ? { sessionId: 'wrong-id' } : {});
  } else if (['session/set_model', 'session/set_mode', 'session/close'].includes(msg.method)) {
    reply(msg.id);
    if (behavior === 'slow-exit' && msg.method === 'session/close') setTimeout(() => {}, 1000);
  } else if (msg.method === 'session/prompt') {
    const text = msg.params.prompt[0].text;
    if (text === 'inspect-permissions') {
      waiting = msg.id;
      for (const kind of ['read', 'search', 'think', 'edit', 'execute', 'fetch', 'other', undefined]) permission(kind);
      return;
    }
    if (text === 'empty-result') { reply(msg.id); return; }
    if (text === 'wait-for-frame' || text === 'wait-for-close') {
      if (text === 'wait-for-close') process.on('SIGTERM', () => {});
      update({ sessionUpdate: 'usage_update', used: 1, size: 2 });
      return;
    }
    if (text === 'automatic-continuation') {
      chunk('原任务自然结束');
      update({ sessionUpdate: 'usage_update', used: 80, size: 100 });
      const timer = setInterval(() => {
        if (!existsSync(trace + '.continue')) return;
        clearInterval(timer);
        reply(msg.id, { stopReason: 'end_turn' });
      }, 10);
      return;
    }
    if (text === 'cancel') { waiting = msg.id; permission(); return; }
    if (text === 'rpc-error') { send({ id: msg.id, error: { code: -32000, message: 'fake RPC failure' } }); return; }
    if (text.startsWith('请只根据本会话') || text.startsWith('只生成接棒摘要')) {
      chunk(${JSON.stringify(JSON.stringify(summary))});
    } else {
      const line = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一' } } } }) + '\\n';
      process.stdout.write(line.slice(0, 31));
      process.stdout.write(line.slice(31));
      chunk('段');
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: '读取文件', status: 'pending' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'in_progress' });
      if (text !== 'pending-tool') update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' });
      chunk('最终回复');
      update({ sessionUpdate: 'usage_update', used: 9, size: 30 });
    }
    reply(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 3, thoughtTokens: 1, totalTokens: 17 } });
  } else if (msg.method === 'session/cancel') {
    if (waiting) permission();
  } else if (msg.id === 'permission-1') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'permission-tool', status: 'completed' });
  } else if (msg.id === 'permission-2' && permissionId === 2) {
    reply(waiting, { stopReason: 'cancelled' });
  } else if (msg.id === 'permission-8') {
    reply(waiting, { stopReason: 'end_turn' });
  }
});
`, { mode: 0o700 });
}

function fixture(t, { behavior, timeoutMs, agyModel, home } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-agy-'))), cwd = join(dir, 'project');
  const agyBin = join(dir, 'agy'), trace = join(dir, 'rpc.jsonl'), stateDir = join(dir, 'state');
  mkdirSync(cwd);
  fakeAcp(agyBin, trace, behavior);
  const config = { appId: 'cli_app', ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: cwd }, stateDir, agyBin, agyModel };
  const store = new Store(stateDir, config);
  const spawns = [];
  const env = { HOME: home ?? dir, FEISHU_APP_SECRET: 'bot-secret' };
  const agent = new AgyAgent({ config, store, env, timeoutMs, log() {}, spawnFn: (file, args, options) => {
    spawns.push(options);
    return spawn(file, args, options);
  } });
  const events = [];
  agent.eventHandler = async event => { events.push(event); };
  t.after(async () => { await agent.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, cwd, config, store, agent, events, spawns, env, trace, calls: () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) };
}

test('AGY environment is an exact whitelist and executable search excludes project paths and aliases', t => {
  const { config, dir, cwd, env } = fixture(t);
  const keys = 'PATH HOME USER TMPDIR LANG LC_ALL HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy NODE_EXTRA_CA_CERTS GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT GOOGLE_CLOUD_LOCATION'.split(' ');
  const allowed = Object.fromEntries(keys.map(key => [key, key.toLowerCase()]));
  assert.deepEqual(agyEnvironment({ ...allowed, FEISHU_APP_SECRET: 'secret', GITHUB_TOKEN: 'token', UNKNOWN_SECRET: 'other' }), allowed);

  const blocked = join(cwd, 'agy'), alias = join(dir, 'alias'), local = join(dir, '.local/bin');
  writeFileSync(blocked, '', { mode: 0o700 });
  mkdirSync(alias); symlinkSync(blocked, join(alias, 'agy'));
  mkdirSync(local, { recursive: true }); symlinkSync(config.agyBin, join(local, 'agy'));
  const path = { ...env, PATH: [cwd, alias].join(delimiter) };
  assert.equal(resolveAgyBin({ projects: config.projects }, path), config.agyBin);
  assert.equal(resolveAgyBin({ projects: config.projects, agyBin: join(alias, 'agy') }, path), blocked);
  assert.equal(resolveAgyBin({ agyBin: 'agy' }, path), null);
  assert.equal(resolveAgyBin({ agyBin: cwd }, path), null);
  assert.equal(resolveAgyBin({ agyBin: join(dir, 'missing') }, path), null);
  const notExecutable = join(dir, 'not-executable');
  writeFileSync(notExecutable, '', { mode: 0o600 });
  assert.equal(resolveAgyBin({ agyBin: notExecutable }, path), null);
});

test('AGY persists lazy sessions, resumes by native ID, and streams ordered ACP events and images', async t => {
  const { agent, cwd, store, events, calls, spawns } = fixture(t);
  let validated;
  const session = await agent.create(cwd, 'write', { validateCreated: value => { validated = value; } });
  const key = session.id.slice(4);
  assert.match(session.id, /^agy:[a-f0-9-]{36}$/);
  assert.equal(validated.id, session.id);
  assert.deepEqual(session.turns, []);
  assert.equal(store.agySession(key).materialized, 0);
  assert.equal(store.agySession(key).native_id, null);
  assert.equal((await agent.list(cwd)).data[0].id, session.id);
  assert.equal((await agent.read(session.id, false)).turns, undefined);
  await assert.rejects(agent.list(cwd, 'bad'), /历史游标/);

  let accepted;
  const turn = await agent.start(session.id, [...prompt('task'), { type: 'image', url: 'data:image/webp;base64,YWJjZA==' }], id => { accepted = id; });
  assert.deepEqual(turn, { id: accepted, status: 'inProgress', items: [] });
  await agent.runs.get(session.id).done;
  const first = calls();
  assert.deepEqual(first[0].args, ['acp', '--stdio', '--dangerously-skip-permissions']);
  assert.equal(first[0].cwd, cwd);
  assert.equal(first[0].botSecret, null);
  assert.equal(spawns[0].detached, false);
  assert.deepEqual(first.slice(1).map(row => row.method), ['initialize', 'session/new', 'session/prompt', 'session/close']);
  assert.deepEqual(first[1].params, { protocolVersion: 1, clientCapabilities: {} });
  assert.deepEqual(first[2].params, { cwd, mcpServers: [] });
  assert.deepEqual(first[3].params, { sessionId: 'native-agy', prompt: [...prompt('task'), { type: 'image', mimeType: 'image/webp', data: 'YWJjZA==' }] });
  assert.deepEqual(first[4].params, { sessionId: 'native-agy' });
  assert.deepEqual(events.map(event => event.type), ['message', 'progress', 'contextHealth', 'message', 'usage', 'completed']);
  assert.deepEqual(events.filter(event => event.type === 'message').map(event => event.text), ['第一段', '最终回复']);
  assert.equal(events[1].text, 'AGY 正在执行：读取文件');
  const { source, quality, model, usedTokens, limitTokens, ratio } = events[2].contextHealth;
  assert.deepEqual({ source, quality, model, usedTokens, limitTokens, ratio }, { source: 'agy_context', quality: 'backend_estimate', model: 'gemini-default', usedTokens: 9, limitTokens: 30, ratio: 0.3 });
  assert.deepEqual(events[4].usage, { scope: 'turn', inputTokens: 12, outputTokens: 5, cachedInputTokens: 2, cacheWriteInputTokens: 3, reasoningOutputTokens: 1, totalTokens: 17, costUsd: null });
  assert.deepEqual((await agent.resume(session.id)).turns, [{ id: accepted, status: 'completed', items: [{ type: 'agentMessage', text: '最终回复' }] }]);
  assert.equal(store.agySession(key).native_id, 'native-agy');
  assert.equal(store.agySession(key).materialized, 1);
  assert.equal(store.agySession(key).last_model, 'gemini-default');

  await agent.start(session.id, prompt('next'), undefined, 'gemini-chosen');
  await agent.runs.get(session.id).done;
  const next = calls().slice(first.length + 1);
  assert.deepEqual(next.map(row => row.method), ['initialize', 'session/resume', 'session/set_model', 'session/prompt', 'session/close']);
  assert.deepEqual(next[1].params, { sessionId: 'native-agy', cwd, mcpServers: [] });
  assert.deepEqual(next[2].params, { sessionId: 'native-agy', modelId: 'gemini-chosen' });
  assert.equal((await agent.read(session.id)).model, 'gemini-chosen');
  for (let i = 0; i < 10; i++) await agent.create(cwd);
  assert.equal((await agent.list(cwd)).nextCursor, '10');
  assert.equal((await agent.list(cwd, '10')).data.length, 1);
});

test('AGY rejects unsupported modes and input, gates permission, and cancels owned turns', async t => {
  const { agent, cwd, events, calls } = fixture(t, { agyModel: 'gemini-configured' });
  await assert.rejects(agent.create(cwd, 'read'), /不支持只读对话模式/);
  await assert.rejects(agent.steer(), /不支持执行中追加/);
  assert.throws(() => agent.respond(), /没有可处理的审批/);
  await assert.rejects(agent.create(cwd, 'write', { validateCreated: async () => {} }), /同步/);
  assert.deepEqual((await agent.list(cwd)).data, []);
  const { id } = await agent.create(cwd);
  assert.equal(await agent.configuredModel(cwd), 'gemini-configured');
  assert.equal(await agent.configuredModel(cwd, 'gemini-explicit'), 'gemini-explicit');
  await assert.rejects(agent.start(id, []), /无效 AGY 输入/);
  await assert.rejects(agent.start(id, [{ type: 'image', url: 'https://example.test/image.png' }]), /无效 AGY 输入/);
  await assert.rejects(agent.start(id, prompt('task'), undefined, 'two models'), /模型名称/);
  agent.context = () => ({ mode: 'write', active: true });
  const { promise: permitted, resolve: permissionReceived } = Promise.withResolvers();
  agent.eventHandler = async event => { events.push(event); if (event.type === 'progress') permissionReceived(); };
  const active = await agent.start(id, prompt('cancel'));
  await assert.rejects(agent.start(id, prompt('parallel')), /仍在执行/);
  await assert.rejects(agent.interrupt(id, 'other-turn'), /无法确认/);
  await permitted;
  await agent.interruptAndWait(id, active.id);
  const messages = calls();
  const cancel = messages.find(row => row.method === 'session/cancel');
  assert.deepEqual(cancel, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'native-agy' } });
  assert.deepEqual(messages.find(row => row.id === 'permission-1').result, { outcome: { outcome: 'selected', optionId: 'yes' } });
  assert.deepEqual(messages.find(row => row.id === 'permission-2').result, { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.deepEqual(messages.find(row => row.method === 'session/set_model').params, { sessionId: 'native-agy', modelId: 'gemini-configured' });
  assert.equal(events.at(-1).status, 'interrupted');
  assert.equal((await agent.read(id)).turns[0].status, 'interrupted');
});

test('AGY inspect uses plan mode and permits only active read, search and think calls', async t => {
  const { agent, cwd, calls, events } = fixture(t);
  agent.context = () => ({ mode: 'inspect', active: true });
  const { id } = await agent.create(cwd, 'inspect');
  assert.equal(agent.capabilities.inspect, true);
  await agent.start(id, prompt('inspect-permissions'));
  await agent.runs.get(id).done;
  const first = calls();
  assert.deepEqual(first[0].args, ['acp', '--stdio']);
  assert.deepEqual(first.filter(row => row.method).map(row => row.method), ['initialize', 'session/new', 'session/set_mode', 'session/prompt', 'session/close']);
  assert.deepEqual(first.find(row => row.method === 'session/set_mode').params, { sessionId: 'native-agy', modeId: 'plan' });
  assert.deepEqual(first.filter(row => row.result).map(row => row.result.outcome), [
    ...['yes', 'yes', 'yes', 'no', 'no', 'no'].map(optionId => ({ outcome: 'selected', optionId })),
    { outcome: 'cancelled' }, { outcome: 'selected', optionId: 'no' },
  ]);
  assert.equal(events.at(-1).status, 'completed');

  agent.context = () => ({ mode: 'inspect', active: false });
  await agent.start(id, prompt('inspect-permissions'));
  await agent.runs.get(id).done;
  const resumed = calls().slice(first.length);
  assert.deepEqual(resumed[0].args, ['acp', '--stdio']);
  assert.deepEqual(resumed.filter(row => row.method).map(row => row.method), ['initialize', 'session/resume', 'session/set_model', 'session/set_mode', 'session/prompt', 'session/close']);
  assert.equal(resumed.find(row => row.id === 'permission-1').result.outcome.optionId, 'no');
});

test('AGY auto-detects and caches the native default without prompting or creating a gateway session', async t => {
  const { agent, cwd, calls, store } = fixture(t);
  assert.equal(await agent.configuredModel(cwd), 'gemini-default');
  assert.equal(await agent.configuredModel(cwd), 'gemini-default');
  assert.equal(await agent.configuredModel(cwd, 'gemini-explicit'), 'gemini-explicit');
  const trace = calls();
  assert.deepEqual(trace[0].args, ['acp', '--stdio']);
  assert.deepEqual(trace.slice(1).map(row => row.method), ['initialize', 'session/new', 'session/close']);
  assert.deepEqual(trace[2].params, { cwd, mcpServers: [] });
  assert.deepEqual(trace[3].params, { sessionId: 'native-agy' });
  assert.deepEqual(store.agySessions(cwd), []);
});

test('AGY model probing accepts a close reply after six seconds without waiting for process exit', async t => {
  const { agent, cwd, calls } = fixture(t, { behavior: 'slow-exit', timeoutMs: 9000 });
  const spawn = t.mock.method(agent, 'spawnFn');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const probe = agent.configuredModel(cwd);
  t.mock.timers.tick(6001);
  assert.equal(await probe, 'gemini-default');
  assert.equal(calls().at(-1).method, 'session/close');
  assert.equal(spawn.mock.calls[0].result.killed, true);
});

test('AGY model probing returns null for an invalid ID or an unresponsive handshake', async t => {
  const invalid = fixture(t, { behavior: 'bad-model' });
  assert.equal(await invalid.agent.configuredModel(invalid.cwd), null);
  assert.equal(invalid.calls().at(-1).method, 'session/close');

  const unresponsive = fixture(t, { behavior: 'timeout', timeoutMs: 200 });
  assert.equal(await unresponsive.agent.configuredModel(unresponsive.cwd), null);
});

test('AGY ignores legacy persisted default model placeholder when starting without an explicit model', async t => {
  const { agent, cwd, calls, store } = fixture(t);
  agent.context = () => ({ mode: 'write', active: true });
  const { id } = await agent.create(cwd, 'write', { model: 'default' });
  await agent.start(id, prompt('task'));
  await agent.runs.get(id).done;
  assert.equal(calls().some(row => row.method === 'session/set_model'), false);
  assert.equal(store.agySession(id.slice(4)).last_model, 'gemini-default');
});

test('managed AGY saves process group and tool transitions, and refuses closure without tool terminal evidence', { skip: process.platform === 'win32' }, async t => {
  const { agent, cwd, store, spawns, calls, events } = fixture(t);
  const evidence = [];
  agent.context = () => ({ mode: 'write', active: true, managedExecution: { evidence: evidence.at(-1), persist: value => { evidence.push(value); } } });
  const { id } = await agent.create(cwd);
  const turn = await agent.start(id, prompt('managed'));
  await assert.rejects(agent.assertExecutionEnded(id, turn.id), { code: 'execution_children_unknown' });
  await agent.runs.get(id).done;
  assert.equal(spawns[0].detached, true);
  const pid = calls()[0].pid;
  assert.deepEqual(evidence[0], { turnId: turn.id, processGroupId: null, pendingTaskIds: [], pendingToolUseIds: [] });
  assert.deepEqual(evidence.slice(1).map(row => [row.processGroupId, row.pendingToolUseIds, row.settledStatus]),
    [[pid, [], undefined], [pid, ['tool-1'], undefined], [pid, ['tool-1'], undefined], [pid, [], undefined], [pid, [], 'completed']]);
  assert.equal(store.agySession(id.slice(4)).pid, null);
  await agent.assertExecutionEnded(id, turn.id);

  const pending = await agent.start(id, prompt('pending-tool'));
  await agent.runs.get(id).done;
  assert.deepEqual(evidence.at(-1).pendingToolUseIds, ['tool-1']);
  assert.equal(evidence.at(-1).settledStatus, undefined);
  assert.equal(events.at(-1).status, 'unknown');
  assert.equal((await agent.read(id)).status.type, 'unknown');
  await assert.rejects(agent.assertExecutionEnded(id, pending.id), { code: 'execution_children_unknown' });
});

test('AGY refuses invalid native IDs without replay and settles RPC errors', async t => {
  const initial = fixture(t, { behavior: 'bad-new' });
  const empty = await initial.agent.create(initial.cwd);
  await assert.rejects(initial.agent.start(empty.id, prompt('never submitted')), /执行连接失败/);
  await initial.agent.runs.get(empty.id)?.done;
  assert.equal(initial.store.agySession(empty.id.slice(4)).materialized, 0);
  assert.deepEqual(initial.calls().slice(1).map(row => row.method), ['initialize', 'session/new']);

  const resumed = fixture(t, { behavior: 'bad-resume' });
  const prior = await resumed.agent.create(resumed.cwd);
  await resumed.agent.start(prior.id, prompt('rpc-error'));
  await resumed.agent.runs.get(prior.id).done;
  assert.equal(resumed.events.at(-1).status, 'failed');
  await assert.rejects(resumed.agent.start(prior.id, prompt('never submitted')), /执行连接失败/);
  await resumed.agent.runs.get(prior.id)?.done;
  assert.equal(resumed.store.agySession(prior.id.slice(4)).native_id, 'native-agy');
  assert.equal(resumed.calls().filter(row => row.method === 'session/prompt').length, 1);
  assert.equal(resumed.calls().at(-1).method, 'session/resume');
});

test('AGY handshake timeout rejects acceptance, does not issue a prompt, and settles as failed once the process exits', async t => {
  const { agent, cwd, store, calls, events } = fixture(t, { behavior: 'timeout', timeoutMs: 1000 });
  const { id } = await agent.create(cwd);
  await assert.rejects(agent.start(id, prompt('never submitted')), /接收任务超时/);
  await agent.runs.get(id)?.done;
  assert.equal(events.at(-1).status, 'failed');
  assert.equal(store.agySession(id.slice(4)).run_status, 'failed');
  assert.equal((await agent.read(id)).status.type, 'idle');
  assert.deepEqual(calls().slice(1).map(row => row.method), ['initialize']);
});

test('AGY rejects an empty prompt result', async t => {
  const { agent, cwd, events } = fixture(t);
  const { id } = await agent.create(cwd);
  await agent.start(id, prompt('empty-result'));
  await agent.runs.get(id).done;
  assert.equal(events.at(-1).status, 'failed');
});

test('AGY rejects an oversized unterminated frame', { timeout: 10000 }, async t => {
  const { agent, cwd, events } = fixture(t);
  const { id } = await agent.create(cwd);
  const ready = Promise.withResolvers(), diagnostics = [];
  agent.log = line => diagnostics.push(JSON.parse(line));
  agent.eventHandler = async event => { events.push(event); if (event.type === 'contextHealth') ready.resolve(); };
  await agent.start(id, prompt('wait-for-frame'));
  const { child, done } = agent.runs.get(id);
  try {
    await ready.promise;
    child.stdout.emit('data', 'x'.repeat(48 * 1024 * 1024 + 1));
    assert.equal(await Promise.race([done.then(() => true), delay(4500, false, { ref: false })]), true);
    assert.equal(events.at(-1).status, 'failed');
    assert.ok(diagnostics.some(row => row.event === 'agy.execution_failed' && row.error === 'AGY 协议输出超出单帧大小限制。'));
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('AGY close terminates a managed child that ignores cancel and SIGTERM', { timeout: 8000, skip: process.platform === 'win32' }, async t => {
  const { agent, cwd, store, calls } = fixture(t);
  const { id } = await agent.create(cwd);
  const ready = Promise.withResolvers();
  const managedExecution = { evidence: null, persist(evidence) { this.evidence = evidence; } };
  agent.context = () => ({ active: true, managedExecution });
  agent.eventHandler = async event => { if (event.type === 'contextHealth') ready.resolve(); };
  await agent.start(id, prompt('wait-for-close'));
  const { child } = agent.runs.get(id);
  try {
    await ready.promise;
    agent.timeoutMs = 1000;
    assert.equal(await Promise.race([agent.close().then(() => true), delay(4000, false, { ref: false })]), true);
    assert.ok(calls().some(row => row.method === 'session/cancel'));
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(store.agySession(id.slice(4)).run_status, 'interrupted');
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('private Gateway switches to AGY, applies model selection, sends messages, and prepares handoff', async t => {
  const { config, store, agent, calls } = fixture(t);
  const output = [];
  const push = async (kind, target, value) => {
    const receipt = { messageId: 'msg-' + (output.length + 1), receiptTarget: store.target(target) };
    output.push({ kind, value, ...receipt });
    return receipt;
  };
  const messenger = {
    send: (target, value) => push('text', target, value), card: (target, value) => push('card', target, value),
    progress: async () => {}, finish: async () => {},
  };
  const codex = { id: 'codex', label: 'Codex', available: true, capabilities: {}, forget() {}, close() {} };
  const gateway = new Gateway({ config, store, agents: [codex, agent], messenger, log() {} });
  try {
    const dispatch = text => gateway.dispatch('dm', text, owner);
    await dispatch('/cc agy');
    assert.equal(store.selected('dm'), 'agy');
    await dispatch('/new p');
    const id = store.binding('dm');
    assert.match(id, /^agy:/);
    await dispatch('/model gemini-chat');
    assert.equal(store.sessionModel(id), 'gemini-chat');
    await dispatch('执行聊天任务');
    await agent.runs.get(id)?.done;
    await gateway.idle();
    assert.equal(store.runsForSession(id)[0].state, 'completed');
    assert.equal(calls().find(row => row.method === 'session/set_model').params.modelId, 'gemini-chat');
    assert.match(JSON.stringify(output), /最终回复/);
    await dispatch('/death');
    await dispatch('/resume ' + id);
    assert.equal(store.binding('dm'), id);
    await dispatch('/handoff');
    assert.match(JSON.stringify(output.at(-1).value), /准备 Agent 交接/);
    assert.match(JSON.stringify(output.at(-1).value), /"value":"codex"/);
    const scope = gateway.management.scope('dm', owner);
    await gateway.handoffs.prepare(scope, { sourceId: id, bindingRevision: store.sessionMetadata(id).binding_revision }, { agent: 'codex', task: '审查改动' });
    await agent.runs.get(id)?.done;
    await gateway.idle();
    const handoff = store.handoffRecords()[0];
    assert.equal(handoff.state, 'ready');
    assert.equal(handoff.sourceId, id);
    assert.equal(handoff.backend, 'codex');
    assert.deepEqual(handoff.summary, summary);
    assert.equal(store.binding('dm'), id);
  } finally { gateway.runs.close(); await gateway.close(); }
});

test('Scheduler runs AGY with its default adapter and sends a report', async t => {
  const { config, store, calls } = fixture(t, { agyModel: 'gemini-schedule', home: process.env.HOME ?? homedir() });
  const cards = [];
  const scheduler = new Scheduler({
    config, store, tasksDir: join(config.stateDir, 'tasks'), log() {},
    messenger: { card: async (_target, card) => { cards.push(card); } },
  });
  try {
    const task = validateTask({ id: 'agy-task', project: 'p', agent: 'agy', schedule: '0 7 * * *', prompt: async () => '定时任务内容' }, config);
    scheduler.tasks.set(task.id, task);
    const create = t.mock.method(scheduler.runs, 'create');
    await scheduler.runNow(task.id);
    const saved = scheduler.state[task.id], run = store.runRecord(saved.activeRunId);
    assert.equal(saved.lastStatus, 'completed', saved.lastError);
    assert.equal(run.backend, 'agy');
    assert.equal(create.mock.calls[0].arguments[0].model, 'gemini-schedule');
    assert.equal(run.model, 'gemini-schedule');
    assert.equal(store.agySession(run.sessionId.slice(4)).last_model, 'gemini-schedule');
    assert.deepEqual(calls().find(row => row.method === 'session/prompt').params.prompt[0], prompt('定时任务内容')[0]);
    assert.match(JSON.stringify(cards), /最终回复/);
  } finally { await scheduler.close(); scheduler.runs.close(); }
});

test('AGY usage at 80% drains naturally before summarizing and binding a successor', { timeout: 10000 }, async t => {
  const { config, store, agent, trace, calls } = fixture(t, { agyModel: 'gemini-fixture' });
  const send = async target => ({ messageId: 'receipt', receiptTarget: store.target(target) });
  const gateway = new Gateway({ config, store, agents: [agent], messenger: { send, card: send, progress: async () => {}, finish: async () => {} }, log() {} });
  const draining = Promise.withResolvers(), states = [];
  const transition = store.transitionContinuation.bind(store);
  const adopt = t.mock.method(store, 'adoptContinuation');
  store.transitionContinuation = (id, revision, state, ...args) => {
    const op = transition(id, revision, state, ...args);
    states.push(state);
    if (state === 'draining') draining.resolve(op.id);
    return op;
  };
  try {
    await gateway.dispatch('dm', '/cc agy', owner);
    await gateway.dispatch('dm', '/new p', owner);
    const sourceId = store.binding('dm'), text = 'automatic-continuation', messageId = 'agy-continuation-input';
    gateway.inputs.claim({ messageId, senderId: 'owner', text }, 'dm');
    await gateway.submitInput('dm', text, { messageId });
    const done = agent.runs.get(sourceId).done;
    const opId = await Promise.race([draining.promise, delay(5000, null, { ref: false })]);
    writeFileSync(trace + '.continue', '');
    assert.ok(opId, '80% context observation did not request a continuation');
    await done;
    await gateway.idle();
    const op = store.continuation(opId);
    assert.equal(op.checkpointIntent, undefined);
    assert.deepEqual(states.slice(0, 4), ['draining', 'summarizing', 'prepared', 'creating']);
    assert.equal(adopt.mock.calls[0].result.state, 'bound');
    assert.equal(op.state, 'active');
    assert.equal(store.binding('dm'), op.targetSessionId);
    assert.notEqual(op.targetSessionId, sourceId);
    assert.equal(calls().filter(row => row.method === 'session/prompt' && row.params.prompt[0].text.startsWith('只生成接棒摘要')).length, 1);
  } finally { writeFileSync(trace + '.continue', ''); gateway.runs.close(); await gateway.close(); }
});

test('discovery exposes the AGY CLI with supported metadata history reader and honest profile checks', async t => {
  const { config, dir, env, agent } = fixture(t);
  const discovery = new AgentDiscovery({ config, agents: new Map([['agy', agent]]), env, probe: async () => ({ stdout: '1.2.3' }) });
  const rows = (await discovery.refresh()).filter(row => row.backend === 'agy');
  assert.ok(rows.every(row => row.kind === 'cli'));
  const row = rows.find(row => row.selected);
  assert.deepEqual({ kind: row.kind, source: row.source, installed: row.installed, selected: row.selected, connection: row.connection },
    { kind: 'cli', source: 'configured', installed: 'installed', selected: true, connection: 'ready' });
  assert.equal(agent.discoveryIdentity().profileRoot, join(dir, '.gemini/antigravity-cli'));
  assert.equal(discovery.instances.get(row.id).profileRoot, agent.discoveryIdentity().profileRoot);
  assert.deepEqual(row.capabilities.history, { status: 'supported', reason: 'metadata_only_reader' });
  const history = await discovery.discover({ projectId: 'p', instanceId: row.id });
  assert.deepEqual(history.data, []);
  assert.deepEqual(history.issues, ['profile_unavailable']);
  mkdirSync(join(dir, '.gemini'));
  symlinkSync(join(dir, 'project'), agent.profileRoot);
  assert.equal(agent.discoveryIdentity(), null);
});

test('config accepts AGY binary, model and write sources, and doctor leaves absent AGY unverified', async t => {
  const { config, dir, cwd, env, store } = fixture(t);
  const path = join(dir, 'config.json');
  const source = { id: 'agysrc', provider: 'github', enabled: true, host: 'github.test', account: 'owner', profile: 'test',
    cliPath: '/fake/gh', container: 'a/b', types: ['issue'], project: 'p', agent: 'agy', mode: 'write', initialSync: 'baseline',
    trustedActors: ['owner'], filters: { states: ['open'] }, pollIntervalSeconds: 60, maxPages: 1, maxItems: 10 };
  const read = patch => {
    writeFileSync(path, JSON.stringify({ ...config, agyModel: 'gemini-config', sources: [source], ...patch }));
    return loadConfig(path, {}, false);
  };
  assert.equal(read().agyBin, config.agyBin);
  assert.equal(read().agyModel, 'gemini-config');
  assert.equal(read().sources[0].agent, 'agy');
  assert.equal(read().sources[0].enabled, true);
  assert.equal(read({ sources: [{ ...source, mode: 'inspect' }] }).sources[0].enabled, false);
  assert.throws(() => read({ agyBin: 'agy' }), /agyBin.*绝对路径/);
  assert.throws(() => read({ agyBin: cwd }), /agyBin.*文件/);
  assert.throws(() => read({ agyModel: ' ' }), /agyModel.*非空字符串/);
  assert.equal(new AgyAgent({ config, store, env: { HOME: cwd } }).available, false);
  const options = { env, rpcFactory: () => ({ initialize: async () => {}, close() {} }), probeFeishu: async () => {}, snapshot: () => ({ state: 'unknown' }) };
  const installed = await doctor(read({ sources: [] }), options);
  const missing = await doctor({ ...read({ sources: [] }), agyBin: join(dir, 'missing') }, options);
  const check = report => report.checks.find(row => row.name === 'AGY CLI');
  assert.deepEqual(check(installed), { name: 'AGY CLI', state: 'ok', detail: '可执行程序已找到，未调用模型验证' });
  assert.deepEqual(check(missing), { name: 'AGY CLI', state: 'unverified', detail: '未找到 agy 可执行程序；安装或配置 agyBin 后可使用 AGY' });
  assert.equal(installed.ok, true);
  assert.equal(missing.ok, true);
  assert.equal(missing.degraded, installed.degraded);
});

test('defaultAgent configures default private chat backend and workbench executor without breaking state scope', async t => {
  const { config, dir, cwd, env } = fixture(t);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(config));
  const baseline = loadConfig(path, {}, false);
  writeFileSync(path, JSON.stringify({ ...config, defaultAgent: 'agy' }));
  const loaded = loadConfig(path, {}, false);
  assert.equal(loaded.defaultAgent, 'agy');
  writeFileSync(path, JSON.stringify({ ...config, defaultAgent: 'invalid' }));
  assert.throws(() => loadConfig(path, {}, false), /defaultAgent/);

  const stateDir = join(dir, 'default-state');
  const first = new Store(stateDir, baseline);
  assert.equal(first.selected('dm'), 'codex');
  first.close();

  const second = new Store(stateDir, loaded);
  t.after(() => second.close());
  assert.equal(second.selected('dm'), 'agy');
  const messenger = { send: async () => ({}), sendCard: async () => ({}), updateCard: async () => {}, react: async () => {} };
  const gw = new Gateway({ config: loaded, agents: [new AgyAgent({ config: loaded, store: second, env })], store: second, messenger });
  assert.equal(gw.workflow.project('p').executor, 'agy');
  assert.equal(gw.workflow.project('p').analyst, 'codex');
  assert.equal(gw.workflow.project('p').reviewer, 'claude');
});
