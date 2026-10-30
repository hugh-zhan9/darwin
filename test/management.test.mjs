import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { managementFixture } from './fixtures/management.mjs';
import { managementCard, cardInput } from '../src/feishu/cards.mjs';

test('center is an owner-only real card flow with Unicode search, filtering and pagination', async t => {
  const f = managementFixture(t);
  for (let i = 0; i < 7; i++) (await f.add()).name = '会话 ' + i;
  (await f.add('pi')).name = '中文 Pi';
  await assert.rejects(f.input('/center', 'dm', { senderId: 'other', chatType: 'p2p' }), /本人/);
  await f.input('/center'); assert.equal(f.card().card.schema, '2.0');
  assert.match(JSON.stringify(f.card().card), /1\/2/);
  await f.click('下一页'); assert.match(JSON.stringify(f.card().card), /2\/2/);
  await f.click('筛选', { query: '中文', agent: 'pi', project: 'p', favorite: 'all', archive: 'active' });
  assert.match(JSON.stringify(f.card().card), /中文 Pi/); assert.doesNotMatch(JSON.stringify(f.card().card), /会话 1/);
  const names = [];
  const visit = value => { if (!value || typeof value !== 'object') return; if (value.name) names.push(value.name); Object.values(value).forEach(child => Array.isArray(child) ? child.forEach(visit) : visit(child)); };
  visit(f.card().card); assert.equal(new Set(names).size, names.length);
});

test('card tokens bind owner and original message, ignore forged target fields and are single-use', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  await f.gateway.management.session(f.dmScope, row.id); const item = f.card();
  await f.click('收藏', {}, item, { operator: { open_id: 'other' } }); assert.equal(f.store.sessionMetadata(row.id).favorite, 0);
  await f.click('收藏', {}, item, { context: { open_chat_id: 'another', open_message_id: item.messageId } }); assert.equal(f.store.sessionMetadata(row.id).favorite, 0);
  const event = await f.click('收藏', {}, item); assert.equal(f.store.sessionMetadata(row.id).favorite, 1);
  event.action.value.id = 'forged'; event.action.value.target = 'another'; await f.gateway.receiveCard(event);
  assert.equal(f.store.sessionMetadata(row.id).favorite, 1);
  assert.equal(f.output.some(o => o.target === 'another'), false);
});

test('stale organization cards cannot overwrite edits, and archives hide without interrupt or detach', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  await f.gateway.management.session(f.dmScope, row.id); const old = f.card();
  await f.click('保存名称', { title: '已修改' }, old);
  await f.click('归档', {}, old); assert.equal(f.store.sessionMetadata(row.id).archived, 0);
  assert.match(JSON.stringify(f.card().card), /已变化/);
  await f.gateway.management.session(f.dmScope, row.id); await f.click('归档');
  assert.equal(f.store.sessionMetadata(row.id).archived, 1); assert.equal(f.store.binding('dm'), row.id);
  assert.equal(f.calls.some(call => call.method === 'interrupt'), false);
  await f.input('/center'); assert.match(JSON.stringify(f.card().card), /0 个会话/);
  await f.click('筛选', { archive: 'archived' }); assert.match(JSON.stringify(f.card().card), /已修改/);
});

test('group cards exclude private histories and old scopes are checked before displaying details', async t => {
  const f = managementFixture(t), row = await f.add(), privateRow = await f.add(); privateRow.name = 'PRIVATE_SECRET';
  const target = f.bindTopic(row); f.store.bind('dm', privateRow.id);
  await f.input('/center', 'group', { senderId: 'owner', chatType: 'group' }); const old = f.card();
  assert.doesNotMatch(JSON.stringify(old.card), /PRIVATE_SECRET/);
  f.store.detach(target); f.store.bind('dm', row.id); row.preview = 'MOVED_SECRET';
  await f.click('查看与管理', {}, old); assert.doesNotMatch(JSON.stringify(f.card().card), /MOVED_SECRET/);
  assert.match(JSON.stringify(f.card().card), /管理范围/);
});

test('repeated create callbacks create once, and separate group creations use distinct roots without changing default agent', async t => {
  const f = managementFixture(t); f.store.bindGroup('group', 'p');
  await f.gateway.management.newForm(f.groupScope); const first = f.card();
  const event = await f.click('创建', { agent: 'pi' }, first); await f.gateway.receiveCard(event); await f.gateway.idle();
  assert.equal(f.calls.filter(call => call.method === 'create').length, 1);
  await f.gateway.management.newForm(f.groupScope); await f.click('创建', { agent: 'codex' });
  const bindings = f.store.bindings(); assert.equal(bindings.length, 2);
  assert.notEqual(bindings[0].root_message_id, bindings[1].root_message_id); assert.notEqual(bindings[0].topic_id, bindings[1].topic_id);
  assert.equal(f.store.groupAgent('group'), 'codex');
  await f.gateway.management.newForm(f.groupScope); await f.click('创建', { agent: 'claude' });
  assert.equal(f.calls.filter(call => call.method === 'create').length, 2);
});

test('private center can select another agent history and group continue preserves the original route without deadlock', async t => {
  const f = managementFixture(t), codex = await f.add(), claude = await f.add('claude'); f.store.bind('dm', codex.id);
  await f.gateway.management.session(f.dmScope, claude.id); await f.click('继续此会话');
  assert.equal(f.store.selected('dm'), 'claude'); assert.equal(f.store.binding('dm'), claude.id); assert.equal(f.store.binding('dm', 'codex'), codex.id);
  const groupRow = await f.add('pi'), target = f.bindTopic(groupRow);
  await f.gateway.management.session(f.dmScope, groupRow.id); await f.click('继续此会话');
  assert.deepEqual(f.store.route(groupRow.id), target); assert.equal(f.store.binding('dm'), claude.id);
  assert.ok(f.output.some(row => typeof row.target === 'object' && row.target.topicId === target.topicId));
});

test('dashboard filters group runs and refuses to stop a newer native turn', async t => {
  const f = managementFixture(t), row = await f.add(), target = f.bindTopic(row);
  await f.input('work', target, { senderId: 'owner', chatType: 'group' }); const run = f.store.runRecords()[0];
  f.store.createRun({ id: 'private', source: 'chat', project: 'p', backend: 'claude', target: 'dm', state: 'running', startedAt: Date.now() });
  await f.gateway.management.dashboard(f.groupScope); assert.doesNotMatch(JSON.stringify(f.card().card), /private/);
  await f.click('查看运行'); const old = f.card();
  row.turns[0].status = 'completed'; row.turns.push({ id: 'new-turn', status: 'inProgress', items: [] });
  await f.click('停止此运行', {}, old);
  assert.equal(f.calls.some(call => call.method === 'interrupt'), false); assert.match(JSON.stringify(f.card().card), /另一轮/);
  row.turns.pop(); row.turns[0].status = 'inProgress';
  await f.gateway.management.runDetail(f.groupScope, run.id); await f.click('停止此运行');
  assert.equal(f.calls.find(call => call.method === 'interrupt').turnId, run.turnId);
});

test('dashboard cancels only the queued id and resends stored output to its original group target', async t => {
  const f = managementFixture(t), first = await f.add(), second = await f.add();
  const target1 = f.bindTopic(first), target2 = f.bindTopic(second);
  await f.input('work', target1, { senderId: 'owner', chatType: 'group' });
  await f.input('waiting', target2, { senderId: 'owner', chatType: 'group' }); const queued = f.store.runRecords()[0];
  assert.equal(queued.state, 'queued');
  await f.gateway.management.runDetail(f.groupScope, queued.id); await f.click('取消排队'); assert.equal(f.store.runRecord(queued.id).state, 'cancelled');
  await f.complete(first.id, 'stored result'); const done = f.store.runRecords().find(row => row.sessionId === first.id);
  await f.gateway.management.runDetail(f.dmScope, done.id); const offset = f.output.length; await f.click('补发到原目标');
  assert.ok(f.output.slice(offset).some(row => row.kind === 'text' && row.text === 'stored result' && row.target.topicId === target1.topicId));
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});

test('failed card sends never register actions and Unicode input schemas enforce actual Feishu size limits', async t => {
  const f = managementFixture(t); await f.add();
  f.messenger.card = async () => { throw Error('delivery unknown'); };
  await assert.rejects(f.input('/center'), /delivery unknown/); assert.equal(f.gateway.management.actions.size, 0);
  assert.equal(cardInput('summary', '摘要', '', { multiline: true }).max_length, 1000);
  assert.throws(() => managementCard('too large', [{ tag: 'markdown', content: '中'.repeat(11000) }]), /过长/);
});

test('sleeping empty Codex topics remain visible and continuing sends an explicit wake instruction without creating a session', async t => {
  const f = managementFixture(t), row = await f.add(), target = f.bindTopic(row, 'group', 'read');
  f.store.parkEmptyReadThread(row.id); f.threads.delete(row.id);
  await f.gateway.management.session(f.groupScope, row.id);
  const before = f.output.length; await f.click('继续此会话');
  assert.ok(f.output.slice(before).some(message => typeof message.target === 'object' && message.target.topicId === target.topicId && JSON.stringify(message.card).includes('空白话题已休眠')));
  assert.equal(f.calls.filter(call => call.method === 'create').length, 1);
  assert.equal(f.store.binding(target), row.id);
});

for (const scopeType of ['private', 'group']) {
  test(`dashboard ${scopeType} navigation edits the original card and keeps fresh buttons usable without new messages`, async t => {
    const f = managementFixture(t); f.store.bindGroup('group', 'p');
    const scope = scopeType === 'group' ? f.groupScope : f.dmScope;
    for (let i = 0; i < 7; i++) f.store.createRun({ id: `run-${i}`, project: 'p', backend: 'codex', source: 'chat', target: { chatId: 'group', topicId: 'topic', rootMessageId: 'root' }, state: i < 3 ? 'queued' : 'completed', startedAt: Date.now() });
    await f.gateway.management.dashboard(scope);
    const messageId = f.card().messageId;
    assert.equal(f.card().card.config.update_multi, true);
    await f.click('下一页');
    assert.equal(f.output.length, 1); assert.equal(f.updates.length, 1); assert.equal(f.card().messageId, messageId);
    assert.match(JSON.stringify(f.card().card), /2\/2/);
    await f.click('上一页'); await f.click('刷新');
    assert.equal(f.output.length, 1); assert.equal(f.updates.length, 3);
    await f.click('筛选', { filter: 'queued' });
    assert.match(JSON.stringify(f.card().card), /3 次运行.*1\/1/);
    assert.equal(f.card().card.body.elements.find(el => el.tag === 'form').elements[0].initial_option, 'queued');
    assert.ok(f.updates.every(row => row.messageId === messageId));
    assert.ok(f.updates.every(row => row.card.config.update_multi === true));
    assert.equal(f.output.length, 1);
    await f.click('查看运行'); assert.equal(f.output.length, 2); assert.equal(f.card().card.header.title.content, '运行详情');
  });
}

test('dashboard update invalidates sibling old buttons before IO and never changes another card', async t => {
  const f = managementFixture(t);
  for (let i = 0; i < 6; i++) f.store.createRun({ id: `r-${i}`, project: 'p', backend: 'codex', source: 'chat', target: 'dm', state: 'completed', startedAt: Date.now() });
  await f.gateway.management.dashboard(f.dmScope); const old = structuredClone(f.card());
  await f.gateway.management.dashboard(f.dmScope); const other = structuredClone(f.card());
  const update = f.messenger.updateCard; let release, entered;
  const hold = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  t.after(() => release());
  f.messenger.updateCard = async (...args) => { entered(); await hold; return update(...args); };
  const button = label => f.buttons(old).find(row => row.text.content === label).behaviors[0].value;
  const event = label => ({ operator: { open_id: 'owner' }, context: { open_chat_id: 'dm', open_message_id: old.messageId }, action: { value: button(label) } });
  const work = f.gateway.receiveCard(event('下一页'));
  await Promise.race([started, work.then(() => assert.fail('navigation must update the original card'))]);
  const staleRefresh = f.gateway.receiveCard(event('刷新')), duplicateNext = f.gateway.receiveCard(event('下一页'));
  assert.equal(f.output.length, 2); release(); await Promise.all([work, staleRefresh, duplicateNext]); await f.gateway.idle();
  assert.equal(f.updates.length, 1); assert.equal(f.updates[0].messageId, old.messageId);
  assert.deepEqual(f.output.find(row => row.messageId === other.messageId).card, other.card);
  await f.click('刷新', {}, other); assert.equal(f.updates.length, 2); assert.equal(f.output.length, 2);
});

test('dashboard edits handle empty filters and shrinking last pages; failed updates do not send replacement panels', async t => {
  const f = managementFixture(t);
  for (let i = 0; i < 6; i++) f.store.createRun({ id: `r-${i}`, project: 'p', backend: 'codex', source: 'chat', target: 'dm', state: 'queued', startedAt: Date.now() });
  await f.gateway.management.dashboard(f.dmScope, 'queued'); await f.click('下一页');
  for (let i = 0; i < 4; i++) f.store.updateRun(`r-${i}`, { state: 'completed' });
  await f.click('刷新'); assert.match(JSON.stringify(f.card().card), /2 次运行.*1\/1/);
  await f.click('筛选', { filter: 'waiting' }); assert.match(JSON.stringify(f.card().card), /暂无匹配运行/);
  const original = structuredClone(f.card());
  f.messenger.updateCard = async () => { throw Error('update result unknown'); };
  await f.click('刷新', {}, original);
  assert.equal(f.output.filter(row => row.card?.header.title.content === '任务面板').length, 1);
  assert.equal([...f.gateway.management.actions.values()].filter(row => row.messageId === original.messageId).length, 0);
  assert.deepEqual(f.output.find(row => row.messageId === original.messageId).card, original.card);
});

test('dashboard edits reject other actors and forged message identity before consuming the genuine button', async t => {
  const f = managementFixture(t); await f.gateway.management.dashboard(f.dmScope); const original = structuredClone(f.card());
  await f.click('刷新', {}, original, { operator: { open_id: 'other' } });
  await f.click('刷新', {}, original, { context: { open_chat_id: 'other-chat', open_message_id: original.messageId } });
  await f.click('刷新', {}, original, { context: { open_chat_id: 'dm', open_message_id: 'another-card' } });
  assert.equal(f.updates.length, 0); assert.equal(f.output.length, 1);
  await f.click('刷新', {}, original); assert.equal(f.updates.length, 1); assert.equal(f.output.length, 1);
});

test('opening a dashboard from another management view sends its own card before in-place navigation begins', async t => {
  const f = managementFixture(t); await f.input('/center'); const center = structuredClone(f.card());
  await f.click('任务面板'); assert.equal(f.output.length, 2); assert.equal(f.updates.length, 0);
  assert.deepEqual(f.output[0].card, center.card); assert.equal(f.card().card.header.title.content, '任务面板');
  await f.click('刷新'); assert.equal(f.output.length, 2); assert.equal(f.updates[0].messageId, f.card().messageId);
});


async function savedInput(f, { id = 'saved-input', prepared = true, resource = false } = {}) {
  const session = await f.add(); f.store.bind('dm', session.id); f.store.setSessionModel(session.id, 'original');
  const message = { messageId: id, senderId: 'owner', text: 'original task', files: resource ? [{ key: 'file_original', name: 'log.txt' }] : [] };
  f.gateway.inputs.claim(message, 'dm');
  let run, file;
  if (prepared) {
    f.gateway.inputs.begin(id, 'dm', session);
    if (resource) file = f.gateway.runs.cache.put({ name: 'log.txt', bytes: Buffer.from('original snapshot') }, 'dm');
    f.gateway.inputs.prepared(id, [{ type: 'text', text: 'original task and snapshot' }], file ? [file.id] : []);
    run = f.gateway.inputs.createRun(id, { sessionId: session.id, source: 'chat', project: 'p', backend: 'codex', target: 'dm' }, file ? [file.id] : []);
    f.store.updateRun(run.id, { state: 'queued' }); f.store.finish(id, 'handled');
  }
  f.gateway.runs.recover();
  return { session, run, file, input: f.store.input(id) };
}

test('dashboard recovery is owner-only, preserves old attempt, uses snapshot once and invalidates duplicate/sibling actions', async t => {
  const f = managementFixture(t), saved = await savedInput(f, { resource: true });
  assert.equal(f.store.input('saved-input').phase, 'awaiting_resume');
  assert.equal(f.store.runRecord(saved.run.id).state, 'cancelled');
  assert.equal(f.calls.filter(call => call.method === 'start').length, 0);
  f.messenger.downloadFiles = async () => assert.fail('saved snapshot must not be downloaded again');
  await f.input('/dashboard'); await f.click('待恢复输入'); await f.click('查看输入'); const confirmation = f.card();
  await f.click('确认继续原输入', {}, confirmation, { operator: { open_id: 'other' } });
  await f.click('确认继续原输入', {}, confirmation, { context: { open_chat_id: 'other', open_message_id: confirmation.messageId } });
  assert.equal(f.calls.filter(call => call.method === 'start').length, 0);
  await f.click('确认继续原输入', {}, confirmation);
  const row = f.store.input('saved-input');
  assert.equal(row.phase, 'accepted'); assert.notEqual(row.runId, saved.run.id);
  assert.equal(row.attemptHistory[0].runId, saved.run.id);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
  await f.click('确认继续原输入', {}, confirmation); await f.click('放弃此输入', {}, confirmation);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
  assert.equal(f.store.input('saved-input').phase, 'accepted');
  await assert.rejects(f.gateway.resumeInput('saved-input', row.revision, 'other'), /本人/);
});

test('recovery rejects binding/model ABA, changed mode, busy native turn and expiry without steering', async t => {
  for (const kind of ['binding', 'model', 'mode', 'busy', 'expired', 'revision']) await t.test(kind, async t => {
    const f = managementFixture(t), saved = await savedInput(f);
    if (kind === 'binding') { f.store.detach('dm'); f.store.bind('dm', saved.session.id); }
    if (kind === 'model') { f.store.setSessionModel(saved.session.id, 'changed'); f.store.setSessionModel(saved.session.id, 'original'); }
    if (kind === 'mode') f.store.markReadThread(saved.session.id);
    if (kind === 'busy') { saved.session.status.type = 'active'; saved.session.turns.push({ id: 'unrelated', status: 'inProgress', items: [] }); }
    if (kind === 'revision') f.store.updateInput(saved.input.messageId, saved.input.revision, { payload: { ...saved.input.payload, text: 'changed requirement' } });
    if (kind === 'expired') f.store.updateInput(saved.input.messageId, saved.input.revision, { expiresAt: 1 });
    await assert.rejects(f.gateway.resumeInput(saved.input.messageId, saved.input.revision, 'owner'));
    assert.equal(f.calls.some(call => ['start', 'steer'].includes(call.method)), false);
  });
});

test('discard removes input body but retains dedup and unknown submissions cannot be confirmed again', async t => {
  const f = managementFixture(t); const saved = await savedInput(f);
  await f.gateway.management.inputDetail(f.dmScope, saved.input.messageId); await f.click('放弃此输入');
  assert.equal(f.store.input(saved.input.messageId).phase, 'cancelled');
  assert.equal(f.store.input(saved.input.messageId).payload, null);
  assert.equal(f.store.claim(saved.input.messageId, 'dm'), false);
  const row = f.store.input(saved.input.messageId);
  f.store.updateInput(row.messageId, row.revision, { phase: 'submitting', submissionPhase: 'submitting' });
  f.gateway.runs.recover();
  assert.equal(f.store.input(row.messageId).phase, 'unknown');
  await assert.rejects(f.gateway.resumeInput(row.messageId, f.store.input(row.messageId).revision, 'owner'));
  assert.equal(f.calls.some(call => ['start', 'steer'].includes(call.method)), false);
});

test('missing cached snapshot and unavailable original resource fail without submitting attachment-free tasks', async t => {
  for (const prepared of [true, false]) await t.test(prepared ? 'lost snapshot' : 'original resource failed', async t => {
    const f = managementFixture(t), saved = await savedInput(f, { prepared, resource: true });
    if (prepared) rmSync(join(f.gateway.runs.cache.root, saved.file.id));
    f.messenger.downloadFiles = async () => { throw new Error('resource expired'); };
    await assert.rejects(f.gateway.resumeInput(saved.input.messageId, saved.input.revision, 'owner'));
    assert.equal(f.store.input(saved.input.messageId).phase, 'failed');
    assert.equal(f.calls.some(call => ['start', 'steer'].includes(call.method)), false);
  });
});

test('stop and a newly active turn during recovery preparation cannot turn recovery into steer', async t => {
  for (const action of ['stop', 'new-turn']) await t.test(action, async t => {
    const f = managementFixture(t), saved = await savedInput(f, { prepared: false, resource: true });
    let release; f.messenger.downloadFiles = () => new Promise(resolve => { release = resolve; });
    const pending = f.gateway.resumeInput(saved.input.messageId, saved.input.revision, 'owner');
    const rejected = assert.rejects(pending);
    while (!release) await new Promise(resolve => setImmediate(resolve));
    if (action === 'stop') await f.input('/stop');
    else { saved.session.status.type = 'active'; saved.session.turns.push({ id: 'another', status: 'inProgress', items: [] }); }
    release([{ name: 'log.txt', bytes: Buffer.from('original resource') }]); await rejected;
    assert.equal(f.calls.some(call => ['start', 'steer'].includes(call.method)), false);
    assert.equal(f.store.input(saved.input.messageId).phase, action === 'stop' ? 'cancelled' : 'failed');
  });
});

test('restarted queued inputs retain resource expiry; newly recovered queue cancellation stays cancelled', async t => {
  const f = managementFixture(t), saved = await savedInput(f, { resource: true });
  assert.ok(f.store.cachedFile(saved.file.id).expiresAt <= saved.input.expiresAt + 1000);
  const expiry = f.store.cachedFile(saved.file.id).expiresAt;
  f.gateway.runs.recover(); assert.equal(f.store.cachedFile(saved.file.id).expiresAt, expiry);
  f.config.maxConcurrentRuns = 1;
  const blocker = f.gateway.runs.create({ sessionId: 'another-session', project: 'q', backend: 'codex' });
  await f.gateway.runs.schedule(blocker, async () => {}).done;
  await f.gateway.resumeInput(saved.input.messageId, saved.input.revision, 'owner');
  const row = f.store.input(saved.input.messageId); assert.equal(row.phase, 'queued');
  f.gateway.runs.cancel(row.runId); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.store.input(row.messageId).phase, 'cancelled');
  assert.equal(f.calls.some(call => ['start', 'steer'].includes(call.method)), false);
});

test('graceful shutdown preserves queued and preparing inputs while explicit cancellation stays terminal', async t => {
  const f = managementFixture(t), saved = await savedInput(f, { prepared: false });
  f.gateway.inputs.reserveResume(saved.input.messageId, saved.input.revision, 'dm', saved.session);
  f.gateway.inputs.begin(saved.input.messageId, 'dm', saved.session);
  f.gateway.runs.close();
  f.gateway.inputs.failed(saved.input.messageId, Object.assign(new Error('shutdown'), { status: 'cancelled' }));
  assert.equal(f.store.input(saved.input.messageId).phase, 'awaiting_resume');
  assert.equal(f.calls.some(call => call.method === 'start'), false);
});

test('group recovery view cannot expose private inputs and resumes only the original group topic', async t => {
  const f = managementFixture(t); await savedInput(f, { id: 'private-secret' });
  const session = await f.add(), target = f.bindTopic(session);
  f.gateway.inputs.claim({ messageId: 'group-input', senderId: 'owner', text: 'group task' }, target);
  f.gateway.inputs.begin('group-input', target, session);
  f.gateway.inputs.prepared('group-input', [{ type: 'text', text: 'group task' }], []);
  const run = f.gateway.inputs.createRun('group-input', { sessionId: session.id, target, project: 'p', backend: 'codex', source: 'chat' }, []);
  f.store.updateRun(run.id, { state: 'queued' }); f.gateway.runs.recover();
  await f.gateway.management.dashboard(f.groupScope, 'inputs');
  assert.match(JSON.stringify(f.card().card), /group task/); assert.doesNotMatch(JSON.stringify(f.card().card), /original task|private-secret/);
  await assert.rejects(f.gateway.management.inputDetail(f.groupScope, 'private-secret'), /管理范围/);
  await f.click('查看输入'); await f.click('确认继续原输入');
  const updated = f.store.runRecord(f.store.input('group-input').runId);
  assert.deepEqual(updated.target, target); assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});

test('ordinary input queued after authorized cc/new fixes the newly confirmed session rather than its receipt observation', async t => {
  const f = managementFixture(t), old = await f.add(); f.store.bind('dm', old.id);
  let release; const gate = new Promise(resolve => { release = resolve; });
  const blocked = f.gateway.serialize('dm', () => gate);
  const receive = (text, id) => f.gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
    message_id: id, chat_id: 'dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }),
  } });
  receive('/cc pi', 'initial-cc'); receive('/new p', 'initial-new'); receive('after explicit new', 'initial-body');
  assert.equal(f.store.input('initial-body').sessionId, old.id);
  release(); await blocked; await f.gateway.idle();
  const fixed = f.store.input('initial-body');
  assert.equal(fixed.phase, 'accepted'); assert.equal(fixed.sessionId, f.store.binding('dm'));
  assert.ok(fixed.sessionId.startsWith('pi:')); assert.equal(fixed.observedBinding.sessionId, old.id);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
});

test('group first preparation preserves the bound non-first alias when project paths are identical', async t => {
  const f = managementFixture(t);
  f.config.projects.second = f.config.projects.p;
  const session = await f.add('codex', 'p');
  f.store.bindGroup('alias-group', 'second');
  const target = f.store.target({ chatId: 'alias-group', topicId: 'alias-topic', rootMessageId: 'alias-root' });
  f.store.createTopic(target, 'write'); f.store.bind(target, session.id);
  f.gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
    message_id: 'alias-first-input', chat_id: target.chatId, chat_type: 'group', thread_id: target.topicId, root_id: target.rootMessageId,
    message_type: 'text', content: JSON.stringify({ text: 'use this group project' }),
  } });
  await f.gateway.idle();
  const row = f.store.input('alias-first-input');
  assert.equal(row.phase, 'accepted'); assert.equal(row.project, 'second');
  assert.equal(row.sessionId, session.id); assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
  assert.equal(f.store.group(target.chatId), 'second');
  const run = f.store.runRecord(row.runId); assert.equal(run.project, 'second');
  await f.complete(session.id, 'non-first alias delivered');
  assert.ok(f.output.some(item => item.kind === 'text' && item.text === 'non-first alias delivered' && JSON.stringify(item.target) === JSON.stringify(target)));
});

test('manual recovery retains its fixed alias and rejects a changed alias directory', async t => {
  const f = managementFixture(t);
  f.config.projects.second = f.config.projects.p;
  const session = await f.add('codex', 'p');
  f.store.bindGroup('alias-group', 'second');
  const target = f.store.target({ chatId: 'alias-group', topicId: 'alias-topic', rootMessageId: 'alias-root' });
  f.store.createTopic(target, 'write'); f.store.bind(target, session.id);
  f.gateway.inputs.claim({ messageId: 'alias-recovery', senderId: 'owner', text: 'original alias task' }, target);
  f.gateway.inputs.begin('alias-recovery', target, session, { initialBinding: true });
  f.gateway.inputs.prepared('alias-recovery', [{ type: 'text', text: 'original alias task' }], []);
  const run = f.gateway.inputs.createRun('alias-recovery', { sessionId: session.id, project: 'second', source: 'chat', backend: 'codex', target }, []);
  f.store.updateRun(run.id, { state: 'queued' }); f.gateway.runs.recover();
  const held = f.store.input('alias-recovery');
  assert.equal(held.project, 'second');
  f.config.projects.second = f.config.projects.q;
  await assert.rejects(f.gateway.resumeInput(held.messageId, held.revision, 'owner'), /已变化/);
  assert.equal(f.store.input(held.messageId).phase, 'awaiting_resume');
  assert.equal(f.calls.some(call => call.method === 'start'), false);
  f.config.projects.second = f.config.projects.p;
  await f.gateway.resumeInput(held.messageId, held.revision, 'owner');
  assert.equal(f.store.input(held.messageId).phase, 'accepted');
  assert.equal(f.store.input(held.messageId).project, 'second');
  const restored = f.store.runRecord(f.store.input(held.messageId).runId); assert.equal(restored.project, 'second');
  await f.complete(session.id, 'recovered alias delivered');
  assert.ok(f.output.some(item => item.kind === 'text' && item.text === 'recovered alias delivered' && JSON.stringify(item.target) === JSON.stringify(target)));
});


test('received-only group input fixes the group alias on manual recovery and delivers the new result', async t => {
  const f = managementFixture(t); f.config.projects.second = f.config.projects.p;
  const session = await f.add(), target = f.store.target({ chatId: 'alias-group', topicId: 'alias-topic', rootMessageId: 'alias-root' });
  f.store.bindGroup(target.chatId, 'second'); f.store.createTopic(target, 'write'); f.store.bind(target, session.id);
  f.gateway.inputs.claim({ messageId: 'received-alias', senderId: 'owner', text: 'queued before preparation' }, target);
  assert.equal(f.store.input('received-alias').project, undefined);
  f.gateway.runs.recover(); const held = f.store.input('received-alias');
  f.config.projects.second = f.config.projects.q;
  await assert.rejects(f.gateway.resumeInput(held.messageId, held.revision, 'owner'), /已变化/);
  assert.equal(f.store.input(held.messageId).phase, 'awaiting_resume');
  f.config.projects.second = f.config.projects.p;
  await f.gateway.resumeInput(held.messageId, held.revision, 'owner');
  const row = f.store.input(held.messageId), run = f.store.runRecord(row.runId);
  assert.equal(row.project, 'second'); assert.equal(run.project, 'second');
  await f.complete(session.id, 'received alias delivered');
  assert.ok(f.output.some(item => item.kind === 'text' && item.text === 'received alias delivered' && JSON.stringify(item.target) === JSON.stringify(target)));
});

test('new observed steer record uses the authoritative input alias for gating and delivery', async t => {
  const f = managementFixture(t); f.config.projects.second = f.config.projects.p;
  const session = await f.add(), target = f.store.target({ chatId: 'alias-group', topicId: 'alias-topic', rootMessageId: 'alias-root' });
  f.store.bindGroup(target.chatId, 'second'); f.store.createTopic(target, 'write'); f.store.bind(target, session.id);
  session.status.type = 'active'; session.turns.push({ id: 'external-native', status: 'inProgress', items: [] });
  f.store.createRun({ id: 'unchanged-history', project: 'p', source: 'chat', target, sessionId: session.id, turnId: 'historical-native', state: 'completed', executionEnded: true });
  const gates = [], allowed = f.gateway.runs.projectAllowed.bind(f.gateway.runs);
  f.gateway.runs.projectAllowed = row => { gates.push(row.project); return allowed(row); };
  f.gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
    message_id: 'steer-alias', chat_id: target.chatId, chat_type: 'group', thread_id: target.topicId, root_id: target.rootMessageId,
    message_type: 'text', content: JSON.stringify({ text: 'continue native task' }),
  } });
  await f.gateway.idle();
  const row = f.store.input('steer-alias'), run = f.store.runRecord(row.runId);
  assert.equal(run.project, 'second'); assert.ok(gates.includes('second'));
  assert.equal(f.store.runRecord('unchanged-history').project, 'p');
  await f.complete(session.id, 'steered alias delivered');
  assert.ok(f.output.some(item => item.kind === 'text' && item.text === 'steered alias delivered' && JSON.stringify(item.target) === JSON.stringify(target)));
});

test('private center silently filters foreign account histories before reading or collecting errors',async t=>{
  const f=managementFixture(t,{appId:'account-a'}),foreign=await f.add(),unbound=await f.add(),own=await f.add();
  foreign.name='FOREIGN_PRIVATE_SENTINEL';f.store.bind({channel:'other',accountId:'account-b',scope:'private',chatId:'same-id'},foreign.id);f.store.bind('dm',own.id);
  const list=await f.gateway.management.sessions.list(f.dmScope);
  assert.deepEqual(list.rows.map(row=>row.id).sort(),[unbound.id,own.id].sort());assert.deepEqual(list.errors,[]);
  assert.equal(f.calls.some(call=>call.method==='read'&&call.id===foreign.id),false);
  await f.gateway.management.center(f.dmScope);const text=JSON.stringify(f.card().card);
  assert.ok(!text.includes(foreign.id));assert.ok(!text.includes('FOREIGN_PRIVATE_SENTINEL'));assert.doesNotMatch(text,/未完整查询/);
});

test('run-only foreign account ownership is not mistaken for unowned CLI history or leaked through center errors',async t=>{
  const f=managementFixture(t,{appId:'account-a'}),foreign=await f.add(),own=await f.add();
  foreign.name='FOREIGN_BACKGROUND_SENTINEL';
  const foreignTarget={channel:'feishu',accountId:'account-b',scope:'private',chatId:'ou_foreign'};
  f.store.createRun({id:'foreign-background-run',sessionId:foreign.id,source:'task',backend:'codex',project:'p',target:foreignTarget,state:'completed',executionEnded:true,expiresAt:1});
  assert.equal(f.store.route(foreign.id),undefined);assert.equal(f.store.sessionMetadata(foreign.id),undefined);
  const result=await f.gateway.management.sessions.list(f.dmScope);
  assert.deepEqual(result.rows.map(row=>row.id),[own.id]);assert.deepEqual(result.errors,[]);
  assert.equal(f.calls.some(call=>call.method==='read'&&call.id===foreign.id),false);
  await f.gateway.management.center(f.dmScope);const output=JSON.stringify(f.card().card);
  assert.ok(!output.includes(foreign.id));assert.ok(!output.includes('FOREIGN_BACKGROUND_SENTINEL'));
});

test('workitem source panel distinguishes operator policy from scan status and refuses groups',async t=>{
 const f=managementFixture(t),work=f.gateway.workitems;
 const base={provider:'github',enabled:false,host:'fake.test',account:'actor',profile:'fixture',container:'org/repo',types:['issue'],cliPath:'/fake/gh',project:'p',agent:'codex',mode:'write',initialSync:'baseline',trustedActors:['trusted'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:1};
 work.configure([{...base,id:'disabled'},{...base,id:'paused',enabled:true,operatorPaused:true},{...base,id:'pressure',enabled:true}]);
 work.updateSource('pressure',{scanBackpressured:true});
 await f.gateway.management.workitems(f.dmScope);const text=JSON.stringify(f.card().card);assert.match(text,/来源停用/);assert.match(text,/本人暂停/);assert.match(text,/扫描背压/);
 await assert.rejects(f.gateway.management.workitems(f.groupScope),/本人私聊/);assert.equal(f.calls.some(call=>call.method==='start'),false);
});

test('old workitem queued-run card cannot stop a later attempt of the same workitem',async t=>{
 const f=managementFixture(t),g=f.gateway;
 const old=g.runs.create({source:'workitem',workItemId:'item',attemptId:'old-attempt',project:'p',backend:'codex',target:f.store.target('owner'),state:'queued'});
 f.store.saveWorkItem({id:'item',project:'p',activeAttemptId:'new-attempt',projectTicket:1});
 f.store.saveWorkAttempt({id:'new-attempt',itemId:'item',runId:'new-run',active:true,state:'queued',submitted:false});
 let stops=0;const stop=g.workitems.stop.bind(g.workitems);g.workitems.stop=(...args)=>{stops++;return stop(...args);};
 await assert.rejects(g.management.handle({scope:f.dmScope,operation:'cancelRun',data:{id:old.id}},{}),/变化|原运行/);
 assert.equal(f.store.workAttempt('new-attempt').active,true);assert.ok(stops<=1);
});

async function platformFixture(t) {
 const f=managementFixture(t,{appId:'app-a'}),work=f.gateway.workitems;
 const source={id:'gh',provider:'github',enabled:true,host:'github.test',account:'actor',profile:'fixture',container:'Org/Repo',types:['issue'],cliPath:'/fake/gh',project:'q',agent:'codex',mode:'write',initialSync:'enqueue',trustedActors:['trusted'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:5};
 work.configure([source]);const fact={id:'1',type:'issue',state:'open',title:'Fix',body:'body',facts:[{id:'body',kind:'body',actor:'trusted',text:'body',version:1}]};
 work.ingest(work.source('gh'),fact);const item=f.store.workItemRecords()[0],revision=f.store.workRevisions(item.id)[0];
 const {createHash}=await import('node:crypto'),hash=value=>createHash('sha256').update(JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex');
 const snapshot=(await import('../src/workspace.mjs')).workspaceSnapshot(f.config.projects.q);
 f.store.saveWorkAttempt({id:'attempt-result',sourceId:'gh',itemId:item.id,sourceRevision:revision.id,bindingRevision:1,policyRevision:1,authGeneration:1,state:'completed',active:false,runId:'run-result',inputEvidence:{sourceRevision:revision.id,businessDigest:revision.businessDigest??revision.digest,contextDigest:hash(fact)}});
 f.store.createRun({id:'run-result',source:'workitem',workItemId:item.id,attemptId:'attempt-result',project:'q',state:'completed',result:'Original actual report',snapshotId:snapshot.id,executionEnded:true});let writes=0;
 work.providers.github={authenticate:async()=>({host:source.host,account:source.account}),read:async()=>fact,availableActions:async()=>['comment','close'],performAction:async()=>{writes++;return {remoteId:'C_1'};},reconcileAction:async(_s,a)=>({state:'delivered',remoteId:a.remoteId,author:source.account,payloadHash:a.payloadHash,verified:true})};
 return {...f,work,item,writes:()=>writes};
}
test('platform preview/edit/cancel uses original owner card; forged form IDs do not select another action',async t=>{
 const f=await platformFixture(t);await f.gateway.management.actionForm(f.dmScope,f.item.id,'run-result');await f.click('生成完整预览',{body:'user edited actual content',stateAction:'none'});const first=f.card();assert.equal(f.writes(),0);assert.match(JSON.stringify(first.card),/user edited actual content/);assert.match(JSON.stringify(first.card),/god-action/);assert.match(JSON.stringify(first.card),/发布账号 actor/);assert.match(JSON.stringify(first.card),/CLI profile fixture/);
 await f.click('本人确认执行以上动作',{},first,{operator:{open_id:'other'}});await f.click('本人确认执行以上动作',{},first,{context:{open_chat_id:'forwarded',open_message_id:first.messageId}});assert.equal(f.writes(),0);
 await f.click('编辑并重新预览',{},first);await f.click('生成完整预览',{body:'second actual content',stateAction:'none',sourceId:'evil',id:'evil'});const edited=f.card();
 await f.click('本人确认执行以上动作',{},first);assert.equal(f.writes(),0);
 await f.click('本人确认执行以上动作',{},edited);assert.equal(f.writes(),1);await f.click('本人确认执行以上动作',{},edited);assert.equal(f.writes(),1);assert.match(f.store.externalActions().find(a=>a.state==='delivered').payload.body,/second actual content/);
 await assert.rejects(f.gateway.management.actionPreview(f.groupScope,f.store.externalDrafts()[0].id),/本人私聊/);
});
test('platform confirm activates only the precise private SDK receipt account chat message and person',async t=>{
 const {channelCallback}=await import('../src/channels/index.mjs');const f=await platformFixture(t),send=f.messenger.card;
 f.messenger.card=async(...args)=>({...await send(...args),receiptTarget:f.store.target('oc_actual')});
 const draft=await f.work.previewAction(f.item.id,'run-result',[{kind:'comment',body:'actual receipt'}]);await f.gateway.management.actionPreview(f.dmScope,draft.id);const card=f.card(),button=f.buttons(card).find(b=>b.text.content==='本人确认执行以上动作'),value=button.behaviors[0].value;
 const callback=overrides=>channelCallback({channel:'feishu',accountId:'app-a',...overrides.identity},{origin:{chatId:'oc_actual',messageId:card.messageId,actorId:'owner',scope:'private',...overrides.origin},action:{value},form:{}});
 for(const overrides of [{identity:{accountId:'app-b'}},{origin:{actorId:'other'}},{origin:{chatId:'dm'}},{origin:{chatId:'another'}},{origin:{messageId:'forwarded'}},{origin:{scope:'group'}},{origin:{topicId:'other-topic'}}]){await f.gateway.receiveCard(callback(overrides));await f.gateway.idle();assert.equal(f.writes(),0);}
 await f.gateway.receiveCard(callback({}));await f.gateway.idle();assert.equal(f.writes(),1);
 const next=await f.work.previewAction(f.item.id,'run-result',[{kind:'comment',body:'no receipt'}]);f.messenger.card=async(...args)=>{const r=await send(...args);delete r.receiptTarget;return r;};const size=f.gateway.management.actions.size;await assert.rejects(f.gateway.management.actionPreview(f.dmScope,next.id),/回执/);assert.equal(f.gateway.management.actions.size,size);
});

test('platform form selects exact provider option and previews the concrete target without enabling missing required fields',async t=>{
 const f=await platformFixture(t);f.work.providers.github.availableActions=async()=>[{kind:'comment',optionId:'comment'},{kind:'state-transition',optionId:'state:one',transitionId:'9000000000000000001',stateKey:'one',stateName:'First target',available:true},{kind:'state-transition',optionId:'state:two',transitionId:'9000000000000000002',stateKey:'two',stateName:'Second target',available:true},{kind:'state-transition',optionId:'state:blocked',transitionId:'9000000000000000003',stateKey:'blocked',stateName:'Missing target',available:false,missingRequired:[{key:'resolution'}]}];
 await f.gateway.management.actionForm(f.dmScope,f.item.id,'run-result');const form=JSON.stringify(f.card().card);assert.match(form,/First target/);assert.match(form,/Second target/);assert.match(form,/必填未完成/);assert.doesNotMatch(form,/state:blocked/);
 await f.click('生成完整预览',{body:'',stateAction:'state:two'});const preview=JSON.stringify(f.card().card);assert.match(preview,/Second target/);assert.match(preview,/9000000000000000002/);assert.doesNotMatch(preview,/目标：open/);assert.equal(f.writes(),0);
 const draft=f.store.externalDrafts().at(-1),action=f.store.externalAction(draft.actionIds[0]);assert.equal(action.providerData.optionId,'state:two');assert.equal(action.providerData.stateKey,'two');
});
