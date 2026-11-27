import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWechatQr, createWechatConnector, startWechatQr } from '../src/channels/wechat.mjs';

function mock(...results) {
  const calls = [];
  async function fetchImpl(url, options) {
    calls.push({ url: new URL(url), ...options, body: options.body ? JSON.parse(options.body) : null });
    assert.ok(results.length, 'unexpected fetch');
    const next = results.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.payload ?? next), { status: next.httpStatus ?? 200 });
  }
  return { calls, fetchImpl };
}

const accountId = 'test-bot@im.bot';
const baseUrl = 'https://ilinkai.weixin.qq.com';
const token = 'test-secret-token';

test('requests the documented self-bind QR and polls with an encoded id, without authentication', async () => {
  const qrId = 'encoded+#/ value', qrContent = 'https://example.invalid/qr/test';
  const { calls, fetchImpl } = mock({ qrcode: qrId, qrcode_img_content: qrContent }, { status: 'wait' }, { status: 'scaned' },
    { status: 'confirmed', bot_token: token, ilink_bot_id: accountId, baseurl: baseUrl + '/' });
  assert.deepEqual(await startWechatQr({ fetchImpl }), { qrId, qrContent });
  assert.equal(calls[0].url.href, baseUrl + '/ilink/bot/get_bot_qrcode?bot_type=3');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { local_token_list: [] });
  assert.match(Buffer.from(calls[0].headers['X-WECHAT-UIN'], 'base64').toString(), /^\d{1,10}$/);
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.deepEqual(await checkWechatQr({ qrId, fetchImpl }), { status: 'pending' });
  assert.deepEqual(await checkWechatQr({ qrId, fetchImpl }), { status: 'scanned' });
  assert.deepEqual(await checkWechatQr({ qrId, fetchImpl }), { status: 'confirmed', credentials: { token, baseUrl, accountId } });
  for (const call of calls.slice(1)) {
    assert.equal(call.method, 'GET');
    assert.equal(call.url.searchParams.get('qrcode'), qrId);
    assert.equal(call.headers.Authorization, undefined);
    assert.equal(call.headers.AuthorizationType, undefined);
    assert.equal(call.headers['X-WECHAT-UIN'], undefined);
    assert.equal(call.headers['iLink-App-Id'], 'bot');
    assert.equal(call.redirect, 'error');
  }
});

test('honors only constrained regional iLink redirects and never follows an HTTP redirect', async () => {
  const { calls, fetchImpl } = mock(
    { status: 'scaned_but_redirect', redirect_host: 'idc-3.weixin.qq.com' },
    { status: 'confirmed', bot_token: token, ilink_bot_id: accountId },
    { status: 'scaned_but_redirect', redirect_host: 'idc-3.weixin.qq.com.evil.invalid' },
    { httpStatus: 302, payload: {} },
  );
  assert.deepEqual(await checkWechatQr({ qrId: 'regional', fetchImpl }), { status: 'scanned' });
  assert.equal((await checkWechatQr({ qrId: 'regional', fetchImpl })).credentials.baseUrl, 'https://idc-3.weixin.qq.com');
  assert.equal(calls[1].url.origin, 'https://idc-3.weixin.qq.com');
  await assert.rejects(checkWechatQr({ qrId: 'reject-origin', fetchImpl }), /unsupported iLink host/);
  await assert.rejects(checkWechatQr({ qrId: 'http-redirect', fetchImpl }), /request failed/);
  assert.equal(calls[3].redirect, 'error');
  for (const base of ['https://ilinkai.weixin.qq.com@evil.invalid', 'https://127.0.0.1',
    'https://ilinkai.weixin.qq.com:8443', 'https://ilinkai.weixin.qq.com/path', 'http://ilinkai.weixin.qq.com', 'https://ilinkai.weixin.qq.com/?x=y']) {
    assert.throws(() => createWechatConnector({ token, accountId, baseUrl: base, fetchImpl }), /unsupported iLink host/);
  }
});

test('fails closed for additional verification or malformed confirmation', async () => {
  const { fetchImpl } = mock({ status: 'expired' }, { status: 'need_verifycode' },
    { status: 'binded_redirect' }, { status: 'confirmed', ilink_bot_id: accountId },
    { status: 'confirmed', bot_token: token, ilink_bot_id: accountId, baseurl: 'https://evil.invalid' });
  const opts = { qrId: 'valid', fetchImpl };
  assert.deepEqual(await checkWechatQr(opts), { status: 'expired' });
  await assert.rejects(checkWechatQr(opts), /additional verification PIN/);
  await assert.rejects(checkWechatQr(opts), /already bound/);
  await assert.rejects(checkWechatQr(opts), /valid credentials/);
  await assert.rejects(checkWechatQr(opts), /unsupported iLink host/);
});

const inbound = (extra = {}) => ({
  message_id: 30, from_user_id: 'friend@im.wechat', to_user_id: accountId, message_type: 1, message_state: 0,
  create_time_ms: 1_800_000_000_000, context_token: 'reply-window',
  item_list: [{ type: 1, text_item: { text: 'hello' } }, { type: 3, voice_item: { text: 'ignored' } }],
  ...extra,
});

test('keeps only documented direct text events with reply context and stable ids; passes cursor unchanged', async () => {
  const { calls, fetchImpl } = mock({ ret: 0, get_updates_buf: 'server-cursor==', msgs: [
    inbound(), inbound(), inbound({ group_id: 'group' }), inbound({ message_type: 2 }),
    inbound({ to_user_id: 'unrelated' }), inbound({ from_user_id: accountId }),
    inbound({ context_token: null }), inbound({ create_time_ms: undefined }),
    inbound({ message_id: 0 }), inbound({ message_id: 31, message_state: 1 }),
    inbound({ item_list: [{ type: 3, voice_item: { text: 'not a text message' } }] }),
    inbound({ message_id: 32, delete_time_ms: 12 }),
    inbound({ message_id: 33, item_list: [{ type: 1, is_completed: false, text_item: { text: 'unfinished' } }] }),
    inbound({ message_id: '9007199254740999', from_user_id: 'second@im.wechat' }),
  ] }, { ret: 0, msgs: [] });
  const connector = createWechatConnector({ token, accountId, fetchImpl });
  const { cursor, events } = await connector.next();
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], {
    id: '["friend@im.wechat","message","30"]', senderId: 'friend@im.wechat', chatId: 'friend@im.wechat',
    createdAt: new Date(1_800_000_000_000).toISOString(), contextToken: 'reply-window', text: 'hello',
  });
  assert.match(events[1].id, /9007199254740999/);
  assert.equal(calls[0].body.get_updates_buf, '');
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + token);
  assert.equal(calls[0].body.base_info.bot_agent, 'Darwin/0.1.0');
  assert.equal(cursor, 'server-cursor==');
  assert.equal((await connector.next({ cursor })).cursor, cursor);
  assert.equal(calls[1].body.get_updates_buf, cursor);
});

test('replies with native message id or sent client id and requires a context token', async () => {
  const { calls, fetchImpl } = mock({ ret: 0, message_id: 321 }, { ret: 0 });
  const connector = createWechatConnector({ token, accountId, baseUrl, fetchImpl });
  const msg = { chatId: 'friend@im.wechat', text: '文本😀', contextToken: 'same-inbound-context' };
  await assert.rejects(connector.send({ ...msg, contextToken: null }), /reply context/);
  assert.equal(await connector.send(msg), '321');
  assert.equal(await connector.send(msg), calls[1].body.msg.client_id);
  assert.equal(calls[0].url.pathname, '/ilink/bot/sendmessage');
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual({ ...calls[0].body.msg, client_id: '(generated)' }, {
    from_user_id: '', to_user_id: msg.chatId, client_id: '(generated)', message_type: 2, message_state: 2,
    context_token: msg.contextToken, item_list: [{ type: 1, text_item: { text: msg.text } }],
  });
});

test('reports abort and expiry without leaking upstream error text or the token', async () => {
  const { calls, fetchImpl } = mock({ ret: -14, errmsg: token }, new Error('internal URL token=' + token),
    { httpStatus: 401, payload: { errmsg: token } });
  const connector = createWechatConnector({ token, accountId, fetchImpl });
  await assert.rejects(connector.next(), e => e.code === -14 && !e.message.includes(token));
  await assert.rejects(connector.next(), e => !e.message.includes(token));
  await assert.rejects(connector.next(), e => e.status === 401 && !e.message.includes(token));
  const cancelled = new AbortController();
  cancelled.abort(token);
  await assert.rejects(connector.next({ signal: cancelled.signal }), e => e.name === 'AbortError' && !e.message.includes(token));
  assert.equal(calls.length, 3);
});

test('confirmed QR exposes Tencent-scanned peer as distinct expected owner', async () => {
  const expectedOwnerId = 'scanning-owner@im.wechat';
  const confirmed = { status: 'confirmed', bot_token: token, ilink_bot_id: accountId };
  const { fetchImpl } = mock({ ...confirmed, ilink_user_id: expectedOwnerId },
    { ...confirmed, ilink_user_id: accountId }, { ...confirmed, ilink_user_id: '' });
  assert.deepEqual(await checkWechatQr({ qrId: 'owner', fetchImpl }), {
    status: 'confirmed', credentials: { token, baseUrl, accountId }, expectedOwnerId,
  });
  await assert.rejects(checkWechatQr({ qrId: 'owner', fetchImpl }), /invalid scanning user identity/);
  await assert.rejects(checkWechatQr({ qrId: 'owner', fetchImpl }), /invalid scanning user identity/);
});

test('chunks long replies on Unicode boundaries and returns last accepted chunk id', async () => {
  const { calls, fetchImpl } = mock({ ret: 0 }, { ret: 0, message_id: 200 });
  const connector = createWechatConnector({ token, accountId, fetchImpl });
  const text = 'x'.repeat(3999) + '😀' + '末';
  assert.equal(await connector.send({ chatId: 'friend', text, contextToken: 'reply' }), '200');
  const messages = calls.map(call => call.body.msg);
  assert.deepEqual(messages.map(msg => msg.item_list[0].text_item.text), [text.slice(0, 3999), '😀末']);
  assert.equal(messages.every(msg => msg.context_token === 'reply'), true);
  assert.notEqual(messages[0].client_id, messages[1].client_id);
});

test('prevalidates reply bounds and never retries a chunk with unknown delivery', async () => {
  const { calls, fetchImpl } = mock({ ret: 0 }, new Error('response dropped'));
  const connector = createWechatConnector({ token, accountId, fetchImpl });
  const send = text => connector.send({ chatId: 'friend', text, contextToken: 'reply' });
  await assert.rejects(send('x'.repeat(32_001)), /oversized/);
  await assert.rejects(send('x\uD800'), /Invalid/);
  assert.equal(calls.length, 0);
  await assert.rejects(send('x'.repeat(8500)), e => e.retryable === false && e.acceptedChunks === 1);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].body.msg.client_id, calls[1].body.msg.client_id);
});
