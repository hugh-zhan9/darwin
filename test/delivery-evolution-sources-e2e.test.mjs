import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pairedWorkbench } from './fixtures/delivery-evolution-workbench.mjs';
import { findingAcceptanceRef } from '../packages/god-workflow/finding-routing.mjs';
import { hash } from '../packages/god-workflow/store.mjs';
import { attributionRecipient, deliveryRepositoryDigest } from '../src/delivery-evolution-policy.mjs';
import { reviewing } from './fixtures/dark-room-review.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

const original = 'original.mjs';
const unrelated = 'unrelated.mjs';
const bad = 'export const value = ; // PRIVATE_FIXTURE_SOURCE\n';
const good = 'export const value = 1;\n';
const syntaxCheck = path => [realpathSync(process.execPath), '--check', path];
const regression = id => ({ id, requirement: `Fixture assertion ${id}`, expected: { value: 1 } });
const failureSummary = { stage: 'verify', expected: 'check_passed', actual: 'exit:1' };
const acceptance = { reason: 'Fixture acceptance', commands: [{
  runner: original, interpreter: 'node', args: [], environmentFile: 'test.json', scenarios: [regression('original')],
}] };

function configure(f, origin, repair) {
  const target = { targetId: 'app', sourceProject: 'p', project: 'p', type: 'business',
    repositoryDigest: deliveryRepositoryDigest(f.config, 'p', f.repo), repair };
  f.config.deliveryEvolution = { enabled: true, observeProjects: ['p'], targets: [target], attribution: { origin },
    egress: [{ sourceProject: 'p', recipient: attributionRecipient(origin), purpose: 'attribution', fields: Object.keys(failureSummary) }] };
  f.config.configPath = join(f.dir, 'fixture-owner.json');
  const save = () => writeFileSync(f.config.configPath, JSON.stringify(f.config), { mode: 0o600 });
  return { target, save };
}

function writeTestEnvironment(cwd, endpoint) {
  writeFileSync(join(cwd, 'test.json'), JSON.stringify({ environment: 'test', targets: [
    { host: 'fixture', tenant: 'fixture', environment: 'test', job: 'fixture', serviceId: 'app', endpoint },
  ] }));
}

function executor(f) {
  const scratchRoot = join(f.dir, 'scratch'), entry = join(f.dir, 'candidate');
  mkdirSync(scratchRoot, { mode: 0o700 });
  const script = `#!/bin/bash
set -eu
file=${original}
if [[ -f ${unrelated} ]]; then file=${unrelated}; fi
printf '%s' '{"schema":"delivery-candidate/v1","nonce":"'"$2"'","changes":[{"path":"'"$file"'","text":${JSON.stringify(good)}}],"artifacts":[]}'
`;
  writeFileSync(entry, script, { mode: 0o500 });
  return { kind: 'macos-seatbelt/v1', entry, sha256: hash(script), scratchRoot };
}

async function approve(f, d) {
  await f.w.decide(d.id, { expectedRevision: d.revision, approveImplementation: true,
    note: 'Approve the fixture change', requestKey: randomUUID() });
  await f.w.idle();
}

function checkEvidence(f, id, item, check, path) {
  assert.deepEqual({ stage: item.stage, expected: item.expected, actual: item.actual }, failureSummary);
  assert.match(item.evidenceRef, /^ev_[a-f0-9]{64}$/);
  const observation = f.store.deliveryFindings.observation(item.evidenceRef);
  assert.equal(observation.deliveryId, id);
  assert.equal(observation.origin.kind, 'check');
  assert.equal(observation.attemptId, check.origin.attemptId);
  assert.equal(f.store.runRecord(check.origin.runId).attemptId, observation.attemptId);
  assert.equal(check.code, 1);
  assert.deepEqual(check.argv, syntaxCheck(path));
  assert.match(check.stderr, /SyntaxError:/);
}

function classificationRequests(bench, expected) {
  assert.equal(bench.requests.length, expected);
  for (const { headers, body } of bench.requests) {
    assert.deepEqual(Object.keys(headers).sort(), ['connection', 'content-length', 'content-type', 'host']);
    assert.deepEqual(Object.keys(body).sort(), ['instruction', 'observation']);
    assert.deepEqual(body.observation, failureSummary);
  }
}

const repairRuns = f => f.store.runRecords().filter(run => run.purpose === 'delivery-repair');
const wait = (t, fn) => t.waitFor(fn, { interval: 20, timeout: 5000 });

test('ordinary delivery pairs during its first failure and the gateway routes two faults to distinct writers', async t => {
  const f = workbenchFixture(t);
  f.config.maxConcurrentPerAgent = 2; // Both real review axes can reach the scripted backend.
  const bench = await pairedWorkbench(t, f, { holdFirstReply: true });
  const { target, save } = configure(f, bench.origin, true);
  target.executor = executor(f);
  save();
  for (const path of [original, unrelated]) writeFileSync(join(f.repo, path), bad);
  writeTestEnvironment(f.repo, bench.origin);
  f.git(['add', '.']);
  f.git(['commit', '-qm', 'Fixture with two syntax faults']);
  const p = f.w.project('p');
  f.w.saveProject('p', p.revision, { ...p, verificationCommands: [syntaxCheck(original), syntaxCheck(unrelated)] });
  const source = await f.w.prepare('p', '42', 'story');
  const { id } = await f.startModern({ projectId: 'p', objectId: '42', type: 'story', snapshotId: source.snapshotId,
    mappingRevision: source.mappingRevision, requestKey: randomUUID() });
  await f.w.idle();
  await f.finish(id);
  await approve(f, await f.finish(id));
  const ui = bench.page(id);
  await wait(t, () => assert.match(ui.section()?.textContent ?? '', /暂无问题记录/));

  // The owner rules on the actual frozen acceptance scope once Workflow adopts
  // it. This publishes fixture policy only, without injecting evidence or claims.
  function authorizeIndependentFault({ deliveryId }) {
    if (deliveryId !== id) return;
    const row = f.w.row(id);
    if (!row.acceptancePlans?.[0]?.commands.length) return;
    target.separateFindings = [{ acceptanceRef: findingAcceptanceRef(row),
      faultDigest: hash(['node-syntax/v1', unrelated, hash(bad)]), scenarios: [regression('unrelated')] }];
    save();
    f.w.off('changed', authorizeIndependentFault);
  }
  f.w.on('changed', authorizeIndependentFault);
  const finish = f.finish(id, { extra: { acceptance } });
  try {
    await wait(t, () => classificationRequests(bench, 1));
    const { checkEvidence: checks, active } = f.w.row(id);
    assert.equal(active, true);
    const detail = await bench.detail(id);
    assert.equal(detail.stage, 'verify');
    assert.equal(detail.state, 'blocked');
    const items = await bench.findings(id);
    assert.equal(items.length, 1);
    const [first] = items;
    checkEvidence(f, id, first, checks[0][0], original);
    assert.equal(first.findingId, undefined);
    assert.deepEqual(repairRuns(f), []);
    ui.refresh();
    await wait(t, () => assert.match(ui.article(first.evidenceRef), /预期检查通过.*实际退出码 1.*已记录，待判定/));

    bench.reply.resolve();
    await finish;
    const parent = f.w.row(id);
    assert.equal(parent.active, true);
    assert.deepEqual(parent.checkEvidence[0].map(c => [c.argv[2], c.code]), [[original, 0], [unrelated, 1]]);
    assert.notEqual(parent.checkEvidence[0][0].origin.attemptId, checks[0][0].origin.attemptId);
    const rows = await bench.findings(id);
    assert.equal(rows.length, 2);
    const [blocking, separate] = rows;
    assert.deepEqual(blocking, { ...first, findingId: blocking.findingId, owner: 'original_delivery', progress: 'claimed' });
    checkEvidence(f, id, separate, parent.checkEvidence[0][1], unrelated);
    assert.equal(separate.owner, 'independent_repair');
    assert.equal(separate.progress, 'claimed');
    assert.notEqual(blocking.findingId, separate.findingId);
    classificationRequests(bench, 2);

    const [child] = f.w.db.all('delivery').filter(d => d.id !== id);
    assert.equal(f.w.db.all('delivery').length, 2);
    assert.ok(child?.workspaces[0]?.path);
    assert.equal(child.repairRef, f.store.deliveryFindings.finding(separate.findingId).repairRef);
    const originalRepair = f.store.deliveryFindings.finding(blocking.findingId).repairRef;
    assert.deepEqual(Object.keys(parent.businessRepair), [originalRepair]);
    assert.notEqual(originalRepair, child.repairRef);
    assert.equal(child.state, 'needs_decision');
    assert.equal(child.autoRelease.enabled, false);
    assert.deepEqual(repairRuns(f).map(r => r.workflowId), [id]);
    assert.deepEqual(await bench.findings(child.id), []);
    ui.refresh();
    await wait(t, () => {
      assert.match(ui.article(first.evidenceRef), /退出码 1.*责任方原交付.*已认领/);
      assert.match(ui.article(separate.evidenceRef), /退出码 1.*责任方独立修复.*已认领/);
    });

    await approve(f, child);
    assert.deepEqual(repairRuns(f).map(r => [r.workflowId, r.repairRef]).sort(),
      [[id, originalRepair], [child.id, child.repairRef]].sort());
    assert.equal(f.calls.filter(c => c.method === 'create' && c.mode === 'write').length, 1);
    const code = (d, path) => readFileSync(join(d.workspaces[0].path, path), 'utf8');
    assert.deepEqual([code(parent, original), code(parent, unrelated), code(child, original), code(child, unrelated)], [good, bad, bad, good]);
    assert.equal(readFileSync(join(f.repo, original), 'utf8'), bad);
    assert.equal(readFileSync(join(f.repo, unrelated), 'utf8'), bad);
    assert.deepEqual(await bench.findings(id), rows);
  } finally {
    bench.reply.resolve();
    await finish;
  }
});

test('a room exposes the first syntax failure to its paired workbench without authorizing a writer', async t => {
  let bench, repoHead;
  const f = await reviewing(t, { checks: [syntaxCheck(original)], acceptance, checked: false,
    async beforeStart(f) {
      bench = await pairedWorkbench(t, f);
      const { target, save } = configure(f, bench.origin, false);
      target.executor = executor(f);
      save();
      writeFileSync(join(f.repo, original), bad);
      writeTestEnvironment(f.repo, bench.origin);
      f.git(['add', '.']);
      f.git(['commit', '-qm', 'Fixture with an ungranted repair']);
      repoHead = f.git(['rev-parse', 'HEAD']);
      const p = f.w.project('p');
      f.w.saveProject('p', p.revision, { ...p, verificationCommands: [syntaxCheck(original)] });
    },
  });
  const room = f.row(), detail = await bench.detail(f.id);
  assert.equal(detail.executionMode, 'room/v1');
  assert.equal(detail.stage, 'verify');
  assert.equal(room.active, true);
  assert.ok(f.active().some(a => a.purpose === 'coordinate'));
  const unauthorized = await bench.request(bench.findingsPath(f.id));
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).error.code, 'pair_required');
  const items = await bench.findings(f.id);
  assert.equal(items.length, 1);
  const [first] = items;
  checkEvidence(f, f.id, first, room.checkEvidence[0][0], original);
  assert.equal(f.store.deliveryFindings.observation(first.evidenceRef).attemptId, room.roomCheckAttemptId);
  assert.equal(first.owner, 'pending');
  assert.equal(first.progress, 'attributed');
  assert.equal(f.store.deliveryFindings.finding(first.findingId).repairRef, null);
  classificationRequests(bench, 1);

  const ui = bench.page(f.id);
  await wait(t, () => {
    assert.ok(ui.doc.querySelector('[aria-label="小黑屋协作"]'));
    assert.match(ui.article(first.evidenceRef), /预期检查通过.*实际退出码 1.*责任方待确认.*已归因/);
  });
  assert.deepEqual(repairRuns(f), []);
  assert.equal(f.calls.filter(c => c.method === 'create' && c.mode === 'write').length, 1, 'only the original implementation writer');
  assert.equal(f.w.db.all('delivery').length, 1);
  assert.deepEqual(f.w.db.all('release'), []);
  assert.equal(f.git(['rev-parse', 'HEAD']), repoHead);
  assert.equal(f.git(['status', '--porcelain']), '');
  assert.equal(readFileSync(join(room.workspaces[0].path, original), 'utf8'), bad);
  assert.doesNotMatch(JSON.stringify(items) + ui.article(first.evidenceRef), /PRIVATE_FIXTURE_SOURCE|fixture-owner\.json/);
});
