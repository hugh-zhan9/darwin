import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramConnector } from '../src/channels/telegram.mjs';

const token = '123456:fake_token_for_mocked_fetch_only';
const getMe = { id: 123456, is_bot: true, username: 'DarwinTestBot' };
function fixture(handler) {
  const calls = [];
  const fetchImpl = async (url, req) => {
    const method = url.split('/').at(-1);
    const params = JSON.parse(req.body);
    calls.push({ method, params, signal: req.signal });
    if (method === 'getMe') return Response.json({ ok: true, result: getMe });
    if (method === 'getWebhookInfo' && !handler?.webhook) return Response.json({ ok: true, result: { url: '' } });
    const payload = await handler(method, params, req);
    return payload instanceof Response ? payload : Response.json({ ok: true, result: payload });
  };
  return { calls, fetchImpl };
}

test('validates identity, refuses active webhook without changing it, and hides webhook URL', async () => {
  const handler = () => ({ url: 'https://private.example/secret' });
  handler.webhook = true;
  const { calls, fetchImpl } = fixture(handler);
  await assert.rejects(createTelegramConnector({ token, fetchImpl }), (err) => {
    assert.match(err.message, /active webhook/);
    assert.doesNotMatch(err.message, /private.example|secret|fake_token/);
    return true;
  });
  assert.deepEqual(calls.map((c) => c.method), ['getMe', 'getWebhookInfo']);
});

test('polls private human text DMs and advances offset over ignored or duplicate updates', async () => {
  const message = {
    date: 1730000000, message_id: 12,
    from: { id: 823456789123, is_bot: false }, chat: { id: 823456789123, type: 'private' }, text: 'hello',
  };
  const updates = [
    { update_id: 22, message: { ...message, chat: { id: 823456789123, type: 'group' } } },
    { update_id: 23, message },
    { update_id: 24, message },
    { update_id: 25, message: { ...message, from: { id: 823456789123, is_bot: true } } },
    { update_id: 26, message: { ...message, from: { id: 1, is_bot: false } } },
    { update_id: 27, edited_message: message },
  ];
  const { calls, fetchImpl } = fixture((method) => method === 'getUpdates' ? updates : null);
  const connector = await createTelegramConnector({ token, fetchImpl });
  assert.equal(connector.label, '@DarwinTestBot');
  assert.equal(connector.accountId, '123456');
  assert.deepEqual(await connector.next({ cursor: '22' }), {
    cursor: '28',
    events: [{
      id: '823456789123:12', senderId: '823456789123', chatId: '823456789123',
      text: 'hello', createdAt: '2024-10-27T03:33:20.000Z',
    }],
  });
  assert.deepEqual(calls.at(-1).params, { offset: 22, timeout: 25, limit: 25, allowed_updates: ['message'] });
  assert.deepEqual(await connector.next({ cursor: '28' }), { cursor: '28', events: [] });
});

test('keeps outgoing plaintext chunks within limit without cutting a Unicode codepoint', async () => {
  const { calls, fetchImpl } = fixture((_, { chat_id }) => ({ message_id: 1, chat: {id: Number(chat_id)} }));
  const conn = await createTelegramConnector({ token, fetchImpl });
  const text = 'a'.repeat(4095) + '😀' + 'z';
  assert.equal(await conn.send({ chatId: '123', text }), '1');
  const sends = calls.filter((c) => c.method === 'sendMessage');
  assert.deepEqual(sends.map((c) => c.params), [
    { chat_id: '123', text: 'a'.repeat(4095) }, { chat_id: '123', text: '😀z' },
  ]);
  await assert.rejects(conn.send({ chatId: '-100', text }), /private chat ID/);
  await assert.rejects(conn.send({ chatId: '123', text: 'a'.repeat(32_769) }), /size limit/);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 2);
});

test('honors 429 metadata and strips hostile response or network diagnostics', async () => {
  const { fetchImpl } = fixture(() => Response.json({
    ok: false, description: token, parameters: { retry_after: 123 },
  }, { status: 429 }));
  const conn = await createTelegramConnector({ token, fetchImpl });
  await assert.rejects(conn.next(), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAfter, 123);
    assert.doesNotMatch(error.message, /fake_token/);
    return true;
  });
  await assert.rejects(createTelegramConnector({
    token, fetchImpl: async () => { throw new Error(token); },
  }), (error) => !error.message.includes(token));
});

test('cancellation strips the abort reason and is propagated to the fetch implementation', async () => {
  const ctl = new AbortController();
  const { fetchImpl } = fixture((_, __, req) => {
    assert.ok(req.signal);
    req.signal.throwIfAborted();
  });
  const conn = await createTelegramConnector({ token, fetchImpl });
  ctl.abort(new Error(token));
  await assert.rejects(conn.next({ signal: ctl.signal }), (error) => {
    assert.equal(error.name, 'AbortError');
    assert.doesNotMatch(error.message, /fake_token/);
    return true;
  });
});

test('returns the final native message ID only when all receipts match the private chat', async () => {
  let id = 0;
  const { fetchImpl } = fixture(() => ({ message_id: ++id, chat: { id: 123 } }));
  const conn = await createTelegramConnector({ token, fetchImpl });
  assert.equal(await conn.send({ chatId: '123', text: 'x'.repeat(4097) }), '2');

  for (const receipt of [{ message_id: 1 }, { message_id: 1, chat: { id: 124 } },
    { message_id: 0, chat: { id: 123 } }]) {
    const mocked = fixture(() => receipt);
    const invalid = await createTelegramConnector({ token, fetchImpl: mocked.fetchImpl });
    await assert.rejects(invalid.send({ chatId: '123', text: 'hello' }), /invalid delivery receipt/);
    assert.equal(mocked.calls.filter((c) => c.method === 'sendMessage').length, 1);
  }
});

test('does not retry a failed chunk or send subsequent chunks after partial acceptance', async () => {
  let sends = 0;
  const { fetchImpl } = fixture(() => {
    sends++;
    if (sends === 2) return Response.json({ ok: false }, { status: 500 });
    return { message_id: sends, chat: { id: 123 } };
  });
  const conn = await createTelegramConnector({ token, fetchImpl });
  await assert.rejects(conn.send({ chatId: '123', text: 'x'.repeat(8193) }), (error) => error.status === 500);
  assert.equal(sends, 2);
});
