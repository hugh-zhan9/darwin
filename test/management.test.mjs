import test from 'node:test';
import assert from 'node:assert/strict';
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
    for (let i = 0; i < 7; i++) f.store.createRun({ id: `run-${i}`, project: 'p', backend: 'codex', source: 'chat', target: { chatId: 'group', topicId: 'topic' }, state: i < 3 ? 'queued' : 'completed', startedAt: Date.now() });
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
