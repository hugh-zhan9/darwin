import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { createServer } from 'node:http';
import * as lark from '@larksuiteoapi/node-sdk';
import { normalizeEvent, markdownRows, splitMessage, approvalCard } from '../src/feishu/messages.ts';
import { imageDataUrl, Transport } from '../src/feishu/transport.ts';
import { Feishu } from '../src/feishu.mjs';
import { markdownCard } from '../src/scheduler.mjs';
import { managementCard, cardForm, cardInput, actionButton } from '../src/feishu/cards.mjs';

const pictures = JSON.parse(readFileSync(new URL('./fixtures/images.json', import.meta.url)));
const image = name => Buffer.from(pictures[name], 'base64');
const config = { appId: 'cli_0123456789abcdef', appSecret: 'fixture', botOpenId: 'bot' };
const target = { chatId: 'oc_chat', topicId: 'omt_topic', rootMessageId: 'om_root' };
function fixture() {
  const calls = [];
  const ok = async args => { calls.push(args); return { code: 0, data: { message_id: 'om_reply', thread_id: 'omt_topic', root_id: 'om_root', chat_id: 'oc_chat' } }; };
  const client = { im: { v1: { message: { create: ok, reply: ok, update: ok }, messageReaction: { create: ok }, messageResource: {
    get: async args => { calls.push(args); return { getReadableStream: () => Readable.from([image('png')]) }; },
  } } } };
  const transport = new Transport(config, { client, wsFactory: () => ({ start: async () => {}, close() {} }) });
  return { client, transport, calls, run: (method, params) => transport.execute(method, params, new AbortController().signal) };
}

test('TypeScript normalization matches frozen Python/Hermes fixtures including sender and routing', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/feishu-normalization.json', import.meta.url)));
  for (const { input, expected } of cases) {
    const actual = normalizeEvent(input, 'bot');
    assert.equal(actual.message.message_type, expected.message.message_type);
    assert.deepEqual(JSON.parse(actual.message.content), JSON.parse(expected.message.content));
    for (const key of ['thread_id', 'root_id', 'parent_id', 'chat_id', 'mentions']) assert.deepEqual(actual.message[key], expected.message[key]);
    assert.deepEqual(actual.sender, expected.sender);
  }
});
test('Markdown fences and Unicode chunks preserve readable content at boundaries', () => {
  assert.deepEqual(markdownRows('before\n```python\nprint(1)\n```\nafter').map(row => row[0].text), ['before', '```python\nprint(1)\n```', 'after']);
  assert.deepEqual(splitMessage(''), ['']);
  assert.deepEqual(splitMessage('😀'.repeat(3000)), ['😀'.repeat(3000)]);
  const unicode = splitMessage('😀'.repeat(6001));
  assert.ok(unicode.every(chunk => [...chunk].length <= 3000));
  assert.equal(unicode.join('').match(/😀/gu).length, 6001);
  const code = splitMessage('```python\n' + 'print(1)\n'.repeat(1000) + '```\nend');
  assert.ok(code.every(chunk => [...chunk].length <= 3000 && chunk.split('```').length % 2 === 1));
  assert.ok(code.at(-1).includes('end'));
  assert.equal(code.join('').match(/print\(1\)/g).length, 1000);
  const inline = splitMessage('a'.repeat(2800) + ' `' + 'hello '.repeat(50) + '` tail');
  assert.deepEqual(inline.map(chunk => chunk.split('`').length - 1), [0, 2]);
});

test('invalid appId fails explicitly instead of silently leaving the real SDK idle', async t => {
  const transport = new Transport({ ...config, appId: 'typo-app-id' });
  t.after(() => transport.close());
  await assert.rejects(transport.start(() => {}, () => {}), /appId 格式无效/);
  assert.equal(transport.ws.getConnectionStatus().state, 'idle');
});

test('production HTTP wrapper applies timeout and cancellation to token and message requests', async t => {
  const original = lark.defaultHttpInstance.defaults.adapter;
  const calls = []; let started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  lark.defaultHttpInstance.defaults.adapter = async request => {
    calls.push(request);
    if (request.url.includes('tenant_access_token')) return { status: 200, statusText: 'OK', headers: {}, config: request, data: { code: 0, tenant_access_token: 'production-fixture', expire: 3600 } };
    started();
    return new Promise((resolve, reject) => {
      if (request.signal.aborted) reject(new Error('cancelled'));
      else request.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
  };
  const transport = new Transport({ ...config, appId: 'cli_fedcba9876543210' }, { wsFactory: () => ({ start: async () => {}, close() {} }) });
  t.after(() => { transport.close(); lark.defaultHttpInstance.defaults.adapter = original; });
  const controller = new AbortController();
  const pending = transport.execute('send', { chatId: 'oc_chat', text: 'wait' }, controller.signal);
  const rejected = assert.rejects(pending);
  await requestStarted; controller.abort(); await rejected;
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.timeout === 15000 && call.signal.aborted));
});
test('static image decoding preserves all supported formats and rejects corrupt, oversized and animated images', async () => {
  for (const name of ['png', 'jpeg', 'webp', 'gif']) assert.equal(await imageDataUrl(image(name)), `data:image/${name};base64,${pictures[name]}`);
  const damaged = image('png'); damaged[29] ^= 1;
  const big = image('png'); big.writeUInt32BE(5000, 16); big.writeUInt32BE(5000, 20); big.writeUInt32BE(crc32(big.subarray(12, 29)), 29);
  for (const bytes of [Buffer.alloc(0), Buffer.from('<svg/>'), Buffer.from('not an image'), Buffer.alloc(5 * 1024 * 1024 + 1), damaged, image('png').subarray(0, 45), big,
    image('animated_gif'), image('animated_png'), image('animated_webp'), image('jpeg').subarray(0, 100), image('webp').subarray(0, 20)]) await assert.rejects(imageDataUrl(bytes));
});
test('topic creation, chunking, cards and updates retain their exact destination', async () => {
  const { run, calls } = fixture();
  assert.deepEqual(await run('openTopic', { chatId: 'oc_chat', rootMessageId: 'om_root', text: 'new' }), target);
  await run('send', { ...target, text: '中文 '.repeat(2500) });
  await run('approval', { ...target, token: 't', text: 'details' });
  assert.ok(calls.length > 3);
  for (const request of calls) {
    assert.equal(request.path.message_id, 'om_root');
    assert.equal(request.data.reply_in_thread, true);
    assert.ok(request.data.uuid);
  }
  assert.equal(calls.at(-1).data.msg_type, 'interactive');
  await run('edit', { messageId: 'om_progress', text: 'done' });
  assert.equal(calls.at(-1).path.message_id, 'om_progress');
  const actions = approvalCard('opaque', 'details').elements[1].actions;
  assert.deepEqual(actions.map(a => a.value), [{ god_action: 'approve', token: 'opaque' }, { god_action: 'deny', token: 'opaque' }]);
});
test('failed or misrouted replies are not retried or sent to the main chat', async () => {
  const { run, client, calls } = fixture();
  client.im.v1.message.reply = async args => { calls.push(args); return { code: 230019 }; };
  await assert.rejects(run('send', { ...target, text: 'private response' }));
  assert.equal(calls.length, 1);
  await assert.rejects(run('send', { chatId: 'oc_chat', topicId: 'omt_topic', text: 'missing root' }));
  assert.equal(calls.length, 1);
  client.im.v1.message.reply = async () => ({ code: 0, data: { message_id: 'om_wrong', thread_id: 'omt_wrong' } });
  await assert.rejects(run('send', { ...target, text: 'private response' }), /destination/);
  await assert.rejects(run('openTopic', { ...target, text: 'new' }), /identity/);
});
test('report cards reach owner and topic as JSON 2.0; oversized UTF-8 payloads never send', async () => {
  const { run, calls } = fixture();
  const card = markdownCard({ title: '报告', body: '# 概览\n\n| 日期 | 值 |\n| --- | --- |\n| 今天 | 1 |', footer: 'god' });
  await run('card', { chatId: 'ou_owner', card });
  assert.equal(calls[0].params.receive_id_type, 'open_id');
  assert.deepEqual(JSON.parse(calls[0].data.content), card);
  await run('card', { ...target, card });
  assert.equal(calls[1].path.message_id, target.rootMessageId);
  assert.equal(calls[1].data.reply_in_thread, true);
  assert.deepEqual(JSON.parse(calls[1].data.content), card);
  await assert.rejects(run('card', { chatId: 'ou_owner', card: { body: '字'.repeat(11000) } }), /Card too large/);
  assert.equal(calls.length, 2);
});

test('card PATCH keeps the exact message, shared mode and payload limits; invalid or failed updates never create messages', async () => {
  const { client, run, calls } = fixture(), patches = [];
  client.im.v1.message.patch = async request => { patches.push(request); return { code: 0, data: {} }; };
  const card = { schema: '2.0', config: { update_multi: true }, body: { elements: [{ tag: 'markdown', content: '第 2 页' }] } };
  assert.deepEqual(await run('updateCard', { ...target, messageId: 'om_original', card, valid: () => true }), { messageId: 'om_original' });
  assert.deepEqual(patches[0], { path: { message_id: 'om_original' }, data: { content: JSON.stringify(card) } });
  for (const override of [{ messageId: '../forged' }, { card: { ...card, config: {} } }, { card: { ...card, body: '字'.repeat(11000) } }, { valid: () => false }, { chatId: 'oc_chat', topicId: 'topic-only', rootMessageId: undefined }]) {
    await assert.rejects(run('updateCard', { ...target, messageId: 'om_original', card, ...override }));
  }
  assert.equal(patches.length, 1); assert.equal(calls.length, 0);
  client.im.v1.message.patch = async request => { patches.push(request); return { code: 999 }; };
  await assert.rejects(run('updateCard', { ...target, messageId: 'om_original', card }));
  assert.equal(patches.length, 2); assert.equal(calls.length, 0);
});
test('file messages normalize and bounded downloads use original resource IDs', async () => {
  const data = normalizeEvent({ message: { message_type: 'file', content: JSON.stringify({ file_key: 'file_x', file_name: 'data.csv' }) } }, 'bot');
  assert.deepEqual(JSON.parse(data.message.content).files, [{ key: 'file_x', name: 'data.csv' }]);
  const { run, calls, client } = fixture();
  client.im.v1.messageResource.get = async args => { calls.push(args); return { getReadableStream: () => Readable.from([Buffer.from('a,1')]) }; };
  assert.deepEqual(await run('downloadFiles', { messageId: 'om_source', files: [{ key: 'file_x', name: 'data.csv' }] }), { files: [{ name: 'data.csv', bytes: Buffer.from('a,1') }] });
  assert.deepEqual(calls[0].path, { message_id: 'om_source', file_key: 'file_x' });
  assert.equal(calls[0].params.type, 'file');
  await assert.rejects(run('downloadFiles', { messageId: 'om_source', files: [{ key: '../../x', name: 'data.csv' }] }));
  client.im.v1.messageResource.get = async () => ({ getReadableStream: () => Readable.from([Buffer.alloc(10 * 1024 * 1024 + 1)]) });
  await assert.rejects(run('downloadFiles', { messageId: 'om_source', files: [{ key: 'file_x', name: 'data.csv' }] }));
});
test('image requests use incoming IDs, reject invalid refs, serialize batches and fail atomically', async () => {
  const { run, calls, client } = fixture();
  const p = { messageId: 'om_original', imageKeys: ['img_a', 'img_b'] };
  const result = await run('downloadImages', p);
  assert.equal(result.images.length, 2);
  assert.deepEqual(calls.map(c => c.path), [{ message_id: 'om_original', file_key: 'img_a' }, { message_id: 'om_original', file_key: 'img_b' }]);
  assert.ok(calls.every(c => c.params.type === 'image'));
  for (const keys of [[], ['img_a', 'img_a'], Array.from({ length: 6 }, (_, i) => `img_${i}`), ['https://example.test'], ['../../secret']]) await assert.rejects(run('downloadImages', { ...p, imageKeys: keys }));
  assert.equal(calls.length, 2);
  client.im.v1.messageResource.get = async args => { calls.push(args); return { getReadableStream: () => Readable.from([args.path.file_key === 'img_a' ? image('png') : Buffer.from('error json')]) }; };
  await assert.rejects(run('downloadImages', p));
  assert.equal(calls.length, 4);
  let active = 0, max = 0;
  client.im.v1.messageResource.get = async () => ({ getReadableStream: () => Readable.from((async function* () { active++; max = Math.max(max, active); await new Promise(r => setImmediate(r)); yield image('png'); active--; })()) });
  await Promise.all([run('downloadImages', p), run('downloadImages', p)]);
  assert.equal(max, 1);
});
test('Get acknowledgement validates original message ID and does not retry', async () => {
  const { run, calls, client } = fixture();
  assert.deepEqual(await run('acknowledge', { messageId: 'om_original' }), {});
  assert.deepEqual(calls[0], { path: { message_id: 'om_original' }, data: { reaction_type: { emoji_type: 'Get' } } });
  for (const messageId of ['', 'omt_topic', '../../messages', null]) await assert.rejects(run('acknowledge', { messageId }));
  assert.equal(calls.length, 1);
  client.im.v1.messageReaction.create = async args => { calls.push(args); return { code: 999 }; };
  await assert.rejects(run('acknowledge', { messageId: 'om_original' }));
  assert.equal(calls.length, 2);
});
test('real Node SDK emits HTTP contracts with channel UA, token, topic, update, resource and no retry', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : {}, headers: req.headers });
    if (req.url.includes('/resources/')) { res.end(image('png')); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 'fixture-token', expire: 3600 }
      : req.url.includes('/reactions') ? { code: 0, data: { reaction_id: 'reaction' } }
      : req.url.includes('/reply') ? { code: 0, data: { message_id: 'om_reply', thread_id: 'omt_topic', root_id: 'om_root', chat_id: 'oc_chat' } }
      : req.method === 'PATCH' ? { code: 0, data: {} }
      : req.method === 'PUT' ? { code: 0, data: { message_id: 'om_progress' } } : { code: 999, msg: 'fixture error' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const client = new lark.Client({ ...config, appId: `fixture-${server.address().port}`, domain: `http://127.0.0.1:${server.address().port}`, extraUaTags: ['channel'], logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} } });
  const transport = new Transport(config, { client, wsFactory: () => ({ start: async () => {}, close() {} }) });
  t.after(() => transport.close());
  const run = (method, p) => transport.execute(method, p, new AbortController().signal);
  await run('openTopic', { ...target, text: 'new' });
  await run('send', { ...target, text: '# heading\n```js\nhello\n```\nafter' });
  const interactive = managementCard('交接预览', [cardForm('draft', [cardInput('goal', '目标', '中文摘要', { multiline: true, required: true }), actionButton('开始', 'fixture-token', { name: 'start', submit: true })])]);
  interactive.config.update_multi = true;
  await run('card', { ...target, card: interactive });
  const dashboard = { ...interactive, config: { ...interactive.config, update_multi: true } };
  assert.deepEqual(await run('updateCard', { ...target, messageId: 'om_reply', card: dashboard }), { messageId: 'om_reply' });
  await run('edit', { messageId: 'om_progress', text: 'done' });
  await run('acknowledge', { messageId: 'om_original' });
  await run('downloadImages', { messageId: 'om_original', imageKeys: ['img_a'] });
  await assert.rejects(run('send', { chatId: 'oc_chat', text: 'fail once' }));
  const replies = requests.filter(r => r.url.includes('/reply'));
  assert.ok(replies.every(r => r.url === '/open-apis/im/v1/messages/om_root/reply' && r.body.reply_in_thread && r.body.uuid));
  assert.ok(replies.every(r => r.headers.authorization === 'Bearer fixture-token' && r.headers['user-agent'].includes('channel')));
  const cardRequest = replies.find(r => r.body.msg_type === 'interactive');
  assert.deepEqual(JSON.parse(cardRequest.body.content), interactive);
  const patch = requests.find(request => request.method === 'PATCH');
  assert.equal(patch.url, '/open-apis/im/v1/messages/om_reply');
  assert.deepEqual(patch.body, { content: JSON.stringify(dashboard) });
  assert.ok(requests.some(r => r.method === 'PUT' && r.url === '/open-apis/im/v1/messages/om_progress'));
  assert.ok(requests.some(r => r.url === '/open-apis/im/v1/messages/om_original/reactions' && r.body.reaction_type.emoji_type === 'Get'));
  assert.ok(requests.some(r => r.url === '/open-apis/im/v1/messages/om_original/resources/img_a?type=image'));
  assert.equal(requests.filter(r => r.url.startsWith('/open-apis/im/v1/messages?')).length, 1);
});
test('close and timeout reject waiting calls and prevent later chunks from being sent', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const client = { im: { v1: { message: { create: async () => { calls++; await barrier; return { code: 0, data: { message_id: 'om_sent' } }; } } } } };
  const feishu = new Feishu({ ...config, transportTimeoutMs: 20 }, { client, wsFactory: () => ({ start: async () => {}, close() {} }) });
  feishu.on('disconnect', () => {}); t.after(() => { release(); feishu.close(); });
  await feishu.start(() => {}, () => {});
  await assert.rejects(feishu.send('oc_chat', 'x'.repeat(7000)), /超时/);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  feishu.close(); await assert.rejects(feishu.send('oc_chat', 'next'), /不可用/);
});

test('card update timeout does not retry PATCH or fall back to sending a new card after a late response', async t => {
  let release, patches = 0, creates = 0;
  const hold = new Promise(resolve => { release = resolve; });
  const client = { im: { v1: { message: {
    patch: async () => { patches++; await hold; return { code: 0, data: {} }; },
    create: async () => { creates++; return { code: 0, data: { message_id: 'om_new' } }; },
  } } } };
  const feishu = new Feishu({ ...config, transportTimeoutMs: 20 }, { client, wsFactory: () => ({ start: async () => {}, close() {} }) });
  feishu.on('disconnect', () => {}); t.after(() => { release(); feishu.close(); });
  await feishu.start(() => {}, () => {});
  const card = { schema: '2.0', config: { update_multi: true }, body: { elements: [] } };
  await assert.rejects(feishu.updateCard('oc_chat', 'om_original', card, () => true), /超时/);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(patches, 1); assert.equal(creates, 0); assert.equal(feishu.pending.size, 0);
});

test('files upload once then reply to exact topic; invalid target, failed upload or changed authorization never sends', async () => {
  const { run, calls, client } = fixture();
  const uploads = [];
  client.im.v1.file = { create: async args => { uploads.push(args); return { file_key: 'file_export' }; } };
  const file = { name: '报告.xlsx', bytes: Buffer.from([0, 255, 23]) };
  assert.deepEqual(await run('sendFile', { ...target, file, valid: () => true }), { messageId: 'om_reply', chatId: 'oc_chat' });
  assert.deepEqual(uploads[0], { data: { file_type: 'stream', file_name: '报告.xlsx', file: file.bytes } });
  assert.equal(calls[0].data.msg_type, 'file'); assert.equal(calls[0].data.content, '{"file_key":"file_export"}');
  assert.equal(calls[0].path.message_id, target.rootMessageId); assert.equal(calls[0].data.reply_in_thread, true);
  for (const p of [{ chatId: 'oc_chat', topicId: 'omt_bad' }, { ...target, valid: () => false }, { ...target, file: { name: '../secret', bytes: file.bytes } }, { ...target, file: { name: 'empty', bytes: Buffer.alloc(0) } }]) await assert.rejects(run('sendFile', { file, valid: () => true, ...p }));
  assert.equal(uploads.length, 1);
  client.im.v1.file.create = async args => { uploads.push(args); return null; };
  await assert.rejects(run('sendFile', { ...target, file, valid: () => true }));
  assert.equal(calls.length, 1);
  let valid = true;
  client.im.v1.file.create = async args => { uploads.push(args); valid = false; return { file_key: 'late' }; };
  await assert.rejects(run('sendFile', { ...target, file, valid: () => valid }));
  assert.equal(calls.length, 1);
  client.im.v1.file.create = async args => { uploads.push(args); return { file_key: 'file_export' }; };
  client.im.v1.message.reply = async args => { calls.push(args); return { code: 999 }; };
  await assert.rejects(run('sendFile', { ...target, file, valid: () => true }));
  assert.equal(calls.length, 2); assert.equal(uploads.length, 4);
});

test('upload timeout and explicit cancellation prevent late file messages', async t => {
  for (const explicit of [false, true]) {
    let release, started;
    const barrier = new Promise(resolve => { release = resolve; }), uploading = new Promise(resolve => { started = resolve; });
    const sent = [];
    const client = { im: { v1: { file: { create: async () => { started(); await barrier; return { file_key: 'late' }; } }, message: { create: async request => { sent.push(request); return { code: 0, data: { message_id: 'om_late' } }; } } } } };
    const feishu = new Feishu({ ...config, transportTimeoutMs: 20 }, { client, wsFactory: () => ({ start: async () => {}, close() {} }) });
    feishu.on('disconnect', () => {}); t.after(() => { release(); feishu.close(); });
    await feishu.start(() => {}, () => {});
    const controller = new AbortController();
    const waiting = feishu.sendFile('oc_chat', { name: 'report.csv', bytes: Buffer.from('data') }, () => true, controller.signal);
    const rejected = assert.rejects(waiting, explicit ? /取消/ : /超时/);
    await uploading; if (explicit) controller.abort(); await rejected;
    release(); await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(sent, []);
  }
});

test('real Feishu SDK uploads multipart bytes and sends downloadable file messages in private and topic', async t => {
  const requests = [], binary = Buffer.from([0, 255, 30, 13, 10, 40]);
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    requests.push({ url: req.url, headers: req.headers, bytes });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 'file-fixture-token', expire: 3600 }
      : req.url === '/open-apis/im/v1/files' ? { code: 0, data: { file_key: 'file_fixture' } }
      : { code: 0, data: { message_id: 'om_file', thread_id: 'omt_topic' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const client = new lark.Client({ ...config, appId: `file-fixture-${server.address().port}`, domain: `http://127.0.0.1:${server.address().port}`, logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} } });
  const transport = new Transport(config, { client, wsFactory: () => ({ start: async () => {}, close() {} }) });
  t.after(() => transport.close());
  for (const destination of [{ chatId: 'oc_private' }, target, { chatId: 'ou_owner' }]) await transport.execute('sendFile', { ...destination, file: { name: '报告 空格.xlsx', bytes: binary }, valid: () => true }, new AbortController().signal);
  const uploads = requests.filter(r => r.url === '/open-apis/im/v1/files');
  assert.equal(uploads.length, 3);
  for (const upload of uploads) {
    assert.match(upload.headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.equal(upload.headers.authorization, 'Bearer file-fixture-token');
    assert.ok(upload.bytes.includes(binary)); assert.ok(upload.bytes.includes(Buffer.from('报告 空格.xlsx')));
    assert.match(upload.bytes.toString(), /name="file_type"\r\n\r\nstream/);
  }
  const messages = requests.filter(r => r.url.includes('/messages')).map(r => ({ ...r, body: JSON.parse(r.bytes) }));
  assert.equal(messages.length, 3); assert.equal(messages[0].body.receive_id, 'oc_private');
  assert.equal(messages[2].body.receive_id, 'ou_owner'); assert.match(messages[2].url, /receive_id_type=open_id/);
  assert.equal(messages[1].url, '/open-apis/im/v1/messages/om_root/reply'); assert.equal(messages[1].body.reply_in_thread, true);
  assert.ok(messages.every(r => r.body.msg_type === 'file' && r.body.content === '{"file_key":"file_fixture"}'));
});

test('doctor auth uses the real SDK token contract without opening sockets or sending messages', async t => {
  const urls = [];
  const server = createServer(async (req, res) => {
    urls.push(req.url); const chunks = []; for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { app_id: 'cli_1234567890abcdef', app_secret: 'fixture-secret' });
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ code: 0, tenant_access_token: 'secret-token', expire: 3600 }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const config = { appId: 'cli_1234567890abcdef', appSecret: 'fixture-secret', botOpenId: 'ou_bot' };
  const client = new lark.Client({ ...config, domain: `http://127.0.0.1:${server.address().port}`, logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} } });
  let connections = 0;
  const transport = new Transport(config, { client, wsFactory: () => ({ start: async () => { connections++; }, close() {} }) });
  t.after(() => transport.close());
  assert.deepEqual(await transport.execute('health', {}, new AbortController().signal), { authenticated: true });
  // The SDK obtains its cached token before the explicit credential probe. Both calls are auth-only.
  assert.deepEqual(urls, Array(2).fill('/open-apis/auth/v3/tenant_access_token/internal')); assert.equal(connections, 0);
});
