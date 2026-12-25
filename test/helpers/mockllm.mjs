import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';

const CREATED_TS = 1_700_000_000;
const DEFAULT_TEXT = 'ok';

export const KIND_CHAT = 'openai-chat';
export const KIND_RESPONSES = 'openai-responses';
export const KIND_ANTHROPIC = 'anthropic';
export const KIND_MODELS = 'models';

// ---- Wire text extraction helpers -----------------------------------------

function approxTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (part && typeof part === 'object') {
      if (typeof part.text === 'string') parts.push(part.text);
      else if (typeof part.content === 'string') parts.push(part.content);
    }
  }
  return parts.join('\n');
}

function extractLastUserText(kind, json) {
  if (!json || typeof json !== 'object') return '';
  if (kind === KIND_CHAT || kind === KIND_ANTHROPIC) {
    const msgs = Array.isArray(json.messages) ? json.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === 'user') {
        const text = extractContentText(msgs[i].content);
        if (text) return text;
      }
    }
    return '';
  }
  if (kind === KIND_RESPONSES) {
    if (typeof json.input === 'string') return json.input;
    if (Array.isArray(json.input)) {
      for (let i = json.input.length - 1; i >= 0; i--) {
        if (json.input[i]?.role === 'user') {
          const text = extractContentText(json.input[i].content);
          if (text) return text;
        }
      }
    }
  }
  return '';
}

function extractSystemText(kind, json) {
  if (!json || typeof json !== 'object') return '';
  if (kind === KIND_ANTHROPIC) {
    return extractContentText(json.system);
  }
  if (kind === KIND_RESPONSES) {
    const parts = [];
    if (typeof json.instructions === 'string') parts.push(json.instructions);
    if (Array.isArray(json.input)) {
      for (const item of json.input) {
        if (item?.role === 'system' || item?.role === 'developer') {
          const t = extractContentText(item.content);
          if (t) parts.push(t);
        }
      }
    }
    return parts.join('\n');
  }
  if (kind === KIND_CHAT) {
    const msgs = Array.isArray(json.messages) ? json.messages : [];
    const parts = [];
    for (const msg of msgs) {
      if (msg?.role === 'system' || msg?.role === 'developer') {
        const t = extractContentText(msg.content);
        if (t) parts.push(t);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractToolNames(json) {
  if (!json || !Array.isArray(json.tools)) return [];
  const names = [];
  for (const tool of json.tools) {
    if (!tool || typeof tool !== 'object') continue;
    if (typeof tool.name === 'string') names.push(tool.name);
    else if (typeof tool.function?.name === 'string') names.push(tool.function.name);
  }
  return names;
}

function checkHasToolResult(rawBody, json, callId) {
  if (callId !== undefined) {
    const marker = JSON.stringify(String(callId));
    if (!rawBody.includes(marker)) return false;
  }
  if (json && Array.isArray(json.messages)) {
    for (const msg of json.messages) {
      if (msg?.role === 'tool') {
        if (callId === undefined || msg.tool_call_id === callId) return true;
      }
      if (Array.isArray(msg?.content)) {
        for (const part of msg.content) {
          if (part?.type === 'tool_result' || part?.type === 'tool-result') {
            const id = part.tool_use_id ?? part.toolCallId ?? part.tool_call_id;
            if (callId === undefined || id === callId) return true;
          }
        }
      }
    }
  }
  if (json && Array.isArray(json.input)) {
    for (const item of json.input) {
      if (item?.type === 'function_call_output') {
        if (callId === undefined || item.call_id === callId) return true;
      }
    }
  }
  return false;
}

// ---- Content-feature matchers ---------------------------------------------

function testNeedle(haystack, needle) {
  if (needle instanceof RegExp) return needle.test(haystack);
  return haystack.includes(String(needle));
}

export function matchUserText(needle) {
  return req => req.isGeneration && testNeedle(req.lastUserText, needle);
}

export function matchSystemText(needle) {
  return req => req.isGeneration && testNeedle(req.systemText, needle);
}

export function matchModel(modelSpec) {
  return req => req.isGeneration && (
    modelSpec instanceof RegExp ? modelSpec.test(req.model) : req.model === String(modelSpec)
  );
}

export function matchKind(...kinds) {
  const set = new Set(kinds);
  return req => set.has(req.kind);
}

export function matchHasToolResult(callId) {
  return req => req.isGeneration && req.hasToolResult(callId);
}

export function matchAll(...matchers) {
  return req => matchers.every(fn => fn(req));
}

export function matchAny(...matchers) {
  return req => matchers.some(fn => fn(req));
}

// ---- Streaming / chunking helpers -----------------------------------------

function splitChunks(text, chunkSize) {
  if (!text) return [];
  if (Number.isInteger(chunkSize) && chunkSize > 0) {
    const runes = Array.from(text);
    const out = [];
    for (let i = 0; i < runes.length; i += chunkSize) {
      out.push(runes.slice(i, i + chunkSize).join(''));
    }
    return out;
  }
  // Split after spaces like Alma's mockllm so streams emit realistic multi-chunk deltas.
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ' ') {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function splitHalf(str) {
  if (str.length < 2) return [str];
  const mid = Math.floor(str.length / 2);
  return [str.slice(0, mid), str.slice(mid)];
}

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitUntilAborted(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

// ---- MockLlmServer --------------------------------------------------------

export class MockLlmServer {
  constructor() {
    this._rules = [];
    this._defaultReply = { text: DEFAULT_TEXT };
    this._models = ['mock-1'];
    this._requests = [];
    this._waiters = new Set();
    this._seq = 0;
    this._aborts = 0;
    this._closed = false;
    this.url = '';
    this.port = 0;
    this._server = createServer((req, res) => {
      void this._handle(req, res);
    });
  }

  async start(host = '127.0.0.1', port = 0) {
    this._server.listen(port, host);
    await once(this._server, 'listening');
    const addr = this._server.address();
    this.port = addr.port;
    this.url = `http://${host}:${this.port}`;
    return this;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    for (const waiter of this._waiters) waiter.reject(new Error('mockllm closed'));
    this._waiters.clear();
    this._server.closeAllConnections?.();
    if (this._server.listening) {
      await new Promise(resolve => this._server.close(() => resolve()));
    }
  }

  on(matcher, reply) {
    assert.equal(typeof matcher, 'function', 'mockllm.on(matcher, reply): matcher must be a function');
    this._rules.push({ match: matcher, reply, once: false });
    return this;
  }

  once(matcher, reply) {
    assert.equal(typeof matcher, 'function', 'mockllm.once(matcher, reply): matcher must be a function');
    this._rules.push({ match: matcher, reply, once: true });
    return this;
  }

  setDefault(reply) {
    this._defaultReply = reply ?? { text: DEFAULT_TEXT };
    return this;
  }

  setModels(ids) {
    this._models = [...ids];
    return this;
  }

  requests() {
    return this._requests.slice();
  }

  requestsOf(...kinds) {
    const set = new Set(kinds);
    return this._requests.filter(r => set.has(r.kind));
  }

  aborts() {
    return this._aborts;
  }

  reset() {
    this._requests = [];
    this._rules = [];
    this._defaultReply = { text: DEFAULT_TEXT };
    this._aborts = 0;
    return this;
  }

  waitForRequest(pred, timeoutMs = 5000) {
    const existing = this._requests.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const entry = {
        pred,
        resolve(req) {
          clearTimeout(timer);
          resolve(req);
        },
        reject(err) {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        this._waiters.delete(entry);
        reject(new Error(`mockllm: timed out after ${timeoutMs}ms waiting for matching request`));
      }, timeoutMs);
      timer.unref?.();
      this._waiters.add(entry);
    });
  }

  _nextId() {
    this._seq += 1;
    return this._seq;
  }

  _record(entry) {
    this._requests.push(entry);
    for (const waiter of [...this._waiters]) {
      if (waiter.pred(entry)) {
        this._waiters.delete(waiter);
        waiter.resolve(entry);
      }
    }
  }

  _pickReply(req) {
    for (let i = 0; i < this._rules.length; i++) {
      const rule = this._rules[i];
      if (rule.match(req)) {
        if (rule.once) this._rules.splice(i, 1);
        return typeof rule.reply === 'function' ? rule.reply(req) : rule.reply;
      }
    }
    return typeof this._defaultReply === 'function' ? this._defaultReply(req) : this._defaultReply;
  }

  async _handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let json = null;
    if (rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed;
      } catch {
        // Keep json = null for non-JSON requests.
      }
    }

    const parsedUrl = new URL(req.url || '/', this.url || 'http://127.0.0.1');
    const path = parsedUrl.pathname;
    let kind = '';
    if (req.method === 'POST' && path.endsWith('/chat/completions')) kind = KIND_CHAT;
    else if (req.method === 'POST' && path.endsWith('/responses')) kind = KIND_RESPONSES;
    else if (req.method === 'POST' && path.endsWith('/messages')) kind = KIND_ANTHROPIC;
    else if (req.method === 'GET' && (path.endsWith('/models') || path.endsWith('/models/'))) kind = KIND_MODELS;

    const isGeneration = kind === KIND_CHAT || kind === KIND_RESPONSES || kind === KIND_ANTHROPIC;
    const record = {
      kind,
      isGeneration,
      method: req.method,
      path,
      query: parsedUrl.search.slice(1),
      headers: { ...req.headers },
      rawBody,
      json,
      model: typeof json?.model === 'string' ? json.model : '',
      stream: Boolean(json?.stream),
      time: Date.now(),
      lastUserText: extractLastUserText(kind, json),
      systemText: extractSystemText(kind, json),
      toolNames: extractToolNames(json),
      hasToolResult: callId => checkHasToolResult(rawBody, json, callId),
    };
    this._record(record);

    if (kind === KIND_MODELS) {
      this._serveModels(res, record);
      return;
    }
    if (!kind) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `mockllm: no route for ${req.method} ${path}`, type: 'not_found' } }));
      return;
    }

    const abortController = new AbortController();
    const markClosed = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.on('aborted', markClosed);
    res.on('close', markClosed);

    const reply = this._pickReply(record) ?? { text: DEFAULT_TEXT };
    if (reply.headers && typeof reply.headers === 'object') {
      for (const [k, v] of Object.entries(reply.headers)) {
        if (v !== undefined) res.setHeader(k, v);
      }
    }

    if (reply.stall) {
      await waitUntilAborted(abortController.signal);
      this._aborts += 1;
      return;
    }

    const waitMs = reply.waitMs ?? reply.wait ?? 0;
    if (waitMs > 0) {
      const ok = await sleepAbortable(waitMs, abortController.signal);
      if (!ok) {
        this._aborts += 1;
        return;
      }
    }

    if (reply.status) {
      this._writeError(res, kind, reply);
      return;
    }

    if (kind === KIND_CHAT) await this._serveChat(res, record, reply, abortController.signal);
    else if (kind === KIND_ANTHROPIC) await this._serveAnthropic(res, record, reply, abortController.signal);
    else if (kind === KIND_RESPONSES) await this._serveResponses(res, record, reply, abortController.signal);
  }

  _serveModels(res, record) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (record.headers['anthropic-version'] || record.headers['x-api-key']) {
      res.end(JSON.stringify({
        data: this._models.map(id => ({ id, type: 'model', display_name: id, created_at: '2025-01-01T00:00:00Z' })),
        has_more: false,
        first_id: this._models[0] ?? '',
        last_id: this._models.at(-1) ?? '',
      }));
      return;
    }
    res.end(JSON.stringify({
      object: 'list',
      data: this._models.map(id => ({ id, object: 'model', created: CREATED_TS, owned_by: 'mockllm' })),
    }));
  }

  _writeError(res, kind, reply) {
    const status = reply.status;
    if (!res.hasHeader('content-type')) res.setHeader('Content-Type', 'application/json');
    res.writeHead(status);
    if (reply.errorBody !== undefined) {
      res.end(typeof reply.errorBody === 'string' ? reply.errorBody : JSON.stringify(reply.errorBody));
      return;
    }
    const message = reply.errorMessage || `mockllm scripted error ${status}`;
    if (kind === KIND_ANTHROPIC) {
      const type = status === 400 ? 'invalid_request_error'
        : status === 401 ? 'authentication_error'
          : status === 429 ? 'rate_limit_error'
            : status === 529 ? 'overloaded_error'
              : 'api_error';
      res.end(JSON.stringify({ type: 'error', error: { type, message } }));
      return;
    }
    const type = status === 429 ? 'rate_limit_exceeded' : status < 500 ? 'invalid_request_error' : 'server_error';
    res.end(JSON.stringify({ error: { message, type, code: null } }));
  }

  _normalizeToolCalls(reply, prefix) {
    const raw = reply.toolCalls ?? reply.tool_calls ?? [];
    return raw.map(tc => {
      const id = tc.id || `${prefix}${this._nextId()}`;
      const rawArgs = tc.args ?? tc.arguments ?? '{}';
      const args = typeof rawArgs === 'string' ? (rawArgs.trim() || '{}') : JSON.stringify(rawArgs);
      return { id, name: tc.name, args };
    });
  }

  _computeUsage(record, reply, calls) {
    const reasoning = reply.reasoning ?? reply.reasoningContent ?? reply.reasoning_content ?? '';
    const text = reply.text ?? '';
    if (reply.usage) {
      return {
        input: reply.usage.input ?? reply.usage.prompt_tokens ?? reply.usage.input_tokens ?? 10,
        output: reply.usage.output ?? reply.usage.completion_tokens ?? reply.usage.output_tokens ?? 10,
        reasoning: reply.usage.reasoning ?? reply.usage.reasoning_tokens ?? 0,
        cachedInput: reply.usage.cachedInput ?? reply.usage.cached_tokens ?? reply.usage.cache_read_input_tokens ?? 0,
      };
    }
    const input = approxTokens(record.rawBody);
    let output = approxTokens(text) + approxTokens(reasoning);
    for (const tc of calls) output += approxTokens(tc.args) + 1;
    return { input, output, reasoning: approxTokens(reasoning), cachedInput: 0 };
  }

  async _writeSse(res, eventName, payload, delayMs, signal) {
    if (delayMs > 0) {
      const ok = await sleepAbortable(delayMs, signal);
      if (!ok) {
        this._aborts += 1;
        return false;
      }
    }
    if (signal.aborted || res.writableEnded || res.destroyed) return false;
    const prefix = eventName ? `event: ${eventName}\n` : '';
    const line = typeof payload === 'string' ? payload : JSON.stringify(payload);
    res.write(`${prefix}data: ${line}\n\n`);
    return true;
  }

  _writeMalformed(res, stream, malformedSpec) {
    if (stream) {
      const garbage = typeof malformedSpec === 'string' ? malformedSpec : 'data: {"this is": not json\n\n';
      res.write(garbage);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(typeof malformedSpec === 'string' ? malformedSpec : '<html>definitely not json');
  }

  async _serveChat(res, record, reply, signal) {
    const id = `chatcmpl-mock-${this._nextId()}`;
    const model = record.model || 'mock-1';
    const text = reply.text ?? '';
    const reasoning = reply.reasoning ?? reply.reasoningContent ?? reply.reasoning_content ?? '';
    const calls = this._normalizeToolCalls(reply, 'call_');
    const u = this._computeUsage(record, reply, calls);
    const finishReason = reply.finishReason ?? (calls.length ? 'tool_calls' : 'stop');
    const malformed = reply.malformedSse ?? reply.malformed;
    const delayMs = reply.delayMs ?? reply.delay ?? 0;
    const usage = {
      prompt_tokens: u.input,
      completion_tokens: u.output,
      total_tokens: u.input + u.output,
      prompt_tokens_details: { cached_tokens: u.cachedInput },
      completion_tokens_details: { reasoning_tokens: u.reasoning },
    };

    if (!record.stream) {
      if (malformed) {
        this._writeMalformed(res, false, malformed);
        return;
      }
      const message = { role: 'assistant', content: calls.length && !text ? null : text };
      if (reasoning) message.reasoning_content = reasoning;
      if (calls.length) {
        message.tool_calls = calls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.args },
        }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id,
        object: 'chat.completion',
        created: CREATED_TS,
        model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage,
      }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const sendChunk = (delta, fin = null) => this._writeSse(res, '', {
      id,
      object: 'chat.completion.chunk',
      created: CREATED_TS,
      model,
      choices: [{ index: 0, delta, finish_reason: fin }],
    }, delayMs, signal);

    if (!await sendChunk({ role: 'assistant', content: '' })) return;
    for (const piece of splitChunks(reasoning, reply.chunkSize)) {
      if (!await sendChunk({ reasoning_content: piece })) return;
    }
    for (const piece of splitChunks(text, reply.chunkSize)) {
      if (!await sendChunk({ content: piece })) return;
    }
    if (malformed) {
      this._writeMalformed(res, true, malformed);
      return;
    }
    if (reply.streamError) {
      await this._writeSse(res, '', {
        error: { message: reply.streamError, type: reply.streamErrorType || 'server_error', code: 'mock_stream_error' },
      }, delayMs, signal);
      res.end();
      return;
    }
    if (reply.truncate) {
      res.end();
      return;
    }
    if (reply.cut) {
      res.destroy();
      return;
    }
    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      if (!await sendChunk({
        tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } }],
      })) return;
      for (const piece of splitHalf(tc.args)) {
        if (!await sendChunk({ tool_calls: [{ index: i, function: { arguments: piece } }] })) return;
      }
    }
    if (reply.hold) {
      await waitUntilAborted(signal);
      this._aborts += 1;
      return;
    }
    if (!await sendChunk({}, finishReason)) return;
    if (!await this._writeSse(res, '', {
      id,
      object: 'chat.completion.chunk',
      created: CREATED_TS,
      model,
      choices: [],
      usage,
    }, delayMs, signal)) return;
    res.end('data: [DONE]\n\n');
  }

  async _serveAnthropic(res, record, reply, signal) {
    const seq = this._nextId();
    const id = `msg_mock_${seq}`;
    const model = record.model || 'mock-1';
    const text = reply.text ?? '';
    const reasoning = reply.reasoning ?? reply.reasoningContent ?? reply.reasoning_content ?? '';
    const calls = this._normalizeToolCalls(reply, 'toolu_mock_');
    const u = this._computeUsage(record, reply, calls);
    const stopReason = reply.finishReason ?? (calls.length ? 'tool_use' : 'end_turn');
    const signature = `sig_mock_${seq}`;
    const malformed = reply.malformedSse ?? reply.malformed;
    const delayMs = reply.delayMs ?? reply.delay ?? 0;

    if (!record.stream) {
      if (malformed) {
        this._writeMalformed(res, false, malformed);
        return;
      }
      const content = [];
      if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature });
      if (text) content.push({ type: 'text', text });
      for (const tc of calls) {
        let input = {};
        try { input = JSON.parse(tc.args); } catch { input = {}; }
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
          input_tokens: u.input,
          output_tokens: u.output,
          cache_read_input_tokens: u.cachedInput,
          cache_creation_input_tokens: 0,
        },
      }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const ev = (type, fields) => this._writeSse(res, type, { type, ...fields }, delayMs, signal);

    if (!await ev('message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: u.input,
          output_tokens: 1,
          cache_read_input_tokens: u.cachedInput,
          cache_creation_input_tokens: 0,
        },
      },
    })) return;

    let idx = 0;
    if (reasoning) {
      if (!await ev('content_block_start', { index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } })) return;
      for (const piece of splitChunks(reasoning, reply.chunkSize)) {
        if (!await ev('content_block_delta', { index: idx, delta: { type: 'thinking_delta', thinking: piece } })) return;
      }
      if (!await ev('content_block_delta', { index: idx, delta: { type: 'signature_delta', signature } })) return;
      if (!await ev('content_block_stop', { index: idx })) return;
      idx += 1;
    }
    if (text) {
      if (!await ev('content_block_start', { index: idx, content_block: { type: 'text', text: '' } })) return;
      for (const piece of splitChunks(text, reply.chunkSize)) {
        if (!await ev('content_block_delta', { index: idx, delta: { type: 'text_delta', text: piece } })) return;
      }
      if (!await ev('content_block_stop', { index: idx })) return;
      idx += 1;
    }
    if (malformed) {
      this._writeMalformed(res, true, malformed);
      return;
    }
    if (reply.truncate) {
      res.end();
      return;
    }
    if (reply.cut) {
      res.destroy();
      return;
    }
    for (const tc of calls) {
      if (!await ev('content_block_start', { index: idx, content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} } })) return;
      for (const piece of splitHalf(tc.args)) {
        if (!await ev('content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: piece } })) return;
      }
      if (!await ev('content_block_stop', { index: idx })) return;
      idx += 1;
    }
    if (reply.hold) {
      await waitUntilAborted(signal);
      this._aborts += 1;
      return;
    }
    if (!await ev('message_delta', {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: u.output },
    })) return;
    await ev('message_stop', {});
    res.end();
  }

  async _serveResponses(res, record, reply, signal) {
    const seq = this._nextId();
    const respId = `resp_mock_${seq}`;
    const msgId = `msg_mock_${seq}`;
    const model = record.model || 'mock-1';
    const text = reply.text ?? '';
    const calls = this._normalizeToolCalls(reply, 'call_');
    const u = this._computeUsage(record, reply, calls);
    const malformed = reply.malformedSse ?? reply.malformed;
    const delayMs = reply.delayMs ?? reply.delay ?? 0;
    const usage = {
      input_tokens: u.input,
      output_tokens: u.output,
      total_tokens: u.input + u.output,
      input_tokens_details: { cached_tokens: u.cachedInput },
      output_tokens_details: { reasoning_tokens: u.reasoning },
    };
    const output = [];
    if (text || !calls.length) {
      output.push({
        type: 'message',
        id: msgId,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
      });
    }
    for (let i = 0; i < calls.length; i++) {
      output.push({
        type: 'function_call',
        id: `fc_mock_${seq}_${i}`,
        call_id: calls[i].id,
        name: calls[i].name,
        arguments: calls[i].args,
        status: 'completed',
      });
    }
    const buildResponse = (status, items, withUsage) => ({
      id: respId,
      object: 'response',
      created_at: CREATED_TS,
      model,
      status,
      output: items,
      incomplete_details: null,
      error: null,
      usage: withUsage ? usage : null,
    });

    if (!record.stream) {
      if (malformed) {
        this._writeMalformed(res, false, malformed);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildResponse('completed', output, true)));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    let evSeq = 0;
    const ev = (type, fields) => this._writeSse(res, type, { type, sequence_number: evSeq++, ...fields }, delayMs, signal);

    if (!await ev('response.created', { response: buildResponse('in_progress', [], false) })) return;
    let idx = 0;
    if (text || !calls.length) {
      if (!await ev('response.output_item.added', {
        output_index: idx,
        item: { type: 'message', id: msgId, role: 'assistant', status: 'in_progress', content: [] },
      })) return;
      if (!await ev('response.content_part.added', {
        item_id: msgId,
        output_index: idx,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })) return;
      for (const piece of splitChunks(text, reply.chunkSize)) {
        if (!await ev('response.output_text.delta', {
          item_id: msgId,
          output_index: idx,
          content_index: 0,
          delta: piece,
          logprobs: [],
        })) return;
      }
      if (malformed) {
        this._writeMalformed(res, true, malformed);
        return;
      }
      if (!await ev('response.output_text.done', { item_id: msgId, output_index: idx, content_index: 0, text })) return;
      if (!await ev('response.output_item.done', { output_index: idx, item: output[0] })) return;
      idx += 1;
    }
    if (reply.truncate) {
      res.end();
      return;
    }
    if (reply.cut) {
      res.destroy();
      return;
    }
    for (let i = 0; i < calls.length; i++) {
      const fcId = `fc_mock_${seq}_${i}`;
      const tc = calls[i];
      if (!await ev('response.output_item.added', {
        output_index: idx,
        item: { type: 'function_call', id: fcId, call_id: tc.id, name: tc.name, arguments: '', status: 'in_progress' },
      })) return;
      for (const piece of splitHalf(tc.args)) {
        if (!await ev('response.function_call_arguments.delta', { item_id: fcId, output_index: idx, delta: piece })) return;
      }
      if (!await ev('response.function_call_arguments.done', { item_id: fcId, output_index: idx, arguments: tc.args })) return;
      if (!await ev('response.output_item.done', {
        output_index: idx,
        item: { type: 'function_call', id: fcId, call_id: tc.id, name: tc.name, arguments: tc.args, status: 'completed' },
      })) return;
      idx += 1;
    }
    if (reply.hold) {
      await waitUntilAborted(signal);
      this._aborts += 1;
      return;
    }
    await ev('response.completed', { response: buildResponse('completed', output, true) });
    res.end();
  }
}

export async function createMockLlm(t) {
  const server = new MockLlmServer();
  await server.start();
  t?.after?.(() => server.close());
  return server;
}

// ---- JSON shape assertions ------------------------------------------------

const SHAPE_OBJ = Symbol('shape.obj');
const SHAPE_ARR = Symbol('shape.arr');
const SHAPE_EXACT = Symbol('shape.exact');

const SHAPE_TYPES = new Set(['string', 'number', 'bool', 'boolean', 'object', 'array', 'null', 'any']);

export function obj(spec) {
  return { [SHAPE_OBJ]: spec };
}

export function arr(elemShape) {
  return { [SHAPE_ARR]: elemShape };
}

export function exact(value) {
  return { [SHAPE_EXACT]: value };
}

export function dig(value, ...path) {
  let cur = value;
  for (const segment of path) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[segment];
  }
  return cur;
}

function jsonTypeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'boolean') return 'bool';
  if (t === 'number') return Number.isFinite(value) ? 'number' : 'nan';
  return t;
}

function matchesTypeToken(got, token) {
  if (token === 'any') return true;
  if (token === 'boolean' || token === 'bool') return got === 'bool';
  return got === token;
}

export function shapeErrors(value, shape, path = '$') {
  if (shape && typeof shape === 'object') {
    if (Object.hasOwn(shape, SHAPE_EXACT)) {
      const expected = shape[SHAPE_EXACT];
      if (!Object.is(value, expected)) {
        return [`${path}: got ${JSON.stringify(value)}, want exact ${JSON.stringify(expected)}`];
      }
      return [];
    }
    if (Object.hasOwn(shape, SHAPE_ARR)) {
      if (!Array.isArray(value)) return [`${path}: got ${jsonTypeOf(value)}, want array`];
      const elemShape = shape[SHAPE_ARR];
      if (elemShape === undefined) return [];
      const errs = [];
      for (let i = 0; i < value.length; i++) {
        errs.push(...shapeErrors(value[i], elemShape, `${path}[${i}]`));
      }
      return errs;
    }
    if (Array.isArray(shape)) {
      if (!Array.isArray(value)) return [`${path}: got ${jsonTypeOf(value)}, want array`];
      if (shape.length === 0) return [];
      const errs = [];
      for (let i = 0; i < value.length; i++) {
        errs.push(...shapeErrors(value[i], shape[0], `${path}[${i}]`));
      }
      return errs;
    }
    const spec = Object.hasOwn(shape, SHAPE_OBJ) ? shape[SHAPE_OBJ] : shape;
    if (jsonTypeOf(value) !== 'object') {
      return [`${path}: got ${jsonTypeOf(value)}, want object`];
    }
    const errs = [];
    for (const rawKey of Object.keys(spec).sort()) {
      const optional = rawKey.endsWith('?');
      const key = optional ? rawKey.slice(0, -1) : rawKey;
      if (!Object.hasOwn(value, key)) {
        if (!optional) errs.push(`${path}.${key}: missing`);
        continue;
      }
      errs.push(...shapeErrors(value[key], spec[rawKey], `${path}.${key}`));
    }
    return errs;
  }

  if (typeof shape === 'string') {
    const alts = shape.split('|');
    if (alts.every(token => SHAPE_TYPES.has(token))) {
      const got = jsonTypeOf(value);
      if (alts.some(token => matchesTypeToken(got, token))) return [];
      return [`${path}: got ${got}, want ${shape}`];
    }
    if (value !== shape) {
      return [`${path}: got ${JSON.stringify(value)}, want ${JSON.stringify(shape)}`];
    }
    return [];
  }

  if (typeof shape === 'function') {
    const ok = shape(value);
    return ok ? [] : [`${path}: custom predicate rejected ${JSON.stringify(value)}`];
  }

  if (!Object.is(value, shape)) {
    return [`${path}: got ${JSON.stringify(value)}, want ${JSON.stringify(shape)}`];
  }
  return [];
}

export function assertShape(value, shape, what = 'value') {
  const errs = shapeErrors(value, shape, '$');
  if (errs.length > 0) {
    const preview = JSON.stringify(value)?.slice(0, 800) ?? String(value);
    assert.fail(`${what}: shape mismatch:\n  ${errs.join('\n  ')}\nvalue: ${preview}`);
  }
  return value;
}

// ---- Black-box HTTP contract client & SSE collector -----------------------

class ContractResponse {
  constructor({ status, headers, rawBody, what }) {
    this.status = status;
    this.headers = headers;
    this.rawBody = rawBody;
    this.text = rawBody.toString('utf8');
    this.what = what;
  }

  want(...codes) {
    if (!codes.includes(this.status)) {
      assert.fail(`${this.what}: status ${this.status}, want ${codes.join('|')}; body: ${this.text.slice(0, 500)}`);
    }
    return this;
  }

  json() {
    try {
      return JSON.parse(this.text);
    } catch (error) {
      assert.fail(`${this.what}: body is not valid JSON (${error.message}): ${this.text.slice(0, 300)}`);
    }
  }

  obj() {
    const parsed = this.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      assert.fail(`${this.what}: body is not a JSON object: ${this.text.slice(0, 300)}`);
    }
    return parsed;
  }

  arr() {
    const parsed = this.json();
    if (!Array.isArray(parsed)) {
      assert.fail(`${this.what}: body is not a JSON array: ${this.text.slice(0, 300)}`);
    }
    return parsed;
  }
}

export function connectSse(url, { headers = {}, timeoutMs = 5000 } = {}) {
  const target = new URL(url);
  const events = [];
  const waiters = new Set();
  let heartbeats = 0;
  let closed = false;
  let streamError = null;
  let req = null;
  let activeRes = null;

  const notifyAll = () => {
    for (const waiter of [...waiters]) waiter.check();
  };

  const pushBlock = block => {
    const lines = block.split(/\r?\n/);
    let id = null;
    let event = 'message';
    const dataLines = [];
    let hasFields = false;
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith(':')) {
        heartbeats += 1;
        continue;
      }
      hasFields = true;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let val = colon === -1 ? '' : line.slice(colon + 1);
      if (val.startsWith(' ')) val = val.slice(1);
      if (field === 'id') id = val;
      else if (field === 'event') event = val;
      else if (field === 'data') dataLines.push(val);
    }
    if (!hasFields) return;
    const rawData = dataLines.join('\n');
    let json = null;
    if (rawData.trim()) {
      try { json = JSON.parse(rawData); } catch { json = null; }
    }
    events.push({ id, event, data: rawData, rawData, json, time: Date.now() });
    notifyAll();
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req?.destroy();
      reject(new Error(`SSE connect timed out after ${timeoutMs}ms: ${url}`));
    }, timeoutMs);
    connectTimer.unref?.();

    req = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: 'GET',
      headers: { Accept: 'text/event-stream', ...headers },
    }, res => {
      activeRes = res;
      if (res.statusCode !== 200) {
        const errChunks = [];
        res.on('data', chunk => errChunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(connectTimer);
          const body = Buffer.concat(errChunks).toString('utf8');
          reject(Object.assign(new Error(`SSE ${url} returned HTTP ${res.statusCode}: ${body.slice(0, 300)}`), {
            status: res.statusCode,
            body,
          }));
        });
        return;
      }

      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer = (buffer + chunk).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (block.trim()) pushBlock(block);
        }
      });
      res.on('end', () => {
        closed = true;
        notifyAll();
      });
      res.on('error', err => {
        streamError = err;
        closed = true;
        notifyAll();
      });

      const collector = {
        status: res.statusCode,
        headers: res.headers,
        mark() {
          return events.length;
        },
        events() {
          return events.slice();
        },
        since(mark) {
          return events.slice(mark);
        },
        heartbeats() {
          return heartbeats;
        },
        waitFor(mark, pred, { timeoutMs: waitTimeoutMs = 5000, what = 'SSE event' } = {}) {
          const matcher = typeof pred === 'string' ? ev => ev.event === pred : pred;
          let cursor = mark;
          for (; cursor < events.length; cursor++) {
            if (matcher(events[cursor])) return Promise.resolve(events[cursor]);
          }
          if (closed) {
            return Promise.reject(new Error(`SSE closed while waiting for ${what}; got: ${JSON.stringify(events.slice(mark).map(e => e.event))}`));
          }
          return new Promise((resWait, rejWait) => {
            const waiter = {
              check() {
                for (; cursor < events.length; cursor++) {
                  if (matcher(events[cursor])) {
                    clearTimeout(timer);
                    waiters.delete(waiter);
                    resWait(events[cursor]);
                    return;
                  }
                }
                if (closed) {
                  clearTimeout(timer);
                  waiters.delete(waiter);
                  rejWait(streamError ?? new Error(`SSE closed before ${what}; got: ${JSON.stringify(events.slice(mark).map(e => e.event))}`));
                }
              },
            };
            const timer = setTimeout(() => {
              waiters.delete(waiter);
              const seen = events.slice(mark).map(e => `${e.event}${e.id ? `#${e.id}` : ''}`);
              rejWait(new Error(`SSE timed out after ${waitTimeoutMs}ms waiting for ${what}; received since mark ${mark}: [${seen.join(', ')}]`));
            }, waitTimeoutMs);
            timer.unref?.();
            waiters.add(waiter);
          });
        },
        close() {
          closed = true;
          activeRes?.destroy();
          req?.destroy();
          notifyAll();
        },
      };

      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        resolve(collector);
      }
    });

    req.on('error', err => {
      streamError = err;
      closed = true;
      notifyAll();
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        reject(err);
      }
    });
    req.end();
  });
}

export function createContractClient(origin, { cookie = null, csrf = null, defaultHeaders = {}, timeoutMs = 15_000 } = {}) {
  const baseUrl = new URL(origin);
  let activeCookie = cookie;
  let activeCsrf = csrf;

  function buildHeaders(method, overrides = {}, hasJsonBody = false) {
    const merged = { ...defaultHeaders };
    if (activeCookie) merged.Cookie = activeCookie;
    if (method !== 'GET' && method !== 'HEAD') {
      merged.Origin = baseUrl.origin;
      if (activeCsrf) merged['X-God-Csrf'] = activeCsrf;
    }
    if (hasJsonBody) merged['Content-Type'] = 'application/json';
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined || v === null) {
        for (const existing of Object.keys(merged)) {
          if (existing.toLowerCase() === k.toLowerCase()) delete merged[existing];
        }
      } else {
        for (const existing of Object.keys(merged)) {
          if (existing.toLowerCase() === k.toLowerCase() && existing !== k) delete merged[existing];
        }
        merged[k] = v;
      }
    }
    return merged;
  }

  function request(method, path, { headers = {}, body, rawBody, timeoutMs: reqTimeoutMs = timeoutMs } = {}) {
    let payload = null;
    let hasJson = false;
    if (rawBody !== undefined) {
      payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      hasJson = true;
    }

    const reqHeaders = buildHeaders(method, headers, hasJson);
    if (payload && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    const what = `${method} ${path}`;

    return new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: baseUrl.hostname,
        port: baseUrl.port,
        path,
        method,
        headers: reqHeaders,
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          clearTimeout(timer);
          resolve(new ContractResponse({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
            what,
          }));
        });
        res.on('error', err => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const timer = setTimeout(() => {
        req.destroy(new Error(`${what}: request timed out after ${reqTimeoutMs}ms`));
      }, reqTimeoutMs);
      timer.unref?.();

      req.on('error', err => {
        clearTimeout(timer);
        reject(err);
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    origin: baseUrl.origin,
    get auth() {
      return { cookie: activeCookie, csrf: activeCsrf };
    },
    setAuth({ cookie: nextCookie, csrf: nextCsrf } = {}) {
      if (nextCookie !== undefined) activeCookie = nextCookie;
      if (nextCsrf !== undefined) activeCsrf = nextCsrf;
      return this;
    },
    clearAuth() {
      activeCookie = null;
      activeCsrf = null;
      return this;
    },
    request,
    get(path, opts) {
      return request('GET', path, opts);
    },
    post(path, body, opts = {}) {
      return request('POST', path, body === undefined ? opts : { ...opts, body });
    },
    put(path, body, opts = {}) {
      return request('PUT', path, body === undefined ? opts : { ...opts, body });
    },
    patch(path, body, opts = {}) {
      return request('PATCH', path, body === undefined ? opts : { ...opts, body });
    },
    del(path, opts) {
      return request('DELETE', path, opts);
    },
    openSse(path, { headers = {}, timeoutMs: sseTimeoutMs = 5000 } = {}) {
      const sseHeaders = buildHeaders('GET', headers, false);
      return connectSse(`${baseUrl.origin}${path}`, { headers: sseHeaders, timeoutMs: sseTimeoutMs });
    },
  };
}
