import {canonicalInstancePath} from './agents/identity.mjs';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { logEvent } from './diagnostics.mjs';

// One transport owns one request ID space. A replacement stays private until
// initialize + initialized succeed. Nothing from the old pending map is copied.
class CodexConnection extends EventEmitter {
  constructor({ socketPath, timeoutMs = 15000, log = console.error, appSecret }) {
    super();
    this.connectionIdentity=typeof socketPath==='string'?Object.freeze({kind:'connection',socketPath:canonicalInstancePath(socketPath)}):null;
    this.timeoutMs = timeoutMs;
    this.log = log; this.secrets = [appSecret];
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.socket = new WebSocket(`ws+unix://${socketPath}:/rpc`, {
      handshakeTimeout: timeoutMs,
      // Codex 0.155.1 closes the UDS handshake when compression is offered.
      perMessageDeflate: false,
      maxPayload: 64 * 1024 * 1024,
    });
    this.ready = new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', () => reject(new Error('无法连接 Codex 共享后端；请检查 socketPath。')));
      this.socket.once('close', () => reject(new Error('Codex 连接在握手完成前关闭。')));
    });
    // Suppress an unhandled rejection if a caller has not initialized yet.
    this.ready.catch(() => {});
    this.socket.on('message', bytes => {
      if (this.closed) return;
      let message;
      try { message = JSON.parse(bytes.toString()); } catch { this.fail(new Error('Codex 返回了无效协议消息。')); return; }
      if (message.method) this.emit(message.id === undefined ? 'notification' : 'request', message);
      else if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(message.id);
        if (message.error) {
          const error = new Error(`Codex ${entry.method}: ${message.error.message}`, { cause: message.error });
          logEvent(this.log, 'codex.rpc_failed', entry.context, error, this.secrets); entry.reject(error);
        }
        else entry.resolve(message.result);
      }
    });
    this.socket.on('error', () => this.fail(new Error('Codex 共享后端连接失败。')));
    this.socket.on('close', () => this.fail(new Error('Codex 连接已关闭。提交中的操作可能已经执行，请查询原会话状态。')));
  }

  async initialize() {
    await this.ready;
    const result = await this.request('initialize', {
      capabilities: { experimentalApi: true },
      clientInfo: { name: 'feishu_codex_gateway', title: 'Feishu Codex Gateway', version: '0.1.0' },
    });
    this.send({ method: 'initialized' });
    return result;
  }

  send(message) {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new Error('Codex 连接不可用。');
    this.socket.send(JSON.stringify(message));
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('Codex 连接不可用。'));
    const id = this.nextId++;
    const context = { backend: 'codex', method, sessionId: params.threadId, turnId: params.turnId ?? params.expectedTurnId };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`Codex ${method} 响应超时；操作可能已执行，不会自动重试，请查询原会话状态。`);
        logEvent(this.log, 'codex.rpc_timeout', context, error, this.secrets); reject(error);
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, context });
      try { this.send({ id, method, params }); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  respond(id, result) { this.send({ id, result }); }
  reject(id, message = '此网关不支持该交互，请在终端处理。') { this.send({ id, error: { code: -32601, message } }); }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
    this.socket.terminate();
    this.emit('disconnect', error);
  }

  close() { this.fail(new Error('网关正在退出。')); }
}

// The gateway and scheduled agents share this handle across daemon restarts.
// Probes (check, doctor and the service runner) remain single-shot.
export class CodexRpc extends EventEmitter {
  constructor({ socketPath, timeoutMs = 15000, log = console.error, appSecret }) {
    super();
    this.options = { socketPath, timeoutMs, log, appSecret };
    this.attach(new CodexConnection(this.options));
  }

  get socket() { return this.connection.socket; }
  get closed() { return this.connection.closed; }
  get connectionIdentity() { return this.connection.connectionIdentity; }
  get timeoutMs() { return this.options.timeoutMs; }
  initialize() { return this.connection.initialize(); }
  request(method, params) { return this.connection.request(method, params); }
  respond(id, result) { this.connection.respond(id, result); }
  reject(id, message) { this.connection.reject(id, message); }

  attach(connection) {
    this.connection = connection;
    connection.on('notification', event => this.emit('notification', event));
    connection.on('request', request => this.emit('request', request));
    connection.once('disconnect', error => {
      this.scheduleReconnect();
      this.emit('disconnect', error);
    });
  }

  startReconnecting(initialDelay = 1000) {
    this.initialDelay = initialDelay;
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (!this.initialDelay || !this.closed || this.timer || this.connecting) return;
    const wait = this.retryDelay ?? this.initialDelay;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      let server, candidate;
      try {
        this.connecting = candidate = new CodexConnection(this.options);
        server = await candidate.initialize();
        if (candidate.closed) throw new Error('Codex 初始化期间连接已断开。');
      } catch (error) {
        candidate?.close();
        if (!this.initialDelay) return;
        const { log, appSecret } = this.options;
        logEvent(log, 'codex.reconnect_failed', { backend: 'codex' }, error, [appSecret]);
        this.connecting = undefined;
        this.retryDelay = Math.min(wait * 2, 30000);
        this.scheduleReconnect();
        return;
      }
      this.connecting = undefined;
      this.retryDelay = undefined;
      this.attach(candidate);
      this.emit('reconnected', server);
    }, wait);
    this.timer.unref();
  }

  stopReconnecting() {
    this.initialDelay = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.connecting?.close();
    this.connecting = undefined;
  }

  close() {
    this.stopReconnecting();
    this.connection.close();
  }
}
