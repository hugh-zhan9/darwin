import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, cpSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evolutionGit as git, createEvolutionWorkspace, validateEvolutionWorkspace, assertInstallationCoverage,
  commitEvolution, artifactManifest, verifyInstalledArtifacts } from '../src/evolution-repository.mjs';
import { workspaceSnapshot } from '../src/workspace.mjs';
import { runEvolutionCommand } from '../src/evolution-command.mjs';
import { copyEvolutionArtifacts, restoreEvolutionArtifacts } from '../src/evolution-files.mjs';
import { writeReleaseJson, readReleaseJson } from '../src/evolution-release.mjs';
import { assertInstalledBaseline, assertCanonicalSource } from '../src/evolution-repository.mjs';
import { spawnSync } from 'node:child_process';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-evolution-repo-'))), root = join(dir, 'source'), parent = join(dir, 'workspaces');
  mkdirSync(root); git(root, ['init', '-b', 'main']); rmSync(join(root, '.git/hooks'), { recursive: true, force: true }); mkdirSync(join(root, '.git/hooks')); git(root, ['config', 'user.name', 'Fixture']); git(root, ['config', 'user.email', 'fixture@example.invalid']); git(root, ['config', 'commit.gpgsign', 'false']); git(root, ['config', 'core.hooksPath', join(root, '.git/hooks')]);
  writeFileSync(join(root, 'app.txt'), 'before'); writeFileSync(join(root, '.gitignore'), 'dist/\n'); git(root, ['add', '.']); git(root, ['commit', '-m', 'baseline']);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, root, parent, id: 'a'.repeat(64) };
}

test('task branch commits preserve the source HEAD, index and untracked user work', t => {
  const f = fixture(t), head = git(f.root, ['rev-parse', 'HEAD']); writeFileSync(join(f.root, 'user-note.txt'), 'untouched');
  const work = createEvolutionWorkspace(f.root, f.parent, f.id);
  assert.equal(validateEvolutionWorkspace({ root: f.root }, f.parent, { ...work, id: f.id }), work.workspace);
  writeFileSync(join(work.workspace, 'app.txt'), 'after');
  const snapshot = workspaceSnapshot(work.workspace), commit = commitEvolution(work.workspace, work.base, snapshot.id, 'fix application', work.commitChecks);
  assert.notEqual(commit, head); assert.equal(git(f.root, ['rev-parse', 'HEAD']), head);
  assert.equal(git(f.root, ['diff', '--cached', '--name-only']), ''); assert.equal(readFileSync(join(f.root, 'app.txt'), 'utf8'), 'before');
  assert.equal(readFileSync(join(f.root, 'user-note.txt'), 'utf8'), 'untouched');
  const second = createEvolutionWorkspace(f.root, f.parent, 'b'.repeat(64), { commit, sourceHead: head });
  assert.equal(second.base, commit); assert.equal(readFileSync(join(second.workspace, 'app.txt'), 'utf8'), 'after');
});

test('version drift, pre-staged content and source divergence prevent autonomous commit', t => {
  const f = fixture(t), work = createEvolutionWorkspace(f.root, f.parent, f.id);
  writeFileSync(join(work.workspace, 'app.txt'), 'after'); const snapshot = workspaceSnapshot(work.workspace);
  writeFileSync(join(work.workspace, 'app.txt'), 'another writer');
  assert.throws(() => commitEvolution(work.workspace, work.base, snapshot.id, 'bad', work.commitChecks), /版本已变化/);
  git(work.workspace, ['add', 'app.txt']);
  assert.throws(() => commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, 'bad', work.commitChecks), /暂存区/);
});

test('autonomous source commits preserve the repository mandatory commit checks', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 33\n', { mode: 0o755 });
  const work = createEvolutionWorkspace(f.root, f.parent, f.id);
  writeFileSync(join(work.workspace, 'app.txt'), 'after');
  assert.throws(() => commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, 'must be checked', work.commitChecks), /Git 操作失败/);
  assert.equal(git(work.workspace, ['rev-parse', 'HEAD']), work.base);
});

test('an ignored hook injected by an executor cannot run at the framework commit', t => {
  const f = fixture(t), work = createEvolutionWorkspace(f.root, f.parent, f.id);
  writeFileSync(join(work.workspace, 'app.txt'), 'after');
  writeFileSync(join(f.root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.throws(() => commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, 'blocked metadata', work.commitChecks), /提交检查配置/);
  assert.equal(git(work.workspace, ['rev-parse', 'HEAD']), work.base);
});

test('reference transaction and auxiliary hook files are frozen as part of commit policy', t => {
  const f = fixture(t), work = createEvolutionWorkspace(f.root, f.parent, f.id);
  writeFileSync(join(work.workspace, 'app.txt'), 'after');
  writeFileSync(join(f.root, '.git/hooks/reference-transaction'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.throws(() => commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, 'blocked ref hook', work.commitChecks), /提交检查配置/);
});

test('a task title cannot persist a recognizable credential in Git history', t => {
  const f = fixture(t), work = createEvolutionWorkspace(f.root, f.parent, f.id);
  writeFileSync(join(work.workspace, 'app.txt'), 'after');
  commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, 'fix sk-fixture-private-token', work.commitChecks);
  const message = git(work.workspace, ['log', '-1', '--format=%B']);
  assert.doesNotMatch(message, /sk-fixture-private-token/); assert.match(message, /redacted/);
});

test('ignored functional inputs in the canonical repository still invalidate an old source baseline', t => {
  const f = fixture(t), head = git(f.root, ['rev-parse', 'HEAD']);
  mkdirSync(join(f.root, 'src')); writeFileSync(join(f.root, '.gitignore'), 'dist/\nsrc/generated/\n'); git(f.root, ['add', '.']); git(f.root, ['commit', '-m', 'ignore generated inputs']);
  const baseline = git(f.root, ['rev-parse', 'HEAD']), recipe = { root: f.root, files: [{ inputs: ['src'] }] };
  assertCanonicalSource(recipe, baseline);
  writeFileSync(join(f.root, 'src/.DS_Store'), 'Finder metadata'); assertCanonicalSource(recipe, baseline);
  mkdirSync(join(f.root, 'src/generated')); writeFileSync(join(f.root, 'src/generated/feature.js'), 'user feature');
  assert.throws(() => assertCanonicalSource(recipe, baseline), /功能输入/); assert.notEqual(head, baseline);
});

test('relative source filenames remain literal Git paths when they contain pattern characters', t => {
  const f = fixture(t), work = createEvolutionWorkspace(f.root, f.parent, f.id);
  mkdirSync(join(work.workspace, 'src/[topic]'), { recursive: true }); writeFileSync(join(work.workspace, 'src/[topic]/cli.mjs'), 'export const value = 1;');
  const commit = commitEvolution(work.workspace, work.base, workspaceSnapshot(work.workspace).id, 'literal paths', work.commitChecks);
  assert.equal(git(work.workspace, ['show', `${commit}:src/[topic]/cli.mjs`]), 'export const value = 1;');
});

test('complete installation units include removed and extra files, not just one unchanged CLI', t => {
  const f = fixture(t), recipe = { files: [{ from: 'dist', to: join(f.dir, 'installed'), inputs: ['app.txt'] }], sourceOnly: ['test'] };
  assertInstallationCoverage(recipe, ['app.txt', 'test/regression.test.mjs']);
  assert.throws(() => assertInstallationCoverage(recipe, ['skills/new/SKILL.md']), /完整安装映射/);
  mkdirSync(join(f.root, 'dist')); writeFileSync(join(f.root, 'dist/cli'), 'binary'); writeFileSync(join(f.root, 'dist/skill'), 'new rule');
  const manifest = artifactManifest(f.root, recipe); cpSync(join(f.root, 'dist'), recipe.files[0].to, { recursive: true }); verifyInstalledArtifacts(manifest);
  writeFileSync(join(recipe.files[0].to, 'skill'), 'old rule'); assert.throws(() => verifyInstalledArtifacts(manifest), /不一致/);
  writeFileSync(join(recipe.files[0].to, 'skill'), 'new rule'); writeFileSync(join(recipe.files[0].to, 'obsolete'), 'old file');
  assert.throws(() => verifyInstalledArtifacts(manifest), /不一致/);
});

test('artifact source symlinks cannot attest files outside the reviewed package', t => {
  const f = fixture(t); symlinkSync(join(f.root, 'app.txt'), join(f.root, 'link'));
  assert.throws(() => artifactManifest(f.root, { files: [{ from: 'link', to: join(f.dir, 'installed') }] }), /符号链接/);
});

test('managed agreement projection verifies the updated block while preserving personal instructions', t => {
  const f = fixture(t), target = join(f.dir, 'AGENTS.md');
  writeFileSync(join(f.root, 'agreement.md'), 'New engineering rule.\n');
  writeFileSync(target, 'Personal instructions.\n<!-- loopx:managed:block prompt-first-routing -->\nNew engineering rule.\n<!-- /loopx:managed:block prompt-first-routing -->\n');
  const manifest = artifactManifest(f.root, { files: [{ from: 'agreement.md', to: target, block: 'prompt-first-routing' }] });
  verifyInstalledArtifacts(manifest);
  writeFileSync(target, readFileSync(target, 'utf8').replace('New engineering rule.', 'Old engineering rule.'));
  assert.throws(() => verifyInstalledArtifacts(manifest), /不一致/);
  assert.match(readFileSync(target, 'utf8'), /Personal instructions/);
});

test('missing targets remain explicit preconditions and rollback cannot own a same-content user file', t => {
  const f = fixture(t), target = join(f.dir, 'installed.txt'), recipe = { files: [{ from: 'app.txt', to: target, inputs: ['app.txt'] }] };
  const expectedInstalled = assertInstalledBaseline(f.root, git(f.root, ['rev-parse', 'HEAD']), recipe);
  assert.equal(expectedInstalled[0].absent, true);
  const request = { id: 'c'.repeat(64), root: f.root, workspace: f.root, buildWorkspace: f.root, manifest: artifactManifest(f.root, recipe), expectedInstalled };
  const paths = { dir: join(f.dir, 'release') }; let created = false;
  const write = (path, value) => {
    writeReleaseJson(path, value);
    if (!created) { created = true; writeFileSync(target, 'before'); }
  };
  assert.throws(() => copyEvolutionArtifacts(request, paths, write, readReleaseJson), /原本缺失/);
  assert.throws(() => verifyInstalledArtifacts(expectedInstalled), /原本缺失/);
  restoreEvolutionArtifacts(request, paths, writeReleaseJson, readReleaseJson);
  assert.equal(readFileSync(target, 'utf8'), 'before');
});

test('command checks run real argv, reject failures and bound output, timeout and secret propagation', async t => {
  const f = fixture(t);
  const good = await runEvolutionCommand([process.execPath, '-e', 'console.log(process.env.FEISHU_APP_SECRET ?? "clean")'], { cwd: f.root, env: { ...process.env, FEISHU_APP_SECRET: 'private' } });
  assert.equal(good.stdout.trim(), 'clean');
  await assert.rejects(runEvolutionCommand([process.execPath, '-e', 'process.exit(4)'], { cwd: f.root }), /检查失败/);
  await assert.rejects(runEvolutionCommand([process.execPath, '-e', 'console.log("x".repeat(2000))'], { cwd: f.root, maxBytes: 50 }), /输出超过/);
  await assert.rejects(runEvolutionCommand([process.execPath, '-e', 'setTimeout(()=>{},5000)'], { cwd: f.root, timeoutMs: 20 }), /超时/);
});

test('a command spawn failure does not retain group-drain timers or keep the process alive', () => {
  const helper = new URL('../src/evolution-command.mjs', import.meta.url).href;
  const code = `import {runEvolutionCommand} from ${JSON.stringify(helper)};try{await runEvolutionCommand(['/definitely-missing-god-command'],{cwd:process.cwd(),timeoutMs:100000})}catch(e){console.log(e.code)}`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 3000 });
  assert.equal(child.error, undefined); assert.equal(child.status, 0); assert.match(child.stdout, /ENOENT/);
});
