import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { managementFixture } from './fixtures/management.mjs';
import { reviewResult } from '../src/collaborations.mjs';

test('collaboration failure preserves an actionable redacted cause in the panel, run and correlated log', async t => {
  const f = await fixture(t), run = f.run(), logs = [];
  f.gateway.log = line => logs.push(line);
  await f.agents[0].eventHandler({ type: 'completed', sessionId: run.sessionId, runId: run.turnId, status: 'failed', error: { message: '401 Unauthorized invalid_api_key sk-test-private-value request id: req_fixture' } });
  await f.gateway.idle();
  assert.equal(f.row().state, 'paused');
  assert.match(f.row().error, /Codex.*独立分析/);
  assert.match(f.row().error, /认证失败/);
  assert.match(f.row().error, /重新讨论/);
  assert.match(JSON.stringify(f.card().card), /认证失败/);
  assert.match(f.gateway.runs.describe(run.id), /认证失败/);
  const line = logs.map(line => JSON.parse(line)).find(line => line.event === 'collaboration.run_failed');
  assert.ok(line); assert.equal(line.collaborationId, f.id); assert.equal(line.runId, run.id); assert.equal(line.turnId, run.turnId);
  assert.match(line.error, /req_fixture/); assert.ok(line.time);
  assert.doesNotMatch(JSON.stringify([f.row(), f.store.runRecord(run.id), logs]), /sk-test-private-value/);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});

test('refresh recovers a discarded legacy failure only for the exact unchanged failed run', async t => {
  for (const changed of [false, true]) await t.test(`changed=${changed}`, async t => {
    const f = await fixture(t), run = f.run();
    await f.finish('', 'failed');
    f.gateway.collaborations.change(f.id, { error: '阶段结束：failed，未自动继续。' });
    const thread = f.threads.get(run.sessionId);
    thread.turns.at(-1).error = { message: '401 invalid_api_key sk-old-key' };
    if (changed) thread.turns.at(-1).id = 'another-turn';
    const count = f.calls.filter(call => call.method === 'start').length;
    await f.gateway.collaborations.reconcile(f.id); await f.gateway.idle();
    if (changed) assert.equal(f.row().error, '阶段结束：failed，未自动继续。');
    else { assert.match(f.row().error, /认证失败/); assert.match(f.store.runRecord(run.id).error, /认证失败/); }
    assert.equal(f.calls.filter(call => call.method === 'start').length, count);
    assert.doesNotMatch(JSON.stringify(f.row()), /sk-old-key/);
  });
});

test('collaboration refresh cannot relock a failed private session through synthetic unknown observations', async t => {
  for (const preexisting of [false, true]) await t.test(`preexisting=${preexisting}`, async t => {
    const f = await fixture(t); await f.gateway.collaborations.pause(f.id); await f.gateway.idle();
    const thread = await f.add('codex'); f.store.bind('dm', thread.id);
    thread.status.type = 'systemError'; thread.turns = [{ id: 'native-failed', status: 'failed' }];
    if (preexisting) f.gateway.runs.create({ source: 'chat', backend: 'codex', project: 'p', external: true, observation: true, sessionId: thread.id, state: 'unknown', target: 'dm' });
    await f.gateway.collaborations.reconcile(f.id);
    await f.input('/death');
    assert.equal(f.store.binding('dm'), undefined);
    assert.equal(f.store.runRecords().some(run => run.sessionId === thread.id && !run.executionEnded && run.state === 'unknown'), false);
  });
});

async function fixture(t, group = false) {
  const f = managementFixture(t);
  // A separate project avoids including the test Store's live SQLite files in the version.
  const project = join(f.dir, 'source'); mkdirSync(project); f.config.projects.p = realpathSync(project);
  const scope = group ? f.groupScope : f.dmScope;
  if (group) f.store.bindGroup(scope.chatId, 'p');
  const row = await f.gateway.collaborations.create(scope, 'p', 'Implement feature and verify it.');
  await f.gateway.idle();
  return { ...f, id: row.id, project, row: () => f.store.collaboration(row.id),
    run: () => f.store.runRecord(f.store.collaboration(row.id).activeRunId),
    async finish(value = 'analysis and proposed plan', status = 'completed') { const run = f.store.runRecord(f.store.collaboration(row.id).activeRunId); await f.complete(run.sessionId, value, status); await f.gateway.idle(); },
    async plan() { for (let i = 0; i < 5; i++) await this.finish(`stage ${i} proposed plan`); },
  };
}
test('collaboration: independent discussion, explicit approval, single writer, exact-version review and inline panel', async t => {
  const f = await fixture(t);
  assert.equal(f.row().state, 'discussing');
  assert.equal(f.calls.filter(call => call.method === 'create').every(call => call.mode === 'inspect'), true);
  const first = f.calls.find(call => call.method === 'start');
  await f.finish('FIRST_CODEX_OPINION');
  const second = f.calls.findLast(call => call.method === 'start');
  assert.notEqual(first.id, second.id); assert.doesNotMatch(second.input[0].text, /FIRST_CODEX_OPINION/);
  await f.finish('FIRST_CLAUDE_OPINION');
  const exchange = f.calls.findLast(call => call.method === 'start');
  assert.match(exchange.input[0].text, /FIRST_CODEX_OPINION/); assert.match(exchange.input[0].text, /FIRST_CLAUDE_OPINION/);
  for (let i = 0; i < 3; i++) await f.finish(`proposal ${i}`);
  assert.equal(f.row().state, 'awaiting_plan');
  assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, 0);
  const panelId = f.row().panelMessageId;
  await f.click('确认方案并开始', { executor: 'codex', plan: 'EDITED_PLAN' });
  assert.equal(f.row().state, 'executing');
  assert.match(f.calls.findLast(call => call.method === 'start').input[0].text, /EDITED_PLAN/);
  writeFileSync(join(f.project, 'feature.js'), 'export const feature = true;\n');
  await f.finish('Implemented feature. Ran npm test: passed.');
  assert.equal(f.row().state, 'reviewing');
  const review = f.calls.findLast(call => call.method === 'start');
  assert.match(review.id, /^claude:/); assert.match(review.input[0].text, /feature.js/); assert.match(review.input[0].text, /EDITED_PLAN/);
  await f.finish(JSON.stringify({ snapshotId: f.row().reviewSnapshot.id, verdict: 'pass', summary: 'evidence reviewed', findings: [] }));
  assert.equal(f.row().state, 'completed'); assert.equal(f.row().projectTicket, null);
  assert.equal(f.row().panelMessageId, panelId);
  assert.equal(f.output.filter(item => item.card?.header?.title?.content === '协作状态').length, 1);
  assert.ok(f.updates.length > 5);
  writeFileSync(join(f.project, 'feature.js'), 'changed after review');
  await f.gateway.collaborations.reconcile(f.id);
  assert.equal(f.row().state, 'paused'); assert.equal(f.row().review, null);
});
test('Claude may execute while Codex independently reviews; repair is bounded and exact previous findings reach writer', async t => {
  const f = await fixture(t, true); await f.plan();
  await f.gateway.collaborations.approve(f.groupScope, f.id, f.row().revision, 'claude'); await f.gateway.idle();
  assert.match(f.run().sessionId, /^claude:/);
  for (let i = 0; i < 4; i++) {
    await f.finish(`verification ${i}`);
    assert.equal(f.run().backend, 'codex');
    await f.finish(JSON.stringify({ snapshotId: f.row().reviewSnapshot.id, verdict: 'changes', summary: 'change needed', findings: [{ path: 'feature.js', line: 1, impact: 'wrong output', evidence: 'requirement expects true' }] }));
    if (i < 3) { assert.equal(f.row().state, 'executing'); assert.match(f.calls.findLast(call => call.method === 'start').input[0].text, /requirement expects true/); }
  }
  assert.equal(f.row().state, 'paused'); assert.equal(f.row().repairCount, 3); assert.equal(f.row().projectTicket, null);
});
test('review rejects wrong version, missing evidence and changes during review', async t => {
  assert.throws(() => reviewResult('{}', 'version'));
  assert.throws(() => reviewResult(JSON.stringify({ snapshotId: 'old', verdict: 'pass', summary: 'ok', findings: [] }), 'new'));
  assert.throws(() => reviewResult(JSON.stringify({ snapshotId: 'v', verdict: 'changes', summary: 'issues', findings: [] }), 'v'));
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  await f.finish('verification complete');
  const snapshot = f.row().reviewSnapshot.id;
  writeFileSync(join(f.project, 'extra.js'), 'external change');
  await f.finish(JSON.stringify({ snapshotId: snapshot, verdict: 'pass', summary: 'ok', findings: [] }));
  assert.equal(f.row().state, 'paused'); assert.match(f.row().error, /变化/);
});
test('owner-only topic routing, message identity, stale cards and ordinary member takeover', async t => {
  const f = await fixture(t, true); await f.plan();
  const panel = structuredClone(f.card());
  const memberId = f.store.collaborationMembers(f.id)[0].session_id;
  assert.throws(() => f.store.bind('dm', memberId), /协作/);
  await assert.rejects(f.gateway.resume(memberId), /协作/);
  assert.equal(f.gateway.management.sessions.allowed(f.dmScope, memberId), false);
  const message = sender => ({ sender: { sender_id: { open_id: sender }, sender_type: 'user' }, message: { message_id: `m-${sender}`, chat_id: 'group', chat_type: 'group', thread_id: f.row().target.topicId, root_id: f.row().target.rootMessageId, message_type: 'text', content: JSON.stringify({ text: 'new requirement' }) } });
  f.gateway.receive(message('intruder')); await f.gateway.idle(); assert.equal(f.row().requirementRevision, 1);
  f.gateway.receive(message('owner')); await f.gateway.idle(); assert.equal(f.row().requirementRevision, 2); assert.equal(f.row().state, 'paused');
  await f.click('确认方案并开始', { executor: 'codex', plan: 'stale plan' }, panel);
  assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, 0);
  assert.throws(() => f.gateway.collaborations.check({ type: 'group', chatId: 'other' }, f.id), /范围/);
});
test('pause stops exact active turn, prevents stale completion and allows a specific read-only answer', async t => {
  const f = await fixture(t), originalRun = f.run();
  await f.gateway.collaborations.pause(f.id); await f.gateway.idle();
  assert.equal(f.row().state, 'paused');
  assert.equal(f.calls.findLast(call => call.method === 'interruptAndWait').turnId, originalRun.turnId);
  await f.agents[0].eventHandler({ type: 'completed', sessionId: originalRun.sessionId, runId: originalRun.turnId, status: 'completed' });
  assert.equal(f.row().cursor, 0);
  await f.gateway.collaborations.ask(f.id, 'claude', 'explain tradeoffs'); await f.gateway.idle();
  assert.equal(f.run().access, 'inspect'); await f.finish('answer'); assert.equal(f.row().state, 'paused');
});
test('restart never replays an uncertain execution and keeps its project reservation', async t => {
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  const count = f.calls.filter(call => call.method === 'start').length;
  f.gateway.runs.recover(); f.gateway.collaborations.recover();
  assert.equal(f.row().state, 'unknown'); assert.ok(f.row().projectTicket);
  await assert.rejects(f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'claude'), /空闲/);
  assert.equal(f.calls.filter(call => call.method === 'start').length, count);
});

test('viewing the full long plan keeps the original confirm and pause controls usable', async t => {
  const f = await fixture(t); await f.plan();
  const longPlan = '完整方案步骤。'.repeat(180);
  await f.gateway.collaborations.command(f.row().target, '/collab plan ' + longPlan, f.owner);
  await f.gateway.idle(); const panel = f.card();
  await f.click('完整需求与方案', {}, panel);
  assert.ok(f.output.some(item => item.text?.includes(longPlan)));
  await f.click('确认方案并开始', { executor: 'codex' }, panel);
  assert.equal(f.row().state, 'executing'); assert.equal(f.row().plan, longPlan);
});
test('starting ordinary turn cannot be released by an idle snapshot while its submission is still in flight', async t => {
  const f = await fixture(t); await f.plan();
  const normal = await f.add('codex'); f.store.bind('ordinary', normal.id);
  const agent = f.agents[0], read = agent.read; let reads = 0, release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), reached = new Promise(resolve => { entered = resolve; });
  agent.read = async (id, ...args) => { if (id === normal.id && ++reads === 2) { entered(); await waiting; } return read(id, ...args); };
  const submission = f.gateway.submitInput('ordinary', 'ordinary write'); await reached;
  const original = f.store.runRecords().find(run => run.sessionId === normal.id);
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'claude');
  assert.equal(f.row().state, 'waiting_project');
  assert.notEqual(f.store.runRecord(original.id).executionEnded, true);
  assert.equal(f.run().state, 'queued');
  release(); await submission; await f.gateway.idle();
  assert.equal(f.row().state, 'waiting_project');
  await f.complete(normal.id, 'ordinary completed'); await f.gateway.idle();
  assert.equal(f.row().state, 'executing');
  // Any observed native turn belongs to a separate source and cannot receive a steer under the reservation.
  normal.status.type = 'active'; normal.turns.push({ id: 'external-new-turn', status: 'inProgress', items: [] });
  await assert.rejects(f.gateway.submitInput('ordinary', 'steer outsider'), /项目由协作占用/);
});
test('stale cancellation of a completed child never stops its successor', async t => {
  const f = await fixture(t), old = f.run();
  await f.finish(); const next = f.run(), count = f.calls.filter(call => call.method === 'interruptAndWait').length;
  await assert.rejects(f.gateway.management.handle({ scope: f.dmScope, operation: 'cancelRun', data: { id: old.id } }, {}), /所选阶段/);
  assert.equal(f.run().id, next.id); assert.equal(f.row().state, 'discussing');
  assert.equal(f.calls.filter(call => call.method === 'interruptAndWait').length, count);
});
test('pause during member creation saves the late identity without starting it', async t => {
  const f = await fixture(t); await f.gateway.collaborations.pause(f.id);
  let release, reached; const ready = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const create = f.agents[0].create;
  f.agents[0].create = async (...args) => { reached(); await gate; return create(...args); };
  const count = f.calls.filter(call => call.method === 'start').length;
  await f.gateway.collaborations.restart(f.id); await ready;
  await f.gateway.collaborations.pause(f.id);
  assert.equal(f.row().state, 'pausing');
  release(); await f.gateway.idle();
  assert.equal(f.row().state, 'paused'); assert.equal(f.calls.filter(call => call.method === 'start').length, count);
  assert.equal(f.store.collaborationMembers(f.id).length, 2);
});
test('pause while submit awaits a native ID retains ownership and interrupts the late exact turn', async t => {
  const f = await fixture(t); await f.plan();
  let release, reached; const ready = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const start = f.agents[0].start;
  f.agents[0].start = async (...args) => { reached(); await gate; return start(...args); };
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await ready;
  await f.gateway.collaborations.pause(f.id);
  assert.ok(f.row().projectTicket); assert.equal(f.row().state, 'pausing');
  release(); await f.gateway.idle();
  assert.equal(f.row().state, 'paused'); assert.equal(f.row().projectTicket, null);
  const run = f.store.runRecords().find(run => run.collaborationId === f.id && run.stage === 'execute');
  assert.equal(f.calls.findLast(call => call.method === 'interruptAndWait').turnId, run.turnId);
  assert.equal(f.store.runRecords().filter(run => run.collaborationId === f.id && run.stage === 'review').length, 0);
});
test('failed stop retains project reservation until native query confirms it ended; no automatic replay', async t => {
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  const run = f.run(); f.agents[0].interruptAndWait = async () => { throw Error('stop unconfirmed'); };
  await f.gateway.collaborations.pause(f.id); await f.gateway.idle();
  assert.equal(f.row().state, 'unknown'); assert.ok(f.row().projectTicket);
  const count = f.calls.filter(call => call.method === 'start').length;
  const session = f.threads.get(run.sessionId); session.status.type = 'idle'; session.turns.at(-1).status = 'interrupted';
  await f.gateway.collaborations.reconcile(f.id); await f.gateway.idle();
  assert.equal(f.row().state, 'paused'); assert.equal(f.row().projectTicket, null);
  assert.equal(f.calls.filter(call => call.method === 'start').length, count);
});
test('empty and malformed review outputs pause visibly; repeated completion cannot run another phase', async t => {
  const f = await fixture(t), run = f.run();
  await f.finish(''); assert.equal(f.row().state, 'paused'); assert.match(f.row().error, /空回复/);
  const count = f.calls.filter(call => call.method === 'start').length;
  await f.agents[0].eventHandler({ type: 'completed', sessionId: run.sessionId, runId: run.turnId, status: 'completed' });
  assert.equal(f.calls.filter(call => call.method === 'start').length, count);
  await f.gateway.collaborations.restart(f.id); await f.gateway.idle(); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle(); await f.finish('tests done');
  await f.finish('I approve this change.'); assert.equal(f.row().state, 'paused'); assert.match(f.row().error, /JSON/);
});
test('private topic input is isolated from the ordinary private binding and owner question answers retain exact turn', async t => {
  const f = await fixture(t); await f.plan();
  const normal = await f.add('codex'); f.store.bind('dm', normal.id);
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'claude'); await f.gateway.idle();
  const run = f.run(), actor = f.agents[1], replies = [];
  actor.respond = async (...args) => replies.push(args);
  await actor.interactionHandler({ id: 'question-id', sessionId: run.sessionId, runId: run.turnId, kind: 'question', details: { question: 'A?' }, questions: [{ id: 'q', question: 'A?' }], canApprove: false });
  const token = [...f.gateway.pending.keys()][0];
  await f.gateway.collaborations.command(f.row().target, `/answer ${token} {"q":["yes"]}`, f.owner);
  assert.equal(replies[0][0], 'question-id');
  assert.equal(f.store.binding('dm'), normal.id); assert.equal(f.threads.get(normal.id).turns.length, 0);
});

test('disconnect records unknown, blocks other writers and query cannot clear an unconfirmed native turn', async t => {
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  const run = f.run(); await f.agents[0].eventHandler({ type: 'disconnected' }); await f.gateway.idle();
  assert.equal(f.row().state, 'unknown'); assert.ok(f.row().projectTicket);
  f.store.updateRun(run.id, { turnId: null }); f.threads.get(run.sessionId).status.type = 'idle';
  await f.gateway.collaborations.reconcile(f.id);
  assert.equal(f.row().state, 'unknown'); assert.ok(f.row().projectTicket);
});
test('resolved writer question removes only that pending request and retains file publication', async t => {
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  const run = f.run(), key = JSON.stringify([run.sessionId, run.turnId]);
  assert.ok(f.gateway.artifacts.has(key));
  f.gateway.pending.set('pending-token', { id: 'resolved-id', sessionId: run.sessionId, runId: run.turnId });
  await f.agents[0].eventHandler({ type: 'requestResolved', sessionId: run.sessionId, requestId: 'resolved-id' });
  assert.equal(f.gateway.pending.has('pending-token'), false); assert.ok(f.gateway.artifacts.has(key));
});
test('status card update failure does not create a replacement and later explicit refresh keeps its ID', async t => {
  const f = await fixture(t); await f.plan();
  const id = f.row().panelMessageId, created = f.output.length, update = f.messenger.updateCard;
  f.messenger.updateCard = async () => { throw Error('PATCH failed'); };
  await f.gateway.collaborations.panel(f.id); assert.equal(f.output.length, created); assert.equal(f.row().panelMessageId, id);
  f.messenger.updateCard = update; await f.gateway.collaborations.panel(f.id); assert.equal(f.row().panelMessageId, id);
  await f.click('确认方案并开始', { executor: 'codex' }); assert.equal(f.row().state, 'executing');
});
test('initial queue full failure is visible and does not create or replay a native session', async t => {
  const f = managementFixture(t); f.config.maxConcurrentRuns = 0; f.config.maxQueuedRuns = 0;
  const row = await f.gateway.collaborations.create(f.dmScope, 'p', 'Discuss only'); await f.gateway.idle();
  assert.equal(f.store.collaboration(row.id).state, 'paused');
  assert.match(f.store.collaboration(row.id).error, /队列已满/);
  assert.equal(f.calls.filter(call => call.method === 'create').length, 0);
});

test('collaboration list paginates inline with scoped visibility; duplicate approval cannot start twice', async t => {
  const f = await fixture(t); await f.plan();
  for (let i = 0; i < 12; i++) f.store.createCollaboration({ id: 'list-' + i, project: 'p', scope: f.dmScope, state: 'paused', requirement: 'history ' + i, requirementRevision: 1 });
  f.store.createCollaboration({ id: 'hidden', project: 'p', scope: { type: 'group', chatId: 'another' }, state: 'paused', requirement: 'other group', requirementRevision: 1 });
  await f.gateway.collaborations.list(f.dmScope); const list = f.card(), count = f.output.length;
  await f.click('下一页', {}, list); assert.equal(f.output.length, count); assert.equal(f.updates.at(-1).messageId, list.messageId);
  f.store.bindGroup('group', 'p'); await f.gateway.collaborations.list(f.groupScope);
  assert.doesNotMatch(JSON.stringify(f.card().card), /history|other group/);
  await f.gateway.collaborations.panel(f.id); const panel = structuredClone(f.output.find(item => item.messageId === f.row().panelMessageId));
  await Promise.all([f.click('确认方案并开始', { executor: 'codex' }, panel), f.click('确认方案并开始', { executor: 'claude' }, panel)]);
  assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, 1);
});

test('a delayed idle observation cannot finish a turn accepted after that observation began', async t => {
  const f = await fixture(t); await f.plan();
  const normal = await f.add('codex'); f.store.bind('ordinary', normal.id);
  const read = f.agents[0].read; let release, reached, defer = true;
  const gate = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { reached = resolve; });
  f.agents[0].read = async (id, ...args) => {
    const result = await read(id, ...args);
    if (id === normal.id && defer) { defer = false; const snapshot = structuredClone(result); reached(); await gate; return snapshot; }
    return result;
  };
  const observation = f.gateway.collaborations.observeProject('p'); await ready;
  await f.gateway.submitInput('ordinary', 'start after observation');
  const active = f.store.runRecords().find(run => run.sessionId === normal.id);
  f.gateway.collaborations.change(f.id, { projectTicket: f.store.collaborationTicket() });
  release(); await observation;
  assert.equal(f.store.runRecord(active.id).state, 'running'); assert.notEqual(f.store.runRecord(active.id).executionEnded, true);
  assert.equal(f.gateway.runs.projectAllowed({ id: 'future', project: 'p', source: 'collaboration', collaborationId: f.id, protected: true }), false);
});

test('query of an ended native run pauses explicitly rather than swallowing a late completion and retaining the project forever', async t => {
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  const run = f.run(), native = f.threads.get(run.sessionId);
  native.status.type = 'idle'; native.turns.at(-1).status = 'completed';
  await f.gateway.collaborations.reconcile(f.id); await f.gateway.idle();
  assert.equal(f.row().state, 'paused'); assert.equal(f.row().projectTicket, null); assert.match(f.row().error, /完成通知/);
  await f.agents[0].eventHandler({ type: 'completed', sessionId: run.sessionId, runId: run.turnId, status: 'completed' });
  assert.equal(f.row().state, 'paused'); assert.equal(f.store.runRecords().filter(item => item.collaborationId === f.id && item.stage === 'review').length, 0);
});
