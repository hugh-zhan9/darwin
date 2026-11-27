import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Channels, isChannelCallback, isChannelMessage } from '../src/channels/index.mjs';
import { CHANNEL_SPECS, channelOverview } from '../src/channels/registry.mjs';
import { TelegramChannel, renderCardToTelegram } from '../src/channels/telegram.mjs';
import { actionButton, buttonRow, markdownCard } from '../src/feishu/cards.mjs';

const token = '123:secret-test-token';
const apiBase = 'https://telegram.test';
const owner = { id: 10 };
const bot = { id: 77, username: 'darwin_bot', first_name: 'Darwin' };
const privateChat = { id: owner.id, type: 'private' };
const group = { id: -20, type: 'supergroup' };
const target = { channel: 'telegram', accountId: 'default', chatId: String(owner.id), scope: 'private' };
const payload = result => Response.json({ ok: true, result });

function fixture(t, route) {
  const calls = [];
  const events = new EventEmitter();
  const updates = [];
  let pendingPoll;
  let pollSignal;
  let messageId = 100;
  const config = { apiBase: `${apiBase}/`, enabled: true, ownerChatId: owner.id, allowedGroupIds: [group.id] };
  const channel = new TelegramChannel({ config, token, pollIntervalMs: 5, log: message => events.emit('log', message),
    async fetchFn(url, options) {
      const method = url.slice(url.lastIndexOf('/') + 1);
      const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
      calls.push({ url, method, body, options });
      const response = route?.(method, body, url);
      if (response) return response;
      switch (method) {
        case 'getMe': return payload(bot);
        case 'getUpdates': {
          pollSignal = options.signal;
          if (updates.length) return payload(updates.splice(0));
          return new Promise((resolve, reject) => {
            const abort = () => reject(new Error('aborted'));
            pollSignal.addEventListener('abort', abort, { once: true });
            pendingPoll = () => {
              pollSignal.removeEventListener('abort', abort);
              pendingPoll = undefined;
              resolve(payload(updates.splice(0)));
            };
            events.emit('poll', body);
          });
        }
        case 'answerCallbackQuery': return payload(true);
        case 'sendMessage': case 'sendDocument': return payload({ message_id: ++messageId });
        case 'editMessageText': return payload({ message_id: Number(body.message_id) });
        default: throw new Error(`Unexpected route ${url}`);
      }
    }
  });
  t.after(() => channel.close());
  return { calls, channel, config, events, get pollSignal() { return pollSignal; },
    push(...batch) { updates.push(...batch); pendingPoll?.(); } };
}

test('Telegram verifies getMe, normalizes long-poll updates, filters chats and aborts on close', async t => {
  const f = fixture(t);
  const received = [];
  assert.equal(f.channel.connectionStatus(), 'not_started');
  assert.deepEqual(await f.channel.probe(), { id: 77, username: 'darwin_bot', firstName: 'Darwin' });
  await f.channel.start(message => received.push(message), assert.fail);
  assert.equal(f.channel.connectionStatus(), 'connected');
  const drained = once(f.events, 'poll', { signal: AbortSignal.timeout(1000) });
  const update = (update_id, chat, body, from = owner) => ({ update_id, message: { message_id: 1, chat, from, date: 1700000000, ...body } });
  f.push(
    update(1, privateChat, { text: 'hello' }),
    update(2, group, { caption: '@Darwin_Bot look', photo: [{ width: 400, height: 400, file_id: 'big' }, { width: 40, height: 40, file_id: 'small' }] }, { id: 99 }),
    update(3, group, { document: { file_id: 'doc' }, reply_to_message: { from: bot } }),
    update(4, group, { text: '@darwin_bot_extra' }),
    update(5, { type: 'private', id: 42 }, { text: 'ignore' }),
    update(6, { type: 'group', id: -42 }, { text: '@darwin_bot ignore' }),
    update(7, group, { text: 'ignore bot' }, { id: 99, is_bot: true })
  );
  assert.deepEqual((await drained)[0], { offset: 8, timeout: 25, allowed_updates: ['message', 'callback_query'] });
  assert.equal(received.length, 4);
  assert.ok(received.every(isChannelMessage));
  assert.deepEqual(received[0].target, target);
  assert.equal(received[0].text, 'hello');
  assert.equal(received[0].createdAt, '2023-11-14T22:13:20.000Z');
  assert.notEqual(received[0].messageId, received[1].messageId);
  assert.equal(received[1].senderId, '99');
  assert.equal(received[1].chatType, 'group');
  assert.equal(received[1].mentioned, true);
  assert.deepEqual(received[1].imageKeys, ['big']);
  assert.equal(received[2].mentioned, true);
  assert.deepEqual(received[2].files, [{ key: 'doc', name: 'file' }]);
  assert.equal(received[3].mentioned, false);
  f.channel.close();
  assert.equal(f.pollSignal.aborted, true);
  assert.equal(f.channel.connectionStatus(), 'stopped');
});

test('Telegram renders the Feishu card and only dispatches an acknowledged, origin-bound callback', async t => {
  const f = fixture(t);
  const card = markdownCard({ title: 'Review', body: 'plain text' });
  card.body.elements.push(buttonRow(actionButton('Confirm', 'workbench-token')));
  assert.deepEqual(renderCardToTelegram(card, () => 'short-token'), {
    text: 'Review\n\nplain text', reply_markup: { inline_keyboard: [[{ text: 'Confirm', callback_data: 'short-token' }]] }
  });
  const received = [];
  await f.channel.start(assert.fail, callback => {
    assert.equal(f.calls.at(-1).method, 'answerCallbackQuery');
    received.push(callback);
  });
  const receipt = await f.channel.card(target, card);
  const callbackData = f.calls.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data;
  assert.ok(Buffer.byteLength(callbackData) <= 64);
  assert.ok(!callbackData.includes('workbench-token'));
  const query = (update_id, data, chat = privateChat, from = owner, id = Number(receipt.messageId)) => ({
    update_id, callback_query: { id: `q${update_id}`, data, from, message: { chat, message_id: id } }
  });
  let drained = once(f.events, 'poll', { signal: AbortSignal.timeout(1000) });
  f.push(query(1, 'unregistered'), query(2, callbackData, group), query(3, callbackData, privateChat, { id: 99 }),
    query(4, callbackData, privateChat, owner, 999), query(5, callbackData));
  await drained;
  assert.equal(f.calls.filter(call => call.method === 'answerCallbackQuery').length, 5);
  assert.equal(received.length, 1);
  assert.ok(isChannelCallback(received[0]));
  assert.deepEqual(received[0].origin, { ...target, actorId: '10', messageId: receipt.messageId });
  assert.deepEqual(received[0].action.value, { god_action: 'manage', token: 'workbench-token' });
  assert.deepEqual(await f.channel.updateCard(target, receipt.messageId, card), receipt);
  const newData = f.calls.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data;
  assert.notEqual(newData, callbackData);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 30 * 60 * 1000 + 1);
  drained = once(f.events, 'poll', { signal: AbortSignal.timeout(1000) });
  f.push(query(6, callbackData), query(7, newData));
  await drained;
  clock.mock.restore();
  assert.equal(received.length, 1);
});

test('Telegram splits text at safe boundaries and rechecks authorization before each write', async t => {
  const f = fixture(t);
  const text = `${'a'.repeat(3999)}😀${'b'.repeat(4001)}`;
  const receipt = await f.channel.send(target, text);
  assert.deepEqual(receipt, { messageId: '103' });
  const chunks = f.calls.map(call => call.body.text);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every(chunk => chunk.length <= 4000));
  assert.ok(chunks[1].startsWith('😀'));
  let authorized = 0;
  await assert.rejects(f.channel.send(target, text, () => ++authorized === 1), /授权已变化/);
  assert.equal(f.calls.length, 4);
  await assert.rejects(f.channel.send(target, 'blocked', undefined, AbortSignal.abort()), /已取消/);
  assert.equal(f.calls.length, 4);
  const card = markdownCard({ title: 'Long', body: text });
  card.body.elements.push(actionButton('OK', 'ok'));
  await f.channel.card(target, card);
  assert.equal(f.calls.slice(4).map(call => call.body.text).join(''), `Long\n\n${text}`);
  assert.ok(f.calls.slice(4, -1).every(call => !call.body.reply_markup));
  assert.equal(f.calls.at(-1).body.reply_markup.inline_keyboard[0][0].text, 'OK');
});

test('Telegram throttles concurrent progress and finishes by editing the same message', async t => {
  const f = fixture(t);
  let now = 1000;
  const clock = t.mock.method(Date, 'now', () => now);
  await Promise.all([f.channel.progress(target, 'job', 'starting'), f.channel.progress(target, 'job', 'too early')]);
  assert.equal(f.calls.length, 1);
  now += 1500;
  await f.channel.progress(target, 'job', 'running');
  await f.channel.finish(target, 'job', 'done');
  assert.deepEqual(f.calls.map(call => [call.method, call.body.message_id, call.body.text]), [
    ['sendMessage', undefined, 'starting'], ['editMessageText', '101', 'running'], ['editMessageText', '101', 'done']
  ]);
  await f.channel.progress(target, 'next', 'starting');
  assert.equal(f.channel.progressMessages.size, 1);
  f.channel.close();
  assert.equal(f.channel.progressMessages.size, 0);
  clock.mock.restore();
});

test('Telegram uploads local files, downloads images and attachments, and caps streamed bytes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-telegram-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'export.txt');
  writeFileSync(path, 'export');
  const f = fixture(t, (method, body) => {
    if (method === 'getFile') return payload({ file_path: `files/${body.file_id}`, ...(body.file_id === 'oversized' ? { file_size: 11 * 1024 * 1024 } : {}) });
    if (method === 'img') return new Response(Buffer.from('image'), { headers: { 'content-type': 'image/png' } });
    if (method === 'doc') return new Response(Buffer.from('document'));
    if (method === 'large') return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(5 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    } }));
  });
  assert.deepEqual(await f.channel.sendFile(target, { path }), { messageId: '101' });
  const upload = f.calls[0];
  assert.equal(upload.method, 'sendDocument');
  assert.equal(upload.options.method, 'POST');
  assert.equal(upload.options.headers, undefined);
  assert.equal(upload.body.get('chat_id'), '10');
  assert.equal(upload.body.get('document').name, 'export.txt');
  assert.equal(await upload.body.get('document').text(), 'export');
  assert.deepEqual(await f.channel.downloadImages('1', ['img']), ['data:image/png;base64,aW1hZ2U=']);
  assert.deepEqual(await f.channel.downloadFiles('1', [{ key: 'doc', name: 'remote.txt' }]), [{ name: 'remote.txt', bytes: Buffer.from('document') }]);
  assert.ok(f.calls.some(call => call.url === `${apiBase}/file/bot${token}/files/img`));
  await assert.rejects(f.channel.downloadImages('1', ['large']), /大小限制/);
  await assert.rejects(f.channel.downloadFiles('1', [{ key: 'oversized', name: 'large' }]), /大小限制/);
  assert.equal(f.calls.at(-1).method, 'getFile');
});

test('Telegram recovers a failed poll and channel overview never returns secrets', async t => {
  let polls = 0;
  const f = fixture(t, method => {
    if (method === 'getUpdates' && ++polls === 1) return Response.json({ ok: false, description: token });
    if (method === 'error') throw new Error(token);
  });
  const channels = new Channels([f.channel]);
  const config = { appId: 'feishu-id', ownerOpenId: 'owner', botOpenId: 'bot', channels: { telegram: f.config } };
  const env = { TELEGRAM_BOT_TOKEN: token, FEISHU_APP_SECRET: 'secret-feishu' };
  const overview = () => channelOverview(config, channels, env);
  assert.deepEqual(overview().map(item => [item.id, item.status]), [['feishu', 'not_started'], ['telegram', 'not_started'], ['qq', 'planned'], ['wechat', 'planned']]);
  assert.equal(overview()[0].configured, true);
  assert.equal(overview()[1].configured, true);
  assert.equal(overview()[1].accountId, 'default');
  assert.deepEqual(CHANNEL_SPECS.telegram.requiredEnv, ['TELEGRAM_BOT_TOKEN']);
  assert.doesNotMatch(JSON.stringify(overview()), /secret/);
  await assert.rejects(f.channel.api('error', {}), error => !error.message.includes(token) && error.cause === undefined);
  const logged = once(f.events, 'log', { signal: AbortSignal.timeout(1000) });
  const retried = once(f.events, 'poll', { signal: AbortSignal.timeout(1000) });
  await f.channel.start(assert.fail, assert.fail);
  assert.doesNotMatch((await logged)[0], /secret/);
  assert.equal(overview()[1].status, 'reconnecting');
  await retried;
  assert.equal(polls, 2);
  f.channel.close();
  assert.equal(overview()[1].status, 'stopped');
});
