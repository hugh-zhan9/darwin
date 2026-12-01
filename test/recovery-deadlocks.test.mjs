import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { managementFixture } from './fixtures/management.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Runs } from '../src/runs.mjs';
import { Store } from '../src/store.mjs';
import { ClaudeAgent } from '../src/agents/claude.ts';
import { AgyAgent } from '../src/agents/agy.mjs';
import { settleExitedExecution, reconcileTaskEvidence } from '../packages/god-core/agent-execution.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { recoverRun } from '../packages/god-core/client.mjs';
import { parse as parseCli } from '../bin/darwin.mjs';

// Regressions for "没有可停止的执行轮次，但后台状态尚未确认" never clearing.
const STUCK = /没有可停止的执行轮次/;

test('an idle session retires leftover external runs that never held a gateway slot', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  row.turns = [{ id: 'terminal-turn', status: 'completed' }];
  const observation = f.gateway.runs.create({ source: 'chat', external: true, observation: true, sessionId: row.id, backend: 'codex', project: 'p', state: 'unknown', target: 'dm' });
  const steered = f.gateway.runs.create({ source: 'chat', external: true, sessionId: row.id, turnId: 'terminal-turn', backend: 'codex', project: 'p', state: 'running', target: 'dm' });
  assert.equal(f.gateway.runs.slots.has(observation.id) || f.gateway.runs.slots.has(steered.id), false);
  await f.input('/stop');
  const card = JSON.stringify(f.card().card);
  assert.doesNotMatch(card, STUCK); assert.match(card, /当前任务已结束/);
  assert.equal(f.store.runRecord(observation.id).executionEnded, true);
  assert.equal(f.store.runRecord(steered.id).executionEnded, true);
  assert.equal(f.store.runRecord(steered.id).state, 'completed');
});

test('a failed Codex turn retires its own leftover run; other unknown runs still block', async t => {
  for (const turnId of ['failed-turn', 'other-turn']) await t.test(turnId, async t => {
    const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
    row.status.type = 'systemError'; row.turns = [{ id: 'failed-turn', status: 'failed' }];
    const run = f.gateway.runs.create({ source: 'chat', sessionId: row.id, turnId, backend: 'codex', project: 'p', state: 'unknown', target: 'dm' });
    if (turnId === 'failed-turn') {
      await f.input('/new p');
      assert.notEqual(f.store.binding('dm'), row.id);
      assert.equal(f.store.runRecord(run.id).executionEnded, true);
      assert.equal(f.store.runRecord(run.id).state, 'failed');
    } else {
      await assert.rejects(f.input('/new p'));
      assert.equal(f.store.binding('dm'), row.id);
      assert.notEqual(f.store.runRecord(run.id).executionEnded, true);
    }
  });
});

function adapters(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-recovery-'))), cwd = join(dir, 'project'), agyBin = join(dir, 'agy');
  mkdirSync(cwd); writeFileSync(agyBin, '#!/bin/sh\n', { mode: 0o700 });
  const config = { ownerOpenId: 'owner', projects: { p: cwd }, stateDir: join(dir, 'state'), agyBin };
  const store = new Store(config.stateDir, config);
  const claude = new ClaudeAgent({ config, store, env: { HOME: dir } }), agy = new AgyAgent({ config, store, env: { HOME: dir }, log() {} });
  t.after(async () => { await claude.close(); await agy.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const seed = (backend, row) => {
    const id = randomUUID();
    if (backend === 'claude') store.saveClaude({ id, cwd, ...row }); else store.saveAgy({ id, cwd, ...row });
    return { agent: backend === 'claude' ? claude : agy, id: `${backend}:${id}` };
  };
  return { seed };
}

async function exitedGroup() {
  const child = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid;
}

for (const backend of ['claude', 'agy']) {
  test(`${backend}: an old unmanaged turn stays idle after managed execution is later enabled`, async t => {
    const { seed } = adapters(t), { agent, id } = seed(backend, { state: 'idle', run_id: 'old-turn', run_status: 'completed' });
    agent.context = () => ({ mode: 'write', active: false, managedExecution: { evidence: null, unmanagedTurn: true, persist() { throw new Error('must not persist'); } } });
    assert.equal((await agent.read(id)).status.type, 'idle');
    // Without that marker a managed turn lacking closure evidence is still protected.
    agent.context = () => ({ mode: 'write', active: false, managedExecution: { evidence: null, persist() {} } });
    assert.equal((await agent.read(id)).status.type, 'unknown');
  });

  test(`${backend}: a known result settles once its outliving process group has exited`, { skip: process.platform === 'win32' }, async t => {
    const pid = await exitedGroup();
    for (const pending of [[], ['tool']]) await t.test(`pending=${pending.length}`, async t => {
      const { seed } = adapters(t), { agent, id } = seed(backend, { state: 'unknown', run_id: 't1', run_status: 'unknown' });
      const persisted = [];
      const evidence = { turnId: 't1', processGroupId: pid, pendingTaskIds: [], pendingToolUseIds: pending, exitedStatus: 'completed' };
      agent.context = () => ({ mode: 'write', active: false, managedExecution: { evidence, persist: value => { persisted.push(value); } } });
      const session = await agent.read(id);
      if (pending.length) {
        assert.equal(session.status.type, 'unknown'); assert.equal(persisted.length, 0);
      } else {
        assert.equal(session.status.type, 'idle'); assert.equal(session.turns[0].status, 'completed');
        assert.equal(persisted.length, 1); assert.equal(persisted[0].settledStatus, 'completed');
      }
    });
  });

  test(`${backend}: failed turns expose their saved error to the recovery card`, async t => {
    const { seed } = adapters(t);
    for (const [run_status, shown] of [['failed', true], ['completed', false], ['interrupted', false]]) {
      const { agent, id } = seed(backend, { state: 'idle', run_id: 't', run_status, error: '模型认证失败：示例' });
      const turn = (await agent.read(id)).turns[0];
      assert.equal(turn.error?.message, shown ? '模型认证失败：示例' : undefined, run_status);
    }
  });
}

test('settleExitedExecution leaves evidence untouched while the group is alive or already settled', () => {
  const alive = () => {}, gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
  const base = { turnId: 't', processGroupId: 4242, pendingTaskIds: [], pendingToolUseIds: [], exitedStatus: 'failed' };
  let calls = 0; const managed = evidence => ({ evidence, persist() { calls++; } });
  assert.throws(() => settleExitedExecution(managed(base), 't', alive), { code: 'execution_children_unknown' });
  assert.equal(settleExitedExecution(managed({ ...base, settledStatus: 'completed' }), 't', gone).settledStatus, 'completed');
  assert.equal(settleExitedExecution(managed(base), 'other', gone), base);
  assert.equal(calls, 0);
  assert.equal(settleExitedExecution(managed(base), 't', gone).settledStatus, 'failed');
  assert.equal(calls, 1);
});

test('reconcileTaskEvidence validates exact session/turn/task, rejects plain text, and never invents completed', () => {
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
  const alive = () => {};
  const eperm = () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); };

  let current = { turnId: 'turn-1', processGroupId: 4242, pendingTaskIds: ['background-1'], pendingToolUseIds: [] };
  let writes = 0;
  const managed = () => ({ evidence: current, persist: next => { writes++; current = structuredClone(next); } });

  // Reject wrong session, wrong turn, wrong task, or plain text like "[killed]".
  assert.throws(() => reconcileTaskEvidence(managed(), { sessionId: 'claude:other', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'background-1', status: 'stopped' }, gone), { code: 'evidence_mismatch' });
  assert.throws(() => reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-2', taskId: 'background-1', status: 'stopped' }, gone), { code: 'evidence_mismatch' });
  assert.throws(() => reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'other-task', status: 'stopped' }, gone), { code: 'evidence_mismatch' });
  assert.throws(() => reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'background-1', status: '[killed]' }, gone), { code: 'invalid_evidence' });
  assert.equal(writes, 0);

  // Legacy record without exitedStatus: removes task idempotently but NEVER invents settledStatus='completed'.
  const reconciled = reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'background-1', status: 'stopped' }, gone);
  assert.deepEqual(reconciled.pendingTaskIds, []);
  assert.equal(reconciled.settledStatus, undefined);
  assert.equal(reconciled.taskTerminals['background-1'].status, 'stopped');
  assert.equal(writes, 1);
  // Idempotent replay with same proof does not write again.
  reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'background-1', status: 'stopped' }, gone);
  assert.equal(writes, 1);

  // With exitedStatus: settles ONLY when group is ESRCH, NOT when alive or EPERM.
  current = { turnId: 'turn-1', processGroupId: 4242, pendingTaskIds: ['bg-2'], pendingToolUseIds: [], exitedStatus: 'completed' };
  const stillAlive = reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'bg-2', status: 'completed' }, alive);
  assert.equal(stillAlive.settledStatus, undefined);
  const stillEperm = reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'bg-2', status: 'completed' }, eperm);
  assert.equal(stillEperm.settledStatus, undefined);
  const settled = reconcileTaskEvidence(managed(), { sessionId: 'claude:a', expectedSessionId: 'claude:a', turnId: 'turn-1', taskId: 'bg-2', status: 'completed' }, gone);
  assert.equal(settled.settledStatus, 'completed');
});

test('Claude managed turn clears background task across snapshot+notification and drains delayed post-result notification', { skip: process.platform === 'win32' }, async t => {
  for (const mode of ['snapshot-then-notify', 'delayed-after-result', 'never-notifies']) await t.test(mode, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-claude-bg-'))), cwd = join(dir, 'project');
    mkdirSync(cwd);
    const config = { ownerOpenId: 'owner', projects: { p: cwd }, stateDir: join(dir, 'state') };
    const store = new Store(config.stateDir, config);
    const events = [];
    let evidence = null;
    const queryFn = ({ options }) => {
      let child;
      const it = (async function* () {
        child = options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: options.cwd, env: options.env });
        const sid = options.sessionId ?? options.resume;
        yield { type: 'system', subtype: 'init', model: 'claude-fixture', session_id: sid };
        const hook = { session_id: sid, tool_use_id: 'shell-1', tool_name: 'Bash', tool_input: { command: 'osascript' } };
        await options.hooks.PreToolUse[0].hooks[0]({ ...hook, hook_event_name: 'PreToolUse' });
        await options.hooks.PostToolUse[0].hooks[0]({ ...hook, hook_event_name: 'PostToolUse', tool_response: { backgroundTaskId: 'bg-task-1' } });
        yield { type: 'system', subtype: 'background_tasks_changed', session_id: sid, tasks: [{ task_id: 'bg-task-1' }] };
        if (mode === 'snapshot-then-notify') {
          // Terminal notification arrives while taskSnapshot still lists bg-task-1.
          yield { type: 'system', subtype: 'task_notification', session_id: sid, task_id: 'bg-task-1', status: 'completed' };
          yield { type: 'result', subtype: 'success', session_id: sid };
        } else if (mode === 'delayed-after-result') {
          // Model ends first; terminal notification arrives shortly after result.
          yield { type: 'result', subtype: 'success', session_id: sid };
          await new Promise(resolve => setTimeout(resolve, 40));
          yield { type: 'system', subtype: 'task_notification', session_id: sid, task_id: 'bg-task-1', status: 'stopped' };
        } else {
          // Background task never emits terminal notification; must stay unknown after grace expires.
          yield { type: 'result', subtype: 'success', session_id: sid };
          await new Promise(resolve => setTimeout(resolve, 600));
        }
      })();
      it.close = () => { if (child?.pid > 1) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
      return it;
    };
    const agent = new ClaudeAgent({ config, store, env: { HOME: dir }, queryFn, backgroundGraceMs: 250, log() {} });
    agent.context = () => ({ mode: 'write', active: true, managedExecution: { evidence, persist: next => { evidence = structuredClone(next); } } });
    agent.eventHandler = async event => { events.push(event); };
    t.after(async () => { await agent.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

    const session = await agent.create(cwd);
    const turn = await agent.start(session.id, [{ type: 'text', text: 'run script' }]);
    await agent.runs.get(session.id)?.done;
    const end = events.find(event => event.type === 'completed' && event.runId === turn.id);
    if (mode === 'never-notifies') {
      assert.equal(end.status, 'unknown');
      assert.deepEqual(evidence.pendingTaskIds, ['bg-task-1']);
      assert.equal(evidence.exitedStatus, 'completed');
      assert.equal(evidence.settledStatus, undefined);
      assert.equal((await agent.read(session.id)).status.type, 'unknown');
    } else {
      assert.equal(end.status, 'completed', end.error?.message);
      assert.deepEqual(evidence.pendingTaskIds, []);
      assert.equal(evidence.settledStatus, 'completed');
      assert.equal((await agent.read(session.id)).status.type, 'idle');
    }
  });
});

function claudeRecoveryFixture(t, { pgid, pendingTaskIds = ['background-1'], pendingToolUseIds = [] } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-incident-'))), cwd = join(dir, 'project'), stateDir = join(dir, 'state');
  mkdirSync(cwd);
  const config = { ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: cwd }, stateDir, maxConcurrentRuns: 2, maxConcurrentPerAgent: 1 };
  const nativeId = randomUUID(), sessionId = `claude:${nativeId}`, turnId = randomUUID();
  const output = [], logs = [], prompts = [];
  let messageSeq = 0;

  const makeMessenger = store => ({
    send: async (target, text) => { const m = { messageId: 'm-' + ++messageSeq, receiptTarget: store.target(target), kind: 'text', target, text }; output.push(m); return m; },
    card: async (target, card) => { const m = { messageId: 'm-' + ++messageSeq, receiptTarget: store.target(target), kind: 'card', target, card }; output.push(m); return m; },
    updateCard: async (target, messageId, card) => ({ messageId, receiptTarget: store.target(target), card }),
    progress: async () => {}, finish: async () => {}, acknowledge: async () => {},
  });

  const makeQueryFn = () => ({ prompt: inputStream, options }) => {
    let child;
    const it = (async function* () {
      const first = await inputStream.next();
      const text = first.value?.message?.content?.find(part => part.type === 'text')?.text ?? '';
      prompts.push({ sessionId: options.resume ?? options.sessionId, text });
      child = options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', ''], cwd: options.cwd, env: options.env });
      const sid = options.resume ?? options.sessionId;
      yield { type: 'system', subtype: 'init', model: 'claude-fixture', session_id: sid };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: '新任务已处理' }] } };
      yield { type: 'result', subtype: 'success', session_id: sid };
    })();
    it.close = () => { if (child?.pid > 1) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    return it;
  };

  // Seed legacy 47a5561 state: unknown session + unknown run with pendingTaskIds and no exitedStatus/settledStatus.
  const seedStore = new Store(stateDir, config);
  seedStore.select('dm', 'claude');
  seedStore.saveClaude({ id: nativeId, cwd, materialized: 1, state: 'unknown', run_id: turnId, run_status: 'unknown', pid: pgid, error: '执行进程组或工具终态未确认；保留原运行，不要重发。' });
  seedStore.bind('dm', sessionId);
  seedStore.saveContinuityEnableIntent('new-chat', sessionId, { schema: 'darwin-continuity/v1', mode: 'auto', thresholdPercent: 80 });
  const seededRun = seedStore.createRun({
    id: randomUUID(), source: 'chat', backend: 'claude', project: 'p', cwd, access: 'write',
    target: seedStore.target('dm'), sessionId, turnId, state: 'unknown', startedAt: Date.now() - 60000, endedAt: Date.now() - 50000,
    executionGroup: { turnId, processGroupId: pgid, pendingTaskIds, pendingToolUseIds },
  });
  seedStore.close();

  const instances = [];
  const boot = () => {
    const store = new Store(stateDir, config);
    const messenger = makeMessenger(store);
    const runs = new Runs({ store, config, messenger, log: line => logs.push(line) });
    runs.recover();
    const claude = new ClaudeAgent({ config, store, env: { HOME: dir }, queryFn: makeQueryFn(), log: line => logs.push(line) });
    const gateway = new Gateway({ config, agents: [claude], store, messenger, runs, log: line => logs.push(line) });
    const inst = { store, runs, claude, gateway, closed: false, async stop() { if (inst.closed) return; inst.closed = true; gateway.runs.close(); await gateway.close(); store.close(); } };
    instances.push(inst);
    return inst;
  };

  t.after(async () => {
    for (const item of instances) await item.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, cwd, stateDir, config, nativeId, sessionId, turnId, runId: seededRun.id, output, logs, prompts, boot };
}

test('legacy unknown Claude background task blocks automatic unlock, reports exact blocker, recovers via audited local operator, survives restart, and submits only new input', { skip: process.platform === 'win32' }, async t => {
  const deadPgid = await exitedGroup();
  const f = claudeRecoveryFixture(t, { pgid: deadPgid, pendingTaskIds: ['background-1'] });
  // Even if a task output file containing "[killed]" exists on disk, it is never treated as proof.
  writeFileSync(join(f.dir, 'background-1.output'), '\n[killed]\n');

  const first = f.boot();
  assert.equal(first.runs.slots.has(f.runId), true, 'restarted gateway must retain unknown run slot');
  assert.equal((await first.claude.read(f.sessionId)).status.type, 'unknown');
  assert.equal((await first.claude.read(f.sessionId)).status.type, 'unknown');

  // Inbound message arrives via Feishu; rejected before calling model, shows exact blocker and local recovery command.
  first.gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: { message_id: 'om_1704', chat_id: 'dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '17:04 旧消息' }) } });
  await first.gateway.idle();
  assert.equal(f.prompts.length, 0);
  assert.equal(first.store.input('om_1704').phase, 'failed');
  const cardJson = JSON.stringify(f.output.findLast(item => item.kind === 'card').card);
  assert.match(cardJson, new RegExp(f.runId));
  assert.match(cardJson, /background-1/);
  assert.match(cardJson, /ESRCH/);
  assert.match(cardJson, new RegExp(`darwin recover --run ${f.runId}`));

  // Clicking "检查恢复" does NOT auto-unlock solely on ESRCH or "[killed]".
  await first.gateway.management.recoverSession({ type: 'private', chatId: 'dm', target: first.store.target('dm') }, { id: f.sessionId, revision: first.store.sessionMetadata(f.sessionId)?.binding_revision, stop: false });
  assert.equal((await first.claude.read(f.sessionId)).status.type, 'unknown');

  // Concurrent / repeated local-operator recovery calls settle once, idempotently, as interrupted (never completed).
  const [res1, res2] = await Promise.all([
    first.gateway.recoverManagedRun({ runId: f.runId, sessionId: f.sessionId, turnId: f.turnId, actor: 'local-operator', reason: '已在本机确认 osascript 后台脚本结束' }),
    first.gateway.recoverManagedRun({ runId: f.runId, sessionId: f.sessionId, turnId: f.turnId, actor: 'local-operator', reason: '已在本机确认 osascript 后台脚本结束' }),
  ]);
  assert.equal(res1.recovered, true); assert.equal(res1.status, 'interrupted');
  assert.equal(res2.recovered, true); assert.equal(res2.alreadyRecovered, true);
  assert.equal(first.store.binding('dm'), f.sessionId);
  assert.equal(first.store.claudeSession(f.nativeId).materialized, 1);
  assert.equal(first.store.claudeSession(f.nativeId).state, 'idle');
  assert.equal(first.store.claudeSession(f.nativeId).run_status, 'interrupted');
  const settledRun = first.store.runRecord(f.runId);
  assert.equal(settledRun.state, 'interrupted');
  assert.equal(settledRun.executionEnded, true);
  assert.equal(settledRun.recoveryReason, 'operator_acknowledged_unknown');
  assert.deepEqual(settledRun.operatorDisposition.unresolvedTaskIds, ['background-1']);
  assert.equal(settledRun.operatorDisposition.outcome, 'interrupted');
  assert.equal(first.runs.slots.has(f.runId), false);
  assert.ok(f.logs.some(line => line.includes('gateway.run_operator_recovered')));

  // Simulate full gateway restart: session stays unlocked and slots stay empty.
  await first.stop();
  const restarted = f.boot();
  assert.equal(restarted.runs.slots.size, 0);
  assert.equal(restarted.store.binding('dm'), f.sessionId);
  const afterRestart = await restarted.claude.read(f.sessionId);
  assert.equal(afterRestart.status.type, 'idle');
  assert.equal(afterRestart.turns[0].status, 'interrupted');

  // Send ONE new message: submitted once to the original resumed Claude session; old 17:04 message is NEVER replayed.
  restarted.gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: { message_id: 'om_new', chat_id: 'dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '继续下一轮' }) } });
  await restarted.gateway.idle();
  assert.deepEqual(f.prompts, [{ sessionId: f.nativeId, text: '继续下一轮' }]);
  assert.equal(restarted.store.input('om_1704').phase, 'failed');
  // Replaying old recovery after a new turn started must not touch the new turn or new run.
  const replay = await restarted.gateway.recoverManagedRun({ runId: f.runId, actor: 'local-operator', reason: '重复点击' });
  assert.equal(replay.alreadyRecovered, true);
  assert.notEqual(restarted.store.claudeSession(f.nativeId).run_id, f.turnId);
});

test('recoverManagedRun refuses alive process group, EPERM, unauthorized actor, wrong IDs, and concurrent active runs without killing processes', { skip: process.platform === 'win32' }, async t => {
  // Spawn a real live detached process group to verify alive rejection and non-termination.
  const live = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-live.pid, 'SIGKILL'); } catch {} });

  const fAlive = claudeRecoveryFixture(t, { pgid: live.pid });
  const inst = fAlive.boot();
  await assert.rejects(
    inst.gateway.recoverManagedRun({ runId: fAlive.runId, actor: 'local-operator', reason: '误操作' }),
    error => error.code === 'execution_children_unknown' && /仍在运行/.test(error.message),
  );
  // Process must STILL be alive (recovery never sends SIGTERM/SIGKILL).
  assert.doesNotThrow(() => process.kill(-live.pid, 0));
  assert.equal(inst.store.runRecord(fAlive.runId).state, 'unknown');
  assert.equal(inst.runs.slots.has(fAlive.runId), true);

  // EPERM probe must reject.
  const eperm = () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); };
  await assert.rejects(
    inst.gateway.recoverManagedRun({ runId: fAlive.runId, actor: 'local-operator', reason: 'eperm', probe: eperm }),
    error => error.code === 'execution_children_unknown' && /EPERM/.test(error.message),
  );

  // Non-local actor and empty reason must reject.
  const deadPgid = await exitedGroup();
  const f = claudeRecoveryFixture(t, { pgid: deadPgid });
  const g = f.boot();
  await assert.rejects(g.gateway.recoverManagedRun({ runId: f.runId, actor: 'feishu-user', reason: '远程' }), { code: 'forbidden' });
  await assert.rejects(g.gateway.recoverManagedRun({ runId: f.runId, actor: 'local-operator', reason: '   ' }), { code: 'invalid_request' });
  await assert.rejects(g.gateway.recoverManagedRun({ runId: f.runId, sessionId: `claude:${randomUUID()}`, actor: 'local-operator', reason: '错会话' }), { code: 'evidence_mismatch' });
  await assert.rejects(g.gateway.recoverManagedRun({ runId: f.runId, turnId: randomUUID(), actor: 'local-operator', reason: '错轮次' }), { code: 'evidence_mismatch' });

  // Active in-memory run or concurrent submission must reject.
  g.claude.runs.set(f.sessionId, { sessionId: f.sessionId, runId: f.turnId, interrupted: false });
  await assert.rejects(g.gateway.recoverManagedRun({ runId: f.runId, actor: 'local-operator', reason: '活动运行' }), { code: 'recovery_conflict' });
  g.claude.runs.delete(f.sessionId);

  // Another queued/running run on the same session must reject.
  const fExtra = claudeRecoveryFixture(t, { pgid: deadPgid });
  const gExtra = fExtra.boot();
  gExtra.store.createRun({ id: randomUUID(), source: 'chat', backend: 'claude', project: 'p', cwd: fExtra.cwd, access: 'write', target: gExtra.store.target('dm'), sessionId: fExtra.sessionId, state: 'queued', startedAt: Date.now(), endedAt: null });
  await assert.rejects(gExtra.gateway.recoverManagedRun({ runId: fExtra.runId, actor: 'local-operator', reason: '有排队' }), { code: 'recovery_conflict' });
});

test('darwin recover CLI parser and authenticated loopback Workbench API enforce local auth and recover exact run', { skip: process.platform === 'win32' }, async t => {
  const runUuid = randomUUID(), turnUuid = randomUUID();
  assert.deepEqual(parseCli(['recover', '--run', runUuid, '--reason', '已核实', '--turn', turnUuid]), { command: 'recover', runId: runUuid, reason: '已核实', turnId: turnUuid });
  assert.throws(() => parseCli(['recover', '--run', 'not-a-uuid', '--reason', 'ok']), /darwin recover/);
  assert.throws(() => parseCli(['recover', '--run', runUuid]), /darwin recover/);

  const deadPgid = await exitedGroup();
  const f = claudeRecoveryFixture(t, { pgid: deadPgid });
  const inst = f.boot();
  const server = new WorkbenchServer({ gateway: inst.gateway, assets: f.dir, port: 0 });
  const origin = await server.start();
  t.after(async () => { await server.close(); });

  // Unauthenticated request is rejected with 401.
  const unauth = await fetch(`${origin}/api/runs/${f.runId}/recover`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: '未配对' }) });
  assert.equal(unauth.status, 401);

  // Authenticated local client succeeds.
  const result = await recoverRun(f.stateDir, { runId: f.runId, reason: '本机终端已核实' });
  assert.equal(result.recovered, true);
  assert.equal(result.status, 'interrupted');
  assert.equal(inst.store.runRecord(f.runId).executionEnded, true);
});
