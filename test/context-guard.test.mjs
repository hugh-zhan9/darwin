import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  ContextObservations,
  isCrossModelFamily,
  MAX_WIRE_RATIO,
  MIN_ESTIMATE_FOR_WIRE_RATIO,
  modelTokenizerFamily,
  wireToEstimateRatio,
} from '../src/agents/context-health.mjs';
import {
  applyThrashTransition,
  contextTriggers,
  decideContextGuard,
  markThrashVerify,
  resolveContinuityPolicy,
  thrashReArmGrowthTokens,
  thrashReArmThresholdTokens,
} from '../packages/god-core/continuity.mjs';
import { contextHealth } from '../src/usage.ts';
import {
  detectAutoToolModel,
  evalRetryDelayMs,
  evaluateWithToolModel,
  isPreferredToolModel,
  isVerdictUnavailable,
  MAX_EVAL_RETRIES,
  normalizeToolModel,
  parseToolModelVerdict,
  resolveEffectiveToolModel,
  runToolModelTask,
  TOOL_MODEL_OFF,
  UNAVAILABLE_VERDICT,
} from '../src/darwin-tool-model.mjs';
import { loadCliSettings, runDarwinCli } from '../src/darwin-runtime.mjs';

const policy = resolveContinuityPolicy();
const obs = (patch = {}) => contextHealth({
  sessionId: 's',
  turnId: 't',
  instanceId: 'i',
  model: 'anthropic/claude-opus-4-6',
  source: 'claude_summary',
  quality: 'exact',
  usedTokens: 160_000,
  limitTokens: 200_000,
  sequence: 1,
  compactionGeneration: 0,
  ...patch,
});

function visible(stream, pattern, timeout = 8000) {
  let buf = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stream.off('data', onData);
      reject(new Error(`Timed out waiting for ${pattern}\n--- output ---\n${buf}`));
    }, timeout);
    function onData(chunk) {
      buf += chunk.toString('utf8');
      if (pattern.test(buf)) {
        clearTimeout(timer);
        stream.off('data', onData);
        resolve(buf);
      }
    }
    stream.on('data', onData);
  });
}

test('modelTokenizerFamily and isCrossModelFamily classify all six families across Darwin/Alma/bare model strings', () => {
  assert.equal(modelTokenizerFamily('anthropic/claude-opus-4-6'), 'claude');
  assert.equal(modelTokenizerFamily('anthropic:claude-3-5-haiku'), 'claude');
  assert.equal(modelTokenizerFamily('google/gemini-2.5-pro'), 'gemini');
  assert.equal(modelTokenizerFamily('openai/gpt-5'), 'openai');
  assert.equal(modelTokenizerFamily('magpie/jarvisai/gpt-6.3-astra'), 'openai');
  assert.equal(modelTokenizerFamily('openai/codex-mini'), 'openai');
  assert.equal(modelTokenizerFamily('openai/o1'), 'openai');
  assert.equal(modelTokenizerFamily('openai/o3-mini'), 'openai');
  assert.equal(modelTokenizerFamily('openai/o4-mini'), 'openai');
  assert.equal(modelTokenizerFamily('deepseek/deepseek-reasoner'), 'deepseek');
  assert.equal(modelTokenizerFamily('openrouter/qwen/qwen3-coder-plus'), 'qwen');
  assert.equal(modelTokenizerFamily('zhipu/glm-4.7'), 'glm');
  assert.equal(modelTokenizerFamily('claude-proxy/llama-3-70b'), '');
  assert.equal(modelTokenizerFamily('custom/unknown-model'), '');
  assert.equal(modelTokenizerFamily(''), '');
  assert.equal(modelTokenizerFamily(null), '');
  assert.equal(modelTokenizerFamily(undefined), '');

  // Same family -> false; distinct known families -> true; unknown -> false.
  assert.equal(isCrossModelFamily('anthropic/claude-sonnet-4', 'anthropic/claude-opus-4-6'), false);
  assert.equal(isCrossModelFamily('openai/gpt-4o', 'openai/o3-mini'), false);
  assert.equal(isCrossModelFamily('google/gemini-2.5-pro', 'anthropic/claude-opus-4-6'), true);
  assert.equal(isCrossModelFamily('deepseek/deepseek-chat', 'dashscope/qwen-plus'), true);
  assert.equal(isCrossModelFamily('zhipu/glm-4.7', 'openai/gpt-5'), true);
  assert.equal(isCrossModelFamily('custom/mystery', 'anthropic/claude-opus-4-6'), false);
  assert.equal(isCrossModelFamily('anthropic/claude-opus-4-6', null), false);
});

test('ContextObservations tracks cross-model-family transitions and bumps compactionGeneration on model change', () => {
  const observations = new ContextObservations();
  const agent = { id: 'pi', discoveryIdentity: () => ({ kind: 'sdk', executable: '/bin/pi', profileRoot: '/home/.pi' }) };
  const e1 = observations.event(agent, 's1', 't1', 'google/gemini-2.5-pro', { source: 'pi_context', quality: 'exact', usedTokens: 100_000, limitTokens: 200_000 });
  assert.equal(e1.contextHealth.compactionGeneration, 0);
  assert.equal(observations.lastTransition('s1')?.crossModelFamily, false);

  const e2 = observations.event(agent, 's1', 't2', 'anthropic/claude-opus-4-6', { source: 'pi_context', quality: 'exact', usedTokens: 150_000, limitTokens: 200_000 });
  assert.equal(e2.contextHealth.compactionGeneration, 1);
  assert.deepEqual(observations.lastTransition('s1'), {
    previousModel: 'google/gemini-2.5-pro',
    model: 'anthropic/claude-opus-4-6',
    crossModelFamily: true,
    generation: 1,
  });

  const e3 = observations.event(agent, 's1', 't3', 'anthropic/claude-sonnet-4', { source: 'pi_context', quality: 'exact', usedTokens: 155_000, limitTokens: 200_000 });
  assert.equal(e3.contextHealth.compactionGeneration, 2);
  assert.equal(observations.lastTransition('s1')?.crossModelFamily, false);
  assert.equal(observations.lastTransition('missing'), null);
});

test('wireToEstimateRatio ignores noise below 8k, never drops below 1, and caps at 3', () => {
  assert.equal(wireToEstimateRatio(5_000, MIN_ESTIMATE_FOR_WIRE_RATIO - 1), 1);
  assert.equal(wireToEstimateRatio(0, 20_000), 1);
  assert.equal(wireToEstimateRatio(10_000, 20_000), 1);
  assert.equal(wireToEstimateRatio(30_000, 20_000), 1.5);
  assert.equal(wireToEstimateRatio(100_000, 20_000), MAX_WIRE_RATIO);
});

test('thrashReArmGrowthTokens and thrashReArmThresholdTokens enforce +10% capped at 50k, 95% ceiling, and >=25% growth floor', () => {
  assert.equal(thrashReArmGrowthTokens(0), 0);
  assert.equal(thrashReArmGrowthTokens(-1), 0);
  assert.equal(thrashReArmGrowthTokens(Number.NaN), 0);
  assert.equal(thrashReArmGrowthTokens(5), 1);
  assert.equal(thrashReArmGrowthTokens(200_000), 20_000);
  assert.equal(thrashReArmGrowthTokens(1_000_000), 50_000);

  // Normal baseline (80% of 200k = 160k) -> +10% = 180k (below 95% ceiling = 190k).
  assert.equal(thrashReArmThresholdTokens(200_000, 160_000), 180_000);
  // Large window (1M, baseline 800k) -> capped at +50k = 850k.
  assert.equal(thrashReArmThresholdTokens(1_000_000, 800_000), 850_000);
  // Moderately high baseline (89% = 178k of 200k) -> capped at 95% ceiling (190k), which exceeds minGrowth (178k + 5k = 183k).
  assert.equal(thrashReArmThresholdTokens(200_000, 178_000), 190_000);
  // Very high baseline near 95% ceiling (93% = 186k of 200k) -> enforces 25% growth floor (+5k -> 191k) so next turn never thrashes!
  assert.equal(thrashReArmThresholdTokens(200_000, 186_000), 191_000);
  // Baseline already above 95% ceiling (97% = 194k of 200k) -> still requires 25% floor (+5k -> 199k).
  assert.equal(thrashReArmThresholdTokens(200_000, 194_000), 199_000);
  // Invalid baselines -> 0.
  assert.equal(thrashReArmThresholdTokens(200_000, 0), 0);
  assert.equal(thrashReArmThresholdTokens(200_000, -10), 0);
});

test('decideContextGuard & contextTriggers enforce cross-family reset, anti-thrash verify/suspend/re-arm, and backward compatibility', () => {
  // 2-arg contextTriggers retains exact existing behavior.
  assert.equal(contextTriggers(policy, obs({ usedTokens: 160_000 })), true);
  assert.equal(contextTriggers(policy, obs({ usedTokens: 159_000 })), false);
  assert.equal(contextTriggers(policy, obs({ source: 'heuristic', quality: 'heuristic' })), false);
  assert.equal(contextTriggers({ ...policy, mode: 'off' }, obs({ usedTokens: 180_000 })), false);

  // Same-family calibration computes wireToEstimateRatio and remembers it.
  const sameFamily = decideContextGuard({
    policy,
    health: obs({ model: 'anthropic/claude-opus-4-6', usedTokens: 150_000, limitTokens: 200_000 }),
    prevModel: 'anthropic/claude-sonnet-4',
    estimatedAtAnchor: 100_000,
    wireRatio: 2.2,
  });
  assert.equal(sameFamily.crossModelFamily, false);
  assert.equal(sameFamily.wireRatio, 1.5);
  assert.equal(sameFamily.rememberWireRatio, true);
  assert.equal(sameFamily.shouldTrigger, false);

  // Cross-family switch (Gemini -> Claude): resets stale wireRatio to 1 and honors higher heuristic estimate!
  const crossFamily = decideContextGuard({
    policy,
    health: obs({ model: 'anthropic/claude-opus-4-6', usedTokens: 130_000, limitTokens: 200_000 }),
    prevModel: 'google/gemini-2.5-pro',
    wireRatio: 2.5,
    estimatedAtAnchor: 100_000,
    estimatedTokens: 165_000,
  });
  assert.equal(crossFamily.crossModelFamily, true);
  assert.equal(crossFamily.wireRatio, 1);
  assert.equal(crossFamily.rememberWireRatio, false);
  assert.equal(crossFamily.effectiveTokens, 165_000);
  assert.equal(crossFamily.shouldTrigger, true);

  // Anti-thrash lifecycle: compact -> markThrashVerify -> still 84% -> suspended -> hover at 87% -> grow to 94% re-arms!
  let thrashState = markThrashVerify();
  const postCompactStillHigh = decideContextGuard({
    policy,
    health: obs({ usedTokens: 168_000, limitTokens: 200_000 }), // 84% >= 80%
    thrash: thrashState.phase,
    thrashSuspendedAtTokens: thrashState.suspendedAtTokens,
  });
  assert.equal(postCompactStillHigh.shouldTrigger, false);
  assert.equal(postCompactStillHigh.thrash, 'suspended');
  assert.equal(postCompactStillHigh.thrashSuspendedAtTokens, 168_000);
  assert.equal(postCompactStillHigh.reason, 'thrash_suspended');
  thrashState = applyThrashTransition(thrashState, postCompactStillHigh);
  assert.deepEqual(thrashState, { phase: 'suspended', suspendedAtTokens: 168_000 });

  // While suspended below re-arm threshold (168k + 20k = 188k), contextTriggers with guard stays false!
  assert.equal(
    contextTriggers(policy, obs({ usedTokens: 185_000, limitTokens: 200_000 }), {
      thrash: thrashState.phase,
      thrashSuspendedAtTokens: thrashState.suspendedAtTokens,
    }),
    false,
  );

  // Growing to >= 188k re-arms auto-compaction/continuity!
  const reArmedByGrowth = decideContextGuard({
    policy,
    health: obs({ usedTokens: 188_000, limitTokens: 200_000 }),
    thrash: thrashState.phase,
    thrashSuspendedAtTokens: thrashState.suspendedAtTokens,
  });
  assert.equal(reArmedByGrowth.shouldTrigger, true);
  assert.equal(reArmedByGrowth.thrash, 'delete');
  assert.equal(reArmedByGrowth.reason, 'rearm_growth');
  thrashState = applyThrashTransition(thrashState, reArmedByGrowth);
  assert.deepEqual(thrashState, { phase: null, suspendedAtTokens: null });

  // Verify phase where appended input ALREADY pushes past verifyReArmAt -> compacts immediately instead of suspending.
  const verifyHugeAppend = decideContextGuard({
    policy,
    health: obs({ usedTokens: 168_000, limitTokens: 200_000 }),
    appendedTokens: 25_000, // effective 193k >= 188k
    thrash: 'verify',
  });
  assert.equal(verifyHugeAppend.shouldTrigger, true);
  assert.equal(verifyHugeAppend.thrash, 'delete');
  assert.equal(verifyHugeAppend.reason, 'verify_rearm_growth');

  // Verify phase where compaction genuinely brought usage under threshold -> clears thrash state.
  const verifyPassed = decideContextGuard({
    policy,
    health: obs({ usedTokens: 110_000, limitTokens: 200_000 }),
    thrash: 'verify',
  });
  assert.equal(verifyPassed.shouldTrigger, false);
  assert.equal(verifyPassed.thrash, 'delete');
  assert.equal(verifyPassed.reason, 'verify_passed');

  // Suspended re-arm on structural drop (< threshold - 10 = < 70%).
  const dropReArm = decideContextGuard({
    policy,
    health: obs({ usedTokens: 130_000, limitTokens: 200_000 }), // 65% < 70%
    thrash: 'suspended',
    thrashSuspendedAtTokens: 168_000,
  });
  assert.equal(dropReArm.shouldTrigger, false);
  assert.equal(dropReArm.thrash, 'delete');
  assert.equal(dropReArm.reason, 'rearm_structural_drop');

  // Suspended re-arm on cross-model-family switch.
  const crossReArm = decideContextGuard({
    policy,
    health: obs({ model: 'anthropic/claude-opus-4-6', usedTokens: 170_000, limitTokens: 200_000 }),
    prevModel: 'google/gemini-2.5-pro',
    thrash: 'suspended',
    thrashSuspendedAtTokens: 168_000,
  });
  assert.equal(crossReArm.shouldTrigger, true);
  assert.equal(crossReArm.thrash, 'delete');
  assert.equal(crossReArm.reason, 'rearm_cross_model_family');

  // Baseline-less suspension safety valve: re-arms at >= 90% and >= threshold + 10.
  const safetyValve = decideContextGuard({
    policy,
    health: obs({ usedTokens: 182_000, limitTokens: 200_000 }), // 91% >= 90%
    thrash: 'suspended',
  });
  assert.equal(safetyValve.shouldTrigger, true);
  assert.equal(safetyValve.thrash, 'delete');
  assert.equal(safetyValve.reason, 'rearm_safety_ceiling');
});

test('toolModel normalization, auto-detection, explicit unavailable handling, and retry backoff', async () => {
  assert.equal(normalizeToolModel(null), null);
  assert.equal(normalizeToolModel(undefined), null);
  assert.equal(normalizeToolModel(''), null);
  assert.equal(normalizeToolModel('auto'), null);
  assert.equal(normalizeToolModel('自动'), null);
  assert.equal(normalizeToolModel('off'), TOOL_MODEL_OFF);
  assert.equal(normalizeToolModel('关闭'), TOOL_MODEL_OFF);
  assert.equal(normalizeToolModel('openai/gpt-4o-mini'), 'openai/gpt-4o-mini');
  assert.equal(normalizeToolModel({ provider: 'anthropic', id: 'claude-haiku-4-5' }), 'anthropic/claude-haiku-4-5');
  assert.equal(normalizeToolModel('not-a-model'), undefined);

  assert.equal(evalRetryDelayMs(1), 30_000);
  assert.equal(evalRetryDelayMs(2), 120_000);
  assert.equal(evalRetryDelayMs(3), 480_000);
  assert.equal(evalRetryDelayMs(99), 480_000);
  assert.equal(MAX_EVAL_RETRIES, 3);

  // Auto-detection respects provider priority & preferred fast/cheap IDs, and skips ACP.
  const models = [
    { provider: 'acp', id: 'gpt-4o-mini' },
    { provider: 'google', id: 'gemini-2.5-flash' },
    { provider: 'anthropic', id: 'claude-opus-4-6' },
    { provider: 'anthropic', id: 'claude-haiku-4-5' },
    { provider: 'openai', id: 'gpt-4o' },
    { provider: 'openai', id: 'gpt-4o-mini' },
  ];
  assert.equal(isPreferredToolModel({ provider: 'acp', id: 'gpt-4o-mini' }), false);
  assert.equal(isPreferredToolModel({ provider: 'openai', id: 'gpt-4o-mini' }), true);
  assert.equal(isPreferredToolModel({ provider: 'anthropic', id: 'claude-opus-4-6' }), false);

  const detected = detectAutoToolModel(models);
  assert.equal(`${detected.provider}/${detected.id}`, 'openai/gpt-4o-mini');

  // Aggregator IDs (e.g. magpie/google/gemini-2.5-flash) are auto-detected without fabricating models.
  const aggDetected = detectAutoToolModel([
    { provider: 'magpie', id: 'anthropic/claude-opus-4-6' },
    { provider: 'magpie', id: 'google/gemini-2.5-flash' },
  ]);
  assert.equal(`${aggDetected.provider}/${aggDetected.id}`, 'magpie/google/gemini-2.5-flash');

  // Custom provider with ONLY heavy models -> returns null (never fabricates gpt-4o-mini or picks flagship!).
  assert.equal(detectAutoToolModel([{ provider: 'custom', id: 'heavy-reasoning-v9' }]), null);

  // resolveEffectiveToolModel: explicit missing model MUST NOT silently fall back to auto-detection!
  const missingExplicit = resolveEffectiveToolModel(models, 'openai/does-not-exist');
  assert.equal(missingExplicit.status, 'unavailable');
  assert.equal(missingExplicit.model, null);
  assert.equal(missingExplicit.isAutoDetected, false);

  const disabled = resolveEffectiveToolModel(models, 'off');
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.model, null);

  const autoReady = resolveEffectiveToolModel(models, null);
  assert.equal(autoReady.status, 'ready');
  assert.equal(autoReady.spec, 'openai/gpt-4o-mini');
  assert.equal(autoReady.isAutoDetected, true);

  // parseToolModelVerdict: valid JSON vs code-fenced JSON vs malformed/non-boolean -> unavailable: true!
  assert.deepEqual(parseToolModelVerdict('{"met": true, "reason": "Tests passed."}'), {
    met: true, unavailable: false, reason: 'Tests passed.',
  });
  assert.deepEqual(parseToolModelVerdict('```json\n{"met": false, "reason": "Missing migration."}\n```'), {
    met: false, unavailable: false, reason: 'Missing migration.',
  });
  assert.deepEqual(parseToolModelVerdict('Checked {unit} suite: {"met": false, "reason": "Expected {ok: true}"}'), {
    met: false, unavailable: false, reason: 'Expected {ok: true}',
  });
  for (const garbage of ['', 'yes it passed', '{"met": "true"}', '{broken json']) {
    const v = parseToolModelVerdict(garbage);
    assert.equal(v.unavailable, true, `expected unavailable for ${JSON.stringify(garbage)}`);
    assert.equal(v.met, false);
    assert.equal(isVerdictUnavailable(v), true);
  }
  assert.equal(isVerdictUnavailable(UNAVAILABLE_VERDICT), true);

  // evaluateWithToolModel: missing/disabled/erroring/empty/garbage tool model NEVER poses as a negative verdict!
  const mockRegistry = (available, completeImpl) => ({
    getAvailable: () => available,
    complete: completeImpl,
  });

  // 1. Disabled -> unavailable: true
  const disabledVerdict = await evaluateWithToolModel({
    modelRegistry: mockRegistry(models, () => { throw new Error('must not be called'); }),
    toolModelSpec: 'off',
    prompt: 'check goal',
  });
  assert.equal(disabledVerdict.unavailable, true);
  assert.equal(disabledVerdict.status, 'disabled');

  // 2. Configured model missing -> unavailable: true (no silent fallback!)
  const missingVerdict = await evaluateWithToolModel({
    modelRegistry: mockRegistry(models, () => { throw new Error('must not be called'); }),
    toolModelSpec: 'openai/missing-mini',
    prompt: 'check goal',
  });
  assert.equal(missingVerdict.unavailable, true);
  assert.equal(missingVerdict.status, 'unavailable');

  // 3. Provider throws error -> unavailable: true
  const errorVerdict = await evaluateWithToolModel({
    modelRegistry: mockRegistry(models, async () => { throw new Error('503 upstream down'); }),
    toolModelSpec: null,
    prompt: 'check goal',
  });
  assert.equal(errorVerdict.unavailable, true);
  assert.equal(errorVerdict.status, 'error');
  assert.match(errorVerdict.reason, /503 upstream down/);

  // 4. Provider returns stopReason: 'error' -> unavailable: true
  const stopErrVerdict = await evaluateWithToolModel({
    modelRegistry: mockRegistry(models, async () => ({ stopReason: 'error', errorMessage: 'quota exceeded', content: [] })),
    toolModelSpec: 'anthropic/claude-haiku-4-5',
    prompt: 'check goal',
  });
  assert.equal(stopErrVerdict.unavailable, true);
  assert.match(stopErrVerdict.reason, /quota exceeded/);

  // 5. Provider returns malformed prose -> unavailable: true (status: 'invalid_response')
  const invalidJsonVerdict = await evaluateWithToolModel({
    modelRegistry: mockRegistry(models, async () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'Probably not done yet.' }] })),
    toolModelSpec: 'anthropic/claude-haiku-4-5',
    prompt: 'check goal',
  });
  assert.equal(invalidJsonVerdict.unavailable, true);
  assert.equal(invalidJsonVerdict.status, 'invalid_response');

  // 6. Provider returns genuine negative verdict JSON -> unavailable: false, met: false
  const genuineNo = await evaluateWithToolModel({
    modelRegistry: mockRegistry(models, async () => ({
      stopReason: 'stop',
      content: [{ type: 'text', text: '{"met": false, "reason": "npm test failed with 1 error"}' }],
    })),
    toolModelSpec: null,
    prompt: 'check goal',
  });
  assert.equal(genuineNo.unavailable, false);
  assert.equal(genuineNo.met, false);
  assert.equal(genuineNo.model, 'openai/gpt-4o-mini');
  assert.equal(genuineNo.isAutoDetected, true);
  assert.equal(isVerdictUnavailable(genuineNo), false);

  // 7. Aborted task rethrows AbortError instead of masking cancellation.
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runToolModelTask({
      modelRegistry: mockRegistry(models, async () => ({ stopReason: 'aborted', content: [] })),
      toolModelSpec: null,
      prompt: 'ping',
      signal: ac.signal,
    }),
    err => err?.name === 'AbortError',
  );
});

test('TUI /setting tool configures, persists, and disables toolModel and surfaces it in /session', { timeout: 12_000 }, async t => {
  const dir = mkdtempSync('/tmp/darwin-tool-setting-');
  const cwd = join(dir, 'repo');
  const stateDir = join(dir, 'state');
  const configPath = join(dir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  const config = {
    stateDir,
    projects: { demo: cwd },
    defaultModel: 'fixture/opus',
    modelProviders: {
      fixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        apiKeyEnv: 'FIXTURE_KEY',
        models: [
          { id: 'opus', input: ['text'] },
          { id: 'gpt-4o-mini', input: ['text'] },
          { id: 'claude-haiku-4-5', input: ['text'] },
        ],
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config));
  const env = { TERM: 'xterm', NO_COLOR: '1', FIXTURE_KEY: 'synthetic', HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi') };

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 160;
  output.rows = 34;

  const ready = visible(output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd, configPath, input, output, env });
  try {
    await ready;

    // 1. Default auto-detection appears in /session.
    const autoSess = visible(output, /Tool:    fixture\/gpt-4o-mini \(auto\)/);
    const afterAutoSess = visible(output, /Shift\+Tab mode/);
    input.write('/session\r');
    await autoSess;
    await afterAutoSess;

    // 2. Direct `/setting tool haiku` picks unique match and persists.
    const setHaiku = visible(output, /Tool model set to fixture\/claude-haiku-4-5/);
    const afterHaiku = visible(output, /Shift\+Tab mode/);
    input.write('/setting tool haiku\r');
    await setHaiku;
    await afterHaiku;
    assert.equal(loadCliSettings(stateDir).toolModel, 'fixture/claude-haiku-4-5');

    // 3. `/setting tool off` disables tool model and persists 'off'.
    const setOff = visible(output, /Tool model disabled/);
    const afterOff = visible(output, /Shift\+Tab mode/);
    input.write('/setting tool off\r');
    await setOff;
    await afterOff;
    assert.equal(loadCliSettings(stateDir).toolModel, 'off');

    const offSess = visible(output, /Tool:    Off/);
    const afterOffSess = visible(output, /Shift\+Tab mode/);
    input.write('/session\r');
    await offSess;
    await afterOffSess;

    // 4. `/setting tool auto` restores auto-detection (persists null).
    const setAuto = visible(output, /Tool model set to auto \(fixture\/gpt-4o-mini\)/);
    const afterAuto = visible(output, /Shift\+Tab mode/);
    input.write('/setting tool auto\r');
    await setAuto;
    await afterAuto;
    assert.equal(loadCliSettings(stateDir, { toolModel: 'fixture/claude-haiku-4-5' }).toolModel, null);

    // 5. Unknown tool model is rejected cleanly rather than silently saved.
    const notFound = visible(output, /Tool model not found: "nope"/);
    const afterNotFound = visible(output, /Shift\+Tab mode/);
    input.write('/setting tool nope\r');
    await notFound;
    await afterNotFound;
    assert.equal(loadCliSettings(stateDir).toolModel, null);

    // 6. Interactive `/setting` menu includes Tool model and lets user select Off.
    const menu = visible(output, /Settings[\s\S]*Language[\s\S]*Vision model[\s\S]*Tool model[\s\S]*Auto · fixture\/gpt-4o-mini/);
    input.write('/setting\r');
    await menu;
    const toolPicker = visible(output, /Select tool model[\s\S]*Auto \(default\)[\s\S]*Off/);
    input.write('\x1b[B\x1b[B\r');
    await toolPicker;
    const pickedOff = visible(output, /Tool model disabled/);
    input.write('\x1b[B\r');
    await pickedOff;
    assert.equal(loadCliSettings(stateDir).toolModel, 'off');
  } finally {
    input.end();
    await done;
  }
});
