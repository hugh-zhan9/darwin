import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  KIND_ANTHROPIC,
  KIND_CHAT,
  KIND_MODELS,
  KIND_RESPONSES,
  arr,
  assertShape,
  connectSse,
  createContractClient,
  createMockLlm,
  dig,
  exact,
  matchAll,
  matchAny,
  matchHasToolResult,
  matchKind,
  matchModel,
  matchSystemText,
  matchUserText,
  obj,
  shapeErrors,
} from './helpers/mockllm.mjs';

function parseSseFrames(text) {
  const frames = [];
  for (const block of text.split(/\n\n+/)) {
    if (!block.trim()) continue;
    let event = '';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const raw = dataLines.join('\n');
    let json = null;
    if (raw && raw !== '[DONE]') {
      try { json = JSON.parse(raw); } catch { json = null; }
    }
    frames.push({ event, raw, json });
  }
  return frames;
}

test('mockllm OpenAI /v1/chat/completions supports streaming SSE, non-streaming JSON, reasoning, tool_calls, and usage', async t => {
  const llm = await createMockLlm(t);

  llm.on(matchUserText('STREAM_WITH_TOOLS'), {
    reasoning: 'Inspecting files first.',
    text: 'Calling read tool now.',
    toolCalls: [{ id: 'call_read_1', name: 'read', args: { path: 'README.md' } }],
    usage: { input: 120, output: 45, reasoning: 12, cachedInput: 64 },
    chunkSize: 6,
  });

  llm.on(matchUserText('NON_STREAM_JSON'), {
    reasoning: 'Quick check.',
    text: 'Plain JSON answer.',
    usage: { input: 30, output: 10, reasoning: 4, cachedInput: 8 },
  });

  // 1. Streaming SSE request
  const streamRes = await fetch(`${llm.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-test',
      stream: true,
      messages: [
        { role: 'system', content: 'You are Darwin.' },
        { role: 'user', content: 'Run STREAM_WITH_TOOLS please' },
      ],
    }),
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const frames = parseSseFrames(await streamRes.text());
  assert.equal(frames.at(-1).raw, '[DONE]');

  let reasoning = '';
  let content = '';
  let toolArgs = '';
  let toolName = '';
  let toolId = '';
  let finishReason = null;
  let usage = null;
  for (const frame of frames) {
    if (!frame.json) continue;
    if (frame.json.usage) usage = frame.json.usage;
    const choice = frame.json.choices?.[0];
    if (!choice) continue;
    if (choice.delta?.reasoning_content) reasoning += choice.delta.reasoning_content;
    if (choice.delta?.content) content += choice.delta.content;
    if (choice.delta?.tool_calls?.[0]) {
      const tc = choice.delta.tool_calls[0];
      if (tc.id) toolId = tc.id;
      if (tc.function?.name) toolName = tc.function.name;
      if (tc.function?.arguments) toolArgs += tc.function.arguments;
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }
  assert.equal(reasoning, 'Inspecting files first.');
  assert.equal(content, 'Calling read tool now.');
  assert.equal(toolId, 'call_read_1');
  assert.equal(toolName, 'read');
  assert.deepEqual(JSON.parse(toolArgs), { path: 'README.md' });
  assert.equal(finishReason, 'tool_calls');
  assert.deepEqual(usage, {
    prompt_tokens: 120,
    completion_tokens: 45,
    total_tokens: 165,
    prompt_tokens_details: { cached_tokens: 64 },
    completion_tokens_details: { reasoning_tokens: 12 },
  });

  // 2. Non-streaming JSON request
  const jsonRes = await fetch(`${llm.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-test',
      stream: false,
      messages: [{ role: 'user', content: 'Do NON_STREAM_JSON' }],
    }),
  });
  assert.equal(jsonRes.status, 200);
  const body = await jsonRes.json();
  assertShape(body, obj({
    id: 'string',
    object: 'chat.completion',
    model: 'gpt-test',
    choices: arr(obj({
      index: 0,
      finish_reason: 'stop',
      message: obj({
        role: 'assistant',
        content: 'Plain JSON answer.',
        reasoning_content: 'Quick check.',
      }),
    })),
    usage: obj({
      prompt_tokens: 30,
      completion_tokens: 10,
      total_tokens: 40,
    }),
  }), 'openai non-stream json');

  // Verify request capture & kind filtering
  assert.equal(llm.requests().length, 2);
  assert.equal(llm.requestsOf(KIND_CHAT).length, 2);
  assert.equal(llm.requestsOf(KIND_ANTHROPIC).length, 0);
  assert.equal(llm.requests()[0].systemText, 'You are Darwin.');
  assert.equal(llm.requests()[0].lastUserText, 'Run STREAM_WITH_TOOLS please');
});

test('mockllm Anthropic /v1/messages supports streaming SSE and non-streaming JSON with thinking and tool_use', async t => {
  const llm = await createMockLlm(t);

  llm.on(matchAll(matchKind(KIND_ANTHROPIC), matchUserText('ANTHROPIC_STREAM')), {
    reasoning: 'Step by step.',
    text: 'Ready to inspect.',
    toolCalls: [{ id: 'toolu_99', name: 'grep', args: { pattern: 'room2' } }],
    usage: { input: 80, output: 25, cachedInput: 16 },
    chunkSize: 5,
  });

  llm.on(matchAll(matchKind(KIND_ANTHROPIC), matchUserText('ANTHROPIC_JSON')), {
    text: 'Non-streaming Anthropic reply.',
    usage: { input: 40, output: 12 },
  });

  // 1. Streaming SSE
  const sseRes = await fetch(`${llm.url}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      stream: true,
      system: [{ type: 'text', text: 'Anthropic sys prompt' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Trigger ANTHROPIC_STREAM' }] }],
    }),
  });
  assert.equal(sseRes.status, 200);
  const frames = parseSseFrames(await sseRes.text());
  assert.equal(frames[0].event, 'message_start');
  assert.equal(frames.at(-1).event, 'message_stop');

  const thinking = frames
    .filter(f => f.json?.delta?.type === 'thinking_delta')
    .map(f => f.json.delta.thinking)
    .join('');
  const text = frames
    .filter(f => f.json?.delta?.type === 'text_delta')
    .map(f => f.json.delta.text)
    .join('');
  const toolInput = frames
    .filter(f => f.json?.delta?.type === 'input_json_delta')
    .map(f => f.json.delta.partial_json)
    .join('');
  const stopDelta = frames.find(f => f.event === 'message_delta');
  assert.equal(thinking, 'Step by step.');
  assert.equal(text, 'Ready to inspect.');
  assert.deepEqual(JSON.parse(toolInput), { pattern: 'room2' });
  assert.equal(stopDelta.json.delta.stop_reason, 'tool_use');
  assert.equal(stopDelta.json.usage.output_tokens, 25);

  // 2. Non-streaming JSON
  const jsonRes = await fetch(`${llm.url}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      stream: false,
      system: 'Anthropic JSON sys',
      messages: [{ role: 'user', content: 'Trigger ANTHROPIC_JSON' }],
    }),
  });
  assert.equal(jsonRes.status, 200);
  const body = await jsonRes.json();
  assertShape(body, obj({
    id: 'string',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5',
    stop_reason: 'end_turn',
    content: arr(obj({ type: 'text', text: 'Non-streaming Anthropic reply.' })),
    usage: obj({ input_tokens: 40, output_tokens: 12 }),
  }), 'anthropic non-stream json');

  assert.equal(llm.requestsOf(KIND_ANTHROPIC).length, 2);
  assert.equal(llm.requestsOf(KIND_ANTHROPIC)[0].systemText, 'Anthropic sys prompt');
});

test('mockllm routes by matchUserText/matchSystemText/matchModel/once/setDefault without FIFO interference and supports errors, malformedSse, delayMs, reset', async t => {
  const llm = await createMockLlm(t);
  llm.setModels(['model-a', 'model-b']);
  llm.setDefault({ text: 'fallback-default' });

  // Register content-based rules in reverse order from how requests arrive.
  llm.on(matchSystemText('CLASSIFIER_SYSTEM'), { text: 'classified-ok' });
  llm.on(matchModel('fast-mini'), { text: 'mini-routed' });
  llm.once(matchUserText('ONCE_ONLY'), { text: 'first-hit' });
  llm.on(matchUserText('ONCE_ONLY'), { text: 'second-hit' });
  llm.on(matchUserText('ERR_503'), {
    status: 503,
    headers: { 'Retry-After': '7' },
    errorBody: { error: { code: 'overloaded', message: 'scripted 503' } },
  });
  llm.on(matchUserText('BAD_SSE'), { malformedSse: true });
  llm.on(matchUserText('SLOW_CHUNK'), { text: 'ab cd', chunkSize: 2, delayMs: 15 });
  llm.on(matchHasToolResult('call_xyz'), { text: 'saw-tool-result' });
  llm.on(matchAny(matchUserText('ALIAS_A'), matchUserText('ALIAS_B')), { text: 'alias-hit' });

  const postChat = async (payload) => fetch(`${llm.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // Models endpoint (OpenAI + Anthropic shapes)
  const openaiModels = await (await fetch(`${llm.url}/v1/models`)).json();
  assert.deepEqual(openaiModels.data.map(m => m.id), ['model-a', 'model-b']);
  const anthropicModels = await (await fetch(`${llm.url}/v1/models`, {
    headers: { 'anthropic-version': '2023-06-01' },
  })).json();
  assert.deepEqual(anthropicModels.data.map(m => m.id), ['model-a', 'model-b']);
  assert.equal(llm.requestsOf(KIND_MODELS).length, 2);

  // Out-of-order concurrent requests still hit their exact scripted handlers!
  const [r1, r2, r3, r4, r5, r6] = await Promise.all([
    postChat({ model: 'main', messages: [{ role: 'user', content: 'UNMATCHED' }] }).then(r => r.json()),
    postChat({ model: 'fast-mini', messages: [{ role: 'user', content: 'whatever' }] }).then(r => r.json()),
    postChat({ model: 'main', messages: [{ role: 'system', content: 'CLASSIFIER_SYSTEM prompt' }, { role: 'user', content: 'x' }] }).then(r => r.json()),
    postChat({ model: 'main', messages: [{ role: 'user', content: 'ALIAS_B' }] }).then(r => r.json()),
    postChat({ model: 'main', messages: [{ role: 'tool', tool_call_id: 'call_xyz', content: 'ok' }, { role: 'user', content: 'done' }] }).then(r => r.json()),
    postChat({ model: 'main', messages: [{ role: 'user', content: 'ERR_503' }] }),
  ]);

  assert.equal(r1.choices[0].message.content, 'fallback-default');
  assert.equal(r2.choices[0].message.content, 'mini-routed');
  assert.equal(r3.choices[0].message.content, 'classified-ok');
  assert.equal(r4.choices[0].message.content, 'alias-hit');
  assert.equal(r5.choices[0].message.content, 'saw-tool-result');
  assert.equal(r6.status, 503);
  assert.equal(r6.headers.get('retry-after'), '7');
  assert.deepEqual(await r6.json(), { error: { code: 'overloaded', message: 'scripted 503' } });

  // once() fires exactly once then falls through to persistent on()
  const once1 = await (await postChat({ model: 'main', messages: [{ role: 'user', content: 'ONCE_ONLY' }] })).json();
  const once2 = await (await postChat({ model: 'main', messages: [{ role: 'user', content: 'ONCE_ONLY' }] })).json();
  assert.equal(once1.choices[0].message.content, 'first-hit');
  assert.equal(once2.choices[0].message.content, 'second-hit');

  // malformedSse yields broken JSON payload
  const badSse = await postChat({ model: 'main', stream: true, messages: [{ role: 'user', content: 'BAD_SSE' }] });
  assert.equal(badSse.status, 200);
  assert.match(await badSse.text(), /not json/);

  // delayMs + chunkSize delays streamed chunks
  const t0 = Date.now();
  const slowRes = await postChat({ model: 'main', stream: true, messages: [{ role: 'user', content: 'SLOW_CHUNK' }] });
  const slowText = await slowRes.text();
  assert.ok(Date.now() - t0 >= 40, 'expected scripted chunk delayMs to apply');
  assert.match(slowText, /\[DONE\]/);

  // OpenAI responses endpoint smoke check
  llm.on(matchKind(KIND_RESPONSES), { text: 'responses-ok' });
  const respRes = await fetch(`${llm.url}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-resp', stream: false, input: 'hi' }),
  });
  assert.equal(respRes.status, 200);
  const respBody = await respRes.json();
  assert.equal(respBody.output[0].content[0].text, 'responses-ok');

  // reset() clears rules and recorded requests cleanly
  llm.reset();
  assert.equal(llm.requests().length, 0);
  const afterReset = await (await postChat({ model: 'fast-mini', messages: [{ role: 'user', content: 'ONCE_ONLY' }] })).json();
  assert.equal(afterReset.choices[0].message.content, 'ok');
  assert.equal(llm.requests().length, 1);
});

test('assertShape, dig, createContractClient, and SSE collector enforce strict black-box contracts', async t => {
  // assertShape unions, optional keys, exact values, nested obj/arr
  const sample = {
    id: 'room-1',
    mode: 'race',
    count: 3,
    active: true,
    note: null,
    literalTypeWord: 'string',
    items: [{ name: 'a', score: 1 }, { name: 'b', score: null, extra: 'allowed' }],
  };
  assertShape(sample, obj({
    id: 'string',
    mode: 'race',
    count: 3,
    active: 'bool',
    note: 'string|null',
    'missingOptional?': 'number',
    literalTypeWord: exact('string'),
    items: arr(obj({ name: 'string', score: 'number|null' })),
  }), 'sample payload');

  assert.equal(dig(sample, 'items', 1, 'name'), 'b');
  assert.equal(dig(sample, 'items', 9, 'name'), undefined);

  const badErrors = shapeErrors(
    { id: 42, items: [{ name: 'ok' }, { name: 99 }] },
    obj({ id: 'string', requiredKey: 'bool', items: arr(obj({ name: 'string' })) }),
  );
  assert.equal(badErrors.length, 3);
  assert.match(badErrors.join('\n'), /\$\.id: got number, want string/);
  assert.match(badErrors.join('\n'), /\$\.requiredKey: missing/);
  assert.match(badErrors.join('\n'), /\$\.items\[1\]\.name: got number, want string/);
  assert.throws(() => assertShape({ a: 1 }, obj({ a: 'string' }), 'bad'), /shape mismatch/);

  // SSE collector mark() + waitFor() + createContractClient against a tiny local HTTP server
  const clients = new Set();
  const srv = createServer((req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.url === '/emit' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const payload = Buffer.concat(chunks).toString('utf8');
        for (const c of clients) c.write(`id: 7\nevent: change\ndata: ${payload}\n\n`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sent: true }));
      });
      return;
    }
    if (req.url === '/emit-crlf' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const payload = Buffer.concat(chunks).toString('utf8');
        for (const c of clients) {
          c.write(`id: 8\r\nevent: crlf\r\ndata: ${payload}\r`);
          setTimeout(() => c.write('\n\r\n'), 10);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sent: true }));
      });
      return;
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => {
    for (const c of clients) c.end();
    srv.closeAllConnections?.();
    srv.close();
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const client = createContractClient(origin);
  const sse = await connectSse(`${origin}/events`);
  t.after(() => sse.close());

  const ready = await sse.waitFor(0, 'ready', { timeoutMs: 2000, what: 'ready frame' });
  assert.deepEqual(ready.json, { ok: true });

  const mark = sse.mark();
  const emitted = (await client.post('/emit', { id: 'deliv-1', seq: 7 })).want(200).obj();
  assertShape(emitted, obj({ sent: true }), 'emit reply');

  const change = await sse.waitFor(mark, ev => ev.event === 'change' && ev.json?.id === 'deliv-1', {
    timeoutMs: 2000,
    what: 'change event',
  });
  assert.equal(change.id, '7');
  assert.deepEqual(change.json, { id: 'deliv-1', seq: 7 });
  assert.equal(sse.since(mark).length, 1);

  // Split \r\n across TCP chunks must still parse as a clean SSE frame.
  const crlfMark = sse.mark();
  (await client.post('/emit-crlf', { split: true })).want(200);
  const crlfEv = await sse.waitFor(crlfMark, 'crlf', { timeoutMs: 2000, what: 'split CRLF SSE event' });
  assert.equal(crlfEv.id, '8');
  assert.deepEqual(crlfEv.json, { split: true });
});
