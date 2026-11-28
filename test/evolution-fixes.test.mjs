import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managementFixture } from './fixtures/management.mjs';
import { Evolution } from '../src/evolution.mjs';
import { evolutionCwdAllowed, evolutionSettings } from '../src/evolution-policy.mjs';
import { artifactManifest, assertInstalledBaseline, commitEvolution, createEvolutionBuild, createEvolutionWorkspace, evolutionGit as git } from '../src/evolution-repository.mjs';
import { evolutionBuilds, evolutionWorkspaces, executeEvolutionInstallation, launchEvolutionInstaller, readReleaseJson, releasePaths, verifyGodBuild, writeReleaseJson } from '../src/evolution-release.mjs';
import { workspaceSnapshot } from '../src/workspace.mjs';

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-evolution-fixes-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, kind = 'flux') {
  const dir = tempDir(t), root = join(dir, 'source'), installed = join(dir, 'installed.txt');
  mkdirSync(root);
  git(root, ['init', '-b', 'main']);
  for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) git(root, ['config', key, value]);
  writeFileSync(join(root, 'app.txt'), 'before');
  writeFileSync(join(root, 'obsolete.txt'), 'remove me');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'baseline']);
  const recipe = { project: 'p', verify: [[process.execPath, '--version']], install: [['god:copy']], health: [[process.execPath, '--version']],
    files: [{ from: 'app.txt', to: installed, inputs: ['app.txt', 'obsolete.txt'] }] };
  const config = { appId: 'cli_fixture', projects: { p: root }, stateDir: join(dir, 'state'), configPath: join(dir, 'config.json'),
    channels: { telegram: { ownerChatId: 42 } }, evolution: { enabled: true, targets: { [kind]: recipe } } };
  const f = managementFixture(t, config);
  writeFileSync(config.configPath, JSON.stringify(f.config));
  const evolution = f.gateway.evolution;
  const enqueue = () => evolution.enqueue({ target: kind, key: 'fix', title: 'Fix', requirement: 'Update app.txt.', evidence: 'Owner fixture.' });
  const edit = async () => { const row = enqueue(); await evolution.tick(); await f.gateway.idle(); return evolution.row(row.id); };
  const finish = async (row, text) => {
    await f.complete(f.store.runRecord(f.store.collaboration(row.collaborationId).activeRunId).sessionId, text);
    await f.gateway.idle();
  };
  return { ...f, root, installed, recipe, evolution, enqueue, edit, finish };
}

test('request write failure is not submitted and clears gateway maintenance without allowing replay', async t => {
  const f = fixture(t, 'god'), row = f.enqueue(), { dir, request } = releasePaths(f.config, row.id);
  mkdirSync(evolutionWorkspaces(f.config), { recursive: true });
  writeFileSync(dir, 'blocks creation of the request directory');
  await assert.rejects(launchEvolutionInstaller(f.config, { id: row.id }), { code: 'EEXIST', submitted: false });
  await f.evolution.install(f.evolution.change(row.id, { state: 'install_pending' }));
  assert.equal(f.evolution.row(row.id).state, 'failed');
  assert.equal(f.gateway.runs.maintenance, false);

  unlinkSync(dir);
  writeReleaseJson(request, { id: row.id });
  await assert.rejects(launchEvolutionInstaller(f.config, { id: row.id }), error => {
    assert.match(error.message, /不重放/);
    assert.equal(error.submitted, undefined);
    return true;
  });
});

test('rollback reporting success without restoring the installed baseline leaves the result unknown', async t => {
  const f = fixture(t), row = f.enqueue();
  f.recipe.health = [[process.execPath, '-e', 'process.exit(1)']];
  f.recipe.rollback = [[process.execPath, '--version']];
  writeFileSync(f.config.configPath, JSON.stringify(f.config));
  const manager = new Evolution({ gateway: f.gateway });
  const work = createEvolutionWorkspace(f.root, evolutionWorkspaces(f.config), row.id);
  writeFileSync(join(work.workspace, 'app.txt'), 'after');
  const commit = commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, row.title, work.commitChecks);
  const build = createEvolutionBuild(f.root, evolutionBuilds(f.config), row.id, commit);
  const recipe = manager.settings.targets.flux, { request, receipt } = releasePaths(f.config, row.id);
  copyFileSync(join(f.root, 'app.txt'), f.installed);
  writeReleaseJson(request, { id: row.id, kind: 'flux', configPath: f.config.configPath, digest: manager.digest, root: f.root, ...work, ...build,
    commit, snapshotId: workspaceSnapshot(work.workspace).id, manifest: artifactManifest(build.buildWorkspace, recipe),
    expectedInstalled: assertInstalledBaseline(work.workspace, work.base, recipe) });
  await executeEvolutionInstallation(request);
  assert.equal(readFileSync(f.installed, 'utf8'), 'after');
  const result = readReleaseJson(receipt);
  assert.equal(result.state, 'unknown');
  assert.match(result.rollback, /不一致/);
});

test('paused evolution still times out in-flight agents and only blocks after confirmed shutdown', async t => {
  for (const confirmed of [true, false]) await t.test(`confirmed=${confirmed}`, async t => {
    const f = fixture(t), row = await f.edit();
    if (!confirmed) t.mock.method(f.agents[0], 'interruptAndWait', async () => { throw new Error('Stop not confirmed'); });
    await f.evolution.command(f.dmScope.target, ['pause'], f.owner);
    f.evolution.change(row.id, { phaseAt: 0 });
    await f.evolution.tick();
    assert.equal(f.store.collaboration(row.collaborationId).state, confirmed ? 'paused' : 'unknown');
    assert.equal(f.evolution.row(row.id).state, confirmed ? 'blocked' : 'unknown');
    assert.equal(evolutionCwdAllowed(f.config, row.workspace), !confirmed);
  });
});

test('pausing during uncertain verification still fences the candidate for recovery', async t => {
  const f = fixture(t), row = await f.edit();
  t.mock.method(f.evolution, 'localChecks', async () => {
    await f.evolution.command(f.dmScope.target, ['pause'], f.owner);
    throw Object.assign(new Error('Verification process may still be running'), { uncertain: true });
  });
  await f.finish(row, 'Implemented.');
  assert.equal(f.evolution.row(row.id).state, 'unknown');
  assert.equal(f.store.collaboration(row.collaborationId).state, 'unknown');
});

test('a successful verification clears stale execution feedback', async t => {
  const f = fixture(t), row = await f.edit();
  f.gateway.collaborations.change(row.collaborationId, { executionFeedback: 'Previous verification failed' });
  writeFileSync(join(row.workspace, 'app.txt'), 'after');
  await f.finish(row, 'Implemented.');
  assert.equal(f.evolution.row(row.id).state, 'reviewing');
  assert.equal(f.store.collaboration(row.collaborationId).executionFeedback, null);
});

test('a reviewed tracked deletion commits and supplies the snapshot expected by the clean build', async t => {
  const f = fixture(t), row = await f.edit();
  const launch = t.mock.method(f.evolution, 'launchInstaller', async () => {});
  unlinkSync(join(row.workspace, 'obsolete.txt'));
  await f.finish(row, 'Removed obsolete.txt.');
  const { reviewSnapshot } = f.store.collaboration(row.collaborationId);
  assert.deepEqual(reviewSnapshot.files.find(file => file.path === 'obsolete.txt'), { path: 'obsolete.txt', kind: 'missing' });
  await f.finish(row, JSON.stringify({ snapshotId: reviewSnapshot.id, verdict: 'pass', summary: 'Verified deletion.', findings: [] }));
  const prepared = f.evolution.row(row.id);
  assert.equal(prepared.state, 'installing', prepared.error);
  assert.equal(git(row.workspace, ['diff', '--name-status', row.base, prepared.commit]), 'D\tobsolete.txt');
  assert.equal(git(row.workspace, ['status', '--porcelain']), '');
  assert.notEqual(prepared.snapshotId, reviewSnapshot.id);
  assert.equal(prepared.snapshotId, workspaceSnapshot(prepared.buildWorkspace).id);
  assert.equal(launch.mock.callCount(), 1);
});

test('god:copy rejects duplicate file and managed-block targets but permits distinct blocks', t => {
  const dir = tempDir(t), root = join(dir, 'source'), to = join(dir, 'installed');
  mkdirSync(root);
  const recipe = { project: 'p', verify: [['tool']], install: [['god:copy']], health: [['tool']] };
  const config = { projects: { p: root }, evolution: { enabled: true, targets: { flux: recipe } } };
  for (const block of [undefined, 'managed']) {
    recipe.files = [{ from: 'a', to, block }, { from: 'b', to, block }];
    assert.throws(() => evolutionSettings(config), /重复/);
  }
  recipe.files[1].block = 'other';
  assert.equal(evolutionSettings(config).targets.flux.files.length, 2);
});

test('terminal workspaces lose cwd authorization and are not granted again after restart', async t => {
  const f = fixture(t), row = await f.edit();
  assert.equal(evolutionCwdAllowed(f.config, row.workspace), true);
  f.evolution.change(row.id, { state: 'blocked' });
  assert.equal(evolutionCwdAllowed(f.config, row.workspace), false);
  const restarted = new Evolution({ gateway: f.gateway });
  assert.equal(restarted.workspace(row.id), row.workspace);
  assert.equal(evolutionCwdAllowed(f.config, row.workspace), false);
});

test('polling does not rewrite the same unknown result or replace the owner maintenance release message', async t => {
  const f = fixture(t, 'god'), candidate = f.enqueue(), paths = releasePaths(f.config, candidate.id);
  const child = JSON.parse(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  writeReleaseJson(paths.receipt, { state: 'unknown', pid: child, error: 'Rollback did not restore the baseline' });
  f.evolution.change(candidate.id, { state: 'installing', requestPath: paths.request });
  await f.evolution.pollInstallations();
  const unknown = f.evolution.row(candidate.id);
  assert.equal(unknown.state, 'unknown');
  await f.evolution.pollInstallations();
  assert.deepEqual(f.evolution.row(candidate.id), unknown);
  await f.evolution.command(f.dmScope.target, ['release', candidate.id], f.owner);
  const released = f.evolution.row(candidate.id);
  assert.equal(released.maintenanceReleased, true);
  await f.evolution.pollInstallations();
  assert.deepEqual(f.evolution.row(candidate.id), released);
  assert.equal(f.gateway.runs.maintenance, false);
});

test('evolution command and discovery use the input channel owner', async t => {
  const f = fixture(t), target = { channel: 'telegram', accountId: 'test', scope: 'private', chatId: '42' };
  await assert.rejects(f.evolution.command(target, ['status'], f.owner), /仅本人/);
  await f.evolution.command(target, ['status'], { senderId: '42' });
  t.mock.method(f.evolution, 'tick', async () => {});
  const id = f.store.messageKey('1', target);
  f.store.claim(id, target, { senderId: '42', target, mode: 'write', payload: { text: 'Owner feedback.' }, expiresAt: Date.now() + 10000 });
  await f.evolution.observe({ id: 'telegram-run', source: 'chat', state: 'completed', project: 'p', target, inputIds: [id] });
  assert.equal(f.evolution.records().find(row => row.type === 'discovery')?.sourceRunId, 'telegram-run');
});

test('format 2 build still verifies after both Mach-O executables are signed', { skip: process.platform !== 'darwin' }, t => {
  const dir = tempDir(t), app = join(dir, 'Darwin.app/Contents/Resources/app'), mac = join(dir, 'Darwin.app/Contents/MacOS');
  for (const path of [join(app, 'bin'), join(app, 'ui'), mac]) mkdirSync(path, { recursive: true });
  const source = join(dir, 'main.c'), unsigned = join(dir, 'unsigned');
  writeFileSync(source, 'int main(void) { return 0; }\n');
  execFileSync('/usr/bin/clang', [source, '-o', unsigned]);
  execFileSync('/usr/bin/codesign', ['--remove-signature', unsigned]);
  const bytes = readFileSync(unsigned), hash = createHash('sha256');
  writeFileSync(join(app, 'bin/darwin.mjs'), 'code'); hash.update('darwin.mjs').update('code');
  writeFileSync(join(app, 'package-lock.json'), 'lock'); hash.update('lock').update(bytes);
  for (const file of ['index.html', 'app.js', 'app.css']) { writeFileSync(join(app, 'ui', file), file); hash.update(file).update(file); }
  for (const name of ['darwin', 'darwin-desktop']) {
    const file = join(mac, name);
    copyFileSync(unsigned, file);
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'fixture.' + name, file]);
    assert.notDeepEqual(readFileSync(file), bytes);
  }
  const manifest = join(app, 'build.json');
  writeFileSync(manifest, JSON.stringify({ buildFormat: 2, appId: 'dev.darwin.gateway', revision: 'approved', dirty: false,
    platform: process.platform, arch: process.arch, build: hash.update(bytes).digest('hex') }));
  assert.equal(verifyGodBuild(manifest, 'approved').buildFormat, 2);
  for (const name of ['darwin', 'darwin-desktop']) execFileSync('/usr/bin/codesign', ['--verify', join(mac, name)]);
});
