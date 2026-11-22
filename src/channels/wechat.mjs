// Tencent iLink text and self-bind QR protocol:
// https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md
import { randomBytes, randomUUID } from 'node:crypto';

const bootstrap = 'https://ilinkai.weixin.qq.com';
const channelVersion = '3.0.0/darwin';
const appHeaders = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196608' };
const baseInfo = { channel_version: channelVersion, bot_agent: 'Darwin/0.1.0' };
const qrRegions = new Map();
const qrRegionTTL = 5 * 60_000;
const maxOpaque = 8192;
const maxText = 4000;
const maxReplyChunks = 8;

function bounded(value, limit = maxOpaque) {
  return typeof value === 'string' && !!value.trim() && value.length <= limit;
}

function opaque(value, limit) {
  return bounded(value, limit) && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function endpointOrigin(raw) {
  if (!opaque(raw, 256) ||
      !/^https:\/\/(?:ilinkai\.weixin\.qq\.com|idc-[0-9]{1,4}\.weixin\.qq\.com)\/?$/.test(raw)) {
    throw new Error('WeChat returned an unsupported iLink host');
  }
  return new URL(raw).origin;
}

function requestHeaders(token, post) {
  if (!post) return { ...appHeaders, accept: 'application/json' };
  return {
    ...appHeaders,
    accept: 'application/json',
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
    ...(token === undefined ? {} : { Authorization: 'Bearer ' + token }),
  };
}

function apiError(status, code) {
  const error = new Error(code === -14 ? 'WeChat session expired; reconnect from Darwin' :
    status === 401 || status === 403 ? 'WeChat iLink authorization failed' :
    status === 429 ? 'WeChat iLink rate limit reached' : 'WeChat iLink request failed');
  if (Number.isInteger(status)) error.status = status;
  if (Number.isInteger(code)) error.code = code;
  return error;
}

async function request(fetchImpl, url, { method = 'POST', token, body, signal, timeout, timeoutResult } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response, value;
  try {
    if (signal?.aborted) throw new Error();
    response = await fetchImpl(url, {
      method, headers: requestHeaders(token, method === 'POST'), redirect: 'error',
      body: method === 'POST' ? JSON.stringify(body) : undefined,
      signal: abort,
    });
    if (!response.ok) throw new Error();
    value = await response.json();
  } catch {
    if (signal?.aborted) throw new DOMException('WeChat request cancelled', 'AbortError');
    if (deadline.aborted) {
      if (timeoutResult !== undefined) return timeoutResult;
      throw new Error('WeChat iLink request timed out');
    }
    if (response && !response.ok) throw apiError(response.status);
    throw new Error('WeChat iLink response unavailable');
  }
  if (signal?.aborted) throw new DOMException('WeChat request cancelled', 'AbortError');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid WeChat iLink response');
  for (const field of ['ret', 'errcode']) {
    if (value[field] !== undefined && value[field] !== 0 && !Number.isInteger(value[field])) {
      throw new Error('Invalid WeChat iLink result code');
    }
  }
  // Never quote the provider error/body or underlying fetch exception.
  const code = value.ret === -14 || value.errcode === -14 ? -14 : value.ret || value.errcode || 0;
  if (code !== 0) throw apiError(response.status, code);
  return value;
}

export async function startWechatQr({ fetchImpl = fetch, signal } = {}) {
  const value = await request(fetchImpl, bootstrap + '/ilink/bot/get_bot_qrcode?bot_type=3', {
    body: { local_token_list: [] }, signal, timeout: 35_000,
  });
  if (!opaque(value.qrcode) || !opaque(value.qrcode_img_content, 16384)) {
    throw new Error('WeChat iLink did not return a valid login QR code');
  }
  return { qrId: value.qrcode, qrContent: value.qrcode_img_content };
}

function regionFor(qrId, now = Date.now()) {
  for (const [id, region] of qrRegions) if (region.expiresAt <= now) qrRegions.delete(id);
  return qrRegions.get(qrId)?.origin ?? bootstrap;
}

export async function checkWechatQr({ qrId, fetchImpl = fetch, signal } = {}) {
  if (!opaque(qrId)) throw new Error('Invalid WeChat login QR identifier');
  const origin = regionFor(qrId);
  const url = new URL('/ilink/bot/get_qrcode_status', origin);
  url.searchParams.set('qrcode', qrId);
  const value = await request(fetchImpl, url.toString(), {
    method: 'GET', signal, timeout: 35_000, timeoutResult: { status: 'wait' },
  });
  switch (value.status) {
    case 'wait': return { status: 'pending' };
    case 'scaned': return { status: 'scanned' };
    case 'scaned_but_redirect':
      if (value.redirect_host !== undefined) {
        const next = endpointOrigin('https://' + value.redirect_host);
        if (qrRegions.size >= 64 && !qrRegions.has(qrId)) qrRegions.delete(qrRegions.keys().next().value);
        qrRegions.set(qrId, { origin: next, expiresAt: Date.now() + qrRegionTTL });
      }
      return { status: 'scanned' };
    case 'expired':
    case 'verify_code_blocked':
      qrRegions.delete(qrId);
      return { status: 'expired' };
    case 'confirmed': {
      qrRegions.delete(qrId);
      if (!opaque(value.bot_token) || !opaque(value.ilink_bot_id, 256)) {
        throw new Error('WeChat iLink did not return valid credentials');
      }
      const baseUrl = value.baseurl === undefined || value.baseurl === '' ? origin : endpointOrigin(value.baseurl);
      const expectedOwnerId = value.ilink_user_id;
      if (expectedOwnerId !== undefined && (!opaque(expectedOwnerId, 256) || expectedOwnerId === value.ilink_bot_id)) {
        throw new Error('WeChat iLink returned an invalid scanning user identity');
      }
      return { status: 'confirmed', credentials: { token: value.bot_token, baseUrl, accountId: value.ilink_bot_id },
        ...(expectedOwnerId === undefined ? {} : { expectedOwnerId }) };
    }
    case 'need_verifycode':
    case 'confirmed_but_need_verifycode': {
      const error = new Error('WeChat requires an additional verification PIN; this connector does not support that login path');
      error.code = 'WECHAT_PIN_REQUIRED';
      throw error;
    }
    case 'binded_redirect': {
      const error = new Error('WeChat reported this bot is already bound and did not provide credentials');
      error.code = 'WECHAT_ALREADY_BOUND';
      throw error;
    }
    default:
      throw new Error('Unrecognized WeChat iLink login status');
  }
}

function nativeId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value)) return value;
  return null;
}

function textMessage(msg, accountId) {
  if (msg?.message_type !== 1 || (msg.group_id != null && msg.group_id !== '') ||
      (msg.message_state !== undefined && msg.message_state !== 0 && msg.message_state !== 2) ||
      (msg.delete_time_ms != null && msg.delete_time_ms !== 0) ||
      !opaque(msg.from_user_id, 256) || msg.from_user_id === accountId ||
      (msg.to_user_id != null && msg.to_user_id !== '' && msg.to_user_id !== accountId) ||
      !opaque(msg.context_token) || !Array.isArray(msg.item_list) || msg.item_list.length > 32 ||
      !Number.isSafeInteger(msg.create_time_ms) || msg.create_time_ms <= 0 ||
      msg.create_time_ms > 8_640_000_000_000_000) return null;
  const messageId = nativeId(msg.message_id);
  const clientId = messageId ? null : opaque(msg.client_id, 256) ? msg.client_id : null;
  if (!messageId && !clientId) return null;
  const text = msg.item_list
    .filter((item) => item?.type === 1 && item.is_completed !== false && bounded(item.text_item?.text, maxText))
    .map((item) => item.text_item.text).join('\n');
  if (!bounded(text, maxText)) return null;
  const sender = msg.from_user_id;
  return {
    id: JSON.stringify([sender, messageId ? 'message' : 'client', messageId ?? clientId]),
    senderId: sender, chatId: sender, text, createdAt: new Date(msg.create_time_ms).toISOString(),
    contextToken: msg.context_token,
  };
}

export function createWechatConnector({ token, baseUrl = bootstrap, accountId, fetchImpl = fetch } = {}) {
  if (!opaque(token) || /[^\x21-\x7e]/.test(token) || !opaque(accountId, 256)) {
    throw new Error('Invalid WeChat iLink credentials');
  }
  const origin = endpointOrigin(baseUrl);
  function call(path, body, signal, timeout, timeoutResult) {
    return request(fetchImpl, origin + '/ilink/bot/' + path, {
      token, body: { ...body, base_info: baseInfo }, signal, timeout, timeoutResult,
    });
  }
  return {
    accountId, label: '微信 iLink',
    async next({ cursor = null, signal } = {}) {
      if (cursor !== null && cursor !== '' && !opaque(cursor, 65536)) throw new Error('Invalid WeChat polling cursor');
      const value = await call('getupdates', { get_updates_buf: cursor ?? '' }, signal, 45_000, { msgs: [] });
      if ((value.msgs !== undefined && !Array.isArray(value.msgs)) ||
          (value.msgs?.length ?? 0) > 1024 ||
          (value.get_updates_buf != null && value.get_updates_buf !== '' && !opaque(value.get_updates_buf, 65536))) {
        throw new Error('Invalid WeChat updates response');
      }
      const events = [];
      const seen = new Set();
      for (const msg of value.msgs ?? []) {
        const event = textMessage(msg, accountId);
        if (!event || seen.has(event.id)) continue;
        seen.add(event.id);
        events.push(event);
      }
      return { cursor: value.get_updates_buf || cursor || null, events };
    },
    async send({ chatId, text, contextToken, signal } = {}) {
      if (!opaque(chatId, 256) || chatId === accountId || !opaque(contextToken)) {
        throw new Error('WeChat send requires a valid chat and its reply context');
      }
      if (!bounded(text, maxText * maxReplyChunks) || !text.isWellFormed()) {
        throw new Error('Invalid or oversized WeChat reply text');
      }
      // Validate the whole batch before its first side effect, and never split a surrogate pair.
      const chunks = [];
      let chunk = '';
      for (const character of text) {
        if (chunk.length + character.length > maxText) { chunks.push(chunk); chunk = ''; }
        chunk += character;
      }
      if (chunk) chunks.push(chunk);
      if (chunks.length > maxReplyChunks) throw new Error('Oversized WeChat reply text');
      let id;
      for (const [index, body] of chunks.entries()) {
        const clientId = 'darwin-' + randomUUID();
        try {
          const value = await call('sendmessage', { msg: {
            from_user_id: '', to_user_id: chatId, client_id: clientId, message_type: 2, message_state: 2,
            context_token: contextToken, item_list: [{ type: 1, text_item: { text: body } }],
          } }, signal, 20_000);
          id = nativeId(value.message_id) ?? clientId;
        } catch (error) {
          // A transport failure cannot distinguish a dropped response from accepted delivery.
          // Report partial acceptance without retrying this or any previous chunk.
          error.retryable = false;
          error.acceptedChunks = index;
          throw error;
        }
      }
      return id;
    },
  };
}
