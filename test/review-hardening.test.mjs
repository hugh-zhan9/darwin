import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { once } from 'node:events';
import { PiAgent } from '../src/agents/pi.mjs';
import { PiRpc } from '../src/agents/pi-rpc.mjs';
import { agentError } from '../src/diagnostics.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

test('unknown workflow completion preserves the attempt, project ticket and execution slot', async t => {
  const f = workbenchFixture(t), { id } = await f.start();
  await f.finish(id);
  const design = await f.finish(id);
  await f.w.decide(id, { expectedRevision: design.revision, approveImplementation: true, note: '确认范围并开始开发', requestKey: randomUUID() });
  await f.w.idle();
  const d = f.w.row(id), a = f.w.db.get('attempt', d.activeAttemptId), ticket = d.projectTicket;
  assert.ok(ticket);
  await f.finish(d.id, { status: 'unknown' });
  assert.equal(f.w.db.get('attempt', a.id).state, 'unknown');
  assert.equal(f.w.db.get('attempt', a.id).active, true);
  const delivery = f.w.row(d.id), run = f.store.runRecord(a.runId);
  assert.equal(delivery.state, 'unknown');
  assert.equal(delivery.activeAttemptId, a.id);
  assert.deepEqual(delivery.projectTicket, ticket);
  assert.equal(run.state, 'unknown');
  assert.notEqual(run.executionEnded, true);
  assert.equal(f.gateway.runs.slots.has(run.id), true);
});

test('workflow recovery settles a terminal attempt with an already-ended unknown Run', async t => {
  const f = workbenchFixture(t), d = await f.start(), a = f.w.db.get('attempt', d.activeAttemptId);
  const finish = f.gateway.runs.finish.bind(f.gateway.runs);
  const crash = t.mock.method(f.gateway.runs, 'finish', (id, status) => {
    if (id === a.runId) throw new Error('crash after saving executionEnded');
    return finish(id, status);
  });
  await assert.rejects(f.finish(d.id), /crash after saving executionEnded/);
  crash.mock.restore();
  assert.equal(f.w.db.get('attempt', a.id).active, false);
  assert.equal(f.store.runRecord(a.runId).executionEnded, true);
  f.gateway.runs.slots.delete(a.runId);
  f.gateway.runs.recover();
  assert.equal(f.store.runRecord(a.runId).state, 'unknown');
  f.w.recover();
  assert.equal(f.store.runRecord(a.runId).state, 'completed');
});

test('active delivery lookup uses one indexed query and ignores inactive records', t => {
  const { w, store } = workbenchFixture(t);
  w.db.create('delivery', { sourceKey: 'same', active: false });
  const active = w.db.create('delivery', { sourceKey: 'same', active: true });
  const prepare = t.mock.method(store.db, 'prepare');
  assert.deepEqual(w.db.active('same'), active);
  assert.equal(prepare.mock.callCount(), 1);
  const [sql] = prepare.mock.calls[0].arguments;
  const plan = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all('same');
  assert.match(plan[0].detail, /SEARCH.*wb_active_source/);
  assert.equal(w.db.active('missing'), undefined);
});

test('SSE reconnect prefers Last-Event-ID and server shutdown clears the heartbeat', { timeout: 5000 }, async t => {
  const f = workbenchFixture(t), s = new WorkbenchServer({ gateway: f.gateway });
  await s.start();
  let closing;
  t.after(() => closing ??= s.close());
  s.sessions.set('event-session', { expiresAt: Date.now() + 5000 });
  const insert = f.store.db.prepare('INSERT INTO wb_events (data) VALUES (?)');
  const stale = insert.run('{"which":"stale"}').lastInsertRowid;
  const fresh = insert.run('{"which":"fresh"}').lastInsertRowid;
  const clear = t.mock.method(globalThis, 'clearInterval');
  const client = request(s.origin + '/api/events?after=0', { headers: { Cookie: 'god_workbench=event-session', 'Last-Event-ID': String(stale) } });
  const connected = once(client, 'response');
  client.end();
  try {
    const [res] = await connected;
    assert.equal(res.statusCode, 200);
    const received = Promise.withResolvers();
    let body = '';
    res.setEncoding('utf8').on('data', chunk => {
      body += chunk;
      if (body.includes(`id: ${fresh}\nevent: change\ndata: {"which":"fresh"}\n\n`)) received.resolve();
    });
    await received.promise;
    assert.doesNotMatch(body, /"stale"/);
    const [stream] = s.streams;
    assert.ok(stream.timer);
    await (closing = s.close());
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === stream.timer));
    assert.equal(s.streams.size, 0);
  } finally { client.destroy(); }
});

test('pi spawn ENOENT settles close and notifies exit on the error event', { timeout: 2000 }, async () => {
  let exits = 0;
  const rpc = new PiRpc(join(tmpdir(), randomUUID()), [], { exited: () => exits++ });
  const error = new Promise(resolve => rpc.child.once('error', error => resolve({ error, closed: rpc.closed })));
  await rpc.close();
  const result = await error;
  assert.equal(result.error.code, 'ENOENT');
  assert.equal(result.closed, true);
  assert.equal(exits, 1);
});

test('pi unknown terminal state survives worker exit', async t => {
  const f = workbenchFixture(t);
  let handlers;
  const agent = new PiAgent({ config: f.config, store: f.store, env: { HOME: f.dir }, rpcFactory: (args, callbacks) => {
    handlers = callbacks;
    const { sessionDir, id } = JSON.parse(args[1]);
    queueMicrotask(() => handlers.ipc({ type: 'god_ready', tools: ['project_query', 'flux_skill', 'flux'] }));
    return { child: { pid: 123 }, request: async () => ({ sessionId: id, sessionFile: join(sessionDir, id + '.jsonl'), isStreaming: false }) };
  } });
  const { id } = await agent.create(f.repo, 'read');
  const entry = await agent.client(id);
  entry.run = { id: 'uncertain-turn' };
  agent.complete(id, entry, 'unknown');
  assert.equal(f.store.piSession(id.slice(3)).state, 'unknown');
  handlers.exited();
  const row = f.store.piSession(id.slice(3));
  assert.equal(row.state, 'unknown');
  assert.equal(row.run_status, 'unknown');
  assert.equal(row.pid, null);
});

test('pi synchronous startup failure removes its client reservation and timer', async t => {
  const f = workbenchFixture(t), fault = new Error('spawn setup failed');
  const agent = new PiAgent({ config: f.config, store: f.store, env: { HOME: f.dir }, rpcFactory: () => { throw fault; } });
  const { id } = await agent.create(f.repo, 'read');
  const set = t.mock.method(globalThis, 'setTimeout'), clear = t.mock.method(globalThis, 'clearTimeout');
  await assert.rejects(agent.client(id), error => error === fault);
  assert.equal(agent.clients.has(id), false);
  const timer = set.mock.calls[0].result;
  assert.ok(timer && clear.mock.calls.some(call => call.arguments[0] === timer));
});

test('AGY authentication diagnostics use the AGY label', () => {
  assert.match(agentError(new Error('401 invalid_api_key'), 'agy'), /^AGY 认证失败/);
});

test('chat completion reconciles an unbound session without tracking a missing target', async t => {
  const { gateway, store } = workbenchFixture(t), id = randomUUID();
  assert.equal(store.route(id), undefined);
  const reconcile = t.mock.method(gateway.continuityOwners, 'reconcileHistorical', async () => {});
  gateway.continuity.completed({ sessionId: id });
  assert.deepEqual(reconcile.mock.calls.map(call => call.arguments), [[id]]);
  assert.equal(gateway.outputs.size, 0);
});

test('disconnect aborts only artifact publications owned by the disconnected backend', async t => {
  const { gateway } = workbenchFixture(t);
  const own = { id: 'claude:' + randomUUID(), controller: new AbortController() };
  const other = { id: randomUUID(), controller: new AbortController() };
  const ownKey = JSON.stringify([own.id, 'own-turn']), otherKey = JSON.stringify([other.id, 'other-turn']);
  gateway.artifacts.set(ownKey, own);
  gateway.artifacts.set(otherKey, other);
  await gateway.agents.get('claude').eventHandler({ type: 'disconnected' });
  assert.equal(own.controller.signal.aborted, true);
  assert.equal(gateway.artifacts.has(ownKey), false);
  assert.equal(other.controller.signal.aborted, false);
  assert.equal(gateway.artifacts.get(otherKey), other);
});
