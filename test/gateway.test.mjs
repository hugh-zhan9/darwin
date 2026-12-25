import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { Gateway, normalizeMessage } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';

const ID = '01950000-0000-7000-8000-000000000001';
const ID2 = '01950000-0000-7000-8000-000000000002';

test('private failed Codex session offers an exit and can be detached or replaced without retrying', async t => {
  for (const command of ['/death', '/new project']) await t.test(command, async t => {
    const f = fixture(t); f.store.bind('dm', ID);
    f.thread.status.type = 'systemError';
    f.thread.turns = [{ id: 'failed-turn', status: 'failed', error: { message: '401 Unauthorized invalid_api_key sk-private-value' }, items: [] }];
    await f.gateway.dispatch('dm', '/stop');
    assert.match(f.output.at(-1).text, /认证失败/);
    assert.match(f.output.at(-1).text, /\/death/);
    assert.match(f.output.at(-1).text, /\/cc pi/);
    assert.doesNotMatch(f.output.at(-1).text, /sk-private-value|请.*\/stop/);
    await f.gateway.dispatch('dm', command);
    assert.equal(f.store.binding('dm'), command === '/death' ? undefined : ID2);
    assert.equal(f.calls.some(call => ['turn/start', 'turn/interrupt'].includes(call.method)), false);
    assert.ok(f.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === ID));
  });
});

test('failed-session exit retains uncertain submissions, missing failures and newer active turns', async t => {
  for (const scenario of ['empty', 'completed', 'unknown-run', 'queued', 'submitting', 'new-turn', 'read-error']) await t.test(scenario, async t => {
    const f = fixture(t); f.store.bind('dm', ID); f.thread.status.type = 'systemError';
    f.thread.turns = scenario === 'empty' ? [] : [{ id: 'failed-turn', status: scenario === 'completed' ? 'completed' : 'failed', items: [] }];
    if (['unknown-run', 'queued'].includes(scenario)) f.gateway.runs.create({ sessionId: ID, backend: 'codex', project: 'project', state: scenario === 'queued' ? 'queued' : 'unknown' });
    if (scenario === 'submitting') f.gateway.submissions.set(ID, Promise.resolve());
    const request = f.rpc.request; let reads = 0;
    f.rpc.request = async (method, params) => {
      if (method === 'thread/read' && ++reads === 2) {
        if (scenario === 'read-error') throw new Error('read failed');
        if (scenario === 'new-turn') { f.thread.status.type = 'active'; f.thread.turns.push({ id: 'new', status: 'inProgress', items: [] }); }
      }
      return request(method, params);
    };
    await assert.rejects(f.gateway.dispatch('dm', '/death'));
    assert.equal(f.store.binding('dm'), ID);
    assert.equal(f.calls.some(call => call.method === 'thread/unsubscribe'), false);
  });
});
function event(text, extra = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: { message_id: Math.random().toString(), chat_id: 'dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }), ...extra } };
}

test('private unbound input is saved for project selection without model submission', async t => {
  const f = fixture(t);
  f.gateway.receive(event('hello', { message_id: 'unbound-input' }));
  await f.gateway.idle();
  assert.equal(f.store.db.prepare('SELECT state FROM inbound WHERE message_id=?').get(f.store.messageKey('unbound-input')).state, 'handled');
  assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
  assert.match(f.output.at(-1).text, /任务已保存/);
});
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-test-')));
  const config = { ownerOpenId: 'owner', botOpenId: 'bot', allowedGroupIds: ['group'], projects: { project: dir } };
  const calls = [], replies = [], output = [], acknowledgements = [];
  const thread = { id: ID, source: 'cli', cwd: dir, status: { type: 'idle' }, turns: [] };
  const rpc = new EventEmitter();
  let nextTurn = 0;
  rpc.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/list') return { data: [], nextCursor: null };
    if (method === 'thread/start') return { thread: { ...thread, id: ID2 } };
    if (method === 'thread/turns/list') {
      const offset = Number(params.cursor ?? 0), turns = [...thread.turns].reverse();
      return { data: turns.slice(offset, offset + params.limit).map(turn => ({ ...turn, items: [] })), nextCursor: offset + params.limit < turns.length ? String(offset + params.limit) : null };
    }
    if (method === 'thread/items/list') {
      const items = thread.turns.find(turn => turn.id === params.turnId)?.items ?? [];
      const offset = Number(params.cursor ?? 0);
      return { data: items.slice(offset, offset + 1).map(item => ({ turnId: params.turnId, item })), nextCursor: offset + 1 < items.length ? String(offset + 1) : null };
    }
    if (method === 'turn/start') { thread.status = { type: 'active' }; thread.turns.push({ id: `turn${++nextTurn}`, status: 'inProgress', items: [] }); return { turn: thread.turns.at(-1) }; }
    return { thread, turnId: 'turn1' };
  };
  rpc.respond = (id, result) => replies.push({ id, result });
  rpc.reject = id => replies.push({ id, error: true });
  rpc.close = () => {};
  const messenger = { acknowledge: async messageId => acknowledgements.push(messageId.startsWith('message:') ? JSON.parse(messageId.slice(8))[2] : messageId), approval: async target => ({ messageId: 'card1', receiptTarget: store.target(target) }), send: async (chat, text) => output.push({ chat, text }), progress: async () => {}, finish: async () => {} };
  const store = new Store(dir, config);
  messenger.card = async (target, card) => { await messenger.send(target, card.body.elements.map(element => element.content).join('\n')); return { messageId: 'card1', receiptTarget: store.target(target) }; };
  const gateway = new Gateway({ config, rpc, store, messenger, log() {} });
  t.after(async () => { await gateway.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { gateway, store, config, thread, calls, replies, output, rpc, dir, acknowledgements };
}

test('startup restore failures stay in diagnostics, preserve bindings and allow later manual resume', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID);
  f.store.bind('healthy', ID2);
  const resume = agent.resume.bind(agent), logs = [], resumed = [];
  let unavailable = true;
  agent.resume = async id => {
    resumed.push(id);
    if (id === ID && unavailable) throw new Error('shared backend unavailable');
    return resume(id);
  };
  f.gateway.log = message => logs.push(JSON.parse(message));
  await f.gateway.restore();
  assert.deepEqual(f.output, []);
  assert.equal(f.store.binding('dm'), ID);
  assert.equal(f.store.binding('healthy'), ID2);
  assert.deepEqual(resumed, [ID, ID2]);
  assert.ok(logs.some(row => row.event === 'gateway.session_restore_failed' && row.sessionId === ID && row.backend === 'codex' && row.error === 'shared backend unavailable'));
  unavailable = false;
  await f.gateway.dispatch('dm', `/resume ${ID}`);
  assert.equal(resumed.at(-1), ID);
  assert.equal(f.store.binding('dm'), ID);
  assert.ok(f.output.length > 0);
});

test('resume and restart stay silent for local turns while explicit status still works', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  await f.gateway.dispatch('dm', `/resume ${ID}`);
  f.output.length = 0;
  await f.gateway.restore();
  await agent.notification({ method: 'item/completed', params: { threadId: ID, turnId: 'local', item: { type: 'agentMessage', text: 'local output' } } });
  await agent.notification({ method: 'item/started', params: { threadId: ID, turnId: 'local', item: { type: 'commandExecution', command: 'private command' } } });
  for (const method of ['item/commandExecution/requestApproval', 'item/tool/requestUserInput', 'unsupported/request']) {
    await agent.handleRequest({ id: method, method, params: { threadId: ID, turnId: 'local' } });
  }
  await agent.notification({ method: 'turn/completed', params: { threadId: ID, turn: { id: 'local', status: 'completed' } } });
  assert.deepEqual(f.output, []); assert.deepEqual(f.replies, []); assert.equal(f.gateway.pending.size, 0);
  f.thread.turns = [{ id: 'local', status: 'completed', items: [{ type: 'agentMessage', text: 'local output' }] }];
  await f.gateway.dispatch('dm', '/status');
  assert.match(f.output.at(-1).text, /local output/);
  assert.match(f.output.at(-1).text, /仅飞书发起或补充/);
});

test('a Feishu turn forwards messages, progress, questions and completion without subscribing the next local turn', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID);
  const progress = [], completed = [];
  f.gateway.messenger.progress = async (...args) => progress.push(args);
  f.gateway.messenger.finish = async (...args) => completed.push(args);
  await f.gateway.dispatch('dm', 'Feishu task');
  assert.equal(f.store.notifies(ID, 'turn1'), true);
  await agent.notification({ method: 'item/started', params: { threadId: ID, turnId: 'turn1', item: { type: 'commandExecution', command: 'echo ok' } } });
  await agent.handleRequest({ id: 1, method: 'item/tool/requestUserInput', params: { threadId: ID, turnId: 'turn1', questions: [{ id: 'q', question: 'Which?' }] } });
  assert.equal(f.gateway.pending.size, 1);
  await agent.notification({ method: 'item/completed', params: { threadId: ID, turnId: 'turn1', item: { type: 'agentMessage', text: 'Feishu output' } } });
  await agent.notification({ method: 'turn/completed', params: { threadId: ID, turn: { id: 'turn1', status: 'completed' } } });
  assert.equal(progress.length, 1); assert.equal(completed.length, 1); assert.equal(f.gateway.pending.size, 0);
  assert.equal(f.store.notifies(ID, 'turn1'), false);
  const count = f.output.length;
  await agent.notification({ method: 'item/completed', params: { threadId: ID, turnId: 'local-next', item: { type: 'agentMessage', text: 'local next' } } });
  assert.equal(f.output.length, count);
});

test('early events wait for exact start identity; unrelated turns and resolved approvals are not forwarded', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID);
  const original = f.rpc.request;
  const pending = [];
  f.rpc.request = async (method, params) => {
    if (method === 'turn/start') {
      for (const [runId, text] of [['turn1', 'early Feishu output'], ['other', 'local output']]) {
        pending.push(agent.notification({ method: 'item/completed', params: { threadId: ID, turnId: runId, item: { type: 'agentMessage', text } } }));
      }
      pending.push(agent.handleRequest({ id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 'turn1' } }));
      await agent.notification({ method: 'serverRequest/resolved', params: { threadId: ID, requestId: 2 } });
      assert.deepEqual(f.output, []);
    }
    return original(method, params);
  };
  await f.gateway.dispatch('dm', 'run'); await Promise.all(pending);
  assert.deepEqual(f.output.map(x => x.text), ['early Feishu output']);
  assert.equal(f.gateway.pending.size, 0); assert.equal(agent.requests.size, 0);
});

test('failed or unknown submissions release events without claiming a coincident local turn or retrying', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID);
  let delivery, attempts = 0;
  const request = f.rpc.request;
  f.rpc.request = async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    attempts++;
    delivery = agent.eventHandler({ type: 'message', sessionId: ID, runId: 'unknown', text: 'not confirmed' });
    throw new Error('submission timeout');
  };
  await assert.rejects(f.gateway.dispatch('dm', 'run'), /timeout/); await delivery;
  assert.equal(attempts, 1); assert.deepEqual(f.output, []); assert.equal(f.store.notifies(ID, 'unknown'), false);
  assert.equal(f.gateway.submissions.size, 0);
});

test('only a successful steer claims the exact local turn; stale completion cannot clear a newer claim', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID); f.thread.status.type = 'active';
  f.thread.turns = [{ id: 'local', status: 'inProgress', items: [] }];
  const request = f.rpc.request;
  f.rpc.request = async (method, params) => { if (method === 'turn/steer') throw new Error('steer failed'); return request(method, params); };
  await assert.rejects(f.gateway.dispatch('dm', 'supplement'), /steer failed/);
  assert.equal(f.store.notifies(ID, 'local'), false);
  f.rpc.request = request;
  await f.gateway.dispatch('dm', 'supplement');
  assert.equal(f.store.notifies(ID, 'local'), true);
  f.store.trackTurn(ID, 'newer');
  await agent.eventHandler({ type: 'completed', sessionId: ID, runId: 'local', status: 'completed' });
  assert.equal(f.store.notifies(ID, 'newer'), true);
});

test('steering a terminal first turn confirms origin before awaiting subscription catchup', { timeout: 1000 }, async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID); agent.pendingSubscriptions.add(ID);
  f.thread.status.type = 'active';
  f.thread.turns = [{ id: 'terminal-first', status: 'inProgress', items: [{ id: 'early', type: 'agentMessage', text: 'first turn output' }] }];
  await f.gateway.dispatch('dm', 'Feishu supplement');
  assert.ok(f.output.some(row => row.text === 'first turn output'));
  assert.ok(f.output.some(row => /补充要求/.test(row.text)));
  assert.equal(f.store.notifies(ID, 'terminal-first'), true);
  assert.equal(f.gateway.submissions.size, 0);
  assert.ok(f.calls.findIndex(call => call.method === 'turn/steer') < f.calls.findIndex(call => call.method === 'thread/resume'));
  assert.equal(agent.pendingSubscriptions.has(ID), false);
});

test('notification scope persists across restart, remains separate per backend, and resets on replacement', async t => {
  const f = fixture(t);
  f.store.bind('dm', ID); f.store.trackTurn(ID, 'persisted');
  const reopened = new Store(f.dir, f.config); t.after(() => reopened.close());
  assert.equal(reopened.syncAll(ID), false); assert.equal(reopened.notifies(ID, 'persisted'), true);
  const gateway = new Gateway({ config: f.config, rpc: f.rpc, store: reopened, messenger: f.gateway.messenger });
  await gateway.restore();
  await gateway.agents.get('codex').eventHandler({ type: 'message', sessionId: ID, runId: 'persisted', text: 'after restart' });
  assert.equal(f.output.at(-1).text, 'after restart');
  await gateway.dispatch('dm', '/sync on');
  reopened.bind('dm', ID); assert.equal(reopened.syncAll(ID), true);
  reopened.select('dm', 'claude'); reopened.bind('dm', `claude:${ID}`);
  assert.equal(reopened.syncAll(`claude:${ID}`), false); assert.equal(reopened.notifies(`claude:${ID}`, 'persisted'), false);
  reopened.select('dm', 'codex'); reopened.bind('dm', ID2);
  assert.equal(reopened.syncAll(ID2), false); assert.equal(reopened.notifies(ID2, 'persisted'), false);
});

test('explicit sync includes local turns; off invalidates only unowned approval tokens and does not replay history', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID);
  await f.gateway.dispatch('dm', '/sync'); assert.match(f.output.at(-1).text, /仅飞书/);
  await assert.rejects(f.gateway.dispatch('dm', '/sync yes'), /用法/);
  await f.gateway.dispatch('dm', '/sync on');
  assert.equal(f.calls.length, 0);
  await agent.handleRequest({ id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 'local' } });
  const oldToken = [...f.gateway.pending.keys()][0]; assert.ok(oldToken);
  f.store.trackTurn(ID, 'owned');
  await agent.handleRequest({ id: 10, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 'owned' } });
  await f.gateway.dispatch('dm', '/sync off');
  assert.equal(f.gateway.pending.size, 1);
  await assert.rejects(f.gateway.answer('dm', '/approve', [oldToken]), /过期/);
  await f.gateway.answer('dm', '/approve', [[...f.gateway.pending.keys()][0]]);
  assert.deepEqual(f.replies, [{ id: 10, result: { decision: 'accept' } }]);
  const before = f.output.length;
  await agent.eventHandler({ type: 'message', sessionId: ID, runId: 'local', text: 'suppressed' });
  assert.equal(f.output.length, before);
});

test('message normalization preserves actor; ingress denies other users private access', async t => {
  const { config, gateway, calls } = fixture(t);
  const outsider = event('run'); outsider.sender.sender_id.open_id = 'other';
  assert.equal(normalizeMessage(outsider, config).senderId, 'other');
  gateway.receive(outsider); await gateway.idle();
  assert.equal(calls.length, 0);
  outsider.sender.sender_type = 'app';
  assert.equal(normalizeMessage(outsider, config), null);
  assert.equal(normalizeMessage(event('run', { chat_type: 'group', chat_id: 'group' }), config).mentioned, false);
  assert.equal(normalizeMessage(event('run', { chat_type: 'group', chat_id: 'elsewhere', mentions: [{ id: { open_id: 'bot' } }] }), config).mentioned, true);
  const valid = event('@_user_1 run', { chat_type: 'group', chat_id: 'group', mentions: [{ key: '@_user_1', id: { open_id: 'bot' } }] });
  assert.equal(normalizeMessage(valid, config).text, 'run');
});

test('new session explicitly chooses the configured cwd and full access without execution approvals', async t => {
  const { gateway, store, calls, dir } = fixture(t);
  await gateway.dispatch('dm', '/new project');
  assert.equal(store.binding('dm'), ID2);
  assert.deepEqual(calls[0], { method: 'thread/start', params: { cwd: dir, sandbox: 'danger-full-access', approvalPolicy: 'never' } });
});

test('session commands distinguish original titles, current state and last turn outcome', async t => {
  const { gateway, store, thread, rpc, output } = fixture(t);
  const request = rpc.request;
  rpc.request = async (method, params) => method === 'thread/list'
    ? { data: [{ ...thread, name: 'Respond to greeting', status: { type: 'notLoaded' } }], nextCursor: 'page2' }
    : request(method, params);
  await gateway.dispatch('dm', '/sessions project');
  assert.match(output.at(-1).text, /标题（原文）：Respond to greeting/);
  assert.match(output.at(-1).text, /会话状态：未接入/);
  assert.match(output.at(-1).text, /下一页：\/sessions project page2/);
  await gateway.dispatch('dm', `/resume ${ID}`);
  assert.match(output.at(-1).text, /已接入会话/);
  assert.match(output.at(-1).text, /会话状态：等待新任务/);
  assert.equal(store.binding('dm'), ID);
  thread.turns = [{ id: 'done', status: 'completed', items: [{ type: 'agentMessage', text: '你好！' }] }];
  await gateway.dispatch('dm', '/status');
  assert.match(output.at(-1).text, /会话状态：等待新任务/);
  assert.match(output.at(-1).text, /最近一轮：已完成/);
  assert.match(output.at(-1).text, /最近回复：\n你好！/);
  assert.doesNotMatch(output.at(-1).text, /\bidle\b|\bcompleted\b/);
});

test('historical session retains thread identity and existing permissions', async t => {
  const { gateway, calls, store } = fixture(t);
  await assert.rejects(gateway.dispatch('dm', `/use ${ID}`), /未知命令/);
  await gateway.dispatch('dm', `/resume ${ID}`);
  await gateway.dispatch('dm', 'continue');
  assert.equal(store.binding('dm'), ID);
  assert.deepEqual(calls.find(call => call.method === 'thread/resume').params, { threadId: ID, excludeTurns: true });
  assert.equal(calls.find(call => call.method === 'turn/start').params.threadId, ID);
  assert.equal(calls.filter(call => call.method === 'thread/start').length, 0);
});

test('active terminal turn is steered and interrupted with its exact identity', async t => {
  const { gateway, calls, store, thread } = fixture(t);
  store.bind('dm', ID);
  thread.status.type = 'active';
  thread.turns = [{ id: 'terminal-turn', status: 'inProgress', items: [] }];
  await gateway.dispatch('dm', 'change the requirement');
  await gateway.dispatch('dm', '/stop');
  const steered = calls.find(call => call.method === 'turn/steer').params;
  assert.deepEqual({ ...steered, input: steered.input.slice(0, -1) }, { threadId: ID, expectedTurnId: 'terminal-turn', input: [{ type: 'text', text: 'change the requirement' }] });
  assert.match(steered.input.at(-1).text, /附件交付约定/);
  assert.deepEqual(calls.find(call => call.method === 'turn/interrupt').params, { threadId: ID, turnId: 'terminal-turn' });
  assert.ok(!calls.some(call => call.method === 'turn/start'));
});

test('Feishu duplicate delivery never submits the same task twice', async t => {
  const { gateway, calls, store } = fixture(t);
  store.bind('dm', ID);
  const message = event('run this task');
  gateway.receive(message); gateway.receive(message);
  await gateway.idle();
  assert.equal(calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(store.claim(message.message.message_id, 'dm'), false);
});

test('rapid distinct inputs are serialized into start then steer', async t => {
  const { gateway, store, calls } = fixture(t);
  store.bind('dm', ID);
  gateway.receive(event('start')); gateway.receive(event('also do this'));
  await gateway.idle();
  assert.deepEqual(calls.filter(call => call.method.startsWith('turn/')).map(call => call.method), ['turn/start', 'turn/steer']);
});

test('unconfigured projects and outside threads are rejected before resume', async t => {
  const { gateway, thread, calls } = fixture(t);
  await assert.rejects(gateway.dispatch('dm', '/new outside'), /未知项目/);
  thread.cwd = '/';
  await assert.rejects(gateway.dispatch('dm', `/resume ${ID}`), /项目目录/);
  assert.ok(!calls.some(call => call.method === 'thread/resume'));
});

test('one thread cannot broadcast to two chats; active binding cannot be replaced', async t => {
  const { gateway, store, thread } = fixture(t);
  store.bind('dm', ID);
  await assert.rejects(gateway.dispatch('group', `/resume ${ID}`), /另一个聊天/);
  thread.status.type = 'active';
  await assert.rejects(gateway.dispatch('dm', '/new project'), /状态未确认/);
  await assert.rejects(gateway.dispatch('dm', '/death'), /仍在执行/);
  assert.equal(store.binding('dm'), ID);
});

test('approval cannot be answered by a different chat or after terminal resolution', async t => {
  const { gateway, store, replies } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  await gateway.agents.get('codex').handleRequest({ id: 55, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 'turn1', command: 'echo ok' } });
  const token = [...gateway.pending.keys()][0];
  await assert.rejects(gateway.dispatch('group', `/approve ${token}`), /不属于/);
  await gateway.agents.get('codex').notification({ method: 'serverRequest/resolved', params: { threadId: ID, requestId: 55 } });
  await assert.rejects(gateway.dispatch('dm', `/approve ${token}`), /过期/);
  assert.equal(replies.length, 0);
});

test('approval grants once, and unbound terminal approvals are untouched', async t => {
  const { gateway, store, replies } = fixture(t);
  await gateway.agents.get('codex').handleRequest({ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: ID } });
  assert.equal(replies.length, 0);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  await gateway.agents.get('codex').handleRequest({ id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 't' } });
  const token = [...gateway.pending.keys()][0];
  await gateway.dispatch('dm', `/approve ${token}`);
  assert.deepEqual(replies, [{ id: 2, result: { decision: 'accept' } }]);
  await assert.rejects(gateway.dispatch('dm', `/approve ${token}`), /过期/);
});

test('user input answers validate question ids and preserve text', async t => {
  const { gateway, store, replies } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  await gateway.agents.get('codex').handleRequest({ id: 8, method: 'item/tool/requestUserInput', params: { threadId: ID, questions: [{ id: 'choice', question: 'Which?' }] } });
  const token = [...gateway.pending.keys()][0];
  await assert.rejects(gateway.dispatch('dm', `/answer ${token} {"wrong":["yes"]}`), /问题 ID/);
  await gateway.dispatch('dm', `/answer ${token} {"choice":["a full sentence"]}`);
  assert.deepEqual(replies[0].result, { answers: { choice: { answers: ['a full sentence'] } } });
});

test('foreign child events do not leak into bound chats', async t => {
  const { gateway, store, output } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  await gateway.agents.get('codex').notification({ method: 'item/completed', params: { threadId: ID2, item: { type: 'agentMessage', text: 'private' } } });
  assert.equal(output.length, 0);
  await gateway.agents.get('codex').notification({ method: 'item/completed', params: { threadId: ID, item: { type: 'agentMessage', text: 'own reply' } } });
  assert.deepEqual(output, [{ chat: store.target('dm'), text: 'own reply' }]);
});

test('empty session listing and idle interruption are observable', async t => {
  const { gateway, store, output } = fixture(t);
  await gateway.dispatch('dm', '/sessions project');
  assert.match(output.at(-1).text, /没有会话/);
  store.bind('dm', ID);
  await gateway.dispatch('dm', '/stop');
  assert.match(output.at(-1).text, /没有执行中/);
});

test('store survives restart, enforces routing uniqueness and rejects a changed authorization scope', t => {
  const { dir, config } = fixture(t);
  const otherDir = join(dir, 'persistence');
  let store = new Store(otherDir, config);
  store.bind('dm', ID); store.claim('message', 'dm'); store.close();
  store = new Store(otherDir, config);
  assert.equal(store.binding('dm'), ID);
  assert.equal(store.claim('message', 'dm'), false);
  assert.throws(() => store.bind('group', ID));
  store.close();
  assert.throws(() => new Store(otherDir, { ...config, ownerOpenId: 'other' }), /配置已变化/);
});

test('timeout is not retried and the failed submission remains claimed', async t => {
  const { gateway, rpc, store, output } = fixture(t);
  store.bind('dm', ID);
  let attempts = 0;
  const original = rpc.request;
  rpc.request = async (method, params) => { if (method === 'turn/start') { attempts++; throw new Error('超时，操作可能已执行'); } return original(method, params); };
  const message = event('do work');
  gateway.receive(message); await gateway.idle();
  gateway.receive(message); await gateway.idle();
  assert.equal(attempts, 1);
  assert.match(output.at(-1).text, /可能已执行/);
});

test('approval card checks owner, chat, original message and one-time request', async t => {
  const { gateway, store, replies } = fixture(t);
  store.bind('group', ID); store.setSyncAll(ID, true);
  await gateway.agents.get('codex').handleRequest({ id: 70, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 't', command: 'echo test' } });
  const token = [...gateway.pending.keys()][0];
  const card = { operator: { open_id: 'owner' }, context: { open_chat_id: 'group', open_message_id: 'card1' }, action: { value: { god_action: 'approve', token } } };
  gateway.receiveCard({ ...card, operator: { open_id: 'other' } });
  gateway.receiveCard({ ...card, context: { open_chat_id: 'other', open_message_id: 'card1' } });
  gateway.receiveCard({ ...card, context: { open_chat_id: 'group', open_message_id: 'copied-card' } });
  await gateway.idle();
  assert.equal(replies.length, 0);
  gateway.receiveCard(card); gateway.receiveCard(card);
  await gateway.idle();
  assert.deepEqual(replies, [{ id: 70, result: { decision: 'accept' } }]);
});

test('switching bindings invalidates approval tokens even when later returning', async t => {
  const { gateway, store, replies } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  await gateway.agents.get('codex').handleRequest({ id: 71, method: 'item/fileChange/requestApproval', params: { threadId: ID, turnId: 't' } });
  const token = [...gateway.pending.keys()][0];
  await gateway.dispatch('dm', '/death');
  store.bind('dm', ID); store.setSyncAll(ID, true);
  await assert.rejects(gateway.answer('dm', '/approve', [token]), /过期/);
  assert.equal(replies.length, 0);
});

test('vscode is the legacy app-server source; subagent threads remain excluded', t => {
  const { gateway, thread } = fixture(t);
  assert.equal(gateway.agents.get('codex').validateThread({ ...thread, source: 'vscode' }).id, ID);
  assert.throws(() => gateway.agents.get('codex').validateThread({ ...thread, source: { subAgent: 'review' } }), /主会话/);
});

test('queued input after shutdown remains unconfirmed and never reaches Codex', async t => {
  const { gateway, store, calls } = fixture(t);
  gateway.receive(event('/new project', { message_id: 'shutdown-msg' }));
  gateway.stopped = true;
  await gateway.idle();
  assert.equal(calls.length, 0);
  assert.equal(store.incomplete()[0].message_id, store.messageKey('shutdown-msg'));
});

test('concurrent chats cannot bind one thread twice', async t => {
  const { gateway, store } = fixture(t);
  const results = await Promise.allSettled([gateway.dispatch('dm', `/resume ${ID}`), gateway.dispatch('group', `/resume ${ID}`)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(store.bindings().length, 1);
});

test('file approval shows exact diff and can be approved only with complete details', async t => {
  const { gateway, store, output, replies } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  const changes = [{ path: '/project/a.txt', kind: { type: 'update', movePath: null }, diff: '-old\n+new' }];
  await gateway.agents.get('codex').notification({ method: 'item/started', params: { threadId: ID, turnId: 'turn', item: { type: 'fileChange', id: 'item', changes } } });
  await gateway.agents.get('codex').handleRequest({ id: 80, method: 'item/fileChange/requestApproval', params: { threadId: ID, turnId: 'turn', itemId: 'item' } });
  const token = [...gateway.pending.keys()][0];
  assert.match(output.at(-1).text, /a\.txt/);
  assert.match(output.at(-1).text, /-old/);
  assert.match(output.at(-1).text, /\+new/);
  await gateway.answer('dm', '/approve', [token]);
  assert.deepEqual(replies, [{ id: 80, result: { decision: 'accept' } }]);
});

test('missing file details and grantRoot never enable approval', async t => {
  const { gateway, store, thread, replies } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  for (const [id, grantRoot] of [[81, null], [82, '/outside']]) {
    thread.turns = grantRoot ? [{ id: 'turn', items: [{ id: 'item', type: 'fileChange', changes: [{ path: '/outside/a', kind: { type: 'add' }, diff: 'data' }] }] }] : [];
    await gateway.agents.get('codex').handleRequest({ id, method: 'item/fileChange/requestApproval', params: { threadId: ID, turnId: 'turn', itemId: 'item', grantRoot } });
    const token = [...gateway.pending.keys()].at(-1);
    assert.equal(gateway.pending.get(token).card, undefined);
    await assert.rejects(gateway.answer('dm', '/approve', [token]), /完整审批内容/);
    await gateway.answer('dm', '/deny', [token]);
  }
  assert.deepEqual(replies.map(r => r.result.decision), ['decline', 'decline']);
});

test('resumed file approvals load their item; commands expose stdin and network context', async t => {
  const { gateway, store, thread, output } = fixture(t);
  store.bind('dm', ID); store.setSyncAll(ID, true);
  thread.turns = [{ id: 'turn', items: [{ id: 'item', type: 'fileChange', changes: [{ path: '/project/a', kind: { type: 'add' }, diff: 'data' }] }] }];
  await gateway.agents.get('codex').handleRequest({ id: 83, method: 'item/fileChange/requestApproval', params: { threadId: ID, turnId: 'turn', itemId: 'item' } });
  assert.equal([...gateway.pending.values()][0].approvable, true);
  await gateway.agents.get('codex').handleRequest({ id: 84, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 'turn', itemId: 'cmd', kind: 'writeStdin', command: 'yes', networkApprovalContext: { host: 'example.com', protocol: 'https' } } });
  assert.match(output.at(-1).text, /writeStdin/);
  assert.match(output.at(-1).text, /example\.com/);
});


test('images download after authorization/binding/dedup and enter start or steer as real image input', async t => {
  const { gateway, store, calls, thread } = fixture(t);
  const downloads = [], url = 'data:image/png;base64,iVBORw0KGgo=';
  gateway.messenger.downloadImages = async (messageId, keys) => { downloads.push({ messageId: messageId.startsWith('message:') ? JSON.parse(messageId.slice(8))[2] : messageId, keys }); return keys.map(() => url); };
  const picture = event('', { message_id: 'om_picture', content: JSON.stringify({ text: '', image_keys: ['img_a'] }) });
  const forbidden = structuredClone(picture); forbidden.sender.sender_id.open_id = 'member';
  gateway.receive(forbidden); await gateway.idle();
  gateway.receive(picture); await gateway.idle(); // No bound thread.
  assert.equal(downloads.length, 0);
  store.bind('dm', ID);
  picture.message.message_id = 'om_picture_bound';
  gateway.receive(picture); gateway.receive(picture); await gateway.idle();
  assert.equal(downloads.length, 1);
  assert.deepEqual(downloads[0], { messageId: 'om_picture_bound', keys: ['img_a'] });
  assert.deepEqual(calls.findLast(c => c.method === 'turn/start').params.input.slice(0, -1), [{ type: 'text', text: '请分析这些图片。' }, { type: 'image', url }]);
  await gateway.dispatch('dm', 'explain this screenshot', { messageId: 'om_more', imageKeys: ['img_b', 'img_c'] });
  const steer = calls.findLast(c => c.method === 'turn/steer').params;
  assert.equal(steer.threadId, ID); assert.equal(steer.expectedTurnId, 'turn1');
  assert.match(steer.input.at(-1).text, /附件交付约定/);
  assert.deepEqual(steer.input.slice(0, -1), [{ type: 'text', text: 'explain this screenshot' }, { type: 'image', url }, { type: 'image', url }]);
  gateway.messenger.downloadImages = async () => { thread.status.type = 'idle'; thread.turns.at(-1).status = 'completed'; return [url]; };
  await gateway.dispatch('dm', 'after completion', { messageId: 'om_after', imageKeys: ['img_d'] });
  assert.equal(calls.at(-1).method, 'turn/start'); // State refreshed after download.
});

test('image limits, invalid download and partial failure never submit a text-only task', async t => {
  const { gateway, store, calls } = fixture(t); store.bind('dm', ID);
  let downloads = 0;
  gateway.messenger.downloadImages = async () => { downloads++; throw new Error('image download failed'); };
  await assert.rejects(gateway.dispatch('dm', 'question', { messageId: 'om_a', imageKeys: ['img_a', 'img_b'] }), /download failed/);
  await assert.rejects(gateway.dispatch('dm', 'question', { messageId: 'om_a', imageKeys: Array.from({ length: 6 }, (_, i) => 'img_' + i) }), /5 张/);
  await assert.rejects(gateway.dispatch('dm', '/stop', { messageId: 'om_a', imageKeys: ['img_a'] }), /单独/);
  assert.equal(downloads, 1);
  for (const images of [[], ['https://example.test/a.png'], ['data:image/svg+xml;base64,eA==']]) {
    gateway.messenger.downloadImages = async () => images;
    await assert.rejects(gateway.dispatch('dm', 'question', { messageId: 'om_a', imageKeys: ['img_a'] }), /无效/);
  }
  assert.equal(calls.filter(c => c.method.startsWith('turn/')).length, 0);
});
test('member attachments enter only the bound readonly topic as data, without cache paths or new tools', async t => {
  const f = fixture(t), target = { chatId: 'group', topicId: 'omt_files', rootMessageId: 'om_files' };
  f.store.bindGroup('group', 'project'); f.store.createTopic(target, 'read'); f.store.markReadThread(ID); f.store.bind(target, ID);
  const downloads = [];
  f.messenger = f.gateway.messenger;
  f.messenger.downloadFiles = async (...args) => { downloads.push(args); return [{ name: 'data.csv', bytes: Buffer.from('private uploaded data') }]; };
  const message = event('', { chat_id: 'group', chat_type: 'group', thread_id: target.topicId, root_id: target.rootMessageId, content: JSON.stringify({ text: '', files: [{ key: 'file_data', name: 'data.csv' }] }) });
  message.sender.sender_id.open_id = 'member'; f.gateway.receive(message); await f.gateway.idle();
  assert.equal(downloads.length, 1);
  const input = f.calls.findLast(call => call.method === 'turn/start').params.input;
  assert.match(JSON.stringify(input), /private uploaded data/);
  assert.doesNotMatch(JSON.stringify(input), /\.god-cache|god-file/);
  assert.equal(f.store.threadMode(ID), 'read');
});
test('attachment parsing failure and binding changes never submit a model task', async t => {
  const f = fixture(t); f.store.bind('dm', ID);
  const context = { messageId: 'om_file', files: [{ key: 'file_a', name: 'bad.pdf' }] };
  f.gateway.messenger.downloadFiles = async () => [{ name: 'bad.pdf', bytes: Buffer.from('bad') }];
  await assert.rejects(f.gateway.submitInput('dm', '', context), /解析/);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 0);
  f.gateway.messenger.downloadFiles = async () => { f.store.detach('dm'); return [{ name: 'a.txt', bytes: Buffer.from('private') }]; };
  await assert.rejects(f.gateway.submitInput('dm', '', context), /绑定/);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 0);
});
test('control messages bypass pending conversation work; queue administration remains owner-private', async t => {
  const f = fixture(t); f.store.bind('dm', ID);
  let release;
  const pending = f.gateway.serialize('dm', () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  f.gateway.receive(event('/status'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(f.output.some(message => /codex/i.test(message.text)));
  release(); await pending; await f.gateway.idle();
  await assert.rejects(f.gateway.dispatch('dm', '/queue', { senderId: 'member' }), /本人/);
  await f.gateway.dispatch('dm', '/runs', { senderId: 'owner' });
  assert.match(f.output.at(-1).text, /暂无运行/);
  await assert.rejects(f.gateway.dispatch('group', '/runs', { senderId: 'owner', chatType: 'group' }), /私聊/);
  await assert.rejects(f.gateway.dispatch('dm', '/resend anything', { senderId: 'member' }), /本人/);
});

test('large image history is paged per item during restore/status and skipped for live controls', async t => {
  const { gateway, store, rpc, thread, calls, output } = fixture(t);
  // Three 25-MiB user batches in the same turn exceed the 64-MiB RPC frame
  // limit when combined, as can happen with repeated image steers.
  const url = 'data:image/png;base64,' + Buffer.alloc(5 * 1024 * 1024).toString('base64');
  const batches = Array.from({ length: 3 }, (_, i) => ({ id: `image-${i}`, type: 'userMessage', content: Array.from({ length: 5 }, () => ({ type: 'image', url })) }));
  const answer = { id: 'answer', type: 'agentMessage', text: 'images received' };
  thread.turns = [{ id: 'old', status: 'completed', items: batches }, { id: 'live', status: 'inProgress', items: [...batches, answer] }];
  thread.status.type = 'active';
  store.bind('dm', ID);
  const request = rpc.request;
  rpc.request = async (method, params) => {
    if (method === 'thread/read') assert.equal(params.includeTurns, false);
    if (method === 'thread/resume') assert.equal(params.excludeTurns, true);
    if (method === 'thread/turns/list') { assert.equal(params.itemsView, 'notLoaded'); assert.equal(params.limit, 1); }
    if (method === 'thread/items/list') assert.equal(params.limit, 1);
    const result = await request(method, params);
    if (['thread/read', 'thread/resume'].includes(method)) return { ...result, thread: { ...thread, turns: [] } };
    if (method === 'thread/items/list') assert.ok(Buffer.byteLength(JSON.stringify(result)) < 64 * 1024 * 1024);
    return result;
  };
  await gateway.restore();
  await gateway.dispatch('dm', '/status');
  assert.match(output.at(-1).text, /images received/);
  const hydrated = await gateway.current('dm', true);
  assert.deepEqual(hydrated.turns[0].items, [answer]);
  const before = calls.filter(c => c.method === 'thread/items/list').length;
  await gateway.dispatch('dm', 'continue');
  await gateway.dispatch('dm', '/stop');
  assert.equal(calls.filter(c => c.method === 'thread/items/list').length, before);
  assert.equal(calls.findLast(c => c.method === 'turn/steer').params.expectedTurnId, 'live');
});

test('death waits for the exact active turn, then unsubscribes and clears route/approvals; duplicate input is ignored', async t => {
  const { gateway, store, rpc, thread, calls } = fixture(t);
  store.bind('dm', ID); store.markReadThread(ID);
  thread.status.type = 'active'; thread.turns = [{ id: 'active', status: 'inProgress', items: [] }];
  gateway.pending.set('token', { sessionId: ID, runId: 'active' });
  const original = rpc.request;
  let interrupted;
  const sent = new Promise(resolve => { interrupted = resolve; });
  rpc.request = async (method, params) => {
    const result = await original(method, params);
    if (method === 'turn/interrupt') interrupted();
    return result;
  };
  const message = event('/death', { message_id: 'death-once' });
  gateway.receive(message); gateway.receive(message);
  await sent;
  rpc.emit('notification', { method: 'turn/completed', params: { threadId: ID2, turn: { id: 'active', status: 'interrupted' } } });
  rpc.emit('notification', { method: 'turn/completed', params: { threadId: ID, turn: { id: 'old', status: 'completed' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.binding('dm'), ID);
  assert.ok(!calls.some(c => c.method === 'thread/unsubscribe'));
  thread.status.type = 'idle'; thread.turns[0].status = 'interrupted';
  rpc.emit('notification', { method: 'turn/completed', params: { threadId: ID, turn: thread.turns[0] } });
  await gateway.idle();
  assert.equal(store.binding('dm'), undefined);
  assert.equal(store.threadMode(ID), 'read');
  assert.equal(gateway.pending.size, 0);
  assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1);
  assert.equal(calls.filter(c => c.method === 'thread/unsubscribe').length, 1);
  assert.equal(rpc.listenerCount('notification'), 1);
  assert.equal(rpc.listenerCount('disconnect'), 1); // Permanent adapter availability listener; temporary stop listener removed.
});

test('death accepts synchronous stop completion, idle and unbound sessions; old command is not an alias', async t => {
  const { gateway, store, rpc, thread, calls, output } = fixture(t);
  store.bind('dm', ID);
  await assert.rejects(gateway.dispatch('dm', '/detach'), /未知命令/);
  assert.equal(store.binding('dm'), ID);
  thread.status.type = 'active'; thread.turns = [{ id: 'active', status: 'inProgress', items: [] }];
  const original = rpc.request;
  rpc.request = async (method, params) => {
    const result = await original(method, params);
    if (method === 'turn/interrupt') {
      thread.status.type = 'idle'; thread.turns[0].status = 'interrupted';
      rpc.emit('notification', { method: 'turn/completed', params: { threadId: ID, turn: thread.turns[0] } });
    }
    return result;
  };
  await gateway.dispatch('dm', '/death');
  assert.equal(store.binding('dm'), undefined);
  store.bind('dm', ID);
  await gateway.dispatch('dm', '/death');
  await gateway.dispatch('dm', '/death');
  assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1);
  await gateway.dispatch('dm', '/help');
  assert.match(output.at(-1).text, /\/end.*\/death/); assert.doesNotMatch(output.at(-1).text, /\/detach/);
});

test('death retains the binding on stop error, timeout, disconnect, a newer active turn or unsubscribe failure', async t => {
  for (const scenario of ['stop-error', 'timeout', 'disconnect', 'new-turn', 'systemError', 'notLoaded', 'completed-but-unknown', 'cumulative-timeout', 'unsubscribe-error']) await t.test(scenario, async t => {
    const { gateway, store, rpc, thread, calls } = fixture(t);
    store.bind('dm', ID); rpc.timeoutMs = 20;
    thread.status.type = 'active'; thread.turns = [{ id: 'old', status: 'inProgress', items: [] }];
    const original = rpc.request;
    rpc.request = async (method, params) => {
      const result = await original(method, params);
      if (method === 'thread/read' && scenario === 'cumulative-timeout' && calls.some(c => c.method === 'turn/interrupt')) await new Promise(resolve => setTimeout(resolve, 15));
      if (method === 'turn/interrupt') {
        if (['systemError', 'notLoaded', 'completed-but-unknown'].includes(scenario)) thread.status.type = scenario === 'completed-but-unknown' ? 'systemError' : scenario;
        if (scenario === 'completed-but-unknown') rpc.emit('notification', { method: 'turn/completed', params: { threadId: ID, turn: { id: 'old', status: 'failed' } } });
        if (scenario === 'cumulative-timeout') {
          await new Promise(resolve => setTimeout(resolve, 15));
          thread.status.type = 'idle'; thread.turns[0].status = 'interrupted';
        }
        if (scenario === 'stop-error') throw new Error('stop failed');
        if (scenario === 'disconnect') rpc.emit('disconnect', new Error('offline'));
        if (['new-turn', 'unsubscribe-error'].includes(scenario)) {
          thread.turns[0].status = 'interrupted';
          thread.status.type = scenario === 'new-turn' ? 'active' : 'idle';
          if (scenario === 'new-turn') thread.turns.push({ id: 'new', status: 'inProgress', items: [] });
          rpc.emit('notification', { method: 'turn/completed', params: { threadId: ID, turn: thread.turns[0] } });
        }
      }
      if (method === 'thread/unsubscribe' && scenario === 'unsubscribe-error') throw new Error('unsubscribe failed');
      return result;
    };
    await assert.rejects(gateway.dispatch('dm', '/death'), /failed|超时|断开|仍在执行/);
    if (scenario === 'cumulative-timeout') await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(store.binding('dm'), ID);
    assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1);
    if (scenario !== 'unsubscribe-error') assert.ok(!calls.some(c => c.method === 'thread/unsubscribe'));
    assert.equal(rpc.listenerCount('notification'), 1);
    assert.equal(rpc.listenerCount('disconnect'), 1); // Permanent adapter availability listener; temporary stop listener removed.
  });
});

test('successful task starts acknowledge the input once without a start message; rejected tasks have no acknowledgement', async t => {
  const { gateway, store, rpc, thread, calls, output, acknowledgements } = fixture(t);
  store.bind('dm', ID);
  const message = event('do the task', { message_id: 'om_task' });
  const outsider = structuredClone(message); outsider.sender.sender_id.open_id = 'member';
  gateway.receive(outsider); await gateway.idle();
  assert.deepEqual(acknowledgements, []);
  gateway.receive(message); gateway.receive(message); await gateway.idle();
  assert.deepEqual(acknowledgements, ['om_task']);
  assert.equal(calls.filter(c => c.method === 'turn/start').length, 1);
  assert.deepEqual(output, []);
  await gateway.dispatch('dm', '/help');
  assert.match(output.at(-1).text, /\/help all/); assert.doesNotMatch(output.at(-1).text, /\/resume|\/use/);
  const original = rpc.request;
  rpc.request = async (method, params) => {
    if (method === 'turn/start') throw new Error('submission failed');
    return original(method, params);
  };
  thread.status.type = 'idle'; thread.turns = [];
  await assert.rejects(gateway.dispatch('dm', 'rejected task', { messageId: 'om_failed' }), /submission failed/);
  assert.deepEqual(acknowledgements, ['om_task']);
});

test('reaction failure cannot mark an accepted task unknown, send a start fallback or resubmit', async t => {
  const { gateway, store, calls, output } = fixture(t);
  const logs = []; let attempts = 0;
  store.bind('dm', ID); gateway.log = message => logs.push(message);
  gateway.messenger.acknowledge = async () => { attempts++; throw new Error('sensitive upstream detail'); };
  const message = event('task', { message_id: 'om_reaction_failed' });
  gateway.receive(message); await gateway.idle();
  gateway.receive(message); await gateway.idle();
  assert.equal(attempts, 1);
  assert.equal(calls.filter(c => c.method === 'turn/start').length, 1);
  assert.deepEqual(output, []);
  assert.equal(store.db.prepare('SELECT state FROM inbound WHERE message_id=?').get(store.messageKey('om_reaction_failed')).state, 'handled');
  assert.equal(logs.length, 1); assert.doesNotMatch(logs[0], /sensitive/);
});

test('private help shows six core commands and keeps advanced commands in help all', async t => {
  const { gateway, calls, store, output } = fixture(t);
  await gateway.dispatch('dm', '/help');
  const help = output.at(-1).text;
  assert.deepEqual([...help.matchAll(/^\/([a-z]+).*? —/gm)].map(match => match[1]), ['new', 'agent', 'model', 'stop', 'end', 'status']);
  assert.match(help, /了解.*不代表已完成/);
  assert.doesNotMatch(help, /\/bind|\/ask|@机器人|群管理|\/resume|\/sessions|\/approve/);
  await gateway.dispatch('dm', '/help all');
  const all = output.at(-1).text;
  for (const command of ['/new 项目名', '/sessions 项目名 [游标]', '/resume 会话ID', '/approve 请求码', '/end — 同 /death', '/agent [名称] — 同 /cc', '/menu', '/workbench', '/evolve', '/tasks', '/resend']) assert.ok(all.includes(command), command);
  assert.doesNotMatch(all, /\/bind|\/ask|@机器人|群管理/);
  assert.equal(calls.length, 0);
  assert.equal(store.bindings().length, 0);
});

function attachmentToken(f) { return /"token":"([a-f0-9]{32})"/.exec(f.calls.findLast(c => ['turn/start', 'turn/steer'].includes(c.method)).params.input.at(-1).text)[1]; }
function attachment(token, path) { return '```god-file\n' + JSON.stringify({ token, path }) + '\n```'; }
const artifactEvent = (text, runId = 'turn1') => ({ type: 'message', sessionId: ID, runId, text });

test('generated files go to exact private binding once; completion waits for pending delivery', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID);
  writeFileSync(join(f.dir, 'report.xlsx'), Buffer.from([0, 255, 23]));
  const sent = []; let release, started;
  const barrier = new Promise(resolve => { release = resolve; }); const uploading = new Promise(resolve => { started = resolve; });
  f.gateway.messenger.sendFile = async (target, file, valid) => { assert.equal(valid(), true); started(); await barrier; assert.equal(valid(), true); sent.push({ target, file }); };
  await f.gateway.dispatch('dm', '导出 Excel'); const token = attachmentToken(f);
  const message = agent.eventHandler(artifactEvent('这是报告\n' + attachment(token, 'report.xlsx')));
  await uploading;
  let completed = false;
  const completion = agent.eventHandler({ type: 'completed', sessionId: ID, runId: 'turn1', status: 'completed' }).then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(completed, false);
  await agent.eventHandler(artifactEvent(attachment(token, 'report.xlsx')));
  release(); await Promise.all([message, completion]);
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].target, f.store.target('dm')); assert.equal(sent[0].file.name, 'report.xlsx'); assert.deepEqual(sent[0].file.bytes, Buffer.from([0, 255, 23]));
  assert.deepEqual(f.output.map(m => m.text), ['这是报告']); assert.equal(f.gateway.artifacts.size, 0);
});

test('sibling topics, stale tokens, readonly and sync-all local turns cannot borrow file authorization', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  const target = { chatId: 'group', topicId: 'omt_report', rootMessageId: 'om_report' };
  f.store.bindGroup('group', 'project'); f.store.createTopic(target); f.store.bind(target, ID);
  const sent = []; f.gateway.messenger.sendFile = async (...args) => sent.push(args);
  writeFileSync(join(f.dir, 'report.pdf'), 'pdf');
  await f.gateway.submitInput(target, '导出报告'); const token = attachmentToken(f);
  await agent.eventHandler(artifactEvent(attachment(token, 'report.pdf')));
  assert.deepEqual(sent[0][0], f.store.target(target));
  f.store.setSyncAll(ID, true);
  await agent.eventHandler(artifactEvent(attachment(token, 'report.pdf'), 'local-other'));
  await agent.eventHandler(artifactEvent(attachment('b'.repeat(32), 'report.pdf')));
  assert.equal(sent.length, 1);
  f.store.markReadThread(ID);
  await agent.eventHandler(artifactEvent(attachment(token, 'report.pdf')));
  assert.equal(sent.length, 1);
  f.thread.status.type = 'idle'; f.thread.turns = [];
  await f.gateway.submitInput(target, '只读问题');
  assert.deepEqual(f.calls.findLast(c => c.method === 'turn/start').params.input, [{ type: 'text', text: '只读问题' }]);
});

test('file failure is bounded, partial success remains, duplicates and sixth file are not attempted', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID);
  const sent = []; f.gateway.messenger.sendFile = async (target, file) => { sent.push(file.name); if (file.name === '2.txt') throw new Error('secret from SDK'); };
  for (let n = 1; n <= 6; n++) writeFileSync(join(f.dir, `${n}.txt`), `file ${n}`);
  await f.gateway.dispatch('dm', '导出'); const token = attachmentToken(f);
  const text = Array.from({ length: 6 }, (_, i) => attachment(token, `${i + 1}.txt`)).join('\n');
  await agent.eventHandler(artifactEvent(text)); await agent.eventHandler(artifactEvent(text));
  assert.deepEqual(sent, ['1.txt', '2.txt', '3.txt', '4.txt', '5.txt']);
  assert.equal(f.output.filter(m => m.text.includes('最多交付')).length, 1);
  assert.equal(f.output.filter(m => m.text.includes('附件交付失败')).length, 1);
  assert.ok(!JSON.stringify(f.output).includes('secret from SDK'));
});

test('stop invalidates uploads and queued files; route removal prevents late sends', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID);
  writeFileSync(join(f.dir, 'a.txt'), 'a'); writeFileSync(join(f.dir, 'b.txt'), 'b');
  let started, release; const uploading = new Promise(resolve => { started = resolve; }); const barrier = new Promise(resolve => { release = resolve; });
  const sent = [];
  f.gateway.messenger.sendFile = async (target, file, valid, signal) => { started(); await barrier; if (!valid() || signal.aborted) throw new Error('cancelled'); sent.push(file.name); };
  await f.gateway.dispatch('dm', '导出'); const token = attachmentToken(f);
  const message = agent.eventHandler(artifactEvent(attachment(token, 'a.txt') + '\n' + attachment(token, 'b.txt')));
  await uploading; await f.gateway.dispatch('dm', '/stop'); release(); await message;
  assert.deepEqual(sent, []); assert.equal(f.gateway.artifacts.size, 0);
  await agent.eventHandler(artifactEvent(attachment(token, 'a.txt'))); assert.deepEqual(sent, []);
});

test('route removal or rebind during upload prevents final send even with sync all', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID); f.store.setSyncAll(ID, true);
  writeFileSync(join(f.dir, 'report.pdf'), 'report');
  let started, release; const uploading = new Promise(resolve => { started = resolve; }), barrier = new Promise(resolve => { release = resolve; });
  const sent = [];
  f.gateway.messenger.sendFile = async (target, file, valid) => { started(); await barrier; if (valid()) sent.push(target); };
  await f.gateway.dispatch('dm', '导出'); const token = attachmentToken(f);
  const message = agent.eventHandler(artifactEvent(attachment(token, 'report.pdf')));
  await uploading; f.store.detach('dm'); f.store.bind('other-dm', ID); release(); await message;
  assert.deepEqual(sent, []);
});

test('fresh gateway refuses old attachment declarations and status never replays them', async t => {
  const f = fixture(t); f.store.bind('dm', ID); f.store.setSyncAll(ID, true);
  writeFileSync(join(f.dir, 'report.pdf'), 'report');
  await f.gateway.dispatch('dm', '导出'); const token = attachmentToken(f);
  const text = attachment(token, 'report.pdf');
  const next = new Gateway({ config: f.config, rpc: new EventEmitter(), store: f.store, messenger: f.gateway.messenger, log() {} });
  const sent = []; next.messenger.sendFile = async (...args) => sent.push(args);
  await next.agents.get('codex').eventHandler(artifactEvent(text));
  assert.deepEqual(sent, []); assert.match(f.output.at(-1).text, /声明已失效/);
  f.thread.turns = [{ id: 'turn1', status: 'completed', items: [{ type: 'agentMessage', text }] }];
  await f.gateway.dispatch('dm', '/status'); assert.deepEqual(sent, []);
  assert.ok(!f.output.at(-1).text.includes(token)); assert.match(f.output.at(-1).text, /不重发附件/);
});

test('/tasks 命令仅本人在机器人私聊可用', async t => {
  const f = fixture(t);
  const cards = [];
  f.gateway.scheduler = {
    describe: () => '任务清单：demo · claude · 0 7 * * *',
    runNow: async id => { if (id === 'busy') throw new Error('任务正在执行。'); cards.push(id); },
  };
  await f.gateway.dispatch('dm', '/tasks', { senderId: 'owner', chatType: 'p2p' });
  assert.match(f.output.at(-1).text, /任务清单：demo/);
  await f.gateway.dispatch('dm', '/tasks run demo', { senderId: 'owner', chatType: 'p2p' });
  assert.match(f.output.at(-1).text, /已请求立即执行/);
  assert.deepEqual(cards, ['demo']);
  await new Promise(resolve => setTimeout(resolve, 5));
  await f.gateway.dispatch('dm', '/tasks run busy', { senderId: 'owner', chatType: 'p2p' });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(f.output.at(-1).text, /未执行：任务正在执行/);
  assert.rejects(f.gateway.dispatch('dm', '/tasks', { senderId: 'other', chatType: 'p2p' }), /仅配置的本人/);
  assert.rejects(f.gateway.dispatch('dm', '/tasks run', { senderId: 'owner', chatType: 'p2p' }), /用法/);
});

test('task recovery bypasses blocked chat input and does not need a private session binding', async t => {
  const f = fixture(t); let recovered = 0, release;
  const blocked = new Promise(resolve => { release = resolve; });
  const busy = f.gateway.serialize('dm', () => blocked);
  f.gateway.scheduler = { recover: async id => { assert.equal(id, 'demo'); recovered++; return '已恢复'; } };
  f.gateway.receive(event('/tasks recover demo', { message_id: 'recover-control' }));
  for (let i = 0; i < 20 && !recovered; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(recovered, 1);
  assert.equal(f.store.binding('dm'), undefined);
  release(); await busy; await f.gateway.idle();
  await assert.rejects(f.gateway.dispatch('dm', '/tasks recover demo', { senderId: 'other', chatType: 'p2p' }), /本人/);
  assert.equal(recovered, 1);
});

test('unknown start without turn ID releases capacity only after backend confirms idle', async t => {
  const f = fixture(t); await f.gateway.dispatch('dm', `/resume ${ID}`);
  const original = f.rpc.request;
  f.rpc.request = async (method, params) => { if (method === 'turn/start') throw new Error('start rejected'); return original(method, params); };
  await assert.rejects(f.gateway.submitInput('dm', 'first'));
  const row = f.store.runRecords()[0]; assert.equal(row.state, 'unknown'); assert.equal(f.gateway.runs.slots.size, 1);
  await f.gateway.read(ID, true);
  assert.equal(f.gateway.runs.slots.size, 0); assert.equal(f.store.runRecord(row.id).executionEnded, true);
  assert.equal(f.store.runRecord(row.id).state, 'unknown');
  f.rpc.request = original; await f.gateway.submitInput('dm', 'second');
  assert.equal(f.thread.turns.length, 1);
});
test('steering a terminal turn registers exportable results without reserving gateway capacity', async t => {
  const f = fixture(t); await f.gateway.dispatch('dm', `/resume ${ID}`);
  f.thread.status.type = 'active'; f.thread.turns = [{ id: 'turn1', status: 'inProgress', items: [] }];
  await f.gateway.submitInput('dm', '补充要求');
  const row = f.store.runForTurn(ID, 'turn1'); assert.ok(row.external); assert.equal(f.gateway.runs.slots.size, 0);
  await f.gateway.agents.get('codex').notification({ method: 'item/completed', params: { threadId: ID, turnId: 'turn1', item: { type: 'agentMessage', text: '终端轮次的结果' } } });
  await f.gateway.agents.get('codex').notification({ method: 'turn/completed', params: { threadId: ID, turn: { id: 'turn1', status: 'completed' } } });
  await f.gateway.idle(); assert.match(f.gateway.runs.describe(row.id), /终端轮次的结果/);
  await f.gateway.runs.resend(row.id); assert.ok(f.output.filter(item => item.text === '终端轮次的结果').length >= 2);
});

test('attachments use the shared text input contract across agents and associate snapshots with queued and steered runs', async t => {
  for (const backend of ['codex', 'claude', 'pi']) await t.test(backend, async t => {
    const f = fixture(t), id = backend === 'codex' ? ID : `${backend}:${ID}`, inputs = [];
    const thread = { id, cwd: f.dir, status: { type: 'idle' }, turns: [] };
    const agent = { id: backend, capabilities: { steer: true }, read: async () => thread, close: async () => {},
      start: async (id, input, accepted) => { inputs.push(input); thread.status.type = 'active'; thread.turns = [{ id: 'run', status: 'inProgress' }]; accepted('run'); return thread.turns[0]; },
      steer: async (id, turn, input, accepted) => { inputs.push(input); accepted(turn); },
    };
    f.gateway.agents.set(backend, agent); f.store.select('dm', backend); f.store.bind('dm', id);
    f.gateway.messenger.downloadFiles = async () => [{ name: 'a.csv', bytes: Buffer.from('name,value\none,1') }];
    f.gateway.config.maxConcurrentPerAgent=1; // Explicitly exercise queueing, independently of the default.
    const blocker = f.gateway.runs.create({ backend, source: 'task' });
    await f.gateway.runs.schedule(blocker, async () => {}).done;
    const context = { messageId: 'om_attachment', files: [{ key: 'file_a', name: 'a.csv' }] };
    await f.gateway.submitInput('dm', '', context);
    const queued = f.gateway.runs.queue[0].row;
    assert.equal(f.store.cachedFiles()[0].runId, queued.id); assert.equal(inputs.length, 0);
    f.gateway.runs.finish(blocker.id, 'completed');
    for (let n = 0; n < 20 && !inputs.length; n++) await new Promise(resolve => setImmediate(resolve));
    assert.match(inputs[0][1].text, /name,value/); assert.match(inputs[0][1].text, /原附件本机路径/);
    await f.gateway.submitInput('dm', '补充附件', context);
    assert.equal(inputs.length, 2); assert.ok(f.store.cachedFiles().every(file => file.runId === queued.id));
  });
});

test('help and bounded system notices use JSON 2.0 cards with exact destinations; results retain complete text', async t => {
  const f = fixture(t), cards = [];
  f.gateway.messenger.card = async (target, card) => {
    cards.push({ target, card });
    return { messageId: `help-card-${cards.length}`, receiptTarget: f.store.target(target) };
  };
  f.gateway.receive(event('/help')); await f.gateway.idle();
  assert.deepEqual(cards[0].target, f.store.target('dm')); assert.equal(cards[0].card.schema, '2.0');
  assert.equal(cards[0].card.header.title.content, '私聊使用帮助');
  assert.match(cards[0].card.body.elements[0].content, /\/help all/); assert.equal(f.output.length, 0);
  await f.gateway.dispatch('group', '/help', { chatType: 'group', senderId: 'owner' });
  assert.equal(cards.at(-1).card.header.title.content, '群聊使用帮助');
  assert.match(cards.at(-1).card.body.elements[0].content, /同一项目可绑定多个群/);
  f.store.bind('dm', ID);
  const target = { chatId: 'group', topicId: 'topic-help', rootMessageId: 'root-help' };
  f.store.bind(target, ID2);
  await f.gateway.dispatch(target, '/help');
  assert.deepEqual(cards.at(-1).target, f.store.target(target)); assert.equal(cards.at(-1).card.header.title.content, '话题使用帮助');
  f.store.markReadThread(ID2); f.store.bind(target, ID2); await f.gateway.dispatch(target, '/help');
  assert.match(cards.at(-1).card.body.elements[0].content, /只读问答话题/);
  f.gateway.receive(event('/invalid')); await f.gateway.idle();
  assert.equal(cards.at(-1).card.header.template, 'red'); assert.match(cards.at(-1).card.body.elements[0].content, /未知命令/);
  await f.gateway.dispatch('dm', '/stop'); assert.match(cards.at(-1).card.body.elements[0].content, /没有执行中的任务/);
  const count = cards.length;
  const record = f.gateway.runs.create({ source: 'chat', target: 'dm', sessionId: ID, project: 'project', backend: 'codex' });
  f.gateway.runs.add(record.id, 'text', '完整结果'.repeat(5000)); f.gateway.runs.finish(record.id, 'completed');
  await f.gateway.dispatch('dm', `/runs ${record.id}`, { senderId: 'owner' });
  assert.equal(cards.length, count); assert.ok(f.output.at(-1).text.includes('完整结果'.repeat(5000)));
  const foreign = event('/help'); foreign.sender.sender_id.open_id = 'other'; f.gateway.receive(foreign); await f.gateway.idle();
  assert.equal(cards.length, count);
});
test('failed help card is not retried or downgraded to text', async t => {
  const f = fixture(t); let attempts = 0;
  f.gateway.messenger.card = async () => { attempts++; throw new Error('card failed'); };
  await assert.rejects(f.gateway.dispatch('dm', '/help'), /card failed/);
  assert.equal(attempts, 1); assert.equal(f.output.length, 0);
});

test('input body is durable before scheduling and native acceptance is atomic with exact run attribution', async t => {
  const f = fixture(t); f.store.bind('dm', ID);
  let durableAtSubmission;
  const request = f.rpc.request;
  f.rpc.request = async (method, params) => {
    if (method === 'turn/start') {
      durableAtSubmission = f.store.input('durable-message');
      assert.equal(durableAtSubmission.submissionPhase, 'submitting');
      assert.equal(f.store.runRecord(durableAtSubmission.runId).inputId, f.store.messageKey('durable-message'));
      assert.equal(durableAtSubmission.payload.text, 'remember this exact input');
    }
    return request(method, params);
  };
  const message = event('remember this exact input', { message_id: 'durable-message' });
  f.gateway.receive(message);
  assert.equal(f.store.input('durable-message').phase, 'received');
  assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
  f.gateway.receive(message); await f.gateway.idle();
  const row = f.store.input('durable-message');
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(row.submissionPhase, 'accepted'); assert.equal(row.turnId, 'turn1');
  assert.equal(f.store.runForTurn(ID, row.turnId).id, row.runId);
});

test('input submission persistence failure prevents invocation and uncertain response cannot claim another turn', async t => {
  for (const scenario of ['before-submit', 'response-lost', 'accepted-write-fails']) await t.test(scenario, async t => {
    const f = fixture(t); f.store.bind('dm', ID);
    const update = f.store.updateInput.bind(f.store), request = f.rpc.request;
    f.store.updateInput = (id, revision, patch, phases) => {
      if ((scenario === 'before-submit' && patch.phase === 'submitting') || (scenario === 'accepted-write-fails' && patch.phase === 'accepted')) throw new Error('disk full');
      return update(id, revision, patch, phases);
    };
    f.rpc.request = async (method, params) => {
      if (method === 'turn/start' && scenario === 'response-lost') throw new Error('response lost');
      return request(method, params);
    };
    f.gateway.receive(event('task', { message_id: scenario })); await f.gateway.idle();
    const row = f.store.input(scenario);
    if (scenario === 'before-submit') {
      assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
      assert.equal(row.submissionPhase, 'not_submitted');
      assert.equal(f.store.runRecord(row.runId).state, 'failed');
      assert.equal(f.gateway.runs.slots.size, 0);
    } else {
      assert.equal(row.phase, 'unknown'); assert.equal(row.turnId, undefined);
      assert.equal(f.store.notifies(ID, 'unrelated-local'), false);
      if (scenario === 'accepted-write-fails') assert.equal(f.store.notifies(ID, 'turn1'), false);
      assert.deepEqual(f.acknowledgements, []);
    }
  });
});

test('image and document snapshots are persisted before acceptance without embedding image bytes in SQLite', async t => {
  for (const kind of ['image', 'document']) await t.test(kind, async t => {
    const f = fixture(t); f.store.bind('dm', ID);
    const bytes = Buffer.from(kind === 'document' ? 'document body' : 'image bytes');
    f.gateway.messenger.downloadFiles = async () => [{ name: 'log.txt', bytes }];
    f.gateway.messenger.downloadImages = async () => ['data:image/png;base64,' + bytes.toString('base64')];
    const content = kind === 'document' ? { text: 'look', files: [{ key: 'file_one', name: 'log.txt' }] } : { text: 'look', image_keys: ['img_one'] };
    f.gateway.receive(event('look', { message_id: kind, content: JSON.stringify(content) })); await f.gateway.idle();
    const row = f.store.input(kind);
    assert.equal(row.phase, 'accepted'); assert.equal(row.preparedRefs.length, 1);
    assert.deepEqual(f.gateway.runs.cache.read(row.preparedRefs[0], 'dm').bytes, bytes);
    if (kind === 'image') {
      assert.equal(row.preparedInput.at(-1).fileId, row.preparedRefs[0]);
      assert.ok(!JSON.stringify(row).includes(bytes.toString('base64')));
    } else assert.ok(row.preparedInput.some(item => item.text.includes('document body')));
  });
});

test('full and nearly full input cache cannot block status, stop or queued-run cancellation', async t => {
  for (const spare of [0, 8]) for (const command of ['status', 'stop', 'cancel']) await t.test(`${command} with ${spare} spare bytes`, async t => {
    const f = fixture(t); f.store.bind('dm', ID);
    f.gateway.runs.cache.put({ name: 'fills-cache', bytes: Buffer.alloc(100) }, 'dm');
    f.config.cacheMaxBytes = 100 + spare;
    const turn = { id: 'control-turn', status: 'inProgress', items: [] };
    const request = f.rpc.request;
    if (command === 'stop') {
      f.thread.status.type = 'active'; f.thread.turns = [turn];
      f.rpc.request = async (method, params) => {
        if (method === 'turn/interrupt') { f.thread.status.type = 'idle'; turn.status = 'interrupted'; }
        return request(method, params);
      };
    }
    let queued;
    if (command === 'cancel') {
      f.config.maxConcurrentRuns = 1;
      const active = f.gateway.runs.create({ sessionId: 'active', backend: 'codex', project: 'project' });
      await f.gateway.runs.schedule(active, async () => {}).done;
      queued = f.gateway.runs.create({ sessionId: 'queued', backend: 'codex', project: 'project' });
      const pending = f.gateway.runs.schedule(queued, async () => assert.fail('cancelled run launched'));
      pending.done.catch(() => {});
    }
    f.gateway.serialize = () => assert.fail('control entered ordinary input queue');
    const text = command === 'cancel' ? `/queue cancel ${queued.id}` : `/${command}`;
    const messageId = `cache-control-${command}-${spare}`;
    assert.doesNotThrow(() => f.gateway.receive(event(text, { message_id: messageId })));
    await f.gateway.idle();
    assert.equal(f.store.input(messageId), undefined, 'commands retain ID-only dedup, not quota-exempt bodies');
    assert.equal(f.store.db.prepare('SELECT state FROM inbound WHERE message_id=?').get(f.store.messageKey(messageId)).state, 'handled');
    if (command === 'stop') assert.ok(f.calls.some(call => call.method === 'turn/interrupt'));
    if (command === 'cancel') assert.equal(f.store.runRecord(queued.id).state, 'cancelled');
    if (command === 'status') assert.ok(f.output.length > 0);
    assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
  });
});

test('acceptance and unknown bookkeeping remain truthful when quota fills after submission', async t => {
  for (const outcome of ['accepted', 'response-lost']) await t.test(outcome, async t => {
    const f = fixture(t); f.store.bind('dm', ID);
    f.config.cacheMaxBytes = 10000;
    const request = f.rpc.request;
    f.rpc.request = async (method, params) => {
      if (method !== 'turn/start') return request(method, params);
      const available = f.config.cacheMaxBytes - f.store.inputBytes();
      f.gateway.runs.cache.put({ name: 'concurrent-resource', bytes: Buffer.alloc(available - 1) }, 'dm');
      if (outcome === 'response-lost') throw new Error('response lost after request');
      return request(method, params);
    };
    f.gateway.receive(event('persisted task', { message_id: outcome }));
    await f.gateway.idle();
    const row = f.store.input(outcome), run = f.store.runRecord(row.runId);
    if (outcome === 'accepted') {
      assert.equal(row.phase, 'accepted'); assert.equal(row.turnId, 'turn1');
      assert.equal(run.turnId, 'turn1'); assert.equal(run.state, 'running');
      assert.deepEqual(f.acknowledgements, [outcome]);
    } else {
      assert.equal(row.phase, 'unknown'); assert.equal(run.state, 'unknown');
      assert.equal(f.gateway.runs.slots.has(run.id), true);
    }
    assert.ok(!f.output.some(item => /本条输入未提交给模型/.test(item.text)));
  });
});

test('Pi client preparation failure preserves known-unsubmitted evidence through real Gateway submission', async t => {
  const f = fixture(t);
  const { PiAgent } = await import('../src/agents/pi.mjs');
  const pi = new PiAgent({ config: f.config, store: f.store, env: { HOME: f.dir } });
  const session = await pi.create(f.dir);
  f.store.select('dm', 'pi'); f.store.bind('dm', session.id);
  pi.context = id => ({ active: f.gateway.isActive(id), mode: f.store.threadMode(id) });
  let clientCalls = 0;
  pi.client = async () => { clientCalls++; throw new Error('MCP client preparation failed'); };
  f.gateway.agents.set('pi', pi);
  f.gateway.receive(event('prepare a task', { message_id: 'pi-preparation-failed' }));
  await f.gateway.idle();
  const input = f.store.input('pi-preparation-failed'), run = f.store.runRecord(input.runId);
  assert.equal(clientCalls, 1); assert.equal(input.phase, 'failed');
  assert.equal(input.submissionPhase, 'not_submitted');
  assert.equal(input.failureCode, 'preparation_failed');
  assert.equal(run.state, 'failed'); assert.equal(f.gateway.runs.slots.size, 0);
  assert.match(f.output.at(-1).text, /本条输入未提交给模型/);
  assert.equal(input.turnId, undefined);
});

test('post-native-acceptance errors cannot reuse preparation flags to claim non-submission or release capacity', async t => {
  const f = fixture(t); f.store.bind('dm', ID);
  const update = f.store.updateInput.bind(f.store);
  f.store.updateInput = (id, revision, patch, phases) => {
    if (patch.phase === 'accepted') throw Object.assign(new Error('acceptance persistence failed'), { status: 'failed', submitted: false, failureCode: 'preparation_failed' });
    return update(id, revision, patch, phases);
  };
  f.gateway.receive(event('accepted task', { message_id: 'native-accepted-flags' })); await f.gateway.idle();
  const input = f.store.input('native-accepted-flags'), run = f.store.runRecord(input.runId);
  assert.equal(input.phase, 'unknown'); assert.equal(run.state, 'unknown');
  assert.equal(f.gateway.runs.slots.has(run.id), true);
  assert.ok(!f.output.some(item => /本条输入未提交给模型/.test(item.text)));
});


test('two real Node processes preserve queued input and snapshot until explicit owner confirmation', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-input-processes-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imports = `import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
import { Runs } from ${JSON.stringify(new URL('../src/runs.mjs', import.meta.url).href)};
import { Inputs } from ${JSON.stringify(new URL('../src/inputs.mjs', import.meta.url).href)};
import { Gateway } from ${JSON.stringify(new URL('../src/gateway.mjs', import.meta.url).href)};
import assert from 'node:assert/strict';
import { join } from 'node:path';
const root = process.argv[1], config = { ownerOpenId: 'owner', appId: 'app', projects: { p: root } };
const store = new Store(join(root, 'state'), config), thread = { id: 'process-session', cwd: root, status: { type: 'idle' }, turns: [] };
`;
  const produce = imports + `
    store.bind('dm', thread.id);
    const runs = new Runs({ store, config, messenger: {}, log() {} });
    const inputs = new Inputs({ store, config, runs });
    inputs.claim({ messageId: 'process-input', senderId: 'owner', text: 'saved task', files: [{ key: 'original', name: 'log.txt' }] }, 'dm');
    inputs.begin('process-input', 'dm', thread);
    const file = runs.cache.put({ name: 'log.txt', bytes: Buffer.from('process snapshot') }, 'dm');
    inputs.prepared('process-input', [{ type: 'text', text: 'saved task: process snapshot' }], [file.id]);
    const run = inputs.createRun('process-input', { sessionId: thread.id, project: 'p', source: 'chat', backend: 'codex', target: 'dm' }, [file.id]);
    store.updateRun(run.id, { state: 'queued' }); store.finish('process-input', 'handled');
    console.log(JSON.stringify({ phase: store.input('process-input').phase, runId: run.id })); store.close();
  `;
  const first = spawnSync(process.execPath, ['--input-type=module', '-e', produce, dir], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr); const before = JSON.parse(first.stdout.trim()); assert.equal(before.phase, 'queued');
  const consume = imports + `
    let starts = 0;
    const runs = new Runs({ store, config, messenger: {}, log() {} }); runs.recover();
    const held = store.input('process-input'); assert.equal(held.phase, 'awaiting_resume');
    assert.equal(store.runRecord(held.runId).state, 'cancelled');
    const agent = { id: 'codex', available: true, capabilities: { steer: true }, read: async () => thread, resume: async () => thread,
      start: async (id, input, accepted) => { starts++; thread.status.type = 'active'; thread.turns = [{ id: 'process-turn', status: 'inProgress', items: [] }]; assert.ok(input.some(item => item.text?.includes('process snapshot'))); accepted('process-turn'); return { id: 'process-turn' }; },
      close() {}, forget() {}, unsubscribe() {} };
    const messenger = { send: async () => ({ messageId: 'notice' }), card: async () => ({ messageId: 'card' }), acknowledge: async () => {},
      downloadFiles: async () => { throw new Error('must use persisted snapshot'); } };
    const gateway = new Gateway({ config, store, runs, agents: [agent], messenger, log() {} });
    await gateway.restore(); assert.equal(starts, 0);
    await gateway.resumeInput('process-input', held.revision, 'owner'); assert.equal(starts, 1);
    assert.equal(store.input('process-input').phase, 'accepted');
    assert.notEqual(store.input('process-input').runId, held.runId);
    assert.equal(store.input('process-input').attemptHistory[0].runId, held.runId);
    await assert.rejects(gateway.resumeInput('process-input', held.revision, 'owner')); assert.equal(starts, 1);
    console.log(JSON.stringify({ starts, phase: store.input('process-input').phase })); store.close();
  `;
  const second = spawnSync(process.execPath, ['--input-type=module', '-e', consume, dir], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr); assert.deepEqual(JSON.parse(second.stdout.trim()), { starts: 1, phase: 'accepted' });
});

test('background workitem uses dedicated Codex ownership through native events and private questions',async t=>{
 const f=fixture(t),g=f.gateway,source={id:'fake-github',provider:'github',enabled:true,host:'example.test',account:'me',profile:'fixture',cliPath:'/fake/gh',container:'org/repo',types:['issue'],project:'project',agent:'codex',mode:'write',initialSync:'enqueue',trustedActors:['trusted'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:5};
 const fact={id:'1',type:'issue',version:1,state:'open',title:'Fix',body:'details',facts:[{id:'body',version:1,actor:'trusted',kind:'body',text:'details'}]};
 g.workitems.providers.github={authenticate:async()=>({host:source.host,account:source.account}),scan:async()=>({complete:true,items:[fact]}),read:async()=>fact};g.workitems.configure([source]);
 const original=f.rpc.request;f.rpc.request=async(method,params)=>{const result=await original(method,params);if(result.thread && params.threadId===ID2)result.thread={...result.thread,id:ID2};return result;};
 await g.workitems.scan(source.id);const item=f.store.workItemRecords()[0];await g.workitems.dispatch(item.id);await g.workitems.idle();
 const a=f.store.workAttempt(f.store.workItem(item.id).activeAttemptId);assert.equal(a.sessionId,ID2);assert.ok(a.turnId);assert.equal(g.isActive(ID2),true);assert.equal(f.store.route(ID2),undefined);assert.equal(g.runs.validTarget(f.store.runRecord(a.runId)),true);
 const agent=g.agents.get('codex');
 await agent.eventHandler({type:'completed',sessionId:ID2,runId:'stale',status:'completed'});assert.equal(f.store.workAttempt(a.id).active,true);
 const send=g.messenger.send;g.messenger.send=async(...args)=>{await send(...args);return {messageId:'question',receiptTarget:f.store.target('owner-chat')};};
 const request={id:'q',sessionId:ID2,runId:a.turnId,kind:'question',canApprove:false,questions:[{id:'choice'}],details:{question:'Which?'}};
 await agent.handleRequest({id:request.id,method:'item/tool/requestUserInput',params:{threadId:ID2,turnId:a.turnId,questions:[{id:'choice',question:'Which?'}]}});const token=[...g.pending.keys()][0];assert.ok(token);
 await assert.rejects(g.answer('other','/answer',[token,'{"choice":["one"]}']),/不属于/);
 await g.answer(f.store.target('owner-chat'),'/answer',[token,'{"choice":["one"]}']);assert.equal(g.pending.size,0);
 await agent.eventHandler({type:'message',sessionId:ID2,runId:a.turnId,text:'finished'});
 await agent.eventHandler({type:'completed',sessionId:ID2,runId:a.turnId,status:'completed'});
 assert.equal(f.store.workItem(item.id).state,'result_pending_confirmation');assert.equal(f.store.workItem(item.id).externalState,'open');assert.equal(g.runs.projectOwner('project'),undefined);
 await assert.rejects(g.management.workitems({type:'group',target:f.store.target('group','group')},item.id),/私聊/);
});
function ownedSubmission(f) {
 const g=f.gateway;f.store.saveWorkItem({id:'owned-item',project:'project',projectTicket:1,activeAttemptId:'owned-attempt'});
 const record=g.runs.create({source:'workitem',workItemId:'owned-item',attemptId:'owned-attempt',sessionId:ID2,project:'project',backend:'codex',target:f.store.target('owner')});
 f.store.saveWorkAttempt({id:'owned-attempt',itemId:'owned-item',sessionId:ID2,runId:record.id,backend:'codex',active:true,submitted:true,state:'submitting'});f.store.addWorkSession(ID2,'owned-attempt','write');g.runs.slots.add(record.id);return record;
}
test('workitem native acceptance is atomic across run and attempt, with exact unknown evidence after write faults',async t=>{
 for(const side of ['run','attempt'])await t.test(side,async t=>{
  const f=fixture(t),g=f.gateway,record=ownedSubmission(f);let once=true,error;
  const method=side==='run'?'updateRun':'saveWorkAttempt',original=f.store[method].bind(f.store);
  f.store[method]=(...args)=>{const data=side==='run'?args[1]:args[0];if(data.turnId==='native-owned' && once){once=false;throw new Error('injected acceptance write');}return original(...args);};
  try{await g.submitTurn(ID2,async accept=>{accept('native-owned');},null,record);}catch(value){error=value;}
  assert.match(error?.message??'',/injected/);assert.equal(error.nativeAccepted,true);assert.equal(error.submitted,true);
  assert.equal(f.store.runRecord(record.id).turnId,undefined);assert.equal(f.store.workAttempt('owned-attempt').turnId,undefined);
  await g.workitems.failed('owned-attempt',error);assert.equal(f.store.runRecord(record.id).turnId,'native-owned');assert.equal(f.store.workAttempt('owned-attempt').turnId,'native-owned');assert.equal(f.store.workAttempt('owned-attempt').state,'unknown');assert.ok(g.runs.projectOwner('project'));assert.ok(g.runs.slots.has(record.id));
 });
});
test('accepted workitem cannot be reclassified unsubmitted by later adapter preparation flags',async t=>{
 const f=fixture(t),g=f.gateway,record=ownedSubmission(f);let error;
 try{await g.submitTurn(ID2,async accept=>{accept('native-owned');throw Object.assign(new Error('post acceptance'),{status:'failed',submitted:false,failureCode:'preparation_failed'});},null,record);}catch(value){error=value;}
 await g.workitems.failed('owned-attempt',error);assert.equal(f.store.workAttempt('owned-attempt').state,'unknown');assert.ok(g.runs.projectOwner('project'));
});
test('real Pi preparation failure in a workitem is known unsubmitted and releases project ownership',async t=>{
 const {PiAgent}=await import('../src/agents/pi.mjs'),f=fixture(t),pi=new PiAgent({config:f.config,store:f.store,env:{HOME:f.dir}});
 pi.resume=async id=>pi.snapshot(pi.row(id));let clients=0;pi.client=async()=>{clients++;throw new Error('fixture client preparation failed');};
 const g=new Gateway({config:f.config,store:f.store,agents:[pi],messenger:f.gateway.messenger,log(){}});
 const source={id:'pi-source',provider:'github',enabled:true,host:'fake.test',account:'actor',profile:'fake',container:'org/repo',types:['issue'],cliPath:'/fake/gh',project:'project',agent:'pi',mode:'write',initialSync:'enqueue',trustedActors:['trusted'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:2};
 const fact={id:'1',type:'issue',state:'open',title:'fix',body:'details',facts:[{id:'body',actor:'trusted',version:'a',kind:'body',text:'details'}]};
 g.workitems.providers.github={authenticate:async()=>({host:source.host,account:source.account}),scan:async()=>({complete:true,items:[fact]}),read:async()=>fact};g.workitems.configure([source]);await g.workitems.scan(source.id);await g.workitems.dispatch(f.store.workItemRecords()[0].id);await g.workitems.idle();
 assert.equal(clients,1);const a=f.store.workAttempts()[0];assert.equal(a.state,'failed');assert.equal(a.active,false);assert.equal(a.submitted,false);assert.equal(g.runs.projectOwner('project'),undefined);await g.close();
});
test('actual shutdown order preserves queued work through reopen and requires owner confirmation for a new attempt',async t=>{
 const f=fixture(t),g=f.gateway;f.rpc.close=()=>{};
 const source={id:'shutdown-source',provider:'github',enabled:true,host:'fake.test',account:'actor',profile:'fake',container:'org/repo',types:['issue'],cliPath:'/fake/gh',project:'project',agent:'codex',mode:'write',initialSync:'enqueue',trustedActors:['trusted'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:2};
 const fact={id:'1',type:'issue',state:'open',title:'fix',body:'details',facts:[{id:'body',actor:'trusted',version:'a',kind:'body',text:'details'}]},provider={authenticate:async()=>({host:source.host,account:source.account}),scan:async()=>({complete:true,items:[fact]}),read:async()=>fact};
 f.config.sources=[source];g.workitems.providers.github=provider;g.workitems.configure([source]);
 const blocker=g.runs.create({source:'chat',external:true,project:'project',backend:'codex',state:'unknown'});
 await g.workitems.scan(source.id);const item=f.store.workItemRecords()[0];await g.workitems.dispatch(item.id);const old=f.store.workAttempt(f.store.workItem(item.id).activeAttemptId);assert.equal(f.store.runRecord(old.runId).state,'queued');
 g.stopped=true;g.runs.close();await g.close();await g.workitems.idle();assert.equal(f.store.workAttempt(old.id).state,'awaiting_resume');assert.equal(f.calls.some(call=>call.method==='turn/start'),false);
 const reopened=new Store(f.dir,f.config);
 // The fixture's external blocker has now been independently confirmed ended.
 reopened.updateRun(blocker.id,{executionEnded:true,state:'completed'});
 const g2=new Gateway({config:f.config,store:reopened,rpc:f.rpc,messenger:g.messenger,sourceProviders:{github:provider},log(){}});t.after(()=>{g2.workitems.close();reopened.close();});g2.runs.recover();await g2.restore();await g2.workitems.idle();
 assert.equal(f.calls.some(call=>call.method==='turn/start'),false);assert.equal(reopened.workAttempt(old.id).state,'awaiting_resume');
 const request=f.rpc.request;f.rpc.request=async(method,params)=>{const result=await request(method,params);if(result.thread && params.threadId===ID2)result.thread={...result.thread,id:ID2};return result;};
 const held=reopened.workItem(item.id);await g2.workitems.resume(held.id,held.revision);await g2.workitems.idle();assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1);assert.equal(reopened.workAttempts().length,2);assert.notEqual(reopened.workItem(item.id).activeAttemptId,old.id);
});

test('persisted Codex input acceptance acknowledges once before a failing subscription and preserves exact unknown turn', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex');
  f.store.bind('dm', ID); agent.pendingSubscriptions.add(ID);
  let releaseReceipt, receiptStarted = false;
  f.gateway.messenger.acknowledge = async () => {
    receiptStarted = true;
    assert.equal(f.store.input('accepted-attach-failed').turnId, 'turn1');
    await new Promise(resolve => { releaseReceipt = resolve; });
    f.acknowledgements.push('accepted-attach-failed');
  };
  agent.attachStarted = async () => { throw new Error('list_turns is not supported yet (-32601)'); };
  f.gateway.receive(event('task', { message_id: 'accepted-attach-failed' }));
  let idle = false; const waiting = f.gateway.idle().then(() => { idle = true; });
  for (let i = 0; i < 100 && !receiptStarted; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(receiptStarted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(idle, false); releaseReceipt(); await waiting;
  const row = f.store.input('accepted-attach-failed'), run = f.store.runRecord(row.runId);
  assert.equal(run.state, 'unknown'); assert.equal(run.turnId, 'turn1');
  assert.equal(f.store.notifies(ID, 'turn1'), true);
  f.gateway.receive(event('task', { message_id: 'accepted-attach-failed' })); await f.gateway.idle();
  assert.deepEqual(f.acknowledgements, ['accepted-attach-failed']);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  await agent.eventHandler({ type: 'message', sessionId: ID, runId: 'turn1', text: 'exact accepted output' });
  assert.ok(f.output.some(item => item.text === 'exact accepted output'));
});

test('start receipts require persisted exact identity, and reserved IDs do not acknowledge failed starts', async t => {
  for (const scenario of ['missing-callback', 'empty-id', 'wrong-result', 'reserved-failed', 'swallowed-write-failure', 'duplicate', 'late-after-failure']) await t.test(scenario, async t => {
    const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID);
    let late;
    if (scenario === 'swallowed-write-failure') f.store.trackTurn = () => { throw new Error('acceptance write failed'); };
    agent.start = async (_id, _input, accepted) => {
      if (scenario === 'late-after-failure') { late = accepted; throw new Error('start failed'); }
      if (scenario === 'swallowed-write-failure') { try { accepted('exact', 'input-accepted'); } catch { /* Simulate an adapter hiding a callback fault. */ } }
      else if (scenario !== 'missing-callback') accepted(scenario === 'empty-id' ? '' : 'exact');
      if (scenario === 'reserved-failed') throw new Error('prompt failed');
      if (scenario === 'duplicate') { accepted('exact', 'input-accepted'); accepted('exact', 'input-accepted'); }
      return { id: scenario === 'wrong-result' ? 'other' : 'exact' };
    };
    f.gateway.receive(event('task', { message_id: scenario })); await f.gateway.idle();
    if (late) { late('late', 'input-accepted'); await f.gateway.idle(); assert.equal(f.store.notifies(ID, 'late'), false); }
    assert.deepEqual(f.acknowledgements, scenario === 'duplicate' ? [scenario] : []);
  });
});

test('receipt failure preserves original post-acceptance error and never retries duplicate acceptance', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID);
  let receipts = 0, starts = 0; const logs = [];
  f.gateway.log = value => logs.push(value);
  f.gateway.messenger.acknowledge = async () => { receipts++; throw new Error('receipt network failure'); };
  agent.start = async (_id, _input, accepted) => {
    starts++; accepted('exact', 'input-accepted'); accepted('exact', 'input-accepted');
    throw new Error('original subscription error');
  };
  await assert.rejects(f.gateway.dispatch('dm', 'task', { messageId: 'receipt-failure' }), error =>
    error.message === 'original subscription error' && error.status === 'unknown' && error.submitted === true);
  await f.gateway.idle();
  assert.equal(receipts, 1); assert.equal(starts, 1); assert.equal(logs.length, 1);
  assert.equal(f.store.runRecords()[0].turnId, 'exact');
});

test('delayed acceptance during pending start remains tracked with the original message identity', async t => {
  const f = fixture(t), agent = f.gateway.agents.get('codex'); f.store.bind('dm', ID);
  let accept, finish, finishReceipt;
  agent.start = (_id, _input, callback) => { accept = callback; return new Promise(resolve => { finish = resolve; }); };
  f.gateway.messenger.acknowledge = async id => { f.acknowledgements.push(id); await new Promise(resolve => { finishReceipt = resolve; }); };
  const submission = f.gateway.dispatch('dm', 'task', { messageId: 'original-message' });
  while (!accept) await new Promise(resolve => setImmediate(resolve));
  accept('delayed', 'input-accepted');
  while (!finishReceipt) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.acknowledgements, ['original-message']);
  assert.equal(f.gateway.submissions.size, 0);
  assert.equal(f.gateway.outputs.size, 1);
  finish({ id: 'delayed' }); finishReceipt(); await submission; await f.gateway.idle();
  assert.equal(f.gateway.outputs.size, 0);
});

test('queued direct input rejects native cwd drift without a persisted input record',async t=>{
 const f=fixture(t);f.store.bind('dm',ID);f.gateway.config.maxConcurrentRuns=1;
 const blocker=f.gateway.runs.create({source:'task',backend:'codex'});await f.gateway.runs.schedule(blocker,async()=>{}).done;
 await f.gateway.submitInput('dm','queued direct continuation');assert.equal(f.gateway.runs.queue.length,1);
 f.thread.cwd=join(f.dir,'moved');mkdirSync(f.thread.cwd);f.gateway.config.projects.moved=f.thread.cwd;
 f.gateway.runs.finish(blocker.id,'completed');
 for(let i=0;i<30&&!f.store.runRecords().some(r=>r.sessionId===ID&&r.state==='cancelled');i++)await new Promise(r=>setImmediate(r));
 assert.equal(f.calls.filter(c=>c.method==='turn/start').length,0);assert.ok(f.store.runRecords().some(r=>r.sessionId===ID&&r.state==='cancelled'));
});
test('steering an existing turn rejects a native cwd outside its frozen reservation',async t=>{
 const f=fixture(t);f.store.bind('dm',ID);await f.gateway.submitInput('dm','start');
 f.thread.cwd=join(f.dir,'moved');mkdirSync(f.thread.cwd);f.gateway.config.projects.moved=f.thread.cwd;
 await assert.rejects(f.gateway.submitInput('dm','steer'),/目录与预留工作区/);assert.equal(f.calls.filter(c=>c.method==='turn/steer').length,0);
});

test('a delayed Codex approval cannot survive disconnect when the new server reuses its ID', async t => {
  const { gateway, store, replies, rpc } = fixture(t);
  store.bind('dm', ID);
  store.setSyncAll(ID, true);
  const agent = gateway.agents.get('codex');
  const approval = { id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: ID, turnId: 't' } };
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const deliver = agent.interactionHandler;
  agent.interactionHandler = async request => { entered.resolve(); await gate.promise; return deliver(request); };
  const pending = agent.handleRequest(approval);
  await entered.promise;
  rpc.emit('disconnect');
  rpc.emit('reconnected');
  await gateway.idle();
  agent.interactionHandler = deliver;
  await agent.handleRequest({ ...approval });
  gate.resolve();
  await pending;
  assert.equal(gateway.pending.size, 1);
  await gateway.answer('dm', '/approve', [[...gateway.pending.keys()][0]]);
  assert.deepEqual(replies, [{ id: 1, result: { decision: 'accept' } }]);
});
