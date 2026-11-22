const url = 'https://api.telegram.org/bot';
const privateId = (id) => Number.isSafeInteger(id) && id > 0;

function apiError(status, retryAfter) {
  const error = new Error(
    status === 401 || status === 403 ? 'Telegram authorization failed' :
    status === 409 ? 'Telegram polling conflict: check for another bot consumer or a webhook' :
    status === 429 ? 'Telegram rate limit reached' : 'Telegram API request failed',
  );
  error.status = status;
  if (Number.isInteger(retryAfter) && retryAfter > 0) error.retryAfter = Math.min(retryAfter, 3600);
  return error;
}

export async function createTelegramConnector({ token, fetchImpl = fetch, signal } = {}) {
  if (typeof token !== 'string' || !/^\d{1,20}:[A-Za-z0-9_-]{15,128}$/.test(token)) {
    throw new Error('Invalid Telegram bot token format');
  }

  async function call(method, params, requestSignal, timeout = 10_000) {
    const deadline = AbortSignal.timeout(timeout);
    const abort = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
    let response, payload;
    try {
      response = await fetchImpl(url + token + '/' + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        redirect: 'error',
        signal: abort,
      });
      payload = await response.json();
    } catch {
      if (requestSignal?.aborted) throw new DOMException('Telegram request cancelled', 'AbortError');
      if (deadline.aborted) throw new Error('Telegram API request timed out');
      if (response && !response.ok) throw apiError(response.status);
      throw new Error('Telegram API response unavailable');
    }
    if (!response.ok || payload?.ok !== true) {
      const status = response.ok && Number.isInteger(payload?.error_code) ? payload.error_code : response.status;
      throw apiError(status, status === 429 ? payload?.parameters?.retry_after : undefined);
    }
    return payload.result;
  }

  const me = await call('getMe', {}, signal);
  if (me?.is_bot !== true || !privateId(me.id) || typeof me.username !== 'string' ||
      !/^[A-Za-z0-9_]{1,64}$/.test(me.username)) {
    throw new Error('Telegram did not return a valid bot identity');
  }
  const webhook = await call('getWebhookInfo', {}, signal);
  if (typeof webhook?.url !== 'string') throw new Error('Telegram webhook status unavailable');
  if (webhook.url) throw new Error('Telegram bot has an active webhook; use a separate bot for Darwin');

  return {
    accountId: String(me.id),
    label: '@' + me.username,
    async next({ cursor = null, signal } = {}) {
      const request = { timeout: 25, limit: 25, allowed_updates: ['message'] };
      if (cursor != null) {
        if (typeof cursor !== 'string' || !/^\d+$/.test(cursor) || !privateId(Number(cursor))) {
          throw new Error('Invalid Telegram polling cursor');
        }
        request.offset = Number(cursor);
      }
      const updates = await call('getUpdates', request, signal, 35_000);
      if (!Array.isArray(updates) || updates.some((update) => !Number.isSafeInteger(update?.update_id) ||
          update.update_id < 0 || update.update_id === Number.MAX_SAFE_INTEGER)) {
        throw new Error('Invalid Telegram updates response');
      }

      let offset = request.offset ?? 0;
      const events = [];
      const seen = new Set();
      for (const update of updates) {
        if (update.update_id < (request.offset ?? 0)) continue;
        offset = Math.max(offset, update.update_id + 1);
        const msg = update.message;
        if (msg?.chat?.type !== 'private' || !privateId(msg.chat.id) || msg.from?.is_bot !== false ||
            msg.from.id !== msg.chat.id || msg.sender_chat || !privateId(msg.message_id) ||
            typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 4096 ||
            !Number.isInteger(msg.date) || msg.date <= 0 || msg.date > 8_640_000_000_000) continue;
        const id = msg.chat.id + ':' + msg.message_id;
        if (seen.has(id)) continue;
        seen.add(id);
        events.push({
          id, senderId: String(msg.from.id), chatId: String(msg.chat.id), text: msg.text,
          createdAt: new Date(msg.date * 1000).toISOString(),
        });
      }
      return { cursor: offset > 0 ? String(offset) : null, events };
    },
    async send({ chatId, text, signal } = {}) {
      if (typeof chatId !== 'string' || !/^\d+$/.test(chatId) || !privateId(Number(chatId))) {
        throw new Error('Invalid Telegram private chat ID');
      }
      if (typeof text !== 'string' || !text.trim()) throw new Error('Invalid Telegram message text');
      // Conservatively obey the per-message limit in UTF-16 code units without cutting emoji.
      const max = 4096;
      if (text.length > max * 8) throw new Error('Telegram reply exceeds the connector size limit');
      let chunk = '', messageId;
      const sendChunk = async (value) => {
        const receipt = await call('sendMessage', { chat_id: chatId, text: value }, signal);
        if (!privateId(receipt?.message_id) || !privateId(receipt?.chat?.id) ||
            String(receipt.chat.id) !== chatId) {
          throw new Error('Telegram returned an invalid delivery receipt; do not retry automatically');
        }
        messageId = String(receipt.message_id);
      };
      for (const character of text) {
        if (chunk.length + character.length > max) {
          await sendChunk(chunk);
          chunk = '';
        }
        chunk += character;
      }
      if (chunk.length) await sendChunk(chunk);
      return messageId;
    },
  };
}
