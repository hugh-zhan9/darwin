import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../src/store.mjs';
import { runtimeCompatibility, stateCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';
import { deliveryTargetGrant, deliveryRepositoryDigest, deliveryEgressSummary } from '../src/delivery-evolution-policy.mjs';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { EventEmitter, once } from 'node:events';
import { CodexAgent } from '../src/agents/codex.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Flux } from '../src/flux.mjs';
import { Store as OldStore } from './fixtures/store-schema2.mjs';

const digest = 'a'.repeat(64), other = 'b'.repeat(64);
const fact = { deliveryId: 'd', stage: 'verify', basisDigest: digest, attemptId: 'a',
  origin: { kind: 'check', repoIndex: 0, executionIndex: 1, commandIndex: 0 }, expected: 'check_passed', actual: 'exit:7', observedAt: 100 };
const attribution = { targetId: 'shop', targetProject: 'shop', targetType: 'business', repositoryDigest: digest, faultDigest: digest, observedVersion: '1.0.0', basisDigest: other, acceptanceRef: digest };
function toolFixture(config) {
  const root = config.projects.tools; execFileSync('git', ['init','--quiet',root]);
  return { ...attribution, targetId: 'tool', targetType: 'darwin', targetProject: 'tools', repositoryDigest: deliveryRepositoryDigest(config,'tools',root) };
}
const publication = { remoteId: 'upstream', releaseRef: 'refs/heads/main', channelId: 'fixture', instanceId: 'fixture', bindingDigest: other };
const target = a => ({ sourceProject: 'shop', targetId: a.targetId, project: a.targetProject, type: a.targetType, repositoryDigest: a.repositoryDigest });
const code = value => e => e.code === value;
function fixture(t, { legacy = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-findings-'))), open = [];
  const projects = { shop: join(dir, 'shop'), tools: join(dir, 'tools') };
  for (const path of Object.values(projects)) mkdirSync(path);
  const config = { ownerOpenId: 'owner', projects, deliveryEvolution: { enabled: true, observeProjects: ['shop'] } };
  t.after(() => { for (const s of open) s.close(); rmSync(dir, { recursive: true, force: true }); });
  if (legacy) { const s = new OldStore(dir, config); s.bind('dm', 'legacy-session'); s.close(); }
  const connect = options => { const s = new Store(dir, config, options); open.push(s); return s; };
  const s = connect();
  for (const [id, project] of [['d', 'shop'], ['room', 'shop'], ['other', 'tools']]) s.saveWork('wb_deliveries', { id, project, ...(id === 'room' ? { executionMode: 'room/v1' } : {}) });
  for (const [id, deliveryId] of [['a', 'd'], ['b', 'room'], ['c', 'other']]) s.saveWork('wb_attempts', { id, deliveryId });
  return { s, f: s.deliveryFindings, config, connect, restart: () => { open.pop().close(); return connect(); } };
}

test('first local evidence is durable without dispatch; old sessions and old candidate reader stay separate', t => {
  const { s, f, restart, config } = fixture(t, { legacy: true });
  s.saveEvolution({ id: 'chat', state: 'installed' });
  assert.deepEqual(f.list('d'), { items: [], nextAfterSeq: null });
  assert.deepEqual(f.observe({ ...fact, deliveryId: 'other', attemptId: 'c' }), { status: 'disabled' });
  const first = f.observe(fact);
  assert.equal(first.status, 'created');
  const { eventKey, seq } = first.observation;
  assert.deepEqual(f.list('d'), { items: [{ seq, stage: 'verify', observedAt: 100, expected: fact.expected, actual: fact.actual, evidenceRef: eventKey }], nextAfterSeq: null });
  assert.deepEqual(f.observe(fact), { status: 'duplicate', observation: first.observation });
  assert.throws(() => f.observe({ ...fact, actual: 'exit:8' }), code('idempotency_conflict'));
  config.deliveryEvolution.enabled = false;
  const reopened = restart();
  assert.equal(reopened.binding('dm'), 'legacy-session');
  assert.deepEqual(reopened.evolutionRecords().map(r => [r.id, r.state]), [['chat', 'installed']]);
  assert.deepEqual(reopened.runRecords(), []);
  assert.deepEqual(reopened.deliveryFindings.observation(eventKey), first.observation);
  assert.deepEqual(reopened.deliveryFindings.observe(fact), { status: 'disabled' });
});

test('paging is scoped, ordered, bounded and stable over interleaved deliveries and duplicates', t => {
  const { f } = fixture(t);
  const obs = (n, room = false) => f.observe({ ...fact, ...(room && { deliveryId: 'room', attemptId: 'b' }), origin: { ...fact.origin, commandIndex: n } }).observation;
  assert.throws(() => f.list('missing'), code('delivery_not_found'));
  const first = obs(0); obs(1, true); const middle = obs(2); obs(0); const last = obs(3);
  const p = f.list('d', { limit: 2 }); assert.deepEqual(p.items.map(x => x.seq), [first.seq, middle.seq]); assert.equal(p.nextAfterSeq, middle.seq);
  const next = f.list('d', { afterSeq: p.nextAfterSeq, limit: 1 }); assert.deepEqual(next.items.map(x => x.seq), [last.seq]); assert.equal(next.nextAfterSeq, null);
  assert.equal(f.list('room', { limit: 100 }).items.length, 1);
  for (const params of [{ limit: 0 }, { limit: 101 }, { limit: '2' }, { afterSeq: -1 }, { afterSeq: 1.5 }, { afterSeq: Number.MAX_SAFE_INTEGER + 1 }]) assert.throws(() => f.list('d', params), code('invalid_pagination'));
});

test('only host-scoped bounded identities and summary codes survive; native identity is not plaintext', async t => {
  let gateway;
  t.after(() => gateway?.runs.close());
  const { s, f, config } = fixture(t), secret = 'private-session-fixture', agent = { id: 'codex' };
  gateway = new Gateway({ store: s, config, agents: [agent], messenger: {}, log() {} });
  const flux = new Flux({ bin: process.execPath, env: { HOME: s.dir } });
  t.after(() => flux.close());
  const nativeFact = async (attemptId, turnId) => {
    const backend = agent.id, sessionId = secret, runId = 'run-' + attemptId;
    s.saveWork('wb_attempts', { id: attemptId, deliveryId: 'd', backend, sessionId, turnId, runId }, s.workRecord('wb_attempts', attemptId)?.revision);
    s.createRun({ id: runId, workflowId: 'd', source: 'workflow', attemptId, backend, sessionId, turnId, project: 'shop' });
    await flux.execute(s.dir, { args: ['-e', 'process.exit(7)'] }, sessionId, turnId, 'request', event => agent.toolExecution(sessionId, turnId, event));
    const [item] = s.runRecord(runId).hostToolGroups;
    return { ...fact, attemptId, origin: { kind: 'native', backend, sessionId, turnId, itemId: item.id } };
  };
  const native = await nativeFact('a', 'turn-1');
  const { observation: o } = f.observe(native);
  assert.match(o.eventKey, /^ev_[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(o).includes(secret));
  assert.ok(!s.db.prepare('SELECT data FROM delivery_evo_observations WHERE seq=?').get(o.seq).data.includes(secret));
  for (const patch of [{ expected: secret }, { stage: secret }, { basisDigest: secret }, { attemptId: 'b' }, { artifactId: secret }, { origin: { ...native.origin, turnId: 'X'.repeat(2000) } }, { origin: { kind: 'check', repoIndex: 0 } }]) assert.throws(() => f.observe({ ...native, ...patch }));
  const second = await nativeFact('next', 'turn-2');
  for (const patch of [{ backend: 'pi' }, { sessionId: 'unmanaged' }, { turnId: 'turn-2' }, { itemId: second.origin.itemId }]) {
    assert.throws(() => f.observe({ ...native, origin: { ...native.origin, ...patch } }), code('invalid_delivery_evidence'));
  }
  for (const actual of ['exit:0', 'exit:99', 'assertion_failed']) assert.throws(() => f.observe({ ...second, actual }), code('invalid_delivery_evidence'));
  const shifted = f.observe(second); assert.notEqual(shifted.observation.eventKey, o.eventKey);
  assert.equal(f.list('d').items.length, 2);
});

test('Pi managed bash items belong to the original turn; contradictory room receipts are not proof', async t => {
  const { managedBashOperations } = await import('../src/agents/pi-execution.mjs');
  const { s, f } = fixture(t), backend = 'pi', sessionId = 'pi:room-session', turnId = 'room-turn', runId = 'room-run';
  const attempt = () => s.workRecord('wb_attempts', 'b');
  const save = patch => s.saveWork('wb_attempts', { ...attempt(), ...patch }, attempt().revision);
  save({ backend, sessionId, turnId, runId });
  s.createRun({ id: runId, workflowId: 'room', executionMode: 'room/v1', source: 'workflow', attemptId: 'b', backend, sessionId, turnId, project: 'shop' });
  let item;
  const bash = managedBashOperations(event => {
    item = event;
    const evidence = { turnId, toolGroups: [event], pendingTaskIds: [], pendingToolUseIds: [] };
    save({ executionEvidence: evidence }); s.updateRun(runId, { executionGroup: evidence });
  });
  await bash.exec('exit 7', s.dir, { onData() {} });
  const native = { ...fact, attemptId: 'b', deliveryId: 'room', origin: { kind: 'native', backend, sessionId, turnId, itemId: item.id } };
  const proof = attempt().executionEvidence;
  for (const altered of [{ ...proof, turnId: 'unrelated' }, { ...proof, toolGroups: [{ ...item, exitCode: 3 }] }]) {
    save({ executionEvidence: altered }); assert.throws(() => f.observe(native), code('invalid_delivery_evidence'));
  }
  save({ executionEvidence: proof }); assert.equal(f.observe(native).status, 'created');
});

test('separate review axes use durable host facts, not the summary or callback clock, as identity', t => {
  const { f } = fixture(t), { observedAt: _time, ...base } = fact;
  const review = { ...base, expected: 'review_passed', actual: 'review_returned', origin: { kind: 'review', factId: 'local-review-axis', ordinal: 0 } };
  const a = f.observe(review).observation;
  assert.deepEqual(f.observe(review), { status: 'duplicate', observation: a });
  const b = f.observe({ ...review, origin: { ...review.origin, ordinal: 1 } }).observation;
  assert.notEqual(a.eventKey, b.eventKey);
  assert.throws(() => f.observe({ ...review, basisDigest: other }), code('idempotency_conflict'));
  assert.equal(f.list('d').items.length, 2);
});

test('one finding owner and repair for matching facts; stale writers observe winner, not a second claim', t => {
  const { f, connect, config } = fixture(t), peer = connect().deliveryFindings;
  const a = f.observe(fact).observation, b = f.observe({ ...fact, deliveryId: 'room', attemptId: 'b' }).observation;
  const finding = f.attribute(a.eventKey, attribution).finding, before = peer.attribute(b.eventKey, attribution).finding;
  assert.equal(before.id, finding.id);
  assert.throws(() => f.claim(finding.id, finding.revision, 'original_delivery'), code('permission_denied'));
  assert.equal(f.finding(finding.id).repairRef, null);
  config.deliveryEvolution.targets = [{ ...target(attribution), repair: true }];
  const win = f.claim(finding.id, finding.revision, 'original_delivery'); assert.equal(win.claimed, true);
  const lose = peer.claim(finding.id, before.revision, 'independent_repair'); assert.deepEqual(lose, { claimed: false, finding: win.finding });
  assert.throws(() => f.attribute(a.eventKey, { ...attribution, faultDigest: other }), code('idempotency_conflict'));
  const c = f.observe({ ...fact, origin: { ...fact.origin, executionIndex: 2 } }).observation;
  assert.equal(f.attribute(c.eventKey, { ...attribution, observedVersion: '2.0.0' }).status, 'version_conflict');
  assert.equal(f.list('d').items[1].findingId, undefined);
  assert.equal(peer.list('room').items[0].owner, 'original_delivery');
  assert.throws(() => f.advance(finding.id, before.revision, 'original_delivery', { progress: 'committed', proofDigest: digest }), code('stale_action'));
  assert.throws(() => f.advance(finding.id, win.finding.revision, 'independent_repair', { progress: 'committed', proofDigest: digest }), code('stale_action'));
  assert.throws(() => f.advance(finding.id, win.finding.revision, 'original_delivery', { progress: 'resolved', proofDigest: digest, version: '2.0.0' }));
  const proven = f.advance(finding.id, win.finding.revision, 'original_delivery', { progress: 'verified', proofDigest: digest, version: '2.0.0' });
  f.advance(finding.id, proven.revision, 'original_delivery', { progress: 'resolved', proofDigest: digest, version: '2.0.0' });
  assert.notEqual(f.attribute(c.eventKey, { ...attribution, observedVersion: '2.0.0' }).finding.id, finding.id);
});

test('repointing a delivery cannot lend a different source project its repair grant', t => {
  const { s, f, config } = fixture(t), tool = toolFixture(config), o = f.observe(fact).observation, finding = f.attribute(o.eventKey, tool).finding;
  config.deliveryEvolution.observeProjects.push('tools');
  config.deliveryEvolution.targets = [{ ...target(tool), repositoryRoot: config.projects.tools, sourceProject: 'tools', allowedPaths: ['src'], repair: true }];
  const d = s.workRecord('wb_deliveries', 'd'); s.saveWork('wb_deliveries', { ...d, project: 'tools' }, d.revision);
  assert.throws(() => f.claim(finding.id, 0, 'independent_repair'), code('permission_denied'));
  assert.equal(f.finding(finding.id).repairRef, null);
});

test('caller rollbacks include source facts; a caught inner failure cannot leave a partial finding', t => {
  const { s, f } = fixture(t);
  assert.throws(() => s.atomic(() => { s.saveWork('wb_artifacts', { id: 'rolled', deliveryId: 'd', attemptId: 'a' }); f.observe({ ...fact, artifactId: 'rolled' }); throw Error('abort batch'); }), /abort batch/);
  assert.equal(s.workRecord('wb_artifacts', 'rolled'), undefined); assert.equal(f.list('d').items.length, 0);
  const o = f.observe(fact).observation;
  s.db.exec("CREATE TEMP TRIGGER inject BEFORE UPDATE OF finding_id ON delivery_evo_observations BEGIN SELECT RAISE(ABORT,'fixture link failure'); END");
  s.atomic(() => { s.saveWork('wb_artifacts', { id: 'keep', deliveryId: 'd' }); assert.throws(() => f.attribute(o.eventKey, attribution), /fixture link failure/); });
  assert.equal(s.workRecord('wb_artifacts', 'keep').id, 'keep'); assert.equal(f.list('d').items[0].findingId, undefined);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM delivery_evo_findings').get().n, 0);
});

test('tool block reasons are bounded to the current finding revision and preserve a proved commit', t => {
  const { f, restart, config } = fixture(t, { legacy:true });
  const tool=toolFixture(config),o=f.observe(fact).observation;
  config.deliveryEvolution.targets=[{...target(tool),repositoryRoot:config.projects.tools,allowedPaths:['src'],repair:true}];
  const initial=f.attribute(o.eventKey,tool).finding,claimed=f.claim(initial.id,initial.revision,'independent_repair').finding;
  assert.throws(()=>f.blockTool(claimed.id,claimed.revision,'private detail',digest),code('invalid_delivery_evidence'));
  const blocked=f.blockTool(claimed.id,claimed.revision,'tool_reviewer_unavailable',digest);
  assert.equal(blocked.blockedReason,'tool_reviewer_unavailable');
  const reopened=restart().deliveryFindings,view=()=>reopened.list('d').items[0];
  assert.equal(view().blockedReason,'tool_reviewer_unavailable');assert.equal(view().progress,'blocked');
  const commit='a'.repeat(40),committed=reopened.advance(blocked.id,blocked.revision,blocked.owner,{progress:'committed',proofDigest:digest,version:commit});
  assert.equal(view().blockedReason,undefined);
  assert.throws(()=>reopened.blockTool(blocked.id,blocked.revision,'tool_stage_failed',other),code('stale_action'));
  const after=reopened.blockTool(committed.id,committed.revision,'tool_stage_failed',other);
  assert.equal(after.proofDigest,digest);assert.equal(view().version,commit);assert.equal(view().progress,'committed');
  assert.equal(view().blockedReason,'tool_stage_failed');
});
test('durable intents are never a resend token; unknown, stale and conflicting callbacks preserve identity', t => {
  const { f, restart, config } = fixture(t), o = f.observe(fact).observation;
  const tool = toolFixture(config);
  const grant = { ...target(tool), repositoryRoot: config.projects.tools, allowedPaths: ['src'], repair: true, publications: [publication] };
  config.deliveryEvolution.targets = [grant];
  const init = f.attribute(o.eventKey, tool).finding, finding = f.claim(init.id, init.revision, 'independent_repair').finding;
  const { policyDigest } = deliveryTargetGrant(config, { ...target(tool), action: 'publish', publication });
  const binding = { targetId: 'tool', repositoryDigest: tool.repositoryDigest, remoteId: 'upstream', releaseRef: 'refs/heads/main', expectedOldHead: 'a'.repeat(40), approvedTree: 'b'.repeat(40), channelId: 'fixture', instanceId: 'fixture', channelBindingDigest: other, policyDigest };
  const intent = { repairRef: finding.repairRef, step: 'merge', generation: 1, binding, expectedVersion: '2.0.0' };
  grant.publications = [];
  assert.throws(() => f.intend(intent, finding.revision), code('permission_denied'));
  assert.deepEqual(f.operations(finding.repairRef), []);
  assert.throws(() => f.advance(finding.id, finding.revision, finding.owner, { progress: 'published', proofDigest: digest, version: '2.0.0' }), code('operation_unverified'));
  grant.publications = [publication];
  const artifact = { mergeCommit: 'c'.repeat(40), artifactDigest: digest };
  const publish = { ...intent, step: 'publish', binding: { ...binding, ...artifact } };
  assert.throws(() => f.intend(publish, finding.revision), code('operation_predecessor'));
  const first = f.intend(intent, finding.revision); assert.equal(first.created, true);
  const recovered = restart().deliveryFindings, op = first.operation;
  assert.deepEqual(recovered.intend(intent, finding.revision), { created: false, operation: op });
  assert.throws(() => recovered.intend({ ...intent, binding: { ...binding, instanceId: 'another' } }, finding.revision), code('idempotency_conflict'));
  assert.throws(() => recovered.intend({ ...intent, generation: 2 }, finding.revision), code('operation_unresolved'));
  const evidence = { operationId: op.operationId, bindingDigest: fingerprint(binding), expectedVersion: '2.0.0', state: 'unknown', receiptDigest: other, externalRef: artifact.mergeCommit };
  const unknown = recovered.settle(op.operationId, 0, evidence);
  assert.equal(unknown.state, 'unknown'); assert.deepEqual(recovered.operation(op.operationId), unknown);
  assert.throws(() => recovered.intend({ ...intent, generation: 2 }, finding.revision), code('operation_unresolved'));
  for (const patch of [{ bindingDigest: other }, { expectedVersion: '3.0.0' }, { operationId: 'another' }, { externalRef: '9'.repeat(40) }]) assert.throws(() => recovered.settle(op.operationId, 1, { ...evidence, ...patch }));
  config.deliveryEvolution.enabled = false; // inspection remains available, new execution does not
  const good = { ...evidence, state: 'verified', receiptDigest: digest, externalRef: artifact.mergeCommit };
  assert.throws(() => recovered.settle(op.operationId, 0, good), code('stale_action'));
  const verified = recovered.settle(op.operationId, 1, good);
  assert.deepEqual(recovered.settle(op.operationId, 1, good), verified);
  assert.throws(() => recovered.settle(op.operationId, 2, { ...good, receiptDigest: other }));
  assert.throws(() => recovered.intend({ ...intent, generation: 2 }, finding.revision));
  assert.throws(() => recovered.intend(publish, finding.revision), code('permission_denied'));
  config.deliveryEvolution.enabled = true;
  assert.throws(() => recovered.intend({ ...publish, binding: { ...publish.binding, mergeCommit: 'd'.repeat(40) } }, finding.revision), code('operation_predecessor'));
  const pub = recovered.intend(publish, finding.revision).operation;
  const rejection = { operationId: pub.operationId, bindingDigest: pub.bindingDigest, expectedVersion: pub.expectedVersion, state: 'not_executed', receiptDigest: digest };
  assert.throws(() => recovered.settle(pub.operationId, 0, rejection));
  recovered.settle(pub.operationId, 0, { ...rejection, executorExitDigest: digest, nonSubmissionDigest: other });
  assert.throws(() => recovered.intend({ ...publish, generation: 3 }, finding.revision), code('operation_unresolved'));
  const second = recovered.intend({ ...publish, generation: 2 }, finding.revision);
  assert.equal(second.created, true);
  recovered.settle(second.operation.operationId, 0, { ...rejection, operationId: second.operation.operationId, state: 'verified' });
  assert.equal(recovered.advance(finding.id, finding.revision, finding.owner, { progress: 'published', version: '2.0.0', proofDigest: digest }).progress, 'published');
  assert.equal(recovered.list('d').items[0].version, '2.0.0');
});


const nativeStorage = { nativePublication: true }, localWrite = { deliveryFindings: true };
const nativeResult = { digest, manifestDigest:other, manifest:{artifactDigest:digest,manifestDigest:other},
  proof:digest, archiveBinding:other, sourceEvidence:{ signedMembers:other, independentReceipt:digest } };
function formalStore(t, kind = 'darwin') {
  const { s: legacy, config, connect } = fixture(t), s = connect(nativeStorage), f = s.deliveryFindings;
  const tool = { ...toolFixture(config), targetType: kind };
  config.deliveryEvolution.targets = [{ ...target(tool), repositoryRoot: config.projects.tools, allowedPaths: ['src'], repair: true, publications: [publication] }];
  const claimed = f.attribute(f.observe(fact).observation.eventKey, tool).finding;
  const { repairRef, id: findingId } = f.claim(claimed.id, claimed.revision, 'independent_repair').finding;
  const finding = () => f.finding(findingId), runId = 'tool-' + repairRef, commit = 'c'.repeat(40), tree = 'b'.repeat(40), expectedVersion = '2.0.0';
  const { policyDigest } = deliveryTargetGrant(config, { ...target(tool), action: 'publish', publication });
  const binding = { targetId: tool.targetId, repositoryDigest: tool.repositoryDigest, remoteId: publication.remoteId, releaseRef: publication.releaseRef,
    expectedOldHead:'a'.repeat(40), approvedTree:tree, channelId:publication.channelId, instanceId:publication.instanceId, channelBindingDigest:publication.bindingDigest, policyDigest };
  const intend = (step, options, reserve = () => {}) => s.intendToolPublication({ repairRef, step, generation:1, expectedVersion,
    binding:step === 'merge' ? binding : { ...binding, mergeCommit:commit, artifactDigest:digest } }, finding().revision, reserve, options);
  const settle = (op, state, evidence, options) => s.atomic(() => {
    const receiptDigest = fingerprint([op.operationId, evidence]);
    const settled = f.settle(op.operationId, op.revision, { operationId:op.operationId, bindingDigest:op.bindingDigest, expectedVersion,
      state, receiptDigest, ...(op.step === 'merge' && { externalRef:commit }) });
    s.saveFormalEvidence(op.operationId, evidence, options);
    if (state === 'verified') {
      const live = finding();
      const progress = {merge:'merged',publish:'published',install:'installed',verify:'verified'}[op.step];
      f.advance(live.id, live.revision, live.owner, { progress, proofDigest:receiptDigest, version:expectedVersion });
    }
    return settled;
  }, localWrite);
  const mergeEvidence = { head:commit, tree, approved:true };
  const merge = settle(intend('merge').operation, 'verified', mergeEvidence);
  s.createRun({ id:runId, source:'collaboration', purpose:'delivery-repair', state:'completed', repairRef, minReader:4,
    toolRepair:{ schema:'tool-repair/v1', stage:'ready', repairRef, findingId, rev:1, commit, tree, targetType:kind, targetId:tool.targetId, repositoryDigest:tool.repositoryDigest } });
  return { s, legacy, config, connect, f, runId, finding, repairRef, merge, mergeEvidence, intend, settle };
}
const storedReader = s => JSON.parse(s.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get()?.value ?? '0');
function frozenReader5(s, config) {
  const folder = join(s.dir,'frozen-reader5'), module = join(folder,'runtime-compat.mjs');
  mkdirSync(folder);
  copyFileSync(new URL('./fixtures/delivery-evolution-reader5-runtime.mjs',import.meta.url),module);
  copyFileSync(new URL('../packages/god-core/errors.mjs',import.meta.url),join(folder,'errors.mjs'));
  return error => {
    const run = (script, entry) => {
      const check = () => execFileSync(process.execPath,['--input-type=module','-e',script,pathToFileURL(entry).href,s.dir,JSON.stringify(config)],
        { cwd:folder, stdio:['ignore','pipe','pipe'], encoding:'utf8', timeout:10000 });
      if (error) assert.throws(check,e => e.status === 1 && error.test(e.stderr));
      else assert.doesNotThrow(check);
    };
    run('const m=await import(process.argv[1]);if(m.runtimeCompatibility.readerVersion!==5)throw Error("not reader 5");m.assertStateReadable(process.argv[2]);',module);
    // The exact historical Store is also exercised when running against the
    // frozen source archive; ordinary tests always run its real startup gate.
    const root = process.env.P007_READER5_ROOT;
    if (root) {
      const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
      const store = join(root,'src/store.mjs');
      assert.equal(hash(join(root,'packages/god-core/runtime-compat.mjs')),'05ec2b1e0902d3dcecac27b919219293a3fe3183ad05f470c25acb2dce664b81');
      assert.equal(hash(store),'e2f322d5d97cb461d6e3ff283647d7929a424a3c6dcc09bc808c2cfc60c8f103');
      run('const {Store}=await import(process.argv[1]);new Store(process.argv[2],JSON.parse(process.argv[3])).close();',store);
    }
  };
}

test('reader 6 reserves the native build on its original repair before any publish and atomically fences real reader 5', t => {
  const { s, legacy, config, connect, f, runId, repairRef, merge, mergeEvidence } = formalStore(t);
  const old = frozenReader5(s,config), before = s.runRecord(runId), build = { merge:merge.operationId, intentDigest:digest };
  assert.equal(runtimeCompatibility.readerVersion,7);
  old(); assert.equal(storedReader(s),5);
  const save = (store = s, patch = build, rev = before.toolRepair.rev) => store.saveNativePublicationBuild(repairRef,rev,patch);
  assert.throws(() => save(legacy),code('unsupported_formal_reader'));
  assert.throws(() => save(s,{ ...build, merge:other }),code('formal_publication_changed'));
  assert.throws(() => save(s,build,0),code('formal_publication_changed'));
  assert.throws(() => save(s,{...build,...nativeResult}),code('formal_publication_changed'));
  const patch = {toolRepair:{ ...before.toolRepair, publicationBuild:build }};
  assert.throws(() => legacy.updateRun(runId,patch),code('formal_publication_changed'));
  assert.throws(() => s.updateRun(runId,{...patch,minReader:6}),code('formal_publication_changed'));
  assert.throws(() => s.createRun({...before,...patch,id:'another-run',minReader:6}),code('formal_publication_changed'));
  assert.equal(storedReader(s),5); assert.deepEqual(s.runRecord(runId),before);

  s.db.exec(`CREATE TEMP TRIGGER stop_native_build BEFORE UPDATE ON run_records
    WHEN json_extract(NEW.data,'$.minReader')=6 BEGIN SELECT RAISE(ABORT,'fixture row write failed'); END;`);
  s.atomic(() => {
    assert.throws(() => save(),/fixture row write failed/);
    assert.equal(storedReader(s),5);
    assert.deepEqual(s.runRecord(runId),before);
  },localWrite);
  s.db.exec('DROP TRIGGER stop_native_build');
  assert.throws(() => s.atomic(() => { save(); throw Error('fixture enclosing write failed'); },localWrite),/fixture enclosing write failed/);
  assert.equal(storedReader(s),5); assert.deepEqual(s.runRecord(runId),before);
  old();
  save();
  const adopted = s.runRecord(runId);
  assert.deepEqual(adopted.toolRepair.publicationBuild,build);
  assert.equal(adopted.toolRepair.rev,before.toolRepair.rev+1);
  assert.equal(adopted.minReader,6); assert.equal(storedReader(s),6);
  assert.equal(stateCompatibility(s.dir).minReader,6);
  assert.deepEqual(f.operations(repairRef),[merge]);
  assert.equal(merge.minReader,5);
  assert.deepEqual(s.formalEvidence(merge.operationId),mergeEvidence);
  assert.equal(connect(nativeStorage).runRecord(runId).toolRepair.publicationBuild.merge,merge.operationId);
  const refused = /minReader=6，目标 reader=5/;
  assert.throws(() => connect(),code('unsupported_formal_reader'));
  assert.throws(() => new Store(s.dir,{...config,nativePublication:true}),code('unsupported_formal_reader'));
  old(refused);
  assert.throws(() => save(s,build,adopted.toolRepair.rev),code('formal_publication_changed'));
  for (const change of [{merge:other},{intentDigest:other}]) {
    assert.throws(() => s.updateRun(runId,{toolRepair:{...adopted.toolRepair,publicationBuild:{...build,...change}}}),code('formal_publication_changed'));
  }
  const update = s.db.prepare("UPDATE metadata SET value=? WHERE key='minReader'");
  update.run('5'); old(refused); // The existing run marker alone fences reader 5.
  update.run('6');
});

test('reader 6 reopens existing native formal rows and never projects mixed or unknown receipt versions', t => {
  const { s, config, connect, f, runId, merge, repairRef, intend, settle } = formalStore(t), options = {reader:6};
  const job = s.saveNativePublicationBuild(repairRef,1,{merge:merge.operationId,intentDigest:other});
  s.saveNativePublicationBuildResult(repairRef,job.rev,other,nativeResult);
  settle(intend('publish',options).operation,'verified',{source:'native channel'},options);
  const install = settle(intend('install',options).operation,'unknown',{source:'native instance'},options);
  assert.equal(f.list('d').items[0].installationStatus,'unknown');
  const reopened = connect(nativeStorage), view = () => reopened.deliveryFindings.list('d').items[0];
  assert.deepEqual(reopened.toolPublicationIntents().map(op=>op.minReader),[5,6,6]);
  assert.deepEqual(reopened.formalEvidence(install.operationId),{source:'native instance'});
  assert.equal(view().installationStatus,'unknown');
  const setReader = s.db.prepare('UPDATE delivery_evo_operations SET min_reader=? WHERE id=?');
  setReader.run(5,install.operationId); // Corrupt only this marker, not the old merge or its evidence.
  assert.equal(view().installationStatus,undefined);
  s.db.prepare("UPDATE metadata SET value='5' WHERE key='minReader'").run();
  s.db.prepare("UPDATE run_records SET data=json_set(data,'$.minReader',4) WHERE id=?").run(runId);
  const old = frozenReader5(s,config);
  old(/minReader=6，目标 reader=5/); // The native publish row alone is sufficient.
  setReader.run(7,install.operationId);
  assert.equal(view().installationStatus,undefined);
  assert.throws(() => reopened.deliveryFindings.operations(repairRef),code('unsupported_formal_reader'));
  assert.throws(() => reopened.toolPublicationIntents(),code('unsupported_formal_reader'));
  assert.throws(() => reopened.formalEvidence(install.operationId),code('unsupported_formal_reader'));
  assert.throws(() => reopened.atomic(()=>reopened.saveFormalEvidence(install.operationId,{}, {reader:7})),code('unsupported_formal_reader'));
  assert.throws(() => connect(nativeStorage),/minReader=7，目标 reader=6/);
});

test('native formal writes are explicit, follow the adopted repair and do not reformat old or plugin operations', t => {
  const { s, f, repairRef, merge, intend, settle } = formalStore(t);
  const options = { reader:6 };
  assert.throws(() => intend('publish',options),code('formal_publication_changed'));
  assert.deepEqual(f.operations(repairRef),[merge]);
  const build = { merge:merge.operationId, intentDigest:other };
  const job = s.saveNativePublicationBuild(repairRef,1,build);
  assert.throws(() => intend('publish',options),code('formal_publication_changed'));
  s.saveNativePublicationBuildResult(repairRef,job.rev,other,nativeResult);
  assert.throws(() => intend('publish'),code('formal_publication_changed'));
  assert.throws(() => intend('publish',options,()=>{throw Error('fixture reserve failed');}),/fixture reserve failed/);
  assert.deepEqual(f.operations(repairRef),[merge]);
  const publish = settle(intend('publish',options).operation,'verified',{source:'native channel'},options);
  assert.equal(publish.minReader,6);
  const install = intend('install',options).operation;
  assert.throws(() => settle(install,'unknown',{source:'wrong version'}),code('unsupported_formal_reader'));
  assert.equal(f.operation(install.operationId).state,'intent');
  const saved = settle(install,'unknown',{source:'native instance'},options);
  assert.equal(saved.minReader,6);
  assert.deepEqual(s.formalEvidence(install.operationId),{source:'native instance'});
  assert.equal(f.list('d').items[0].installationStatus,'unknown');
  settle(saved,'verified',{source:'readback of native instance'},options);
  const verify = settle(intend('verify',options).operation,'verified',{source:'native assertion'},options);
  assert.equal(verify.minReader,6);
  assert.equal(f.operation(verify.operationId).state,'verified');
  assert.equal(f.list('d').items[0].progress,'verified');
  assert.equal(intend('merge',options).created,false);
  assert.deepEqual(f.operation(merge.operationId),merge);

  const plugin = formalStore(t,'plugin');
  assert.throws(() => plugin.s.saveNativePublicationBuild(plugin.repairRef,1,{...build,merge:plugin.merge.operationId}),code('formal_publication_changed'));
  assert.throws(() => plugin.intend('publish',options),code('formal_publication_changed'));
  assert.equal(plugin.intend('publish').operation.minReader,5);
  assert.equal(storedReader(plugin.s),5);
});

test('a published native result and all its evidence stay frozen for installation of the original bytes', t => {
  const { s, legacy, connect, f, runId, repairRef, merge, mergeEvidence, intend, settle } = formalStore(t), options = {reader:6};
  const intent = {merge:merge.operationId,intentDigest:other,intent:{recipeDigest:digest,packagingTime:100}};
  assert.throws(() => s.saveNativePublicationBuildResult(repairRef,1,other,nativeResult),code('formal_publication_changed'));
  const job = s.saveNativePublicationBuild(repairRef,1,intent), peer = connect(nativeStorage);
  const replace = (snapshot, publicationBuild) => peer.updateRun(runId,{toolRepair:{...snapshot,rev:snapshot.rev+1,publicationBuild}});
  assert.throws(() => replace(job,{...intent,...nativeResult}),code('formal_publication_changed'));
  assert.throws(() => replace(job,{...intent,intent:{...intent.intent,packagingTime:200}}),code('formal_publication_changed'));
  assert.throws(() => legacy.saveNativePublicationBuildResult(repairRef,job.rev,other,nativeResult),code('unsupported_formal_reader'));
  assert.throws(() => s.saveNativePublicationBuildResult(repairRef,job.rev,digest,nativeResult),code('formal_publication_changed'));
  for (const malformed of [{...nativeResult,merge:merge.operationId},{...nativeResult,manifest:{...nativeResult.manifest,artifactDigest:other}}]) {
    assert.throws(() => s.saveNativePublicationBuildResult(repairRef,job.rev,other,malformed),code('formal_publication_changed'));
  }
  const live = peer.updateRun(runId,{toolRepair:{...job,rev:job.rev+1,publicationSource:'unchanged build'}}).toolRepair;
  assert.throws(() => s.saveNativePublicationBuildResult(repairRef,job.rev,other,nativeResult),code('formal_publication_changed'));
  s.db.exec(`CREATE TEMP TRIGGER stop_native_result BEFORE UPDATE ON run_records
    WHEN json_extract(NEW.data,'$.toolRepair.publicationBuild.digest') IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture result write failed'); END;`);
  s.atomic(() => {
    assert.throws(() => s.saveNativePublicationBuildResult(repairRef,live.rev,other,nativeResult),/fixture result write failed/);
    assert.deepEqual(s.runRecord(runId).toolRepair,live);
  },localWrite);
  s.db.exec('DROP TRIGGER stop_native_result');
  const stored = s.saveNativePublicationBuildResult(repairRef,live.rev,other,nativeResult);
  assert.equal(stored.rev,live.rev+1);
  assert.deepEqual(stored.publicationBuild,{...intent,...nativeResult});
  const resultB = {...nativeResult,digest:other,manifest:{...nativeResult.manifest,artifactDigest:other}};
  for (const revision of [live.rev,stored.rev]) for (const result of [nativeResult,resultB]) {
    assert.throws(() => peer.saveNativePublicationBuildResult(repairRef,revision,other,result),code('formal_publication_changed'));
  }
  const evidence = {source:'native channel', manifest:nativeResult.manifest};
  const publish = settle(intend('publish',options).operation,'verified',evidence,options);
  assert.throws(() => replace(stored,{...stored.publicationBuild,...resultB}),code('formal_publication_changed'));
  assert.throws(() => replace(stored,{...stored.publicationBuild,sourceEvidence:null}),code('formal_publication_changed'));
  assert.throws(() => replace(stored,intent),code('formal_publication_changed'));
  assert.throws(() => peer.updateRun(runId,{toolRepair:live}),code('formal_publication_changed'));
  assert.deepEqual(peer.updateRun(runId,{status:'unchanged build'}).toolRepair,stored);
  assert.deepEqual(f.operation(publish.operationId),publish);
  assert.deepEqual(s.formalEvidence(publish.operationId),evidence);
  const installed = intend('install',options).operation;
  assert.equal(installed.binding.artifactDigest,digest);
  assert.equal(settle(installed,'verified',{source:'installed original'},options).state,'verified');
  assert.deepEqual(s.formalEvidence(merge.operationId),mergeEvidence);
});

test('claim authority follows the selected linked evidence, never the first observer or an unrelated delivery', t => {
  const { f, config, restart } = fixture(t);
  config.deliveryEvolution.observeProjects.push('tools');
  const tool = toolFixture(config);
  const grant = { ...target(tool), repositoryRoot: config.projects.tools, sourceProject: 'tools', allowedPaths: ['src'], repair: true, publications: [publication] };
  config.deliveryEvolution.targets = [grant];
  const a = f.observe(fact).observation;
  const b = f.observe({ ...fact, deliveryId: 'other', attemptId: 'c' }).observation;
  const finding = f.attribute(a.eventKey, tool).finding;
  assert.throws(() => f.claim(finding.id, 0, 'independent_repair', a.eventKey), code('permission_denied'));
  assert.throws(() => f.claim(finding.id, 0, 'independent_repair', b.eventKey));
  assert.equal(f.attribute(b.eventKey, tool).finding.id, finding.id);
  assert.throws(() => f.claim(finding.id, 0, 'independent_repair', a.eventKey), code('permission_denied'));
  const winner = f.claim(finding.id, 0, 'independent_repair', b.eventKey);
  const live = restart().deliveryFindings, frozen = live.finding(finding.id);
  assert.deepEqual(winner, { claimed: true, finding: frozen });
  assert.equal(frozen.claimEventKey, b.eventKey); assert.equal(frozen.claimDeliveryId, 'other'); assert.equal(frozen.claimSourceProject, 'tools');
  assert.equal(frozen.repairPolicyDigest, deliveryTargetGrant(config, { ...target(tool), sourceProject: 'tools', action: 'repair' }).policyDigest);
  assert.deepEqual(live.claim(finding.id, 0, 'independent_repair', a.eventKey), { claimed: false, finding: frozen });
  const binding = { targetId: 'tool', repositoryDigest: tool.repositoryDigest, remoteId: publication.remoteId, releaseRef: publication.releaseRef, expectedOldHead: 'a'.repeat(40), approvedTree: 'b'.repeat(40), channelId: publication.channelId, instanceId: publication.instanceId, channelBindingDigest: other };
  const intent = () => ({ repairRef: frozen.repairRef, step: 'merge', generation: 1, expectedVersion: '2.0.0', binding: { ...binding, policyDigest: deliveryTargetGrant(config, { ...target(tool), sourceProject: grant.sourceProject, action: 'publish', publication }).policyDigest } });
  grant.sourceProject = 'shop';
  assert.throws(() => live.intend(intent(), frozen.revision), code('permission_denied'));
  grant.sourceProject = 'tools'; grant.allowedPaths = ['src/one'];
  assert.throws(() => live.intend(intent(), frozen.revision), code('permission_denied')); // even a fresh publication grant cannot replace the frozen repair scope
  grant.allowedPaths = ['src'];
  assert.equal(live.intend(intent(), frozen.revision).created, true);
});

test('delayed attribution uses the committed resolution boundary, not callback order or the client clock', t => {
  const { f, config } = fixture(t);
  config.deliveryEvolution.targets = [{ ...target(attribution), repair: true }];
  const observe = n => f.observe({ ...fact, origin: { ...fact.origin, commandIndex: n }, observedAt: 100 }).observation;
  const first = observe(0), late = observe(1), changed = observe(2);
  const root = f.attribute(first.eventKey, attribution).finding, win = f.claim(root.id, 0, 'original_delivery').finding;
  const proof = { proofDigest: digest, version: '2.0.0' };
  const checked = f.advance(root.id, win.revision, win.owner, { ...proof, progress: 'verified' });
  const closed = f.advance(root.id, checked.revision, win.owner, { ...proof, progress: 'resolved' });
  const recurrence = f.attribute(changed.eventKey, { ...attribution, observedVersion: '2.0.0' }).finding;
  assert.notEqual(recurrence.id, root.id);
  assert.deepEqual(f.attribute(late.eventKey, attribution), { status: 'linked', finding: closed });
  assert.deepEqual(f.claim(root.id, 0, 'independent_repair', late.eventKey), { claimed: false, finding: closed });
});

test('delivery membership alone cannot splice unrelated attempt, task, or artifact evidence', t => {
  const { s, f } = fixture(t);
  for (const n of [1, 2]) {
    s.saveWork('wb_room_tasks', { id: 'task'+n, deliveryId: 'room' });
    s.saveWork('wb_attempts', { id: 'member'+n, deliveryId: 'room', roomTaskId: 'task'+n });
    s.saveWork('wb_artifacts', { id: 'doc'+n, deliveryId: 'room', attemptId: 'member'+n, roomTaskId: 'task'+n });
  }
  const input = { ...fact, deliveryId: 'room', attemptId: 'member1', taskId: 'task1', artifactId: 'doc1' };
  for (const patch of [{ artifactId: 'doc2' }, { taskId: 'task2' }, { attemptId: 'member2' }, { attemptId: undefined, taskId: 'task2', origin: {kind:'room-task',factId:'local',ordinal:0} }]) {
    assert.throws(() => f.observe({ ...input, ...patch }), code('invalid_delivery_evidence'));
  }
  assert.equal(f.list('room').items.length, 0);
  assert.equal(f.observe(input).status, 'created');
});

for (const rollback of [false, true]) test(`overlapping claims arbitrate on the ${rollback ? 'rollback' : 'commit'} of the first writer`, async t => {
  const { s, f, config } = fixture(t);
  config.deliveryEvolution.targets = [{ ...target(attribution), repair: true }];
  const o = f.observe(fact).observation, finding = f.attribute(o.eventKey, attribution).finding;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const {parentPort,workerData:w}=require('node:worker_threads');
    (async()=>{ const {Store}=await import(w.url), store=new Store(w.dir,w.config);
      try {store.atomic(()=>{ const win=store.deliveryFindings.claim(w.id,0,'original_delivery');
        if(!win.claimed)throw Error('first worker did not acquire'); parentPort.postMessage('uncommitted');
        if(Atomics.wait(w.gate,0,0,4000)==='timed-out')throw Error('contender missing');
        Atomics.wait(w.gate,0,1,200); // hold the transaction across the peer call
        if(w.rollback)throw Error('abort fixture'); });
      } catch(e){if(e.message!=='abort fixture')throw e;} finally {store.close();}
    })().catch(e=>{throw e});`, { eval: true, workerData: { url: import.meta.resolve('../src/store.mjs'), dir: s.dir, config, gate, rollback, id: finding.id } });
  t.after(() => worker.terminate());
  const done = once(worker, 'exit');
  assert.deepEqual(await once(worker, 'message'), ['uncommitted']);
  assert.equal(f.finding(finding.id).owner, 'pending');
  const timeout = () => s.db.prepare('PRAGMA busy_timeout').get().timeout, before = timeout();
  Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
  const claim = () => f.claim(finding.id, 0, 'independent_repair');
  const result = rollback ? s.atomic(claim) : claim();
  assert.equal(result.claimed, rollback);
  assert.equal(result.finding.owner, rollback ? 'independent_repair' : 'original_delivery');
  assert.equal(result.finding.revision, 1);
  assert.deepEqual(result.finding, f.finding(finding.id)); assert.equal(timeout(), before);
  assert.deepEqual(await done, [0]);
});

test('a writer held past the arbitration budget does not leak an owner or change the legacy timeout', t => {
  const { s, f, config, connect } = fixture(t), peer = connect();
  config.deliveryEvolution.targets = [{ ...target(attribution), repair: true }];
  const initial = f.attribute(f.observe(fact).observation.eventKey, attribution).finding;
  peer.db.exec('PRAGMA busy_timeout=17');
  s.atomic(() => {
    assert.ok(f.claim(initial.id, 0, 'original_delivery').claimed);
    assert.throws(() => peer.deliveryFindings.claim(initial.id, 0, 'independent_repair'), code('delivery_write_busy'));
    assert.deepEqual(peer.deliveryFindings.finding(initial.id), initial);
    assert.deepEqual(peer.deliveryFindings.observe({ ...fact, deliveryId: 'other', attemptId: 'c' }), { status: 'disabled' });
    assert.equal(peer.db.prepare('PRAGMA busy_timeout').get().timeout, 17);
  });
  assert.equal(peer.deliveryFindings.finding(initial.id).owner, 'original_delivery');
});

test('two HTTP discrepancies remain distinguishable on the delivery page and in only the granted egress fields', t => {
  const { f, config, s } = fixture(t), route = { recipient: 'fixture', purpose: 'attribution' };
  config.deliveryEvolution.egress = [{ sourceProject: 'shop', ...route, fields: ['expected', 'actual'] }];
  const status = value => ({ kind: 'http_status', value });
  for (const [i, value] of [200, 404].entries()) {
    const input = { ...fact, expected: status(204), actual: status(value), origin: { ...fact.origin, commandIndex: i } };
    for (const bad of [status(99), status(600), status('200'), { ...status(200), detail: '/private/log' }]) assert.throws(() => f.observe({ ...input, actual: bad }), code('invalid_delivery_evidence'));
    const o = f.observe(input).observation, row = f.list('d').items[i];
    assert.deepEqual(row.expected, input.expected); assert.deepEqual(row.actual, input.actual);
    assert.deepEqual(deliveryEgressSummary(config, route, o), { expected: status(204), actual: status(value) });
    assert.ok(!s.db.prepare('SELECT data FROM delivery_evo_observations WHERE seq=?').get(o.seq).data.includes('/private'));
    assert.equal(f.observe({ ...input, actual: { value, kind: 'http_status' } }).status, 'duplicate');
  }
});


test('host reads a real Codex command without a process group and binds its receipt to exactly one workflow item', async t => {
  const { s, f, config, restart } = fixture(t), sessionId = 'codex-workflow', turnId = 'turn-1', runId = 'run-a';
  const attempt = s.workRecord('wb_attempts', 'a');
  s.saveWork('wb_attempts', { ...attempt, backend: 'codex', sessionId, turnId, runId }, attempt.revision);
  s.createRun({ id: runId, source: 'workflow', project: 'shop', workflowId: 'd', attemptId: 'a', backend: 'codex', sessionId, turnId });
  const rpc = new EventEmitter(), calls = [], commands = [{ type: 'commandExecution', status: 'completed', id: 'failure', exitCode: 7, cwd: config.projects.shop, aggregatedOutput: 'private original log' }];
  rpc.request = async (method, args) => {
    assert.equal(s.db.isTransaction, false); assert.equal(args.threadId, sessionId); calls.push(method);
    if (method === 'thread/read') return { thread: { id: sessionId, source: 'appServer', cwd: config.projects.shop } };
    assert.equal(method, 'thread/items/list'); assert.equal(args.turnId, turnId);
    return { data: commands.map(item => ({ item })) };
  };
  const agent = new CodexAgent({ rpc, config }), input = { ...fact, origin: { kind: 'native', backend: 'codex', sessionId, turnId, itemId: 'failure' } };
  const read = itemId => f.readCodexCommand(agent, { deliveryId: 'd', attemptId: 'a', itemId });
  await assert.rejects(s.atomic(() => read('failure')), code('invalid_delivery_evidence'));
  await assert.rejects(f.readCodexCommand(agent, { deliveryId:'room', attemptId:'a', itemId:'failure' }), code('invalid_delivery_evidence'));
  await assert.rejects(f.readCodexCommand({ id:'codex', executionItems: () => commands }, { deliveryId:'d', attemptId:'a', itemId:'failure' }), code('invalid_delivery_evidence'));
  const failure = await read('failure');
  assert.throws(() => f.observe({ ...input, origin: { ...input.origin, itemId: 'unverified-item' } }, failure), code('invalid_delivery_evidence'));
  const recorded = s.atomic(() => f.observe(input, failure)); assert.equal(recorded.status, 'created');
  commands.push({ ...commands[0], id: 'success', exitCode: 0 });
  const success = await read('success'), next = { ...input, origin: { ...input.origin, itemId: 'success' } };
  for (const proof of [failure, { ...success }, commands[1]]) assert.throws(() => f.observe({ ...next, actual: 'exit:0' }, proof), code('invalid_delivery_evidence'));
  assert.throws(() => f.observe(next, success), code('invalid_delivery_evidence'));
  assert.equal(success.exitCode, 0); // a subsequent pass is not a new discrepancy
  assert.deepEqual(f.list('d').items.map(item => item.actual), ['exit:7']);
  assert.deepEqual(calls, ['thread/read','thread/items/list','thread/read','thread/items/list']);
  for (const {data} of s.db.prepare('SELECT data FROM delivery_evo_observations').all()) for (const privateField of ['private original log', config.projects.shop, sessionId, turnId]) assert.ok(!data.includes(privateField));
  const reopened = restart().deliveryFindings;
  for (const witness of [undefined,failure]) assert.deepEqual(reopened.observe(input,witness),{status:'duplicate',observation:recorded.observation});
  assert.throws(() => reopened.observe({...input,actual:'exit:22'}),code('idempotency_conflict'));
  assert.throws(() => reopened.observe({...input,origin:{...input.origin,itemId:'never-seen'}}),code('invalid_delivery_evidence'));
  assert.equal(reopened.list('d').items.length,1);assert.equal(calls.length,4);
});

for (const inferredFirst of [false, true]) test(`review artifact ownership normalizes the same evidence (${inferredFirst ? 'inferred' : 'explicit'} first)`, t => {
  const { s, f } = fixture(t);
  s.saveWork('wb_artifacts', { id: 'review-doc', deliveryId: 'd', attemptId: 'a', stage: 'review-axis' });
  const explicit = { ...fact, artifactId: 'review-doc', origin: { kind: 'review', factId: 'review-doc', ordinal: 0 }, expected: 'review_passed', actual: 'review_returned' };
  const { attemptId, ...inferred } = explicit;
  const first = f.observe(inferredFirst ? inferred : explicit);
  assert.deepEqual(f.observe(inferredFirst ? explicit : inferred), { status: 'duplicate', observation: first.observation });
  assert.equal(first.observation.attemptId, 'a');
  assert.throws(() => f.observe({ ...inferred, basisDigest: other }), code('idempotency_conflict'));
  assert.equal(f.list('d').items.length, 1);
});

for (const rollback of [false,true]) test(`outer composable Store.atomic reserves before caller reads and holds through ${rollback?'rollback':'commit'}`, async t => {
  const { s, f, config } = fixture(t), gate = new Int32Array(new SharedArrayBuffer(16));
  config.deliveryEvolution.targets = [{ ...target(attribution), repair: true }];
  const initial = f.attribute(f.observe(fact).observation.eventKey, attribution).finding;
  const worker = new Worker(`const {workerData:w,parentPort:p}=require('node:worker_threads');(async()=>{
    const {Store}=await import(w.url),s=new Store(w.dir,w.config),f=s.deliveryFindings,g=w.gate;
    p.postMessage('ready');try {
      if(Atomics.wait(g,0,0,4000)==='timed-out')throw Error('missing first reader');
      Atomics.store(g,1,1);Atomics.notify(g,1);
      const result=s.atomic(()=>{const before=f.finding(w.id);const claim=f.claim(w.id,before.revision,'independent_repair');
        Atomics.store(g,2,1);Atomics.notify(g,2);Atomics.wait(g,3,0,4000);return {before,claim};
      },{deliveryFindings:true});p.postMessage(result);
    }catch(e){p.postMessage({error:e.message});}finally{s.close();}})();`, {eval:true, workerData:{ url:import.meta.resolve('../src/store.mjs'), dir:s.dir, config, gate, id:initial.id }});
  t.after(() => worker.terminate()); assert.deepEqual(await once(worker, 'message'), ['ready']);
  const response = once(worker,'message'); let first;
  s.db.exec('PRAGMA busy_timeout=29');
  try {
    s.atomic(() => {
      const before = f.finding(initial.id); assert.deepEqual(before, initial);
      Atomics.store(gate,0,1); Atomics.notify(gate,0);
      assert.notEqual(Atomics.wait(gate,1,0,4000),'timed-out');
      Atomics.wait(gate,2,0,180); // A deferred writer could claim while this transaction only held a read lock.
      first = f.claim(initial.id,before.revision,'original_delivery'); assert.ok(first.claimed);
      if(rollback)throw Error('abort first');
    }, { deliveryFindings: true });
  } catch(e) { if(!rollback||e.message!=='abort first')throw e; }
  finally { Atomics.store(gate,3,1); Atomics.notify(gate,3); }
  assert.equal(s.db.prepare('PRAGMA busy_timeout').get().timeout, 29);
  const [peer] = await response; assert.ok(!peer.error, peer.error);
  assert.deepEqual(peer.before,rollback ? initial : first.finding); assert.equal(peer.claim.claimed,rollback);
  assert.deepEqual(f.finding(initial.id),peer.claim.finding); assert.equal(peer.claim.finding.revision,1);
});


test('asking for an outer reservation inside an unmarked Store.atomic never runs the marked callback', t => {
  const { s, f } = fixture(t); let entered = false;
  s.atomic(() => {
    f.list('d');
    assert.throws(() => s.atomic(() => { entered = true; }, { deliveryFindings: true }), code('delivery_write_boundary_required'));
    assert.equal(f.observe(fact).status, 'created'); // same-transaction host capture still works
  });
  assert.equal(entered, false);
  assert.equal(s.atomic(() => s.atomic(() => f.list('d').items.length, { deliveryFindings: true }), { deliveryFindings: true }), 1);
});


function toolAction(t, kind) {
  const {s,f,config}=fixture(t), tool=toolFixture(config);
  const grant={...target(tool),repositoryRoot:config.projects.tools,allowedPaths:['src'],repair:true,publications:[publication]};
  config.deliveryEvolution.targets=[grant];
  const o=f.observe(fact).observation, finding=f.attribute(o.eventKey,tool).finding;
  const owner='independent_repair', claim={kind:'claim',findingId:finding.id,revision:finding.revision,owner,evidenceKey:o.eventKey};
  if(kind==='claim')return {s,f,config,grant,action:claim};
  const win=f.claim(claim.findingId,claim.revision,owner,o.eventKey).finding;
  const {policyDigest}=deliveryTargetGrant(config,{...target(tool),action:'publish',publication});
  const binding={targetId:tool.targetId,repositoryDigest:tool.repositoryDigest,remoteId:publication.remoteId,releaseRef:publication.releaseRef,expectedOldHead:'a'.repeat(40),approvedTree:'b'.repeat(40),channelId:publication.channelId,instanceId:publication.instanceId,channelBindingDigest:publication.bindingDigest,policyDigest};
  return {s,f,config,grant,action:{kind:'intent',intent:{repairRef:win.repairRef,step:'merge',generation:1,binding,expectedVersion:'2.0.0'},revision:win.revision}};
}

for(const kind of ['claim','intent']) for(const composed of [false,true]) test(`delayed ${kind} repository probe leaves the writer free (${composed?'composed':'standalone'})`,async t=>{
  const {s,f,config,action}=toolAction(t,kind), gate=new Int32Array(new SharedArrayBuffer(4));
  const worker=new Worker(`const {workerData:w,parentPort:p}=require('node:worker_threads');(async()=>{
    const cp=require('node:child_process'), real=cp.execFileSync;let s,total=0,inWriter=0;
    cp.execFileSync=function(bin,args,...rest){if(s && bin==='git'){
      if(s.db.isTransaction)inWriter++;if(++total===1){p.postMessage('probing');if(Atomics.wait(w.gate,0,0,5000)==='timed-out')throw Error('peer failed to resume');}
    }return real.call(this,bin,args,...rest);};require('node:module').syncBuiltinESMExports();
    const {Store}=await import(w.url);s=new Store(w.dir,w.config);const f=s.deliveryFindings,a=w.action;
    const write=()=>a.kind==='claim'?f.claim(a.findingId,a.revision,a.owner,a.evidenceKey):f.intend(a.intent,a.revision);
    try{const result=w.composed?s.atomic(write,{deliveryFindings:true,prepareFindingWrite:a}):write();p.postMessage({ok:result.claimed??result.created,total,inWriter});}catch(e){p.postMessage({error:e.code??e.message});}finally{s.close();}
  })();`,{eval:true,workerData:{dir:s.dir,url:import.meta.resolve('../src/store.mjs'),config,action,composed,gate}});
  t.after(()=>worker.terminate());assert.deepEqual(await once(worker,'message'),['probing']);const reply=once(worker,'message');
  try {assert.equal(f.observe({...fact,origin:{...fact.origin,commandIndex:99}}).status,'created');}
  finally {Atomics.store(gate,0,1);Atomics.notify(gate,0);}
  const [r]=await reply;assert.ok(r.ok,JSON.stringify(r));assert.ok(r.total>0);assert.equal(r.inWriter,0);
});


for (const kind of ['claim','intent']) test(`${kind} consumes only its prepared operation and live source grant; duplicate is never send permission`, t => {
  const {s,f,grant,action:a} = toolAction(t,kind);
  const write = (operation=a) => kind==='claim'
    ? f.claim(operation.findingId,operation.revision,operation.owner,operation.evidenceKey)
    : f.intend(operation.intent,operation.revision);
  assert.throws(()=>s.atomic(()=>write(),{deliveryFindings:true}),code('delivery_grant_preparation_required'));
  const options = {deliveryFindings:true,prepareFindingWrite:a};
  assert.throws(()=>s.atomic(()=>assert.fail('preparation was dropped'),{prepareFindingWrite:a}),code('delivery_write_boundary_required'));
  assert.throws(()=>s.atomic(()=>s.atomic(()=>assert.fail('nested probe'),options),{deliveryFindings:true}),code('delivery_write_boundary_required'));
  s.atomic(()=>{
    grant.repair=false;
    assert.throws(()=>write(),code('permission_denied'));
  },options);
  grant.repair=true;
  s.atomic(()=>{
    grant.allowedPaths=['src/narrow'];
    assert.throws(()=>write(),code('permission_denied'));
  },options);
  grant.allowedPaths=['src'];
  if(kind==='intent'){
    s.atomic(()=>{grant.publications=[];assert.throws(()=>write(),code('permission_denied'));},options);
    grant.publications=[publication];
  }
  const ok=s.atomic(()=>{
    const different=kind==='claim'?{...a,owner:'original_delivery'}:{...a,intent:{...a.intent,generation:2}};
    assert.throws(()=>write(different),code('delivery_grant_preparation_required'));
    return write();
  },options);
  assert.equal(ok.claimed??ok.created,true);
  grant.repair=false;grant.publications=[];
  const duplicate=s.atomic(()=>write(),{deliveryFindings:true});
  assert.equal(duplicate.claimed??duplicate.created,false);
});


for (const kind of ['claim','intent']) test(`prepared ${kind} refuses another repository at the same path before recording a write`, t => {
  const {s,f,config,grant,action:a} = toolAction(t,kind), root=grant.repositoryRoot;
  const replacement=join(s.dir,'replacement'), original=join(s.dir,'original');
  execFileSync('git',['init','--quiet',replacement]);
  const write=()=>kind==='claim'?f.claim(a.findingId,a.revision,a.owner,a.evidenceKey):f.intend(a.intent,a.revision);
  const options={deliveryFindings:true,prepareFindingWrite:a};
  s.atomic(()=>{
    renameSync(root,original);renameSync(replacement,root);
    assert.throws(write,code('permission_denied'));
  },options);
  assert.notEqual(deliveryRepositoryDigest(config,'tools',root),grant.repositoryDigest);
  if (kind === 'claim') {
    const finding = f.finding(a.findingId);
    assert.equal(finding.claimEventKey, null);
    assert.equal(finding.repairRef, null);
  } else assert.deepEqual(f.operations(a.intent.repairRef), []);
  renameSync(root,replacement);renameSync(original,root);
  const result=s.atomic(()=>{
    writeFileSync(join(root,'.git','HEAD'),'ref: refs/heads/same-repository\n');
    return write();
  },options);
  assert.equal(result.claimed??result.created,true);
});
