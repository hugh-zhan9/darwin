import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import { sameTarget } from '../src/target.mjs';

const uuid = n => `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
let sequence = 0;
function event(text, { chat = 'group', owner = 'owner', mention = false, topic, root, images = [], id = `m${++sequence}` } = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: owner } }, message: {
    chat_id: chat, chat_type: 'group', message_id: id, message_type: 'text', content: JSON.stringify({ text, image_keys: images }),
    mentions: mention ? [{ id: { open_id: 'bot' } }] : [], thread_id: topic, root_id: root,
  } };
}
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-topics-')));
  const second = join(dir, 'second'); mkdirSync(second);
  // Routing tests deliberately allow concurrent topics; bounded scheduling is covered in runs/gateway tests.
  const config = { maxConcurrentRuns: 20, maxConcurrentPerAgent: 20, ownerOpenId: 'owner', botOpenId: 'bot', allowedGroupIds: [], projects: { p: dir, q: second } };
  const calls = [], output = [], replies = [], acknowledgements = [], threads = new Map();
  let nextThread = 0, nextTopic = 0, nextMessage = 0;
  const rpc = new EventEmitter();
  rpc.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'config/read') return { config: {} };
    if (method === 'skills/list') return { data: [] };
    if (method === 'thread/list') return { data: [...threads.values()].filter(x => x.cwd === params.cwd), nextCursor: null };
    if (method === 'thread/start') {
      const thread = { id: uuid(++nextThread), cwd: params.cwd, source: 'cli', preview: '', status: { type: 'idle' }, turns: [] };
      threads.set(thread.id, thread); return { thread, approvalPolicy: params.approvalPolicy, sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } };
    }
    const thread = threads.get(params.threadId);
    if (!thread) throw new Error('missing thread');
    if (!thread.turns.length && method === 'thread/turns/list') throw new Error('Codex empty thread', { cause: { code: -32600, message: `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message` } });
    if (!thread.turns.length && method === 'thread/resume') throw new Error('Codex empty resume', { cause: { code: -32600, message: `no rollout found for thread id ${thread.id}` } });
    if (method === 'thread/turns/list') {
      const offset = Number(params.cursor ?? 0), turns = [...thread.turns].reverse();
      return { data: turns.slice(offset, offset + params.limit).map(turn => ({ ...turn, items: [] })), nextCursor: offset + params.limit < turns.length ? String(offset + params.limit) : null };
    }
    if (method === 'thread/items/list') {
      const items = thread.turns.find(turn => turn.id === params.turnId)?.items ?? [];
      const offset = Number(params.cursor ?? 0);
      return { data: items.slice(offset, offset + 1).map(item => ({ turnId: params.turnId, item })), nextCursor: offset + 1 < items.length ? String(offset + 1) : null };
    }
    if (method === 'turn/start') {
      const turn = { id: `turn-${thread.id}-${thread.turns.length}`, status: 'inProgress', items: [] };
      thread.turns.push(turn); thread.status.type = 'active'; thread.preview = params.input[0].text; return { turn };
    }
    if (method === 'turn/interrupt') { thread.turns.at(-1).status = 'interrupted'; thread.status.type = 'idle'; }
    return { thread, approvalPolicy: params.approvalPolicy, sandbox: { type: 'readOnly', networkAccess: false } };
  };
  rpc.respond = (id, result) => replies.push({ id, result });
  rpc.close = () => {};
  rpc.reject = id => replies.push({ id, error: true });
  const messenger = {
    acknowledge: async messageId => acknowledgements.push(messageId.startsWith('message:') ? JSON.parse(messageId.slice(8))[2] : messageId),
    openTopic: async (chatId, rootMessageId, text) => {
      const target = { ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, topicId: `omt_${++nextTopic}`, rootMessageId };
      output.push({ kind: 'open', target, text }); return target;
    },
    send: async (target, text) => { output.push({ kind: 'text', target, text }); return { messageId: `reply${++nextMessage}` }; },
    approval: async (target, token, text) => { const messageId = `card${++nextMessage}`; output.push({ kind: 'card', target, token, text, messageId }); return { messageId, receiptTarget: store.target(target) }; },
    progress: async (target, key, text) => output.push({ kind: 'progress', target, key, text }),
    finish: async (target, key, text) => output.push({ kind: 'finish', target, key, text }),
  };
  messenger.card = async (target, card) => messenger.send(target, card.body.elements.map(element => element.content).join('\n'));
  let store, gateway;
  const restart = () => {
    store?.close(); rpc.removeAllListeners();
    store = new Store(dir, config);
    gateway = new Gateway({ config, rpc, store, messenger });
    return { store, gateway };
  };
  restart();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const input = async (text, options) => { gateway.receive(event(text, options)); await gateway.idle(); };
  const create = async () => { await input('/new', { mention: true }); return store.bindings().at(-1); };
  return { dir, config, calls, output, replies, acknowledgements, threads, rpc, messenger, get store() { return store; }, get gateway() { return gateway; }, input, create, restart };
}

test('sync is owner-only and confined to one topic; group management and members cannot enable it', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create(), b = await f.create();
  await f.input('/sync on', { mention: true });
  assert.equal(f.store.syncAll(a.thread_id), false);
  await f.input('/sync on', { topic: a.target.topicId, owner: 'other' });
  assert.equal(f.store.syncAll(a.thread_id), false);
  await f.input('/sync on', { topic: a.target.topicId });
  assert.equal(f.store.syncAll(a.thread_id), true); assert.equal(f.store.syncAll(b.thread_id), false);
  await f.input('/ask', { mention: true, owner: 'other' });
  const read = f.store.bindings().at(-1);
  await f.input('/sync on', { topic: read.target.topicId, owner: 'other' });
  assert.equal(f.store.syncAll(read.thread_id), false);
  f.restart();
  assert.equal(f.store.syncAll(a.thread_id), true); assert.equal(f.store.syncAll(b.thread_id), false);
});

test('only owner @ can authorize /bind; each group has one project and projects allow multiple groups', async t => {
  const f = fixture(t);
  await f.input('/bind p');
  await f.input('/bind p', { owner: 'other', mention: true });
  assert.equal(f.store.group('group'), undefined);
  await f.input('/new', { mention: true });
  assert.match(f.output.at(-1).text, /尚未绑定/);
  assert.equal(f.calls.length, 0);
  await f.input('/bind missing', { mention: true });
  assert.equal(f.store.group('group'), undefined);
  await f.input('/bind p', { mention: true });
  await f.input('/bind p', { mention: true });
  assert.equal(f.store.group('group'), 'p');
  await f.input('/bind q', { mention: true });
  assert.match(f.output.at(-1).text, /已绑定其他项目/);
  await f.input('/bind p', { chat: 'other-group', mention: true });
  assert.equal(f.store.group('other-group'), 'p');
  await f.gateway.dispatch('dm', '/new p');
  const privateId = f.store.binding('dm');
  const topic = await f.create();
  assert.notEqual(topic.thread_id, privateId);
  assert.throws(() => f.store.bind('another-dm', topic.thread_id), /UNIQUE/);
  f.restart();
  assert.equal(f.store.group('group'), 'p');
  assert.equal(f.store.group('other-group'), 'p');
  assert.equal(f.store.binding('dm'), privateId);
});

test('legacy project groups migrate without losing routes and repeated startup preserves multiple groups', t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-group-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(join(dir, 'gateway.sqlite'));
  old.exec("CREATE TABLE project_groups(chat_id TEXT PRIMARY KEY,project_name TEXT UNIQUE NOT NULL); INSERT INTO project_groups VALUES ('group','p');");
  old.close();
  let store = new Store(dir);
  try {
    assert.equal(store.group('group'), 'p');
    store.bind('dm', uuid(99));
    store.bindGroup('second', 'p');
    store.bindGroup('second', 'p');
    assert.throws(() => store.bindGroup('second', 'q'), /已绑定其他项目/);
    store.close(); store = new Store(dir);
    assert.equal(store.group('group'), 'p');
    assert.equal(store.group('second'), 'p');
    assert.equal(store.binding('dm'), uuid(99));
  } finally { store.close(); }
});

test('same group keeps independent topics while shared-workspace writes wait; only known owner topics accept tasks without @', async t => {
  const f = fixture(t);
  await f.input('/bind p', { mention: true });
  await f.input('/new');
  assert.equal(f.store.bindings().length, 0);
  const a = await f.create(), b = await f.create();
  assert.notEqual(a.thread_id, b.thread_id);
  assert.notEqual(a.target.topicId, b.target.topicId);
  assert.ok(f.calls.filter(x => x.method === 'thread/start').every(x => x.params.cwd === f.dir));
  const input = (text, row, extra = {}) => f.input(text, { topic: row.target.topicId, root: row.target.rootMessageId, ...extra });
  await f.input('main stream task');
  await input('outsider', a, { owner: 'other' });
  await input('wrong group', a, { chat: 'elsewhere' });
  await input('wrong root', a, { root: 'foreign-root' });
  await f.input('unknown topic', { topic: 'unknown', mention: true });
  assert.equal(f.calls.filter(x => x.method.startsWith('turn/')).length, 0);
  await input('task A', a); await input('task B', b); await input('extra A', a);
  assert.equal(f.gateway.runs.queue.length,1);
  assert.deepEqual(f.calls.filter(x => ['turn/start','turn/steer'].includes(x.method)).map(x => [x.method, x.params.threadId]), [['turn/start',a.thread_id],['turn/steer',a.thread_id]]);
  await f.gateway.agents.get('codex').notification({method:'item/completed',params:{threadId:a.thread_id,turnId:f.threads.get(a.thread_id).turns.at(-1).id,item:{type:'agentMessage',text:a.thread_id}}});
  await input('/stop',a);await f.gateway.agents.get('codex').notification({method:'turn/completed',params:{threadId:a.thread_id,turn:f.threads.get(a.thread_id).turns.at(-1)}});await f.gateway.idle();
  for(let i=0;i<20&&f.threads.get(b.thread_id).status.type!=='active';i++)await new Promise(r=>setImmediate(r));
  assert.deepEqual(f.calls.filter(x => ['turn/start','turn/steer'].includes(x.method)).map(x => [x.method, x.params.threadId]), [['turn/start',a.thread_id],['turn/steer',a.thread_id],['turn/start',b.thread_id]]);
  for (const row of [b]) await f.gateway.agents.get('codex').notification({ method: 'item/completed', params: { threadId: row.thread_id, turnId: f.threads.get(row.thread_id).turns.at(-1).id, item: { type: 'agentMessage', text: row.thread_id } } });
  for (const row of [a, b]) assert.ok(sameTarget(f.output.find(x => x.text === row.thread_id).target, row.target));
  await input('/stop', a);
  assert.equal(f.threads.get(b.thread_id).status.type, 'active');
  assert.equal(f.threads.get(a.thread_id).status.type, 'idle');
});

test('group controls specify session, use reuses topic, death stops and preserves history while rejecting stale input', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create(), b = await f.create();
  await f.input('/death', { topic: a.target.topicId });
  assert.match(f.output.at(-1).text, /回到群主消息流/);
  const before = f.calls.length;
  await f.input(`/death ${a.thread_id}`);
  assert.equal(f.calls.length, before);
  await f.input(`/detach ${a.thread_id}`, { mention: true });
  assert.ok(f.store.route(a.thread_id));
  await f.input('/death', { mention: true });
  assert.match(f.output.at(-1).text, /完整会话UUID/);
  await f.input('/status', { mention: true });
  assert.match(f.output.at(-1).text, /完整会话UUID/);
  await f.input(`/resume ${a.thread_id}`, { mention: true });
  assert.equal(f.output.filter(x => x.kind === 'open').length, 2);
  await f.input('start B', { topic: b.target.topicId });
  await f.input(`/death ${b.thread_id}`, { mention: true });
  assert.equal(f.store.route(b.thread_id), undefined);
  assert.equal(f.threads.get(b.thread_id).status.type, 'idle');
  assert.ok(f.calls.some(x => x.method === 'turn/interrupt' && x.params.threadId === b.thread_id));
  await f.input(`/death ${a.thread_id}`, { mention: true });
  assert.equal(f.store.route(a.thread_id), undefined);
  assert.ok(f.threads.has(a.thread_id));
  const n = f.calls.length;
  await f.input('old topic', { topic: a.target.topicId });
  assert.equal(f.calls.length, n);
  await f.input(`/resume ${a.thread_id}`, { mention: true });
  assert.notEqual(f.store.route(a.thread_id).topicId, a.target.topicId);
});

test('cross-project history is rejected before resume and topic creation', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const foreign = await f.rpc.request('thread/start', { cwd: f.config.projects.q });
  await f.input(`/resume ${foreign.thread.id}`, { mention: true });
  assert.match(f.output.at(-1).text, /不属于此群/);
  assert.equal(f.output.filter(x => x.kind === 'open').length, 0);
  assert.equal(f.calls.filter(x => x.method === 'thread/resume').length, 0);
});

test('topic tokens and cards cannot approve a sibling topic; valid card is single use', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create(), b = await f.create();
  f.store.trackTurn(a.thread_id, 't');
  await f.gateway.agents.get('codex').handleRequest({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: a.thread_id, turnId: 't', command: 'echo ok' } });
  const token = [...f.gateway.pending.keys()][0];
  assert.ok(sameTarget(f.output.at(-1).target, a.target));
  await f.input(`/approve ${token}`, { topic: b.target.topicId });
  await f.input(`/approve ${token}`, { mention: true });
  assert.equal(f.replies.length, 0);
  const card = f.output.find(x => x.kind === 'card');
  const action = { operator: { open_id: 'owner' }, context: { open_chat_id: 'group', open_message_id: card.messageId }, action: { value: { token, god_action: 'approve' } } };
  f.gateway.receiveCard({ ...action, operator: { open_id: 'other' } });
  f.gateway.receiveCard({ ...action, context: { open_chat_id: 'group', open_message_id: 'copied-card' } });
  await f.gateway.idle(); assert.equal(f.replies.length, 0);
  f.gateway.receiveCard(action); f.gateway.receiveCard(action);
  await f.gateway.idle();
  assert.deepEqual(f.replies, [{ id: 99, result: { decision: 'accept' } }]);
});

test('new empty topic bindings survive restart, resume correctly and deduplicate prior inputs', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create(), b = await f.create();
  f.restart(); await f.gateway.restore();
  assert.ok(sameTarget(f.store.route(a.thread_id), a.target));
  f.store.select('dm', 'claude'); // Private selection must not label the group topic.
  await f.input('/status', { topic: a.target.topicId });
  assert.match(f.output.at(-1).text, /^当前 agent：codex\n/);
  assert.match(f.output.at(-1).text, /暂无回复/);
  await f.input('continue', { topic: b.target.topicId, id: 'dedup' });
  await f.gateway.agents.get('codex').notification({ method: 'turn/started', params: { threadId: b.thread_id } });
  f.restart(); await f.gateway.restore();
  await f.input('continue', { topic: b.target.topicId, id: 'dedup' });
  assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 1);
});

test('empty session detach and reattach survives restart; unrelated protocol errors still fail', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create();
  await f.input(`/death ${a.thread_id}`, { mention: true });
  f.restart(); await f.gateway.restore();
  await f.input(`/resume ${a.thread_id}`, { mention: true });
  const target = f.store.route(a.thread_id);
  assert.ok(target);
  f.restart(); await f.gateway.restore();
  await f.input('/status', { topic: target.topicId });
  assert.match(f.output.at(-1).text, /暂无回复/);
  await f.input('first task', { topic: target.topicId });
  assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 1);
  f.rpc.request = async () => { throw new Error('other unsupported method', { cause: { code: -32601, message: 'different failure' } }); };
  await assert.rejects(f.gateway.read(a.thread_id), /other unsupported/);
});

test('unreachable pending topic and failed restore notices do not block healthy routes', async t => {
  const f = fixture(t);
  const lost = { chatId: 'group', topicId: 'omt_deleted', rootMessageId: 'root-deleted' };
  f.store.createTopic(lost);
  const { thread } = await f.rpc.request('thread/start', { cwd: f.dir });
  f.store.bind('dm', thread.id);
  f.store.claim('unconfirmed', lost);
  f.messenger.send = async () => { throw new Error('deleted root message'); };
  f.restart();
  const logs = []; f.gateway.log = message => logs.push(message);
  await f.gateway.restore();
  assert.ok(f.calls.some(x => x.method === 'thread/resume' && x.params.threadId === thread.id));
  assert.equal(f.store.incomplete().length, 0);
  assert.ok(f.store.topic('group', 'omt_deleted'));
  assert.equal(logs.length, 2);
});

test('first-turn subscription reconciles fast results once, even when live delivery precedes resume snapshot', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create();
  // Same-client /resume of an empty session can retain a live subscription while
  // resume reports no rollout. Exercise that race as well as snapshot replay.
  await f.input(`/resume ${a.thread_id}`, { mention: true });
  const original = f.rpc.request;
  f.rpc.request = async (method, params) => {
    const response = await original(method, params);
    if (method === 'turn/start') {
      const thread = f.threads.get(params.threadId), turn = thread.turns.at(-1);
      turn.status = 'completed'; thread.status.type = 'idle';
      turn.items = [{ type: 'agentMessage', id: 'fast-message', text: 'fast result' }];
      f.rpc.emit('notification', { method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item: turn.items[0] } });
      f.rpc.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn } });
    }
    return response;
  };
  await f.input('run quickly', { topic: a.target.topicId });
  assert.equal(f.output.filter(x => x.text === 'fast result').length, 1);
  assert.equal(f.output.filter(x => x.kind === 'finish').length, 1);
  assert.equal(f.gateway.agents.get('codex').pendingSubscriptions.has(a.thread_id), false);
  assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 1);
});

test('accepted first turn waits for its empty rollout without resubmitting and delivers the result once', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true }); const a = await f.create();
  await f.input(`/resume ${a.thread_id}`, { mention: true });
  const original = f.rpc.request; let accepted = false, emptyReads = 0;
  f.rpc.request = async (method, params) => {
    if (method === 'thread/read' && accepted && emptyReads++ < 2) {
      const path = `/tmp/rollout-2026-10-12-${a.thread_id}.jsonl`;
      throw new Error('rollout empty', { cause: { code: -32603, message: `failed to read thread: thread-store internal error: failed to read session metadata ${path}: rollout at ${path} is empty` } });
    }
    const response = await original(method, params);
    if (method === 'turn/start') {
      accepted = true; const thread = f.threads.get(a.thread_id), turn = thread.turns.at(-1);
      thread.status.type = 'idle'; turn.status = 'completed'; turn.items = [{ type: 'agentMessage', id: 'persisted-result', text: 'Recovered first-turn result' }];
    }
    return response;
  };
  await f.input('run once', { topic: a.target.topicId });
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(f.output.filter(item => item.text === 'Recovered first-turn result').length, 1);
  assert.equal(f.gateway.agents.get('codex').pendingSubscriptions.has(a.thread_id), false);
});

test('first-turn empty-rollout wait is bounded and never masks other errors or cancelled subscriptions', async t => {
  for (const scenario of ['timeout', 'wrong-thread', 'wrong-code', 'different-paths', 'cancelled', 'disconnected']) await t.test(scenario, async t => {
    const f = fixture(t); await f.input('/bind p', { mention: true }); const a = await f.create();
    await f.input(`/resume ${a.thread_id}`, { mention: true });
    f.rpc.timeoutMs = 10;
    const agent = f.gateway.agents.get('codex'), original = f.rpc.request; let accepted = false, reads = 0;
    f.rpc.request = async (method, params) => {
      if (method === 'thread/read' && accepted) {
        reads++;
        if (scenario === 'cancelled') agent.forget(a.thread_id);
        if (scenario === 'disconnected') f.rpc.closed = true;
        const path = `/tmp/rollout-${scenario === 'wrong-thread' ? uuid(999) : a.thread_id}.jsonl`;
        throw new Error('read failed', { cause: { code: scenario === 'wrong-code' ? -32600 : -32603, message: `failed to read thread: thread-store internal error: failed to read session metadata ${path}: rollout at ${scenario === 'different-paths' ? '/other' : path} is empty` } });
      }
      const result = await original(method, params); if (method === 'turn/start') accepted = true; return result;
    };
    await assert.rejects(agent.start(a.thread_id, [{ type: 'text', text: 'once' }]), /read failed/);
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
    if (scenario !== 'timeout') assert.equal(reads, 1);
    assert.equal(f.calls.filter(call => call.method === 'turn/steer').length, 0);
  });
});

test('catchup completion for an old turn cannot clear new terminal-turn approvals or grow tracking across turns', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create();
  const thread = f.threads.get(a.thread_id);
  f.store.setSyncAll(thread.id, true);
  thread.preview = 'old task';
  thread.turns = [{ id: 'old', status: 'completed', items: [{ id: 'old-item', type: 'agentMessage', text: 'old result' }] }];
  const send = f.messenger.send;
  f.messenger.send = async (target, text) => {
    if (text === 'old result') {
      thread.turns.push({ id: 'new', status: 'inProgress', items: [] });
      await f.gateway.agents.get('codex').notification({ method: 'item/started', params: { threadId: thread.id, turnId: 'new', item: { id: 'edit', type: 'fileChange', changes: [{ path: 'a', kind: { type: 'add' }, diff: 'x' }] } } });
      await f.gateway.agents.get('codex').handleRequest({ id: 404, method: 'item/fileChange/requestApproval', params: { threadId: thread.id, turnId: 'new', itemId: 'edit' } });
    }
    return send(target, text);
  };
  await f.gateway.agents.get('codex').attachStarted(thread.id, 'old');
  assert.equal(f.gateway.pending.size, 1);
  assert.equal(f.gateway.agents.get('codex').fileChanges.size, 1);
  const token = [...f.gateway.pending.keys()][0];
  await f.gateway.answer(a.target, '/approve', [token]);
  assert.equal(f.replies[0].id, 404);
  await f.gateway.agents.get('codex').notification({ method: 'item/completed', params: { threadId: thread.id, turnId: 'new', item: { id: 'new-item', type: 'agentMessage', text: 'new result' } } });
  await f.gateway.agents.get('codex').notification({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'new', status: 'completed' } } });
  assert.equal(f.gateway.agents.get('codex').catchups.get(thread.id).items.size, 1);
  assert.equal(f.gateway.agents.get('codex').catchups.get(thread.id).completed.size, 1);
  assert.equal(f.gateway.agents.get('codex').fileChanges.size, 0);
});

test('failed topic creation never starts Codex; failed Codex creation stays in topic without retry on restart', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const open = f.messenger.openTopic;
  f.messenger.openTopic = async () => { throw new Error('topic unavailable'); };
  await f.input('/new', { mention: true, id: 'failed-topic' });
  assert.equal(f.calls.length, 0);
  f.messenger.openTopic = open;
  const original = f.rpc.request;
  f.rpc.request = async (method, params) => { if (method === 'thread/start') { f.calls.push({ method, params }); throw new Error('创建超时，可能已执行'); } return original(method, params); };
  await f.input('/new', { mention: true, id: 'failed-codex' });
  const row = f.store.bindings()[0];
  assert.equal(row.thread_id, null);
  assert.ok(sameTarget(f.output.at(-1).target, row.target));
  assert.match(f.output.at(-1).text, /可能已执行/);
  f.restart(); await f.gateway.restore();
  await f.input('/new', { mention: true, id: 'failed-codex' });
  assert.equal(f.calls.filter(x => x.method === 'thread/start').length, 1);
  await f.input('do task', { topic: row.target.topicId });
  assert.equal(f.calls.filter(x => x.method.startsWith('turn/')).length, 0);
});

test('topic messages arriving during creation wait for their binding', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const original = f.rpc.request;
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  f.rpc.request = async (method, params) => { if (method === 'thread/start') { entered(); await barrier; } return original(method, params); };
  f.gateway.receive(event('/new', { mention: true }));
  await waiting;
  const target = f.store.bindings()[0].target;
  f.gateway.receive(event('immediate task', { topic: target.topicId }));
  release(); await f.gateway.idle();
  assert.deepEqual(f.calls.map(x => x.method).filter(x => x.endsWith('/start')), ['thread/start', 'turn/start']);
});

test('legacy database migration preserves private routes and records, suspends old group routes, runs once', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-migration-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'gateway.sqlite'));
  db.exec(`CREATE TABLE bindings (chat_id TEXT PRIMARY KEY, thread_id TEXT UNIQUE NOT NULL);
    CREATE TABLE inbound (message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, state TEXT NOT NULL, received_at INTEGER NOT NULL);
    CREATE TABLE metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO bindings VALUES ('dm','${uuid(1)}'),('old-group','${uuid(2)}');
    INSERT INTO inbound VALUES ('old-message','dm','received',1);`);
  db.close();
  const config = { allowedGroupIds: ['old-group'] };
  let store = new Store(dir, config);
  assert.equal(store.binding('dm'), uuid(1));
  assert.equal(store.route(uuid(2)), undefined);
  assert.deepEqual(store.messageTarget('old-message'), store.target('dm'));
  assert.equal(store.claim('old-message', 'dm'), false);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM bindings').get().n, 2);
  store.detach('dm'); store.close();
  store = new Store(dir, config);
  assert.equal(store.binding('dm'), undefined);
  store.close();
});


test('ask permissions: members create/read only bound topics; write tasks and owner controls stay private', async t => {
  const f = fixture(t);
  await f.input('/ask', { owner: 'member', mention: true });
  assert.equal(f.calls.length, 0);
  await f.input('/bind p', { mention: true });
  const write = await f.create();
  await f.input('/ask', { owner: 'member' });
  assert.equal(f.store.bindings().length, 1);
  await f.input('/ask', { owner: 'member', mention: true });
  const read = f.store.bindings().at(-1);
  assert.equal(read.mode, 'read');
  const start = f.calls.filter(c => c.method === 'thread/start').at(-1).params;
  assert.equal(start.sandbox, 'read-only');
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.config['features.shell_tool'], false);
  assert.deepEqual(start.dynamicTools.map(tool => tool.name), ['project_query', 'flux_skill', 'flux']);
  const before = f.calls.length;
  for (const command of ['/new', '/bind q', '/sessions', `/resume ${write.thread_id}`, `/stop ${write.thread_id}`, `/death ${read.thread_id}`]) await f.input(command, { owner: 'member', mention: true });
  for (const command of ['change files', '/status', '/approve token']) await f.input(command, { owner: 'member', topic: write.topic_id });
  await f.input('hello', { owner: 'member', topic: read.topic_id, chat: 'foreign' });
  await f.input('/stop', { owner: 'member', topic: read.topic_id });
  assert.equal(f.calls.length, before);
  await f.input('explain code', { owner: 'member', topic: read.topic_id });
  const turn = f.calls.findLast(c => c.method === 'turn/start').params;
  assert.equal(turn.threadId, read.thread_id);
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  await f.input('another question', { owner: 'member2', topic: read.topic_id });
  assert.equal(f.calls.at(-1).method, 'turn/steer');
  assert.equal(f.calls.at(-1).params.threadId, read.thread_id);
  await f.input('/status', { owner: 'member2', topic: read.topic_id });
  assert.match(f.output.at(-1).text, /状态/);
  await f.gateway.agents.get('codex').handleRequest({ id: 90, method: 'item/permissions/requestApproval', params: { threadId: read.thread_id } });
  assert.deepEqual(f.replies.at(-1), { id: 90, error: true });
  assert.equal(f.gateway.pending.size, 0);
  await f.input('owner write', { topic: write.topic_id });
  assert.equal(f.calls.findLast(c => c.method === 'turn/start').params.sandboxPolicy, undefined);
});

test('read origin survives restart, detach, group/private use; fresh private new stays writable', async t => {
  const f = fixture(t);
  await f.input('/bind p', { mention: true });
  await f.input('/ask', { owner: 'member', mention: true });
  const read = f.store.bindings().at(-1);
  f.restart(); await f.gateway.restore();
  assert.equal(f.store.mode(read.target), 'read');
  await f.input(`/death ${read.thread_id}`, { mention: true });
  assert.equal(f.store.threadMode(read.thread_id), 'read');
  await f.input(`/resume ${read.thread_id}`, { mention: true });
  assert.equal(f.store.mode(f.store.route(read.thread_id)), 'read');
  await f.input(`/death ${read.thread_id}`, { mention: true });
  await f.gateway.dispatch('dm', `/resume ${read.thread_id}`);
  assert.equal(f.store.mode('dm'), 'read');
  await f.gateway.dispatch('dm', '/new p');
  assert.equal(f.store.mode('dm'), 'write');
  assert.equal(f.store.threadMode(read.thread_id), 'read');
});


test('ask permission setup fails closed, keeps read origin and never falls back or retries', async t => {
  const f = fixture(t);
  await f.input('/bind p', { mention: true });
  const request = f.rpc.request;
  f.rpc.request = async (method, params) => {
    const result = await request(method, params);
    if (method === 'thread/start') result.sandbox.type = 'workspaceWrite';
    return result;
  };
  await f.input('/ask', { owner: 'member', mention: true, id: 'ask-once' });
  const row = f.store.bindings()[0];
  assert.equal(row.mode, 'read'); assert.equal(row.thread_id, null);
  assert.equal(f.store.threadMode([...f.threads.keys()][0]), 'read');
  assert.match(f.output.at(-1).text, /只读权限未生效/);
  await f.input('/ask', { owner: 'member', mention: true, id: 'ask-once' });
  await f.input('try writing', { owner: 'member', topic: row.topic_id });
  assert.equal(f.calls.filter(c => c.method === 'thread/start').length, 1);
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 0);
  f.restart(); await f.gateway.restore();
  assert.equal(f.store.mode(row.target), 'read');
  assert.equal(f.calls.filter(c => c.method === 'thread/start').length, 1);
});


test('topic images obey write-owner/read-member permissions before any resource download', async t => {
  const f = fixture(t), downloads = [];
  f.messenger.downloadImages = async (messageId, keys) => { downloads.push({ messageId: messageId.startsWith('message:') ? JSON.parse(messageId.slice(8))[2] : messageId, keys }); return keys.map(() => 'data:image/png;base64,iVBORw0KGgo='); };
  await f.input('/bind p', { mention: true }); const write = await f.create();
  await f.input('/ask', { owner: 'member', mention: true }); const read = f.store.bindings().at(-1);
  await f.input('', { owner: 'member', topic: write.topic_id, images: ['img_a'] });
  await f.input('', { owner: 'member', topic: read.topic_id, root: 'wrong', images: ['img_a'] });
  await f.input('', { owner: 'member', mention: true, images: ['img_a'] });
  await f.input('', { topic: 'unknown', images: ['img_a'] });
  assert.equal(downloads.length, 0);
  await f.input('', { owner: 'member', topic: read.topic_id, images: ['img_a'], id: 'om_picture' });
  await f.input('', { owner: 'member', topic: read.topic_id, images: ['img_a'], id: 'om_picture' });
  assert.equal(downloads.length, 1);
  let call = f.calls.findLast(c => c.method === 'turn/start');
  assert.equal(call.params.threadId, read.thread_id); assert.equal(call.params.input[1].type, 'image');
  assert.equal(call.params.sandboxPolicy.type, 'readOnly'); assert.equal(call.params.approvalPolicy, 'never');
  await f.input('see screenshot', { topic: write.topic_id, images: ['img_b'], id: 'om_owner_picture' });
  call = f.calls.findLast(c => c.method === 'turn/start'); assert.equal(call.params.threadId, write.thread_id);
  assert.equal(downloads.length, 2);
});

test('first-turn catchup finds the submitted turn even after newer terminal turns exist', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const a = await f.create(), thread = f.threads.get(a.thread_id);
  thread.preview = 'first task'; thread.status.type = 'active';
  f.store.trackTurn(thread.id, 'first');
  thread.turns = [{ id: 'first', status: 'completed', items: [{ id: 'first-answer', type: 'agentMessage', text: 'first answer' }] },
    ...Array.from({ length: 33 }, (_, n) => ({ id: `later-${n}`, status: n === 32 ? 'inProgress' : 'completed', items: [] }))];
  await f.gateway.agents.get('codex').attachStarted(thread.id, 'first');
  assert.equal(f.output.filter(x => x.text === 'first answer').length, 1);
  assert.equal(f.output.filter(x => x.kind === 'finish').length, 1);
  assert.ok(f.calls.some(c => c.method === 'thread/turns/list' && c.params.cursor));
  assert.ok(f.calls.filter(c => c.method === 'thread/items/list').every(c => c.params.turnId === 'first'));
});

test('topic acknowledgements target accepted member/owner input rather than the root; resume replaces use in group controls', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  const write = await f.create();
  await f.input('/ask', { mention: true, owner: 'member' });
  const read = f.store.bindings().at(-1);
  await f.input('denied', { topic: write.topic_id, owner: 'member', id: 'om_denied' });
  await f.input('read question', { topic: read.topic_id, owner: 'member', id: 'om_read_question' });
  await f.input('write task', { topic: write.topic_id, id: 'om_write_task' });
  assert.deepEqual(f.acknowledgements, ['om_read_question', 'om_write_task']);
  assert.ok(!f.output.some(x => x.text?.startsWith('任务已开始：')));
  const before = f.calls.length;
  await f.input(`/use ${write.thread_id}`, { mention: true });
  assert.equal(f.calls.length, before);
  await f.input(`/resume ${write.thread_id}`, { topic: write.topic_id });
  assert.match(f.output.at(-1).text, /回到群主消息流/);
  await f.input(`/resume ${write.thread_id}`, { mention: true });
  assert.equal(f.store.route(write.thread_id).topicId, write.topic_id);
});

test('help is scoped to group or topic without private command forms or permission changes', async t => {
  const f = fixture(t);
  await f.input('/help');
  await f.input('/help', { mention: true, owner: 'member' });
  assert.equal(f.output.length, 0);
  await f.input('/help', { mention: true });
  const groupHelp = f.output.at(-1).text;
  assert.match(groupHelp, /项目群/);
  for (const command of ['/bind [项目]', '/new —', '/ask [问题] —', '/center、/dashboard', '/help all']) assert.ok(groupHelp.includes(command), command);
  assert.doesNotMatch(groupHelp, /私聊|\/new 项目名|\/sessions|\/resume|\/death|\/approve|无需 @|\/use\b|\/detach\b/);
  await f.input('/help all', { mention: true });
  const all = f.output.at(-1).text;
  for (const command of ['/bind 项目名', '/sessions [游标]', '/resume 会话ID', '/death 会话ID', '/end 会话ID', '/agent [名称] — 同 /cc', '/menu', '/workbench']) assert.ok(all.includes(command), command);
  assert.doesNotMatch(all, /\/new 项目名|\/sessions 项目名|\/approve|无需 @|\/use\b|\/detach\b/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.bindings().length, 0);
  await f.input('/bind p', { mention: true });
  const write = await f.create();
  await f.input('/ask', { mention: true, owner: 'member' });
  const read = f.store.bindings().at(-1);
  const callsBefore = f.calls.length;
  await f.input('/help', { topic: write.topic_id });
  assert.match(f.output.at(-1).text, /可写任务话题/);
  assert.match(f.output.at(-1).text, /\/approve 请求码/);
  assert.match(f.output.at(-1).text, /\/end 同 \/death/);
  assert.doesNotMatch(f.output.at(-1).text, /私聊|\/new 项目名|\/sessions 项目名/);
  await f.input('/help', { topic: read.topic_id });
  assert.match(f.output.at(-1).text, /只读问答话题/);
  assert.match(f.output.at(-1).text, /\/stop[^\n]+仅本人/);
  assert.doesNotMatch(f.output.at(-1).text, /\/approve|\/deny|\/answer|无需 @/);
  const outputBefore = f.output.length;
  await f.input('/help', { topic: read.topic_id, owner: 'member' });
  await f.input('/help', { topic: write.topic_id, owner: 'member' });
  assert.equal(f.output.length, outputBefore);
  assert.equal(f.calls.length, callsBefore);
});

test('ask question creates one read-only topic and submits literal text once for owners and members', async t => {
  for (const owner of ['owner', 'member']) await t.test(owner, async t => {
    const f = fixture(t); await f.input('/bind p', { mention: true });
    const question = '当前公司行动做交易限制的逻辑是什么样子的？\n请保留  这些空格';
    const options = { owner, mention: true, id: 'ask-question' };
    await f.input(`/ask  ${question}  `, options);
    await f.input(`/ask  ${question}  `, options);
    const rows = f.store.bindings(); assert.equal(rows.length, 1);
    const row = rows[0]; assert.equal(row.mode, 'read'); assert.equal(f.store.threadMode(row.thread_id), 'read');
    const starts = f.calls.filter(c => c.method === 'thread/start'); assert.equal(starts.length, 1);
    assert.equal(starts[0].params.sandbox, 'read-only'); assert.equal(starts[0].params.approvalPolicy, 'never');
    assert.equal(starts[0].params.config['features.shell_tool'], false);
    assert.deepEqual(starts[0].params.dynamicTools.map(tool => tool.name), ['project_query', 'flux_skill', 'flux']);
    const turns = f.calls.filter(c => c.method === 'turn/start'); assert.equal(turns.length, 1);
    assert.equal(turns[0].params.threadId, row.thread_id);
    assert.deepEqual(turns[0].params.input, [{ type: 'text', text: question }]);
    assert.deepEqual(turns[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.equal(turns[0].params.approvalPolicy, 'never');
    assert.deepEqual(f.acknowledgements, ['ask-question']);
    assert.ok(sameTarget(f.store.messageTarget('ask-question'), row.target));
    await f.gateway.agents.get('codex').notification({ method: 'item/completed', params: { threadId: row.thread_id, turnId: f.threads.get(row.thread_id).turns.at(-1).id, item: { id: 'answer', type: 'agentMessage', text: '交易限制说明' } } });
    assert.ok(sameTarget(f.output.at(-1).target, row.target));
    assert.equal(f.output.at(-1).text, '交易限制说明');
    await f.input('/ask /death', { owner, mention: true });
    const literal = f.calls.filter(c => c.method === 'turn/start').at(-1);
    assert.deepEqual(literal.params.input, [{ type: 'text', text: '/death' }]);
    assert.equal(f.store.bindings().length, 2);
    assert.equal(f.calls.filter(c => ['thread/unsubscribe', 'turn/interrupt'].includes(c.method)).length, 0);
  });
});

test('ask question preserves empty creation, exact command boundaries and ingress permissions', async t => {
  const f = fixture(t);
  await f.input('/ask question', { owner: 'member', mention: true });
  assert.equal(f.output.length, 0); assert.equal(f.calls.length, 0);
  await f.input('/bind p', { mention: true });
  const write = await f.create(); const before = f.calls.length;
  for (const text of ['/ask question', '/askfoo question', '/ask/death', '/new question']) {
    await f.input(text, { owner: 'member' });
    await f.input(text, { owner: 'member', topic: write.topic_id, mention: true });
  }
  for (const text of ['/askfoo question', '/ask/death', '/new question']) await f.input(text, { owner: 'member', mention: true });
  const dm = event('/ask question', { owner: 'member', mention: true }); dm.message.chat_type = 'p2p';
  f.gateway.receive(dm); await f.gateway.idle();
  assert.equal(f.calls.length, before);
  await f.input('/ask question', { owner: 'member', mention: true, images: ['img_test'] });
  assert.match(f.output.at(-1).text, /图片或附件消息不能执行管理命令/); assert.equal(f.calls.length, before);
  await f.input('/ask  \n\t', { owner: 'member', mention: true });
  const row = f.store.bindings().at(-1); assert.equal(row.mode, 'read');
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 0);
  assert.deepEqual(f.acknowledgements, []);
  const outputBefore = f.output.length;
  await f.input('/ask question', { owner: 'member', topic: row.topic_id });
  assert.equal(f.output.length, outputBefore);
});

test('ask question failures preserve dedup and known topic without automatic submission or retry', async t => {
  for (const stage of ['topic', 'thread', 'permissions', 'confirmation', 'turn']) await t.test(stage, async t => {
    const f = fixture(t); await f.input('/bind p', { mention: true });
    const request = f.rpc.request, send = f.messenger.send;
    if (stage === 'topic') f.messenger.openTopic = async () => { throw new Error('topic failure'); };
    if (stage === 'confirmation') f.messenger.send = async (target, text) => { if (text.startsWith('已创建只读问答')) throw new Error('confirmation failure'); return send(target, text); };
    f.rpc.request = async (method, params) => {
      if (method === (stage === 'thread' ? 'thread/start' : stage === 'turn' ? 'turn/start' : 'none')) { f.calls.push({ method, params }); throw new Error(stage + ' failure'); }
      const result = await request(method, params);
      if (stage === 'permissions' && method === 'thread/start') result.sandbox.type = 'workspaceWrite';
      return result;
    };
    const options = { owner: 'member', mention: true, id: 'failed-question' };
    await f.input('/ask question', options);
    await f.input('/ask question', options);
    assert.equal(f.calls.filter(c => c.method === 'thread/start').length, stage === 'topic' ? 0 : 1);
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, stage === 'turn' ? 1 : 0);
    assert.deepEqual(f.acknowledgements, []);
    assert.equal(f.store.db.prepare('SELECT state FROM inbound WHERE message_id=?').get(f.store.messageKey('failed-question')).state, 'unknown');
    if (stage !== 'topic') {
      const row = f.store.bindings()[0]; assert.equal(row.mode, 'read');
      assert.ok(sameTarget(f.output.at(-1).target, row.target));
      assert.equal(Boolean(row.thread_id), ['confirmation', 'turn'].includes(stage));
    }
    f.rpc.request = request; f.messenger.send = send;
    f.restart(); await f.gateway.restore();
    await f.input('/ask question', options);
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, stage === 'turn' ? 1 : 0);
  });
});

test('topic messages arriving during ask creation run after the inline first question', async t => {
  const f = fixture(t); await f.input('/bind p', { mention: true });
  let release, entered; const barrier = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; }); const request = f.rpc.request;
  f.rpc.request = async (method, params) => { if (method === 'thread/start') { entered(); await barrier; } return request(method, params); };
  f.gateway.receive(event('/ask first question', { owner: 'member', mention: true, id: 'first' }));
  await waiting;
  const row = f.store.bindings()[0];
  f.gateway.receive(event('follow-up', { owner: 'member2', topic: row.topic_id }));
  release(); await f.gateway.idle();
  const turns = f.calls.filter(c => ['turn/start', 'turn/steer'].includes(c.method));
  assert.deepEqual(turns.map(c => [c.method, c.params.input[0].text]), [['turn/start', 'first question'], ['turn/steer', 'follow-up']]);
  assert.deepEqual(f.acknowledgements, ['first']);
});

test('plain group mentions create independent read topics and submit owner/member questions exactly once', async t => {
  for(const owner of ['owner','member']) await t.test(owner,async t=>{
    const f=fixture(t);await f.input('/bind p',{mention:true});
    const options={owner,mention:true,id:'plain-question'};
    const question='查一下 test 环境的日志\n保留这行';
    await f.input(question,options);await f.input(question,options);
    const row=f.store.bindings()[0];assert.equal(row.mode,'read');
    assert.equal(f.calls.filter(c=>c.method==='thread/start').length,1);
    assert.deepEqual(f.calls.find(c=>c.method==='turn/start').params.input,[{type:'text',text:question}]);
    assert.deepEqual(f.acknowledgements,['plain-question']);
    await f.input('继续查询',{owner,topic:row.topic_id,mention:true});
    assert.equal(f.calls.at(-1).method,'turn/steer');assert.equal(f.store.bindings().length,1);
    await f.input('另一个问题',{owner,mention:true});assert.equal(f.store.bindings().length,2);
    assert.notEqual(f.store.bindings()[0].thread_id,f.store.bindings()[1].thread_id);
  });
});

test('bare mentions create empty read topics; default entry retains command, image and authorization boundaries', async t => {
  const f=fixture(t);await f.input('问题',{owner:'member',mention:true});assert.equal(f.store.bindings().length,0);
  await f.input('/bind p',{mention:true});
  await f.input('',{owner:'member',mention:true});assert.equal(f.store.bindings().length,1);
  assert.equal(f.calls.filter(c=>c.method==='turn/start').length,0);
  for(const text of ['未提及的文字',''])await f.input(text,{owner:'member'});
  for(const text of ['/new','/askfoo','/bind q','/approve token'])await f.input(text,{owner:'member',mention:true});
  const dm=event('私聊',{owner:'member',mention:true});dm.message.chat_type='p2p';f.gateway.receive(dm);await f.gateway.idle();
  await f.input('未知话题',{owner:'member',mention:true,topic:'foreign'});
  let downloads=0;f.messenger.downloadImages=async()=>{downloads++;return[];};
  await f.input('图文',{owner:'member',mention:true,images:['img_a']});
  assert.equal(downloads,0);assert.match(f.output.at(-1).text,/进入话题/);
  assert.equal(f.store.bindings().length,1);
  await f.input('/new',{mention:true});assert.equal(f.store.bindings().at(-1).mode,'write');
  await f.input('试图写入',{owner:'member',topic:f.store.bindings().at(-1).topic_id,mention:true});
  assert.equal(f.calls.filter(c=>c.method==='turn/start').length,0);
});

test('default mention failure is not retried and concurrent followup stays behind first question',async t=>{
  const f=fixture(t);await f.input('/bind p',{mention:true});
  let release;const gate=new Promise(r=>{release=r;});
  const original=f.messenger.openTopic;
  f.messenger.openTopic=async(...args)=>{const target=await original(...args);await gate;return target;};
  f.gateway.receive(event('首问',{owner:'member',mention:true,id:'first-default'}));
  await new Promise(r=>setImmediate(r));release();await f.gateway.idle();
  const row=f.store.bindings()[0];await f.input('跟进',{owner:'member',topic:row.topic_id});
  assert.deepEqual(f.calls.filter(c=>['turn/start','turn/steer'].includes(c.method)).map(c=>c.params.input[0].text),['首问','跟进']);
  const count=f.calls.length;f.messenger.openTopic=async()=>{throw Error('failed');};
  const options={owner:'member',mention:true,id:'default-failed'};await f.input('失败',options);await f.input('失败',options);
  assert.equal(f.calls.length,count);assert.equal(f.store.bindings().length,1);
});

test('Flux dispatch validates project and active binding, rejects stale output and cancels per run',async t=>{
  const f=fixture(t);await f.input('/bind p',{mention:true});await f.input('/ask',{owner:'member',mention:true});
  const row=f.store.bindings()[0],agent=f.gateway.agents.get('codex');
  await f.input('query',{owner:'member',topic:row.topic_id});const turnId=f.store.runsForSession(row.thread_id)[0].turnId;
  const invocations=[],cancellations=[];let complete;
  agent.flux={execute:async(...args)=>{invocations.push(args);return new Promise(r=>{complete=r;});},cancel:(...args)=>cancellations.push(args),close:()=>{}};
  const pending=agent.handleRequest({id:200,method:'item/tool/call',params:{threadId:row.thread_id,turnId,tool:'flux',arguments:{args:['service','list','--json']}}});
  await new Promise(r=>setImmediate(r));assert.equal(invocations[0][0],f.dir);
  f.store.detach(row.target);complete({text:'DO_NOT_DELIVER',truncated:false});await pending;
  assert.deepEqual(f.replies.at(-1),{id:200,error:true});
  agent.forget(row.thread_id,turnId);assert.deepEqual(cancellations.at(-1),[row.thread_id,turnId]);
  f.store.bind(row.target,row.thread_id);f.threads.get(row.thread_id).cwd=f.config.projects.q;
  await agent.handleRequest({id:201,method:'item/tool/call',params:{threadId:row.thread_id,tool:'flux',arguments:{args:['service','list','--json']}}});
  assert.equal(invocations.length,1);assert.equal(f.replies.at(-1).result.success,false);
});

async function idleReadTopic(t) {
  const f=fixture(t);let time=0;f.gateway.now=()=>time;
  await f.input('/bind p',{mention:true});await f.input('首问',{owner:'member',mention:true});
  const row=f.store.bindings()[0],thread=f.threads.get(row.thread_id);
  thread.status.type='idle';thread.turns[0].status='completed';
  await f.gateway.agents.get('codex').notification({method:'turn/completed',params:{threadId:thread.id,turn:thread.turns[0]}});
  return {...f,get gateway(){return f.gateway;},get store(){return f.store;},row,thread,setTime:value=>{time=value;}};
}

test('read topic sleeps only after five idle minutes and wakes original session before one deduplicated input',async t=>{
  const f=await idleReadTopic(t),id=f.row.thread_id;
  f.setTime(299999);await f.gateway.sleepIdleReadTopics();assert.equal(f.calls.some(c=>c.method==='thread/unsubscribe'),false);
  f.setTime(300000);await f.gateway.sleepIdleReadTopics();
  assert.equal(f.calls.at(-1).method,'thread/unsubscribe');assert.equal(f.store.binding(f.row.target),id);
  assert.equal(f.gateway.isActive(id),false);assert.equal(f.calls.some(c=>c.method==='turn/interrupt'),false);
  const replies=f.output.length;
  await f.gateway.agents.get('codex').notification({method:'item/completed',params:{threadId:id,turnId:f.thread.turns[0].id,item:{type:'agentMessage',text:'LATE'}}});
  assert.equal(f.output.length,replies);
  const offset=f.calls.length,options={owner:'member',topic:f.row.topic_id,id:'wake-once'};
  await f.input('醒来继续',options);await f.input('醒来继续',options);
  const calls=f.calls.slice(offset);assert.ok(calls.findIndex(c=>c.method==='thread/resume')<calls.findIndex(c=>c.method==='turn/start'));
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1);assert.equal(calls.some(c=>c.method==='thread/start'),false);
  assert.equal(f.store.binding(f.row.target),id);assert.equal(f.gateway.isActive(id),true);
  assert.equal(f.gateway.readTopics.get(id).lastActivity,300000);
});

test('sleep skips active, unknown, pending runs, private and writable topics; activity resets timeout',async t=>{
  const f=await idleReadTopic(t);await f.create();await f.gateway.dispatch('dm','/new p');
  f.setTime(300000);
  for(const state of ['active','notLoaded','systemError']){f.thread.status.type=state;await f.gateway.sleepIdleReadTopics();}
  f.thread.status.type='idle';f.thread.turns[0].status='inProgress';await f.gateway.sleepIdleReadTopics();
  assert.equal(f.calls.some(c=>c.method==='thread/unsubscribe'),false);
  f.thread.turns[0].status='completed';
  await f.input('/status',{owner:'member',topic:f.row.topic_id});
  f.setTime(599999);await f.gateway.sleepIdleReadTopics();assert.equal(f.calls.some(c=>c.method==='thread/unsubscribe'),false);
  f.setTime(600000);await f.gateway.sleepIdleReadTopics();
  assert.deepEqual(f.calls.filter(c=>c.method==='thread/unsubscribe').map(c=>c.params.threadId),[f.row.thread_id]);
});

test('queued input or new output during idle check prevents stale sleep',async t=>{
  const f=await idleReadTopic(t);f.setTime(300000);
  let release,entered;const gate=new Promise(r=>{release=r;});const inside=new Promise(r=>{entered=r;});
  const request=f.rpc.request;let block=true;
  f.rpc.request=async(method,params)=>{if(block&&method==='thread/read'){block=false;entered();await gate;}return request(method,params);};
  const sleep=f.gateway.sleepIdleReadTopics();await inside;
  f.gateway.receive(event('刚到的问题',{owner:'member',topic:f.row.topic_id,id:'race-input'}));
  release();await sleep;await f.gateway.idle();
  assert.equal(f.calls.some(c=>c.method==='thread/unsubscribe'),false);
  assert.equal(f.calls.filter(c=>c.method==='turn/start').length,2);
});

test('pending output finishes and resets idle interval before unsubscribe',async t=>{
  const f=await idleReadTopic(t);f.setTime(300000);
  let release;const gate=new Promise(r=>{release=r;});const send=f.messenger.send;
  f.messenger.send=async(...args)=>{await gate;return send(...args);};
  f.store.setSyncAll(f.row.thread_id,true);
  const output=f.gateway.agents.get('codex').notification({method:'item/completed',params:{threadId:f.row.thread_id,turnId:f.thread.turns[0].id,item:{type:'agentMessage',text:'刚发出的回答'}}});
  await new Promise(r=>setImmediate(r));const sleep=f.gateway.sleepIdleReadTopics();
  release();await output;await sleep;
  assert.equal(f.calls.some(c=>c.method==='thread/unsubscribe'),false);
  assert.equal(f.gateway.readTopics.get(f.row.thread_id).lastActivity,300000);
});

test('sleep/read and wake failures preserve binding without task submission or automatic retry',async t=>{
  const f=await idleReadTopic(t);f.setTime(300000);const request=f.rpc.request;
  let reads=0;f.rpc.request=async(method,params)=>{if(method==='thread/read'){reads++;throw Error('offline');}return request(method,params);};
  await f.gateway.sleepIdleReadTopics();await f.gateway.sleepIdleReadTopics();assert.equal(reads,1);assert.equal(f.gateway.isActive(f.row.thread_id),true);
  f.rpc.request=request;await f.input('/status',{owner:'member',topic:f.row.topic_id});f.setTime(600000);await f.gateway.sleepIdleReadTopics();
  const starts=f.calls.filter(c=>c.method==='turn/start').length;let resumes=0;
  f.rpc.request=async(method,params)=>{if(method==='thread/resume'){resumes++;throw Error('resume failed');}return request(method,params);};
  const options={owner:'member',topic:f.row.topic_id,id:'wake-failed'};
  await f.input('继续',options);await f.input('继续',options);await f.gateway.sleepIdleReadTopics();
  assert.equal(resumes,1);assert.equal(f.calls.filter(c=>c.method==='turn/start').length,starts);
  assert.equal(f.store.binding(f.row.target),f.row.thread_id);assert.equal(f.gateway.isActive(f.row.thread_id),false);assert.match(f.output.at(-1).text,/本条消息未提交/);
});

test('uncertain unsubscribe requires resume; simultaneous wake messages serialize, explicit death removes auto-resume',async t=>{
  const f=await idleReadTopic(t);f.setTime(300000);const request=f.rpc.request;let unsubscribe=0;
  f.rpc.request=async(method,params)=>{if(method==='thread/unsubscribe'&&unsubscribe++===0)throw Error('unknown');return request(method,params);};
  await f.gateway.sleepIdleReadTopics();assert.equal(f.gateway.isActive(f.row.thread_id),false);
  await Promise.all([f.input('first',{owner:'member',topic:f.row.topic_id}),f.input('second',{owner:'member2',topic:f.row.topic_id})]);
  assert.equal(f.calls.filter(c=>c.method==='thread/resume').length,1);
  assert.deepEqual(f.calls.filter(c=>['turn/start','turn/steer'].includes(c.method)).slice(-2).map(c=>c.params.input[0].text),['first','second']);
  f.thread.status.type='idle';f.thread.turns.at(-1).status='completed';
  await f.input(`/death ${f.row.thread_id}`,{mention:true});
  assert.equal(f.store.route(f.row.thread_id),undefined);assert.equal(f.gateway.readTopics.has(f.row.thread_id),false);
  const count=f.calls.length;await f.input('不能恢复',{owner:'member',topic:f.row.topic_id});assert.equal(f.calls.length,count);
});

test('gateway restart restores sleeping binding and resets clock; close stops the scheduler',async t=>{
  const f=await idleReadTopic(t);f.setTime(300000);await f.gateway.sleepIdleReadTopics();
  f.restart();f.gateway.now=()=>123;await f.gateway.restore();
  assert.equal(f.gateway.isActive(f.row.thread_id),true);assert.equal(f.gateway.readTopics.get(f.row.thread_id).lastActivity,123);
  f.gateway.startReadTopicIdleTimer();const timer=f.gateway.readIdleTimer;
  f.gateway.startReadTopicIdleTimer();assert.equal(f.gateway.readIdleTimer,timer);
  await f.gateway.close();assert.equal(timer._destroyed,true);
  const count=f.calls.length;await f.gateway.sleepIdleReadTopics();assert.equal(f.calls.length,count);
});

test('resolved/completed read requests cannot start Flux after an awaited read or return late results',async t=>{
  for(const phase of ['reading','executing'])await t.test(phase,async t=>{
    const f=await idleReadTopic(t),agent=f.gateway.agents.get('codex'),id=f.row.thread_id;
    await f.input('query',{owner:'member',topic:f.row.topic_id});const turnId=f.store.runsForSession(id)[0].turnId;
    let release,entered;const gate=new Promise(r=>{release=r;});const inside=new Promise(r=>{entered=r;});
    const request=f.rpc.request;let block=true,queries=0;const cancelled=[];
    if(phase==='reading')f.rpc.request=async(method,params)=>{if(block&&method==='thread/read'){block=false;entered();await gate;}return request(method,params);};
    agent.flux={execute:async()=>{queries++;entered();await gate;return{text:'LATE_RESULT'};},cancel:()=>{},cancelRequest:requestId=>cancelled.push(requestId),close:()=>{}};
    const pending=agent.handleRequest({id:202,method:'item/tool/call',params:{threadId:id,turnId,tool:'flux',arguments:{args:['service','list','--json']}}});
    await inside;
    await agent.notification({method:'serverRequest/resolved',params:{threadId:id,requestId:202}});
    agent.forget(id,turnId);release();await pending;
    assert.equal(queries,phase==='reading'?0:1);assert.deepEqual(cancelled,[202]);
    assert.equal(f.replies.some(reply=>reply.id===202),false);assert.equal(agent.requests.has(202),false);
  });
});

test('output arriving during status read blocks sleep even while the send has not completed',async t=>{
  const f=await idleReadTopic(t);f.setTime(300000);f.store.setSyncAll(f.row.thread_id,true);
  let releaseRead,readEntered,releaseSend,sendEntered;
  const readGate=new Promise(r=>{releaseRead=r;}),reading=new Promise(r=>{readEntered=r;});
  const sendGate=new Promise(r=>{releaseSend=r;}),sending=new Promise(r=>{sendEntered=r;});
  const request=f.rpc.request,send=f.messenger.send;let block=true;
  f.rpc.request=async(method,params)=>{if(block&&method==='thread/read'){block=false;readEntered();await readGate;}return request(method,params);};
  f.messenger.send=async(...args)=>{sendEntered();await sendGate;return send(...args);};
  const sleep=f.gateway.sleepIdleReadTopics();await reading;
  const output=f.gateway.agents.get('codex').notification({method:'item/completed',params:{threadId:f.row.thread_id,turnId:f.thread.turns[0].id,item:{type:'agentMessage',text:'发出中'}}});
  await sending;releaseRead();await sleep;
  assert.equal(f.calls.some(c=>c.method==='thread/unsubscribe'),false);assert.equal(f.gateway.isActive(f.row.thread_id),true);
  releaseSend();await output;
});

test('empty idle topic closes, survives restart and creates one new read session in the same topic',async t=>{
  const f=fixture(t);let time=0;f.gateway.now=()=>time;
  await f.input('/bind p',{mention:true});await f.input('',{owner:'member',mention:true});
  const row=f.store.bindings()[0],old=row.thread_id;time=300000;await f.gateway.sleepIdleReadTopics();
  assert.equal(f.store.readWake(old),1);assert.equal(f.calls.at(-1).method,'thread/unsubscribe');
  f.restart();const start=f.calls.length;await f.gateway.restore();assert.equal(f.calls.length,start);assert.equal(f.gateway.isActive(old),false);
  const options={owner:'member',topic:row.topic_id,id:'empty-first'};
  await f.input('首次交流',options);await f.input('首次交流',options);
  const next=f.store.binding(row.target);assert.notEqual(next,old);assert.equal(f.store.readWake(next),0);
  assert.equal(f.store.threadMode(next),'read');assert.equal(f.store.threadMode(old),'read');assert.equal(f.store.bindings().length,1);
  const calls=f.calls.slice(start);assert.equal(calls.filter(c=>c.method==='thread/start').length,1);
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1);assert.equal(calls.find(c=>c.method==='turn/start').params.threadId,next);
  assert.equal(calls.some(c=>c.method==='thread/resume'&&c.params.threadId===old),false);
});

test('unknown empty replacement never creates twice across restart and explicit death removes its placeholder',async t=>{
  const f=fixture(t);let time=0;f.gateway.now=()=>time;
  await f.input('/bind p',{mention:true});await f.input('/ask',{owner:'member',mention:true});
  const row=f.store.bindings()[0];time=300000;await f.gateway.sleepIdleReadTopics();
  const request=f.rpc.request;let attempts=0;
  f.rpc.request=async(method,params)=>{if(method==='thread/start'){attempts++;throw Error('unknown create');}return request(method,params);};
  await f.input('first',{owner:'member',topic:row.topic_id});assert.equal(f.store.readWake(row.thread_id),2);
  f.restart();await f.gateway.restore();await f.input('second',{owner:'member',topic:row.topic_id});
  assert.equal(attempts,1);assert.equal(f.calls.some(c=>c.method==='turn/start'),false);
  f.threads.delete(row.thread_id);await f.input(`/death ${row.thread_id}`,{mention:true});
  assert.equal(f.store.binding(row.target),undefined);
});

test('empty-wake CAS guards read-only group identity and cannot overwrite another topic',async t=>{
  const f=fixture(t);await f.input('/bind p',{mention:true});
  const write=await f.create();assert.throws(()=>f.store.parkEmptyReadThread(write.thread_id),/状态已变更/);
  await f.input('/ask',{owner:'member',mention:true});const a=f.store.bindings().at(-1);
  await f.input('/ask',{owner:'member',mention:true});const b=f.store.bindings().at(-1);
  f.store.parkEmptyReadThread(a.thread_id);assert.throws(()=>f.store.parkEmptyReadThread(a.thread_id),/状态已变更/);
  f.store.beginReadWake(a.thread_id);assert.throws(()=>f.store.beginReadWake(a.thread_id),/不会重复创建/);
  assert.throws(()=>f.store.completeReadWake(a.thread_id,write.thread_id),/必须保持只读/);
  assert.throws(()=>f.store.completeReadWake(a.thread_id,b.thread_id),/UNIQUE/);
  assert.equal(f.store.binding(a.target),a.thread_id);assert.equal(f.store.binding(b.target),b.thread_id);
  assert.equal(f.store.readWake(a.thread_id),2);
  f.restart();assert.equal(f.store.readWake(a.thread_id),2);assert.equal(f.store.readWake(write.thread_id),0);
});


test('Flux skill, native exit status and legacy-tool migration are reported without retry', async t => {
  const f = fixture(t);
  await f.input('/bind p', { mention: true }); await f.input('/ask', { owner: 'member', mention: true });
  const row = f.store.bindings()[0], agent = f.gateway.agents.get('codex');
  await f.input('query',{owner:'member',topic:row.topic_id});const turnId=f.store.runsForSession(row.thread_id)[0].turnId;
  let calls = 0;
  agent.flux = { skill: () => ({ text: 'NATIVE_SKILL' }), execute: async () => { calls++; return { exitCode: 7, signal: null, stderr: 'executor missing', stdout: '' }; }, cancel: () => {}, close: () => {} };
  for (const [id, tool, args] of [[301, 'flux_skill', {}], [302, 'flux', { args: ['xxl', 'inspect'] }], [303, 'flux_query', { operation: 'environments' }]]) {
    await agent.handleRequest({ id, method: 'item/tool/call', params: { threadId: row.thread_id, turnId, tool, arguments: args } });
  }
  assert.equal(f.replies.find(r => r.id === 301).result.success, true);
  assert.match(f.replies.find(r => r.id === 301).result.contentItems[0].text, /NATIVE_SKILL/);
  assert.equal(f.replies.find(r => r.id === 302).result.success, false);
  assert.match(f.replies.find(r => r.id === 302).result.contentItems[0].text, /executor missing/);
  assert.equal(f.replies.find(r => r.id === 303).result.success, false);
  assert.match(f.replies.find(r => r.id === 303).result.contentItems[0].text, /新建.*原会话历史保留/);
  assert.equal(calls, 1); assert.equal(f.store.binding(row.target), row.thread_id);
});

test('optional Flux: disabled declarations, denied forged calls, frozen turns and new-topic boundary',async t=>{
 const {integrationConfig}=await import('../packages/god-core/integrations.mjs');
 const f=fixture(t);f.gateway.workflow.integrationDefaults=integrationConfig({...f.config,integrations:{schema:'darwin-integrations/v1'}});
 await f.input('/bind p',{mention:true});await f.input('/ask',{owner:'member',mention:true});
 const row=f.store.bindings()[0],agent=f.gateway.agents.get('codex'),created=f.calls.findLast(c=>c.method==='thread/start');
 assert.deepEqual(created.params.dynamicTools.map(x=>x.name),['project_query']);assert.doesNotMatch(created.params.developerInstructions,/flux_skill|Flux 是/);
 await f.input('query',{owner:'member',topic:row.topic_id});const run=f.store.runsForSession(row.thread_id)[0];let called=0;agent.flux={execute:async()=>{called++;return{};},cancel(){},close(){}};
 await agent.handleRequest({id:901,method:'item/tool/call',params:{threadId:row.thread_id,turnId:run.turnId,tool:'flux',arguments:{args:[]}}});assert.equal(called,0);assert.equal(f.replies.at(-1).result.success,false);
 f.gateway.workflow.integrationDefaults=integrationConfig({...f.config,integrations:{schema:'darwin-integrations/v1',flux:{enabled:true}}});
 assert.equal(f.store.runRecord(run.id).toolPolicy.fluxEnabled,false);
 assert.throws(()=>agent.assertFluxIntegration(row.thread_id,'forged',f.dir));
 await agent.notification({method:'turn/completed',params:{threadId:row.thread_id,turn:{id:run.turnId,status:'completed',items:[]}}});f.threads.get(row.thread_id).status.type='idle';f.threads.get(row.thread_id).turns.at(-1).status='completed';
 const count=f.calls.filter(c=>c.method==='turn/start').length;await f.input('new query',{owner:'member',topic:row.topic_id});assert.equal(f.calls.filter(c=>c.method==='turn/start').length,count);assert.ok(f.output.some(x=>/新建话题/.test(x.text)));
});

test('historical accepted read turn retains legacy tool semantics after restart with disabled defaults',async t=>{
 const f=fixture(t);await f.input('/bind p',{mention:true});await f.input('/ask',{owner:'member',mention:true});const row=f.store.bindings()[0];
 await f.input('query',{owner:'member',topic:row.topic_id});const run=f.store.runsForSession(row.thread_id)[0];
 const historical={...run};delete historical.toolPolicy;delete historical.minReader;
 f.store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify(historical),run.id);
 f.store.db.prepare('DELETE FROM metadata WHERE key=?').run('tool-policy:'+row.thread_id);
 f.config.integrations={schema:'darwin-integrations/v1'};f.restart();
 const agent=f.gateway.agents.get('codex');const policy=agent.assertFluxIntegration(row.thread_id,run.turnId,f.dir);
 const newRow=f.store.createRun({...historical,id:'new-read-chat',turnId:'new-turn'});assert.equal(newRow.minReader,2);assert.throws(()=>agent.assertFluxIntegration(row.thread_id,'new-turn',f.dir));for(const minReader of [undefined,null,1,1.5,'2',NaN])assert.throws(()=>f.store.updateRun(newRow.id,{minReader}));assert.equal(f.store.runRecord(newRow.id).minReader,2);f.store.updateRun(newRow.id,{state:'cancelled',executionEnded:true});
 assert.equal(policy.origin,'legacy');assert.equal(policy.flux,null);assert.equal(policy.fluxEnabled,true);
 assert.equal(agent.toolPolicy(f.dir,'read',row.thread_id).origin,'legacy');
 assert.throws(()=>agent.assertFluxIntegration(row.thread_id,'wrong-turn',f.dir));
 assert.throws(()=>agent.assertFluxIntegration(row.thread_id,run.turnId,f.config.projects.q));
 f.store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify({...historical,project:'q'}),run.id);
 assert.throws(()=>agent.assertFluxIntegration(row.thread_id,run.turnId,f.dir));
 f.store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify(historical),run.id);
 await f.input('continue',{owner:'member',topic:row.topic_id});assert.equal(f.calls.at(-1).method,'turn/steer');
 assert.equal(f.store.runRecord(run.id).toolPolicy,undefined);assert.equal(f.store.runRecord(run.id).turnId,run.turnId);
 f.store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify({...historical,minReader:2}),run.id);
 assert.throws(()=>agent.assertFluxIntegration(row.thread_id,run.turnId,f.dir));
});
test('failed ask permission marker cannot modify an existing native identity owner',async t=>{const f=fixture(t);await f.input('/bind p',{mention:true});const id=uuid(990001),thread={id,cwd:f.dir,source:'cli',status:{type:'idle'},turns:[]};f.threads.set(id,thread);f.store.bind('dm',id);const originalRoute=f.store.route(id),request=f.rpc.request;f.rpc.request=async(method,params)=>{const result=await request(method,params);return method==='thread/start'?{...result,thread,sandbox:{type:'workspaceWrite',networkAccess:false}}:result;};await f.input('/ask',{owner:'member',mention:true,id:'collision-read-origin'});assert.equal(f.store.threadMode(id),'write');assert.deepEqual(f.store.route(id),originalRoute);assert.equal(f.calls.filter(x=>x.method==='turn/start').length,0);assert.match(f.output.at(-1).text,/只读权限未生效/);});
test('failed read-origin only records fresh identity and preserves all owner kinds atomically',t=>{const f=fixture(t),s=f.store;s.db.prepare('INSERT INTO wb_sessions VALUES (?,?,?)').run('workflow-write','original','write');s.db.prepare('INSERT INTO work_sessions VALUES (?,?,?)').run('work-write','original','write');s.db.prepare('INSERT INTO collaboration_members VALUES (?,?,?,?)').run('collab-write','original','write','execute');s.createRun({id:'original-run',source:'chat',sessionId:'run-write',state:'completed',executionEnded:true,access:'write'});s.createRun({id:'uncertain-create',source:'history',state:'unknown',historyCandidateSessionId:'candidate',historySourceSessionId:'source',access:'inspect'});s.saveClaude({id:'native-claude',cwd:f.dir});s.savePi({id:'native-pi',cwd:f.dir,mode:'write'});s.db.prepare('INSERT INTO continuity_segments VALUES (?,?,?,?,?)').run('logical',0,'instance','segment-native','{}');s.db.prepare('INSERT INTO continuity_operations VALUES (?,?,?,?,?,?)').run('operation','logical',0,'boundary',0,JSON.stringify({targetSessionId:'continuation-candidate'}));s.markReadThread('existing-read');s.markInspectThread('existing-inspect');for(const id of ['workflow-write','work-write','collab-write','run-write','candidate','source','claude:native-claude','pi:native-pi','existing-read','existing-inspect','segment-native','continuation-candidate']){const mode=s.threadMode(id);assert.equal(s.markFailedReadOrigin(id),false,id);assert.equal(s.threadMode(id),mode,id);}assert.equal(s.markFailedReadOrigin('fresh-rejected-ask'),true);assert.equal(s.threadMode('fresh-rejected-ask'),'read');assert.equal(s.markFailedReadOrigin('fresh-rejected-ask'),false);});

test('Codex reconnect restores only live bindings, keeps sleeping topics parked and accepts new group questions', async t => {
  const f = fixture(t);
  await f.input('/bind p', { mention: true });
  await f.input('first', { mention: true });
  const live = f.store.bindings()[0];
  await f.input('/ask', { mention: true });
  const sleeping = f.store.bindings().find(row => row.thread_id !== live.thread_id);
  f.gateway.readTopics.get(sleeping.thread_id).state = 'sleeping';
  const agent = f.gateway.agents.get('codex');
  const count = f.calls.length;
  f.rpc.emit('disconnect', new Error('upgrade'));
  assert.equal(agent.available, false);
  await f.input('during outage', { mention: true, id: 'offline-question' });
  assert.match(f.output.at(-1).text, /Codex.*自动重连.*[\s\S]*未提交给模型/);
  assert.equal(f.store.db.prepare('SELECT state FROM inbound WHERE message_id=?').get(f.store.messageKey('offline-question')).state, 'failed');
  assert.equal(f.calls.length, count);
  f.rpc.emit('reconnected');
  await f.gateway.idle();
  assert.equal(agent.available, true);
  assert.equal(agent.flux.closed, false);
  const recovery = f.calls.slice(count);
  assert.deepEqual(recovery.filter(c => c.method === 'thread/resume').map(c => c.params.threadId), [live.thread_id]);
  assert.equal(recovery.find(c => c.method === 'thread/resume').params.sandbox, 'read-only');
  assert.ok(recovery.every(c => !c.method.startsWith('turn/') && c.method !== 'thread/start'));
  await f.input('new question', { mention: true });
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 2);
});
