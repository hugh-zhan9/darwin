import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, cpSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { evolutionGit as git, createEvolutionWorkspace, validateEvolutionWorkspace, assertInstallationCoverage,
  commitEvolution, artifactManifest, verifyInstalledArtifacts, DeliveryToolRepository } from '../src/evolution-repository.mjs';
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

test('formal inputs come from the exact Git tree while the candidate blob budget stays bounded', t => {
  const f=fixture(t), previousTree=git(f.root,['rev-parse','HEAD^{tree}']);
  const icon=readFileSync(new URL('../assets/DarwinFinch.icns',import.meta.url));
  assert.equal(icon.length,1266818);
  writeFileSync(join(f.root,'DarwinFinch.icns'),icon);
  writeFileSync(join(f.root,'build.sh'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  git(f.root,['add','DarwinFinch.icns','build.sh']);git(f.root,['commit','-m','Build inputs']);
  const commit=git(f.root,['rev-parse','HEAD']), tree=git(f.root,['rev-parse','HEAD^{tree}']);
  writeFileSync(join(f.root,'DarwinFinch.icns'),'uncommitted icon');
  writeFileSync(join(f.root,'private.txt'),'not tracked');
  const paths=['DarwinFinch.icns','build.sh'], repo=new DeliveryToolRepository(f.root);
  const [asset,build]=repo.formalBuildInputs({commit,tree,paths});
  assert.deepEqual(asset.bytes,icon);assert.equal(asset.mode,'100644');
  assert.equal(build.mode,'100755');assert.equal(build.bytes.toString(),'#!/bin/sh\nexit 0\n');
  assert.throws(()=>repo.blob(commit,paths[0]),/Git 版本/);
  assert.throws(()=>repo.formalBuildInputs({commit,tree:previousTree,paths}),/Git 版本/);
  assert.throws(()=>repo.formalBuildInputs({commit,tree,paths:[...paths,'private.txt']}),/Git 版本/);
  assert.throws(()=>repo.formalBuildInputs({commit,tree,paths:[...paths,'darwinfinch.icns']}),/Git 版本/);
  assert.equal(readFileSync(join(f.root,'DarwinFinch.icns'),'utf8'),'uncommitted icon');
  assert.equal(git(f.root,['diff','--cached','--name-only']),'');
});

const nativeSourceFiles = new Map([
  ['src/entry.mjs','inert entry\n'],['src/nested/worker.mjs','inert worker\n'],['bin/entry.mjs','inert bin\n'],
  ['packages/ui.js','inert package\n'],['scripts/build-app.mjs','inert recipe\n'],['assets/icon','inert asset\n'],
  ['package.json','{"name":"fixture"}\n'],['package-lock.json','{"lockfileVersion":3}\n'],
]);
const nativeCommit=(root,message)=>git(root,['-c','core.hooksPath=/dev/null','commit','-m',message]);
function nativeSourceFixture(t) {
  const {root}=fixture(t);
  for(const [path,bytes] of nativeSourceFiles){
    mkdirSync(dirname(join(root,path)),{recursive:true});
    writeFileSync(join(root,path),bytes,{mode:path==='bin/entry.mjs'?0o755:0o644});
  }
  git(root,['add','.']);nativeCommit(root,'native fixture');
  return {root,repo:new DeliveryToolRepository(root),paths:[...nativeSourceFiles.keys()],...sourceRevision(root)};
}
function sourceRevision(root) {
  return {commit:git(root,['rev-parse','HEAD']),tree:git(root,['rev-parse','HEAD^{tree}'])};
}

test('native formal inputs require the exact authorized recipe set without changing legacy explicit reads',t=>{
  const {root,repo,commit,tree,paths}=nativeSourceFixture(t), allowed={commit,tree,paths};
  const subset=paths.filter(path=>path!=='src/nested/worker.mjs');
  assert.equal(repo.formalBuildInputs({...allowed,paths:subset}).length,subset.length);
  assert.equal(repo.formalBuildInputs({...allowed,paths:['app.txt']})[0].bytes.toString(),'before');
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,paths:subset}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,paths:[...paths,'app.txt']}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,paths:[...subset,'app.txt']}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,paths:[...paths,paths[0]]}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,paths:[...paths,'src/ENTRY.mjs']}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,paths:[]}),/Git 版本/);

  writeFileSync(join(root,'package-lock.json'),'{"lockfileVersion":1}\n');
  writeFileSync(join(root,'src/live-only.mjs'),'not in the approved tree');
  git(root,['add','package-lock.json']);nativeCommit(root,'new lock at HEAD');
  writeFileSync(join(root,'package.json'),'dirty workspace');
  git(root,['add','package.json']);
  const current=sourceRevision(root), index=readFileSync(join(root,'.git/index'));
  const actual=repo.formalNativeBuildInputs({...allowed,paths:[...paths].reverse()});
  assert.deepEqual(actual.map(row=>row.path),[...paths].reverse());
  assert.deepEqual(new Map(actual.map(row=>[row.path,row.bytes.toString()])),nativeSourceFiles);
  assert.deepEqual(actual.map(({path,mode})=>[path,mode]),[...paths].reverse().map(path=>[path,path==='bin/entry.mjs'?'100755':'100644']));
  assert.equal(actual.find(row=>row.path==='package-lock.json').sha256,createHash('sha256').update(nativeSourceFiles.get('package-lock.json')).digest('hex'));
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,...current,tree}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,commit:tree}),/Git 版本/);
  assert.throws(()=>repo.formalNativeBuildInputs({...allowed,commit:'HEAD'}),/Git 版本/);
  assert.deepEqual(sourceRevision(root),current);
  assert.deepEqual(readFileSync(join(root,'.git/index')),index);
  assert.equal(readFileSync(join(root,'package.json'),'utf8'),'dirty workspace');
});

test('native formal inputs reject incomplete, ambiguous and unsupported tree layouts',async t=>{
  for(const [name,change] of [
    ['missing root lock',({root,paths})=>{git(root,['rm','package-lock.json']); paths.splice(paths.indexOf('package-lock.json'),1);}],
    ['missing recipe directory',({root,paths})=>{git(root,['rm','-r','assets']); paths.splice(paths.indexOf('assets/icon'),1);}],
    ['symlink within recipe',({root,paths})=>{const path='src/link';symlinkSync('entry.mjs',join(root,path));git(root,['add',path]);paths.push(path);}],
    ['gitlink within recipe',({root,paths,commit})=>{const path='src/gitlink';git(root,['update-index','--add','--cacheinfo',`160000,${commit},${path}`]);paths.push(path);}],
    ['case-alias directories with different files',({root,paths})=>{
      const path='src/NESTED/another.mjs', oid=git(root,['rev-parse','HEAD:src/entry.mjs']);
      git(root,['update-index','--add','--cacheinfo',`100644,${oid},${path}`]);paths.push(path);
    }],
    ['case alias of the recipe root',({root})=>{
      const oid=git(root,['rev-parse','HEAD:src/entry.mjs']);
      git(root,['update-index','--add','--cacheinfo',`100644,${oid},SRC/alias.mjs`]);
    }],
  ])await t.test(name,t=>{
    const fixture=nativeSourceFixture(t);
    change(fixture);nativeCommit(fixture.root,name);
    assert.throws(()=>fixture.repo.formalNativeBuildInputs({...sourceRevision(fixture.root),paths:fixture.paths}),/Git 版本/);
  });
});

test('native formal inputs do not reinterpret recipe paths relative to a repository subdirectory',t=>{
  const {root,paths}=nativeSourceFixture(t), nested=join(root,'nested-recipe');
  for(const [path,bytes] of nativeSourceFiles){
    mkdirSync(dirname(join(nested,path)),{recursive:true});
    writeFileSync(join(nested,path),'nested '+bytes);
  }
  git(root,['add','nested-recipe']);nativeCommit(root,'nested fixture');
  assert.throws(()=>new DeliveryToolRepository(nested).formalNativeBuildInputs({...sourceRevision(root),paths}),/Git 版本/);
});

test('native formal inputs reject a raw tree mode that Git normalizes to a regular file',t=>{
  const {root,repo,commit,tree,paths}=nativeSourceFixture(t);
  const object=(args,input)=>{
    const result=spawnSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',root,...args],{input,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout.trimEnd();
  };
  const mode=Buffer.from('100664 icon\0'), blob=git(root,['rev-parse',`${commit}:assets/icon`]);
  const assets=object(['hash-object','--literally','-t','tree','-w','--stdin'],Buffer.concat([mode,Buffer.from(blob,'hex')]));
  const original=git(root,['ls-tree',tree]);
  const working=original.replace(/^040000 tree [0-9a-f]+\tassets$/m,`040000 tree ${assets}\tassets`);
  assert.notEqual(working,original);
  const altered=object(['mktree'],working+'\n'), reviewed=object(['commit-tree',altered,'-p',commit,'-m','raw tree fixture']);
  assert.equal(repo.formalBuildInputs({commit:reviewed,tree:altered,paths:['assets/icon']})[0].mode,'100644');
  assert.throws(()=>repo.formalNativeBuildInputs({commit:reviewed,tree:altered,paths}),/Git 版本/);
});

test('native formal inputs preserve the file count and byte budgets',async t=>{
  for(const [name,count,size] of [['513 files',513-nativeSourceFiles.size,1],['over 8 MiB per file',1,8*1024*1024+1],['over 64 MiB total',8,8*1024*1024]])await t.test(name,t=>{
    const {root,repo,paths}=nativeSourceFixture(t);
    const outside='fixture-bytes';writeFileSync(join(root,outside),Buffer.alloc(size));
    const oid=git(root,['hash-object','-w','--no-filters',outside]);
    const entries=Array.from({length:count},(_,i)=>`assets/fixture-${i}`);
    git(root,['update-index','--add','--cacheinfo',`100644,${oid},${entries[0]}`,
      ...entries.slice(1).flatMap(path=>['--cacheinfo',`100644,${oid},${path}`])]);
    nativeCommit(root,name);
    assert.throws(()=>repo.formalNativeBuildInputs({...sourceRevision(root),paths:[...paths,...entries]}),/Git 版本/);
  });
});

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
