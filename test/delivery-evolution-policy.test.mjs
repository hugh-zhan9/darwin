import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, realpathSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliveryObservationAllowed, deliveryEgressSummary, deliveryRepositoryDigest, deliveryTargetGrant, prepareDeliveryGrant } from '../src/delivery-evolution-policy.mjs';

const hash = '1'.repeat(64), sourceProject = 'shop';
const business = { sourceProject, targetId: 'checkout', project: 'shop', type: 'business', repositoryDigest: hash };
const qa = { environment: 'qa', runnerId: 'mock-qa', resourceDigest: hash, bindingDigest: hash };
const plugin = { sourceProject, targetId: 'review-kit', project: 'tools', type: 'plugin', repositoryDigest: hash };
const channel = { remoteId: 'upstream', releaseRef: 'refs/heads/main', channelId: 'test-channel', instanceId: 'host-cli', bindingDigest: hash };
const config = () => ({ ownerOpenId: 'owner', projects: { shop: '/fixtures/shop', tools: '/fixtures/tools' }, deliveryEvolution: {
  enabled: true, observeProjects: ['shop'], targets: [{ ...business, repair: true, publications: [qa] }, { ...plugin, allowedPaths: ['src'], publications: [channel] }],
  egress: [{ sourceProject, recipient: 'fixture-a', purpose: 'attribution', fields: ['expected', 'actual'] }],
} });
const route = { recipient: 'fixture-a', purpose: 'attribution' };
const observation = { project: sourceProject, stage: 'verify', expected: 'check_passed', actual: 'exit:1', evidenceRef: 'private', raw: 'private' };

test('absent/null/disabled and old chat settings never confer a delivery grant', () => {
  for (const c of [undefined, null, {}, { ...config(), deliveryEvolution: null }, { ...config(), deliveryEvolution: undefined, evolution: { enabled: true, targets: { god: {} } } },
    { ...config(), deliveryEvolution: { ...config().deliveryEvolution, enabled: false } }, Object.create(config())]) {
    assert.equal(deliveryObservationAllowed(c, sourceProject), false);
    assert.equal(deliveryEgressSummary(c, route, observation), null);
    assert.equal(deliveryTargetGrant(c, { ...business, action: 'repair' }), null);
  }
});

test('observation and egress require exact live source, recipient, purpose and safe fields', () => {
  const c = config();
  assert.equal(deliveryObservationAllowed(c, sourceProject), true);
  for (const other of ['tools', '__proto__', 'constructor']) assert.equal(deliveryObservationAllowed(c, other), false);
  assert.deepEqual(deliveryEgressSummary(c, route, observation), { expected: 'check_passed', actual: 'exit:1' });
  for (const r of [{ ...route, recipient: 'other' }, { ...route, purpose: 'publish' }, { local: true }]) assert.equal(deliveryEgressSummary(c, r, observation), null);
  assert.equal(deliveryEgressSummary(c, route, { ...observation, project: 'tools' }), null);
  assert.equal(deliveryEgressSummary(c, route, { ...observation, actual: 'private user text /Users/private' }), null);
  c.deliveryEvolution.egress[0].fields = ['expected', 'raw'];
  assert.equal(deliveryEgressSummary(c, route, observation), null);
  c.deliveryEvolution.egress = [];
  assert.equal(deliveryEgressSummary(c, route, observation), null);
  assert.equal(deliveryObservationAllowed(c, sourceProject), true);
});

test('repair, exact nonproduction resources, and registered tool publication are separate grants', t => {
  const c = config(), request = { ...business, action: 'publish', publication: qa };
  c.projects.tools = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-grant-')));
  t.after(() => rmSync(c.projects.tools, { recursive: true, force: true }));
  execFileSync('git', ['init','--quiet',c.projects.tools]);
  const bound = { ...plugin, repositoryDigest: deliveryRepositoryDigest(c, 'tools', c.projects.tools) };
  Object.assign(c.deliveryEvolution.targets[1], bound, { repositoryRoot: c.projects.tools });
  assert.match(deliveryTargetGrant(c, { ...business, action: 'repair' }).policyDigest, /^[a-f0-9]{64}$/);
  assert.ok(deliveryTargetGrant(c, request));
  for (const publication of [{ ...qa, environment: 'prod' }, { ...qa, runnerId: 'other' }, { ...qa, resourceDigest: '2'.repeat(64) }, { ...qa, bindingDigest: '3'.repeat(64) }]) assert.equal(deliveryTargetGrant(c, { ...request, publication }), null);
  for (const patch of [{ sourceProject: 'tools' }, { repositoryDigest: '2'.repeat(64) }, { type: 'plugin' }, { project: 'tools' }, { targetId: '/private/path' }]) assert.equal(deliveryTargetGrant(c, { ...request, ...patch }), null);
  assert.equal(deliveryTargetGrant(c, { ...bound, action: 'repair' }), null);
  assert.ok(deliveryTargetGrant(c, { ...bound, action: 'publish', publication: channel }));
  assert.equal(deliveryTargetGrant(c, { ...bound, action: 'publish', publication: { ...channel, instanceId: 'other' } }), null);
  c.deliveryEvolution.targets[0].publications = [{ ...qa, environment: 'production' }];
  assert.equal(deliveryTargetGrant(c, { ...request, publication: c.deliveryEvolution.targets[0].publications[0] }), null);
  c.deliveryEvolution.targets = [];
  assert.equal(deliveryTargetGrant(c, { ...business, action: 'repair' }), null);
});

test('tool scope is confined, canonical and frozen for both repair and release', t => {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-tool-scope-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const c = config(), g = c.deliveryEvolution.targets[1];
  c.projects.tools = join(dir, 'repo'); mkdirSync(join(c.projects.tools, 'src'), { recursive: true });
  symlinkSync(dir, join(c.projects.tools, 'src', 'escape'));
  execFileSync('git', ['init','--quiet',c.projects.tools]);
  g.repositoryRoot = realpathSync(c.projects.tools);
  g.repositoryDigest = deliveryRepositoryDigest(c, 'tools', g.repositoryRoot);
  g.repair = true;
  for (const req of [{ ...plugin, repositoryDigest:g.repositoryDigest, action: 'repair' }, { ...plugin, repositoryDigest:g.repositoryDigest, action: 'publish', publication: channel }]) {
    g.allowedPaths = ['test', 'src'];
    const granted = deliveryTargetGrant(c, req);
    g.allowedPaths = ['src', 'src/lib', 'test', 'test'];
    assert.deepEqual(deliveryTargetGrant(c, req), granted);
    assert.ok(deliveryTargetGrant(c, { ...req, paths: ['src/new.mjs'] }));
    for (const path of ['src-other/file', '../repo/src', 'src/.git/config', 'src/escape/private']) assert.equal(deliveryTargetGrant(c, { ...req, paths: [path] }), null);
    g.allowedPaths = ['src']; assert.notEqual(deliveryTargetGrant(c, req).policyDigest, granted.policyDigest);
    for (const bad of [[], ['../repo'], ['/tmp'], ['src/escape/missing'], ['.git'], undefined]) {
      g.allowedPaths = bad; assert.equal(deliveryTargetGrant(c, req), null);
    }
  }
});

test('typed expected and actual are projected independently; invalid nested or free text never leaves', () => {
  const c = config(), http = value => ({ kind: 'http_status', value });
  const o = { ...observation, expected: http(204), actual: http(200) };
  assert.deepEqual(deliveryEgressSummary(c, route, o), { expected: http(204), actual: http(200) });
  c.deliveryEvolution.egress[0].fields = ['actual'];
  assert.deepEqual(deliveryEgressSummary(c, route, o), { actual: http(200) });
  for (const bad of [{ ...http(200), log: 'private' }, { ...http(200), toJSON: () => 'private' }, http('200'), http(599.5), http(0), 'HTTP 200 /private']) {
    assert.equal(deliveryEgressSummary(c, route, { ...o, actual: bad }), null);
  }
});


test('tool scope is checked at the bound nested Git root, not the authorized project directory', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-nested-'))), c = config();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir,'project','tool'), otherRepo = join(dir,'project','another');
  for (const path of [root, otherRepo]) { mkdirSync(join(path,'src'), {recursive:true}); execFileSync('git',['init','--quiet',path]); }
  c.projects.tools = join(dir,'project'); symlinkSync(dir,join(root,'src','escape'));
  const t0 = c.deliveryEvolution.targets[1]; Object.assign(t0,{repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(c, 'tools', root),allowedPaths:['src'],repair:true});
  assert.match(t0.repositoryDigest, /^[a-f0-9]{64}$/);
  const request = { ...plugin, repositoryDigest:t0.repositoryDigest, action:'repair' };
  assert.equal(deliveryTargetGrant(c,{...request,paths:['src/escape/private']}),null);
  assert.ok(deliveryTargetGrant(c,{...request,paths:['src/checked.mjs']}));
  for (const root of [otherRepo, c.projects.tools, undefined]) {
    t0.repositoryRoot = root;
    assert.equal(deliveryTargetGrant(c,request),null);
  }
});


test('a parent prefix never grants concrete paths owned by another repository or gitlink', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-owner-'))), root = join(dir,'parent'), c = config();
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(root,'modules','child'),{recursive:true}); mkdirSync(join(root,'modules','linked'));
  const git = (...args) => execFileSync('git',args);
  git('init','--quiet',root); git('init','--quiet',join(root,'modules','child'));
  git('init','--quiet','--separate-git-dir='+join(dir,'child-metadata'),join(root,'modules','linked'));
  git('-C',root,'update-index','--add','--cacheinfo','160000,'+'1'.repeat(40)+',modules/uninitialized');
  c.projects.tools = dir;
  const g = c.deliveryEvolution.targets[1]; Object.assign(g,{repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(c,'tools',root),allowedPaths:['modules'],repair:true});
  const check = paths => deliveryTargetGrant(c,{...plugin,repositoryDigest:g.repositoryDigest,action:'repair',...(paths&&{paths})});
  for(const p of ['modules/child/new.mjs','modules/linked/new.mjs','modules/uninitialized/new.mjs','modules','modules/child']) assert.equal(check([p]),null,p);
  assert.equal(check().verifiedPaths,undefined); assert.equal(check().allowedPaths,undefined);
  assert.deepEqual(check(['modules/new.mjs']).verifiedPaths,['modules/new.mjs']);
  for(const p of ['modules/child','modules/linked/new.mjs','modules/uninitialized']){g.allowedPaths=[p];assert.equal(check(),null,p);}
});


for (const change of ['git-directory','gitfile','commondir']) test(`prepared tool grant rejects ${change} redirection without changing root pathname`, t => {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'delivery-git-identity-'))), root=join(dir,'target'), other=join(dir,'other');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
  git('init','--quiet',other);
  if(change==='commondir') {
    const source=join(dir,'source');git('init','--quiet',source);
    git('-C',source,'worktree','add','--quiet','--orphan','-b','fixture',root);
  } else if(change==='gitfile') git('init','--quiet','--separate-git-dir='+join(dir,'metadata'),root);
  else git('init','--quiet',root);
  const c=config();c.projects.tools=dir;
  const t0=c.deliveryEvolution.targets[1];Object.assign(t0,{repair:true,repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(c,'tools',root)});
  const request={...plugin,repositoryDigest:t0.repositoryDigest,action:'repair'};
  const check=prepareDeliveryGrant(c,request);assert.ok(check?.(request));
  if(change==='git-directory'){
    renameSync(join(root,'.git'),join(dir,'old-metadata'));renameSync(join(other,'.git'),join(root,'.git'));
  } else {
    const pointer=change==='gitfile'?join(root,'.git'):join(git('-C',root,'rev-parse','--absolute-git-dir'),'commondir');
    const old=readFileSync(pointer,'utf8');
    writeFileSync(pointer,(change==='gitfile'?'gitdir: ':'')+join(other,'.git')+'\n'); // overwrite the *same* inode
    assert.notEqual(readFileSync(pointer,'utf8'),old);
  }
  assert.notEqual(deliveryRepositoryDigest(c,'tools',root),t0.repositoryDigest);
  assert.equal(check(request),null);
});

for (const layout of ['empty', 'ordinary', 'split', 'worktree']) test(`prepared Darwin conclusion rechecks the ${layout} index`, t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'delivery-index-'))), root = join(dir,'target');
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const git = (cwd,...args) => execFileSync('git',['-C',cwd,...args],{encoding:'utf8'}).trim();
  mkdirSync(root);
  git(root,'init','--quiet');
  const indexRepo = layout === 'worktree' ? join(dir,'linked') : root;
  if (layout === 'worktree') git(root,'worktree','add','--quiet','--orphan','-b','fixture',indexRepo);
  writeFileSync(join(indexRepo,'helper.mjs'),'export {};\n');
  if (layout !== 'empty') git(indexRepo,'add','helper.mjs');
  if (layout === 'split') git(indexRepo,'update-index','--split-index');
  const shared = layout === 'split' && git(indexRepo,'rev-parse','--path-format=absolute','--shared-index-path');
  const c = config();
  c.projects.tools = dir;
  const target = c.deliveryEvolution.targets[1];
  Object.assign(target,{type:'darwin',repositoryRoot:indexRepo,repositoryDigest:deliveryRepositoryDigest(c,'tools',indexRepo),allowedPaths:['helper.mjs']});
  const request = {...plugin,type:'darwin',repositoryDigest:target.repositoryDigest,action:'publish',publication:channel};
  const prepare = () => prepareDeliveryGrant(c,request,{recheckPaths:true});
  const expected = deliveryTargetGrant(c,request), current = prepare();
  assert.ok(expected);
  assert.deepEqual(current?.(request),expected);
  if (shared) {
    const bytes = readFileSync(shared);
    renameSync(shared,join(dir,'old-index'));
    writeFileSync(shared,bytes);
  } else {
    writeFileSync(join(indexRepo,'notes.txt'),'ordinary staging change\n');
    git(indexRepo,'add','notes.txt');
  }
  assert.equal(current(request),null);
  assert.deepEqual(prepare()?.(request),expected);
});

for (const changed of ['common config', 'new worktree config', 'linked worktree config', 'configured directory alias']) test(`prepared Darwin conclusion rechecks the Git root after ${changed} changes`, t => {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'delivery-worktree-root-'))), repo=join(dir,'repo'), other=join(dir,'other');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const linked=changed==='linked worktree config', perWorktree=linked || changed==='new worktree config';
  const root=linked?join(dir,'linked'):repo, alias=join(dir,'current');
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  mkdirSync(other);execFileSync('git',['init','--quiet',repo]);
  if(linked)execFileSync('git',['-C',repo,'worktree','add','--quiet','--orphan','-b','fixture',root]);
  if(perWorktree)git('config','--local','extensions.worktreeConfig','true');
  if(changed==='configured directory alias'){
    symlinkSync(root,alias);git('config','--local','core.worktree',alias);
  }
  const c=config(); c.projects.tools=dir;
  const target=c.deliveryEvolution.targets[1];
  Object.assign(target,{type:'darwin',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(c,'tools',root),allowedPaths:['helper.mjs']});
  const request={...plugin,type:'darwin',repositoryDigest:target.repositoryDigest,action:'publish',publication:channel};
  const prepare=()=>prepareDeliveryGrant(c,request,{recheckPaths:true});
  const expected=deliveryTargetGrant(c,request), check=prepare();
  assert.ok(expected);assert.deepEqual(check?.(request),expected);
  const common=join(repo,'.git','config'), local=join(git('rev-parse','--absolute-git-dir'),'config.worktree'), before=readFileSync(common);
  if(changed==='common config')git('config','--local','core.worktree',other);
  else if(perWorktree)git('config','--worktree','core.worktree',other);
  else {rmSync(alias);symlinkSync(other,alias);}
  assert.equal(git('rev-parse','--show-toplevel'),other);
  assert.equal(deliveryTargetGrant(c,request),null);
  assert.equal(check(request),null);
  if(changed==='common config')writeFileSync(common,before);
  else if(perWorktree)rmSync(local);
  else {rmSync(alias);symlinkSync(root,alias);}
  assert.deepEqual(prepare()?.(request),expected);
});
