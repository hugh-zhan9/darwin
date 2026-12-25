import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDarwinSession } from '../src/darwin-runtime.mjs';
import { evaluateWithToolModel, isVerdictUnavailable } from '../src/darwin-tool-model.mjs';
import { MIN_SAVED_TOKENS } from '../src/darwin-tool-clearing.mjs';
import { formatTraceDisplay } from '../src/darwin-trace.mjs';
import { isValidChain, isValidPublicEntry, rearviewLedgerPath } from '../src/rearview.mjs';
import {
  KIND_ANTHROPIC,
  KIND_CHAT,
  createMockLlm,
  matchAll,
  matchAny,
  matchModel,
  matchSystemText,
  matchUserText,
} from './helpers/mockllm.mjs';

const SANDBOX_MEMORY = {
  hindsight: {
    apiUrl: 'http://127.0.0.1:1',
    bankId: 'contract-test-bank',
    enabled: false,
    autoRecall: false,
    autoRetain: false,
    timeoutMs: 200,
  },
};

function makeTempEnv(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-native-contract-')));
  const cwd = join(dir, 'repo');
  const stateDir = join(dir, 'state');
  const piDir = join(dir, 'pi');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, cwd, stateDir, piDir };
}

test('native main chat turn and toolModel evaluation route cleanly via matchUserText across OpenAI + Anthropic without FIFO interference', { timeout: 15_000 }, async t => {
  const { dir, cwd, stateDir, piDir } = makeTempEnv(t);
  const llm = await createMockLlm(t);

  // Script distinct content-feature handlers in non-chronological order.
  // Even if main turns and toolModel checks interleave or run out of order,
  // matchUserText routes every request deterministically without FIFO drift.
  llm.on(matchUserText('TOOL_EVAL_MET_ALPHA'), {
    text: '{"met": true, "reason": "all contract tests passed"}',
  });
  llm.on(matchUserText('TOOL_EVAL_UNMET_BETA'), {
    text: '{"met": false, "reason": "missing negative case"}',
  });
  llm.on(matchUserText('MAIN_TURN_ONE'), {
    text: 'Main turn 1 reply from primary model.',
  });
  llm.on(matchUserText('MAIN_TURN_TWO'), {
    text: 'Main turn 2 reply from primary model.',
  });

  const config = {
    defaultModel: 'mock-openai/main-coder',
    toolModel: 'mock-anthropic/claude-haiku-4-5',
    memory: SANDBOX_MEMORY,
    modelProviders: {
      'mock-openai': {
        baseUrl: `${llm.url}/v1`,
        api: 'openai-completions',
        apiKeyEnv: 'OPENAI_MOCK_KEY',
        models: [{ id: 'main-coder', contextWindow: 64_000, maxTokens: 4_096 }],
      },
      'mock-anthropic': {
        baseUrl: llm.url,
        api: 'anthropic-messages',
        apiKeyEnv: 'ANTHROPIC_MOCK_KEY',
        models: [{ id: 'claude-haiku-4-5', contextWindow: 64_000, maxTokens: 2_048 }],
      },
    },
  };
  const env = {
    HOME: dir,
    PI_CODING_AGENT_DIR: piDir,
    OPENAI_MOCK_KEY: 'sk-mock-openai-123456',
    ANTHROPIC_MOCK_KEY: 'sk-mock-anthropic-123456',
  };

  const active = await createDarwinSession({
    cwd,
    stateDir,
    config,
    env,
    mode: 'full-auto',
    allowSubagents: false,
    getToolModel: () => config.toolModel,
  });
  t.after(() => active.dispose());

  // Interleave tool evaluation -> main turn 1 -> concurrent tool eval + main turn 2
  const v1 = await active.evaluateToolVerdict({
    taskName: 'goal_check_1',
    systemPrompt: 'Return strict JSON {"met": boolean, "reason": string}.',
    prompt: 'Evaluate TOOL_EVAL_MET_ALPHA condition',
  });
  assert.equal(v1.met, true);
  assert.equal(v1.unavailable, false);
  assert.equal(v1.status, 'ready');
  assert.equal(v1.model, 'mock-anthropic/claude-haiku-4-5');
  assert.equal(v1.reason, 'all contract tests passed');

  await active.session.prompt('Please handle MAIN_TURN_ONE');
  assert.equal(active.session.getLastAssistantText(), 'Main turn 1 reply from primary model.');

  const [v2] = await Promise.all([
    active.evaluateToolVerdict({
      taskName: 'goal_check_2',
      prompt: 'Evaluate TOOL_EVAL_UNMET_BETA condition',
    }),
    active.session.prompt('Please handle MAIN_TURN_TWO'),
  ]);
  assert.equal(v2.met, false);
  assert.equal(v2.unavailable, false);
  assert.equal(v2.status, 'ready');
  assert.equal(v2.reason, 'missing negative case');
  assert.equal(active.session.getLastAssistantText(), 'Main turn 2 reply from primary model.');

  // Assert exact wire separation via mockllm captured requests
  const chatReqs = llm.requestsOf(KIND_CHAT);
  const anthropicReqs = llm.requestsOf(KIND_ANTHROPIC);
  assert.equal(chatReqs.length, 2, 'expected 2 main chat requests on OpenAI endpoint');
  assert.equal(anthropicReqs.length, 2, 'expected 2 toolModel evaluations on Anthropic endpoint');
  assert.ok(chatReqs.every(r => r.model === 'main-coder'));
  assert.ok(chatReqs.every(r => r.toolNames.length > 0), 'main chat turns must expose Darwin tools');
  assert.ok(anthropicReqs.every(r => r.model === 'claude-haiku-4-5'));
  assert.ok(anthropicReqs.every(r => r.toolNames.length === 0), 'toolModel evaluations must not carry main agent tools');
});

test('toolModel HTTP 500, malformed JSON, malformed SSE, and unreachable loopback return { met: false, unavailable: true }', { timeout: 15_000 }, async t => {
  const { dir, cwd, stateDir, piDir } = makeTempEnv(t);
  const llm = await createMockLlm(t);

  // Bind and immediately close an ephemeral loopback port to guarantee an unreachable endpoint.
  const deadServer = createServer().listen(0, '127.0.0.1');
  await once(deadServer, 'listening');
  const deadPort = deadServer.address().port;
  await new Promise(resolve => deadServer.close(resolve));

  llm.on(matchUserText('TOOL_CASE_HTTP_500'), {
    status: 500,
    errorMessage: 'mock upstream 500 failure',
  });
  llm.on(matchUserText('TOOL_CASE_PROSE_NOT_JSON'), {
    text: 'I am not sure, maybe not done yet.',
  });
  llm.on(matchUserText('TOOL_CASE_BROKEN_JSON'), {
    text: '{"met": "not-a-boolean", "reason": "bad type"}',
  });
  llm.on(matchUserText('TOOL_CASE_MALFORMED_SSE'), {
    malformedSse: true,
  });
  llm.on(matchUserText('TOOL_CASE_GENUINE_FALSE'), {
    text: '{"met": false, "reason": "criterion explicitly unmet"}',
  });

  const config = {
    defaultModel: 'mock-openai/main-coder',
    memory: SANDBOX_MEMORY,
    modelProviders: {
      'mock-openai': {
        baseUrl: `${llm.url}/v1`,
        api: 'openai-completions',
        apiKeyEnv: 'MOCK_KEY',
        models: [
          { id: 'main-coder', contextWindow: 64_000, maxTokens: 4_096 },
          { id: 'gpt-4o-mini', contextWindow: 64_000, maxTokens: 2_048 },
        ],
      },
      'dead-openai': {
        baseUrl: `http://127.0.0.1:${deadPort}/v1`,
        api: 'openai-completions',
        apiKeyEnv: 'MOCK_KEY',
        models: [{ id: 'gpt-4o-mini', contextWindow: 64_000, maxTokens: 2_048 }],
      },
    },
  };
  const env = { HOME: dir, PI_CODING_AGENT_DIR: piDir, MOCK_KEY: 'sk-mock-tool-key-1234' };

  const active = await createDarwinSession({
    cwd,
    stateDir,
    config,
    env,
    mode: 'full-auto',
    allowSubagents: false,
    getToolModel: () => 'mock-openai/gpt-4o-mini',
  });
  t.after(() => active.dispose());

  // 1. HTTP 500 -> unavailable: true (never false negative)
  const v500 = await active.evaluateToolVerdict({ prompt: 'Check TOOL_CASE_HTTP_500' });
  assert.equal(v500.met, false);
  assert.equal(v500.unavailable, true);
  assert.equal(isVerdictUnavailable(v500), true);

  // 2. Non-JSON prose -> unavailable: true
  const vProse = await active.evaluateToolVerdict({ prompt: 'Check TOOL_CASE_PROSE_NOT_JSON' });
  assert.equal(vProse.met, false);
  assert.equal(vProse.unavailable, true);
  assert.equal(vProse.status, 'invalid_response');
  assert.equal(isVerdictUnavailable(vProse), true);

  // 3. Malformed JSON schema (met is string instead of boolean) -> unavailable: true
  const vBadSchema = await active.evaluateToolVerdict({ prompt: 'Check TOOL_CASE_BROKEN_JSON' });
  assert.equal(vBadSchema.met, false);
  assert.equal(vBadSchema.unavailable, true);
  assert.equal(vBadSchema.status, 'invalid_response');

  // 4. Malformed SSE wire stream -> unavailable: true
  const vMalformedSse = await active.evaluateToolVerdict({ prompt: 'Check TOOL_CASE_MALFORMED_SSE' });
  assert.equal(vMalformedSse.met, false);
  assert.equal(vMalformedSse.unavailable, true);

  // 5. Unreachable loopback port -> unavailable: true
  const vUnreachable = await evaluateWithToolModel({
    modelRegistry: active.modelRegistry,
    toolModelSpec: 'dead-openai/gpt-4o-mini',
    prompt: 'Check unreachable host',
  });
  assert.equal(vUnreachable.met, false);
  assert.equal(vUnreachable.unavailable, true);
  assert.equal(vUnreachable.status, 'error');
  assert.equal(isVerdictUnavailable(vUnreachable), true);

  // 6. Contrast with genuine negative verdict: unavailable MUST be false
  const vGenuineFalse = await active.evaluateToolVerdict({ prompt: 'Check TOOL_CASE_GENUINE_FALSE' });
  assert.equal(vGenuineFalse.met, false);
  assert.equal(vGenuineFalse.unavailable, false);
  assert.equal(vGenuineFalse.status, 'ready');
  assert.equal(vGenuineFalse.reason, 'criterion explicitly unmet');
  assert.equal(isVerdictUnavailable(vGenuineFalse), false);
});

test('mockllm wire capture verifies tool-output clearing notes and byte-identical prompt-cache prefix stability', { timeout: 15_000 }, async t => {
  const { dir, cwd, stateDir, piDir } = makeTempEnv(t);
  const llm = await createMockLlm(t);

  for (let i = 1; i <= 5; i++) {
    const lineCount = i <= 2 ? 400 : 180;
    const lines = [`WIRE_LOG_${i}_SENTINEL`];
    for (let n = 0; n < lineCount; n++) {
      lines.push(`row_${i}_${String(n).padStart(4, '0')}_${'z'.repeat(40)}`);
    }
    writeFileSync(join(cwd, `log${i}.txt`), lines.join('\n') + '\n');
  }

  // Compaction summary call (no tools / summarization prompt) routed via matchSystemText
  llm.on(
    matchAny(
      matchSystemText(/summarizing conversations/i),
      req => req.isGeneration && req.toolNames.length === 0,
    ),
    { text: '## Goal\nInspect 5 logs.\n## Progress\nRead log1..log5.' },
  );

  // Opening turn (sizable preface so manual compact() keeps turn 2 intact)
  llm.on(matchUserText('CONTRACT_AUDIT_OPEN'), {
    text: 'Opening audit preface.\n' + 'audit_context_line '.repeat(3_200),
  });

  // 5 deterministic tool-call steps keyed on absent tool results — zero FIFO queues!
  for (let i = 1; i <= 5; i++) {
    const callId = `call_wire_${i}`;
    llm.on(
      matchAll(matchUserText('CONTRACT_READ_FIVE_LOGS'), req => !req.hasToolResult(callId)),
      { toolCalls: [{ id: callId, name: 'read', args: { path: `log${i}.txt` } }] },
    );
  }
  llm.on(
    matchAll(matchUserText('CONTRACT_READ_FIVE_LOGS'), req => req.hasToolResult('call_wire_5')),
    { text: 'All 5 logs read cleanly.' },
  );

  llm.on(matchUserText('CONTRACT_FOLLOWUP_ALPHA'), { text: 'Follow-up alpha complete.' });
  llm.on(matchUserText('CONTRACT_FOLLOWUP_BETA'), { text: 'Follow-up beta complete.' });

  const config = {
    defaultModel: 'mock/worker',
    memory: SANDBOX_MEMORY,
    modelProviders: {
      mock: {
        baseUrl: `${llm.url}/v1`,
        api: 'openai-completions',
        apiKeyEnv: 'MOCK_KEY',
        models: [{ id: 'worker', contextWindow: 64_000, maxTokens: 4_096 }],
      },
    },
  };
  const env = { HOME: dir, PI_CODING_AGENT_DIR: piDir, MOCK_KEY: 'sk-wire-test-123456' };

  const active = await createDarwinSession({
    cwd,
    stateDir,
    config,
    env,
    mode: 'full-auto',
    allowSubagents: false,
  });
  t.after(() => active.dispose());

  await active.session.prompt('CONTRACT_AUDIT_OPEN');
  await active.session.prompt('CONTRACT_READ_FIVE_LOGS');
  assert.equal(active.session.getLastAssistantText(), 'All 5 logs read cleanly.');

  await active.session.compact();
  const clearState = active.getToolClearingState();
  assert.equal(clearState.through, 'call_wire_2');
  assert.ok(clearState.archivePath && existsSync(clearState.archivePath));
  const archive = JSON.parse(readFileSync(clearState.archivePath, 'utf8'));
  assert.ok(archive.savedTokens >= MIN_SAVED_TOKENS);

  await active.session.prompt('CONTRACT_FOLLOWUP_ALPHA');
  await active.session.prompt('CONTRACT_FOLLOWUP_BETA');

  const chatReqs = llm.requestsOf(KIND_CHAT);
  const alphaReq = chatReqs.find(r => r.lastUserText.includes('CONTRACT_FOLLOWUP_ALPHA'));
  const betaReq = chatReqs.find(r => r.lastUserText.includes('CONTRACT_FOLLOWUP_BETA'));
  assert.ok(alphaReq && betaReq, 'expected both follow-up wire requests to be captured');

  // Verify exact wire tool messages: old 2 cleared to deterministic notes, newest 3 intact
  const alphaTools = Object.fromEntries(
    alphaReq.json.messages
      .filter(m => m.role === 'tool')
      .map(m => [m.tool_call_id, typeof m.content === 'string' ? m.content : JSON.stringify(m.content)]),
  );
  assert.match(alphaTools.call_wire_1, /^\[Output cleared to save context:.*call_wire_1/);
  assert.match(alphaTools.call_wire_2, /^\[Output cleared to save context:.*call_wire_2/);
  assert.match(alphaTools.call_wire_3, /WIRE_LOG_3_SENTINEL/);
  assert.match(alphaTools.call_wire_4, /WIRE_LOG_4_SENTINEL/);
  assert.match(alphaTools.call_wire_5, /WIRE_LOG_5_SENTINEL/);

  // Prompt-cache prefix stability: every wire message before FOLLOWUP_ALPHA is byte-identical in FOLLOWUP_BETA!
  const alphaPrefix = alphaReq.json.messages.slice(0, -1);
  const betaPrefix = betaReq.json.messages.slice(0, alphaPrefix.length);
  assert.equal(
    JSON.stringify(betaPrefix),
    JSON.stringify(alphaPrefix),
    'cleared tool notes and prefix messages must remain byte-identical across turns for prompt-cache hits',
  );
});

test('rearview ledger records honest ✓ on 200 completion and ! on 500 failure with zero prompt/secret leakage in frozen snapshot', { timeout: 15_000 }, async t => {
  const { dir, cwd, stateDir, piDir } = makeTempEnv(t);
  writeFileSync(join(cwd, 'notes.txt'), 'Public fixture file content.\n');
  const llm = await createMockLlm(t);

  const secrets = [
    'sk-live-secret-prompt-999999',
    'sk-env-secret-api-777777',
    'sk-error-secret-888888',
    'alice.payroll@example.com',
    '/Users/alice/private/q4-payroll.csv',
    'REARVIEW_OK_TURN',
    'REARVIEW_FAIL_500_TURN',
  ];

  // Turn 1: tool call + 200 completion -> honest ✓
  llm.on(
    matchAll(matchModel('main-coder'), matchUserText('REARVIEW_OK_TURN'), req => !req.hasToolResult('call_rv_read')),
    { toolCalls: [{ id: 'call_rv_read', name: 'read', args: { path: 'notes.txt' } }] },
  );
  llm.on(
    matchAll(matchModel('main-coder'), matchUserText('REARVIEW_OK_TURN'), req => req.hasToolResult('call_rv_read')),
    { text: 'Finished inspecting notes.txt.' },
  );

  // Turn 2: HTTP 500 containing sensitive tokens -> honest !
  llm.on(
    matchAll(matchModel('main-coder'), matchUserText('REARVIEW_FAIL_500_TURN')),
    {
      status: 500,
      errorMessage: 'Upstream failure leaking sk-error-secret-888888 /Users/alice/private/q4-payroll.csv',
    },
  );

  const config = {
    defaultModel: 'mock/main-coder',
    memory: SANDBOX_MEMORY,
    modelProviders: {
      mock: {
        baseUrl: `${llm.url}/v1`,
        api: 'openai-completions',
        apiKeyEnv: 'SECRET_API_KEY',
        models: [{ id: 'main-coder', contextWindow: 64_000, maxTokens: 4_096 }],
      },
    },
  };
  const env = {
    HOME: dir,
    PI_CODING_AGENT_DIR: piDir,
    SECRET_API_KEY: 'sk-env-secret-api-777777',
  };

  const active = await createDarwinSession({
    cwd,
    stateDir,
    config,
    env,
    mode: 'full-auto',
    allowSubagents: false,
  });
  t.after(() => active.dispose());
  // Disable multi-second retry backoff so the scripted HTTP 500 settles deterministically in one turn.
  active.session.setAutoRetryEnabled(false);

  const sessionId = active.session.sessionId;
  assert.ok(sessionId, 'expected active native sessionId');

  // Turn 1: 200 OK with tool call and prompt containing PII/secrets
  await active.session.prompt(
    'REARVIEW_OK_TURN check notes.txt for alice.payroll@example.com with sk-live-secret-prompt-999999 and /Users/alice/private/q4-payroll.csv',
  );
  assert.equal(active.session.getLastAssistantText(), 'Finished inspecting notes.txt.');

  // Turn 2: 500 error from mockllm
  await active.session.prompt('REARVIEW_FAIL_500_TURN trigger upstream 500 for alice.payroll@example.com');

  const ledger = active.trace?.rearview;
  assert.ok(ledger, 'expected trace.rearview ledger to be attached');
  const entries = ledger.readEntries();
  assert.equal(entries.length, 2, `expected 2 rearview entries, got ${JSON.stringify(entries)}`);

  // Entry 1: honest ✓ completion passing provider and tool_read
  assert.equal(entries[0].mark, '✓');
  assert.ok(isValidPublicEntry(entries[0]));
  assert.ok(isValidChain(entries[0].chain));
  assert.equal(entries[0].chain, 'turn>provider>tool_read');
  assert.equal(entries[0].local?.sessionId, sessionId);

  // Entry 2: honest ! failure with failed provider waypoint
  assert.equal(entries[1].mark, '!');
  assert.ok(isValidPublicEntry(entries[1]));
  assert.ok(isValidChain(entries[1].chain));
  assert.match(entries[1].chain, /^turn>provider!/);
  assert.equal(entries[1].local?.sessionId, sessionId);

  // Raw ledger file on disk never leaks prompt, PII, paths, or API keys
  const rawLedgerText = readFileSync(rearviewLedgerPath(stateDir), 'utf8');
  for (const secret of secrets) {
    assert.equal(rawLedgerText.includes(secret), false, `rearview ledger.jsonl leaked secret: ${secret}`);
  }

  // Frozen snapshot strips local sessionId AND contains zero secrets/prompts/paths
  const frozen = ledger.freeze();
  assert.equal(frozen.count, 2);
  assert.ok(frozen.path && existsSync(frozen.path));
  const diskSnapshot = readFileSync(frozen.path, 'utf8');
  assert.equal(diskSnapshot, frozen.text);

  for (const secret of [...secrets, sessionId]) {
    assert.equal(frozen.text.includes(secret), false, `frozen rearview snapshot leaked token: ${secret}`);
  }
  for (const line of frozen.lines) {
    const cols = line.split(' ');
    assert.equal(cols.length, 4, `expected 4 columns in frozen line: ${line}`);
    assert.match(cols[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
    assert.match(cols[1], /^rv_[0-9a-f]{8}$/);
    assert.ok(isValidChain(cols[2]));
    assert.ok(['✓', '?', '!'].includes(cols[3]));
  }
  assert.equal(frozen.lines[0].endsWith(' turn>provider>tool_read ✓'), true);
  assert.match(frozen.lines[1], / turn>provider! !$/);

  // Also verify trace log display redacts API key and error secret
  const traceText = formatTraceDisplay(active.tracePath, { limit: 50 });
  assert.match(traceText, /HTTP 200/);
  assert.match(traceText, /HTTP 500/);
  assert.equal(traceText.includes('sk-env-secret-api-777777'), false, 'trace display leaked env API key');
  assert.equal(traceText.includes('sk-error-secret-888888'), false, 'trace display leaked error secret');
});
