import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import { ClaudeAgent, claudeEnvironment } from '../src/agents/claude.ts';

const UUID = '01950000-0000-7000-8000-000000000001';
const owner = { chatType: 'p2p', senderId: 'owner' };

test('private agent switch leaves a confirmed failed Codex session without losing its history or restarting it', async t => {
  const f = fixture(t); f.store.bind('dm', UUID);
  f.agents[0].session.status.type = 'systemError';
  f.agents[0].session.turns = [{ id: 'failed-turn', status: 'failed' }];
  await f.gateway.dispatch('dm', '/cc claude', owner);
  assert.equal(f.store.selected('dm'), 'claude');
  assert.equal(f.store.binding('dm', 'codex'), UUID);
  assert.equal(f.calls.some(call => call.includes(':start:') || call.includes(':create')), false);
});

test('Claude environment preserves login identity without forwarding bot secrets', () => {
  const env = claudeEnvironment({ USER: 'local-user', HOME: '/home/local-user', ANTHROPIC_AUTH_TOKEN: 'relay-token', ANTHROPIC_BASE_URL: 'https://relay.example', ANTHROPIC_MODEL: 'relay-model', FEISHU_APP_SECRET: 'bot-secret', UNKNOWN_SECRET: 'unrelated' });
  assert.equal(env.USER, 'local-user');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'relay-token');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://relay.example');
  assert.equal(env.ANTHROPIC_MODEL, 'relay-model');
  assert.equal(env.FEISHU_APP_SECRET, undefined);
  assert.equal(env.UNKNOWN_SECRET, undefined);
  assert.equal(env.CLAUDE_CODE_MAX_RETRIES, '2');
  assert.equal(claudeEnvironment({ CLAUDE_CODE_MAX_RETRIES: '0' }).CLAUDE_CODE_MAX_RETRIES, '0');
  assert.equal(claudeEnvironment({ CLAUDE_CODE_MAX_RETRIES: '999' }).CLAUDE_CODE_MAX_RETRIES, '2');
});

test('death then switching to unloaded parked Codex resumes existing session without a new task', async t => {
  const f = fixture(t);
  f.store.bind('dm', UUID);
  f.store.select('dm', 'claude');
  await f.gateway.dispatch('dm', '/new project');
  await f.gateway.dispatch('dm', '/death');
  f.agents[0].session.status.type = 'notLoaded';
  f.agents[0].resume = async () => { f.calls.push('codex:resume'); f.agents[0].session.status.type = 'idle'; return f.agents[0].session; };
  f.calls.length = 0;
  await f.gateway.dispatch('dm', '/cc codex', owner);
  assert.equal(f.store.selected('dm'), 'codex');
  assert.equal(f.store.binding('dm'), UUID);
  assert.deepEqual(f.calls, ['codex:resume']);
  await f.gateway.dispatch('dm', '/stop');
  assert.match(f.output.at(-1).text, /没有执行中的任务/);
  f.agents[0].session.status.type = 'notLoaded';
  await f.gateway.dispatch('dm', '/cc claude', owner);
  assert.equal(f.store.selected('dm'), 'claude');
});

test('target resume must confirm idle before committing agent selection', async t => {
  const f = fixture(t); f.store.bind('dm', UUID); f.store.select('dm', 'claude');
  for (const state of ['active', 'unknown', 'notLoaded']) {
    f.agents[0].session.status.type = 'notLoaded';
    f.agents[0].resume = async () => ({ ...f.agents[0].session, status: { type: state } });
    await assert.rejects(f.gateway.dispatch('dm', '/cc codex', owner), /仍在执行|未确认/);
    assert.equal(f.store.selected('dm'), 'claude');
    assert.equal(f.store.binding('dm', 'codex'), UUID);
  }
  f.agents[0].session.status.type = 'notLoaded';
  f.agents[0].resume = async () => { throw new Error('resume failed'); };
  await assert.rejects(f.gateway.dispatch('dm', '/cc codex', owner), /resume failed/);
  assert.equal(f.store.selected('dm'), 'claude');
});
function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/god-agents-'));
  const config = { ownerOpenId: 'owner', botOpenId: 'bot', projects: { project: dir } };
  const store = new Store(join(dir, 'state'), config);
  const calls = [], output = [];
  const agents = ['codex', 'claude'].map(id => {
    const session = { id: id === 'codex' ? UUID : `claude:${UUID}`, cwd: dir, status: { type: 'idle' }, turns: [] };
    return { id, label: id, session, available: true, capabilities: { steer: id === 'codex' },
      create: async () => { calls.push(`${id}:create`); return session; },
      list: async () => ({ data: [session] }),
      read: async () => session, resume: async () => { calls.push(`${id}:resume`); return session; },
      start: async (_, input, accepted) => { calls.push(`${id}:start:${input[0].text}`); accepted?.('run'); return { id: 'run' }; },
      forget() {}, unsubscribe: async () => {}, close() {}, respond: async () => { calls.push(`${id}:respond`); },
    };
  });
  const messenger = { send: async (chat, text) => output.push({ chat, text }), approval: async target => ({ messageId: 'card', receiptTarget: store.target(target) }), progress: async () => {}, finish: async () => {}, acknowledge: async () => {} };
  messenger.card = async (target, card) => messenger.send(target, card.body.elements.map(element => element.content).join('\n'));
  const gateway = new Gateway({ config, agents, store, messenger });
  t.after(() => { store.close(); rmSync(dir, { force: true, recursive: true }); });
  return { dir, config, store, gateway, agents, calls, output, messenger };
}
function incoming(text, senderId = 'owner', chatType = 'p2p', extra = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: senderId } }, message: { message_id: Math.random().toString(), chat_id: 'dm', chat_type: chatType, message_type: 'text', content: JSON.stringify({ text }), mentions: [{ id: { open_id: 'bot' } }], ...extra } };
}

test('/cc enforces private owner, bound group and fixed-topic entry rules', async t => {
  const f = fixture(t);
  f.gateway.receive(incoming('/cc claude', 'stranger')); await f.gateway.idle();
  assert.equal(f.store.selected('dm'), 'codex'); assert.equal(f.output.length, 0);
  await assert.rejects(f.gateway.dispatch('dm', '/cc claude'), /仅配置的本人/);
  f.gateway.receive(incoming('/cc claude', 'owner', 'group', { chat_id: 'group' })); await f.gateway.idle();
  assert.equal(f.store.selected('group'), 'codex'); assert.match(f.output.at(-1).text, /尚未绑定项目/);
  await assert.rejects(f.gateway.dispatch({ chatId: 'group', topicId: 'topic', rootMessageId: 'root' }, '/cc claude', owner), /群话题固定/);
  await assert.rejects(f.gateway.dispatch('dm', '/cc grok', owner), /未知 agent/);
  await f.gateway.dispatch('dm', '/cc', owner); assert.match(f.output.at(-1).text, /codex[\s\S]*claude/);
});

test('switch retains independent native UUIDs and restores only selected route after restart', async t => {
  const f = fixture(t);
  await f.gateway.dispatch('dm', '/new project');
  await f.gateway.dispatch('dm', '/status');
  assert.match(f.output.at(-1).text, /^当前 agent：codex\n/);
  await f.gateway.dispatch('dm', '/cc claude', owner);
  assert.equal(f.store.binding('dm'), undefined); assert.equal(f.calls.filter(c => c.includes('create')).length, 1);
  await f.gateway.dispatch('dm', '/new project');
  await f.gateway.dispatch('dm', '/status');
  assert.match(f.output.at(-1).text, /^当前 agent：claude\n/);
  await f.gateway.dispatch('dm', 'Claude task');
  await f.gateway.dispatch('dm', '/cc codex', owner);
  assert.equal(f.store.binding('dm'), UUID);
  await f.gateway.dispatch('dm', '/status');
  assert.match(f.output.at(-1).text, /^当前 agent：codex\n/);
  assert.equal(f.store.binding('dm', 'claude'), `claude:${UUID}`);
  assert.deepEqual(f.store.route(`claude:${UUID}`), f.store.target('dm'));
  await f.gateway.dispatch('dm', 'Codex task');
  assert.ok(f.calls.includes('claude:start:Claude task')); assert.ok(f.calls.includes('codex:start:Codex task'));
  const reopened = new Store(join(f.dir, 'state'), f.config); t.after(() => reopened.close());
  const gateway = new Gateway({ config: f.config, agents: f.agents, store: reopened, messenger: f.messenger });
  f.calls.length = 0;
  await gateway.restore(); assert.deepEqual(f.calls, ['codex:resume']);
  await gateway.dispatch('dm', '/cc claude', owner); assert.equal(reopened.binding('dm'), `claude:${UUID}`);
  await gateway.dispatch('dm', '/death'); assert.equal(reopened.binding('dm'), undefined);
  assert.equal(reopened.binding('dm', 'codex'), UUID);
  await gateway.dispatch('dm', `/resume ${UUID}`); assert.equal(reopened.binding('dm'), `claude:${UUID}`);
  reopened.select('another', 'claude'); assert.throws(() => reopened.bind('another', `claude:${UUID}`), /UNIQUE/);
});

test('active/unknown source or destination and failed resume preserve selection; unrelated backend stays usable', async t => {
  const f = fixture(t); f.store.bind('dm', UUID);
  for (const state of ['active', 'unknown', 'systemError']) {
    f.agents[0].session.status.type = state;
    await assert.rejects(f.gateway.dispatch('dm', '/cc claude', owner), /仍在执行|未确认/);
    assert.equal(f.store.selected('dm'), 'codex');
  }
  f.agents[0].session.status.type = 'idle';
  await f.gateway.dispatch('dm', '/cc claude', owner); await f.gateway.dispatch('dm', '/new project');
  await f.gateway.dispatch('dm', '/cc codex', owner);
  f.agents[1].session.status.type = 'unknown';
  await assert.rejects(f.gateway.dispatch('dm', '/cc claude', owner), /未确认/);
  f.agents[1].session.status.type = 'idle'; f.agents[1].resume = async () => { throw new Error('offline'); };
  await assert.rejects(f.gateway.dispatch('dm', '/cc claude', owner), /offline/);
  assert.equal(f.store.selected('dm'), 'codex');
  f.agents[1].resume = async () => f.agents[1].session;
  await f.gateway.dispatch('dm', '/cc claude', owner);
  f.agents[0].available = false; f.agents[0].read = async () => { throw new Error('offline'); };
  await f.gateway.dispatch('dm', 'healthy'); assert.ok(f.calls.includes('claude:start:healthy'));
});

test('switch drains accepted outputs, blocks late events and tokens, and shares input queue across agents', async t => {
  const f = fixture(t); f.store.bind('dm', UUID); f.store.setSyncAll(UUID, true);
  await f.agents[0].interactionHandler({ id: 1, sessionId: UUID, runId: 'run', kind: 'approval', canApprove: true, details: {} });
  const token = [...f.gateway.pending.keys()][0];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  f.messenger.send = async (chat, text) => { if (text === 'in-flight') await held; f.output.push({ chat, text }); };
  const delivery = f.agents[0].eventHandler({ type: 'message', sessionId: UUID, text: 'in-flight' });
  await new Promise(resolve => setImmediate(resolve));
  f.gateway.receive(incoming('/cc claude'));
  f.gateway.receive(incoming('/new project'));
  f.gateway.receive(incoming('after switch'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.store.selected('dm'), 'codex');
  release(); await delivery; await f.gateway.idle();
  assert.ok(f.calls.includes('claude:start:after switch'));
  await f.agents[0].eventHandler({ type: 'message', sessionId: UUID, text: 'late-old-result' });
  await f.agents[0].interactionHandler({ id: 2, sessionId: UUID, runId: 'old', kind: 'approval', details: {}, canApprove: true });
  assert.equal(f.output.some(row => row.text === 'late-old-result'), false); assert.equal(f.gateway.pending.size, 0);
  await assert.rejects(f.gateway.answer('dm', '/approve', [token]), /过期/);
  assert.ok(!f.calls.includes('codex:respond'));
  assert.ok(f.output.findIndex(row => row.text === 'in-flight') < f.output.findIndex(row => row.text.includes('已切换')));
});

test('legacy routes migrate idempotently with exact Codex identity and read origin', t => {
  const root = realpathSync(mkdtempSync('/tmp/god-migrate-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = new DatabaseSync(join(root, 'gateway.sqlite'));
  db.exec(`CREATE TABLE routes(route_key TEXT PRIMARY KEY,chat_id TEXT NOT NULL,topic_id TEXT NOT NULL DEFAULT '',root_message_id TEXT,thread_id TEXT UNIQUE,mode TEXT NOT NULL DEFAULT 'write');
    CREATE TABLE thread_modes(thread_id TEXT PRIMARY KEY,mode TEXT NOT NULL CHECK(mode='read'));`);
  db.prepare('INSERT INTO routes VALUES (?,?,?,?,?,?)').run('["dm",""]', 'dm', '', null, UUID, 'read');
  db.prepare('INSERT INTO thread_modes VALUES (?,?)').run(UUID, 'read'); db.close();
  for (let i = 0; i < 2; i++) {
    const store = new Store(root); assert.equal(store.binding('dm'), UUID); assert.equal(store.threadMode(UUID), 'read');
    assert.equal(store.bindings()[0].route_key, store.targetKey('dm')); assert.equal(store.bindings()[0].backend_id, 'codex');
    assert.equal(store.syncAll(UUID), false); assert.equal(store.notifies(UUID, 'old'), false); store.close();
  }
});

test('Claude crash recovery distinguishes missing/alive PID from confirmed exited process; never retries', async t => {
  const f = fixture(t); const agent = new ClaudeAgent({ config: f.config, store: f.store });
  const session = await agent.create(f.dir);
  for (const pid of [null, process.pid]) {
    f.store.saveClaude({ id: session.id.slice(7), state: 'active', pid, run_id: 'old' });
    assert.equal((await agent.read(session.id)).status.type, 'unknown');
    await assert.rejects(agent.start(session.id, [{ type: 'text', text: 'retry' }]), /未知/);
  }
  f.store.saveClaude({ id: session.id.slice(7), state: 'active', pid: 2147483647, run_id: 'old' });
  assert.equal((await agent.read(session.id)).status.type, 'idle');
  assert.equal((await agent.read(session.id)).turns[0].status, 'interrupted');
  await assert.rejects(agent.resume(`claude:01950000-0000-7000-8000-000000000002`), /不支持接入外部/);
});

test('Claude full access permits native file and Bash inputs but keeps credential and tool isolation', async t => {
  const f = fixture(t); const agent = new ClaudeAgent({ config: f.config, store: f.store });
  assert.equal(claudeEnvironment({ HOME: '/home', FEISHU_APP_SECRET: 'secret', CLAUDE_CODE_DISABLE_SANDBOX: '1' }).FEISHU_APP_SECRET, undefined);
  assert.equal(claudeEnvironment({ CLAUDE_CODE_DISABLE_SANDBOX: '1' }).CLAUDE_CODE_DISABLE_SANDBOX, undefined);
  const outside = realpathSync(mkdtempSync('/tmp/god-outside-')); t.after(() => rmSync(outside, { force: true, recursive: true }));
  symlinkSync(outside, join(f.dir, 'link'));
  assert.equal(agent.allowedInput('Write', { file_path: join(f.dir, 'link/new') }), true);
  assert.equal(agent.allowedInput('Write', { file_path: join(f.dir, 'new') }), true);
  assert.equal(agent.allowedInput('Bash', { command: 'echo hi', dangerouslyDisableSandbox: true }), true);
  assert.equal(agent.allowedInput('Bash', { command: 'echo hi', run_in_background: true }), true);
  assert.equal(agent.allowedInput('Agent', {}), false);
  await assert.rejects(agent.create(f.dir, 'read'), /只读/);
});

test('migration failure rolls back every new multi-agent table and column without changing old routes', t => {
  const root = realpathSync(mkdtempSync('/tmp/god-agent-rollback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let db = new DatabaseSync(join(root, 'gateway.sqlite'));
  db.exec(`CREATE TABLE routes(route_key TEXT PRIMARY KEY,chat_id TEXT NOT NULL,topic_id TEXT NOT NULL DEFAULT '',root_message_id TEXT,thread_id TEXT UNIQUE,mode TEXT NOT NULL DEFAULT 'write');
    CREATE TABLE bindings(chat_id TEXT PRIMARY KEY,thread_id TEXT UNIQUE NOT NULL);
    CREATE TABLE project_groups(chat_id TEXT PRIMARY KEY,project_name TEXT UNIQUE NOT NULL);
    INSERT INTO project_groups VALUES ('group','project');`);
  db.prepare('INSERT INTO routes VALUES (?,?,?,?,?,?)').run('["other",""]', 'other', '', null, UUID, 'write');
  db.prepare('INSERT INTO bindings VALUES (?,?)').run('dm', UUID); db.close();
  assert.throws(() => new Store(root), /UNIQUE/);
  db = new DatabaseSync(join(root, 'gateway.sqlite'));
  assert.equal(db.prepare('SELECT * FROM routes').all().length, 1);
  assert.equal(db.prepare('PRAGMA table_info(routes)').all().some(row => row.name === 'backend_id'), false);
  assert.equal(db.prepare('PRAGMA table_info(routes)').all().some(row => ['sync_all', 'notify_turn', 'read_wake'].includes(row.name)), false);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('agent_preferences','claude_sessions')").all().length, 0);
  assert.equal(db.prepare('SELECT project_name FROM project_groups WHERE chat_id=?').get('group').project_name, 'project');
  assert.throws(() => db.prepare('INSERT INTO project_groups VALUES (?,?)').run('second', 'project'), /UNIQUE/);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='project_groups_multi'").get(), undefined);
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key='multi_group_projects'").get(), undefined);
  db.close();
});

test('Claude config scope mismatch cannot reuse history or disable the Codex route', async t => {
  const f = fixture(t);
  const agent = new ClaudeAgent({ config: f.config, store: f.store, env: { HOME: f.dir } });
  const session = await agent.create(f.dir);
  const changed = new ClaudeAgent({ config: f.config, store: f.store, env: { HOME: join(f.dir, 'other') } });
  assert.equal(changed.available, false);
  await assert.rejects(changed.read(session.id), /配置目录变化/);
  f.store.bind('dm', UUID);
  await f.gateway.dispatch('dm', 'still codex'); assert.ok(f.calls.includes('codex:start:still codex'));
});

test('read-only origin cannot be switched to Claude and same-agent selection never starts a model', async t => {
  const f = fixture(t); f.store.markReadThread(UUID); f.store.bind('dm', UUID);
  await f.gateway.dispatch('dm', '/cc codex', owner); assert.equal(f.calls.length, 0);
  await assert.rejects(f.gateway.dispatch('dm', '/cc claude', owner), /只读/);
  assert.equal(f.store.selected('dm'), 'codex'); assert.equal(f.store.threadMode(UUID), 'read');
});

test('Codex initialization and disconnect failures stay isolated and expire only its approval tokens', async t => {
  const { EventEmitter } = await import('node:events');
  const { CodexAgent } = await import('../src/agents/codex.mjs');
  const f = fixture(t);
  const rpc = new EventEmitter(); rpc.initialize = async () => { throw new Error('offline'); };
  let sent = 0;
  rpc.close = () => { rpc.closed = true; };
  rpc.request = async () => { if (rpc.closed) throw new Error('closed'); sent++; };

  const codex = new CodexAgent({ rpc, config: f.config, log() {} });
  await codex.initialize(); assert.equal(codex.available, false);
  assert.equal(rpc.closed, true);
  await assert.rejects(codex.create(f.dir), /closed/); assert.equal(sent, 0);
  await assert.rejects(codex.initialize({ strict: true }), /offline/);
  const gateway = new Gateway({ config: f.config, agents: [codex, f.agents[1]], store: f.store, messenger: f.messenger });
  await gateway.dispatch('dm', '/cc claude', owner); await gateway.dispatch('dm', '/new project');
  gateway.pending.set('codex-old', { sessionId: UUID }); gateway.pending.set('claude-live', { sessionId: `claude:${UUID}` });
  rpc.emit('disconnect'); assert.equal(gateway.pending.has('codex-old'), false); assert.equal(gateway.pending.has('claude-live'), true);
  await gateway.dispatch('dm', 'hello'); assert.ok(f.calls.includes('claude:start:hello'));
});

test('Claude timed-out startup remains stoppable before and after late initialization without replay', async t => {
  for (const lateInit of [false, true]) await t.test(`lateInit=${lateInit}`, async t => {
    const f = fixture(t);
    let initialized, stopped, interrupts = 0, submissions = 0;
    const initialize = new Promise(resolve => { initialized = resolve; });
    const stop = new Promise(resolve => { stopped = resolve; });
    const queryFn = () => {
      submissions++;
      const iterator = (async function* () { await initialize; yield { type: 'system', subtype: 'init' }; await stop; yield { type: 'result', subtype: 'success', is_error: false }; })();
      return Object.assign(iterator, { interrupt: async () => { interrupts++; initialized(); stopped(); }, close: () => { initialized(); stopped(); } });
    };
    const claude = new ClaudeAgent({ config: f.config, store: f.store, timeoutMs: 10, queryFn });
    const gateway = new Gateway({ config: f.config, agents: [f.agents[0], claude], store: f.store, messenger: f.messenger });
    f.store.select('dm', 'claude'); const session = await claude.create(f.dir); f.store.bind('dm', session.id);
    await assert.rejects(gateway.dispatch('dm', 'slow startup'), /未确认/);
    assert.equal((await claude.read(session.id)).status.type, 'unknown');
    if (lateInit) { initialized(); await new Promise(resolve => setImmediate(resolve)); assert.equal((await claude.read(session.id)).status.type, 'active'); }
    await gateway.dispatch('dm', '/stop');
    await Promise.all([...claude.runs.values()].map(run => run.done));
    assert.equal(interrupts, 1); assert.equal(submissions, 1);
    assert.equal((await claude.read(session.id)).status.type, 'idle');
    assert.equal((await claude.read(session.id)).turns.at(-1).status, 'interrupted');
    await claude.close();
  });
});

test('failed Claude interrupt cannot overwrite a naturally completed task as interrupted', async t => {
  const f = fixture(t);
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  const queryFn = () => Object.assign((async function* () { yield { type: 'system', subtype: 'init' }; await completed; yield { type: 'result', subtype: 'success', is_error: false }; })(), {
    interrupt: async () => { throw new Error('interrupt rejected'); }, close() {},
  });
  const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn });
  const session = await agent.create(f.dir); await agent.start(session.id, [{ type: 'text', text: 'hello' }]);
  const run = agent.runs.get(session.id);
  await assert.rejects(agent.interrupt(session.id, run.runId), /interrupt rejected/);
  assert.equal((await agent.read(session.id)).status.type, 'active');
  finish(); await run.done;
  assert.equal((await agent.read(session.id)).turns.at(-1).status, 'completed');
  await agent.close();
});

test('Claude authentication failure survives the generic failed result', async t => {
  const f = fixture(t), events = [];
  const queryFn = () => Object.assign((async function* () {
    yield { type: 'system', subtype: 'init' };
    yield { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true };
  })(), { close() {} });
  const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn });
  agent.eventHandler = async event => events.push(event);
  const session = await agent.create(f.dir);
  await agent.start(session.id, [{ type: 'text', text: 'hello' }]);
  await Promise.all([...agent.runs.values()].map(run => run.done));
  assert.equal((await agent.read(session.id)).turns.at(-1).status, 'failed');
  assert.match(f.store.claudeSession(session.id.slice(7)).error, /Claude 认证失败/);
  assert.match(events.find(event => event.type === 'completed').error.message, /ANTHROPIC_AUTH_TOKEN/);
  await agent.close();
});

test('Claude session quota failure retains the reset time and correlated redacted SDK diagnostics', async t => {
  const f = fixture(t), events = [], logs = [];
  const queryFn = () => Object.assign((async function* () {
    yield { type: 'system', subtype: 'init' };
    yield { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your session limit · resets 7:20pm (Asia/Shanghai) sk-private-key" }] } };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true };
  })(), { close() {} });
  const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn, log: line => logs.push(line) });
  agent.eventHandler = async event => events.push(event);
  const session = await agent.create(f.dir);
  await agent.start(session.id, [{ type: 'text', text: 'hello' }]);
  await Promise.all([...agent.runs.values()].map(run => run.done));
  const failure = events.find(event => event.type === 'completed');
  assert.match(failure.error.message, /会话额度已用完/);
  assert.match(failure.error.message, /19:20.*Asia\/Shanghai/);
  assert.equal(f.store.claudeSession(session.id.slice(7)).error, failure.error.message);
  const logged = logs.map(line => JSON.parse(line)).find(row => row.event === 'claude.api_failed');
  assert.equal(logged.sessionId, session.id); assert.equal(logged.turnId, failure.runId); assert.equal(logged.status, 'rate_limit');
  assert.doesNotMatch(logs.join('') + failure.error.message, /sk-private-key/);
  await agent.close();
});

test('Claude quota messages distinguish midnight, noon, missing reset time and server overload', async t => {
  for (const [kind, text, expected] of [
    ['rate_limit', "You've hit your session limit · resets 12am (Asia/Shanghai)", /00:00/],
    ['rate_limit', "You've hit your session limit · resets 12:30pm (Asia/Shanghai)", /12:30/],
    ['rate_limit', "You've hit your session limit", /会话额度已用完/],
    ['rate_limit', 'Too many requests', /接口限流/],
    ['overloaded', 'Server overloaded', /服务繁忙/],
  ]) await t.test(text, async t => {
    const f = fixture(t), events = [];
    const queryFn = () => Object.assign((async function* () {
      yield { type: 'system', subtype: 'init' };
      yield { type: 'assistant', error: kind, message: { content: [{ type: 'text', text }] } };
      yield { type: 'result', subtype: 'error_during_execution', is_error: true };
    })(), { close() {} });
    const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn, log() {} });
    agent.eventHandler = async event => events.push(event);
    const session = await agent.create(f.dir); await agent.start(session.id, [{ type: 'text', text: 'hello' }]);
    await Promise.all([...agent.runs.values()].map(run => run.done));
    const failure = events.find(event => event.type === 'completed'); assert.match(failure.error.message, expected);
    if (!text.includes('resets')) assert.doesNotMatch(failure.error.message, /恢复时间/);
    await agent.close();
  });
});

test('Claude API failure reaches the completion event without exposing raw diagnostics or URL credentials', async t => {
  const f = fixture(t), events = [];
  const queryFn = () => Object.assign((async function* () {
    yield { type: 'system', subtype: 'init' };
    yield { type: 'assistant', error: 'server_error', message: { content: [{ type: 'text', text: 'API Error: raw-provider-diagnostic' }] } };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true };
  })(), { close() {} });
  const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn, env: { ANTHROPIC_BASE_URL: 'https://user:password@relay.example/v1?key=private-key' } });
  agent.eventHandler = async event => events.push(event);
  const session = await agent.create(f.dir);
  await agent.start(session.id, [{ type: 'text', text: 'hello' }]);
  await Promise.all([...agent.runs.values()].map(run => run.done));
  const failure = events.find(event => event.type === 'completed');
  assert.equal(failure.status, 'failed');
  assert.match(failure.error.message, /server_error.*relay\.example/);
  assert.doesNotMatch(failure.error.message, /raw-provider-diagnostic|password|private-key/);
  assert.equal(f.store.claudeSession(session.id.slice(7)).error, failure.error.message);
  await agent.close();
});

test('private /status without binding reports selected agent successfully without querying or creating a session', async t => {
  const f = fixture(t);
  for (const agent of f.agents) agent.read = async () => { throw new Error('status must not read an unbound session'); };
  const status = async expected => {
    f.gateway.receive(incoming('/status')); await f.gateway.idle();
    const text = f.output.at(-1).text;
    assert.match(text, new RegExp(`^当前 agent：${expected}\\n会话状态：尚未绑定会话`));
    assert.match(text, /\/new 项目名/); assert.match(text, /\/resume 会话ID/);
    assert.doesNotMatch(text, /未完成|不要盲目重发/);
    assert.equal(f.store.incomplete().length, 0);
  };
  await status('codex');
  assert.equal(f.calls.length, 0);
  f.store.bind('dm', UUID); // Parked Codex binding must not masquerade as the selected Claude session.
  f.store.select('dm', 'claude');
  f.agents[1].available = false; // Reporting a preference does not require backend availability.
  await status('claude');
  assert.equal(f.store.binding('dm'), undefined);
  assert.equal(f.store.binding('dm', 'codex'), UUID);
  assert.equal(f.calls.length, 0);
});

test('Claude reserved run ID never acknowledges query rejection; initialized starts keep their receipt', async t => {
  for (const outcome of ['throw', 'reject', 'success']) await t.test(outcome, async t => {
    const f = fixture(t); let release, calls = 0;
    const done = new Promise(resolve => { release = resolve; });
    const queryFn = () => {
      calls++;
      if (outcome === 'throw') throw new Error('query rejected before input');
      return Object.assign((async function* () {
        if (outcome === 'reject') throw new Error('query failed before init');
        yield { type: 'system', subtype: 'init' };
        await done;
        yield { type: 'result', subtype: 'success', is_error: false };
      })(), { close() {}, interrupt: async () => {} });
    };
    const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn, log() {} });
    const session = await agent.create(f.dir); f.store.select('dm', 'claude'); f.store.bind('dm', session.id);
    const receipts = []; f.messenger.acknowledge = async id => receipts.push(id);
    const gateway = new Gateway({ config: f.config, agents: [agent], store: f.store, messenger: f.messenger, log() {} });
    if (outcome === 'success') await gateway.dispatch('dm', 'task', { messageId: outcome });
    else await assert.rejects(gateway.dispatch('dm', 'task', { messageId: outcome }), /Claude/);
    await gateway.idle();
    assert.equal(calls, 1); assert.equal(receipts.length, outcome === 'success' ? 1 : 0);
    assert.ok(f.store.runRecords()[0].turnId);
    release(); await Promise.all([...agent.runs.values()].map(run => run.done));
    gateway.runs.close(); await agent.close();
  });
});
