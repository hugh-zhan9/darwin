import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { Store } from '../src/store.mjs';
import { Gateway } from '../src/gateway.mjs';
import { CodexAgent } from '../src/agents/codex.mjs';
import { ClaudeAgent } from '../src/agents/claude.ts';
import { modelName } from '../src/agents/model.ts';
import { READ_TURN } from '../src/readonly.mjs';

const owner = { senderId: 'owner', chatType: 'p2p' };
function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/god-model-'));
  const config = { projects: { p: dir }, ownerOpenId: 'owner', botOpenId: 'bot', maxConcurrentRuns: 20, maxConcurrentPerAgent: 20 };
  const store = new Store(join(dir, 'state'), config), sessions = new Map(), starts = [], output = [];
  const agents = ['codex', 'claude', 'pi'].map(id => ({
    id, label: id, available: true, capabilities: { readOnly: id !== 'claude' },
    create: async (cwd, mode) => {
      const session = { id: (id === 'codex' ? '' : `${id}:`) + randomUUID(), cwd, model: `${id}-native`, status: { type: 'idle' }, turns: [] };
      sessions.set(session.id, session); if (mode === 'read') store.markReadThread(session.id); return session;
    },
    read: async id => { if (!sessions.has(id)) throw new Error('missing'); return sessions.get(id); },
    resume: async id => sessions.get(id), resolveModel: async (_, model) => modelName(model),
    start: async (id, input, accepted, model) => { starts.push({ id, input, model }); const turn = { id: randomUUID(), status: 'inProgress', items: [] }; sessions.get(id).status.type = 'active'; accepted(turn.id); return turn; },
    close() {}, forget() {}, unsubscribe: async () => {},
  }));
  const messenger = { card: async (target, card) => output.push({ target, card, text: card.body.elements.map(e => e.content).join('\n') }),
    send: async (target, text) => output.push({ target, text }), openTopic: async (chatId, rootMessageId) => ({ ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, rootMessageId, topicId: randomUUID() }) };
  const gateway = new Gateway({ config, store, agents, messenger, log() {} });
  t.after(async () => { gateway.runs.close(); await gateway.idle(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, config, store, sessions, starts, output, agents, messenger, gateway };
}
function incoming(text, target, senderId = 'owner') {
  return { sender: { sender_type: 'user', sender_id: { open_id: senderId } }, message: {
    message_id: randomUUID(), chat_id: typeof target === 'string' ? target : target.chatId,
    chat_type: typeof target === 'string' ? 'p2p' : 'group', thread_id: target.topicId, root_id: target.rootMessageId,
    message_type: 'text', content: JSON.stringify({ text }),
  } };
}
async function topic(f, group = 'g', mode = 'write', backend = 'codex') {
  f.store.bindGroup(group, 'p'); f.store.selectGroup(group, backend);
  const root = randomUUID();
  await f.gateway.createGroupTopic(group, { messageId: root }, 'p', undefined, mode);
  return f.store.bindings().find(r => r.root_message_id === root).target;
}

test('model identifiers accept provider names and aliases but reject empty, oversized and configuration fragments', () => {
  for (const value of ['gpt-model', 'sonnet[1m]', 'provider/vendor/model:1', '黑白/z-ai/glm-5.3', 'x'.repeat(256)]) assert.equal(modelName(value), value);
  for (const value of ['', 'x'.repeat(257), 'two models', 'x\n', '--model=x', 'x\u0000', 'x`touch`', '${secret}', '黑白\u202e/model', '黑白\u200b/model']) assert.throws(() => modelName(value));
});

test('private model selection keeps context, persists defaults per agent, restores old choices and passes the next turn model', async t => {
  const f = fixture(t);
  for (const backend of ['codex', 'claude', 'pi']) {
    f.store.select('dm', backend);
    await f.gateway.dispatch('dm', '/new p', owner);
    const original = f.store.binding('dm');
    await f.gateway.dispatch('dm', '/model', owner);
    assert.match(f.output.at(-1).text, new RegExp(`${backend}-native`));
    await f.gateway.dispatch('dm', `/model ${backend}-chosen`, owner);
    assert.equal(f.store.binding('dm'), original);
    assert.equal(f.store.sessionModel(original), `${backend}-chosen`);
    assert.equal(f.output.at(-1).card.schema, '2.0');
    await f.gateway.dispatch('dm', '/new p', owner);
    const newer = f.store.binding('dm');
    assert.notEqual(newer, original); assert.equal(f.store.sessionModel(newer), `${backend}-chosen`);
    await f.gateway.dispatch('dm', `/model ${backend}-new`, owner);
    await f.gateway.dispatch('dm', `/resume ${original}`, owner);
    assert.equal(f.store.sessionModel(original), `${backend}-chosen`);
    await f.gateway.dispatch('dm', 'continue', owner);
    assert.equal(f.starts.at(-1).id, original); assert.equal(f.starts.at(-1).model, `${backend}-chosen`);
    const run=f.store.runRecords().find(r=>r.sessionId===original);f.store.updateRun(run.id,{executionEnded:true});f.gateway.runs.finish(run.id,'completed');f.sessions.get(original).status.type='idle';
  }
  const reopened = new Store(join(f.dir, 'state'), f.config);
  try { for (const backend of ['codex', 'claude', 'pi']) assert.equal(reopened.modelDefault('dm', backend), `${backend}-new`); }
  finally { reopened.close(); }
  assert.equal(f.store.modelDefault('another-dm', 'codex'), undefined);
});

test('group defaults affect only new same-agent topics; member queries work in read and write topics with no mutation privilege', async t => {
  const f = fixture(t), a = await topic(f), b = await topic(f);
  await f.gateway.dispatch(a, '/model chosen', owner);
  assert.equal(f.store.sessionModel(f.store.binding(b)), undefined);
  const newer = await topic(f), otherGroup = await topic(f, 'other'), otherAgent = await topic(f, 'g', 'read', 'pi');
  assert.equal(f.store.sessionModel(f.store.binding(newer)), 'chosen');
  assert.equal(f.store.sessionModel(f.store.binding(otherGroup)), undefined);
  assert.equal(f.store.sessionModel(f.store.binding(otherAgent)), undefined);
  for (const target of [a, otherAgent]) {
    const before = f.output.length;
    f.gateway.receive(incoming('/model', target, 'member')); await f.gateway.idle();
    assert.equal(f.output.length, before + 1); assert.deepEqual(f.output.at(-1).target, target);
    f.gateway.receive(incoming('/model stolen', target, 'member')); await f.gateway.idle();
    assert.equal(f.output.length, before + 1);
    await assert.rejects(f.gateway.dispatch(target, '/model stolen', { senderId: 'member' }), /仅配置的本人/);
  }
  f.gateway.receive(incoming('write files', a, 'member')); await f.gateway.idle(); assert.equal(f.starts.length, 0);
  f.gateway.receive(incoming('/model', 'dm', 'member')); await f.gateway.idle(); assert.equal(f.starts.length, 0);
  assert.equal(f.store.sessionModel(f.store.binding(a)), 'chosen');
  assert.equal(f.store.modelDefault('g', 'codex'), undefined, 'group and private keys must be disjoint');
});

test('model query remains available without waking empty read topics; replacement inherits its own choice', async t => {
  const f = fixture(t), target = await topic(f, 'g', 'read');
  const id = f.store.binding(target);
  await f.gateway.dispatch(target, '/model original', owner);
  const other = await topic(f, 'g', 'read'); await f.gateway.dispatch(other, '/model later-default', owner);
  f.store.parkEmptyReadThread(id); f.sessions.delete(id);
  f.gateway.receive(incoming('/model', target, 'member')); await f.gateway.idle();
  assert.equal(f.store.readWake(id), 1); assert.equal(f.store.binding(target), id); assert.match(f.output.at(-1).text, /original/);
  await f.gateway.wakeReadTopic(target);
  assert.equal(f.store.sessionModel(f.store.binding(target)), 'original');
  assert.equal(f.store.threadMode(f.store.binding(target)), 'read');
});

test('owner can set models before the first question in a parked read topic and unloaded Codex must confirm idle', async t => {
  const f = fixture(t), target = await topic(f, 'g', 'read');
  const id = f.store.binding(target); f.store.parkEmptyReadThread(id); f.sessions.delete(id);
  f.gateway.receive(incoming('/model forbidden', target, 'member')); await f.gateway.idle();
  await assert.rejects(f.gateway.dispatch(target, '/model --invalid', owner), /模型名称/);
  assert.equal(f.store.binding(target), id, 'unauthorized or invalid input must not wake');
  await f.gateway.dispatch(target, '/model chosen', owner);
  assert.notEqual(f.store.binding(target), id); assert.equal(f.store.sessionModel(f.store.binding(target)), 'chosen'); assert.equal(f.starts.length, 0);
  await f.gateway.dispatch('dm', '/new p', owner); const current = f.sessions.get(f.store.binding('dm'));
  current.status.type = 'notLoaded'; let resumes = 0;
  f.agents[0].resume = async () => { resumes++; current.status.type = 'active'; return current; };
  await assert.rejects(f.gateway.dispatch('dm', '/model must-not-save', owner), /执行|未确认/);
  assert.equal(f.store.sessionModel(current.id), undefined);
  current.status.type = 'notLoaded'; f.agents[0].resume = async () => { resumes++; current.status.type = 'idle'; return current; };
  await f.gateway.dispatch('dm', '/model chosen', owner); assert.equal(resumes, 2); assert.equal(f.starts.length, 0);
});

test('busy, queued, unknown, unavailable, invalid and changed bindings cannot change models or defaults', async t => {
  const f = fixture(t); await f.gateway.dispatch('dm', '/new p', owner); const id = f.store.binding('dm');
  for (const state of ['active', 'unknown']) { f.sessions.get(id).status.type = state; await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /执行|未确认/); }
  f.sessions.get(id).status.type = 'idle';
  for (const state of ['queued', 'starting', 'running', 'waiting', 'unknown']) {
    const row = f.gateway.runs.create({ state, sessionId: id });
    await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /排队|未确认/);
    f.store.updateRun(row.id, { state: 'cancelled' });
  }
  f.agents[0].available = false; await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /不可用/); f.agents[0].available = true;
  await assert.rejects(f.gateway.dispatch('dm', '/model one two', owner), /用法/);
  f.agents[0].resolveModel = async () => { throw new Error('unavailable model'); };
  await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /unavailable model/);
  f.agents[0].resolveModel = async () => { f.store.detach('dm'); return 'next'; };
  await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /变化/);
  assert.equal(f.store.sessionModel(id), undefined); assert.equal(f.store.modelDefault('dm', 'codex'), undefined);
  await f.gateway.dispatch('dm', '/model', owner); assert.match(f.output.at(-1).text, /未知[\s\S]*尚未绑定/);
  await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /绑定会话/);
});

test('model transaction rolls back both settings on write failure; notification failure retains committed values', async t => {
  const f = fixture(t); await f.gateway.dispatch('dm', '/new p', owner); const id = f.store.binding('dm');
  await f.gateway.dispatch('dm', '/model old', owner);
  f.store.db.exec("CREATE TRIGGER reject_model BEFORE UPDATE ON model_preferences BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /fixture failure/);
  assert.equal(f.store.sessionModel(id), 'old'); assert.equal(f.store.modelDefault('dm', 'codex'), 'old');
  f.store.db.exec('DROP TRIGGER reject_model'); f.messenger.card = async () => { throw new Error('delivery failed'); };
  await assert.rejects(f.gateway.dispatch('dm', '/model next', owner), /delivery failed/);
  assert.equal(f.store.sessionModel(id), 'next'); assert.equal(f.store.modelDefault('dm', 'codex'), 'next');
});

test('existing databases migrate model metadata without changing session history and repeated opening is safe', t => {
  const f = fixture(t), path = join(f.dir, 'old');
  const initial = new Store(path, f.config); initial.saveClaude({ id: 'old', cwd: f.dir, last_text: 'history' }); initial.close();
  const db = new DatabaseSync(join(path, 'gateway.sqlite'));
  db.exec('DROP TABLE session_models; DROP TABLE model_preferences; ALTER TABLE claude_sessions DROP COLUMN last_model; ALTER TABLE pi_sessions DROP COLUMN last_model'); db.close();
  for (let i = 0; i < 2; i++) { const migrated = new Store(path, f.config); assert.equal(migrated.claudeSession('old').last_text, 'history'); assert.equal(migrated.claudeSession('old').last_model, null); migrated.close(); }
});

test('Codex applies explicit models on the original thread and preserves the read-only contract', async () => {
  const calls = [], rpc = new EventEmitter(); rpc.request = async (method, params) => { calls.push({ method, params }); return { turn: { id: 'turn' } }; };
  const agent = new CodexAgent({ rpc, config: {} }); agent.context = () => ({ mode: 'read', active: true });
  assert.equal(await agent.resolveModel('thread', 'custom-model'), 'custom-model'); assert.equal(calls.length, 0);
  await agent.start('thread', [{ type: 'text', text: 'same context' }], () => {}, 'custom-model');
  assert.deepEqual(calls[0], { method: 'turn/start', params: { threadId: 'thread', input: [{ type: 'text', text: 'same context' }], model: 'custom-model', ...READ_TURN } });
  await agent.start('task', [], () => {}); assert.equal(Object.hasOwn(calls[1].params, 'model'), false);
});

test('Claude passes an explicit model while resuming the same session and records the reported model', async t => {
  const f = fixture(t), options = [];
  const queryFn = ({ options: value }) => { options.push(value); return Object.assign((async function* () {
    yield { type: 'system', subtype: 'init', model: 'resolved-model' }; yield { type: 'result', subtype: 'success' };
  })(), { close() {} }); };
  const agent = new ClaudeAgent({ config: f.config, store: f.store, env: { HOME: f.dir }, queryFn }); agent.context = () => ({ active: true, mode: 'write' });
  const session = await agent.create(f.dir);
  await agent.start(session.id, [{ type: 'text', text: 'first' }], () => {}, 'sonnet'); await Promise.all([...agent.runs.values()].map(run => run.done));
  await agent.start(session.id, [{ type: 'text', text: 'second' }], () => {}, 'custom-model'); await Promise.all([...agent.runs.values()].map(run => run.done));
  assert.equal(options[0].model, 'sonnet'); assert.equal(options[1].model, 'custom-model'); assert.equal(options[1].resume, session.id.slice(7));
  assert.equal(options[1].permissionMode, 'bypassPermissions'); assert.equal((await agent.read(session.id)).model, 'resolved-model');
  await agent.start(session.id, [{ type: 'text', text: 'task' }]); await Promise.all([...agent.runs.values()].map(run => run.done));
  assert.equal(Object.hasOwn(options[2], 'model'), false); await agent.close();
});

test('room model lookup reads configured Codex choice without creating sessions and honors explicit identifiers', async () => {
  const calls = [], rpc = new EventEmitter(); let model = 'configured-v1';
  rpc.request = async (method, params) => { calls.push({ method, params }); return { config: { model } }; };
  const agent = new CodexAgent({ rpc, config: {} });
  assert.equal(await agent.configuredModel('/repo', 'requested-v1'), 'requested-v1'); assert.equal(calls.length, 0);
  assert.equal(await agent.configuredModel('/repo'), 'configured-v1');
  assert.deepEqual(calls[0], { method: 'config/read', params: { cwd: '/repo', includeLayers: false } });
  model = undefined; assert.equal(await agent.configuredModel('/repo'), null);
  model = 'invalid model'; await assert.rejects(agent.configuredModel('/repo'), /模型名称/);
  assert.ok(calls.every(c => c.method === 'config/read'));
});

test('Claude model lookup only pins selected defaults/aliases with explicit mapping, never guesses native defaults', async t => {
  const f = fixture(t), env = { HOME: f.dir, ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-concrete-v1' };
  const agent = new ClaudeAgent({ config: f.config, store: f.store, env, queryFn: () => { throw Error('must not start inference'); } });
  assert.equal(await agent.configuredModel(f.dir), null);
  assert.equal(await agent.configuredModel(f.dir, 'requested-concrete'), 'requested-concrete');
  assert.equal(await agent.configuredModel(f.dir, 'sonnet'), 'claude-concrete-v1');
  assert.equal(await agent.configuredModel(f.dir, 'sonnet[1m]'), 'claude-concrete-v1[1m]');
  for (const requested of ['default', 'opus', 'haiku', 'opusplan']) assert.equal(await agent.configuredModel(f.dir, requested), null);
  env.ANTHROPIC_MODEL = 'sonnet'; assert.equal(await agent.configuredModel(f.dir), 'claude-concrete-v1');
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'opus'; assert.equal(await agent.configuredModel(f.dir), null);
  env.ANTHROPIC_MODEL = 'concrete-v2'; assert.equal(await agent.configuredModel(f.dir), 'concrete-v2');
  assert.equal(await agent.resolveModel('old-session', 'sonnet'), 'sonnet', 'legacy explicit name behavior is unchanged');
  assert.equal(f.store.claudeSessions(f.dir).length, 0);
  await agent.close();
});
