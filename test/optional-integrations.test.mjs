import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { integrationConfig, resolveIntegrations, validateProjectIntegrations, validateIntegrations, validateRunners, integrationHash } from '../packages/god-core/integrations.mjs';
import { assertStateReadable, assertInstallationCompatible } from '../packages/god-core/runtime-compat.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
const config = {projects:{p:'/tmp/p'},integrations:{schema:'darwin-integrations/v1'}};
test('explicit four combinations and per-project override never access plugin files',()=>{
  for(const flux of [false,true])for(const loopx of [false,true]){const g=integrationConfig({...config,integrations:{...config.integrations,flux:{enabled:flux,bin:'/does/not/exist'},loopx:{enabled:loopx,skillRoot:'/missing'}}});const a=resolveIntegrations(g,{}),b=resolveIntegrations(g,{integrations:{flux:{enabled:!flux},loopx:{rules:''}}});assert.equal(a.integrationSnapshot.flux.enabled,flux);assert.equal(a.integrationSnapshot.loopx.enabled,loopx);assert.equal(b.integrationSnapshot.flux.enabled,!flux);assert.equal(a.integrationDigest,integrationHash(a.integrationSnapshot));assert.ok(Object.isFrozen(g.flux));}
  assert.equal(resolveIntegrations(integrationConfig({}),{}).origin,'legacy');
});
test('strict schema, null, unknown fields and UTF8 rule boundaries',()=>{
  for(const v of [null,{}, {schema:'future'}, {...config.integrations,flux:null},{...config.integrations,loopx:{enabled:null}}, {...config.integrations,flux:{apiBase:'https://user:secret@example.com'}},{...config.integrations,unknown:true}])assert.throws(()=>validateIntegrations(v));
  validateIntegrations({...config.integrations,loopx:{rules:'界'.repeat(10922)}});
  assert.throws(()=>validateIntegrations({...config.integrations,loopx:{rules:'界'.repeat(10923)}}));
  assert.throws(()=>validateProjectIntegrations({deliveryRules:null},{},config,'p'));
  const old={integrations:{flux:{enabled:false}},deliveryRules:'keep',releaseTargets:[]};assert.deepEqual(validateProjectIntegrations({},old,config,'p'),old);
  assert.throws(()=>validateRunners([{id:'x',command:'echo wrong'}]));
  assert.equal(validateRunners([{id:'x',command:['/bin/true']}])[0].timeoutMs,600000);
});
test('new ordinary starts freeze, reject drift and replay success before source/default reads',async t=>{
  const f=workbenchFixture(t);f.w.integrationDefaults=integrationConfig(config);const p=await f.w.prepare('p','42','story');
  const input={projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,integrationDigest:p.integrationDigest,prepareHash:p.prepareHash,requestKey:randomUUID()};
  await assert.rejects(f.startModern({...input,integrationDigest:'changed'}),/集成设置/);
  const d=await f.startModern(input);await f.w.idle();const row=f.w.readable(d.id);assert.equal(row.minReader,3);assert.equal(row.integrationSnapshot.flux.enabled,false);assert.equal(row.state,'running');assert.ok(f.calls.length>0);
  f.w.integrationDefaults=integrationConfig({...config,integrations:{...config.integrations,flux:{enabled:true}}});f.provider.read=()=>assert.fail('replay must not read source');
  assert.equal((await f.startModern(input)).id,d.id);await assert.rejects(f.startModern({...input,objectId:'other'}),/不同内容/);
  const changed={...row.integrationSnapshot,flux:{...row.integrationSnapshot.flux,enabled:true}};
  assert.throws(()=>f.w.db.update('delivery',d.id,row.revision,{integrationSnapshot:changed,integrationDigest:integrationHash(changed)}),/不可修改/);
  assert.equal(f.w.executionRow(d.id).id,d.id);
  await assert.rejects(f.w.releases.targets(d.id),/检查和审查/);
  const rel=f.w.db.create('release',{kind:'deploy',deliveryId:d.id,state:'unknown',steps:[]});assert.equal((await f.w.releases.inspect(rel.id)).state,'unknown');
  assert.throws(()=>assertStateReadable(f.store.dir,{readerVersion:1,executionModes:['room/v1']}),/minReader=3/);
  assert.throws(()=>assertInstallationCompatible(f.store.dir,undefined),/minReader=3/);
});
test('Store fence and snapshot creation roll back together; stale project saves retain original',t=>{
  const f=workbenchFixture(t),old=f.w.project('p');
  assert.throws(()=>f.store.atomic(()=>{f.store.saveWork('wb_projects',{...old,integrations:{}},old.revision);throw Error('injected');}),/injected/);
  assert.equal(f.store.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get(),undefined);assert.equal(f.w.project('p').integrations,undefined);
  f.w.saveProject('p',old.revision,{...old,integrations:{flux:{enabled:false}}});
  assert.throws(()=>f.w.saveProject('p',old.revision,{...old,integrations:{flux:{enabled:true}}}),/变化/);
  assert.equal(f.w.project('p').integrations.flux.enabled,false);assert.equal(f.store.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get().value,'2');
});
test('room snapshot, request replay, ABA and failed start preserve transaction boundaries',async t=>{
  const {RoomPreparation}=await import('../packages/god-workflow/room/prepare.mjs');const {RoomStart}=await import('../packages/god-workflow/room/start.mjs');
  const f=workbenchFixture(t);f.w.integrationDefaults=integrationConfig(config);
  for(const a of f.agents){a.configuredModel=async()=> 'fixture';a.resolveModel=async(_id,m)=>m;}
  const prep=new RoomPreparation(f.w),start=new RoomStart(prep),request={projectId:'p',objectId:'42',type:'story',templateId:'default',templateRevision:0};
  const initial=await prep.prepare(request);const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,deliveryRules:'B'});const q=f.w.project('p');f.w.saveProject('p',q.revision,{...q,deliveryRules:''});
  await assert.rejects(start.start({...request,integrationDigest:initial.integrationDigest,prepareHash:initial.prepareHash,requestKey:'aba-room-request'}),/准备内容/);
  const latest=await prep.prepare(request);const input={...request,integrationDigest:latest.integrationDigest,prepareHash:latest.prepareHash,requestKey:'room-freeze-request'};
  const before=f.w.db.all('delivery').length,save=f.store.saveWork.bind(f.store);f.store.saveWork=(table,...args)=>{if(table==='wb_operations')throw Error('injected operation failure');return save(table,...args);};
  await assert.rejects(start.start(input),/injected/);assert.equal(f.w.db.all('delivery').length,before);assert.equal(f.w.db.all('room').length,0);f.store.saveWork=save;
  const result=await start.start(input),d=f.w.readable(result.deliveryId);assert.equal(d.minReader,3);assert.equal(d.integrationSnapshot.flux.enabled,false);
  f.w.integrationDefaults=integrationConfig({...config,integrations:{...config.integrations,flux:{enabled:true}}});assert.equal((await start.start(input)).deliveryId,result.deliveryId);
  await f.w.roomRunner.schedule(d.id);await f.w.idle();assert.ok(f.calls.length>0);
  const attempt=f.w.db.create('attempt',{deliveryId:d.id});assert.equal(attempt.integrationDigest,d.integrationDigest);
  const run=f.store.createRun({id:'bound-run',workflowId:d.id,state:'completed',executionEnded:true});assert.equal(run.minReader,3);assert.equal(run.integrationDigest,d.integrationDigest);
  assert.throws(()=>f.store.updateRun(run.id,{integrationDigest:'wrong'}),/不可修改/);
});
test('global explicit configuration fences even an empty database; runner changes stale preparations',async t=>{
  const f=workbenchFixture(t);const {Store}=await import('../src/store.mjs');const {join}=await import('node:path');
  const state=join(f.dir,'new-state'),store=new Store(state,config);assert.equal(store.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get().value,'2');store.close();
  f.w.integrationDefaults=integrationConfig({...config,releaseRunners:[{id:'r',command:['/bin/true']}]});const p=await f.w.prepare('p','42','story');
  f.w.integrationDefaults=integrationConfig({...config,releaseRunners:[{id:'r',command:['/bin/false']}]});
  await assert.rejects(f.startModern({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,integrationDigest:p.integrationDigest,prepareHash:p.prepareHash,requestKey:randomUUID()}),/集成设置/);
  assert.equal(f.w.db.all('delivery').length,0);
});
test('repair: Flux HTTP query commands reject explicit choices before adapter calls',async t=>{
  const f=workbenchFixture(t),{WorkbenchServer}=await import('../packages/god-core/http.mjs');const s=new WorkbenchServer({gateway:f.gateway});let calls=0;
  f.w.releases.adapter.targets=async()=>{calls++;return[];};f.w.releases.adapter.inspectTarget=async()=>{calls++;return{};};
  f.w.integrationDefaults=integrationConfig(config);
  for(const path of ['/api/flux/targets','/api/flux/target'])await assert.rejects(s.command(path,{projectId:'p',repository:f.repo,environment:'test',job:'job'}),e=>e.code==='integration_disabled');
  assert.equal(calls,0);
  f.w.integrationDefaults=integrationConfig({});await s.command('/api/flux/targets',{projectId:'p',repository:f.repo});assert.equal(calls,1);
});
test('repair: public requirement preparation omits runner argv and internal paths',async t=>{
  const f=workbenchFixture(t),{WorkbenchServer}=await import('../packages/god-core/http.mjs'),s=new WorkbenchServer({gateway:f.gateway});
  f.w.integrationDefaults=integrationConfig({...config,releaseRunners:[{id:'private-runner',command:['/private/internal-runner','PRIVATE_ARGUMENT']}]});
  const publicRow=await s.command('/api/requirements/prepare',{projectId:'p',objectId:'42',type:'story'});
  const text=JSON.stringify(publicRow);assert.doesNotMatch(text,/PRIVATE_ARGUMENT|private-runner|integrationSnapshot|releaseBinding|skillPath|skillRoot|reviewSkillPath/);
  assert.equal(publicRow.integrations.flux.enabled,false);assert.equal(publicRow.integrations.origin,'explicit-v1');assert.equal(typeof publicRow.prepareHash,'string');assert.equal(typeof publicRow.integrationDigest,'string');
  const internal=await f.w.prepare('p','42','story');assert.equal(internal.releaseBinding.runners[0].command[1],'PRIVATE_ARGUMENT');
});
test('repair: review material preference and frozen fallback honor configured skill root',async t=>{
  const f=workbenchFixture(t),fs=await import('node:fs'),{join}=await import('node:path'),home=join(f.dir,'home'),root=join(f.dir,'custom-skills');
  const preferred=join(root,'code-review/SKILL.md'),fallback=join(home,'.codex/skills/code-review/SKILL.md');
  for(const path of [preferred,fallback]){fs.mkdirSync(join(path,'..'),{recursive:true});fs.writeFileSync(path,'review rules');}
  const global=integrationConfig({...config,workbench:{skillRoot:root},integrations:{...config.integrations,loopx:{enabled:true}}},{HOME:home});
  assert.equal(resolveIntegrations(global,{}).integrationSnapshot.loopx.reviewSkillPath,preferred);
  fs.rmSync(preferred);assert.equal(resolveIntegrations(global,{}).integrationSnapshot.loopx.reviewSkillPath,fallback);
  const explicit=integrationConfig({...config,integrations:{...config.integrations,loopx:{enabled:true,reviewSkillPath:preferred}}},{HOME:home});
  assert.equal(resolveIntegrations(explicit,{}).integrationSnapshot.loopx.reviewSkillPath,preferred,'explicit missing path must not silently use fallback');
  const disabled=integrationConfig({...config,workbench:{skillRoot:root}},{HOME:home});assert.equal(resolveIntegrations(disabled,{}).integrationSnapshot.loopx.reviewSkillPath,preferred,'disabled selection never probes missing preferred path');
});
test('repair: target repositories reject missing, non-Git, escape symlinks and canonical duplicates',async t=>{
  const f=workbenchFixture(t),fs=await import('node:fs'),{join}=await import('node:path');
  const cfg={...f.config,releaseRunners:[{id:'r',command:['/bin/true']}]};
  const target={id:'a',repoPath:'.',runnerId:'r',targetName:'t',environment:'test',resource:{authority:'host',namespace:'ns',id:'id'},gitRemote:'https://example.test/repo',endpoint:'https://example.test',rollback:'manual'};
  fs.mkdirSync(join(f.repo,'plain'));fs.symlinkSync(f.dir,join(f.repo,'escape'));fs.symlinkSync(f.repo,join(f.repo,'alias'));
  for(const repoPath of ['missing','plain','escape'])assert.throws(()=>validateProjectIntegrations({releaseTargets:[{...target,repoPath}]},{},cfg,'p'),e=>e.code==='invalid_runner',repoPath);
  assert.throws(()=>validateProjectIntegrations({releaseTargets:[target,{...target,id:'b',repoPath:'alias'}]},{},cfg,'p'),/重复/);
  assert.equal(validateProjectIntegrations({releaseTargets:[{...target,repoPath:'alias'}]},{},cfg,'p').releaseTargets[0].repoPath,'.');
});
test('Flux snapshot never treats command-only project targets or global runners as bound Flux identities',()=>{const g=integrationConfig({...config,integrations:{schema:'darwin-integrations/v1',flux:{enabled:true}},releaseRunners:[{id:'r',command:['/bin/true']}]});const project={releaseTargets:[{id:'command-only',runnerId:'r'}]};const frozen=resolveIntegrations(g,project);assert.deepEqual(frozen.releaseBinding,{providerId:'flux',targets:[],runners:[]});assert.equal(project.releaseTargets.length,1);});
test('resolved inherited settings are validated before new snapshots, including disabled plugins',()=>{
 const invalid={FLUX_API_BASE:['https://user:fixture-secret@example.test/','https://example.test/?token=fixture-token','https://example.test/#fixture','http://example.test/'],FLUX_BIN:['./flux','flux',''],FLUX_SKILL_PATH:['relative/SKILL.md','/fixture/\0bad']};
 for(const [key,values] of Object.entries(invalid))for(const value of values){const env={HOME:'/fixture',[key]:value};
  assert.throws(()=>integrationConfig(config,env),e=>e.code==='invalid_integrations',key);
  const legacy=integrationConfig({},env);assert.equal(resolveIntegrations(legacy,{}).origin,'legacy');
  assert.throws(()=>resolveIntegrations(legacy,{integrations:{flux:{enabled:false},loopx:{enabled:false}}}),e=>e.code==='invalid_integrations',key+' project override');
 }
 for(const workbench of [{skillRoot:'relative'},{reviewSkillPath:'relative/SKILL.md'}]){
  assert.throws(()=>integrationConfig({...config,workbench},{HOME:'/fixture'}),e=>e.code==='invalid_integrations');
  assert.throws(()=>resolveIntegrations(integrationConfig({workbench},{HOME:'/fixture'}),{deliveryRules:''}),e=>e.code==='invalid_integrations');
 }
});
test('explicit safe settings override unused invalid inherited values without dependency probes',()=>{
 const settings={...config,workbench:{skillRoot:'bad',reviewSkillPath:'bad'},integrations:{schema:'darwin-integrations/v1',flux:{enabled:false,bin:'/missing/flux',skillPath:'/missing/flux.md',apiBase:'https://safe.example.test/api/'},loopx:{enabled:false,skillRoot:'/missing/skills',reviewSkillPath:'/missing/review.md'}}};
 const g=integrationConfig(settings,{HOME:'/fixture',FLUX_BIN:'bad',FLUX_SKILL_PATH:'bad',FLUX_API_BASE:'https://user:fixture-secret@example.test/?token=fixture-token'}),s=resolveIntegrations(g,{});
 assert.equal(s.integrationSnapshot.flux.apiBase,'https://safe.example.test/api/');assert.doesNotMatch(JSON.stringify(s),/fixture-secret|fixture-token/);
 const valid=resolveIntegrations(integrationConfig(config,{HOME:'/fixture',FLUX_BIN:'/missing/flux',FLUX_SKILL_PATH:'/missing/flux.md',FLUX_API_BASE:'https://safe.example.test/api/'}),{});assert.equal(valid.integrationSnapshot.flux.bin,'/missing/flux');
});
test('project adoption of inherited credential URL fails before delivery persistence',async t=>{
 const f=workbenchFixture(t);f.w.integrationDefaults=integrationConfig({}, {HOME:'/fixture',FLUX_API_BASE:'https://user:fixture-secret@example.test/?token=fixture-token'});
 const p=f.w.project('p');f.w.db.update('project',p.id,p.revision,{integrations:{flux:{enabled:false},loopx:{enabled:false}}});
 await assert.rejects(f.w.prepare('p','42','story'),e=>e.code==='invalid_integrations'&&!/fixture-secret|fixture-token/.test(e.message));
 assert.equal(f.w.db.all('delivery').length,0);assert.equal(f.w.db.all('attempt').length,0);assert.equal(f.calls.length,0);
});
