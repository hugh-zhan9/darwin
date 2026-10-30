import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Gateway } from '../src/gateway.mjs';
import { join } from 'node:path';
import { SUMMARY_FIELDS, parseSummary } from '../src/handoffs.mjs';
import { managementFixture } from './fixtures/management.mjs';

const summary = { goal: '实现功能', progress: '实现已完成', changes: '修改了处理逻辑', verification: '单元测试通过；集成未验证', remaining: '请独立审查' };
async function prepare(f, { sourceBackend = 'codex', backend = 'claude', group = false, mode = 'write', global = false } = {}) {
  const source = await f.add(sourceBackend, 'p', mode);
  let target;
  if (group) target = f.bindTopic(source, 'group', mode);
  else { f.store.select('dm', sourceBackend); f.store.bind('dm', source.id); target = f.store.target('dm'); }
  const scope = group && !global ? { ...f.groupScope, target } : f.dmScope;
  await f.gateway.handoffs.setup(scope, source.id);
  await f.click('生成交接摘要', { agent: backend, task: '请审查改动' });
  const row = f.store.handoffRecords()[0]; assert.equal(row.state, 'preparing');
  return { source, target, scope, id: row.id };
}
async function ready(f, options) {
  const state = await prepare(f, options);
  await f.complete(state.source.id, JSON.stringify(summary));
  assert.equal(f.store.handoff(state.id).state, 'ready');
  return state;
}

for (const [sourceBackend, backend] of [['codex', 'claude'], ['claude', 'pi'], ['pi', 'codex']]) {
  test(`${sourceBackend} to ${backend}: preview is editable and starts exactly one independent target with explicit lineage`, async t => {
    const f = managementFixture(t), state = await ready(f, { sourceBackend, backend });
    assert.equal(f.calls.filter(call => call.method === 'create').length, 1);
    assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
    assert.equal(f.store.binding('dm'), state.source.id);
    await f.click('保存修改', { ...summary, changes: '用户修订后的改动', task: '只检查并发问题' });
    const draft = f.card(); const start = await f.click('开始交接', {}, draft); await f.gateway.receiveCard(start); await f.gateway.idle();
    const row = f.store.handoff(state.id);
    assert.equal(row.state, 'started'); assert.ok(row.targetId && row.targetId !== row.sourceId);
    assert.equal(f.store.binding('dm'), row.targetId); assert.equal(f.store.binding('dm', sourceBackend), state.source.id);
    assert.equal(f.calls.filter(call => call.method === 'create').length, 2);
    const starts = f.calls.filter(call => call.method === 'start'); assert.equal(starts.length, 2);
    assert.match(starts[1].input[0].text, /用户修订后的改动/); assert.match(starts[1].input[0].text, /只检查并发问题/);
    assert.equal(f.store.runRecord(row.summaryRunId).sessionId, row.sourceId);
    assert.equal(f.store.runRecord(row.targetRunId).sessionId, row.targetId); assert.equal(f.store.runRecord(row.targetRunId).handoffId, row.id);
    assert.equal(f.threads.get(row.targetId).cwd, f.threads.get(row.sourceId).cwd);
  });
}

test('global private controls of a group source preview privately but execute in a new same-group topic with original read mode', async t => {
  const f = managementFixture(t), state = await ready(f, { sourceBackend: 'codex', backend: 'pi', group: true, mode: 'read', global: true });
  assert.deepEqual(f.card().target, f.store.target('dm')); assert.match(JSON.stringify(f.card().card), /来源群 group/);
  assert.deepEqual(f.store.runRecord(f.store.handoff(state.id).summaryRunId).target, state.target);
  await f.click('开始交接'); const row = f.store.handoff(state.id);
  assert.equal(row.state, 'started'); assert.equal(row.targetTarget.chatId, 'group');
  assert.notEqual(row.targetTarget.topicId, state.target.topicId); assert.equal(f.store.mode(row.targetTarget), 'read');
  assert.equal(f.store.binding(state.target), state.source.id); assert.equal(f.store.binding(row.targetTarget), row.targetId);
  assert.deepEqual(f.store.runRecord(row.targetRunId).target, row.targetTarget);
  assert.equal(f.calls.filter(call => call.method === 'create').at(-1).mode, 'read');
});

test('private read handoff never selects a parked writable session and cannot target Claude', async t => {
  const f = managementFixture(t), parked = await f.add('pi'); f.store.select('dm', 'pi'); f.store.bind('dm', parked.id);
  const state = await ready(f, { sourceBackend: 'codex', backend: 'pi', mode: 'read' });
  await f.click('开始交接'); const row = f.store.handoff(state.id);
  assert.equal(row.state, 'started'); assert.equal(f.store.threadMode(row.targetId), 'read'); assert.notEqual(row.targetId, parked.id);
  assert.equal(f.threads.get(parked.id).turns.length, 0);
  assert.equal(f.store.binding('dm'), row.targetId);
  await f.complete(row.targetId, '只读任务完成');
  await f.gateway.handoffs.setup(f.dmScope, row.targetId);
  const setup = f.card(); assert.doesNotMatch(JSON.stringify(setup.card), /"value":"claude"/);
  await f.click('生成交接摘要', { agent: 'claude', task: 'write' }, setup);
  assert.equal(f.store.handoffRecords().length, 1);
});

test('cancelled drafts and stale edit forms do not create targets or overwrite newer user edits', async t => {
  const f = managementFixture(t), state = await ready(f); const old = f.card();
  await f.click('保存修改', { task: '最新任务' }, old);
  await f.click('开始交接', {}, old); assert.equal(f.store.handoff(state.id).state, 'ready');
  assert.equal(f.store.handoff(state.id).task, '最新任务');
  await f.gateway.handoffs.show(state.scope, state.id); const latest = f.card();
  await f.click('取消交接', {}, latest); await f.click('开始交接', {}, latest);
  assert.equal(f.store.handoff(state.id).state, 'cancelled'); assert.equal(f.calls.filter(c => c.method === 'create').length, 1);
});

test('source new turns, detach/rebind ABA and moved scopes invalidate old ready drafts', async t => {
  const f = managementFixture(t), state = await ready(f); let row = f.store.handoff(state.id);
  f.store.detach('dm'); f.store.bind('dm', state.source.id);
  await assert.rejects(f.gateway.handoffs.start(state.scope, row.id, row.revision, {}), /绑定/);
  const second = await ready(f); row = f.store.handoff(second.id);
  await f.input('new task'); await f.complete(second.source.id, 'new result');
  await assert.rejects(f.gateway.handoffs.start(second.scope, row.id, row.revision, {}), /预览后已变化/);
  const grouped = await ready(f, { sourceBackend: 'codex', backend: 'pi', group: true }); row = f.store.handoff(grouped.id);
  f.store.detach(grouped.target); f.store.select('dm', 'codex'); f.store.bind('dm', grouped.source.id);
  await assert.rejects(f.gateway.handoffs.show(grouped.scope, row.id), /管理范围/);
  assert.equal(f.calls.filter(c => c.method === 'create' && c.backend === 'pi').length, 0);
});

test('busy sources and parked bindings require explicit continuation and summary preparation excludes ordinary steering', async t => {
  const f = managementFixture(t), state = await prepare(f);
  await assert.rejects(f.input('unrelated instruction'), /生成交接摘要/);
  assert.equal(f.calls.filter(c => c.method === 'start').length, 1);
  await f.complete(state.source.id, JSON.stringify(summary));
  f.store.select('dm', 'pi');
  await assert.rejects(f.gateway.handoffs.setup(f.dmScope, state.source.id), /原入口/);
  f.store.select('dm', 'codex'); await f.input('busy');
  await assert.rejects(f.gateway.handoffs.setup(f.dmScope, state.source.id), /执行/);
});

test('malformed, oversized and interrupted summaries never become ready and late events cannot replace confirmed drafts', async t => {
  const f = managementFixture(t), state = await prepare(f);
  await f.complete(state.source.id, 'not JSON'); assert.equal(f.store.handoff(state.id).state, 'failed');
  const second = await prepare(f); await f.complete(second.source.id, JSON.stringify({ ...summary, changes: '中'.repeat(1001) }));
  assert.equal(f.store.handoff(second.id).state, 'failed');
  const stopped = await prepare(f); await f.complete(stopped.source.id, '', 'interrupted'); assert.equal(f.store.handoff(stopped.id).state, 'cancelled');
  const good = await ready(f), row = f.store.handoff(good.id), record = f.store.runRecord(row.summaryRunId);
  f.gateway.handoffs.message(record, { runId: row.summaryTurnId, text: 'late' });
  await f.gateway.handoffs.completed(record, { runId: row.summaryTurnId, status: 'failed' });
  assert.equal(f.store.handoff(good.id).state, 'ready'); assert.deepEqual(f.store.handoff(good.id).summary, summary);
  assert.equal(f.calls.filter(c => c.method === 'create').length, 4);
});

test('preparation queue cancellation settles its draft and target queue uses the confirmed edited input once', async t => {
  const f = managementFixture(t), blocker = await f.add(); const blockTarget = f.bindTopic(blocker, 'other');
  await f.input('block codex', blockTarget, { senderId: 'owner', chatType: 'group' });
  const state = await prepare(f), row = f.store.handoff(state.id);
  assert.equal(f.store.runRecord(row.summaryRunId).state, 'queued');
  f.gateway.runs.cancel(row.summaryRunId); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.store.handoff(row.id).state, 'cancelled'); assert.equal(f.calls.filter(c => c.method === 'start').length, 1);
});

test('known target failures and unknown creates retain identity and cannot be started twice', async t => {
  const f = managementFixture(t), state = await ready(f), agent = f.agents.find(a => a.id === 'claude'), create = agent.create;
  agent.create = async () => { const error = Error('uncertain'); error.uncertain = true; throw error; };
  const draft = f.card(); await f.click('开始交接', {}, draft); await f.click('开始交接', {}, draft);
  assert.equal(f.store.handoff(state.id).state, 'unknown'); assert.equal(f.store.handoff(state.id).targetId, undefined);
  agent.create = create;
  const second = await ready(f, { sourceBackend: 'pi', backend: 'claude' });
  const start = agent.start; agent.start = async () => { throw Error('submit failure'); };
  await f.click('开始交接'); const row = f.store.handoff(second.id);
  assert.equal(row.state, 'unknown'); assert.ok(row.targetId); assert.ok(row.targetRunId);
  assert.equal(f.store.binding('dm'), row.targetId);
  await assert.rejects(f.gateway.handoffs.start(second.scope, row.id, row.revision, {}), /已处理/);
  agent.start = start;
});

test('restart preserves ready drafts, marks incomplete effects unknown, loses old card tokens and reopens via records', async t => {
  const f = managementFixture(t), state = await ready(f);
  f.store.createHandoff({ id: 'unfinished', project: 'p', sourceId: state.source.id, sourceTarget: 'dm', previewTarget: 'dm', previewType: 'private', backend: 'pi', expiresAt: Date.now() + 100000 });
  const store = new Store(join(f.dir, 'state'), f.config), gateway = new Gateway({ config: f.config, store, agents: f.agents, messenger: f.messenger, log: () => {} });
  t.after(async () => { await gateway.close(); store.close(); });
  await gateway.restore(); assert.equal(store.handoff(state.id).state, 'ready'); assert.equal(store.handoff('unfinished').state, 'unknown');
  assert.equal(gateway.management.actions.size, 0);
  await gateway.handoffs.list(f.dmScope); assert.match(JSON.stringify(f.card().card), /打开交接/);
  await gateway.handoffs.show(f.dmScope, state.id); assert.match(JSON.stringify(f.card().card), /开始交接/);
  const previousCreates = f.calls.filter(c => c.method === 'create').length;
  assert.equal(previousCreates, 1);
});

test('ready draft survives preview delivery failure and expiry removes editable content without erasing lineage', async t => {
  const f = managementFixture(t), state = await prepare(f), send = f.messenger.card;
  f.messenger.card = async () => { throw Error('unknown delivery'); };
  await assert.rejects(f.complete(state.source.id, JSON.stringify(summary)), /unknown delivery/);
  assert.equal(f.store.handoff(state.id).state, 'ready');
  f.messenger.card = send; await f.gateway.handoffs.show(state.scope, state.id);
  assert.match(JSON.stringify(f.card().card), /开始交接/);
  f.gateway.handoffs.now = () => Date.now() + 8 * 86400000;
  await f.gateway.handoffs.show(state.scope, state.id); const row = f.store.handoff(state.id);
  assert.equal(row.state, 'expired'); assert.equal(row.summary, null); assert.equal(row.task, null); assert.equal(row.sourceId, state.source.id);
  assert.doesNotMatch(JSON.stringify(f.card().card), /开始交接/);
});

test('five summary fields honor real 1000-character input limits and preserve explicit verification uncertainty', () => {
  assert.deepEqual(parseSummary('```json\n' + JSON.stringify(summary) + '\n```'), summary);
  assert.equal(SUMMARY_FIELDS.length, 5);
  assert.match(parseSummary(JSON.stringify(summary)).verification, /集成未验证/);
  assert.throws(() => parseSummary(JSON.stringify({ ...summary, goal: '' })), /非空/);
  assert.throws(() => parseSummary(JSON.stringify({ ...summary, goal: '😀'.repeat(1001) })), /1000/);
});

test('a new group handoff target reserves its first input and never steers into a competing question', async t => {
  const f = managementFixture(t), state = await ready(f, { group: true, mode: 'read', backend: 'pi' });
  const check = f.gateway.handoffs.checkStart.bind(f.gateway.handoffs); let competingError;
  f.gateway.handoffs.checkStart = async (scope, row, requireCurrent) => {
    if (requireCurrent === false) {
      try { await f.input('competing question', row.targetTarget, { senderId: 'owner', chatType: 'group' }); }
      catch (error) { competingError = error; }
    }
    return check(scope, row, requireCurrent);
  };
  await f.click('开始交接'); const row = f.store.handoff(state.id);
  assert.ok(competingError, 'ordinary input must not take the reserved target');
  assert.equal(row.state, 'started'); assert.ok(row.targetRunId);
  assert.equal(f.calls.filter(call => call.method === 'steer').length, 0);
  assert.equal(f.calls.filter(call => call.method === 'start' && call.id === row.targetId).length, 1);
});

test('an external source turn racing summary submission is rejected, never steered or left preparing without a run', async t => {
  const f = managementFixture(t), source = await f.add(); f.store.bind('dm', source.id);
  const submit = f.gateway.submitInput.bind(f.gateway);
  f.gateway.submitInput = async (target, text, context) => {
    if (context?.purpose === 'handoff-summary') { source.status.type = 'active'; source.turns.push({ id: 'external', status: 'inProgress', items: [] }); }
    return submit(target, text, context);
  };
  await f.gateway.handoffs.setup(f.dmScope, source.id); await f.click('生成交接摘要', { agent: 'pi', task: 'next' });
  assert.equal(f.calls.filter(call => call.method === 'steer').length, 0);
  assert.notEqual(f.store.handoffRecords()[0].state, 'preparing');
  assert.equal(source.turns.length, 1);
});

test('native idle reconciliation closes a preparing draft even when completion arrives after switching away', async t => {
  const f = managementFixture(t), state = await prepare(f), row = f.store.handoff(state.id), source = state.source;
  const turn = source.turns.at(-1), agent = f.gateway.agentFor(source.id);
  await agent.eventHandler({ type: 'message', sessionId: source.id, runId: turn.id, text: JSON.stringify(summary) });
  source.status.type = 'idle'; turn.status = 'completed';
  await f.input('/cc pi');
  await agent.eventHandler({ type: 'completed', sessionId: source.id, runId: turn.id, status: 'completed' });
  await f.input('/cc codex');
  assert.notEqual(f.store.handoff(row.id).state, 'preparing');
  await f.input('next legitimate task');
  assert.equal(f.calls.filter(call => call.method === 'start').length, 2);
});

test('unknown native completion releases the preparation guard without manufacturing a successful draft or another model call', async t => {
  const f = managementFixture(t), state = await prepare(f), row = f.store.handoff(state.id);
  state.source.status.type = 'idle'; state.source.turns.at(-1).status = 'completed';
  const read = f.gateway.agentFor(state.source.id).read;
  f.gateway.agentFor(state.source.id).read = async id => ({ ...await read(id), turns: undefined });
  await f.gateway.read(state.source.id, false);
  assert.equal(f.store.handoff(row.id).state, 'unknown');
  assert.equal(f.gateway.handoffs.preparing(state.source.id), undefined);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});
