import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { channelCallback, channelMessage } from './index.mjs';
import { nativeMessageId } from '../target.mjs';

const textLimit = 4000;
const callbackTtl = 30 * 60 * 1000;
const MiB = 1024 * 1024;
export const telegramCapabilities = Object.freeze({ cards: true, update: true, files: true, reactions: false, resourceRead: true, topics: false });

// Leave surrogate pairs intact while keeping each chunk within the UTF-16 limit.
function* splitText(text) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + textLimit, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield text.slice(start, end);
    start = end;
  }
}

export function renderCardToTelegram(cardContent, registerCallback) {
  const paragraphs = [cardContent.header?.title?.content];
  const inline_keyboard = [];
  function visit(element) {
    if (element.tag === 'markdown') paragraphs.push(element.content);
    if (element.tag === 'button') {
      const value = element.behaviors?.find(behavior => behavior.type === 'callback')?.value ?? element.action?.value ?? element.value;
      const label = element.text?.content ?? element.text;
      if (value && typeof value === 'object' && typeof label === 'string' && label.trim()) {
        inline_keyboard.push([{ text: label, callback_data: registerCallback(value) }]);
      }
    }
    for (const child of element.elements ?? element.columns ?? []) visit(child);
  }
  for (const element of cardContent.body?.elements ?? []) visit(element);
  // Telegram receives literal text, preserving Markdown structure without parsing user markup.
  return { text: paragraphs.filter(Boolean).join('\n\n').trim() || '操作', reply_markup: { inline_keyboard } };
}

export class TelegramChannel extends EventEmitter {
  channel = 'telegram';
  capabilities = telegramCapabilities;
  progressMessages = new Map();
  #progressWrites = new Map();
  #callbacks = new Map();
  #lifetime = new AbortController();
  #state = 'not_started';
  #bot;
  #token;

  constructor({ config, token, fetchFn = fetch, log = console.error, pollIntervalMs = 1000 }) {
    super();
    this.accountId = config.accountId ?? 'default';
    this.identity = Object.freeze({ channel: this.channel, accountId: this.accountId });
    this.apiBase = (config.apiBase ?? 'https://api.telegram.org').replace(/\/$/, '');
    this.ownerChatId = String(config.ownerChatId ?? '');
    this.allowedGroupIds = new Set((config.allowedGroupIds ?? []).map(String));
    this.#token = token;
    this.fetchFn = fetchFn;
    this.log = log;
    this.pollIntervalMs = pollIntervalMs;
  }

  connectionStatus() { return this.#state; }

  async api(method, body, signal) {
    try {
      signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
      signal.throwIfAborted();
      const multipart = body instanceof FormData;
      const response = await this.fetchFn(`${this.apiBase}/bot${this.#token}/${method}`, {
        method: 'POST', signal, redirect: 'error',
        ...(multipart ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      });
      const payload = await response.json();
      if (response.ok && payload.ok === true) return payload.result;
    } catch { /* Fetch errors can include the credential-bearing request URL. */ }
    throw new Error('Telegram API 请求失败或已取消。');
  }

  async probe(signal) {
    const { id, username, first_name } = await this.api('getMe', {}, signal);
    return { id, username, firstName: first_name };
  }

  async start(onMessage, onCallback) {
    this.#bot = await this.probe(AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(10000)]));
    if (this.#lifetime.signal.aborted) return;
    this.#state = 'connected';
    void this.#poll(onMessage, onCallback);
  }

  async #poll(onMessage, onCallback) {
    const { signal } = this.#lifetime;
    let offset = 0;
    while (!signal.aborted) {
      let updates;
      try {
        updates = await this.api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, signal);
        if (!Array.isArray(updates)) throw new Error('Telegram 更新格式无效。');
      } catch {
        if (signal.aborted) return;
        this.#state = 'reconnecting';
        this.log('Telegram 长轮询失败，正在重连。');
        try { await delay(this.pollIntervalMs, undefined, { signal }); } catch { return; }
        continue;
      }
      if (signal.aborted) return;
      this.#state = 'connected';
      for (const update of updates) {
        if (signal.aborted) return;
        offset = Math.max(offset, update.update_id + 1);
        try {
          if (update.message) await this.#receiveMessage(update.message, onMessage);
          if (update.callback_query) await this.#receiveCallback(update.callback_query, onCallback);
        } catch { if (!signal.aborted) this.log('Telegram 入站事件处理失败。'); }
      }
    }
  }

  #allows(chat) {
    return chat.type === 'private' ? String(chat.id) === this.ownerChatId : this.allowedGroupIds.has(String(chat.id));
  }

  #receiveMessage(message, receive) {
    if (!message.from || message.from.is_bot || !this.#allows(message.chat)) return;
    const chatId = String(message.chat.id);
    const scope = message.chat.type === 'private' ? 'private' : 'group';
    const text = message.text ?? message.caption ?? '';
    const photo = message.photo?.reduce((largest, item) => !largest || item.width * item.height > largest.width * largest.height ? item : largest, null);
    const document = message.document;
    const username = this.#bot.username?.toLowerCase();
    const mentioned = scope === 'group' && (message.reply_to_message?.from?.id === this.#bot.id ||
      Boolean(username && text.toLowerCase().match(/@[a-z0-9_]+/g)?.includes(`@${username}`)));
    return receive(channelMessage(this.identity, {
      target: { ...this.identity, chatId, scope },
      // Telegram message IDs are unique per chat, not per bot account.
      messageId: `${chatId}:${message.message_id}`, senderId: String(message.from.id), text, mentioned,
      createdAt: message.date === undefined ? null : new Date(message.date * 1000).toISOString(),
      imageKeys: photo ? [photo.file_id] : [],
      files: document ? [{ key: document.file_id, name: document.file_name || 'file' }] : []
    }));
  }

  async #receiveCallback(query, receive) {
    await this.api('answerCallbackQuery', { callback_query_id: query.id });
    const entry = this.#callbacks.get(query.data);
    if (!entry) return;
    if (entry.expiresAt <= Date.now()) { this.#callbacks.delete(query.data); return; }
    const message = query.message;
    if (!message || !this.#allows(message.chat) || String(query.from.id) !== this.ownerChatId ||
        entry.chatId !== String(message.chat.id) || entry.messageId !== String(message.message_id)) return;
    return receive(channelCallback(this.identity, {
      origin: { chatId: entry.chatId, messageId: entry.messageId, actorId: String(query.from.id), scope: message.chat.type === 'private' ? 'private' : 'group' },
      action: { value: entry.value }
    }));
  }

  async #write(method, body, valid, signal) {
    if (valid && !valid()) throw new Error('Telegram 发送授权已变化。');
    const message = await this.api(method, body, signal);
    return { messageId: String(message.message_id) };
  }

  async send(target, text, valid, signal) {
    let receipt;
    for (const chunk of splitText(text)) receipt = await this.#write('sendMessage', { chat_id: target.chatId, text: chunk }, valid, signal);
    if (!receipt) throw new Error('Telegram 消息正文不能为空。');
    return receipt;
  }

  async #writeCard(target, id, content, valid, signal) {
    const entries = new Map();
    const { text, reply_markup } = renderCardToTelegram(content, value => {
      const token = randomBytes(12).toString('base64url');
      entries.set(token, value);
      return token;
    });
    const chunks = [...splitText(text)];
    let receipt;
    if (id === undefined) {
      for (const chunk of chunks.slice(0, -1)) await this.#write('sendMessage', { chat_id: target.chatId, text: chunk }, valid, signal);
      receipt = await this.#write('sendMessage', { chat_id: target.chatId, text: chunks.at(-1), reply_markup }, valid, signal);
    } else {
      const message_id = nativeMessageId(id, this.identity);
      receipt = await this.#write('editMessageText', { chat_id: target.chatId, message_id, text: chunks[0], reply_markup }, valid, signal);
      for (const [token, entry] of this.#callbacks) {
        if (entry.chatId === target.chatId && entry.messageId === message_id) this.#callbacks.delete(token);
      }
    }
    if (!this.#lifetime.signal.aborted) {
      for (const [token, value] of entries) {
        this.#callbacks.set(token, { value, chatId: target.chatId, messageId: receipt.messageId, expiresAt: Date.now() + callbackTtl });
        if (this.#callbacks.size > 1000) this.#callbacks.delete(this.#callbacks.keys().next().value);
      }
    }
    return receipt;
  }

  card(target, content, valid, signal) { return this.#writeCard(target, undefined, content, valid, signal); }
  updateCard(target, messageId, content, valid, signal) { return this.#writeCard(target, messageId, content, valid, signal); }

  #progress(target, key, text, final) {
    key = JSON.stringify([target.chatId, key]);
    const previousWrite = this.#progressWrites.get(key) ?? Promise.resolve();
    const write = previousWrite.catch(() => {}).then(async () => {
      const previous = this.progressMessages.get(key);
      if (!final && previous && Date.now() - previous.updatedAt < 1500) return;
      const body = { chat_id: target.chatId, text: splitText(text).next().value };
      const receipt = previous
        ? await this.#write('editMessageText', { ...body, message_id: previous.messageId })
        : await this.#write('sendMessage', body);
      if (final || this.#lifetime.signal.aborted) this.progressMessages.delete(key);
      else {
        this.progressMessages.delete(key);
        this.progressMessages.set(key, { ...receipt, updatedAt: Date.now() });
        if (this.progressMessages.size > 500) this.progressMessages.delete(this.progressMessages.keys().next().value);
      }
    }).finally(() => { if (this.#progressWrites.get(key) === write) this.#progressWrites.delete(key); });
    this.#progressWrites.set(key, write);
    return write;
  }

  progress(target, key, text) { return this.#progress(target, key, text, false); }
  finish(target, key, text) { return this.#progress(target, key, text, true); }

  async sendFile(target, file, valid, signal) {
    const bytes = file.bytes ?? await readFile(file.path, { signal });
    const body = new FormData();
    body.set('chat_id', target.chatId);
    body.set('document', new Blob([bytes]), file.name ?? basename(file.path));
    return this.#write('sendDocument', body, valid, signal);
  }

  async #download(fileId, limit) {
    const { file_path, file_size } = await this.api('getFile', { file_id: fileId });
    if (!file_path || file_path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Telegram 文件路径无效。');
    if (file_size > limit) throw new Error('Telegram 文件超过大小限制。');
    const path = file_path.split('/').map(encodeURIComponent).join('/');
    try {
      const response = await this.fetchFn(`${this.apiBase}/file/bot${this.#token}/${path}`, { signal: this.#lifetime.signal, redirect: 'error' });
      if (!response.ok || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel();
        throw new Error();
      }
      const chunks = [];
      let size = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) { await reader.cancel(); throw new Error(); }
        chunks.push(value);
      }
      const contentType = response.headers.get('content-type')?.split(';')[0];
      const mime = /^image\/(jpeg|png|gif|webp)$/.test(contentType) ? contentType : 'image/jpeg';
      return { bytes: Buffer.concat(chunks, size), mime };
    } catch { throw new Error('Telegram 文件读取失败或超过大小限制。'); }
  }

  async downloadImages(messageId, imageKeys) {
    nativeMessageId(messageId, this.identity);
    const images = [];
    for (const key of imageKeys) {
      const { bytes, mime } = await this.#download(key, 5 * MiB);
      images.push(`data:${mime};base64,${bytes.toString('base64')}`);
    }
    return images;
  }

  async downloadFiles(messageId, files) {
    nativeMessageId(messageId, this.identity);
    const result = [];
    for (const { key, name } of files) result.push({ name, bytes: (await this.#download(key, 10 * MiB)).bytes });
    return result;
  }

  close() {
    this.#state = 'stopped';
    this.#lifetime.abort();
    this.#callbacks.clear();
    this.#progressWrites.clear();
    this.progressMessages.clear();
  }
}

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
