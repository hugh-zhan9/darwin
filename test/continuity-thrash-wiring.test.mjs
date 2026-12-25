import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import {
  clearContinuityThrashState,
  CONTINUITY_GUARD_PREFIX,
  evaluateContinuityGuard,
  readContinuityGuardState,
  writeContinuityGuardState,
} from '../src/continuity-management.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

const pause = () => new Promise(r => setImmediate(r));

async function chatFixture(t, { initialModel = 'anthropic/claude-opus-4-6' } = {}) {
  const dir = realpathSync(mkdtempSync('/tmp/darwin-thrash-chat-'));
  const config = { projects: { p: dir }, ownerOpenId: 'owner' };
  const store = new Store(dir, config);
  const calls = [];
  const sessions = new Map();
  let seq = 0;

  const agent = {
    id: 'codex',
    label: 'fixture',
    available: true,
    capabilities: { steer: true, readOnly: true },
    discoveryIdentity: () => ({ kind: 'connection', socketPath: '/fixture/thrash' }),
    configuredModel: async () => initialModel,
    async create(cwd, mode, { validateCreated, reserveCreated, model } = {}) {
      const session = {
        id: 'session-' + (++seq),
        cwd,
        model: model ?? initialModel,
        status: { type: 'idle' },
        turns: [],
      };
      reserveCreated?.(session);
      validateCreated?.(session);
      sessions.set(session.id, session);
      calls.push({ type: 'create', id: session.id, model: session.model });
      return structuredClone(session);
    },
    async read(id) {
      return structuredClone(sessions.get(id));
    },
    async assertExecutionEnded(id, turnId) {
      const s = sessions.get(id);
      assert.equal(s.status.type, 'idle');
      assert.equal(s.turns.at(-1).id, turnId);
    },
    async start(id, input, accepted, model) {
      const s = sessions.get(id);
      const turn = { id: 'turn-' + (++seq), status: 'inProgress', items: [] };
      s.turns.push(turn);
      s.status.type = 'active';
      calls.push({ type: 'start', id, input, model });
      accepted(turn.id);
      setImmediate(() => {
        turn.items = [{ type: 'agentMessage', text: 'Goal: fixture. Done: step complete. Remaining: continue.' }];
        turn.status = 'completed';
        s.status.type = 'idle';
        void agent.eventHandler({ type: 'message', sessionId: id, runId: turn.id, text: turn.items[0].text })
          .then(() => agent.eventHandler({ type: 'completed', sessionId: id, runId: turn.id, status: 'completed' }));
      });
      return { ...turn };
    },
    async steer(id, turnId, input) {
      calls.push({ type: 'steer', id, turnId, input });
      const s = sessions.get(id);
      s.status.type = 'idle';
      s.turns.find(item => item.id === turnId).status = 'completed';
    },
    forget: () => {},
    unsubscribe: async () => {},
    close: async () => {},
  };

  const messenger = {
    send: async () => {},
    card: async () => {},
    progress: async () => {},
    finish: async () => {},
    acknowledge: async () => {},
  };

  const g = new Gateway({ config, store, agents: [agent], messenger, log: () => {} });
  t.after(async () => {
    await pause();
    await pause();
    await g.idle();
    g.runs.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const session = await agent.create(dir, 'write', { model: initialModel });
  store.bind('owner', session.id);
  g.continuity.created(session, 'owner');
  await g.continuity.enable(session, 'owner');
  return { g, store, agent, session, calls, sessions, dir, config, messenger };
}

function workflowFixture(t, { initialModel = 'anthropic/claude-opus-4-6' } = {}) {
  const f = workbenchFixture(t);
  const agent = f.agents[0];
  const start = agent.start;
  agent.discoveryIdentity = () => ({ kind: 'connection', socketPath: '/controlled/workflow-thrash' });
  agent.configuredModel = async () => initialModel;
  agent.create = async (cwd, mode, options = {}) => {
    const row = {
      id: crypto.randomUUID(),
      cwd,
      model: options.model ?? initialModel,
      status: { type: 'idle' },
      turns: [],
    };
    options.reserveCreated?.(row);
    options.validateCreated?.(row);
    if (mode === 'inspect') f.store.markInspectThread(row.id);
    f.threads.set(row.id, row);
    f.calls.push({ method: 'create', id: row.id, cwd, mode });
    return row;
  };
  agent.assertExecutionEnded = async (id, turn) => {
    assert.equal(f.threads.get(id)?.status.type, 'idle');
    assert.equal(f.threads.get(id)?.turns.at(-1)?.id, turn);
  };
  agent.cooperativeYield = async (id, turn) => {
    f.calls.push({ method: 'yield', id, turn });
    const thread = f.threads.get(id);
    thread.turns.at(-1).status = 'completed';
    thread.status.type = 'idle';
    await agent.eventHandler({ type: 'completed', sessionId: id, runId: turn, status: 'completed' });
  };
  agent.start = async (id, input, accepted, model) => {
    const turn = await start(id, input, accepted, model);
    if (input[0].text.startsWith('只总结')) {
      setImmediate(async () => {
        const thread = f.threads.get(id);
        thread.turns.at(-1).status = 'completed';
        thread.status.type = 'idle';
        await agent.eventHandler({ type: 'message', sessionId: id, runId: turn.id, text: '未完成原阶段；没有新授权。' });
        await agent.eventHandler({ type: 'completed', sessionId: id, runId: turn.id, status: 'completed' });
      });
    }
    return turn;
  };
  return f;
}

test('guard persistence is backward-compatible with legacy records without guard metadata and survives Store reopen', async t => {
  const f = await chatFixture(t);
  const logical = f.store.continuityForSession(f.session.id).logical;

  // Simulate a legacy database that predates continuity-guard metadata rows.
  f.store.db.prepare('DELETE FROM metadata WHERE key=?').run(CONTINUITY_GUARD_PREFIX + logical.id);
  assert.deepEqual(readContinuityGuardState(f.store, logical.id), {
    thrashPhase: null,
    thrashSuspendedAtTokens: null,
    lastModel: null,
    wireRatio: 1,
  });

  // Persist a suspended state + wireRatio and reopen the SQLite store.
  writeContinuityGuardState(f.store, logical.id, {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 168_000,
    lastModel: 'google/gemini-2.5-pro',
    wireRatio: 2.25,
  });

  const reopened = new Store(f.dir, f.config);
  t.after(() => reopened.close());
  assert.deepEqual(readContinuityGuardState(reopened, logical.id), {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 168_000,
    lastModel: 'google/gemini-2.5-pro',
    wireRatio: 2.25,
  });
  // Logical revision was NOT mutated by guard metadata writes.
  assert.equal(reopened.continuityLogical(logical.id).revision, logical.revision);
});

test('live ChatContinuity anti-thrash suspends on repeated post-handoff threshold hit and re-arms after +10% growth across restart', async t => {
  const f = await chatFixture(t, { initialModel: 'anthropic/claude-opus-4-6' });
  const logicalId = f.store.continuityForSession(f.session.id).logical.id;

  // Turn 1 on epoch 0 (session-1): hit 84% (168k / 200k) -> triggers continuation epoch 0 -> 1.
  await f.g.submitInput('owner', 'turn one');
  await pause();
  await pause();
  const run0 = f.store.runsForSession(f.session.id).find(r => r.source === 'chat');
  const seg0 = f.store.continuityForSession(f.session.id).segment;

  await f.agent.eventHandler({
    type: 'contextHealth',
    sessionId: f.session.id,
    runId: run0.turnId,
    contextHealth: {
      sessionId: f.session.id,
      turnId: run0.turnId,
      instanceId: seg0.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 168_000,
      limitTokens: 200_000,
      sequence: 1,
      compactionGeneration: 0,
    },
  });
  await f.g.idle();

  assert.equal(f.store.continuations().length, 1);
  const seg1Id = f.store.continuitySegment(logicalId, 1).nativeSessionId;
  assert.equal(f.store.binding('owner'), seg1Id);
  assert.deepEqual(readContinuityGuardState(f.store, logicalId), {
    thrashPhase: 'verify',
    thrashSuspendedAtTokens: null,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1,
  });

  // Reopen Store + Gateway to verify persisted guard state survives process restart!
  const reopenedStore = new Store(f.dir, f.config);
  const g2 = new Gateway({ config: f.config, store: reopenedStore, agents: [f.agent], messenger: f.messenger, log: () => {} });
  t.after(async () => {
    await pause();
    await pause();
    await g2.idle();
    g2.runs.close();
    reopenedStore.close();
  });

  // Turn 2 on epoch 1 (session-2): context STILL at 84% (168k / 200k) -> must enter 'suspended', NOT fire back-to-back continuation!
  g2.inputs.claim({ messageId: 'turn-two', senderId: 'owner', text: 'turn two on new segment' }, 'owner');
  await g2.submitInput('owner', 'turn two on new segment', { messageId: 'turn-two' });
  await pause();
  await pause();
  const run1 = reopenedStore.runsForSession(seg1Id).find(r => r.source === 'chat');
  const seg1 = reopenedStore.continuityForSession(seg1Id).segment;

  await f.agent.eventHandler({
    type: 'contextHealth',
    sessionId: seg1Id,
    runId: run1.turnId,
    contextHealth: {
      sessionId: seg1Id,
      turnId: run1.turnId,
      instanceId: seg1.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 168_000,
      limitTokens: 200_000,
      sequence: 1,
      compactionGeneration: 0,
    },
  });
  await g2.idle();

  assert.equal(reopenedStore.continuations().length, 1, 'repeated threshold hit after handoff must NOT fire back-to-back continuation');
  assert.deepEqual(readContinuityGuardState(reopenedStore, logicalId), {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 168_000,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1,
  });

  // Observation grows to 185k / 200k (below 168k + 20k = 188k re-arm threshold) -> still suspended!
  await f.agent.eventHandler({
    type: 'contextHealth',
    sessionId: seg1Id,
    runId: run1.turnId,
    contextHealth: {
      sessionId: seg1Id,
      turnId: run1.turnId,
      instanceId: seg1.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 185_000,
      limitTokens: 200_000,
      sequence: 2,
      compactionGeneration: 0,
    },
  });
  await g2.idle();
  assert.equal(reopenedStore.continuations().length, 1, 'below +10% re-arm threshold must remain suspended');
  assert.equal(readContinuityGuardState(reopenedStore, logicalId).thrashPhase, 'suspended');

  // Observation hits 188k / 200k (+10% growth = +20k) -> re-arms and fires continuation epoch 1 -> 2!
  await f.agent.eventHandler({
    type: 'contextHealth',
    sessionId: seg1Id,
    runId: run1.turnId,
    contextHealth: {
      sessionId: seg1Id,
      turnId: run1.turnId,
      instanceId: seg1.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 188_000,
      limitTokens: 200_000,
      sequence: 3,
      compactionGeneration: 0,
    },
  });
  await g2.idle();
  assert.equal(reopenedStore.continuations().length, 2, '+10% growth must re-arm and fire epoch 1 -> 2 continuation');
  assert.equal(reopenedStore.continuityLogical(logicalId).currentEpoch, 2);
  assert.equal(readContinuityGuardState(reopenedStore, logicalId).thrashPhase, 'verify');
});

test('cross-tokenizer-family switch (gemini <-> claude <-> openai) resets stale wireRatio and suspended baseline cleanly', async t => {
  const f = await chatFixture(t, { initialModel: 'google/gemini-2.5-pro' });
  const logicalId = f.store.continuityForSession(f.session.id).logical.id;

  // Turn 1 on Gemini: calibrate wireRatio = 2.0 (measured 140k / anchor 70k) below threshold.
  await f.g.submitInput('owner', 'gemini turn');
  await pause();
  await pause();
  const runGem = f.store.runsForSession(f.session.id).find(r => r.source === 'chat');
  const seg0 = f.store.continuityForSession(f.session.id).segment;
  const gemHealth = {
    sessionId: f.session.id,
    turnId: runGem.turnId,
    instanceId: seg0.instanceId,
    model: 'google/gemini-2.5-pro',
    quality: 'exact',
    source: 'pi_context',
    usedTokens: 140_000,
    limitTokens: 200_000,
    ratio: 0.7,
    sequence: 1,
    compactionGeneration: 0,
  };
  const dGem = f.g.continuity.observe({ ...runGem, contextHealth: gemHealth }, { estimatedAtAnchor: 70_000 });
  assert.equal(dGem.crossModelFamily, false);
  assert.equal(dGem.wireRatio, 2);
  assert.equal(dGem.shouldTrigger, false);
  assert.deepEqual(readContinuityGuardState(f.store, logicalId), {
    thrashPhase: null,
    thrashSuspendedAtTokens: null,
    lastModel: 'google/gemini-2.5-pro',
    wireRatio: 2,
  });

  // Also put logical session into suspended anti-thrash on Gemini with stale wireRatio = 2.5.
  writeContinuityGuardState(f.store, logicalId, {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 168_000,
    lastModel: 'google/gemini-2.5-pro',
    wireRatio: 2.5,
  });

  // Switch model to Claude (cross-tokenizer family: gemini -> claude) and run a turn.
  f.store.setSessionModel(f.session.id, 'anthropic/claude-opus-4-6');
  f.sessions.get(f.session.id).model = 'anthropic/claude-opus-4-6';
  await f.g.submitInput('owner', 'claude turn after switch');
  await pause();
  await pause();
  const runClaude = f.store.runsForSession(f.session.id).find(r => r.source === 'chat');

  // Measured 170k (85%) is below Gemini's 188k re-arm threshold, yet cross-family switch MUST re-arm AND reset wireRatio to 1!
  const claudeHealth = {
    sessionId: f.session.id,
    turnId: runClaude.turnId,
    instanceId: seg0.instanceId,
    model: 'anthropic/claude-opus-4-6',
    quality: 'exact',
    source: 'claude_summary',
    usedTokens: 170_000,
    limitTokens: 200_000,
    ratio: 0.85,
    sequence: 2,
    compactionGeneration: 1,
  };
  const recorded = f.store.recordContext('codex', {
    sessionId: f.session.id,
    runId: runClaude.turnId,
    contextHealth: claudeHealth,
  }, seg0.instanceId);
  const dClaude = f.g.continuity.observe(recorded);
  await f.g.idle();

  assert.equal(dClaude.crossModelFamily, true);
  assert.equal(dClaude.wireRatio, 1, 'stale Gemini wireRatio must reset to 1 on switch to Claude');
  assert.equal(dClaude.reason, 'rearm_cross_model_family');
  assert.equal(dClaude.shouldTrigger, true);
  assert.equal(f.store.continuations().length, 1);
  assert.deepEqual(readContinuityGuardState(f.store, logicalId), {
    thrashPhase: 'verify',
    thrashSuspendedAtTokens: null,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1,
  });

  // Switch from Claude to OpenAI below threshold: resets stale wireRatio and clears verify/suspended cleanly.
  writeContinuityGuardState(f.store, logicalId, {
    thrashPhase: null,
    thrashSuspendedAtTokens: null,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 2.8,
  });
  const dOpenAi = evaluateContinuityGuard(
    f.store,
    f.store.continuityLogical(logicalId),
    {
      model: 'openai/gpt-5',
      quality: 'exact',
      source: 'codex_last',
      usedTokens: 100_000,
      limitTokens: 200_000,
      ratio: 0.5,
    },
  );
  assert.equal(dOpenAi.crossModelFamily, true);
  assert.equal(dOpenAi.wireRatio, 1);
  assert.equal(dOpenAi.shouldTrigger, false);
  assert.equal(readContinuityGuardState(f.store, logicalId).lastModel, 'openai/gpt-5');
  assert.equal(readContinuityGuardState(f.store, logicalId).wireRatio, 1);

  // Same-family OpenAI switch (gpt-5 -> o3-mini) preserves/calibrates wireRatio rather than resetting!
  const dSameFamily = evaluateContinuityGuard(
    f.store,
    f.store.continuityLogical(logicalId),
    {
      model: 'openai/o3-mini',
      quality: 'exact',
      source: 'codex_last',
      usedTokens: 120_000,
      limitTokens: 200_000,
      ratio: 0.6,
    },
    { estimatedAtAnchor: 80_000 },
  );
  assert.equal(dSameFamily.crossModelFamily, false);
  assert.equal(dSameFamily.wireRatio, 1.5);
  assert.equal(readContinuityGuardState(f.store, logicalId).wireRatio, 1.5);
});

test('live WorkflowContinuity anti-thrash caps re-arm growth at 50k on 1M context window and honors ContinuityManagement configure reset', async t => {
  const f = workflowFixture(t, { initialModel: 'anthropic/claude-opus-4-6' });
  const d = await f.start();
  const attempt0 = f.w.db.get('attempt', d.activeAttemptId);
  const binding0 = f.store.continuityForSession(attempt0.sessionId);
  const logicalId = binding0.logical.id;

  // Epoch 0 hits 820k / 1M (82%) -> triggers workflow continuation epoch 0 -> 1.
  await f.agents[0].eventHandler({
    type: 'contextHealth',
    sessionId: attempt0.sessionId,
    runId: attempt0.turnId,
    contextHealth: {
      sessionId: attempt0.sessionId,
      turnId: attempt0.turnId,
      instanceId: binding0.segment.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 820_000,
      limitTokens: 1_000_000,
      sequence: 1,
      compactionGeneration: 0,
    },
  });
  await f.w.idle();

  assert.equal(f.store.continuations().length, 1);
  assert.equal(f.store.continuityLogical(logicalId).currentEpoch, 1);
  assert.equal(readContinuityGuardState(f.store, logicalId).thrashPhase, 'verify');

  const attempt1 = f.w.db.get('attempt', f.w.row(d.id).activeAttemptId);
  const binding1 = f.store.continuityForSession(attempt1.sessionId);

  // Epoch 1 still reports 820k / 1M (82%) -> enters suspended at 820k (re-arm = 820k + 50k cap = 870k).
  await f.agents[0].eventHandler({
    type: 'contextHealth',
    sessionId: attempt1.sessionId,
    runId: attempt1.turnId,
    contextHealth: {
      sessionId: attempt1.sessionId,
      turnId: attempt1.turnId,
      instanceId: binding1.segment.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 820_000,
      limitTokens: 1_000_000,
      sequence: 1,
      compactionGeneration: 0,
    },
  });
  await f.w.idle();

  assert.equal(f.store.continuations().length, 1, 'workflow must suspend instead of firing back-to-back continuation');
  assert.deepEqual(readContinuityGuardState(f.store, logicalId), {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 820_000,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1,
  });

  // ContinuityManagement.describe surfaces sanitized contextGuard state.
  const scope = f.gateway.management.continuityManagement.localScope();
  const detail = await f.gateway.management.continuityManagement.describe(scope, logicalId);
  assert.deepEqual(detail.contextGuard, {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 820_000,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1,
  });

  // 869k / 1M is still below 820k + 50k = 870k -> remains suspended!
  await f.agents[0].eventHandler({
    type: 'contextHealth',
    sessionId: attempt1.sessionId,
    runId: attempt1.turnId,
    contextHealth: {
      sessionId: attempt1.sessionId,
      turnId: attempt1.turnId,
      instanceId: binding1.segment.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 869_000,
      limitTokens: 1_000_000,
      sequence: 2,
      compactionGeneration: 0,
    },
  });
  await f.w.idle();
  assert.equal(f.store.continuations().length, 1);

  // 870k / 1M reaches capped +50k re-arm threshold -> re-arms and triggers epoch 1 -> 2!
  await f.agents[0].eventHandler({
    type: 'contextHealth',
    sessionId: attempt1.sessionId,
    runId: attempt1.turnId,
    contextHealth: {
      sessionId: attempt1.sessionId,
      turnId: attempt1.turnId,
      instanceId: binding1.segment.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 870_000,
      limitTokens: 1_000_000,
      sequence: 3,
      compactionGeneration: 0,
    },
  });
  await f.w.idle();
  assert.equal(f.store.continuations().length, 2);
  assert.equal(f.store.continuityLogical(logicalId).currentEpoch, 2);

  // Explicit policy configure via ContinuityManagement clears thrash suspension while keeping lastModel & wireRatio.
  writeContinuityGuardState(f.store, logicalId, {
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 900_000,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1.4,
  });
  const beforeConfig = await f.gateway.management.continuityManagement.describe(scope, logicalId);
  const afterConfig = await f.gateway.management.continuityManagement.action(scope, logicalId, {
    action: 'configure',
    policy: { schema: 'darwin-continuity/v1', mode: 'auto', thresholdPercent: 85 },
    expectedRevision: beforeConfig.revision,
    requestKey: 'reconfigure-clears-thrash',
  });
  assert.deepEqual(afterConfig.contextGuard, {
    thrashPhase: null,
    thrashSuspendedAtTokens: null,
    lastModel: 'anthropic/claude-opus-4-6',
    wireRatio: 1.4,
  });

  // clearContinuityThrashState on nonexistent logical is a safe no-op.
  assert.equal(clearContinuityThrashState(f.store, 'missing-logical-id'), null);
});

test('aborted/failed prepare before adoption does NOT mark verify or falsely suspend anti-thrash on next observation', async t => {
  const f = await chatFixture(t, { initialModel: 'anthropic/claude-opus-4-6' });
  const logicalId = f.store.continuityForSession(f.session.id).logical.id;

  await f.g.submitInput('owner', 'initial turn');
  await pause();
  await pause();
  const run0 = f.store.runsForSession(f.session.id).find(r => r.source === 'chat');
  const seg0 = f.store.continuityForSession(f.session.id).segment;

  // Inject a transient agent.read failure during prepare() so no continuation is created or adopted.
  const origRead = f.agent.read.bind(f.agent);
  let failReadOnce = true;
  f.agent.read = async (...args) => {
    if (failReadOnce) {
      failReadOnce = false;
      throw new Error('transient native read timeout');
    }
    return origRead(...args);
  };

  await f.agent.eventHandler({
    type: 'contextHealth',
    sessionId: f.session.id,
    runId: run0.turnId,
    contextHealth: {
      sessionId: f.session.id,
      turnId: run0.turnId,
      instanceId: seg0.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 168_000,
      limitTokens: 200_000,
      sequence: 1,
      compactionGeneration: 0,
    },
  });
  await f.g.idle();

  // No handoff happened: continuations == 0 and thrashPhase must remain null (NOT 'verify' or 'suspended').
  assert.equal(f.store.continuations().length, 0);
  assert.equal(readContinuityGuardState(f.store, logicalId).thrashPhase, null);

  // Next threshold observation on the same segment MUST still trigger and adopt epoch 0 -> 1 cleanly!
  await f.agent.eventHandler({
    type: 'contextHealth',
    sessionId: f.session.id,
    runId: run0.turnId,
    contextHealth: {
      sessionId: f.session.id,
      turnId: run0.turnId,
      instanceId: seg0.instanceId,
      model: 'anthropic/claude-opus-4-6',
      quality: 'exact',
      source: 'claude_summary',
      usedTokens: 168_000,
      limitTokens: 200_000,
      sequence: 2,
      compactionGeneration: 0,
    },
  });
  await f.g.idle();

  assert.equal(f.store.continuations().length, 1);
  assert.equal(f.store.continuityLogical(logicalId).currentEpoch, 1);
  assert.equal(readContinuityGuardState(f.store, logicalId).thrashPhase, 'verify');
});
