import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { reviewing } from './fixtures/dark-room-review.mjs';
import { preparePublicationFixture } from './fixtures/delivery-evolution-publication.mjs';
import { fixtureGit, git } from './fixtures/delivery-evolution-git.mjs';
import { localPluginInstance } from './fixtures/delivery-evolution-runtime.mjs';
import { pairedWorkbench } from './fixtures/delivery-evolution-workbench.mjs';
import { loadConfig } from '../src/config.mjs';
import { DeliveryGitPublication } from '../src/delivery-evolution-git.mjs';
import { githubInstanceScope } from '../src/delivery-evolution-policy.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';
import { releaseObservation } from '../src/evolution-release.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';

const checks = [[realpathSync(process.execPath), '--check', 'helper.cjs']];
const summary = { stage: 'verify', expected: 'check_passed', actual: 'exit:1' };
const wait = (t, fn) => t.waitFor(fn, { interval: 20, timeout: 8000 });
const example = fileURLToPath(new URL('../examples/delivery-evolution-config.mjs', import.meta.url));
const exampleOutput = (...args) => execFileSync(process.execPath, [example, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const draft = (...args) => JSON.parse(exampleOutput(...args));
function jsonInput(dir, name, value) {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return path;
}

test('an authorized room finding repairs, pushes and verifies the running instance on the paired page', { timeout: 30000 }, async t => {
  const instance = await localPluginInstance(t);
  const requests = [];
  let bench, fixture, bare, execute, oldRuntime;
  const room = await reviewing(t, { checks, checked: false, async beforeStart(f) {
    f.config.maxConcurrentRuns = 2;
    f.config.maxConcurrentPerAgent = 2;
    bench = await pairedWorkbench(t, f, { suggestion: 'tool' });
    fixture = preparePublicationFixture(f, 'plugin', 'ok', { github: true, runtimeOrigin: instance.origin });
    const path = f.config.configPath, ownerFile = readFileSync(path, 'utf8');
    const { deliveryEvolution: safe, attributionScope } = draft('target', path,
      jsonInput(f.dir, 'target', { ...fixture.target, attributionOrigin: bench.origin }));
    assert.equal(safe.enabled, false);
    assert.deepEqual(safe.egress, []);
    assert.deepEqual(safe.formalPublications, []);
    assert.equal(safe.targets[0].repair, false);
    assert.deepEqual(safe.targets[0].publications, []);
    assert.equal(safe.targets[0].repositoryDigest, fixture.target.repositoryDigest);
    const { formalPublication, publicationScope } = draft('push', jsonInput(f.dir, 'binding', fixture.binding));
    assert.deepEqual(formalPublication, fixture.binding);
    assert.deepEqual(publicationScope, fixture.target.publications[0]);
    assert.equal(readFileSync(path, 'utf8'), ownerFile);
    const policy = f.config.deliveryEvolution;
    policy.attribution = safe.attribution;
    policy.egress = [attributionScope];
    fixture.saveConfig();
    bare = join(f.dir, 'publication.git');
    git(f.dir, 'init', '--quiet', '--bare', bare);
    git(bare, 'fetch', f.repo, `${fixture.base}:${fixture.releaseRef}`);
    execute = fixtureGit(fixture.binding.remote, bare, requests);
    f.gateway.evolution.publication.git = new DeliveryGitPublication(f.config, execute);
    writeFileSync(fixture.destination, fixture.old, { mode: 0o755 });
    oldRuntime = await instance.start({ ...fixture, bare }, fixture.base);
    const project = f.w.project('p');
    f.w.saveProject('p', project.revision, { ...project, verificationCommands: checks });
  } });

  const { id, store } = room;
  const [first] = await bench.findings(id);
  assert.equal((await bench.detail(id)).executionMode, 'room/v1');
  assert.equal(room.row().stage, 'verify');
  assert.equal(room.row().active, true);
  assert.deepEqual(room.row().checkEvidence[0].map(check => [check.argv, check.code]), [[checks[0], 1]]);
  assert.equal(bench.requests.length, 1);
  const [{ headers, body }] = bench.requests;
  assert.deepEqual(Object.keys(headers).sort(), ['connection', 'content-length', 'content-type', 'host']);
  assert.deepEqual(Object.keys(body).sort(), ['instruction', 'observation']);
  assert.deepEqual(body.observation, summary);
  const attribution = store.runRecords().filter(run => run.purpose === 'delivery-attribution');
  assert.deepEqual(attribution.map(run => [run.evidenceKey, run.attributionReceipt?.hint, run.attributionOutcome]),
    [[first.evidenceRef, 'tool', 'claimed']]);
  const observation = store.deliveryFindings.observation(first.evidenceRef);
  assert.equal(observation.attemptId, room.row().roomCheckAttemptId);
  assert.equal(first.owner, 'independent_repair');

  const { repairRef: ref } = store.deliveryFindings.finding(first.findingId);
  const operations = () => store.deliveryFindings.operations(ref);
  const handoff = room.gateway.evolution.tools.handoff(ref);
  assert.ok(handoff, JSON.stringify(room.gateway.evolution.tools.job(ref)));
  assert.equal(first.progress, 'committed');
  const phases = new Map(store.runRecords().filter(run => run.repairRef === ref)
    .map(run => [run.id, [run.deliveryExecution.phase, run.state]]));
  assert.deepEqual(phases, new Map([
    [`tool-${ref}`, ['repair', 'completed']],
    [handoff.verify.runId, ['verify', 'completed']],
    [handoff.review.runId, ['review', 'completed']],
    [handoff.cleanVerify.runId, ['verify', 'completed']],
  ]));
  assert.equal(handoff.review.verdict, 'pass');
  assert.equal(handoff.review.reviewer, fixture.target.reviewer.sha256);
  assert.notEqual(handoff.review.reviewer, fixture.target.executor.sha256);
  assert.equal(handoff.cleanVerify.commit, handoff.commit);
  assert.equal(handoff.regression.evidenceKey, first.evidenceRef);
  assert.equal(handoff.regression.code, 0);
  assert.match(handoff.ref, /^refs\/heads\/darwin-delivery-repair\//);
  assert.equal(git(room.repo, 'rev-parse', handoff.ref), handoff.commit);
  assert.equal(git(room.repo, 'rev-parse', `${handoff.commit}^`), fixture.base);
  assert.equal(git(room.repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', handoff.commit), fixture.file);
  assert.equal(git(room.repo, 'rev-parse', 'HEAD'), fixture.base);
  assert.equal(git(bare, 'rev-parse', fixture.releaseRef), fixture.base);
  assert.deepEqual(requests, []);
  assert.deepEqual(operations(), []);
  assert.throws(() => exampleOutput('receipt', room.config.configPath, first.findingId), error =>
    error.status === 1 && /未找到可用于授权的已核实/.test(error.stderr));

  const ui = bench.page(id);
  await wait(t, () => assert.match(ui.article(first.evidenceRef), /实际退出码 1.*责任方独立修复.*已提交/));
  // Call the same scheduler tick used by the gateway timer, with a private Git
  // transport. There is no build or instance authorization at this point.
  await room.gateway.evolution.tick();
  const [push] = operations();
  assert.deepEqual(operations().map(op => [op.step, op.state]), [['push', 'verified']]);
  assert.equal(push.receipt.externalRef, handoff.commit);
  assert.deepEqual(requests.filter(argv => argv.includes('ls-remote')).map(argv => argv.at(-1)), [fixture.releaseRef, fixture.releaseRef]);
  assert.equal(requests.filter(argv => argv.includes('push')).length, 1);
  assert.equal(git(bare, 'show-ref'), `${handoff.commit} ${fixture.releaseRef}`);
  assert.equal(git(bare, 'rev-parse', `${handoff.commit}^{tree}`), handoff.tree);
  await room.gateway.evolution.tick();
  assert.deepEqual(operations(), [push]);
  assert.equal(room.gateway.evolution.tools.job(ref).publicationBuild, undefined);
  assert.deepEqual(fixture.callsLog(), []);
  assert.deepEqual(await instance.health(), oldRuntime);
  assert.equal(oldRuntime.commit, fixture.base);
  assert.equal(oldRuntime.value, null);
  ui.refresh();
  await wait(t, () => assert.match(ui.article(first.evidenceRef), new RegExp(`已核实进度已推送.*${handoff.commit}.*指定实例实例未验证`)));
  assert.doesNotMatch(ui.article(first.evidenceRef), /已解决/);

  // The scripted coordinator has consumed the failed check and can wait for
  // the independently owned repair without occupying a run slot.
  const coordinator = room.active().find(a => a.purpose === 'coordinate');
  assert.ok(coordinator);
  await room.finish(coordinator, room.plan([]));
  assert.equal(room.active().length, 0);
  const next = structuredClone(room.config);
  const binding = next.deliveryEvolution.formalPublications[0];
  const provider = join(room.dir, 'provider.mjs');
  const builderEntry = join(room.dir, 'instance-builder');
  const builderSource = readFileSync(fixture.target.executor.entry, 'utf8') + '# Independently registered for this installation\n';
  writeFileSync(builderEntry, builderSource, { mode: 0o500 });
  const input = { instanceId: 'local-instance-fixture', version: 'v1.2.3', buildInputs: [fixture.file],
    instance: { entry: provider, sha256: fingerprint(readFileSync(provider)),
      destination: fixture.destination, assertionPath: fixture.file },
    builder: { ...fixture.target.executor, entry: builderEntry, sha256: fingerprint(builderSource) } };
  const ownerFile = readFileSync(next.configPath, 'utf8');
  const evidence = { pushOperationId: push.operationId, commit: handoff.commit, receiptDigest: push.receipt.receiptDigest };
  assert.deepEqual(draft('receipt', next.configPath, first.findingId), { ...evidence, remote: binding.remote,
    releaseRef: binding.releaseRef, targetId: binding.targetId, sourceProject: binding.sourceProject,
    pushBindingDigest: push.binding.githubBindingDigest });
  const { deployment, publicationScope } = draft('instance', next.configPath, first.findingId,
    jsonInput(room.dir, 'deployment', input));
  assert.deepEqual(deployment, { ...input, ...evidence });
  assert.deepEqual(publicationScope, githubInstanceScope(binding, deployment, fingerprint(deployment)));
  assert.equal(readFileSync(next.configPath, 'utf8'), ownerFile);
  assert.deepEqual(operations(), [push]);
  assert.deepEqual(fixture.callsLog(), []);
  binding.deployment = deployment;
  next.deliveryEvolution.targets[0].publications = [publicationScope];
  fixture.saveConfig(next);
  const config = loadConfig(next.configPath, {}, false);
  const peerStore = new Store(config.stateDir, config);
  const peer = new Gateway({ config, store: peerStore, agents: [], messenger: {}, log() {} });
  peer.evolution.publication.git = new DeliveryGitPublication(config, execute);
  try {
    await peer.evolution.tick();
    const [, install] = operations();
    assert.equal(install?.step, 'install');
    assert.equal(install.binding.pushReceiptDigest, push.receipt.receiptDigest);
    await wait(t, () => {
      const worker = releaseObservation(config, install.operationId);
      assert.equal(worker.alive, false);
      assert.equal(worker.receipt?.state, 'installed', JSON.stringify(worker.receipt));
    });
    await peer.evolution.tick();
    const [, installed, verify] = operations();
    assert.deepEqual(operations().map(op => [op.step, op.state]), [['push', 'verified'], ['install', 'verified'], ['verify', 'verified']]);
    assert.deepEqual(operations()[0], push);
    assert.equal(requests.filter(argv => argv.includes('push')).length, 1);
    assert.deepEqual(fixture.callsLog(), ['install', 'verify']);
    const live = await instance.health();
    assert.notEqual(live.pid, oldRuntime.pid);
    assert.equal(live.commit, handoff.commit);
    assert.equal(live.sha256, handoff.regression.sha256);
    assert.equal(live.value, 1);
    assert.deepEqual(instance.assertions, [{ commit: handoff.commit, path: fixture.destination, code: 0 }]);
    const proof = store.formalEvidence(verify.operationId);
    assert.equal(proof.facts.installationId, installed.operationId);
    assert.equal(proof.facts.activationId, `fixture-runtime-${live.pid}`);
    assert.equal(proof.facts.faultDigest, handoff.regression.faultDigest);
    assert.equal(proof.facts.mergeCommit, handoff.commit);
    assert.equal(proof.passed, true);
    const [resolved] = await bench.findings(id);
    assert.equal(resolved.evidenceRef, first.evidenceRef);
    assert.equal(resolved.findingId, first.findingId);
    assert.equal(resolved.githubPush, handoff.commit);
    assert.equal(resolved.installationStatus, 'verified');
    assert.equal(resolved.progress, 'resolved');
    ui.refresh();
    await wait(t, () => assert.match(ui.article(first.evidenceRef), /已核实进度已解决.*原故障已验证/));
  } finally {
    peer.runs.close();
    await peer.close();
    await peer.idle();
    peerStore.close();
  }
});
