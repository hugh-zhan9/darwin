import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { crc32 } from 'node:zlib';
import * as lark from '@larksuiteoapi/node-sdk';
import sharp from 'sharp';
import { approvalCard, markdownHint, normalizeEvent, outbound, splitMessage } from './messages.ts';
import type { MessageEvent } from './messages.ts';

const MAX_IMAGE = 5 * 1024 * 1024;
const silentLogger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
type Config = { appId: string; appSecret: string; botOpenId: string };
type Socket = Pick<lark.WSClient, 'start' | 'close'> & Partial<Pick<lark.WSClient, 'getConnectionStatus'>>;
type Params = { chatId?: string; topicId?: string; rootMessageId?: string; messageId?: string; text?: string; token?: string; imageKeys?: string[]; files?: { key: string; name: string }[]; file?: { name: string; bytes: Buffer }; valid?: () => boolean; card?: Record<string, unknown> };
const required = (value: unknown): string => { if (typeof value !== 'string' || !value) throw new Error('Missing transport field'); return value; };

export async function imageDataUrl(bytes: Buffer): Promise<string> {
  if (!bytes.length || bytes.length > MAX_IMAGE) throw new Error('Image size limit');
  // libvips may ignore PNG ancillary CRCs. Preserve Pillow verify()'s integrity contract.
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    let offset = 8, ended = false;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset), end = offset + 8 + length;
      if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) throw new Error('Invalid PNG');
      const kind = bytes.toString('ascii', offset + 4, offset + 8);
      // APNG can be decoded by libvips as a static PNG; reject the animation control chunk.
      if (kind === 'acTL') throw new Error('Animated image');
      offset = end + 4;
      if (kind === 'IEND') { ended = true; break; }
    }
    if (!ended) throw new Error('Truncated PNG');
  }
  const options = { failOn: 'warning' as const, limitInputPixels: 20_000_000, animated: true };
  const metadata = await sharp(bytes, options).metadata();
  const mime: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
  if (!metadata.format || !mime[metadata.format] || !metadata.width || !metadata.height || metadata.width * metadata.height > 20_000_000 || (metadata.pages ?? 1) !== 1) throw new Error('Unsupported image');
  await sharp(bytes, options).raw().toBuffer();
  return `data:${mime[metadata.format]};base64,${bytes.toString('base64')}`;
}

export class Transport extends EventEmitter {
  readonly config: Config;
  readonly client: lark.Client;
  readonly ws: Socket;
  readonly signals = new AsyncLocalStorage<AbortSignal>();
  readonly shutdown = new AbortController();
  private imageQueue: Promise<unknown> = Promise.resolve();
  constructor(config: Config, dependencies: { client?: lark.Client; wsFactory?: (options: ConstructorParameters<typeof lark.WSClient>[0]) => Socket } = {}) {
    super(); this.config = config;
    const signals = this.signals, shutdown = this.shutdown.signal;
    // Keep the SDK's token/stream response handling. No global axios mutation or retry interceptor.
    const http = new Proxy(lark.defaultHttpInstance, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (!['request', 'get', 'delete', 'head', 'options', 'post', 'put', 'patch'].includes(String(key))) return value;
        return (...args: unknown[]) => {
          const index = key === 'request' ? 0 : ['post', 'put', 'patch'].includes(String(key)) ? 2 : 1;
          const signal = signals.getStore();
          args[index] = { ...(args[index] as object ?? {}), timeout: 15000, signal: signal ? AbortSignal.any([shutdown, signal]) : shutdown };
          return Reflect.apply(value, target, args);
        };
      },
    });
    // SDK response interceptors unwrap AxiosResponse; its exported axios type does not express this.
    const httpInstance = http as unknown as NonNullable<ConstructorParameters<typeof lark.Client>[0]['httpInstance']>;
    const common = { appId: config.appId, appSecret: config.appSecret, logger: silentLogger, httpInstance, extraUaTags: ['channel'] };
    this.client = dependencies.client ?? new lark.Client(common);
    this.ws = (dependencies.wsFactory ?? (options => new lark.WSClient(options)))({ ...common, handshakeTimeoutMs: 15000,
      onError: () => this.fail(),
    });
  }
  async start(receive: (event: MessageEvent) => unknown, card: (event: unknown) => unknown): Promise<void> {
    this.shutdown.signal.throwIfAborted();
    // WSClient otherwise logs this error and resolves without connecting or firing onError.
    if (!/^cli_[0-9a-fA-F]{16}$/.test(this.config.appId)) throw new Error('飞书 appId 格式无效，应为 cli_ 加 16 位十六进制字符。');
    const dispatcher = new lark.EventDispatcher({ logger: silentLogger }).register({
      'im.message.receive_v1': (event: MessageEvent) => {
        if (this.shutdown.signal.aborted) return;
        try { receive(normalizeEvent(event, this.config.botOpenId)); } catch { /* Invalid incoming event; never log payload. */ }
      },
      'card.action.trigger': (event: unknown) => {
        if (!this.shutdown.signal.aborted) card(event);
        return { toast: { type: 'info', content: '已收到，请以机器人回复为准。' } };
      },
    });
    // Like the old worker ready event, this indicates adapter startup, not successful Feishu login.
    void this.ws.start({ eventDispatcher: dispatcher }).catch(() => this.fail());
  }
  private fail(): void {
    if (this.shutdown.signal.aborted) return;
    this.close(); this.emit('disconnect', new Error('飞书长连接失败；请检查应用配置与网络后重启。'));
  }
  close(): void { this.shutdown.abort(); this.ws.close({ force: true }); }
  connectionStatus() { return this.shutdown.signal.aborted ? 'closed' : this.ws.getConnectionStatus?.().state ?? 'unknown'; }
  private checked<T extends object>(result: { code?: number; data?: T }): Partial<T> {
    if (result?.code !== 0) throw new Error('Feishu request failed');
    return result.data ?? {};
  }
  private async rawSend(p: Params, payload: { msg_type: string; content: string }): Promise<{ messageId: string; chatId?: string }> {
    this.signals.getStore()?.throwIfAborted(); this.shutdown.signal.throwIfAborted();
    if (p.valid && !p.valid()) throw new Error('Destination authorization changed');
    if (Boolean(p.topicId) !== Boolean(p.rootMessageId)) throw new Error('Incomplete topic destination');
    const data = { ...payload, uuid: randomUUID() };
    const result = p.topicId
      ? await this.client.im.v1.message.reply({ path: { message_id: required(p.rootMessageId) }, data: { ...data, reply_in_thread: true } })
      : await this.client.im.v1.message.create({ params: { receive_id_type: required(p.chatId).startsWith('ou_') ? 'open_id' : 'chat_id' }, data: { ...data, receive_id: required(p.chatId) } });
    const response = this.checked(result);
    if (p.topicId && response.thread_id !== p.topicId) throw new Error('Unexpected topic destination');
    if (response.chat_id && !p.chatId?.startsWith('ou_') && response.chat_id !== p.chatId) throw new Error('Unexpected conversation receipt');
    return { messageId: required(response.message_id), chatId: response.chat_id };
  }
  execute(method: string, p: Params, signal: AbortSignal): Promise<unknown> {
    return this.signals.run(signal, async () => {
      signal.throwIfAborted(); this.shutdown.signal.throwIfAborted();
      if (p.valid && !p.valid()) throw new Error('Destination authorization changed');
      if (method === 'health') {
        const result = await this.client.auth.tenantAccessToken.internal({ data: { app_id: this.config.appId, app_secret: this.config.appSecret } });
        this.checked(result); return { authenticated: true };
      }
      if (method === 'sendFile') {
        const check = () => {
          signal.throwIfAborted(); this.shutdown.signal.throwIfAborted();
          if (!p.valid?.()) throw new Error('File delivery no longer authorized');
          required(p.chatId);
          if (Boolean(p.topicId) !== Boolean(p.rootMessageId)) throw new Error('Incomplete topic destination');
        };
        check();
        const file = p.file;
        if (!file || !Buffer.isBuffer(file.bytes) || !file.bytes.length || file.bytes.length > 30_000_000 || !file.name || /[/\\\x00-\x1f\x7f]/.test(file.name) || Buffer.byteLength(file.name) > 240) throw new Error('Invalid file');
        const uploaded = await this.client.im.v1.file.create({ data: { file_type: 'stream', file_name: file.name, file: file.bytes } });
        check();
        const fileKey = required(uploaded?.file_key);
        return this.rawSend(p, { msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) });
      }
      if (method === 'send') {
        const text = p.text || '(空消息)', preferPost = markdownHint.test(text);
        let receipt: { messageId: string; chatId?: string } | undefined;
        for (const chunk of splitMessage(text)) receipt = await this.rawSend(p, outbound(chunk, preferPost));
        return receipt;
      }
      if (method === 'approval') return this.rawSend(p, { msg_type: 'interactive', content: JSON.stringify(approvalCard(required(p.token), p.text ?? '')) });
      if (method === 'card' || method === 'updateCard') {
        const card = p.card;
        if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('Invalid card');
        const content = JSON.stringify(card);
        if (Buffer.byteLength(content, 'utf8') > 30_000) throw new Error('Card too large');
        if (Boolean(p.topicId) !== Boolean(p.rootMessageId)) throw new Error('Incomplete topic destination');
        if (method === 'updateCard') {
          required(p.chatId);
          const messageId = required(p.messageId);
          if (!/^om_[A-Za-z0-9_-]{1,256}$/.test(messageId)) throw new Error('Invalid message id');
          if ((card.config as { update_multi?: boolean } | undefined)?.update_multi !== true) throw new Error('Card update requires shared mode');
          this.checked(await this.client.im.v1.message.patch({ path: { message_id: messageId }, data: { content } }));
          return { messageId };
        }
        return this.rawSend(p, { msg_type: 'interactive', content });
      }
      if (method === 'edit') {
        this.checked(await this.client.im.v1.message.update({ path: { message_id: required(p.messageId) }, data: outbound(p.text ?? '') }));
        return {};
      }
      if (method === 'openTopic') {
        const response = this.checked(await this.client.im.v1.message.reply({ path: { message_id: required(p.rootMessageId) }, data: { ...outbound(p.text ?? ''), reply_in_thread: true, uuid: randomUUID() } }));
        if (!response.thread_id || response.root_id !== p.rootMessageId || response.chat_id !== p.chatId) throw new Error('Unexpected topic identity');
        return { chatId: p.chatId, rootMessageId: p.rootMessageId, topicId: response.thread_id };
      }
      if (!/^om_[A-Za-z0-9_-]{1,256}$/.test(required(p.messageId))) throw new Error('Invalid message id');
      if (method === 'acknowledge') {
        this.checked(await this.client.im.v1.messageReaction.create({ path: { message_id: p.messageId! }, data: { reaction_type: { emoji_type: 'Get' } } }));
        return {};
      }
      if (method === 'downloadFiles') {
        const refs = p.files;
        if (!Array.isArray(refs) || refs.length < 1 || refs.length > 5 || new Set(refs.map(file => file.key)).size !== refs.length || refs.some(file => !/^file_[A-Za-z0-9_-]{1,256}$/.test(file.key) || !file.name || /[/\\\x00-\x1f\x7f]/.test(file.name) || Buffer.byteLength(file.name) > 240)) throw new Error('Invalid file references');
        const work = this.imageQueue.catch(() => {}).then(async () => {
          const files: { name: string; bytes: Buffer }[] = [];
          for (const ref of refs) {
            signal.throwIfAborted(); this.shutdown.signal.throwIfAborted();
            const response = await this.client.im.v1.messageResource.get({ path: { message_id: required(p.messageId), file_key: ref.key }, params: { type: 'file' } });
            const stream = response.getReadableStream(), chunks: Buffer[] = []; let size = 0;
            const combined = AbortSignal.any([signal, this.shutdown.signal]);
            const abort = () => stream.destroy(new Error('File download stopped'));
            combined.addEventListener('abort', abort, { once: true });
            try {
              combined.throwIfAborted();
              for await (const value of stream) { const chunk = Buffer.from(value); size += chunk.length; if (size > 10 * 1024 * 1024) throw new Error('File size limit'); chunks.push(chunk); }
              combined.throwIfAborted(); if (!size) throw new Error('Empty file');
              files.push({ name: ref.name, bytes: Buffer.concat(chunks) });
            } finally { combined.removeEventListener('abort', abort); stream.destroy(); }
          }
          return { files };
        });
        this.imageQueue = work.then(() => {}, () => {}); return work;
      }
      if (method === 'downloadImages') {
        const keys = p.imageKeys;
        if (!Array.isArray(keys) || keys.length < 1 || keys.length > 5 || new Set(keys).size !== keys.length || keys.some(key => typeof key !== 'string' || !/^img_[A-Za-z0-9_-]{1,256}$/.test(key))) throw new Error('Invalid image references');
        const work = this.imageQueue.catch(() => {}).then(async () => {
          const images: string[] = [];
          for (const key of keys) {
            signal.throwIfAborted(); this.shutdown.signal.throwIfAborted();
            const response = await this.client.im.v1.messageResource.get({ path: { message_id: p.messageId!, file_key: key }, params: { type: 'image' } });
            const stream = response.getReadableStream(), buffers: Buffer[] = []; let size = 0;
            const abort = () => stream.destroy(new Error('Image download stopped'));
            const combined = AbortSignal.any([signal, this.shutdown.signal]);
            combined.addEventListener('abort', abort, { once: true });
            try {
              combined.throwIfAborted();
              for await (const value of stream) {
                const bytes = Buffer.from(value); size += bytes.length;
                if (size > MAX_IMAGE) throw new Error('Image size limit');
                buffers.push(bytes);
              }
              combined.throwIfAborted();
              images.push(await imageDataUrl(Buffer.concat(buffers)));
            } finally { combined.removeEventListener('abort', abort); stream.destroy(); }
          }
          return { images };
        });
        this.imageQueue = work.then(() => {}, () => {});
        return work;
      }
      throw new Error('Unsupported transport operation');
    });
  }
}
