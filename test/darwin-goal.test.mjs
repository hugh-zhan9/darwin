import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  applyGoalDecision,
  buildGoalEvaluatorPrompt,
  buildGoalTranscript,
  clearGoal,
  createGoal,
  decideNextGoalAction,
  evalRetryDelayMs,
  evaluateGoalWithToolModel,
  GOAL_CUSTOM_ENTRY_TYPE,
  goalStatus,
  isGoalActive,
  isGoalRunning,
  MAX_CONDITION_LENGTH,
  MAX_EVAL_RETRIES,
  MAX_GOAL_TURNS,
  pauseGoal,
  persistGoalEntry,
  restoreGoalFromSessionManager,
  resumeGoal,
  UNAVAILABLE_VERDICT,
} from '../src/darwin-goal.mjs';
import { runDarwinCli } from '../src/darwin-runtime.mjs';

function waitVisible(stream, pattern, timeout = 10_000) {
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

function writeSseReply(res, model, text, { outputTokens = 42 } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  }) + '\n\n');
  res.write('data: ' + JSON.stringify({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: outputTokens, total_tokens: 100 + outputTokens },
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

function makeCliFixture(t, handler, { toolModel } = {}) {
  const dir = mkdtempSync('/tmp/darwin-goal-cli-');
  const cwd = join(dir, 'repo');
  const stateDir = join(dir, 'state');
  const configPath = join(dir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    await handler(body, res);
  }).listen(0, '127.0.0.1');

  t.after(() => { server.closeAllConnections(); server.close(); });

  const env = {
    TERM: 'xterm',
    NO_COLOR: '1',
    FIXTURE_KEY: 'synthetic',
    HOME: dir,
    PI_CODING_AGENT_DIR: join(dir, 'pi'),
  };

  return {
    dir,
    cwd,
    stateDir,
    configPath,
    env,
    server,
    async init() {
      await once(server, 'listening');
      const config = {
        stateDir,
        projects: { demo: cwd },
        defaultModel: 'fixture/opus',
        ...(toolModel !== undefined ? { toolModel } : {}),
        modelProviders: {
          fixture: {
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            apiKeyEnv: 'FIXTURE_KEY',
            models: [
              { id: 'opus', input: ['text'] },
              { id: 'gpt-4o-mini', input: ['text'] },
            ],
          },
        },
      };
      writeFileSync(configPath, JSON.stringify(config));
    },
  };
}

function createTtyStreams() {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => { input.isRaw = value; };
  output.columns = 160;
  output.rows = 34;
  return { input, output };
}

test('goal constants and lifecycle pure functions enforce truncation, pause/resume preservation, and clear', () => {
  assert.equal(MAX_CONDITION_LENGTH, 4000);
  assert.equal(MAX_GOAL_TURNS, 50);
  assert.equal(MAX_EVAL_RETRIES, 3);
  assert.equal(evalRetryDelayMs(1), 30_000);
  assert.equal(evalRetryDelayMs(2), 120_000);
  assert.equal(evalRetryDelayMs(3), 480_000);
  assert.equal(evalRetryDelayMs(99), 480_000);

  assert.throws(() => createGoal(''), /condition/i);
  assert.throws(() => createGoal('   \n\t '), /condition/i);

  const oversized = 'a'.repeat(MAX_CONDITION_LENGTH + 250);
  const created = createGoal(`  ${oversized}  `, { now: 1_700_000_000_000 });
  assert.equal(created.condition.length, MAX_CONDITION_LENGTH);
  assert.equal(created.setAt, 1_700_000_000_000);
  assert.equal(created.turnsEvaluated, 0);
  assert.equal(isGoalActive(created), true);
  assert.equal(isGoalRunning(created), true);
  assert.equal(goalStatus(created), 'running');

  // Advance one turn, record tokens + lastReason + transient evalFailures, then pause and resume.
  const progressed = {
    ...created,
    condition: 'npm test exits 0',
    turnsEvaluated: 4,
    lastReason: '2 integration tests still failing',
    tokensSpent: 1250,
    evalFailures: 2,
  };
  const paused = pauseGoal(progressed, { now: 1_700_000_010_000 });
  assert.equal(isGoalActive(paused), true);
  assert.equal(isGoalRunning(paused), false);
  assert.equal(goalStatus(paused), 'paused');
  assert.equal(paused.condition, 'npm test exits 0');
  assert.equal(paused.turnsEvaluated, 4);
  assert.equal(paused.lastReason, '2 integration tests still failing');
  assert.equal(paused.tokensSpent, 1250);
  assert.equal(paused.pausedAt, 1_700_000_010_000);
  assert.equal(paused.evalFailures, undefined);

  const resumed = resumeGoal(paused);
  assert.equal(isGoalActive(resumed), true);
  assert.equal(isGoalRunning(resumed), true);
  assert.equal(goalStatus(resumed), 'running');
  assert.equal(resumed.condition, 'npm test exits 0');
  assert.equal(resumed.turnsEvaluated, 4);
  assert.equal(resumed.lastReason, '2 integration tests still failing');
  assert.equal(resumed.tokensSpent, 1250);
  assert.equal(resumed.pausedAt, undefined);

  const cleared = clearGoal();
  assert.equal(cleared, null);
  assert.equal(isGoalActive(cleared), false);
  assert.equal(isGoalRunning(cleared), false);
  assert.equal(goalStatus(cleared), 'none');
});

test('decideNextGoalAction & applyGoalDecision enforce independent verdicts, unavailable retry-then-pause, and MAX_GOAL_TURNS exhaustion', () => {
  const goal = createGoal('npm test exits 0', { now: 1000 });

  // 1. met: false -> continue with guidance
  const dContinue = decideNextGoalAction(goal, { met: false, unavailable: false, reason: 'auth.test.mjs failed' });
  assert.equal(dContinue.action, 'continue');
  assert.match(dContinue.nextTurnGuidance, /<system-reminder>/);
  assert.match(dContinue.nextTurnGuidance, /npm test exits 0/);
  assert.match(dContinue.nextTurnGuidance, /auth\.test\.mjs failed/);
  const after1 = applyGoalDecision(goal, dContinue, { tokensThisTurn: 300, now: 2000 });
  assert.equal(after1.turnsEvaluated, 1);
  assert.equal(after1.tokensSpent, 300);
  assert.equal(after1.lastReason, 'auth.test.mjs failed');
  assert.equal(isGoalRunning(after1), true);

  // 2. unavailable: true -> retry 1, 2, 3 with zero turn/token increments, then pause on 4th!
  let unavailableState = after1;
  for (const [attempt, expectedDelay] of [[1, 30_000], [2, 120_000], [3, 480_000]]) {
    const decision = decideNextGoalAction(unavailableState, {
      met: false,
      unavailable: true,
      reason: '503 tool model down',
    });
    assert.equal(decision.action, 'retry');
    assert.equal(decision.attempt, attempt);
    assert.equal(decision.delayMs, expectedDelay);
    unavailableState = applyGoalDecision(unavailableState, decision, { tokensThisTurn: 999, now: 3000 + attempt });
    // Crucial invariant: unavailable never increments turnsEvaluated or tokensSpent!
    assert.equal(unavailableState.turnsEvaluated, 1);
    assert.equal(unavailableState.tokensSpent, 300);
    assert.equal(unavailableState.evalFailures, attempt);
    assert.equal(isGoalRunning(unavailableState), true);
  }

  const pauseDecision = decideNextGoalAction(unavailableState, UNAVAILABLE_VERDICT);
  assert.equal(pauseDecision.action, 'paused');
  assert.match(pauseDecision.reason, /after 3 retries/i);
  const autoPaused = applyGoalDecision(unavailableState, pauseDecision, { now: 4000 });
  assert.equal(isGoalActive(autoPaused), true);
  assert.equal(isGoalRunning(autoPaused), false);
  assert.equal(goalStatus(autoPaused), 'paused');
  assert.equal(autoPaused.turnsEvaluated, 1);
  assert.equal(autoPaused.evalFailures, undefined);
  assert.equal(decideNextGoalAction(autoPaused, { met: false, unavailable: false, reason: 'ignored' }).action, 'none');

  // 3. Resume clears pausedAt, then met: true -> achieved!
  const resumed = resumeGoal(autoPaused);
  const achievedDecision = decideNextGoalAction(resumed, { met: true, unavailable: false, reason: 'All 42 tests passed' });
  assert.equal(achievedDecision.action, 'achieved');
  const achieved = applyGoalDecision(resumed, achievedDecision, { tokensThisTurn: 150, now: 5000 });
  assert.equal(achieved.turnsEvaluated, 2);
  assert.equal(achieved.tokensSpent, 450);
  assert.equal(achieved.achievedAt, 5000);
  assert.equal(isGoalActive(achieved), false);
  assert.equal(goalStatus(achieved), 'achieved');
  assert.equal(decideNextGoalAction(achieved, { met: false, unavailable: false, reason: 'ignored' }).action, 'none');

  // 4. MAX_GOAL_TURNS exhaustion (49 evaluated + 1 = 50 -> exhausted, NOT achieved!)
  const nearLimit = { ...goal, turnsEvaluated: MAX_GOAL_TURNS - 1, tokensSpent: 10_000 };
  const exhaustedDecision = decideNextGoalAction(nearLimit, { met: false, unavailable: false, reason: 'still red' });
  assert.equal(exhaustedDecision.action, 'exhausted');
  assert.match(exhaustedDecision.reason, /50 goal turns/);
  const exhausted = applyGoalDecision(nearLimit, exhaustedDecision, { tokensThisTurn: 100, now: 6000 });
  assert.equal(exhausted.turnsEvaluated, MAX_GOAL_TURNS);
  assert.equal(exhausted.exhaustedAt, 6000);
  assert.equal(exhausted.achievedAt, undefined);
  assert.equal(isGoalActive(exhausted), false);
  assert.equal(goalStatus(exhausted), 'exhausted');
});

test('buildGoalTranscript, buildGoalEvaluatorPrompt, and evaluateGoalWithToolModel use only independent toolModel', async () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Run npm test and fix failures.' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Running tests now.' },
        { type: 'toolCall', name: 'bash', arguments: { command: 'npm test' } },
      ],
    },
    { role: 'toolResult', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'PASS 12/12 tests' }] },
  ];
  const transcript = buildGoalTranscript(messages, 500);
  assert.match(transcript, /user: Run npm test/);
  assert.match(transcript, /\[toolCall bash/);
  assert.match(transcript, /tool\(bash\): PASS 12\/12 tests/);

  // Tight budget omits earlier turns while keeping newest evidence.
  const clipped = buildGoalTranscript([
    { role: 'user', text: 'old '.repeat(40) },
    { role: 'assistant', text: 'latest PASS evidence' },
  ], 60);
  assert.match(clipped, /\[earlier turns omitted\]/);
  assert.match(clipped, /latest PASS evidence/);

  const goal = createGoal('npm test exits 0');
  const prompt = buildGoalEvaluatorPrompt(goal, transcript);
  assert.match(prompt, /CONDITION: npm test exits 0/);
  assert.match(prompt, /TRANSCRIPT:/);
  assert.match(prompt, /PASS 12\/12 tests/);

  // evaluateGoalWithToolModel routes strictly through toolModel (never heavy worker model!).
  const calledModels = [];
  const mockRegistry = {
    getAvailable: () => [
      { provider: 'anthropic', id: 'claude-opus-4-6' },
      { provider: 'openai', id: 'gpt-4o-mini' },
    ],
    complete: async model => {
      calledModels.push(`${model.provider}/${model.id}`);
      return {
        stopReason: 'stop',
        content: [{ type: 'text', text: '{"met": true, "reason": "PASS 12/12 shown in bash output"}' }],
      };
    },
  };
  const verdict = await evaluateGoalWithToolModel({ goal, messages, modelRegistry: mockRegistry });
  assert.deepEqual(calledModels, ['openai/gpt-4o-mini']);
  assert.equal(verdict.met, true);
  assert.equal(verdict.unavailable, false);

  // Disabled tool model returns unavailable: true without calling complete.
  const disabledVerdict = await evaluateGoalWithToolModel({
    goal,
    messages,
    modelRegistry: {
      getAvailable: () => [{ provider: 'openai', id: 'gpt-4o-mini' }],
      complete: () => { throw new Error('must not be called'); },
    },
    toolModelSpec: 'off',
  });
  assert.equal(disabledVerdict.unavailable, true);
  assert.equal(disabledVerdict.met, false);
});

test('persistGoalEntry and restoreGoalFromSessionManager persist lifecycle transitions across SessionManager reopen', t => {
  const dir = mkdtempSync('/tmp/darwin-goal-persist-');
  const cwd = join(dir, 'repo');
  const sessionDir = join(dir, 'sessions');
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sm = SessionManager.create(cwd, sessionDir);
  // Seed a message so SessionManager flushes the JSONL file on disk.
  sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'start' }], timestamp: Date.now() });

  const g1 = createGoal('all checks pass', { now: 1000 });
  persistGoalEntry(sm, g1);
  const g2 = applyGoalDecision(g1, decideNextGoalAction(g1, { met: false, unavailable: false, reason: 'lint failing' }), {
    tokensThisTurn: 210,
    now: 2000,
  });
  persistGoalEntry(sm, g2);
  const g3 = pauseGoal(g2, { now: 3000 });
  persistGoalEntry(sm, g3);

  const file = sm.getSessionFile();
  assert.ok(file);

  const reopened = SessionManager.open(file, sessionDir);
  const entries = reopened.getBranch().filter(e => e.type === 'custom' && e.customType === GOAL_CUSTOM_ENTRY_TYPE);
  assert.equal(entries.length, 3);
  const restoredPaused = restoreGoalFromSessionManager(reopened);
  assert.deepEqual(restoredPaused, {
    condition: 'all checks pass',
    setAt: 1000,
    turnsEvaluated: 1,
    lastReason: 'lint failing',
    tokensSpent: 210,
    pausedAt: 3000,
  });

  // Resume, persist, then clear and verify reopened session restores null.
  persistGoalEntry(reopened, resumeGoal(restoredPaused));
  assert.equal(isGoalRunning(restoreGoalFromSessionManager(SessionManager.open(file, sessionDir))), true);

  persistGoalEntry(reopened, clearGoal());
  assert.equal(restoreGoalFromSessionManager(SessionManager.open(file, sessionDir)), null);
});

test('interactive /goal runs independent toolModel evaluation loop: continue -> achieved with zero worker self-evaluation', { timeout: 15_000 }, async t => {
  const workerCalls = [];
  const evalCalls = [];
  let workerTurn = 0;

  const fx = makeCliFixture(t, async (body, res) => {
    if (body.model === 'gpt-4o-mini') {
      evalCalls.push(body);
      const verdict = evalCalls.length === 1
        ? { met: false, reason: 'test_login still fails in output' }
        : { met: true, reason: 'All tests passed with exit code 0' };
      writeSseReply(res, body.model, JSON.stringify(verdict));
      return;
    }
    workerCalls.push(body);
    workerTurn++;
    const reply = workerTurn === 1
      ? 'Fixed half the issue; test_login still fails.'
      : 'Fixed test_login; npm test now exits 0 with all tests green.';
    writeSseReply(res, body.model, reply, { outputTokens: 50 });
  });
  await fx.init();

  const { input, output } = createTtyStreams();
  const ready = waitVisible(output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd: fx.cwd, configPath: fx.configPath, input, output, env: fx.env });
  try {
    await ready;

    // 1. Set goal via /goal <condition>
    const goalSet = waitVisible(output, /Goal set: npm test exits 0/);
    const afterSet = waitVisible(output, /Shift\+Tab mode/);
    input.write('/goal npm test exits 0\r');
    await goalSet;
    await afterSet;

    // 2. Start work -> Turn 1 (opus) -> Eval 1 (gpt-4o-mini: met=false) -> Turn 2 (opus, guided) -> Eval 2 (gpt-4o-mini: met=true)
    const achieved = waitVisible(output, /Goal achieved after 2 turns: All tests passed with exit code 0/);
    input.write('Fix the broken test suite\r');
    const frame = await achieved;
    assert.match(frame, /Goal not yet met \(turn 1\/50\): test_login still fails in output/);

    assert.equal(workerCalls.length, 2, 'worker should run initial turn + 1 guided turn');
    assert.equal(evalCalls.length, 2, 'independent toolModel should evaluate after each turn');
    assert.ok(evalCalls.every(call => call.model === 'gpt-4o-mini'));
    assert.ok(workerCalls.every(call => call.model === 'opus'));
    // Second worker prompt must carry the evaluator's reason as guidance.
    const secondUserMsg = workerCalls[1].messages.at(-1);
    assert.match(JSON.stringify(secondUserMsg.content), /test_login still fails in output/);
    // Evaluator prompts must NOT be sent to the worker model.
    assert.ok(workerCalls.every(call => !JSON.stringify(call.messages).includes('Answer with a single line of JSON')));

    // 3. /goal status reflects achieved state + turns + tokens.
    const statusOut = waitVisible(output, /Goal \(achieved\): npm test exits 0[\s\S]*Turns:\s+2\/50/);
    input.write('/goal status\r');
    await statusOut;
  } finally {
    input.end();
    await done;
  }
});

test('interactive /goal retries ONLY the unavailable evaluator up to MAX_EVAL_RETRIES then pauses with ZERO extra worker turns', { timeout: 15_000 }, async t => {
  const workerCalls = [];
  const evalCalls = [];

  const fx = makeCliFixture(t, async (body, res) => {
    if (body.model === 'gpt-4o-mini') {
      evalCalls.push(body);
      // Malformed prose (non-JSON) -> unavailable: true (never treated as met: false!)
      writeSseReply(res, body.model, 'Sorry, I am unable to determine this right now.');
      return;
    }
    workerCalls.push(body);
    writeSseReply(res, body.model, 'Completed implementation and tests.');
  });
  await fx.init();

  const { input, output } = createTtyStreams();
  const ready = waitVisible(output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({
    cwd: fx.cwd,
    configPath: fx.configPath,
    input,
    output,
    env: fx.env,
    goalEvalRetryDelay: () => 20,
  });
  try {
    await ready;

    const goalSet = waitVisible(output, /Goal set: build succeeds/);
    const afterSet = waitVisible(output, /Shift\+Tab mode/);
    input.write('/goal build succeeds\r');
    await goalSet;
    await afterSet;

    // Wait for initial eval + 3 evaluator-only retries -> auto-paused!
    const autoPaused = waitVisible(output, /Goal paused: Paused: the evaluator could not judge the goal after 3 retries/);
    input.write('Run build now\r');
    const transcript = await autoPaused;

    assert.match(transcript, /retry 1\/3/);
    assert.match(transcript, /retry 2\/3/);
    assert.match(transcript, /retry 3\/3/);
    // Non-negotiable invariant: ZERO extra worker turns started while evaluator was unavailable!
    assert.equal(workerCalls.length, 1);
    assert.equal(evalCalls.length, 1 + MAX_EVAL_RETRIES);

    // /goal status confirms paused state and 0 evaluated turns (unavailable never judged a turn).
    const statusOut = waitVisible(output, /Goal \(paused\): build succeeds[\s\S]*Turns:\s+0\/50/);
    input.write('/goal\r');
    await statusOut;
  } finally {
    input.end();
    await done;
  }
});

test('interactive /goal pause, resume, clear, and session persistence across --resume preserve condition, turns, and lastReason', { timeout: 15_000 }, async t => {
  let evalCount = 0;
  let workerCount = 0;
  let allowPauseHook = null;

  const fx = makeCliFixture(t, async (body, res) => {
    if (body.model === 'gpt-4o-mini') {
      evalCount++;
      if (evalCount === 1) {
        writeSseReply(res, body.model, JSON.stringify({ met: false, reason: 'docs still need update' }));
        return;
      }
      writeSseReply(res, body.model, JSON.stringify({ met: true, reason: 'docs updated and verified' }));
      return;
    }
    workerCount++;
    if (workerCount === 2 && allowPauseHook) {
      // Wait briefly so we can pause via /goal pause while turn 2 is streaming (busy command).
      await allowPauseHook;
    }
    writeSseReply(res, body.model, `Worker turn ${workerCount} done.`, { outputTokens: 35 });
  });
  await fx.init();

  let sessionId = '';
  const gate = Promise.withResolvers();
  allowPauseHook = gate.promise;

  // Session 1: set goal, run turn 1 -> eval 1 (continue) -> pause during turn 2 -> exit
  const first = createTtyStreams();
  const ready1 = waitVisible(first.output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done1 = runDarwinCli({ cwd: fx.cwd, configPath: fx.configPath, input: first.input, output: first.output, env: fx.env });
  try {
    await ready1;

    const sessOut = waitVisible(first.output, /Session: ([0-9a-f-]{36})/);
    first.input.write('/session\r');
    sessionId = (await sessOut).match(/Session: ([0-9a-f-]{36})/)[1];

    const goalSet = waitVisible(first.output, /Goal set: update docs and verify/);
    first.input.write('/goal update docs and verify\r');
    await goalSet;

    // Start turn 1 -> eval 1 returns continue -> turn 2 starts and waits on gate
    const contShown = waitVisible(first.output, /Goal not yet met \(turn 1\/50\): docs still need update/);
    first.input.write('Start updating docs\r');
    await contShown;

    // Pause goal while turn 2 is running; turn 2 finishes without evaluating because goal is now paused!
    const pausedShown = waitVisible(first.output, /Goal paused \(preserved at 1 evaluated turns\): update docs and verify/);
    first.input.write('/goal pause\r');
    await pausedShown;
    gate.resolve();

    const turn2Done = waitVisible(first.output, /Worker turn 2 done\./);
    await turn2Done;
    assert.equal(evalCount, 1, 'paused goal must not trigger evaluation when turn 2 ends');
  } finally {
    first.input.end();
    await done1;
  }

  // Session 2: reopen with --resume, verify persisted paused goal is restored, resume, achieve, then clear!
  allowPauseHook = null;
  const second = createTtyStreams();
  const restored = waitVisible(second.output, /Restored session goal \(paused, 1 turns\): update docs and verify/);
  const done2 = runDarwinCli({
    cwd: fx.cwd,
    configPath: fx.configPath,
    resumeId: sessionId,
    input: second.input,
    output: second.output,
    env: fx.env,
  });
  try {
    await restored;

    // /goal status shows preserved condition, turnsEvaluated=1, lastReason, paused state.
    const statusPaused = waitVisible(second.output, /Goal \(paused\): update docs and verify[\s\S]*Turns:\s+1\/50[\s\S]*Last check: docs still need update/);
    second.input.write('/goal status\r');
    await statusPaused;

    // /goal resume restores running state with preserved count.
    const resumedNotice = waitVisible(second.output, /Goal resumed \(1 evaluated turns\): update docs and verify/);
    second.input.write('/goal resume\r');
    await resumedNotice;

    // Next turn triggers eval 2 -> achieved!
    const achievedNotice = waitVisible(second.output, /Goal achieved after 2 turns: docs updated and verified/);
    second.input.write('Verify docs\r');
    await achievedNotice;
    assert.equal(evalCount, 2);

    // /goal clear removes the goal completely.
    const clearedNotice = waitVisible(second.output, /Goal cleared\./);
    second.input.write('/goal clear\r');
    await clearedNotice;

    const noneNotice = waitVisible(second.output, /No active goal\./);
    second.input.write('/goal\r');
    await noneNotice;
  } finally {
    second.input.end();
    await done2;
  }
});

test('interactive /goal respects Ctrl-C abort during worker turn without running evaluator or extra turns', { timeout: 15_000 }, async t => {
  let evalCount = 0;
  const turnStarted = Promise.withResolvers();

  const fx = makeCliFixture(t, async (body, res) => {
    if (body.model === 'gpt-4o-mini') {
      evalCount++;
      writeSseReply(res, body.model, JSON.stringify({ met: false, reason: 'should never be called' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Working...' }, finish_reason: null }],
    }) + '\n\n');
    turnStarted.resolve();
    // Hold stream open until client aborts.
    await new Promise(resolve => res.once('close', resolve));
  });
  await fx.init();

  const { input, output } = createTtyStreams();
  const ready = waitVisible(output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd: fx.cwd, configPath: fx.configPath, input, output, env: fx.env });
  try {
    await ready;
    const goalSet = waitVisible(output, /Goal set: finish refactor/);
    input.write('/goal finish refactor\r');
    await goalSet;

    input.write('Refactor everything\r');
    await turnStarted.promise;
    // Send Esc to abort the running turn cleanly in TUI.
    const backIdle = waitVisible(output, /Type a task or \/ for commands/);
    input.write('\x1b');
    await backIdle;

    assert.equal(evalCount, 0, 'aborted turn must not invoke goal evaluator');
  } finally {
    input.end();
    await done;
  }
});

test('interactive /goal with toolModel disabled warns honestly and pauses after evaluator retries without spinning worker turns', { timeout: 15_000 }, async t => {
  const workerCalls = [];
  const evalCalls = [];

  const fx = makeCliFixture(t, async (body, res) => {
    if (body.model === 'gpt-4o-mini') {
      evalCalls.push(body);
      writeSseReply(res, body.model, '{"met": true, "reason": "must not be called"}');
      return;
    }
    workerCalls.push(body);
    writeSseReply(res, body.model, 'Did the requested task.');
  }, { toolModel: 'off' });
  await fx.init();

  const { input, output } = createTtyStreams();
  const ready = waitVisible(output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({
    cwd: fx.cwd,
    configPath: fx.configPath,
    input,
    output,
    env: fx.env,
    goalEvalRetryDelay: () => 15,
  });
  try {
    await ready;
    const warned = waitVisible(output, /Goal evaluator tool model is currently unavailable \(Tool model is disabled\.\)/);
    input.write('/goal ship release\r');
    await warned;

    const autoPaused = waitVisible(output, /Goal paused: Paused: the evaluator could not judge the goal after 3 retries \(Tool model is disabled\.\)/);
    input.write('Prepare release\r');
    await autoPaused;

    assert.equal(workerCalls.length, 1, 'disabled toolModel must never spin extra worker turns');
    assert.equal(evalCalls.length, 0, 'disabled toolModel must never call side model');
  } finally {
    input.end();
    await done;
  }
});

test('interactive /goal replacing goal while evaluator is in-flight discards stale verdict for old goal', { timeout: 15_000 }, async t => {
  const evalEntered = Promise.withResolvers();
  const evalRelease = Promise.withResolvers();
  let evalCalls = 0;

  const fx = makeCliFixture(t, async (body, res) => {
    if (body.model === 'gpt-4o-mini') {
      evalCalls++;
      if (evalCalls === 1) {
        evalEntered.resolve();
        await evalRelease.promise;
        // Stale verdict for OLD goal says achieved! Must NOT mark the NEW goal achieved!
        writeSseReply(res, body.model, JSON.stringify({ met: true, reason: 'old goal done' }));
        return;
      }
      writeSseReply(res, body.model, JSON.stringify({ met: true, reason: 'new goal verified' }));
      return;
    }
    writeSseReply(res, body.model, 'Worker finished work.');
  });
  await fx.init();

  const { input, output } = createTtyStreams();
  const ready = waitVisible(output, /Auto-edit\s+·\s+fixture\/opus[\s\S]*Shift\+Tab mode/);
  const done = runDarwinCli({ cwd: fx.cwd, configPath: fx.configPath, input, output, env: fx.env });
  try {
    await ready;
    const oldSet = waitVisible(output, /Goal set: old condition/);
    input.write('/goal old condition\r');
    await oldSet;

    input.write('Do old work\r');
    await evalEntered.promise;

    // While old evaluator call is in-flight, user replaces the goal via busy /goal command.
    const newSet = waitVisible(output, /Goal set: brand new condition/);
    input.write('/goal brand new condition\r');
    await newSet;

    // Release the stale evaluator response; wait for prompt to settle.
    const settled = waitVisible(output, /Type a task or \/ for commands/);
    evalRelease.resolve();
    await settled;

    // /goal status MUST still show the brand new condition as running with 0 evaluated turns (never achieved by stale verdict!).
    const statusOut = waitVisible(output, /Goal \(running\): brand new condition[\s\S]*Turns:\s+0\/50/);
    input.write('/goal status\r');
    const frame = await statusOut;
    assert.doesNotMatch(frame, /old goal done/);
  } finally {
    input.end();
    await done;
  }
});
