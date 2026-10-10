import { EventEmitter } from 'node:events';
import { keyOf, targetParams } from './target.mjs';
import { Transport } from './feishu/transport.ts';

export class Feishu extends EventEmitter {
  constructor(config, dependencies = {}) {
    super();
    this.config = config;
    this.dependencies = dependencies;
    this.pending = new Map();
    this.nextId = 1;
    this.outputQueues = new Map();
    this.progressMessages = new Map();
    this.closed = false;
  }
  enqueue(chatId, work) {
    const key = keyOf(chatId);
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
    await this.transport.start(receive, card);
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
  acknowledge(messageId) { return this.call('acknowledge', { messageId }); }
  async downloadImages(messageId, imageKeys) {
    return (await this.call('downloadImages', { messageId, imageKeys })).images;
  }
  async downloadFiles(messageId, files) { return (await this.call('downloadFiles', { messageId, files })).files; }
  openTopic(chatId, rootMessageId, text) { return this.enqueue(chatId, () => this.call('openTopic', { chatId, rootMessageId, text })); }
  send(chatId, text, valid, signal) { return this.enqueue(chatId, () => this.call('send', { ...targetParams(chatId), text, valid }, signal)); }
  card(target, content, valid, signal) { return this.enqueue(target, () => this.call('card', { ...targetParams(target), card: content, valid }, signal)); }
  updateCard(target, messageId, content, valid, signal) { return this.enqueue(target, () => this.call('updateCard', { ...targetParams(target), messageId, card: content, valid }, signal)); }
  connectionStatus() { return this.transport?.connectionStatus() ?? 'not_started'; }
  sendFile(target, file, valid, signal) { return this.enqueue(target, () => this.call('sendFile', { ...targetParams(target), file, valid }, signal)); }
  approval(chatId, token, text) { return this.enqueue(chatId, () => this.call('approval', { ...targetParams(chatId), token, text })); }
  progress(chatId, key, text) {
    key = JSON.stringify([keyOf(chatId), key]);
    return this.enqueue(chatId, async () => {
      const previous = this.progressMessages.get(key);
      if (previous && Date.now() - previous.updatedAt < 1500) return;
      const messageId = previous ? previous.messageId : (await this.call('send', { ...targetParams(chatId), text })).messageId;
      if (previous) await this.call('edit', { messageId, text });
      this.progressMessages.set(key, { messageId, updatedAt: Date.now() });
    });
  }
  finish(chatId, key, text) {
    key = JSON.stringify([keyOf(chatId), key]);
    return this.enqueue(chatId, async () => {
      const previous = this.progressMessages.get(key);
      this.progressMessages.delete(key);
      if (previous) await this.call('edit', { messageId: previous.messageId, text: text.slice(0, 2500) });
      else await this.call('send', { ...targetParams(chatId), text: text.slice(0, 2500) });
    });
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.controller.abort(); request.reject(error); }
    this.pending.clear();
    this.transport?.close();
    this.emit('disconnect', error);
  }
  close() { this.fail(new Error('飞书适配器正在退出。')); }
}
