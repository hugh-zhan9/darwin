import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { AgyAgent } from '../src/agents/agy.mjs';
import {
  AGENT_BACKENDS, AGENT_IDS, GROUP_AGENT_IDS, INSPECT_AGENT_IDS, MANAGED_EXECUTION_AGENT_IDS,
  agentLabel, isAgentId, supportsGroupDefault, supportsInspect, usesManagedExecution, nativeSessionTurnId,
} from '../src/agents/registry.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-architecture-')));
  const config = { appId: 'architecture-test', ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: dir } };
  const store = new Store(dir, config);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, config, store };
}

test('agent registry exposes the backend IDs, labels, capabilities and native turns', t => {
  const { dir, store } = fixture(t);
  assert.deepEqual(AGENT_IDS, ['codex', 'claude', 'pi', 'agy']);
  assert.deepEqual(GROUP_AGENT_IDS, ['codex', 'pi']);
  assert.deepEqual(INSPECT_AGENT_IDS, ['codex', 'claude', 'agy']);
  assert.deepEqual(MANAGED_EXECUTION_AGENT_IDS, ['claude', 'pi', 'agy']);
  assert.ok([AGENT_BACKENDS, AGENT_IDS, GROUP_AGENT_IDS, INSPECT_AGENT_IDS, MANAGED_EXECUTION_AGENT_IDS].every(Object.isFrozen));
  for (const [id, label, groupDefault, inspect, readOnly, managedExecution] of [
    ['codex', 'Codex', true, true, true, false],
    ['claude', 'Claude', false, true, false, true],
    ['pi', 'pi', true, false, true, true],
    ['agy', 'AGY', false, true, false, true],
  ]) {
    const idPrefix = managedExecution ? `${id}:` : '';
    assert.deepEqual(AGENT_BACKENDS[id], { id, label, groupDefault, inspect, readOnly, managedExecution, idPrefix, sessionTable: managedExecution ? `${id}_sessions` : null });
    assert.deepEqual([agentLabel(id), isAgentId(id), supportsGroupDefault(id), supportsInspect(id), usesManagedExecution(id)], [label, true, groupDefault, inspect, managedExecution]);
    assert.equal(nativeSessionTurnId(store, id, `${idPrefix}native`), null);
  }
  for (const id of ['unknown', 'toString']) {
    assert.deepEqual([agentLabel(id), isAgentId(id), supportsGroupDefault(id), supportsInspect(id), usesManagedExecution(id)], ['Agent', false, false, false, false]);
    assert.equal(nativeSessionTurnId(store, id, 'native'), null);
  }
  store.saveClaude({ id: 'native', cwd: dir, run_id: 'claude-turn' });
  store.savePi({ id: 'native', cwd: dir, run_id: 'pi-turn' });
  store.saveAgy({ id: 'native', cwd: dir, run_id: 'agy-turn' });
  for (const id of MANAGED_EXECUTION_AGENT_IDS) assert.equal(nativeSessionTurnId(store, id, `${id}:native`), `${id}-turn`);
});

for (const scenario of ['failure before confirmation', 'mismatched confirmation', 'two-phase confirmation', 'legacy confirmation']) {
  test(`Gateway submission preserves ${scenario}`, async t => {
    const { dir, config, store } = fixture(t);
    const gateway = new Gateway({ config, store, agents: [], messenger: {}, log() {} });
    const id = '01950000-0000-7000-8000-000000000001', target = store.target('owner'), inputId = 'input';
    const publication = { target, cwd: dir, token: 'token' }, persisted = [];
    const material = t.mock.method(store, 'acceptSegmentMaterial');
    store.bind(target, id);
    gateway.inputs.claim({ messageId: inputId, senderId: 'owner', text: 'hello' }, target);
    store.updateInput(inputId, 0, { phase: 'submitting', submissionPhase: 'submitting' });
    const record = gateway.runs.create({ source: 'chat', sessionId: id, target, backend: 'codex', cwd: dir, project: 'p' });
    const submission = gateway.submitTurn(id, async accepted => {
      if (scenario === 'legacy confirmation') {
        accepted('turn');
        return;
      }
      accepted('turn', 'reserved');
      assert.equal(store.runRecord(record.id).turnId, 'turn');
      assert.notEqual(store.runRecord(record.id).nativeAcceptance, 'confirmed');
      assert.equal(store.notifies(id, 'turn'), true);
      assert.equal(store.input(inputId).submissionPhase, 'submitting');
      assert.equal(gateway.artifacts.get(JSON.stringify([id, 'turn'])).tokens.has('token'), true);
      assert.equal(gateway.submissions.has(id), true);
      assert.equal(material.mock.callCount(), 0);
      assert.deepEqual(persisted, []);
      if (scenario === 'failure before confirmation') throw new Error('handshake failed');
      accepted(scenario === 'mismatched confirmation' ? 'other' : 'turn', 'input-accepted');
      assert.equal(store.runRecord(record.id).nativeAcceptance, 'confirmed');
      assert.equal(gateway.submissions.has(id), false);
    }, publication, record, inputId, (...args) => persisted.push(args));

    if (scenario === 'failure before confirmation' || scenario === 'mismatched confirmation') {
      await assert.rejects(submission, error => {
        assert.match(error.message, scenario === 'failure before confirmation' ? /handshake failed/ : /原生轮次身份已变化/);
        assert.notEqual(error.submitted, true);
        assert.notEqual(error.nativeAccepted, true);
        return true;
      });
      assert.equal(store.runRecord(record.id).turnId, 'turn');
      assert.notEqual(store.runRecord(record.id).nativeAcceptance, 'confirmed');
      assert.equal(store.input(inputId).submissionPhase, 'submitting');
      assert.equal(material.mock.callCount(), 0);
      assert.deepEqual(persisted, []);
    } else {
      await submission;
      assert.equal(store.runRecord(record.id).turnId, 'turn');
      assert.equal(store.runRecord(record.id).nativeAcceptance, 'confirmed');
      assert.equal(store.input(inputId).submissionPhase, 'accepted');
      assert.equal(store.input(inputId).turnId, 'turn');
      assert.equal(store.notifies(id, 'turn'), true);
      assert.equal(material.mock.callCount(), 1);
      assert.deepEqual(persisted, [['turn', scenario === 'legacy confirmation' ? undefined : 'input-accepted']]);
    }
    assert.equal(gateway.submissions.has(id), false);
  });
}

test('AGY reserves before spawn and confirms only after writing session/prompt', async t => {
  const { dir, config, store } = fixture(t);
  const trace = [];
  let initializeFails = true;
  const agent = new AgyAgent({ config: { ...config, agyBin: process.execPath }, store, env: { HOME: dir }, log() {}, spawnFn() {
    trace.push('spawn');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin = new Writable({ write(data, _, done) {
      const { id, method } = JSON.parse(data);
      trace.push(method);
      const result = { 'session/new': { sessionId: 'native' }, 'session/prompt': { stopReason: 'end_turn' } }[method] ?? {};
      const reply = method === 'initialize' && initializeFails ? { error: { message: 'initialization failed' } } : { result };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id, ...reply }) + '\n'));
      done();
    } });
    child.stdin.on('finish', () => child.emit('close'));
    return child;
  } });
  const { id } = await agent.create(dir);
  const input = [{ type: 'text', text: 'hello' }], callback = (runId, phase) => trace.push([runId, phase]);
  let starting = agent.start(id, input, callback), settled = agent.runs.get(id).done;
  await assert.rejects(starting, /AGY 执行连接失败/);
  await settled;
  assert.deepEqual(trace, [[store.agySession(id.slice(4)).run_id, 'reserved'], 'spawn', 'initialize']);

  trace.length = 0;
  initializeFails = false;
  starting = agent.start(id, input, callback);
  settled = agent.runs.get(id).done;
  const { id: runId } = await starting;
  await settled;
  assert.deepEqual(trace, [[runId, 'reserved'], 'spawn', 'initialize', 'session/new', 'session/prompt', [runId, 'input-accepted'], 'session/close']);
});

test('workbench event pruning retains exactly the newest rows and keeps seq increasing', t => {
  const { store } = fixture(t);
  const insert = store.db.prepare('INSERT INTO wb_events (data) VALUES (?)');
  for (let i = 1; i <= 12; i++) insert.run(JSON.stringify({ i }));
  for (const keep of [0, -1, 1.5, Infinity, 13, 12]) assert.equal(store.pruneWorkbenchEvents(keep), 0);
  assert.equal(store.pruneWorkbenchEvents(5), 7);
  assert.deepEqual(store.db.prepare('SELECT seq FROM wb_events ORDER BY seq').all().map(row => row.seq), [8, 9, 10, 11, 12]);
  assert.equal(store.pruneWorkbenchEvents(5), 0);
  assert.equal(insert.run('{}').lastInsertRowid, 13);
});

test('local requirements are created on existing state and update by revision without changing scope', t => {
  const { dir, config, store } = fixture(t);
  const scope = db => db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value;
  const previousScope = scope(store.db);
  store.db.exec('DROP TABLE wb_local_requirements');
  const reopened = new Store(dir, config);
  try {
    assert.deepEqual(reopened.localRequirements(), []);
    assert.equal(reopened.localRequirement('local-1'), undefined);
    const first = reopened.saveLocalRequirement({ id: 'local-1', title: 'First draft' });
    assert.deepEqual(first, { id: 'local-1', title: 'First draft', revision: 0 });
    const next = reopened.saveLocalRequirement({ ...first, title: 'Updated' }, first.revision);
    assert.deepEqual(next, { id: 'local-1', title: 'Updated', revision: 1 });
    assert.throws(() => reopened.saveLocalRequirement(first, first.revision), /工作项状态已变化/);
    assert.deepEqual(reopened.localRequirement('local-1'), next);
    assert.deepEqual(reopened.localRequirements(), [next]);
    assert.equal(scope(reopened.db), previousScope);
  } finally { reopened.close(); }
});
