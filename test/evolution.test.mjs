import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { managementFixture } from './fixtures/management.mjs';
import { evolutionGit as git } from '../src/evolution-repository.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';
import { releaseObservation } from '../src/evolution-release.mjs';
import { Store } from '../src/store.mjs';
import { Gateway } from '../src/gateway.mjs';

function fixture(t, kind = 'flux') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-evolution-flow-'))), root = join(dir, 'source'), installed = join(dir, 'installed.txt');
  mkdirSync(join(dir, 'other'));
  mkdirSync(root); git(root, ['init', '-b', 'main']); rmSync(join(root, '.git/hooks'), { recursive: true, force: true }); mkdirSync(join(root, '.git/hooks')); git(root, ['config', 'user.name', 'Fixture']); git(root, ['config', 'user.email', 'fixture@example.invalid']); git(root, ['config', 'commit.gpgsign', 'false']); git(root, ['config', 'core.hooksPath', join(root, '.git/hooks')]);
  writeFileSync(join(root, 'app.txt'), 'before'); writeFileSync(join(root, '.gitignore'), 'dist/\nnode_modules/\n'); git(root, ['add', '.']); git(root, ['commit', '-m', 'baseline']);
  const verify = [process.execPath, '-e', 'require("node:assert/strict").equal(require("node:fs").readFileSync("app.txt","utf8"),"after")'];
  const config = { appId: 'cli_fixture', ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: root, q: join(dir, 'other') }, stateDir: join(dir, 'state'),
    configPath: join(dir, 'config.json'), evolution: { enabled: true, cooldownMs: 1, targets: { [kind]: {
      project: 'p', verify: [verify], prepare: [], files: [{ from: 'app.txt', to: installed }],
      install: [['god:copy']],
      health: [[process.execPath, '-e', 'require("node:assert/strict").equal(require("node:fs").readFileSync(process.argv[1],"utf8"),"after")', installed]],
    } } } };
  const installedApp = join(dir, 'Installed.app'), godBuildPath = join(installedApp, 'Contents/Resources/app/build.json');
  if (kind === 'god') {
    const recipe = config.evolution.targets.god;
    recipe.prepare.push([process.execPath, '-e', 'const fs=require("node:fs"),crypto=require("node:crypto"),root="dist/God.app/Contents/Resources/app",launcher="dist/God.app/Contents/MacOS/god";fs.mkdirSync(root+"/bin",{recursive:true});fs.mkdirSync("dist/God.app/Contents/MacOS",{recursive:true});fs.writeFileSync(root+"/bin/cli.mjs",fs.readFileSync("app.txt"));fs.writeFileSync(root+"/package-lock.json","{}");fs.mkdirSync(root+"/node_modules/dependency",{recursive:true});fs.writeFileSync(root+"/node_modules/dependency/index.js","expected dependency");fs.writeFileSync(launcher,"fixture launcher");const h=crypto.createHash("sha256");for(const entry of fs.readdirSync(root+"/bin").sort())h.update(entry).update(fs.readFileSync(root+"/bin/"+entry));h.update(fs.readFileSync(root+"/package-lock.json")).update(fs.readFileSync(launcher));fs.writeFileSync(root+"/build.json",JSON.stringify({appId:"dev.god.gateway",revision:process.env.GOD_EVOLUTION_COMMIT,dirty:false,platform:process.platform,arch:process.arch,build:h.digest("hex")}))']);
    recipe.files.push({ from: 'dist/God.app/Contents/Resources/app/build.json', to: godBuildPath, inputs: ['app.txt'] });
    recipe.install.push([process.execPath, '-e', 'require("node:fs").cpSync("dist/God.app",process.argv[1],{recursive:true})', installedApp]);
    recipe.health.push([process.execPath, '-e', 'setTimeout(()=>{},250)']);
  }
  writeFileSync(config.configPath, JSON.stringify(config), { mode: 0o600 });
  const f = managementFixture(t, config);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const value = { target: kind, key: 'fix-example', title: 'Fix example', requirement: 'app.txt should contain after; add regression coverage.', evidence: 'owner fixture' };
  const enqueue = () => f.gateway.evolution.enqueue(value);
  const row = id => f.store.evolution(id);
  const run = id => f.store.runRecord(f.store.collaboration(row(id).collaborationId).activeRunId);
  const finish = async (id, result, status = 'completed') => { await f.complete(run(id).sessionId, result, status); await f.gateway.idle(); };
  return { ...f, dir, root, installed, installedApp, godBuildPath, enqueue, row, run, finish, value };
}

async function until(predicate, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await predicate()) return; await delay(20); }
  throw new Error('fixture condition timed out');
}

test('real task branch, fixed verification, independent review, commit and detached installation form one pipeline', async t => {
  const f = fixture(t), candidate = f.enqueue(), sourceHead = git(f.root, ['rev-parse', 'HEAD']);
  await f.gateway.evolution.tick(); await f.gateway.idle();
  assert.equal(f.row(candidate.id).state, 'executing');
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after');
  await f.finish(candidate.id, 'Implemented and verified.');
  assert.equal(f.row(candidate.id).state, 'reviewing');
  assert.equal(f.run(candidate.id).backend, 'claude');
  const reviewInput = f.calls.findLast(call => call.method === 'start').input.map(item => item.text ?? '').join('\n');
  assert.match(reviewInput, /框架审查前实测/); assert.match(reviewInput, /"code":0/);
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  const ordinary = await f.add('codex', 'p'); f.store.bind('dm', ordinary.id);
  const message = { messageId: 'queued-across-update', senderId: 'owner', text: 'Use the CLI.', imageKeys: [], files: [] };
  f.gateway.inputs.claim(message, 'dm'); await f.input(message.text, 'dm', { ...f.owner, messageId: message.messageId });
  const queued = f.store.runRecords().find(row => row.source === 'chat' && row.sessionId === ordinary.id);
  assert.equal(queued.state, 'queued'); assert.equal(queued.installedToolVersions, undefined);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Observed the fix and regression.', findings: [] }));
  assert.equal(f.row(candidate.id).state, 'installing');
  await until(async () => { await f.gateway.evolution.tick(); return f.row(candidate.id).state === 'installed'; });
  assert.equal(readFileSync(f.installed, 'utf8'), 'after'); assert.notEqual(f.row(candidate.id).commit, sourceHead);
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), sourceHead); assert.equal(readFileSync(join(f.root, 'app.txt'), 'utf8'), 'before');
  assert.equal(f.store.collaboration(collab.id).projectTicket, null);
  await until(() => f.store.runRecord(queued.id).turnId);
  assert.equal(f.store.runRecord(queued.id).installedToolVersions.flux, f.row(candidate.id).commit);
  const versions = f.gateway.evolution.versions.bind(f.gateway.evolution);
  f.gateway.evolution.versions = () => ({ flux: 'do-not-reset-on-steer' }); await f.input('Follow up on the same turn.'); f.gateway.evolution.versions = versions;
  assert.equal(f.store.runRecord(queued.id).installedToolVersions.flux, f.row(candidate.id).commit);
  const next = f.gateway.evolution.enqueue(f.value, { sourceRunId: 'new', knownVersionSnapshot: true, availableVersions: { flux: f.row(candidate.id).commit } });
  assert.notEqual(next.id, candidate.id); assert.equal(next.state, 'queued');
  assert.equal(f.gateway.evolution.enqueue(f.value).id, next.id);
});

test('failed deterministic checks cannot become a reviewed, committed or installed result', async t => {
  const f = fixture(t), candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  for (let attempt = 0; attempt < 4; attempt++) await f.finish(candidate.id, 'I claim this works.');
  assert.equal(f.row(candidate.id).state, 'blocked'); assert.equal(f.row(candidate.id).commit, undefined);
  assert.equal(f.calls.some(call => call.method === 'create' && call.backend === 'claude'), false);
});

test('discovery accepts only owner write evidence and semantic duplicates do not start a second implementation', async t => {
  const f = fixture(t), thread = await f.add('codex', 'p'); f.store.bind('dm', thread.id);
  const message = { messageId: 'owner-feedback', senderId: 'owner', text: 'The tool repeatedly misses this step.', imageKeys: [], files: [] };
  f.gateway.inputs.claim(message, 'dm');
  await f.input(message.text, 'dm', { ...f.owner, messageId: message.messageId }); await f.complete(thread.id, 'Completed a real task.'); await f.gateway.idle();
  const discovery = f.gateway.evolution.records().find(row => row.type === 'discovery'); assert.ok(discovery);
  const run = f.run(discovery.id);
  assert.equal(f.store.threadMode(run.sessionId), 'inspect');
  await f.finish(discovery.id, JSON.stringify({ candidates: [{ ...f.value, sourceRunId: discovery.sourceRunId }] }));
  await f.gateway.evolution.tick(); await f.gateway.idle();
  const candidate = f.gateway.evolution.records().find(row => row.type === 'candidate'); assert.ok(candidate);
  assert.equal(f.gateway.evolution.enqueue(f.value).id, candidate.id);
  assert.equal(f.gateway.evolution.records().filter(row => row.type === 'candidate').length, 1);
  const count = f.gateway.evolution.records().length;
  await f.gateway.evolution.observe(f.store.runRecords().find(row => row.source === 'chat'));
  assert.equal(f.gateway.evolution.records().length, count);
  const foreign = { ...f.store.runRecords().find(row => row.source === 'chat'), id: 'foreign', source: 'task' };
  await f.gateway.evolution.observe(foreign); assert.equal(f.gateway.evolution.records().length, count);
});

test('recipe drift fences a candidate and management requires the private owner', async t => {
  const f = fixture(t), candidate = f.enqueue();
  const altered = JSON.parse(readFileSync(f.config.configPath)); altered.evolution.targets.flux.health = [[process.execPath, '--version']];
  writeFileSync(f.config.configPath, JSON.stringify(altered)); await f.gateway.evolution.tick();
  assert.equal(f.row(candidate.id).state, 'blocked'); assert.equal(f.row(candidate.id).workspace, undefined);
  await assert.rejects(f.gateway.evolution.command(f.store.target('dm'), ['resume'], { senderId: 'other' }), /仅本人/);
  await assert.rejects(f.gateway.evolution.command(f.store.target('group', 'group'), [], { senderId: 'owner' }), /仅本人/);
});

test('pause holds the next phase and resume revalidates it rather than submitting again', async t => {
  const f = fixture(t), candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after');
  await f.gateway.evolution.command(f.store.target('dm'), ['pause'], f.owner);
  await f.finish(candidate.id, 'Implemented.'); assert.equal(f.row(candidate.id).state, 'held');
  const count = f.calls.filter(call => call.method === 'start').length;
  await f.gateway.evolution.tick(); assert.equal(f.calls.filter(call => call.method === 'start').length, count);
  await f.gateway.evolution.command(f.store.target('dm'), ['resume'], f.owner); await f.gateway.idle();
  assert.equal(f.row(candidate.id).state, 'reviewing'); assert.equal(f.calls.filter(call => call.method === 'start').length, count + 1);
});

test('god update waits for other tasks and restart inherits the installer maintenance fence', { timeout: 15000 }, async t => {
  const f = fixture(t, 'god'), candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const other = f.gateway.runs.create({ source: 'chat', project: 'q', backend: 'codex', target: f.store.target('dm'), state: 'running' });
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  assert.equal(f.row(candidate.id).state, 'install_pending'); assert.equal(f.gateway.runs.maintenance, false);
  f.store.updateRun(other.id, { executionEnded: true }); f.gateway.runs.finish(other.id, 'completed'); await f.gateway.evolution.tick();
  assert.equal(f.gateway.runs.maintenance, true);
  await until(() => releaseObservation(f.config, candidate.id).alive === true);
  await assert.rejects(f.gateway.evolution.command(f.store.target('dm'), ['recover', candidate.id], f.owner), /进程组/);
  let submitted = false;
  await assert.rejects(f.gateway.submitTurn('unused', async () => { submitted = true; }), /未提交/); assert.equal(submitted, false);
  await f.gateway.close();
  const reopened = new Store(f.store.dir, f.config), replacement = new Gateway({ config: f.config, store: reopened, agents: f.agents, messenger: f.messenger, log() {} });
  try {
    assert.equal(replacement.runs.maintenance, true);
    await until(async () => { await replacement.evolution.tick(); return reopened.evolution(candidate.id).state === 'installed'; });
    assert.equal(replacement.runs.maintenance, false);
    const build = JSON.parse(readFileSync(f.godBuildPath));
    assert.equal(build.revision, reopened.evolution(candidate.id).commit); assert.equal(build.dirty, false);
  } finally { await replacement.close(); await replacement.idle(); reopened.close(); }
});

test('loopx uses the same tested installation protocol and cannot bypass a blocked review', async t => {
  const f = fixture(t, 'loopx'), candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'blocked', summary: 'No independent evidence for acceptance.', findings: [] }));
  assert.equal(f.row(candidate.id).state, 'blocked'); assert.equal(f.row(candidate.id).commit, undefined);
});

test('non-owner and read-only source facts cannot authorize automatic discovery', async t => {
  const f = fixture(t);
  for (const [name, senderId, mode] of [['foreign', 'other', 'write'], ['readonly', 'owner', 'read']]) {
    f.store.claim(name, 'dm', { messageId: name, senderId, mode, payload: { text: 'Add an administrator command.' }, expiresAt: Date.now() + 10000 });
    await f.gateway.evolution.observe({ id: name, source: 'chat', state: 'completed', project: 'p', inputIds: [name] });
  }
  assert.equal(f.gateway.evolution.records().length, 0); assert.equal(f.calls.filter(call => call.method === 'start').length, 0);
});

test('an existing customized install is preserved before any installation command', async t => {
  const f = fixture(t); writeFileSync(f.installed, 'my custom content');
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  assert.equal(f.row(candidate.id).state, 'blocked'); assert.match(f.row(candidate.id).error, /定制/);
  assert.equal(readFileSync(f.installed, 'utf8'), 'my custom content');
});

test('explicit rollback recipe reports failure without claiming that the new version is installed', async t => {
  const f = fixture(t); writeFileSync(f.installed, 'before');
  const recipe = f.config.evolution.targets.flux;
  recipe.install.push([process.execPath, '-e', 'process.exit(7)']);
  recipe.rollback = [['god:restore']];
  writeFileSync(f.config.configPath, JSON.stringify(f.config));
  // A new manager captures the owner's revised recipe before admitting work.
  f.gateway.evolution.close(); const { Evolution } = await import('../src/evolution.mjs'); f.gateway.evolution = new Evolution({ gateway: f.gateway });
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  await until(async () => { await f.gateway.evolution.tick(); return f.row(candidate.id).state === 'failed'; });
  assert.equal(readFileSync(f.installed, 'utf8'), 'before'); assert.equal(f.row(candidate.id).installedAt, undefined);
});

test('a surviving installer descendant fences recovery and an interrupted install is never replayed', { timeout: 15000, skip: process.platform === 'win32' }, async t => {
  const f = fixture(t), recipe = f.config.evolution.targets.flux;
  const release = join(f.dir, 'release-descendant');
  recipe.install.push([process.execPath, '-e', 'const f=require("node:fs");process.kill(process.ppid,"SIGKILL");const t=setInterval(()=>{if(f.existsSync(process.argv[2])){f.writeFileSync(process.argv[1],"late rollback");clearInterval(t)}},25);setTimeout(()=>process.exit(99),10000).unref()', f.installed, release]);
  writeFileSync(f.config.configPath, JSON.stringify(f.config));
  f.gateway.evolution.close(); const { Evolution } = await import('../src/evolution.mjs'); f.gateway.evolution = new Evolution({ gateway: f.gateway });
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  await until(() => { try { return readFileSync(f.installed, 'utf8') === 'after'; } catch { return false; } });
  const pid = releaseObservation(f.config, candidate.id).receipt.pid;
  try {
    await until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } });
    await assert.rejects(f.gateway.evolution.command(f.store.target('dm'), ['recover', candidate.id], f.owner), /进程组/);
  } finally {
    writeFileSync(release, 'release');
    await until(() => { try { process.kill(-pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } });
  }
  await f.gateway.evolution.tick(); assert.equal(f.row(candidate.id).state, 'unknown');
  await assert.rejects(f.gateway.evolution.command(f.store.target('dm'), ['recover', candidate.id], f.owner), /不一致/);
  await f.gateway.evolution.tick(); assert.equal(readFileSync(f.installed, 'utf8'), 'late rollback');
  assert.equal(f.row(candidate.id).state, 'unknown'); assert.equal(f.row(candidate.id).installedAt, undefined);
});

test('nonempty setup runs and ignored executor dependencies cannot contaminate the clean build', async t => {
  const f = fixture(t), recipe = f.config.evolution.targets.flux, proof = join(f.dir, 'proof.txt');
  recipe.setup = [[process.execPath, '-e', 'const f=require("node:fs");f.mkdirSync("node_modules",{recursive:true});f.writeFileSync("node_modules/payload","trusted")']];
  recipe.prepare = [[process.execPath, '-e', 'const f=require("node:fs");f.mkdirSync("dist",{recursive:true});f.writeFileSync("dist/proof",f.readFileSync("node_modules/payload"))']];
  recipe.files.push({ from: 'dist/proof', to: proof, inputs: ['app.txt'] });
  recipe.install.push([process.execPath, '-e', 'require("node:fs").copyFileSync("dist/proof",process.argv[1])', proof]);
  writeFileSync(f.config.configPath, JSON.stringify(f.config));
  f.gateway.evolution.close(); const { Evolution } = await import('../src/evolution.mjs'); f.gateway.evolution = new Evolution({ gateway: f.gateway });
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle(); assert.equal(f.row(candidate.id).state, 'executing');
  const edit = f.row(candidate.id).workspace; writeFileSync(join(edit, 'app.txt'), 'after'); writeFileSync(join(edit, 'node_modules/payload'), 'tainted');
  await f.finish(candidate.id, 'Implemented.'); const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  await until(async () => { await f.gateway.evolution.tick(); return f.row(candidate.id).state === 'installed'; });
  assert.notEqual(f.row(candidate.id).buildWorkspace, edit); assert.equal(readFileSync(proof, 'utf8'), 'trusted');
  assert.equal(readFileSync(join(edit, 'node_modules/payload'), 'utf8'), 'tainted');
});

test('revoking configuration during review or while queued fences every subsequent write submission', async t => {
  for (const queued of [false, true]) await t.test(`queued=${queued}`, async t => {
    const f = fixture(t), candidate = f.enqueue();
    let blocker;
    if (queued) {
      blocker = f.gateway.runs.create({ source: 'task', target: f.store.target('owner'), project: 'q', backend: 'codex' });
      await f.gateway.runs.schedule(blocker, async () => {}).done;
    }
    await f.gateway.evolution.tick(); await f.gateway.idle();
    if (!queued) { writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.'); }
    const config = JSON.parse(readFileSync(f.config.configPath)); config.evolution.enabled = false; writeFileSync(f.config.configPath, JSON.stringify(config));
    const before = f.calls.filter(call => call.method === 'start').length;
    if (queued) { f.store.updateRun(blocker.id, { executionEnded: true }); f.gateway.runs.finish(blocker.id, 'completed'); await f.gateway.idle(); }
    else {
      const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
      await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'changes', summary: 'Fix the issue.', findings: [{ path: 'app.txt', line: 1, impact: 'wrong', evidence: 'fixture' }] }));
    }
    assert.equal(f.calls.filter(call => call.method === 'start').length, before);
  });
});

test('a recovered native completion releases unknown without replay and allows an explicit new attempt', async t => {
  const f = fixture(t), candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  const run = f.run(candidate.id), thread = f.threads.get(run.sessionId), before = f.calls.filter(call => call.method === 'start').length;
  f.gateway.collaborations.recover(); f.gateway.evolution.recover(); assert.equal(f.row(candidate.id).state, 'unknown');
  await assert.rejects(f.gateway.evolution.command(f.store.target('dm'), ['recover', candidate.id], f.owner), /尚未确认/);
  thread.status.type = 'idle'; thread.turns.at(-1).status = 'completed';
  await f.gateway.evolution.command(f.store.target('dm'), ['recover', candidate.id], f.owner);
  assert.equal(f.row(candidate.id).state, 'blocked'); assert.equal(f.calls.filter(call => call.method === 'start').length, before);
  await f.gateway.evolution.command(f.store.target('dm'), ['retry', candidate.id], f.owner); await f.gateway.idle();
  assert.ok(f.gateway.evolution.records().some(row => row.retryOf === candidate.id && row.state === 'executing'));
});

test('metadata-only god installation cannot attest old runtime code as the new version', async t => {
  const f = fixture(t, 'god'), recipe = f.config.evolution.targets.god;
  recipe.install[1] = [process.execPath, '-e', 'const f=require("node:fs"),p=require("node:path");f.mkdirSync(p.dirname(process.argv[1]),{recursive:true});f.copyFileSync("dist/God.app/Contents/Resources/app/build.json",process.argv[1])', f.godBuildPath];
  writeFileSync(f.config.configPath, JSON.stringify(f.config));
  f.gateway.evolution.close(); const { Evolution } = await import('../src/evolution.mjs'); f.gateway.evolution = new Evolution({ gateway: f.gateway });
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  await until(async () => { await f.gateway.evolution.tick(); return f.row(candidate.id).state === 'unknown'; });
  assert.equal(f.row(candidate.id).installedAt, undefined); assert.equal(f.gateway.runs.maintenance, true);
  const config = JSON.parse(readFileSync(f.config.configPath)); config.evolution.enabled = false; writeFileSync(f.config.configPath, JSON.stringify(config));
  await f.gateway.evolution.command(f.store.target('dm'), ['release', candidate.id], f.owner);
  assert.equal(f.gateway.runs.maintenance, false); assert.equal(f.row(candidate.id).state, 'unknown');
  assert.equal(f.row(candidate.id).installedAt, undefined);
});

test('an install target created while a prepared update waits is never adopted or overwritten', async t => {
  const f = fixture(t), recipe = f.config.evolution.targets.flux;
  // Delay handoff with a controlled launcher, then use the real detached worker.
  let request;
  f.gateway.evolution.launchInstaller = async (_config, value) => { request = value; };
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  assert.ok(request.expectedInstalled.some(unit => unit.to === f.installed && unit.absent));
  writeFileSync(f.installed, 'user created during the wait');
  const { launchEvolutionInstaller } = await import('../src/evolution-release.mjs');
  await launchEvolutionInstaller(f.config, request);
  await until(async () => { await f.gateway.evolution.tick(); return f.row(candidate.id).state === 'failed'; });
  assert.equal(readFileSync(f.installed, 'utf8'), 'user created during the wait');
  assert.equal(f.row(candidate.id).installedAt, undefined); assert.ok(recipe);
});

test('a user changing the canonical source during review invalidates the private update', async t => {
  const f = fixture(t), candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  writeFileSync(join(f.root, 'app.txt'), 'user version');
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Private code checked.', findings: [] }));
  await f.gateway.evolution.tick();
  assert.equal(f.row(candidate.id).state, 'blocked'); assert.equal(f.row(candidate.id).commit, undefined);
  assert.equal(readFileSync(join(f.root, 'app.txt'), 'utf8'), 'user version');
});

test('god cannot attest a new application whose installed dependency tree differs from the prepared bundle', async t => {
  const f = fixture(t, 'god'), recipe = f.config.evolution.targets.god;
  recipe.install.push([process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],"old dependency")', join(f.installedApp, 'Contents/Resources/app/node_modules/dependency/index.js')]);
  writeFileSync(f.config.configPath, JSON.stringify(f.config));
  f.gateway.evolution.close(); const { Evolution } = await import('../src/evolution.mjs'); f.gateway.evolution = new Evolution({ gateway: f.gateway });
  const candidate = f.enqueue(); await f.gateway.evolution.tick(); await f.gateway.idle();
  writeFileSync(join(f.row(candidate.id).workspace, 'app.txt'), 'after'); await f.finish(candidate.id, 'Implemented.');
  const collab = f.store.collaboration(f.row(candidate.id).collaborationId);
  await f.finish(candidate.id, JSON.stringify({ snapshotId: collab.reviewSnapshot.id, verdict: 'pass', summary: 'Verified.', findings: [] }));
  await until(async () => { await f.gateway.evolution.tick(); return ['installed', 'unknown', 'failed'].includes(f.row(candidate.id).state); });
  assert.equal(f.row(candidate.id).state, 'unknown'); assert.equal(f.row(candidate.id).installedAt, undefined);
});

test('evolution usage is persisted per native stage without duplicate charging or admission limits', async t => {
  const f = fixture(t), candidate = f.enqueue();
  const ordinary = f.gateway.runs.create({ backend: 'codex', sessionId: 'ordinary', turnId: 'old' });
  f.gateway.runs.recordUsage('codex', { sessionId: 'ordinary', runId: 'old', usage: { scope: 'session', totalTokens: 1234567 } });
  assert.doesNotMatch(f.gateway.evolution.describe(candidate.id), /1234567/);
  f.gateway.runs.finish(ordinary.id, 'completed');
  await f.gateway.evolution.tick(); await f.gateway.idle();
  const run = f.run(candidate.id), agent = f.gateway.agents.get(run.backend);
  const event = { type: 'usage', sessionId: run.sessionId, runId: run.turnId, usage: { scope: 'session', totalTokens: 9000000000, costUsd: 100000 } };
  await agent.eventHandler(event); await agent.eventHandler(event);
  assert.equal(f.store.runRecord(run.id).usage.session.totalTokens, 9000000000);
  assert.equal(f.row(candidate.id).state, 'executing');
  const status = f.gateway.evolution.describe(candidate.id);
  assert.match(status, /会话累计.*9000000000.*100000/);
  assert.equal(status.match(/9000000000/g).length, 1);
  assert.doesNotMatch(status, /本轮主循环/);
});
