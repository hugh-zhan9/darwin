import { channelMessage, channelCallback } from './channels/index.mjs';
import { EventEmitter } from 'node:events';
import { keyOf, targetParams, normalizeTarget, nativeMessageId, legacyIdentity } from './target.mjs';
import { Transport } from './feishu/transport.ts';

export class Feishu extends EventEmitter {
  constructor(config, dependencies = {}) {
    super();
    this.config = config;
    this.channel = 'feishu'; this.accountId = config.appId ?? legacyIdentity.accountId;
    this.identity = Object.freeze({ channel: this.channel, accountId: this.accountId });
    this.capabilities = Object.freeze({ cards: true, update: true, files: true, reactions: true, resourceRead: true, topics: true });
    this.dependencies = dependencies;
    this.pending = new Map();
    this.nextId = 1;
    this.outputQueues = new Map();
    this.progressMessages = new Map();
    this.closed = false;
  }
  enqueue(chatId, work) {
    const key = keyOf(normalizeTarget(chatId,this.identity));
    const prior = this.outputQueues.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(work).finally(() => {
      if (this.outputQueues.get(key) === next) this.outputQueues.delete(key);
    });
    this.outputQueues.set(key, next);
    return next;
  }
  async start(receive, card) {
    this.transport = new Transport(this.config, this.dependencies);
    this.transport.on('disconnect', error => this.fail(error));
    await this.transport.start(event => { const message = normalizeMessage(event, this.config); if (message) receive(message); }, event => { const normalized = normalizeCallback(event,this.config); if (normalized) card(normalized); });
  }
  call(method, params, signal) {
    if (this.closed || !this.transport) return Promise.reject(new Error('飞书连接不可用。'));
    if (signal?.aborted) return Promise.reject(new Error('文件交付已取消；已提交的发送结果可能未知。'));
    const id = this.nextId++;
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      const abort = () => { this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.abort(); reject(new Error('文件交付已取消；已提交的发送结果可能未知。')); };
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => {
        this.pending.delete(id); signal?.removeEventListener('abort', abort); controller.abort();
        reject(new Error('飞书响应超时，未自动重发。'));
      }, this.config.transportTimeoutMs ?? 30000);
      this.pending.set(id, { reject, timer, controller });
      this.transport.execute(method, params, controller.signal).then(resolve, () => {
        const message = method === 'downloadImages'
          ? '图片读取失败：请检查资源权限、图片是否为有效静态图片、单张不超过 5 MiB / 2000 万像素；未提交给 Agent。'
          : method === 'downloadFiles' ? '附件读取失败：请检查资源权限、文件标识、非空且单个不超过 10 MiB；未提交 Agent。'
          : method === 'acknowledge' ? '飞书表情回执失败；未自动重试。' : '飞书发送失败；未自动重试。';
        reject(new Error(message));
      }).finally(() => { this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort); });
    });
  }
  receipt(target, response) {
    const deliveryTarget = normalizeTarget(target,this.identity);
    if (deliveryTarget.channel !== this.channel || deliveryTarget.accountId !== this.accountId) throw new Error('发送目标不属于此渠道账号。');
    const actual = response?.chatId ?? (!deliveryTarget.chatId.startsWith('ou_') ? deliveryTarget.chatId : null);
    if (actual && !deliveryTarget.chatId.startsWith('ou_') && actual !== deliveryTarget.chatId) throw new Error('发送回执会话身份不匹配。');
    return { ...response, deliveryTarget, ...(actual ? { receiptTarget: normalizeTarget({ ...deliveryTarget, chatId: actual }) } : {}) };
  }
  destination(target) {
    const t = normalizeTarget(target,this.identity);
    if (t.channel !== this.channel || t.accountId !== this.accountId) throw new Error('发送目标不属于此渠道账号。');
    return targetParams(t);
  }
  acknowledge(messageId) { return this.call('acknowledge', { messageId: nativeMessageId(messageId,this.identity) }); }
  async downloadImages(messageId, imageKeys) {
    return (await this.call('downloadImages', { messageId: nativeMessageId(messageId,this.identity), imageKeys })).images;
  }
  async downloadFiles(messageId, files) { return (await this.call('downloadFiles', { messageId: nativeMessageId(messageId,this.identity), files })).files; }
  openTopic(target, rootMessageId, text) { const t = normalizeTarget(target,this.identity,'group'); return this.enqueue(t, async () => { const result = await this.call('openTopic', { chatId: t.chatId, rootMessageId: nativeMessageId(rootMessageId,this.identity), text }); return normalizeTarget({ ...t, ...result },this.identity); }); }
  send(chatId, text, valid, signal) { return this.enqueue(chatId, async () => this.receipt(chatId, await this.call('send', { ...this.destination(chatId), text, valid }, signal))); }
  card(target, content, valid, signal) { return this.enqueue(target, async () => this.receipt(target, await this.call('card', { ...this.destination(target), card: content, valid }, signal))); }
  updateCard(target, messageId, content, valid, signal) { return this.enqueue(target, async () => this.receipt(target, await this.call('updateCard', { ...this.destination(target), messageId, card: content, valid }, signal))); }
  connectionStatus() { return this.transport?.connectionStatus() ?? 'not_started'; }
  sendFile(target, file, valid, signal) { return this.enqueue(target, async () => this.receipt(target, await this.call('sendFile', { ...this.destination(target), file, valid }, signal))); }
  approval(chatId, token, text) { return this.enqueue(chatId, async () => this.receipt(chatId, await this.call('approval', { ...this.destination(chatId), token, text }))); }
  progress(chatId, key, text) {
    key = JSON.stringify([keyOf(normalizeTarget(chatId,this.identity)), key]);
    return this.enqueue(chatId, async () => {
      const previous = this.progressMessages.get(key);
      if (previous && Date.now() - previous.updatedAt < 1500) return;
      const messageId = previous ? previous.messageId : (await this.call('send', { ...this.destination(chatId), text })).messageId;
      if (previous) await this.call('edit', { messageId, text });
      this.progressMessages.set(key, { messageId, updatedAt: Date.now() });
      if (this.progressMessages.size > 500) this.progressMessages.delete(this.progressMessages.keys().next().value);
    });
  }
  finish(chatId, key, text) {
    key = JSON.stringify([keyOf(normalizeTarget(chatId,this.identity)), key]);
    return this.enqueue(chatId, async () => {
      const previous = this.progressMessages.get(key);
      this.progressMessages.delete(key);
      if (previous) await this.call('edit', { messageId: previous.messageId, text: text.slice(0, 2500) });
      else await this.call('send', { ...this.destination(chatId), text: text.slice(0, 2500) });
    });
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.controller.abort(); request.reject(error); }
    this.pending.clear();
    this.progressMessages.clear();
    this.transport?.close();
    this.emit('disconnect', error);
  }
  close() { this.fail(new Error('飞书适配器正在退出。')); }
}

export function normalizeMessage(data, config) {
  const message = data?.message;
  if (data?.sender?.sender_type !== 'user' || !data.sender.sender_id?.open_id || !message?.message_id || !message.chat_id) return null;
  if (!['p2p', 'group'].includes(message.chat_type)) return null;
  const sourceTime = new Date(typeof message.create_time === 'string' || typeof message.create_time === 'number' ? Number(message.create_time) : NaN);
  const metadata = { createdAt: Number.isFinite(sourceTime.getTime()) ? sourceTime.toISOString() : null, senderId: data.sender.sender_id.open_id, chatId: message.chat_id, messageId: message.message_id, chatType: message.chat_type,
    topicId: message.thread_id, rootMessageId: message.root_id,
    mentioned: message.mentions?.some(mention => mention.id?.open_id === config.botOpenId) ?? false };
  if (message.message_type !== 'text') return channelMessage({channel:'feishu',accountId:config.appId ?? legacyIdentity.accountId},{...metadata,messageId:metadata.messageId,target:normalizeTarget({channel:'feishu',accountId:config.appId ?? legacyIdentity.accountId,scope:message.chat_type === 'p2p'?'private':'group',chatId:message.chat_id,...(message.thread_id && message.root_id?{topicId:message.thread_id,rootMessageId:message.root_id}:{})}),text:'/unsupported'});
  let content;
  try { content = JSON.parse(message.content); } catch { return null; }
  if (typeof content.text !== 'string') return null;
  const imageKeys = content.image_keys ?? [];
  if (!Array.isArray(imageKeys) || imageKeys.some(key => typeof key !== 'string')) return null;
  const files = content.files ?? [];
  if (!Array.isArray(files) || files.some(file => !file || typeof file.key !== 'string' || typeof file.name !== 'string')) return null;
  let text = content.text;
  for (const mention of message.mentions ?? []) {
    if (mention.id?.open_id === config.botOpenId && typeof mention.key === 'string') text = text.replaceAll(mention.key, '');
  }
  return channelMessage({ channel: 'feishu', accountId: config.appId ?? legacyIdentity.accountId }, { ...metadata, target: normalizeTarget({ channel: 'feishu', accountId: config.appId ?? legacyIdentity.accountId, scope: message.chat_type === 'p2p' ? 'private' : 'group', chatId: message.chat_id, ...(message.thread_id && message.root_id ? {topicId:message.thread_id,rootMessageId:message.root_id}: {}) }), text: text.trim(), imageKeys: [...new Set(imageKeys)], ...(files.length ? { files } : {}) });
}


export function normalizeCallback(event, config) {
  const context = event?.context, actorId = event?.operator?.open_id;
  if (typeof context?.open_chat_id !== 'string' || typeof context.open_message_id !== 'string' || typeof actorId !== 'string') return null;
  const origin = { chatId: context.open_chat_id, messageId: context.open_message_id, actorId,
    ...(context.scope ? { scope:context.scope } : {}), ...(context.topicId ? { topicId:context.topicId } : {}) };
  return channelCallback({channel:'feishu',accountId:config.appId ?? legacyIdentity.accountId},{origin,action:{value:event.action?.value},form:event.action?.form_value ?? {}});
}
