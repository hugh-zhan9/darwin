import test from 'node:test';
import assert from 'node:assert/strict';
import { managementFixture } from './fixtures/management.mjs';

const groupOwner = { senderId: 'owner', chatType: 'group' };

test('private help and menu open the same quick actions, with full commands available by button or text', async t => {
  const f = managementFixture(t);
  for (const command of ['/help', '/menu']) {
    await f.input(command);
    const item = f.card(), { card } = item;
    assert.equal(card.schema, '2.0');
    assert.equal(card.header.title.content, '私聊使用帮助');
    assert.deepEqual(card.body.elements.map(element => element.tag), ['markdown', 'column_set', 'column_set']);
    assert.match(card.body.elements[0].content, /\/agent \[名称\].*\/cc/);
    assert.doesNotMatch(card.body.elements[0].content, /\/tasks|\/evolve/);
    assert.deepEqual(f.buttons(item).map(button => button.text.content), ['新建会话', '切换 Agent', '会话中心', '任务面板', '研发工作台', '查看全部命令']);
    assert.equal(f.buttons(item)[0].type, 'primary');
  }
  const menu = f.card();
  await f.click('新建会话', {}, menu);
  assert.equal(f.card().card.header.title.content, '开始新任务');
  await f.click('切换 Agent', {}, menu);
  assert.equal(f.card().card.header.title.content, '切换 Agent');
  await f.click('查看全部命令', {}, menu);
  const full = f.card().card;
  assert.equal(full.header.title.content, '私聊完整命令');
  assert.match(full.body.elements[0].content, /\/tasks run/);
  await f.input('/help all');
  assert.deepEqual(f.card().card, full);
  await f.input('/help all', 'group', groupOwner);
  assert.equal(f.card().card.header.title.content, '群聊完整命令');
  assert.match(f.card().card.body.elements[0].content, /\/end 会话ID/);
});

test('private agent picker switches only from the owner’s card and preserves plain-text /cc', async t => {
  const f = managementFixture(t);
  f.agents.find(agent => agent.id === 'pi').available = false;
  await f.input('/agent');
  const item = f.card();
  assert.equal(item.card.header.title.content, '切换 Agent');
  assert.match(item.card.body.elements[0].content, /当前 Agent：codex/);
  assert.deepEqual(f.buttons(item).map(button => [button.text.content, button.type]), [['codex（当前）', 'primary'], ['claude', 'default']]);
  await f.click('claude', {}, item, { operator: { open_id: 'member' } });
  assert.equal(f.store.selected('dm'), 'codex');
  await f.click('claude', {}, item);
  assert.equal(f.store.selected('dm'), 'claude');
  assert.match(f.card().card.body.elements[0].content, /已切换到 claude/);
  await f.input('/cc');
  assert.equal(f.output.at(-1).kind, 'text');
  assert.match(f.output.at(-1).text, /当前 agent：claude/);
  await f.input('/agent codex');
  assert.equal(f.store.selected('dm'), 'codex');
});

test('group agent alias sets only the default for new topics', async t => {
  const f = managementFixture(t), row = await f.add();
  const target = f.bindTopic(row);
  await f.input('/agent pi', 'group', groupOwner);
  assert.equal(f.store.groupAgent('group'), 'pi');
  assert.equal(f.store.selected(target), 'codex');
  await assert.rejects(f.input('/agent pi', target, groupOwner), /群话题固定/);
});

test('/end detaches private and group sessions using the same routes as /death', async t => {
  const f = managementFixture(t), privateRow = await f.add(), groupRow = await f.add();
  f.store.bind('dm', privateRow.id);
  const target = f.bindTopic(groupRow);
  await f.input('/end');
  assert.equal(f.store.binding('dm'), undefined);
  assert.match(f.card().card.body.elements[0].content, /已解除绑定/);
  await assert.rejects(f.input('/end', target, groupOwner), /回到群主消息流/);
  assert.equal(f.store.binding(target), groupRow.id);
  await f.input(`/end ${groupRow.id}`, 'group', groupOwner);
  assert.equal(f.store.binding(target), undefined);
  assert.equal(f.store.group('group'), 'p');
  assert.match(f.card().card.body.elements[0].content, /已解除绑定/);
});

test('group bind picker is owner-only, bound to its original card, and cannot overwrite a binding', async t => {
  const f = managementFixture(t);
  await assert.rejects(f.input('/bind', 'group', { ...groupOwner, senderId: 'member' }), /用法/);
  assert.equal(f.output.length, 0);
  await f.input('/bind', 'group', groupOwner);
  const item = f.card();
  assert.equal(item.card.header.title.content, '绑定项目');
  assert.equal(item.target.scope, 'group');
  assert.deepEqual(f.buttons(item).map(button => button.text.content), ['p', 'q']);
  await f.click('q', {}, item, { operator: { open_id: 'member' } });
  await f.click('q', {}, item, { context: { open_chat_id: 'other-group', open_message_id: item.messageId } });
  assert.equal(f.store.group('group'), undefined);
  assert.equal(f.store.group('other-group'), undefined);
  await f.click('q', {}, item);
  assert.equal(f.store.group('group'), 'q');
  assert.match(f.card().card.body.elements[0].content, /此群已绑定项目 q/);
  await f.click('p', {}, item);
  assert.equal(f.store.group('group'), 'q');
  assert.match(f.card().card.body.elements[0].content, /管理入口或表单已失效/);
  await assert.rejects(f.input('/bind', 'group', groupOwner), /用法/);
});
