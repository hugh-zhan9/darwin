import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFixture } from './fixtures/dark-room-write.mjs';

const coordinator = f => f.active().find(a => a.purpose === 'coordinate');
function failureInput(f, taskId = 'write-one') {
  const a = coordinator(f);
  const text = f.calls.filter(c => c.method === 'start' && c.id === a.sessionId).at(-1).input[0].text;
  return JSON.parse(text.split('\n').at(-1)).taskFailures.find(row => row.taskId === taskId);
}
const retry = failure => ({ type: 'request_retry', taskId: failure.taskId, failureEvidenceIds: failure.failureEvidenceIds, reason: 'repair current failure', repairInstructions: 'preserve partial work and fix report' });

test('current retry input supersedes old conflict evidence after a repair report fails', async t => {
  const f = await writeFixture(t);
  await f.finish(coordinator(f), f.plan([f.writeTask(), f.writeTask('write-two', { memberId: 'developer-two' })]));
  for (const a of [...f.active()].filter(a => a.mode === 'write')) {
    writeFileSync(join(a.cwd, 'main.txt'), a.memberId);
    await f.finish(a, f.writeResult(a));
  }
  if (coordinator(f).maxSeq < f.r.messages(f.id).at(-1).seq) await f.finish(coordinator(f), f.plan([]));
  await f.finish(coordinator(f), f.plan([f.request()]));
  const first = failureInput(f), conflict = f.w.db.get('roomIntegration', first.failureEvidenceIds[0]);
  assert.equal(first.failure.type, 'integration_conflict');
  await f.finish(coordinator(f), f.plan([retry(first)]));
  const a = f.active().find(a => a.roomTaskId === 'write-one');
  writeFileSync(join(a.cwd, 'main.txt'), 'VALUABLE_PARTIAL_REPAIR');
  await f.finish(a, 'invalid repair report');
  const current = failureInput(f);
  assert.ok(!conflict.candidateIds.some(id => f.w.db.get('artifact', id).attemptId === a.id));
  assert.deepEqual(current.failureEvidenceIds, [a.id]);
  assert.equal(current.failure.type, 'invalid_protocol');
  await f.finish(coordinator(f), f.plan([retry(current)]));
  const next = f.active().find(a => a.roomTaskId === 'write-one');
  assert.ok(next?.turnId);
  assert.equal(next.sessionId, a.sessionId);
  assert.equal(readFileSync(join(next.cwd, 'main.txt'), 'utf8'), 'VALUABLE_PARTIAL_REPAIR');
});

test('current retry input blocks a sibling unresolved baseline sharing repository claims', async t => {
  const f = await writeFixture(t), prepare = f.r.workspaces.prepare.bind(f.r.workspaces), recover = f.r.workspaces.recoverIntent.bind(f.r.workspaces);
  f.r.workspaces.prepare = (d, a) => {
    if (a.roomTaskId === 'write-one') throw Error('known failure before member preparation');
    return prepare(d, a);
  };
  f.r.workspaces.recoverIntent = (id, ...args) => {
    const intent = f.w.db.get('roomIntegration', id);
    if (intent?.kind === 'member_baseline' && intent.memberId === 'developer-two') throw Error('original sibling baseline unknown');
    return recover(id, ...args);
  };
  await f.finish(coordinator(f), f.plan([f.writeTask(), f.writeTask('write-two', { memberId: 'developer-two' })]));
  f.r.workspaces.prepare = prepare;
  f.r.workspaces.recoverIntent = recover;
  const intent = f.w.db.all('roomIntegration').find(i => i.kind === 'member_baseline' && i.state === 'unknown');
  assert.ok(intent.claims.every(c => f.w.db.ownership.valid(c.resource_key, 'release', intent.id, c.generation)));
  const failure = failureInput(f);
  assert.equal(failure.latestAttempt.knownEnded, true);
  assert.equal(failure.retryable, false);
  assert.equal(failure.blocked.code, 'operation_unsettled');
  assert.equal(failure.blocked.intentId, intent.id);
  assert.deepEqual(failure.failureEvidenceIds, []);
  assert.equal(failure.group.attempts, 0);
  assert.equal(failure.group.noProgress, 0);
});

for (const mode of ['retained-workspace', 'independent-repository']) test('sibling unknown baseline permits retry with ' + mode, async t => {
  const f = await writeFixture(t, mode === 'independent-repository' ? { directoryRoot: true, setup: f => {
    const other = join(f.dir, 'other'); mkdirSync(other); execFileSync('git', ['clone', '--quiet', f.repo, other]);
    f.r.update(f.id, { repositories: [f.repo, other] });
  } } : {});
  const prepare = f.r.workspaces.prepare.bind(f.r.workspaces), recover = f.r.workspaces.recoverIntent.bind(f.r.workspaces);
  if (mode === 'independent-repository') f.r.workspaces.prepare = (d, a) => {
    if (a.roomTaskId === 'write-one') throw Error('known failure before preparation');
    return prepare(d, a);
  };
  f.r.workspaces.recoverIntent = (id, ...args) => {
    const intent = f.w.db.get('roomIntegration', id);
    if (intent?.kind === 'member_baseline' && intent.memberId === 'developer-two') throw Error('unknown sibling baseline');
    return recover(id, ...args);
  };
  await f.finish(coordinator(f), f.plan([f.writeTask(), f.writeTask('write-two', { memberId: 'developer-two', repoIndex: mode === 'independent-repository' ? 1 : 0 })]));
  f.r.workspaces.prepare = prepare; f.r.workspaces.recoverIntent = recover;
  if (mode === 'retained-workspace') {
    const writer = f.active().find(a => a.roomTaskId === 'write-one');
    writeFileSync(join(writer.cwd, 'main.txt'), 'retained partial work');
    await f.finish(writer, 'invalid original report');
  }
  if (coordinator(f).maxSeq < f.r.messages(f.id).at(-1).seq) await f.finish(coordinator(f), f.plan([]));
  const failure = failureInput(f);
  assert.equal(failure.retryable, true);
  await f.finish(coordinator(f), f.plan([retry(failure)]));
  const next = f.active().find(a => a.roomTaskId === 'write-one');
  assert.ok(next?.turnId);
  if (mode === 'retained-workspace') assert.equal(readFileSync(join(next.cwd, 'main.txt'), 'utf8'), 'retained partial work');
  assert.equal(f.w.db.all('roomIntegration').filter(i => i.state === 'unknown').length, 1);
});
