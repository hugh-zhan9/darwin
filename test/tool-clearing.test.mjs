import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyToolOutputsCleared,
  CLEAR_MIN_CHARS,
  clearableToolOutput,
  clearedToolOutputNote,
  clearOldToolOutputs,
  estimateTokensFromText,
  hasToolOutputMedia,
  isClearedToolOutputNote,
  KEEP_LAST_RESULTS,
  MAX_PROTECT_TOKENS,
  MIN_SAVED_TOKENS,
  NATIVE_IMAGE_TOKEN_ESTIMATE,
  planToolOutputClearing,
  TOOL_OUTPUTS_CLEARED_KEY,
  toolOutputProtectTokens,
} from '../src/darwin-tool-clearing.mjs';
import { createDarwinSession } from '../src/darwin-runtime.mjs';

function piToolResult(toolCallId, text, extraContent = []) {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'bash',
    content: [{ type: 'text', text }, ...extraContent],
    isError: false,
    timestamp: 1,
  };
}

function modelToolMsg(parts) {
  return { role: 'tool', content: parts };
}

function uiMsg(parts) {
  return { id: 'u1', role: 'assistant', parts };
}

test('toolOutputProtectTokens enforces Infinity for missing/non-positive budgets, 25% scaling, floor 1, and 40k cap', () => {
  assert.equal(toolOutputProtectTokens(undefined), Infinity);
  assert.equal(toolOutputProtectTokens(0), Infinity);
  assert.equal(toolOutputProtectTokens(-100), Infinity);
  assert.equal(toolOutputProtectTokens(Number.NaN), Infinity);
  assert.equal(toolOutputProtectTokens(2), 1);
  assert.equal(toolOutputProtectTokens(100_000), 25_000);
  assert.equal(toolOutputProtectTokens(160_000), MAX_PROTECT_TOKENS);
  assert.equal(toolOutputProtectTokens(1_000_000), MAX_PROTECT_TOKENS);
});

test('estimateTokensFromText accounts for CJK density and caps inline base64 images instead of billing chars/4', () => {
  assert.equal(estimateTokensFromText(''), 0);
  assert.equal(estimateTokensFromText('abcd'.repeat(100)), 100);
  assert.equal(estimateTokensFromText('中'.repeat(100)), 50);
  const giantBase64 = 'A'.repeat(200_000);
  const withDataUrl = `prefix data:image/png;base64,${giantBase64} suffix`;
  const est = estimateTokensFromText(withDataUrl);
  assert.ok(est >= NATIVE_IMAGE_TOKEN_ESTIMATE && est < NATIVE_IMAGE_TOKEN_ESTIMATE + 50, `unexpected image estimate: ${est}`);
  const withJsonBinary = JSON.stringify({ image_base64: giantBase64 });
  const jsonEst = estimateTokensFromText(withJsonBinary);
  assert.ok(jsonEst >= NATIVE_IMAGE_TOKEN_ESTIMATE && jsonEst < NATIVE_IMAGE_TOKEN_ESTIMATE + 50);
});

test('planToolOutputClearing protects newest KEEP_LAST_RESULTS, enforces MIN_SAVED_TOKENS guard, and advances monotonically', () => {
  // 1. Fewer than or equal to KEEP_LAST_RESULTS -> nothing cleared even if huge.
  const onlyThree = [
    { toolCallId: 'c1', tokens: 20_000, chars: 80_000 },
    { toolCallId: 'c2', tokens: 20_000, chars: 80_000 },
    { toolCallId: 'c3', tokens: 20_000, chars: 80_000 },
  ];
  assert.equal(planToolOutputClearing(onlyThree, 1_000), null);

  // 2. Savings below MIN_SAVED_TOKENS (8,000) -> refuses to churn prompt cache.
  const tinySavings = [
    { toolCallId: 'c1', tokens: 4_000, chars: 16_000 },
    { toolCallId: 'c2', tokens: 3_500, chars: 14_000 },
    { toolCallId: 'c3', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c4', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c5', tokens: 5_000, chars: 20_000 },
  ];
  assert.equal(planToolOutputClearing(tinySavings, 10_000), null);

  // 3. Savings >= MIN_SAVED_TOKENS -> clears up to boundary and protects newest 3.
  const enough = [
    { toolCallId: 'c1', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c2', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c3', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c4', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c5', tokens: 5_000, chars: 20_000 },
  ];
  const firstPlan = planToolOutputClearing(enough, 10_000);
  assert.ok(firstPlan);
  assert.equal(firstPlan.through, 'c2');
  assert.deepEqual([...firstPlan.cleared].sort(), ['c1', 'c2']);
  assert.deepEqual([...firstPlan.newlyCleared].sort(), ['c1', 'c2']);
  assert.equal(firstPlan.savedTokens, (5_000 - 60) * 2);

  // 4. Monotonic boundary: re-planning with previousThrough='c2' on same entries returns null.
  assert.equal(planToolOutputClearing(enough, 10_000, { previousThrough: 'c2' }), null);

  // 5. Monotonic boundary: never retreats if protectTokens grows larger (boundary < prevIndex).
  assert.equal(planToolOutputClearing(enough, 100_000, { previousThrough: 'c2' }), null);

  // 6. Incremental savings guard: adding one 4,000-token output after previousThrough='c2'
  //    must NOT re-count c1+c2 to bypass MIN_SAVED_TOKENS (4,000 - 60 < 8,000 -> null!).
  const smallStep = [
    ...enough.slice(0, 2),
    { toolCallId: 'c3', tokens: 4_000, chars: 16_000 },
    { toolCallId: 'c4', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c5', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c6', tokens: 5_000, chars: 20_000 },
  ];
  assert.equal(planToolOutputClearing(smallStep, 10_000, { previousThrough: 'c2' }), null);

  // 7. Once incremental outputs after c2 reach >= MIN_SAVED_TOKENS, boundary advances monotonically!
  const bigStep = [
    ...enough.slice(0, 2),
    { toolCallId: 'c3', tokens: 4_500, chars: 18_000 },
    { toolCallId: 'c4', tokens: 4_500, chars: 18_000 },
    { toolCallId: 'c5', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c6', tokens: 5_000, chars: 20_000 },
    { toolCallId: 'c7', tokens: 5_000, chars: 20_000 },
  ];
  const secondPlan = planToolOutputClearing(bigStep, 10_000, { previousThrough: 'c2' });
  assert.ok(secondPlan);
  assert.equal(secondPlan.through, 'c4');
  assert.deepEqual([...secondPlan.newlyCleared].sort(), ['c3', 'c4']);
  assert.deepEqual([...secondPlan.cleared].sort(), ['c1', 'c2', 'c3', 'c4']);
  assert.equal(secondPlan.savedTokens, (4_500 - 60) * 2);
});

test('clearOldToolOutputs skips short (<600 chars) and media-bearing outputs, preserves originals, and is deterministic/idempotent', () => {
  const bigA = 'A'.repeat(20_000); // ~5,000 tokens
  const bigB = 'B'.repeat(20_000); // ~5,000 tokens
  const shortText = 'S'.repeat(CLEAR_MIN_CHARS - 1);
  const recent1 = 'R1'.repeat(5_000);
  const recent2 = 'R2'.repeat(5_000);
  const recent3 = 'R3'.repeat(5_000);

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'run tools' }] },
    piToolResult('call_big_1', bigA),
    piToolResult('call_short', shortText),
    piToolResult('call_img', 'X'.repeat(24_000), [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]),
    piToolResult('call_big_2', bigB),
    piToolResult('call_recent_1', recent1),
    piToolResult('call_recent_2', recent2),
    piToolResult('call_recent_3', recent3),
  ];

  // Media and short checks directly
  assert.equal(hasToolOutputMedia(messages[3].content), true);
  assert.equal(clearableToolOutput(messages[2]), null);
  assert.equal(clearableToolOutput(messages[3]), null);
  assert.deepEqual(clearableToolOutput(messages[1]), { toolCallId: 'call_big_1', chars: 20_000 });

  const result = clearOldToolOutputs(messages, 10_000);
  assert.equal(result.changed, true);
  assert.equal(result.through, 'call_big_2');
  assert.ok(result.savedTokens >= MIN_SAVED_TOKENS);
  assert.deepEqual(result.originals.map(m => m.toolCallId), ['call_big_1', 'call_big_2']);
  assert.equal(result.originals[0].content[0].text, bigA);

  // Replaced notes are deterministic one-line strings referencing toolCallId & archive.
  const note1 = result.messages[1].content[0].text;
  const note2 = result.messages[4].content[0].text;
  assert.equal(isClearedToolOutputNote(note1), true);
  assert.equal(note1.includes('\n'), false);
  assert.equal(note1, clearedToolOutputNote(20_000, 'call_big_1'));
  assert.equal(note2, clearedToolOutputNote(20_000, 'call_big_2'));

  // Short output, media output, and newest 3 outputs remain intact!
  assert.equal(result.messages[2].content[0].text, shortText);
  assert.equal(result.messages[3].content.length, 2);
  assert.equal(result.messages[3].content[1].type, 'image');
  assert.equal(result.messages[5].content[0].text, recent1);
  assert.equal(result.messages[6].content[0].text, recent2);
  assert.equal(result.messages[7].content[0].text, recent3);

  // Re-running applyToolOutputsCleared on raw messages produces byte-identical notes (prompt-cache preservation).
  const applied = applyToolOutputsCleared(messages, result.through);
  assert.deepEqual(applied, result.messages);

  // Re-applying on already-cleared messages is a strict no-op (exact same reference).
  assert.equal(applyToolOutputsCleared(result.messages, result.through), result.messages);
  // Missing boundary or null through is a strict no-op.
  assert.equal(applyToolOutputsCleared(messages, null), messages);
  assert.equal(applyToolOutputsCleared(messages, 'call_missing'), messages);
});

test('clearOldToolOutputs and applyToolOutputsCleared also support model tool-result and UI message parts + media shapes', () => {
  const payload = 'M'.repeat(20_000);
  const modelMessages = [
    modelToolMsg([
      { type: 'tool-result', toolCallId: 'm1', output: { type: 'text', value: payload } },
      { type: 'tool-result', toolCallId: 'm_media', output: { image_cache_file: '/tmp/shot.png', text: payload } },
      { type: 'tool-result', toolCallId: 'm2', result: payload },
    ]),
    modelToolMsg([
      { type: 'tool-result', toolCallId: 'm3', output: { type: 'text', value: 'recent' } },
      { type: 'tool-result', toolCallId: 'm4', output: { type: 'text', value: 'recent' } },
      { type: 'tool-result', toolCallId: 'm5', output: { type: 'text', value: 'recent' } },
    ]),
  ];
  const clearedModel = clearOldToolOutputs(modelMessages, 100);
  assert.equal(clearedModel.through, 'm2');
  assert.equal(clearedModel.messages[0].content[0].output.value, clearedToolOutputNote(20_000, 'm1'));
  assert.equal(clearedModel.messages[0].content[1].output.image_cache_file, '/tmp/shot.png');
  assert.equal(clearedModel.messages[0].content[2].output.value, clearedToolOutputNote(20_000, 'm2'));
  assert.equal('result' in clearedModel.messages[0].content[2], false);
  assert.equal(clearedModel.originals.length, 1);
  assert.deepEqual(clearedModel.originals[0].content.map(p => p.toolCallId), ['m1', 'm2']);
  assert.deepEqual(applyToolOutputsCleared(modelMessages, 'm2'), clearedModel.messages);

  const uiMessages = [
    uiMsg([
      { type: 'tool-bash', state: 'output-available', toolCallId: 'u1', output: payload },
      { type: 'dynamic-tool', state: 'output-available', toolCallId: 'u_img', output: { image_base64: 'abc', text: payload } },
      { type: 'tool-read', state: 'output-available', toolCallId: 'u2', output: payload },
      { type: 'tool-bash', state: 'output-available', toolCallId: 'u3', output: 'tail1' },
      { type: 'tool-bash', state: 'output-available', toolCallId: 'u4', output: 'tail2' },
      { type: 'tool-bash', state: 'output-available', toolCallId: 'u5', output: 'tail3' },
    ]),
  ];
  const clearedUi = clearOldToolOutputs(uiMessages, 100);
  assert.equal(clearedUi.through, 'u2');
  assert.equal(clearedUi.messages[0].parts[0].output, clearedToolOutputNote(20_000, 'u1'));
  assert.equal(clearedUi.messages[0].parts[1].output.image_base64, 'abc');
  assert.equal(clearedUi.messages[0].parts[2].output, clearedToolOutputNote(20_000, 'u2'));
  assert.equal(clearedUi.messages[0].parts[3].output, 'tail1');
  assert.deepEqual(applyToolOutputsCleared(uiMessages, 'u2'), clearedUi.messages);
});

test('createDarwinSession wires compaction tool-output clearing, archives originals, applies deterministic notes on subsequent turns, and restores boundary on resume', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync('/tmp/darwin-tool-clearing-');
  const cwd = join(dir, 'repo');
  const stateDir = join(dir, 'state');
  const piDir = join(dir, 'pi');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(cwd, { recursive: true });

  // Create multi-line fixture files:
  // - log1 & log2: ~22k chars (~5.5k tokens each) -> older outputs to be cleared (~10.8k >= 8k savings)
  // - log3..log5: ~10k chars (~2.5k tokens each) -> newest 3 protected outputs (7.5k tokens)
  // With contextWindow=64k and reserveTokens=16384:
  // - targetLimit=47616 -> protectTokens=11904 (7.5k + 5.5k > 11904 => clears log1 & log2!)
  // - Turn 2 (~18.5k) < keepRecentTokens (20k), Turn 1 (~15k) + Turn 2 (~18.5k) = ~33.5k (< 47.6k auto-compact, >= 20k manual compact!)
  for (let i = 1; i <= 5; i++) {
    const lineCount = i <= 2 ? 400 : 180;
    const lines = [`LOG_${i}_MARKER`];
    for (let n = 0; n < lineCount; n++) lines.push(`entry_${i}_${String(n).padStart(4, '0')}_${'x'.repeat(40)}`);
    writeFileSync(join(cwd, `log${i}.txt`), lines.join('\n') + '\n');
  }

  const seenBodies = [];
  let turnStage = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seenBodies.push(body);

    const rawSystem = JSON.stringify(body.messages[0] ?? {});
    const isCompactionCall = !Array.isArray(body.tools) || body.tools.length === 0 || rawSystem.includes('summarizing conversations');
    let delta;
    let finish = 'stop';

    // Compaction summary request from Pi (sent with no tools)
    if (isCompactionCall) {
      delta = { role: 'assistant', content: '## Goal\nRead logs.\n## Progress\nRead log1..log5.' };
    } else if (turnStage === 0) {
      // Turn 1: sizable opening turn (~15k tokens) summarized away on manual compact().
      turnStage = 1;
      delta = { role: 'assistant', content: 'Opening audit preface.\n' + 'audit_context_line '.repeat(3_200) };
    } else if (turnStage >= 1 && turnStage <= 5) {
      // Turn 2: chain 5 `read` tool calls inside a single kept turn (2 old large outputs + 3 recent kept outputs).
      const idx = turnStage;
      turnStage++;
      delta = {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: `call_read_${idx}`,
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: `log${idx}.txt` }) },
        }],
      };
      finish = 'tool_calls';
    } else if (turnStage === 6) {
      turnStage = 7;
      delta = { role: 'assistant', content: 'Finished reading all 5 logs.' };
    } else {
      delta = { role: 'assistant', content: 'Post-compaction follow-up answer.' };
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta, finish_reason: null }],
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
    }) + '\n\n');
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  const config = {
    defaultModel: 'fixture/worker',
    modelProviders: {
      fixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        apiKeyEnv: 'FIXTURE_KEY',
        models: [{ id: 'worker', contextWindow: 64_000, maxTokens: 4_096 }],
      },
    },
  };
  const env = { HOME: dir, PI_CODING_AGENT_DIR: piDir, FIXTURE_KEY: 'synthetic' };

  const first = await createDarwinSession({ cwd, stateDir, config, env, mode: 'full-auto', allowSubagents: false });
  const sid = first.session.sessionId;
  let archivePath;
  let clearedThrough;
  try {
    await first.session.prompt('Start log audit.');
    await first.session.prompt('Read log1 through log5 now.');
    assert.equal(first.session.getLastAssistantText(), 'Finished reading all 5 logs.');
    assert.equal(first.getToolClearingState().through, null);

    // Trigger compaction -> Pi summarizes turn 1, keeps turn 2 tail with 5 big tool outputs;
    // session_compact hook clears the older 2 outputs (protecting newest KEEP_LAST_RESULTS=3).
    await first.session.compact();
    const state = first.getToolClearingState();
    assert.equal(state.through, 'call_read_2', `expected boundary at call_read_2, got ${JSON.stringify(state)}`);
    assert.ok(state.archivePath && existsSync(state.archivePath), 'cleared originals must be archived to disk');
    archivePath = state.archivePath;
    clearedThrough = state.through;

    const archive = JSON.parse(readFileSync(archivePath, 'utf8'));
    assert.equal(archive.through, 'call_read_2');
    assert.ok(archive.savedTokens >= MIN_SAVED_TOKENS);
    assert.deepEqual(archive.originals.map(m => m.toolCallId), ['call_read_1', 'call_read_2']);
    assert.match(archive.originals[0].content[0].text, /LOG_1_MARKER/);

    // Next turn sends cleared notes for call_read_1 & call_read_2 while keeping call_read_3..5 intact!
    const beforeFollowUp = seenBodies.length;
    await first.session.prompt('Follow-up question after compaction.');
    const followUpReq = seenBodies[beforeFollowUp];
    const toolMsgs = followUpReq.messages.filter(m => m.role === 'tool');
    const byId = Object.fromEntries(toolMsgs.map(m => [m.tool_call_id, typeof m.content === 'string' ? m.content : JSON.stringify(m.content)]));
    assert.match(byId.call_read_1, /\[Output cleared to save context:.*call_read_1/);
    assert.match(byId.call_read_2, /\[Output cleared to save context:.*call_read_2/);
    assert.match(byId.call_read_3, /LOG_3_MARKER/);
    assert.match(byId.call_read_4, /LOG_4_MARKER/);
    assert.match(byId.call_read_5, /LOG_5_MARKER/);
  } finally {
    await first.dispose();
  }

  // Resume session -> persisted TOOL_OUTPUTS_CLEARED_KEY boundary is restored automatically!
  const resumed = await createDarwinSession({ cwd, stateDir, config, env, mode: 'full-auto', allowSubagents: false, resumeId: sid });
  try {
    assert.deepEqual(resumed.getToolClearingState(), { through: clearedThrough, archivePath });
    const beforeResumedTurn = seenBodies.length;
    await resumed.session.prompt('Follow-up after resume.');
    const resumedReq = seenBodies[beforeResumedTurn];
    const toolMsgs = resumedReq.messages.filter(m => m.role === 'tool');
    const byId = Object.fromEntries(toolMsgs.map(m => [m.tool_call_id, typeof m.content === 'string' ? m.content : JSON.stringify(m.content)]));
    assert.match(byId.call_read_1, /\[Output cleared to save context:.*call_read_1/);
    assert.match(byId.call_read_2, /\[Output cleared to save context:.*call_read_2/);
    assert.match(byId.call_read_5, /LOG_5_MARKER/);
  } finally {
    await resumed.dispose();
  }

  assert.equal(TOOL_OUTPUTS_CLEARED_KEY, 'toolOutputsClearedThrough');
  assert.equal(KEEP_LAST_RESULTS, 3);
});
