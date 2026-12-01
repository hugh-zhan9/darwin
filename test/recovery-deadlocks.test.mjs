import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { managementFixture } from './fixtures/management.mjs';
import { Store } from '../src/store.mjs';
import { ClaudeAgent } from '../src/agents/claude.ts';
import { AgyAgent } from '../src/agents/agy.mjs';
import { settleExitedExecution } from '../packages/god-core/agent-execution.mjs';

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
