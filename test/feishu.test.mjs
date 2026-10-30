import { normalizeTarget } from '../src/target.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Feishu } from '../src/feishu.mjs';

 test('SDK lifecycle forwards events, rejects pending on fatal/close, and suppresses SDK errors', async t => {
  let options, dispatcher, release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = [];
  const client = { im: { v1: { message: {
    create: async request => { calls.push(request); if (JSON.parse(request.data.content).text === 'hold') await pending; return { code: 0, data: { message_id: 'om_sent' } }; },
    update: async () => { throw new Error('secret-token'); },
  } } } };
  const feishu = new Feishu({ appId: 'cli_0123456789abcdef', appSecret: 'fake', botOpenId: 'bot' }, {
    client, wsFactory: config => { options = config; return { start: async args => { dispatcher = args.eventDispatcher; }, close() {} }; },
  });
  const messages = [], cards = []; feishu.on('disconnect', () => {});
  t.after(() => { release(); feishu.close(); });
  await feishu.start(data => messages.push(data), data => cards.push(data));
  const invoke = (type, event) => dispatcher.invoke({ schema: '2.0', header: { event_type: type, event_id: 'fixture' }, event }, { needCheck: false });
  await invoke('im.message.receive_v1', { sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: { message_id: 'om_in', chat_id: 'oc_chat', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'hello' }), thread_id: 'omt_topic', root_id: 'om_root' } });
  assert.equal(messages[0].target.topicId, 'omt_topic');
  assert.equal(messages[0].text, 'hello');
  const card = { operator: { open_id: 'owner' }, context: { open_chat_id: 'oc_chat', open_message_id: 'om_card' }, action: { value: { god_action: 'approve', token: 't' } } };
  const toast = await invoke('card.action.trigger', card);
  assert.equal(cards[0].origin.actorId, 'owner');
  assert.equal(cards[0].origin.messageId, 'om_card');
  assert.equal(toast.toast.type, 'info');
  const formEvent = { ...card, action: { value: { god_action: 'manage', token: 'signed-action' }, form_value: { goal: '编辑后的摘要', task: '下一步任务' }, name: 'handoff_start' } };
  await invoke('card.action.trigger', formEvent);
  assert.deepEqual(cards[1].form, formEvent.action.form_value);
  assert.equal(cards[1].action.value.token, 'signed-action');
  assert.deepEqual(options.extraUaTags, ['channel']);
  const sent = await feishu.send('oc_chat', 'hello'); assert.equal(sent.messageId, 'om_sent'); assert.equal(sent.receiptTarget.chatId, 'oc_chat'); assert.equal(sent.receiptTarget.accountId, 'cli_0123456789abcdef');
  await assert.rejects(feishu.call('edit', { messageId: 'om_sent', text: 'x' }), /飞书发送失败/);
  const waiting = feishu.send('oc_chat', 'hold');
  await new Promise(resolve => setImmediate(resolve));
  options.onError(new Error('secret-token'));
  await assert.rejects(waiting, /飞书长连接失败/);
  await assert.rejects(feishu.send('oc_chat', 'later'), /不可用/);
  await invoke('im.message.receive_v1', { message: { message_type: 'text', content: '{"text":"late"}' } });
  assert.equal(messages.length, 1);
});

test('topic destination reaches transport for text, cards and progress; sibling output queues are independent', async () => {
  const feishu = new Feishu({});
  const calls = [];
  const a = { chatId: 'group', topicId: 'omt_a', rootMessageId: 'root_a' };
  const b = { chatId: 'group', topicId: 'omt_b', rootMessageId: 'root_b' };
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  feishu.call = async (method, params) => {
    calls.push({ method, params });
    if (params.text === 'hold') await barrier;
    if (method === 'openTopic') return { chatId: params.chatId, topicId: 'omt_new', rootMessageId: params.rootMessageId };
    return { messageId: `${params.topicId}-message` };
  };
  const pending = feishu.send(a, 'hold');
  await feishu.send(b, 'sibling');
  assert.equal(calls.at(-1).params.topicId, b.topicId);
  release(); await pending;
  await feishu.approval(a, 'token', 'details');
  assert.deepEqual(calls.at(-1), { method: 'approval', params: { ...a, token: 'token', text: 'details' } });
  await feishu.progress(a, 'same-turn', 'progress a');
  await feishu.progress(b, 'same-turn', 'progress b');
  await feishu.finish(a, 'same-turn', 'done a');
  assert.equal(calls.at(-1).params.messageId, 'omt_a-message');
  await feishu.finish(b, 'same-turn', 'done b');
  assert.equal(calls.at(-1).params.messageId, 'omt_b-message');
  await feishu.finish(a, 'no-progress-yet', 'done');
  assert.deepEqual(calls.at(-1), { method: 'send', params: { ...a, text: 'done' } });
  assert.deepEqual(await feishu.openTopic('group', 'root_new', 'welcome'), normalizeTarget({ chatId: 'group', topicId: 'omt_new', rootMessageId: 'root_new' }));
});

test('card updates reuse the destination queue and original message ID without sending a new message', async () => {
  const feishu = new Feishu({}), calls = [];
  const a = { chatId: 'group', topicId: 'topic-a', rootMessageId: 'root-a' }, b = { chatId: 'group', topicId: 'topic-b', rootMessageId: 'root-b' };
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  feishu.call = async (method, params) => { calls.push({ method, params }); if (params.text === 'hold') await hold; return { messageId: params.messageId ?? 'om_created' }; };
  const waiting = feishu.send(a, 'hold');
  const card = { schema: '2.0', config: { update_multi: true }, body: { elements: [] } };
  const update = feishu.updateCard(a, 'om_card_a', card, () => true);
  const receipt = await feishu.updateCard(b, 'om_card_b', card); assert.equal(receipt.messageId, 'om_card_b'); assert.deepEqual(receipt.receiptTarget, normalizeTarget(b));
  assert.equal(calls.some(call => call.params.messageId === 'om_card_a'), false);
  release(); await waiting; const updated = await update; assert.equal(updated.messageId, 'om_card_a'); assert.deepEqual(updated.receiptTarget, normalizeTarget(a));
  assert.equal(calls.at(-1).method, 'updateCard'); assert.equal(calls.at(-1).params.topicId, a.topicId);
  assert.equal(calls.at(-1).params.rootMessageId, a.rootMessageId); assert.equal(calls.at(-1).params.valid(), true);
});


test('image download transport carries message references without writing local paths', async () => {
  const feishu = new Feishu({}); let call;
  feishu.call = async (method, params) => { call = { method, params }; return { images: ['data:image/png;base64,iVBORw0KGgo='] }; };
  assert.deepEqual(await feishu.downloadImages('om_original', ['img_a']), ['data:image/png;base64,iVBORw0KGgo=']);
  assert.deepEqual(call, { method: 'downloadImages', params: { messageId: 'om_original', imageKeys: ['img_a'] } });
});

test('acknowledgement transport preserves the original incoming message', async () => {
  const feishu = new Feishu({}); const calls = [];
  feishu.call = async (method, params) => { calls.push({ method, params }); return {}; };
  await feishu.acknowledge('om_incoming');
  assert.deepEqual(calls, [{ method: 'acknowledge', params: { messageId: 'om_incoming' } }]);
});
