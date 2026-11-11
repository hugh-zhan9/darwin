import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { managementFixture } from './fixtures/management.mjs';
import { reviewResult } from '../src/collaborations.mjs';
import { Store } from '../src/store.mjs';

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

test('accepted collaboration subscription failure identifies the existing turn instead of suggesting resubmission', async t => {
  const f = await fixture(t), run = f.run();
  await f.gateway.collaborations.failed(run.id, new Error('first-turn subscription failed'));
  assert.equal(f.row().state, 'unknown'); assert.match(f.row().error, /任务已接收/);
  assert.ok(f.row().error.includes(run.turnId)); assert.match(f.row().error, /\/stop/);
  assert.doesNotMatch(f.row().error, /重新讨论|提交结果未确认/);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});

test('refresh resolves an ended unconfirmed turn and makes its missed public output available without advancing', async t => {
  const f = await fixture(t), run = f.run();
  await f.gateway.collaborations.failed(run.id, new Error('subscription failed'));
  const thread = f.threads.get(run.sessionId); thread.status.type = 'idle';
  thread.turns.at(-1).status = 'completed'; thread.turns.at(-1).items = [{ type: 'agentMessage', text: 'File access was blocked; no project conclusions.' }];
  await f.gateway.collaborations.reconcile(f.id); await f.gateway.idle();
  assert.equal(f.row().state, 'paused'); assert.match(f.row().error, /原轮次已结束（已完成）/);
  assert.match(f.row().error, /\/runs/); assert.doesNotMatch(f.row().error, /subscription failed/);
  assert.match(f.gateway.runs.describe(run.id), /File access was blocked/);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});

test('recovered final output remains visible when an earlier progress message was already delivered', async t => {
  const f = await fixture(t), run = f.run();
  await f.agents[0].eventHandler({ type: 'message', sessionId: run.sessionId, runId: run.turnId, text: 'FIRST_PUBLIC_PROGRESS' });
  await f.gateway.collaborations.failed(run.id, new Error('subscription failed'));
  const thread = f.threads.get(run.sessionId); thread.status.type = 'idle';
  thread.turns.at(-1).status = 'completed'; thread.turns.at(-1).items = [{ type: 'agentMessage', text: 'FIRST_PUBLIC_PROGRESS' }, { type: 'agentMessage', text: 'MISSED_FINAL_CONCLUSION' }];
  const deliveries = f.output.length;
  await f.gateway.collaborations.reconcile(f.id); await f.gateway.idle();
  assert.match(f.gateway.runs.describe(run.id), /MISSED_FINAL_CONCLUSION/);
  assert.equal(f.output.length, deliveries);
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

async function fixture(t, group = false, settings = {}) {
  const f = managementFixture(t);
  // A separate project avoids including the test Store's live SQLite files in the version.
  const project = join(f.dir, 'source'); mkdirSync(project); f.config.projects.p = realpathSync(project);
  const scope = group ? f.groupScope : f.dmScope;
  if (group) f.store.bindGroup(scope.chatId, 'p');
  const row = await f.gateway.collaborations.create(scope, 'p', 'Implement feature and verify it.', settings);
  await f.gateway.idle();
  return { ...f, id: row.id, project, row: () => f.store.collaboration(row.id),
    run: () => f.store.runRecord(f.store.collaboration(row.id).activeRunId),
    async finish(value = 'analysis and proposed plan', status = 'completed') { const run = f.store.runRecord(f.store.collaboration(row.id).activeRunId); await f.complete(run.sessionId, value, status); await f.gateway.idle(); },
    async plan() { for (let i = 0; i < 5; i++) await this.finish(`stage ${i} proposed plan`); },
  };
}

test('both discussion modes honor either first speaker, their context boundaries and a five-step limit', async t => {
  for (const discussionMode of ['independent', 'dialogue']) for (const firstSpeaker of ['codex', 'claude']) await t.test(`${discussionMode}/${firstSpeaker}`, async t => {
    const f = await fixture(t, false, { discussionMode, firstSpeaker });
    const peer = firstSpeaker === 'codex' ? 'claude' : 'codex';
    assert.equal(f.row().discussionMode, discussionMode); assert.equal(f.row().firstSpeaker, firstSpeaker);
    f.gateway.collaborations.change(f.id, { transcript: [{ round: -1, cursor: 0, backend: peer, text: 'OLD_ROUND_SECRET' }] });
    const order = [];
    for (let step = 0; step < 5; step++) {
      const run = f.run(), prompt = f.calls.findLast(call => call.method === 'start').input[0].text;
      order.push(run.backend); assert.equal(run.access, 'inspect'); assert.doesNotMatch(prompt, /OLD_ROUND_SECRET/);
      assert.match(JSON.stringify(f.card().card), new RegExp(`${step + 1}/5`));
      if (step === 1 && discussionMode === 'independent') assert.doesNotMatch(prompt, /PUBLIC_STEP_0/);
      if (step > 0 && discussionMode === 'dialogue') for (let prior = 0; prior < step; prior++) assert.ok(prompt.includes(`PUBLIC_STEP_${prior}`));
      if (discussionMode === 'independent' && [2, 3].includes(step)) { assert.match(prompt, /PUBLIC_STEP_0/); assert.match(prompt, /PUBLIC_STEP_1/); assert.doesNotMatch(prompt, /PUBLIC_STEP_2/); }
      if (step === 4) for (let prior = 0; prior < 4; prior++) assert.ok(prompt.includes(`PUBLIC_STEP_${prior}`));
      await f.finish(`PUBLIC_STEP_${step}`);
    }
    assert.deepEqual(order, [firstSpeaker, peer, firstSpeaker, peer, firstSpeaker]);
    assert.equal(f.row().state, 'awaiting_plan'); assert.equal(f.row().plan, 'PUBLIC_STEP_4');
    assert.equal(f.calls.filter(call => call.method === 'start').length, 5);
    assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, 0);
  });
});

test('discussion create form stores choices durably and rejects invalid choices before creating anything', async t => {
  const f = managementFixture(t);
  await f.gateway.collaborations.list(f.dmScope);
  assert.match(JSON.stringify(f.card().card), /独立分析后互评/); assert.match(JSON.stringify(f.card().card), /轮流交流/);
  await f.click('开始讨论', { project: 'p', requirement: 'Review project', discussionMode: 'dialogue', firstSpeaker: 'claude' });
  const row = f.store.collaborationRecords()[0];
  assert.equal(row.discussionMode, 'dialogue'); assert.equal(f.store.runRecord(row.activeRunId).backend, 'claude');
  const reopened = new Store(f.store.dir, f.config);
  try { assert.equal(reopened.collaboration(row.id).discussionMode, 'dialogue'); assert.equal(reopened.collaboration(row.id).firstSpeaker, 'claude'); } finally { reopened.close(); }
  for (const options of [{ discussionMode: 'unknown' }, { firstSpeaker: 'pi' }, { discussionMode: '' }, { discussionMode: ['independent'] }, { firstSpeaker: ['codex'] }, { discussionMode: null }, { firstSpeaker: null }, { discussionMode: {} }, { firstSpeaker: {} }]) {
    const count = f.store.collaborationRecords().length, outputs = f.output.length;
    await assert.rejects(f.gateway.collaborations.create(f.dmScope, 'p', 'invalid choices', options), /模式|先手/);
    assert.equal(f.store.collaborationRecords().length, count); assert.equal(f.output.length, outputs);
  }
});

test('changing discussion settings requires idle state and a fresh card, then starts fresh contexts', async t => {
  const f = await fixture(t); const c = f.gateway.collaborations;
  await assert.rejects(c.restart(f.id, { discussionMode: 'dialogue', firstSpeaker: 'claude' }), /尚未确认结束/);
  assert.equal(f.row().discussionMode, 'independent');
  await f.plan(); const oldCard = structuredClone(f.card()), members = f.store.collaborationMembers(f.id).map(row => row.session_id);
  await f.click('重新讨论', { discussionMode: 'dialogue', firstSpeaker: 'claude' }, oldCard);
  assert.equal(f.row().discussionMode, 'dialogue'); assert.equal(f.row().firstSpeaker, 'claude');
  assert.equal(f.row().plan, null); assert.equal(f.row().approvedRevision, null); assert.equal(f.row().cursor, 0);
  assert.ok(!members.includes(f.run().sessionId)); assert.doesNotMatch(f.calls.findLast(call => call.method === 'start').input[0].text, /stage 0 proposed plan/);
  const count = f.calls.filter(call => call.method === 'start').length;
  await f.click('重新讨论', { discussionMode: 'independent', firstSpeaker: 'codex' }, oldCard);
  assert.equal(f.calls.filter(call => call.method === 'start').length, count); assert.equal(f.row().firstSpeaker, 'claude');
  await c.pause(f.id); await f.gateway.idle();
  const before = f.row();
  for (const options of [{ firstSpeaker: 'invalid' }, { firstSpeaker: ['claude'] }, { discussionMode: ['independent'] }, { discussionMode: null }, { firstSpeaker: {} }]) {
    await assert.rejects(c.restart(f.id, options), /先手|模式/); assert.deepEqual(f.row(), before);
  }
  await c.command(f.row().target, '/collab discuss', f.owner); await f.gateway.idle();
  assert.equal(f.run().backend, 'claude'); assert.equal(f.row().discussionMode, 'dialogue');
});

test('legacy collaboration without mode fields retains its original Codex-first independent order', async t => {
  const f = await fixture(t); f.gateway.collaborations.change(f.id, { discussionMode: undefined, firstSpeaker: undefined });
  await f.finish('LEGACY_CODEX_ANALYSIS');
  assert.equal(f.run().backend, 'claude'); assert.doesNotMatch(f.calls.findLast(call => call.method === 'start').input[0].text, /LEGACY_CODEX_ANALYSIS/);
});

test('group dialogue allows Claude first while settings remain owner and original-card scoped', async t => {
  const f = await fixture(t, true, { discussionMode: 'dialogue', firstSpeaker: 'claude' });
  assert.equal(f.run().backend, 'claude'); assert.equal(f.run().access, 'inspect'); assert.equal(f.row().scope.chatId, 'group');
  await f.plan(); const card = structuredClone(f.card()), before = f.row();
  await f.click('重新讨论', { discussionMode: 'independent', firstSpeaker: 'codex' }, card, { operator: { open_id: 'other' } });
  assert.deepEqual(f.row(), before);
  await f.click('重新讨论', { discussionMode: 'independent', firstSpeaker: 'codex' }, card, { context: { open_chat_id: 'other-group', open_message_id: card.messageId } });
  assert.deepEqual(f.row(), before);
  await f.click('重新讨论', { discussionMode: 'independent', firstSpeaker: 'codex' }, card);
  assert.equal(f.run().backend, 'codex'); assert.equal(f.row().discussionMode, 'independent');
});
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
  f.gateway.receive(message('owner')); await f.gateway.idle(); assert.equal(f.row().requirementRevision, 2); assert.equal(f.row().state, 'discussing');
  await f.click('确认方案并开始', { executor: 'codex', plan: 'stale plan' }, panel);
  assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, 0);
  assert.throws(() => f.gateway.collaborations.check({ type: 'group', chatId: 'other' }, f.id), /范围/);
});

test('idle topic follow-up continues once with prior findings, selected mode and no write permission', async t => {
  for (const discussionMode of ['independent', 'dialogue']) await t.test(discussionMode, async t => {
    const f = await fixture(t, false, { discussionMode, firstSpeaker: 'claude' });
    for (let i = 0; i < 5; i++) await f.finish(i === 4 ? 'PREVIOUS_PUBLIC_FINDINGS' : `old analysis ${i}`);
    const oldMembers = f.store.collaborationMembers(f.id).map(member => member.session_id), count = f.calls.filter(call => call.method === 'start').length;
    const message = { sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: { message_id: 'followup-once', chat_id: f.row().target.chatId, chat_type: 'p2p', thread_id: f.row().target.topicId, root_id: f.row().target.rootMessageId, message_type: 'text', content: JSON.stringify({ text: '基于这些问题，请给我一个设计方案' }) } };
    f.gateway.receive(message); await f.gateway.idle(); f.gateway.receive(message); await f.gateway.idle();
    assert.equal(f.row().state, 'discussing'); assert.equal(f.row().requirementRevision, 2);
    assert.equal(f.row().discussionMode, discussionMode); assert.equal(f.run().backend, 'claude'); assert.equal(f.run().access, 'inspect');
    assert.equal(f.calls.filter(call => call.method === 'start').length, count + 1); assert.ok(!oldMembers.includes(f.run().sessionId));
    assert.equal(f.row().plan, null); assert.equal(f.row().approvedRevision, null);
    assert.equal(f.row().discussionContext, 'PREVIOUS_PUBLIC_FINDINGS');
    let prompt = f.calls.findLast(call => call.method === 'start').input[0].text;
    assert.match(prompt, /PREVIOUS_PUBLIC_FINDINGS/); assert.match(prompt, /基于这些问题，请给我一个设计方案/);
    assert.ok(f.output.some(item => JSON.stringify(item.card ?? item.text).includes('继续讨论')));
    await f.finish('NEW_FIRST_OPINION'); prompt = f.calls.findLast(call => call.method === 'start').input[0].text;
    assert.match(prompt, /PREVIOUS_PUBLIC_FINDINGS/);
    if (discussionMode === 'independent') assert.doesNotMatch(prompt, /NEW_FIRST_OPINION/); else assert.match(prompt, /NEW_FIRST_OPINION/);
    assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, 0);
  });
});

test('follow-up during a run saves the request and pauses without automatically starting another run', async t => {
  const f = await fixture(t), count = f.calls.filter(call => call.method === 'start').length;
  await f.gateway.collaborations.command(f.row().target, 'Please focus on a solution', f.owner); await f.gateway.idle();
  assert.equal(f.row().state, 'paused'); assert.equal(f.row().requirementRevision, 2);
  assert.equal(f.calls.filter(call => call.method === 'start').length, count);
  assert.match(f.row().requirement, /Please focus on a solution/);
});

test('a paused legacy follow-up recovers the prior summary; acknowledgement failure cannot replay or cancel the new round', async t => {
  const f = await fixture(t); await f.plan();
  f.gateway.collaborations.change(f.id, { state: 'paused', plan: null, approvedRevision: null });
  f.gateway.notice = async () => { throw Error('notice send failed'); };
  await f.gateway.collaborations.command(f.row().target, 'Continue with a design', f.owner); await f.gateway.idle();
  assert.equal(f.row().state, 'discussing'); assert.equal(f.row().discussionContext, 'stage 4 proposed plan');
  assert.equal(f.calls.filter(call => call.method === 'start').length, 6);
});

test('multi-round follow-up uses the newest completed summary after a restart and pause', async t => {
  const f = await fixture(t), c = f.gateway.collaborations;
  for (let i = 0; i < 5; i++) await f.finish(i === 4 ? 'SUMMARY_A' : 'analysis A');
  await c.command(f.row().target, 'Prepare the next design', f.owner); await f.gateway.idle();
  for (let i = 0; i < 5; i++) await f.finish(i === 4 ? 'SUMMARY_B' : 'analysis B');
  await c.restart(f.id); await f.gateway.idle(); await c.pause(f.id); await f.gateway.idle();
  await c.command(f.row().target, 'Continue with that latest design', f.owner); await f.gateway.idle();
  assert.equal(f.row().discussionContext, 'SUMMARY_B');
  const prompt = f.calls.findLast(call => call.method === 'start').input[0].text;
  assert.match(prompt, /SUMMARY_B/); assert.doesNotMatch(prompt, /SUMMARY_A/);
});

test('follow-up after execution never reuses the previous write approval', async t => {
  const f = await fixture(t); await f.plan();
  await f.gateway.collaborations.approve(f.dmScope, f.id, f.row().revision, 'codex'); await f.gateway.idle();
  await f.finish('implementation verified');
  await f.finish(JSON.stringify({ snapshotId: f.row().reviewSnapshot.id, verdict: 'pass', summary: 'verified', findings: [] }));
  assert.equal(f.row().state, 'completed');
  const writes = f.calls.filter(call => call.method === 'create' && call.mode === 'write').length;
  await f.gateway.collaborations.command(f.row().target, 'Now explain the next design change', f.owner); await f.gateway.idle();
  assert.equal(f.row().state, 'discussing'); assert.equal(f.run().access, 'inspect'); assert.equal(f.row().approvedRevision, null);
  assert.equal(f.calls.filter(call => call.method === 'create' && call.mode === 'write').length, writes);
  await assert.rejects(f.gateway.collaborations.command(f.row().target, '/collab continue', f.owner), /尚未确认/);
});

test('unknown work is not automatically resumed by a follow-up and new empty discussions need no invented context', async t => {
  const f = await fixture(t); const c = f.gateway.collaborations;
  f.agents[0].interruptAndWait = async () => { throw Error('backend offline'); };
  await c.failed(f.run().id, new Error('uncertain submission'));
  await c.command(f.row().target, 'Please give a solution', f.owner); await f.gateway.idle();
  assert.equal(f.row().state, 'unknown'); assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
  assert.equal(f.row().discussionContext, null); assert.match(f.row().requirement, /Please give a solution/);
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
  await assert.rejects(f.gateway.submitInput('ordinary', 'steer outsider'), /工作区有冲突执行/);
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
