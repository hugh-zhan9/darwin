import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,realpathSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { integrationConfig } from '../packages/god-core/integrations.mjs';
import { Releases } from '../packages/god-workflow/releases.mjs';
import { freezeRunnerBinding } from '../packages/god-workflow/release-preparation.mjs';
import { resourceKey,releaseTarget } from '../packages/god-integrations/release-target.mjs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync,spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { hash } from '../packages/god-workflow/store.mjs';
import { FindingRouting,findingAcceptanceRef } from '../packages/god-workflow/finding-routing.mjs';
import { deliveryRepositoryDigest } from '../src/delivery-evolution-policy.mjs';
import { CommandReleases,runnerIdentity } from '../packages/god-integrations/command-release.mjs';
import { FluxReleases } from '../packages/god-integrations/flux.mjs';

const bad='export const a = ;\n', good='export const a = 1;\n';
async function failedCheck(t,{separate=false,noGrant=false,publication=false,both=false,secondAssertion=false,companion=false,uncommittedFault=false,twoFindings=false}={}){
  const f=workbenchFixture(t),file=separate?'other.mjs':'original.mjs',store=f.store,w=f.w;
  f.config.maxConcurrentPerAgent=2;
  const scratch=join(f.dir,'scratch'),entry=join(f.dir,'fixture-executor');mkdirSync(scratch,{mode:0o700});
  const program=`#!/bin/bash\nset -eu\nfile=original.mjs; if [[ -f other.mjs ]]; then file=other.mjs; fi\nprintf '%s' '{"schema":"delivery-candidate/v1","nonce":"'"$2"'","changes":[{"path":"'"$file"'","text":${JSON.stringify(good)}}],"artifacts":[]}'\n`;
  writeFileSync(entry,program,{mode:0o500});f.config.configPath=join(f.dir,'owner.json');
  const target={targetId:'app',sourceProject:'p',project:'p',type:'business',repositoryDigest:deliveryRepositoryDigest(f.config,'p',f.repo),repair:!noGrant,executor:{kind:'macos-seatbelt/v1',entry,sha256:hash(program),scratchRoot:scratch}};
  f.config.deliveryEvolution={enabled:true,observeProjects:['p'],targets:[target]};const save=()=>writeFileSync(f.config.configPath,JSON.stringify(f.config),{mode:0o600});save();
  writeFileSync(join(f.repo,'original.mjs'),separate?good:bad);if(separate||both||twoFindings)writeFileSync(join(f.repo,'other.mjs'),uncommittedFault?good:bad);
  if(secondAssertion)writeFileSync(join(f.repo,'second.mjs'),"throw Error('repository runner must never execute');\n");
  const platform=publication?await qaPlatform(t,f):{};const testTarget={provider:'command',targetId:'test',environment:'test',resource:{authority:'fixture',namespace:'t',id:'s'},gitRemote:platform.remote,endpoint:platform.testEndpoint??'http://127.0.0.1:1/',providerRef:{runnerId:'publish',targetName:'service'}};
  writeFileSync(join(f.repo,'env.json'),JSON.stringify(publication?{schema:'e2e-environment/v2',environment:'test',targets:[{target:testTarget,endpoint:testTarget.endpoint}]}:{environment:'test',targets:[{host:'fixture',tenant:'fixture',environment:'test',job:'job',serviceId:'app',endpoint:'http://127.0.0.1:1/'}]}));f.git(['add','.']);f.git(['commit','-qm','private baseline']);
  let p=w.project('p');w.saveProject('p',p.revision,{...p,verificationCommands:(both||twoFindings?[file,'other.mjs']:[file]).map(path=>[realpathSync(process.execPath),'--check',path])});p=await w.prepare('p','42','story');let d=await f.startModern({...p,projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID()});await w.idle();
  await f.finish(d.id);d=await f.finish(d.id);await w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approve fixture design',requestKey:randomUUID()});await w.idle();
  if(uncommittedFault)writeFileSync(join(w.row(d.id).workspaces[0].path,file),bad);
  const scenarios=[{id:'original',requirement:'original assertion',expected:{value:1}},...(companion?[{id:'companion',requirement:'second assertion in the same approved command',expected:{value:1}}]:[])];await f.finish(d.id,{extra:{acceptance:{reason:'test fixture',commands:[{runner:'original.mjs',interpreter:'node',args:[],environmentFile:'env.json',scenarios},...(twoFindings?[{runner:'other.mjs',interpreter:'node',args:[],environmentFile:'env.json',scenarios:[{id:'other',requirement:'other fault',expected:{value:1}}]}]:[]),...(secondAssertion?[{runner:'second.mjs',interpreter:'node',args:[],environmentFile:'env.json',scenarios:[{id:'second',requirement:'independent original assertion',expected:{value:1}}]}]:[])]}}});
  d=w.row(d.id);assert.equal(d.stage,'verify');assert.equal(d.state,'blocked');const key=store.deliveryFindings.list(d.id).items.find(x=>x.actual==='exit:1').evidenceRef;
  if(separate||both){target.separateFindings=[{acceptanceRef:findingAcceptanceRef(d),faultDigest:hash(['node-syntax/v1','other.mjs',hash(bad)]),scenarios:[{id:'original',requirement:'original assertion',expected:{value:1}}]}];save();}
  const routing=new FindingRouting(w),writes=()=>f.calls.filter(c=>c.method==='create'&&c.mode==='write').length;
  return {...f,...platform,file,d,key,target,save,writes,route:()=>routing.route(key,'business')};
}
for(const separate of [false,true])test(`real host check routes once through the isolated business owner, separate=${separate}`,async t=>{
  const f=await failedCheck(t,{separate}),before=f.writes(),found=f.route();assert.ok(found?.repairRef);await f.w.idle();
  const child=f.w.db.all('delivery').find(x=>x.repairRef===found.repairRef),owner=separate?child:f.w.row(f.d.id);
  assert.ok(owner?.businessRepair,'a claimed business repair must reach the delivery owner');assert.equal(owner.minReader,4);
  if(separate){assert.equal(f.w.row(f.d.id).active,true);assert.notEqual(child.sourceKey,f.d.sourceKey);assert.notEqual(child.workspaces[0].path,f.d.workspaces[0].path);assert.equal(child.autoRelease.enabled,false);assert.equal(readFileSync(join(f.d.workspaces[0].path,f.file),'utf8'),bad);const provider=f.provider.read;f.provider.read=()=>assert.fail('local source contacted parent provider');try{await f.w.sourceCurrent(child);}finally{f.provider.read=provider;}}
  if(separate){assert.equal(owner.approvalReady,true);assert.equal(f.store.runRecords().filter(r=>r.repairRef===found.repairRef).length,0);await f.w.decide(owner.id,{expectedRevision:owner.revision,approveImplementation:true,note:'approve independent regression',requestKey:randomUUID()});await f.w.idle();}
  const runs=f.store.runRecords().filter(r=>r.repairRef===found.repairRef);assert.equal(runs.length,1);assert.equal(runs[0].purpose,'delivery-repair');assert.ok(runs[0].repairHandoff?.candidateDigest,JSON.stringify(runs[0]));assert.equal(readFileSync(join(owner.workspaces[0].path,f.file),'utf8'),good);assert.equal(f.writes(),before);
  f.route();await f.w.idle();assert.equal(f.store.runRecords().filter(r=>r.repairRef===found.repairRef).length,1);assert.equal(f.store.deliveryFindings.finding(found.id).progress,'claimed');
});
test('a checked but ungranted target has no writable child or repair run',async t=>{const f=await failedCheck(t,{separate:true,noGrant:true});assert.equal(f.route().owner,'pending');await f.w.idle();assert.equal(f.w.db.all('delivery').length,1);assert.equal(f.store.runRecords().filter(r=>r.purpose==='delivery-repair').length,0);});

for(const provider of ['command','flux'])for(const revoke of [true,false])test(`${provider}: approval read cannot carry revoked write authority, revoke=${revoke}`,async t=>{
  const f=workbenchFixture(t),commit=f.git(['rev-parse','HEAD']),calls=[];let allowed=true;
  const runner={id:'runner',command:[realpathSync('/usr/bin/true')],timeoutMs:1000,supportsApproval:true};
  const ref={host:'fixture',tenant:'t',environment:'qa',job:'app',serviceId:'s'},target=provider==='command'?{provider,targetId:'s',environment:'qa',resource:{authority:'fixture',namespace:'t',id:'s'},gitRemote:'https://example.invalid/app',providerRef:{runnerId:'runner',targetName:'app'}}:ref;
  const adapter=provider==='command'?new CommandReleases({command:async(args)=>{const q=JSON.parse(readFileSync(args.at(-1)));calls.push(q.action);if(q.action==='inspect-operation')allowed=!revoke;writeFileSync(q.reportPath,JSON.stringify({schema:'darwin-release-report/v1',...Object.fromEntries(['operationId','requestId','target','commit','action'].map(k=>[k,q[k]])),observedAt:Date.now(),source:'fixture',state:q.action==='inspect-operation'?'approval_required':'deployed',effectsKnown:true,canExecute:true,versions:[{commit,observedAt:Date.now(),source:'fixture'}]}));}}):new FluxReleases({bin:process.execPath,cli:async(_bin,args)=>{calls.push(args[1]);if(args[1]==='status')allowed=!revoke;return {job_name:'app',commit,environment:'qa',status:'done',approval:{request:{requestId:'request'},canExecute:true}};}});
  const step={target,runner,runnerDigest:runnerIdentity(runner),commit,branch:'feature',requestId:'request',operationId:'operation',cwd:f.repo};
  const submit=()=>adapter.executeApproved(step,{beforeSubmit(){assert.ok(allowed,'revoked');return true;}});
  if(revoke)await assert.rejects(submit,/revoked/);else assert.equal((await submit()).state,'deployed');assert.equal(calls.length,revoke?1:2);
});

// A private bare remote, a deployment runner and an independently bound HTTP
// assertion runner. Nothing injects a verified delivery, commit or release state.
async function qaPlatform(t,f){
  const version=join(f.dir,'qa-version'),testVersion=join(f.dir,'test-version'),calls=join(f.dir,'calls'),mode=join(f.dir,'fixture-mode');writeFileSync(version,'old');writeFileSync(testVersion,'old-test');writeFileSync(mode,'ok');writeFileSync(calls,'');
  const server=createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(req.url.endsWith('/version')?{commit:readFileSync(req.url.startsWith('/test/')?testVersion:version,'utf8')}:{value:readFileSync(mode,'utf8')==='wrong'?2:req.headers['x-fixture-id']==='B-only'&&readFileSync(mode,'utf8')==='second-failed'?0:1}));});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>server.close(ok)));
  const endpoint=`http://127.0.0.1:${server.address().port}/qa/original`,testEndpoint=endpoint.replace('/qa/','/test/'),remote=join(f.dir,'remote.git');execFileSync('git',['init','--bare','-q',remote]);f.git(['remote','add','origin',remote]);
  const deploy=join(f.dir,'deploy.mjs'),assertion=join(f.dir,'assertion.mjs');
  writeFileSync(deploy,`import fs from 'node:fs';const q=JSON.parse(fs.readFileSync(process.argv.at(-1)));fs.appendFileSync(${JSON.stringify(calls)},q.action+' '+q.target.environment+'\\n');const version=q.target.environment==='test'?${JSON.stringify(testVersion)}:${JSON.stringify(version)},mode=fs.readFileSync(${JSON.stringify(mode)},'utf8'),approval=mode==='approval',absent=mode==='not-sent'&&q.action==='inspect-operation';if(q.action==='deploy'&&!approval){fs.writeFileSync(version,q.commit);if(fs.readFileSync(${JSON.stringify(mode)},'utf8')==='lost-receipt')process.exit(0);}fs.writeFileSync(q.reportPath,JSON.stringify({schema:'darwin-release-report/v1',action:q.action,operationId:q.operationId,target:q.target,state:q.action==='inspect-target'?'target':approval?'approval_required':absent?'failed':'deployed',submitted:!absent,canExecute:approval,effectsKnown:true,observedAt:Date.now(),source:'fixture',gitRemote:q.target.gitRemote,commit:q.commit,requestId:'original-request',versions:[{commit:fs.readFileSync(version,'utf8'),observedAt:Date.now(),source:'qa instance'}]}));`);
  writeFileSync(assertion,`import fs from 'node:fs';const arg=k=>process.argv[process.argv.indexOf(k)+1],e=JSON.parse(fs.readFileSync(arg('--environment'))),[{target,endpoint}]=e.targets,scenarios=JSON.parse(fs.readFileSync(arg('--scenarios'))),mode=fs.readFileSync(${JSON.stringify(mode)},'utf8'),observe=async()=>[{target,commit:(await(await fetch(new URL('version',endpoint))).json()).commit,observedAt:Date.now(),source:'qa instance'}];const before=await observe(),rows=[];for(const {id} of scenarios){fs.appendFileSync(${JSON.stringify(calls)},'assert '+id+' '+e.environment+'\\n');const fixtures=id==='second'?['B-only']:[];if(fixtures.some(f=>!e.fixtureIds.includes(f)))throw Error('missing fixture grant');const actual=await(await fetch(endpoint,{headers:fixtures.length?{'x-fixture-id':fixtures[0]}:{}})).json();rows.push({id,actual,fixtures:mode==='wrong-data'?['not-authorized']:fixtures,calls:[{protocol:'http',endpoint,method:'GET',response:actual,observedAt:mode==='stale-call'?1:mode==='future-call'?Date.now()+86400000:Date.now()}]});}const after=await observe();if(mode==='wrong-version')after[0].commit='wrong';fs.writeFileSync(arg('--report'),JSON.stringify({schema:'e2e/v2',environment:mode==='test-replay'?'test':e.environment,dataPolicy:'retain',mode:'execute',effectsKnown:true,runId:arg('--run-id'),versions:{before,after},scenarios:rows}));`);
  f.config.releaseRunners=[{id:'publish',command:[process.execPath,deploy],timeoutMs:5000,supportsApproval:true},{id:'assert',command:[process.execPath,assertion],timeoutMs:5000}];f.w.integrationDefaults=integrationConfig({...f.config,integrations:{schema:'darwin-integrations/v1',flux:{enabled:false},loopx:{enabled:false}}});
  const project=f.w.project('p'),targets=['test','qa','production'].map(environment=>({id:environment,repoPath:'.',runnerId:'publish',targetName:'service',environment,resource:{authority:'fixture',namespace:'t',id:'s'},gitRemote:remote,endpoint:environment==='test'?testEndpoint:endpoint,rollback:'fixture'}));
  f.w.saveProject('p',project.revision,{...project,releaseTargets:targets});
  return {mode,calls,remote,version,endpoint,testVersion,testEndpoint};
}
async function finishReviews(f){const d=f.w.row(f.d.id),children=f.w.db.all('attempt').filter(a=>a.parentAttemptId===d.activeAttemptId);assert.equal(children.length,2,d.error);for(const a of children){const agent=f.gateway.agents.get(a.backend),thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1),text=JSON.stringify({summary:a.axis,document:'independent fixture review',verdict:'pass',questions:[]});turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';await agent.eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text});await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});}await f.w.idle();assert.equal(f.w.row(d.id).state,'verified');}
function authorizeQA(f,{data=true,environment='qa',pipeline=false}={}){const d=f.w.row(f.d.id),binding=pipeline?freezeRunnerBinding(d.releaseBinding):d.releaseBinding,t=binding.targets.find(t=>t.environment===environment),target=releaseTarget({provider:'command',targetId:t.id,environment:t.environment,gitRemote:t.gitRemote,resource:t.resource,endpoint:t.endpoint,providerRef:{runnerId:t.runnerId,targetName:t.targetName}}),runner=binding.runners.find(r=>r.id==='publish');
 const publication={environment,runnerId:'publish',resourceDigest:hash(resourceKey(target)),bindingDigest:hash([binding,target,runnerIdentity(runner)])};f.target.publications=[publication];const b=Object.values(d.businessRepair)[0];if(data)f.target.regressions=[{environment,bindingDigest:publication.bindingDigest,assertionDigest:hash(b.regression),runnerId:'assert',runnerDigest:runnerIdentity(binding.runners.find(r=>r.id==='assert')),credentialUse:'none',fixtureIds:[],dataPolicy:'retain',endpoint:t.endpoint}];f.save();}
for(const outcome of ['ok','wrong','test-replay','wrong-version','wrong-data','no-data'])test('real reviewed repair / exact QA deployment and assertion: '+outcome,async t=>{
 const f=await failedCheck(t,{publication:true}),finding=f.route();await f.w.idle();await finishReviews(f);const {w}=f,id=f.d.id;
 f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);const gitInput=push=>({expectedRevision:w.row(id).revision,message:'reviewed private fix',push});
 assert.throws(()=>w.gitChanges.prepare(id,gitInput(true)),/远端|授权/);const local=w.gitChanges.prepare(id,gitInput(false));await w.gitChanges.confirm(local.id,{expectedRevision:local.revision,payloadHash:local.payloadHash});assert.equal(w.db.get('release',local.id).state,'completed');
 authorizeQA(f,{data:outcome!=='no-data'});const release=targetIds=>w.releases.prepare(id,{expectedRevision:w.row(id).revision,targetIds,changeContent:'fixture'});await assert.rejects(()=>release(['production']),/授权|目标/);assert.equal(readFileSync(f.calls,'utf8'),'');
 writeFileSync(f.mode,outcome);const row=await release(['qa']);await w.releases.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});await w.idle();const d=w.row(id),r=w.releases.row(row.id),progress=f.store.deliveryFindings.finding(finding.id).progress;
 assert.equal(readFileSync(f.version,'utf8'),r.steps[0].commit);assert.equal(progress,outcome==='ok'?'resolved':'deployed',JSON.stringify([d.error,d.summary,r.error]));assert.notEqual(d.state,'completed','QA regression is not the adopted test acceptance');if(outcome==='ok')assert.equal(r.acceptanceState,'passed');assert.ok(!readFileSync(f.calls,'utf8').includes('production'));
 if(outcome==='wrong'){const o=f.store.deliveryFindings.list(id).items.find(x=>x.actual==='assertion_failed');assert.ok(o);const a=new FindingRouting(w);a.attachRepair(o.evidenceRef);assert.equal(f.store.deliveryFindings.observation(o.evidenceRef).findingId,finding.id);assert.equal(f.store.runRecords().filter(r=>r.businessCandidate).length,1);}
});

test('actual previous reader accepts an unused database but refuses the first business adoption',async t=>{
 const f=await failedCheck(t),dir=join(f.dir,'previous-reader');mkdirSync(dir);const cwd=new URL('..',import.meta.url),base='00e79c20a078e399f4b1d7923265e3a04d5c6c0f';
 // Run the actual old Store constructor in a separate process, not a mocked reader capability.
 const old=execFileSync('git',['archive',base,'src','packages/god-core','package.json'],{cwd,maxBuffer:16*1024*1024});execFileSync('tar',['-x','-C',dir],{input:old});
 const inspect=()=>spawnSync(process.execPath,['--input-type=module','-e',`import {Store} from ${JSON.stringify(pathToFileURL(join(dir,'src/store.mjs')).href)};new Store(process.argv[1],JSON.parse(process.argv[2])).close()`,f.config.stateDir,JSON.stringify(f.config)],{cwd:dir,encoding:'utf8'});const previous=inspect();assert.equal(previous.status,0,previous.stderr);f.route();await f.w.idle();const refused=inspect();assert.equal(refused.status,1);assert.match(refused.stderr,/minReader=4，目标 reader=3/);
});


async function roomFailure(t,{publication=false,twoFindings=false}={}){
 const {reviewing}=await import('./fixtures/dark-room-review.mjs');const file='original.mjs',scenarios=[{id:'original',requirement:'original assertion',expected:{value:1}}];
 const plans=[{runner:file,scenarios},...(twoFindings?[{runner:'other.mjs',scenarios:[{id:'other',requirement:'other assertion',expected:{value:1}}]}]:[])];let platform,target;const checks=plans.map(p=>[realpathSync(process.execPath),'--check',p.runner]);const f=await reviewing(t,{checks,acceptance:{reason:'fixture',commands:plans.map(p=>({...p,interpreter:'node',args:[],environmentFile:'test-endpoint.json'}))},checked:false,async beforeStart(f){
  const scratch=join(f.dir,'scratch'),entry=join(f.dir,'entry'),src=`#!/bin/bash\nfile=original.mjs; if [[ -f other.mjs ]]; then file=other.mjs; fi\nprintf '%s' '{"schema":"delivery-candidate/v1","nonce":"'"$2"'","changes":[{"path":"'"$file"'","text":${JSON.stringify(good)}}],"artifacts":[]}'\n`;
  mkdirSync(scratch,{mode:0o700});writeFileSync(entry,src,{mode:0o500});f.config.configPath=join(f.dir,'owner.json');f.config.deliveryEvolution={enabled:true,observeProjects:['p'],targets:[{sourceProject:'p',project:'p',targetId:'app',type:'business',repositoryDigest:deliveryRepositoryDigest(f.config,'p',f.repo),repair:true,executor:{kind:'macos-seatbelt/v1',entry,sha256:hash(src),scratchRoot:scratch}}]};if(publication){
   platform=await qaPlatform(t,f);const project=f.w.project('p');f.w.saveProject('p',project.revision,{...project,verificationCommands:checks});const binding=f.w.effectiveIntegrations(f.w.project('p')).releaseBinding,tgt=binding.targets.find(t=>t.environment==='test');target=releaseTarget({provider:'command',targetId:tgt.id,environment:'test',gitRemote:tgt.gitRemote,resource:tgt.resource,endpoint:tgt.endpoint,providerRef:{runnerId:tgt.runnerId,targetName:tgt.targetName}});
   const runner=binding.runners.find(r=>r.id===tgt.runnerId),grant={environment:'test',runnerId:runner.id,resourceDigest:hash(resourceKey(target)),bindingDigest:hash([binding,target,runnerIdentity(runner)])},policy=f.config.deliveryEvolution.targets[0];policy.publications=[grant];policy.regressions=plans.map(p=>({environment:'test',bindingDigest:grant.bindingDigest,assertionDigest:hash(p.scenarios),runnerId:'assert',runnerDigest:runnerIdentity(binding.runners.find(r=>r.id==='assert')),credentialUse:'none',fixtureIds:[],dataPolicy:'retain',endpoint:tgt.endpoint}));
  };writeFileSync(f.config.configPath,JSON.stringify(f.config),{mode:0o600});
 },write(f,a){for(const p of plans)writeFileSync(join(a.cwd,p.runner),bad);writeFileSync(join(a.cwd,'test-endpoint.json'),JSON.stringify(publication?{environment:'test',schema:'e2e-environment/v2',targets:[{target,endpoint:target.endpoint}]}:{environment:'test',targets:[{environment:'test',endpoint:'http://127.0.0.1:1/',host:'platform',tenant:'tenant',job:'job',serviceId:'s'}]}));}});
 return {...f,platform};
}
test('room coordinator owns the retry; returned member candidate still needs separate integration',async t=>{
 const file='original.mjs',f=await roomFailure(t),o=f.store.deliveryFindings.list(f.id).items.find(x=>x.actual==='exit:1'),routing=new FindingRouting(f.w),found=routing.route(o.evidenceRef,'business');assert.equal(found?.owner,'original_delivery');const run=()=>f.store.runRecords().filter(r=>r.repairRef===found.repairRef);assert.deepEqual(run(),[]);
 const task=f.w.db.get('roomTask','write-one'),a=f.active().find(x=>x.purpose==='coordinate');assert.equal(task.repairRef,found.repairRef);const native=f.calls.filter(c=>c.method==='start').length;
 await f.finish(a,f.plan([{type:'request_retry',taskId:task.id,failureEvidenceIds:[task.checkFailureId],reason:'repair original syntax',repairInstructions:'use same assertion'}]));const rows=run();assert.equal(rows.length,1,JSON.stringify(f.row().lastPlanRejection));assert.ok(rows[0].repairHandoff,JSON.stringify([rows,f.row().error]));assert.equal(f.w.db.get('roomTask',task.id).state,'reported');assert.equal(readFileSync(join(f.row().workspaces[0].path,file),'utf8'),bad);assert.ok(f.calls.slice(native).every(c=>c.mode!=='write'));
 const c=f.w.db.get('roomTask',task.id).activeCandidateId;const coordinator=f.active().find(x=>x.purpose==='coordinate');await f.finish(coordinator,f.plan([f.request([c])]));assert.equal(readFileSync(join(f.row().workspaces[0].path,file),'utf8'),good);assert.equal(f.store.deliveryFindings.finding(found.id).progress,'claimed');
});

for(const revoke of ['no','queued','after-commit'])test('private exact Git destination: '+revoke,async t=>{
 const f=await failedCheck(t,{publication:true}),found=f.route();await f.w.idle();await finishReviews(f);authorizeQA(f);f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);const w=f.w,id=f.d.id;
 const row=w.gitChanges.prepare(id,{expectedRevision:w.row(id).revision,push:true,message:'approved private ref'});const original=w.gitChanges.step.bind(w.gitChanges),disable=()=>{f.target.publications=[];f.save();};
 if(revoke==='after-commit')w.gitChanges.step=(id,i,patch)=>{const next=original(id,i,patch);if(patch.state==='committed')disable();return next;};
 if(revoke==='queued'){const apply=w.gitChanges.apply.bind(w.gitChanges);w.gitChanges.apply=key=>{disable();return apply(key);};}
 const submitted=w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});if(revoke==='no')await submitted;else await assert.rejects(submitted);
 const r=w.db.get('release',row.id),ref='refs/heads/'+row.steps[0].branch,head=spawnSync('git',['--git-dir='+f.remote,'show-ref','--hash',ref],{encoding:'utf8'}).stdout.trim();assert.equal(head,revoke==='no'?r.steps[0].commit:'');assert.equal(r.steps[0].state,{no:'pushed',queued:'pending','after-commit':'committed'}[revoke]);assert.equal(f.store.deliveryFindings.finding(found.id).progress,revoke==='queued'?'claimed':'committed');if(revoke==='after-commit')assert.equal(r.pushNotSent,true);
});
test('lost receipts: recover and inspect only the original private push and deployment',async t=>{
 const f=await failedCheck(t,{publication:true}),found=f.route(),w=f.w,id=f.d.id;
 await w.idle();await finishReviews(f);authorizeQA(f);
 f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);
 const gitOwner=w.gitChanges,row=gitOwner.prepare(id,{expectedRevision:w.row(id).revision,push:true,message:'private lost receipt'}),step=row.steps[0];
 const bin=join(f.dir,'fixture-bin'),counter=join(bin,'pushes');mkdirSync(bin,{mode:0o700});writeFileSync(counter,'');
 const realGit=execFileSync('/usr/bin/which',['git'],{encoding:'utf8'}).trim();
 // Count every push invocation (even a no-op). Run the real local transport first,
 // then drop its success response. Never alter the production Git client or ledger.
 writeFileSync(join(bin,'git'),`#!/bin/bash\nfor arg in "$@"; do if [[ "$arg" == push ]]; then printf 'send\\n' >> ${JSON.stringify(counter)}; ${JSON.stringify(realGit)} "$@" || exit $?; exit 75; fi; done\nexec ${JSON.stringify(realGit)} "$@"\n`,{mode:0o700});
 const previous=process.env.PATH;process.env.PATH=bin+':'+previous;
 try{
  await assert.rejects(gitOwner.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash}));await w.idle();
  const current=()=>w.db.get('release',row.id),r=current(),commit=r.steps[0].commit,ref='refs/heads/'+step.branch;
  const bare=(...args)=>execFileSync(realGit,['--git-dir='+f.remote,...args],{encoding:'utf8'}).trim();
  assert.equal(r.state,'unknown');assert.equal(r.pushNotSent,undefined);assert.equal(r.steps[0].state,'committed');assert.equal(bare('rev-parse',ref),commit);
  bare('update-ref','refs/heads/unrelated/'+step.branch,commit);bare('update-ref','-d',ref,commit);w.recover();await w.idle();await gitOwner.inspect(row.id);
  assert.equal(current().state,'unknown');assert.equal(f.store.deliveryFindings.finding(found.id).progress,'committed');
  for(const o of r.owners)assert.ok(w.db.ownership.valid(o.resource_key,'release',row.id,o.generation));
  bare('update-ref',ref,step.head);await gitOwner.inspect(row.id);assert.equal(current().state,'unknown');bare('update-ref',ref,commit,step.head);assert.equal((await gitOwner.inspect(row.id)).state,'completed');assert.equal(readFileSync(counter,'utf8'),'send\n');
  assert.equal(f.store.deliveryFindings.finding(found.id).progress,'committed');
 }finally{process.env.PATH=previous;}
 const releases=w.releases,preview=await releases.prepare(id,{expectedRevision:w.row(id).revision,targetIds:['qa'],changeContent:'private QA lost receipt'});
 writeFileSync(f.mode,'lost-receipt');await releases.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash});await w.idle();
 const current=()=>releases.row(preview.id),original=current(),deployCount=()=>readFileSync(f.calls,'utf8').split('\n').filter(x=>x==='deploy qa').length;
 assert.equal(original.state,'unknown');assert.equal(readFileSync(f.version,'utf8'),original.steps[0].commit);assert.equal(deployCount(),1);
 w.recover();await w.idle();writeFileSync(f.version,'different-instance-version');await releases.inspect(preview.id);
 assert.equal(current().state,'unknown');assert.equal(f.store.deliveryFindings.finding(found.id).progress,'committed');
 for(const o of original.owners)assert.ok(w.db.ownership.valid(o.resource_key,'release',preview.id,o.generation));
 writeFileSync(f.version,original.steps[0].commit);await releases.inspect(preview.id);assert.equal(current().state,'deployed');assert.equal(current().steps[0].receipt.operationId,original.steps[0].operationId);assert.equal(deployCount(),1);
 assert.notEqual(w.row(id).state,'completed');assert.equal(current().acceptanceAttemptId,undefined);
});
test('duplicate durable claim is consumed once; obsolete source never reopens a repair',async t=>{
 const f=await failedCheck(t,{separate:true}),routing=new FindingRouting(f.w),s=routing.source(f.key),p=routing.verify(s,'business'),db=f.store.deliveryFindings;
 const linked=db.attribute(f.key,p.attr).finding,claimed=db.claim(linked.id,linked.revision,p.owner,f.key).finding;
 assert.equal(f.w.db.all('delivery').length,1);routing.adoptClaim(claimed,f.key);new FindingRouting(f.w).adoptClaim(claimed,f.key);await f.w.idle();const children=f.w.db.all('delivery').filter(d=>d.repairRef===claimed.repairRef);assert.equal(children.length,1);const child=children[0];assert.throws(()=>f.w.update(child.id,{businessRepair:{}}),/不可替换/);
 f.setFact({...f.fact(),body:'replacement source'});await assert.rejects(f.w.sourceCurrent(f.w.row(f.d.id)),/新版/);await assert.rejects(f.w.sourceCurrent(child),/依据已变化/);assert.equal(f.store.runRecords().filter(r=>r.repairRef===claimed.repairRef).length,0);
});
test('repair queued behind a slot cannot start after revocation, nor fall through to a normal writer',async t=>{
 const f=await failedCheck(t),w=f.w,before=f.writes(),latch=Promise.withResolvers();f.config.maxConcurrentRuns=1;
 const slot=f.gateway.runs.create({source:'task',backend:'local',project:'p'}),held=f.gateway.runs.schedule(slot,()=>latch.promise);const finding=f.route();
 // The gate is the real Runs queue, not a timer guessing at child startup.
 for(let i=0;!f.gateway.runs.queue.some(j=>j.row.repairRef===finding.repairRef)&&i<100;i++)await new Promise(setImmediate);
 assert.equal(f.gateway.runs.queue.filter(j=>j.row.repairRef===finding.repairRef).length,1);f.target.repair=false;f.save();latch.resolve();await held.done;f.store.updateRun(slot.id,{executionEnded:true});f.gateway.runs.finish(slot.id,'completed');await w.idle();const run=f.store.runRecords().find(r=>r.repairRef===finding.repairRef);assert.equal(run.state,'cancelled');assert.equal(run.repairHandoff,undefined);assert.equal(f.writes(),before);assert.equal(readFileSync(join(f.d.workspaces[0].path,f.file),'utf8'),bad);
});


test('one delivery encounters both defects; a second owner cannot claim the independent child',async t=>{
 const f=await failedCheck(t,{both:true}),w=f.w,original=f.route();await w.idle();assert.equal(original.owner,'original_delivery');
 const parent=w.row(f.d.id),keys=f.store.deliveryFindings.list(parent.id).items.filter(o=>o.actual==='exit:1').map(o=>o.evidenceRef);assert.equal(keys.length,2,parent.error);
 const other=keys.find(k=>k!==f.key),routing=new FindingRouting(w),independent=routing.route(other,'business');await w.idle();assert.equal(independent.owner,'independent_repair');
 const children=w.db.all('delivery').filter(d=>d.repairRef===independent.repairRef);assert.equal(children.length,1);const child=w.row(children[0].id);await w.decide(child.id,{expectedRevision:child.revision,approveImplementation:true,note:'independent fix only',requestKey:randomUUID()});await w.idle();
 for(const [d,first,second] of [[parent,good,bad],[child,bad,good]]){assert.equal(readFileSync(join(d.workspaces[0].path,'original.mjs'),'utf8'),first);assert.equal(readFileSync(join(d.workspaces[0].path,'other.mjs'),'utf8'),second);}
 assert.deepEqual(f.store.runRecords().filter(r=>r.businessCandidate).map(r=>r.workflowId).sort(),[child.id,parent.id].sort());
});

test('independent child promotes only its exact existing test branch and proves its original assertion',async t=>{
 const f=await failedCheck(t,{separate:true,publication:true}),w=f.w,found=f.route();await w.idle();const child=w.db.all('delivery').find(d=>d.repairRef===found.repairRef);
 f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);f.git(['push',f.remote,'HEAD:refs/heads/test']);
 await w.decide(child.id,{expectedRevision:child.revision,approveImplementation:true,note:'approve isolated test delivery',requestKey:randomUUID()});await w.idle();const context={...f,d:child};await finishReviews(context);
 authorizeQA(context,{environment:'test',pipeline:true});const auto=w.autoRelease.test,preview=await auto.preview(child.id,{expectedRevision:w.row(child.id).revision});
 auto.confirm(child.id,{previewId:preview.id,expectedRevision:preview.revision,payloadHash:preview.payloadHash,requestKey:randomUUID()});await w.idle();
 const done=w.row(child.id);assert.equal(done.state,'completed',JSON.stringify([done.stage,done.summary,done.error,done.autoRelease,done.acceptanceReleaseId&&w.releases.row(done.acceptanceReleaseId).error]));const deployed=w.releases.row(done.acceptanceReleaseId);assert.equal(deployed.steps[0].target.environment,'test');assert.equal(deployed.steps[0].commit,execFileSync('git',['--git-dir='+f.remote,'rev-parse','refs/heads/test'],{encoding:'utf8'}).trim());assert.equal(readFileSync(f.testVersion,'utf8'),deployed.steps[0].commit);assert.equal(f.store.deliveryFindings.finding(found.id).progress,'resolved');assert.equal(w.row(f.d.id).active,true);
});


test('a changed code baseline cannot reopen an original repair or smuggle work into a child',async t=>{
 for(const separate of [false,true]){
  const f=await failedCheck(t,{separate}),w=f.w;
  if(!separate)writeFileSync(join(f.d.workspaces[0].path,'main.txt'),'later work');
  const found=f.route();await w.idle();assert.ok(found?.repairRef);
  if(separate){const child=w.db.all('delivery').find(d=>d.repairRef===found.repairRef);writeFileSync(join(child.workspaces[0].path,'extra.txt'),'not part of the repair');await w.decide(child.id,{expectedRevision:child.revision,approveImplementation:true,note:'original fix only',requestKey:randomUUID()});await w.idle();}
  assert.equal(f.store.runRecords().filter(r=>r.repairRef===found.repairRef).length,0);assert.equal(w.releases.list(f.d.id).length,0);
 }
});


test('simultaneous independent workflow connections create one child and one worktree',async t=>{
 const f=await failedCheck(t,{separate:true}),gate=new Int32Array(new SharedArrayBuffer(4));
 const modules=['../src/store.mjs','../packages/god-workflow/service.mjs','../packages/god-workflow/finding-routing.mjs'].map(m=>import.meta.resolve(m));
 const spawn=()=>new Worker(`const {parentPort,workerData}=require('node:worker_threads');(async()=>{
  const {config,key,gate,modules}=workerData,[{Store},{Workflow},{FindingRouting}]=await Promise.all(modules.map(m=>import(m)));
  const store=new Store(config.stateDir,config),w=new Workflow({gateway:{config,store,safeError:String},sources:{}}),routing=new FindingRouting(w),atomic=store.atomic.bind(store);
  store.atomic=(fn,options)=>{if(options?.prepareFindingWrite){parentPort.postMessage('ready');if(Atomics.wait(gate,0,0,10000)==='timed-out')throw Error('no peer');}return atomic(fn,options);};
  try{const f=routing.route(key,'business');await w.idle();parentPort.postMessage(f.repairRef);}finally{w.close();store.close();}
 })().catch(e=>{throw e;});`,{eval:true,workerData:{config:f.config,key:f.key,gate,modules}});
 const workers=[];t.after(()=>Promise.all(workers.map(w=>w.terminate())));for(let i=0;i<2;i++){const w=spawn();workers.push(w);assert.deepEqual(await once(w,'message'),['ready']);}const exits=Promise.all(workers.map(w=>once(w,'exit')));
 const refs=Promise.all(workers.map(w=>once(w,'message')));Atomics.store(gate,0,1);Atomics.notify(gate,0);
 const [[first],[second]]=await refs;assert.equal(first,second);assert.deepEqual(await exits,[[0],[0]]);const children=f.w.db.all('delivery').filter(d=>d.repairRef===first);assert.equal(children.length,1);assert.equal(children[0].workspaces.length,1);assert.equal(f.git(['worktree','list','--porcelain']).split('worktree ').length-1,3);assert.equal(f.store.runRecords().filter(r=>r.businessCandidate).length,0);
});

test('legacy unrestricted production preview and unknown operation cannot be sent or inspected as a business repair',async t=>{
 const f=await failedCheck(t,{publication:true}),w=f.w,id=f.d.id;f.route();await w.idle();await finishReviews(f);authorizeQA(f);f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);
 const code=w.gitChanges.prepare(id,{expectedRevision:w.row(id).revision,push:false,message:'reviewed fixture'});await w.gitChanges.confirm(code.id,{expectedRevision:code.revision,payloadHash:code.payloadHash});
 const preview=await w.releases.prepare(id,{expectedRevision:w.row(id).revision,targetIds:['qa'],changeContent:'preview fixture'});const {businessObservation,businessAuthority,...step}=preview.steps[0],prod=preview.releaseBinding.targets.find(t=>t.environment==='production');
 const target=releaseTarget({...step.target,targetId:prod.id,environment:prod.environment});
 // These are old-format inputs to recovery and confirm, not completed operations or proof of any external result.
 const {id:ignored,revision,steps,...rest}=preview;
 for(const state of ['prepared','unknown']){const legacy=w.db.create('release',{...rest,state,steps:[{...step,target,state:state==='unknown'?'unknown':'pending'}]});if(state==='prepared')await assert.rejects(w.releases.confirm(legacy.id,{expectedRevision:legacy.revision,payloadHash:legacy.payloadHash}));else{w.recover();await assert.rejects(w.releases.inspect(legacy.id));}assert.equal(w.releases.row(legacy.id).state,state);}
 assert.equal(readFileSync(f.calls,'utf8').includes('production'),false);
});


test('an existing coordinator repair receives evidence, not a new writer or new publication scope',async t=>{
 const f=await roomFailure(t),task=f.w.db.get('roomTask','write-one'),key=f.store.deliveryFindings.list(f.id).items.find(x=>x.actual==='exit:1').evidenceRef;
 await f.finish(f.active().find(a=>a.purpose==='coordinate'),f.plan([{type:'request_retry',taskId:task.id,failureEvidenceIds:[task.checkFailureId],reason:'already assigned',repairInstructions:'repair the original fault'}]));
 const active=f.active().find(a=>a.roomTaskId===task.id);assert.equal(active.active,true);const r=new FindingRouting(f.w),found=r.route(key,'business');assert.equal(found.owner,'original_delivery');await f.w.idle();r.adoptClaim(found,key);
 assert.equal(f.store.businessOwner(found.repairRef),f.id);assert.equal(f.row().businessRepair,undefined);assert.equal(f.w.db.get('attempt',active.id).businessEvidence[found.repairRef],key);assert.equal(f.w.db.get('roomTask',task.id).activeAttemptId,active.id);assert.equal(f.store.runRecords().filter(run=>run.businessCandidate).length,0);
});


async function reviewedRelease(t,options={}){
 const f=await failedCheck(t,{publication:true,...options}),finding=f.route(),w=f.w,id=f.d.id;await w.idle();if(options.twoFindings){const other=f.store.deliveryFindings.list(id).items.find(o=>o.actual==='exit:1'&&o.evidenceRef!==f.key);assert.ok(other);assert.equal(new FindingRouting(w).route(other.evidenceRef,'business')?.owner,'original_delivery');await w.idle();}await finishReviews(f);
 f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);const local=w.gitChanges.prepare(id,{expectedRevision:w.row(id).revision,push:false,message:'reviewed fixture'});await w.gitChanges.confirm(local.id,{expectedRevision:local.revision,payloadHash:local.payloadHash});
 const deploy=async environment=>{const r=await w.releases.prepare(id,{expectedRevision:w.row(id).revision,targetIds:[environment],changeContent:'verify original plan'});await w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await w.idle();return w.releases.row(r.id);};return {...f,deploy,finding};
}
test('original plan: QA regression is not test A/B; B requires its own trusted command and data grant',async t=>{
 const f=await reviewedRelease(t,{secondAssertion:true}),w=f.w,id=f.d.id;authorizeQA(f);const qa=await f.deploy('qa');assert.equal(qa.acceptanceState,'passed');assert.equal(f.store.deliveryFindings.finding(f.finding.id).progress,'resolved');assert.notEqual(w.row(id).state,'completed');
 authorizeQA(f,{environment:'test'});const testRelease=await f.deploy('test');assert.equal(testRelease.acceptanceState,'blocked');assert.notEqual(w.row(id).state,'completed');assert.doesNotMatch(readFileSync(f.calls,'utf8'),/assert second/);
 const command=w.row(id).acceptancePlans[0].commands[1],grant={...f.target.regressions[0],assertionDigest:hash(command.scenarios),commandDigest:hash([0,command]),fixtureIds:['B-only']};f.target.regressions.push(grant);f.save();await w.continue(id,w.row(id).revision);await w.idle();const done=w.row(id),r=w.releases.row(testRelease.id);assert.equal(done.state,'completed',JSON.stringify([done.error,done.summary]));assert.equal(done.acceptanceReleaseId,r.id);assert.equal(r.acceptanceState,'passed');w.acceptance.assertCompleted(done);
 const a=w.db.get('attempt',r.acceptanceAttemptId),reports=w.acceptance.evidence(a).map(e=>e.report);assert.deepEqual(reports.flatMap(r=>r.scenarios.map(s=>[r.environment,s.id,s.passed])),[['test','original',true],['test','second',true]]);assert.doesNotMatch(readFileSync(f.calls,'utf8'),/assert second qa/);
});
for(const readMode of ['approval','not-sent'])test('late approval read cannot clear a newer verified platform receipt or release its resource: '+readMode,async t=>{
 const f=await reviewedRelease(t),w=f.w,id=f.d.id;authorizeQA(f);writeFileSync(f.mode,'approval');const original=await f.deploy('qa'),r=w.releases,key=original.id;assert.equal(original.state,'approval_required');
 const client=r.adapterFor(w.row(id),original),read=client.inspect.bind(client),entered=Promise.withResolvers(),saved=Promise.withResolvers(),allowRead=Promise.withResolvers(),returnOld=Promise.withResolvers();let n=0;
 client.inspect=async step=>{if(++n===1){entered.resolve();await allowRead.promise;return read(step);}writeFileSync(f.mode,readMode);const receipt=await read(step);saved.resolve();await returnOld.promise;return receipt;};
 // An ordinary inspect began before executeApproval entered its in-process execution set.
 const observation=r.inspect(key);await entered.promise;await r.executeApproval(key,r.row(key).revision,0);await saved.promise;
 try{writeFileSync(f.mode,'ok');writeFileSync(f.version,original.steps[0].commit);allowRead.resolve();await observation;const observed=r.row(key);assert.equal(observed.steps[0].state,'deployed');assert.equal(observed.steps[0].receipt.action,'inspect-operation');returnOld.resolve();await w.idle();const final=r.row(key);assert.deepEqual(final,observed,'late denial must not mutate the observed step or enclosing release');for(const o of final.owners)assert.ok(w.db.ownership.valid(o.resource_key,'release',key,o.generation));assert.doesNotMatch(readFileSync(f.calls,'utf8'),/execute-approved/);}finally{allowRead.resolve();returnOld.resolve();}
});

for(const queued of [false,true])test('an observed receipt is not reserved again after delayed target preflight, queued='+queued,async t=>{
 const f=await reviewedRelease(t),w=f.w,r=w.releases;authorizeQA(f);writeFileSync(f.mode,'approval');const row=await f.deploy('qa'),client=r.adapterFor(w.row(f.d.id),row);
 const inspect=client.inspect.bind(client),target=client.target.bind(client),reading=Promise.withResolvers(),observe=Promise.withResolvers(),checking=Promise.withResolvers(),resume=Promise.withResolvers();
 client.inspect=async step=>{reading.resolve();await observe.promise;return inspect(step);};client.target=async step=>{const s=r.row(row.id).steps[0];if(s.state==='approval_submitting'&&(s.pendingLocal===true)===queued){checking.resolve();await resume.promise;}return target(step);};
 const observation=r.inspect(row.id);await reading.promise;try{await r.executeApproval(row.id,r.row(row.id).revision,0);await checking.promise;writeFileSync(f.mode,'ok');writeFileSync(f.version,row.steps[0].commit);observe.resolve();await observation;
  const observed=r.row(row.id);assert.equal(observed.steps[0].state,'deployed');resume.resolve();await w.idle();assert.deepEqual(r.row(row.id),observed);assert.doesNotMatch(readFileSync(f.calls,'utf8'),/execute-approved/);
 }finally{observe.resolve();resume.resolve();}
});

test('cancelling an unsent approval in the Runs queue preserves the observed receipt',async t=>{
 const f=await reviewedRelease(t),w=f.w,r=w.releases,runs=f.gateway.runs;authorizeQA(f);writeFileSync(f.mode,'approval');const row=await f.deploy('qa'),client=r.adapterFor(w.row(f.d.id),row);
 const inspect=client.inspect.bind(client),reading=Promise.withResolvers(),go=Promise.withResolvers(),releaseSlot=Promise.withResolvers(),reserved=Promise.withResolvers();client.inspect=async s=>{reading.resolve();await go.promise;return inspect(s);};const observation=r.inspect(row.id);await reading.promise;
 f.config.maxConcurrentRuns=1;const blocker=runs.create({source:'workflow',workflowId:f.d.id,project:'p',backend:'local',target:f.store.target('owner')});const job=runs.schedule(blocker,async()=>{await releaseSlot.promise;f.store.updateRun(blocker.id,{executionEnded:true});runs.finish(blocker.id,'completed');});assert.equal(job.queued,false);
 const schedule=runs.schedule.bind(runs);runs.schedule=(run,...args)=>{const j=schedule(run,...args);if(run.purpose==='release')reserved.resolve([run.id,j.queued]);return j;};
 try{await r.executeApproval(row.id,r.row(row.id).revision,0);const [runId,queued]=await reserved.promise;assert.equal(queued,true);writeFileSync(f.mode,'ok');writeFileSync(f.version,row.steps[0].commit);go.resolve();await observation;const observed=r.row(row.id);assert.equal(observed.steps[0].state,'deployed');runs.cancel(runId);await w.idle();assert.deepEqual(r.row(row.id),observed);assert.ok(f.store.runRecord(runId).endedAt);r.recover();assert.deepEqual(r.row(row.id),observed,'recovery cannot undo the same observed receipt either');assert.doesNotMatch(readFileSync(f.calls,'utf8'),/execute-approved/);
 }finally{releaseSlot.resolve();go.resolve();await job.done;}
});

test('test delivery cannot complete an A/B plan with only the A grant',async t=>{
 const f=await reviewedRelease(t,{secondAssertion:true}),w=f.w,id=f.d.id;authorizeQA(f,{environment:'test'});
 const [a,b]=w.row(id).acceptancePlans[0].commands;f.target.regressions.push({...f.target.regressions[0],commandDigest:hash([0,a]),assertionDigest:hash(b.scenarios)});f.save();
 const row=await f.deploy('test');assert.notEqual(w.row(id).state,'completed');assert.equal(row.acceptanceState,'blocked');assert.doesNotMatch(readFileSync(f.calls,'utf8'),/assert second/);
});


test('passing test A cannot hide a failing authorized B, nor block recording the proven repair',async t=>{
 const f=await reviewedRelease(t,{secondAssertion:true}),w=f.w,id=f.d.id;authorizeQA(f,{environment:'test'});const b=w.row(id).acceptancePlans[0].commands[1];f.target.regressions.push({...f.target.regressions[0],commandDigest:hash([0,b]),assertionDigest:hash(b.scenarios),fixtureIds:['B-only']});f.save();writeFileSync(f.mode,'second-failed');const row=await f.deploy('test');assert.equal(row.acceptanceState,'failed');assert.notEqual(w.row(id).state,'completed');assert.equal(f.store.deliveryFindings.finding(f.finding.id).progress,'resolved');const a=w.db.get('attempt',row.acceptanceAttemptId);assert.deepEqual(w.acceptance.evidence(a).map(e=>e.report.passed),[true,false]);
});
test('one authorized original test report can prove both scenarios it actually ran',async t=>{
 const f=await reviewedRelease(t,{companion:true});authorizeQA(f,{environment:'test'});f.target.regressions[0].commandDigest=hash([0,f.w.row(f.d.id).acceptancePlans[0].commands[0]]);f.save();const row=await f.deploy('test'),d=f.w.row(f.d.id);f.w.acceptance.assertCompleted(d);const reports=f.w.acceptance.evidence(f.w.db.get('attempt',row.acceptanceAttemptId));assert.equal(reports.length,1);assert.deepEqual(reports[0].report.scenarios.map(s=>[s.id,s.passed]),[['original',true],['companion',true]]);
});
test('a test receipt does not prove QA; both environments retain their own result',async t=>{
 const f=await reviewedRelease(t),w=f.w,id=f.d.id;authorizeQA(f,{environment:'test'});const testProof=await f.deploy('test');assert.equal(w.row(id).state,'completed');authorizeQA(f);const qa=await f.deploy('qa');assert.equal(qa.acceptanceState,'passed');assert.equal(w.row(id).state,'completed');assert.equal(w.row(id).acceptanceReleaseId,testProof.id);w.acceptance.assertCompleted(w.row(id));for(const [row,env] of [[qa,'qa'],[testProof,'test']]){const a=w.db.get('attempt',row.acceptanceAttemptId);assert.equal(w.acceptance.evidence(a)[0].report.environment,env);}
});
test('late pending submit does not mutate a reconciled not-sent step or the next resource generation',async t=>{
 const f=await reviewedRelease(t),w=f.w,id=f.d.id,r=w.releases;authorizeQA(f);const make=()=>r.prepare(id,{expectedRevision:w.row(id).revision,targetIds:['qa'],changeContent:'finite recovery timing'}),first=await make(),client=r.adapterFor(w.row(id),first),deploy=client.deploy.bind(client),holding=Promise.withResolvers(),go=Promise.withResolvers();
 client.deploy=async(...args)=>{holding.resolve();await go.promise;return deploy(...args);};await r.confirm(first.id,{expectedRevision:first.revision,payloadHash:first.payloadHash});await holding.promise;
 const peer=new Releases(w);t.after(()=>peer.close());try{
  peer.recover();writeFileSync(f.mode,'not-sent');await peer.inspect(first.id);peer.recover();const old=peer.row(first.id);assert.equal(old.state,'failed');
  writeFileSync(f.mode,'approval');const second=await make(),active=Promise.withResolvers(),apply=peer.execute.bind(peer);peer.execute=(...args)=>{const done=apply(...args);done.then(active.resolve,active.reject);return done;};await peer.confirm(second.id,{expectedRevision:second.revision,payloadHash:second.payloadHash});await active.promise;
  const next=peer.row(second.id);assert.equal(next.state,'approval_required');assert.notEqual(old.owners[0].generation,next.owners[0].generation);go.resolve();await w.idle();assert.deepEqual(r.row(first.id),old);assert.deepEqual(peer.row(second.id),next);assert.ok(w.db.ownership.valid(next.owners[0].resource_key,'release',next.id,next.owners[0].generation));assert.equal(readFileSync(f.calls,'utf8').split('deploy qa').length-1,1);
 }finally{go.resolve();}
});

// v3: use real owner entry points; delay only reads of the private fixture.
async function withdrawDelivery(f,what){const w=f.w,id=f.d.id,d=w.row(id);if(what==='pause')await w.pause(id,d.revision);if(what==='source'){f.setFact({...f.fact(),body:'changed requirement'});await assert.rejects(w.sourceCurrent(d));}if(what==='owner')w.db.ownership.release(d.sourceKey,'workflow',id,d.ownershipGeneration);if(what==='binding'){const old=f.store.sourceBinding(d.sourceId);f.gateway.workitems.updateSource(d.sourceId,{authGeneration:old.authGeneration+1});}}
for(const what of ['pause','source','owner','binding','dynamic-mapping'])test((what==='dynamic-mapping'?'v4':'v3')+' command approval rechecks delivery '+what,async t=>{
 const f=await reviewedRelease(t),w=f.w,id=f.d.id;authorizeQA(f);writeFileSync(f.mode,'approval');const row=await f.deploy('qa'),client=w.releases.adapterFor(w.row(id),row),read=client.inspect.bind(client);
 client.inspect=async s=>{const result=await read(s);if(what==='dynamic-mapping'){const p=w.project('p');w.saveProject('p',p.revision,{...p,description:'new project revision'});}else await withdrawDelivery(f,what);return result;};
 await w.releases.executeApproval(row.id,row.revision,0);await w.idle();const live=w.releases.row(row.id);assert.equal(readFileSync(f.calls,'utf8').split('execute-approved').length-1,what==='dynamic-mapping'?1:0);assert.equal(live.steps[0].requestId,row.steps[0].requestId);assert.equal(live.steps[0].state,'approval_required');assert.equal(readFileSync(f.calls,'utf8').split('deploy qa').length-1,1);
});
test('v3 concurrent inspections cannot replace the newer deployed receipt',async t=>{
 const f=await reviewedRelease(t),w=f.w;authorizeQA(f);writeFileSync(f.mode,'approval');const row=await f.deploy('qa'),r=w.releases,client=r.adapterFor(w.row(f.d.id),row),read=client.inspect.bind(client),held=Promise.withResolvers(),go=Promise.withResolvers();let first=true;
 client.inspect=async s=>{const receipt=await read(s);if(first){first=false;held.resolve();await go.promise;}return receipt;};const late=r.inspect(row.id);try{await held.promise;writeFileSync(f.mode,'ok');writeFileSync(f.version,row.steps[0].commit);const newer=await r.inspect(row.id);assert.equal(newer.steps[0].state,'deployed');go.resolve();await late;assert.deepEqual(r.row(row.id),newer);assert.doesNotMatch(readFileSync(f.calls,'utf8'),/execute-approved/);}finally{go.resolve();}
});
test('v3 independent checkout pins the witnessed source commit, not later project HEAD',async t=>{
 const f=await failedCheck(t,{separate:true}),base=f.d.workspaces[0].base;f.git(['switch','-c','next']);writeFileSync(join(f.repo,'unrelated.txt'),'later independent change');f.git(['add','unrelated.txt']);f.git(['commit','-qm','legitimate other change']);assert.notEqual(f.git(['rev-parse','HEAD']),base);const finding=f.route();await f.w.idle();const child=f.w.db.all('delivery').find(d=>d.repairRef===finding.repairRef);assert.equal(child.workspaces[0]?.base,base);assert.equal(spawnSync('git',['-C',child.workspaces[0].path,'ls-files','--error-unmatch','unrelated.txt']).status,1);
});
for(const mode of ['wrong','no-data'])test('v3 prior test remains complete when later QA is '+mode,async t=>{
 const f=await reviewedRelease(t),w=f.w,id=f.d.id;authorizeQA(f,{environment:'test'});const prior=await f.deploy('test');w.acceptance.assertCompleted(w.row(id));authorizeQA(f,{data:mode!=='no-data'});writeFileSync(f.mode,mode);const qa=await f.deploy('qa');assert.equal(qa.acceptanceState,mode==='wrong'?'failed':'blocked');assert.equal(w.row(id).acceptanceReleaseId,prior.id);assert.equal(w.row(id).state,'completed');w.acceptance.assertCompleted(w.row(id));
});
for(const mode of ['stale-call','future-call'])test('v3 independently observed business call outside version interval: '+mode,async t=>{
 const f=await reviewedRelease(t);authorizeQA(f);writeFileSync(f.mode,mode);const qa=await f.deploy('qa');assert.notEqual(qa.acceptanceState,'passed');assert.equal(f.store.deliveryFindings.finding(f.finding.id).progress,'deployed');assert.match(f.w.row(f.d.id).error,/时间|区间/);
});
async function reportedRoom(t,options){const f=await roomFailure(t,options),key=f.store.deliveryFindings.list(f.id).items.find(x=>x.actual==='exit:1').evidenceRef;f.finding=new FindingRouting(f.w).route(key,'business');f.retry=async()=>{const task=f.w.db.get('roomTask','write-one');await f.finish(f.active().find(x=>x.purpose==='coordinate'),f.plan([{type:'request_retry',taskId:task.id,failureEvidenceIds:[task.checkFailureId],reason:'repair',repairInstructions:'original assertion'}]));};f.revoke=()=>{f.config.deliveryEvolution.targets[0].repair=false;writeFileSync(f.config.configPath,JSON.stringify(f.config));};return f;}
test('v3 room revoked before member baseline does not reserve or apply',async t=>{const f=await reportedRoom(t),prior=f.w.db.all('roomIntegration').length,prepare=f.r.workspaces.prepare.bind(f.r.workspaces);f.r.workspaces.prepare=(...args)=>{f.revoke();return prepare(...args);};await f.retry();assert.equal(f.w.db.all('roomIntegration').length,prior);assert.ok(!f.store.runRecords().find(r=>r.repairRef===f.finding.repairRef)?.repairHandoff);});
for(const when of ['before','after'])test('v3 room adoption requires current repair authority '+when+' file write',async t=>{const f=await reportedRoom(t);await f.retry();const task=f.w.db.get('roomTask','write-one'),r=f.r.integrations;assert.equal(task.state,'reported');const scope=f.row(),intent=r.request(scope,[task.activeCandidateId],r.basis(scope));let count=0;if(when==='before')f.revoke();assert.throws(()=>r.apply(intent.id,()=>{count++;if(when==='after')f.revoke();}));assert.equal(count,when==='after'?1:0);assert.equal(readFileSync(join(scope.workspaces[0].path,'original.mjs'),'utf8'),when==='after'?good:bad);assert.throws(()=>r.apply(intent.id,()=>count++,true));assert.equal(count,when==='after'?1:0);assert.equal(f.w.db.get('roomTask',task.id).state,'reported');assert.equal(f.w.db.get('roomIntegration',intent.id).state,'unknown');});

test('v3 room adopted repair is independently reviewed and proves its original test assertion',async t=>{
 const f=await reportedRoom(t,{publication:true}),w=f.w,id=f.id,original=f.row().acceptancePlans[0].commands[0];
 const roomReads=[],load=f.r.workspaces.files.load.bind(f.r.workspaces.files);f.r.workspaces.files.load=(...args)=>{if(f.row().stage==='acceptance'&&f.row().activeAttemptId)roomReads.push(f.store.db.isTransaction);return load(...args);};
 await f.retry();const task=w.db.get('roomTask','write-one');assert.equal(task.state,'reported');const coord=()=>f.active().find(a=>a.purpose==='coordinate');await f.finish(coord(),f.plan([f.request([task.activeCandidateId])]));await f.finish(coord(),f.plan([{type:'propose_stage_done',stage:'develop',artifactIds:[],evidenceIds:[]}]));assert.equal(f.row().stage,'verify',JSON.stringify([f.row().error,f.row().lastPlanRejection]));assert.equal(w.db.get('attempt',f.row().roomCheckAttemptId)?.state,'completed',f.row().error);
 await (await import('./fixtures/dark-room-review.mjs')).verified(f);const fixed=f.row().acceptancePlans[0].commands[0];assert.equal(original.runnerHash,hash(bad));assert.deepEqual(fixed,{...original,runnerHash:hash(good)});
 for(const edit of [c=>{c.scenarios[0].expected={value:7};},c=>{c.args=['extra'];},c=>{c.environmentHash=hash('different endpoint');},c=>{c.runnerHash=original.runnerHash;}]){const plans=structuredClone(f.row().acceptancePlans);edit(plans[0].commands[0]);assert.throws(()=>w.business.roomPlan(f.row(),plans),{code:'business_repair_blocked'});}
 assert.throws(()=>w.business.roomPlan({...f.row(),snapshotId:'different-source'},f.row().acceptancePlans),{code:'business_repair_blocked'});f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);const commit=w.gitChanges.prepare(id,{expectedRevision:f.row().revision,message:'adopted room fix',push:false});await w.gitChanges.confirm(commit.id,{expectedRevision:commit.revision,payloadHash:commit.payloadHash});const r=await w.releases.prepare(id,{expectedRevision:f.row().revision,targetIds:['test'],changeContent:'reviewed room fix'});await w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await w.idle();const deployed=w.releases.row(r.id);assert.equal(deployed.acceptanceState,'passed',JSON.stringify([f.row().error,deployed.error]));w.acceptance.assertCompleted(f.row());assert.equal(f.store.deliveryFindings.finding(f.finding.id).progress,'resolved');assert.equal(readFileSync(f.platform.testVersion,'utf8'),deployed.steps[0].commit);assert.match(readFileSync(f.platform.calls,'utf8'),/assert original test/);assert.ok(roomReads.length>0);assert.ok(!roomReads.includes(true),'room acceptance reads integration snapshots outside SQLite');
});

test('v3 an independent fault not present at the witnessed commit cannot open a child worktree',async t=>{const f=await failedCheck(t,{separate:true,uncommittedFault:true}),found=f.route();await f.w.idle();assert.ok(found?.repairRef);assert.equal(f.w.db.all('delivery').filter(x=>x.repairRef===found.repairRef).length,0);assert.equal(f.store.runRecords().filter(r=>r.repairRef===found.repairRef).length,0);});
for(const next of ['commit','source'])test('v3 stale test evidence is not restored after QA failure: '+next,async t=>{const f=await reviewedRelease(t),w=f.w,id=f.d.id;authorizeQA(f,{environment:'test'});const prior=await f.deploy('test');w.acceptance.assertCompleted(w.row(id));authorizeQA(f);if(next==='commit'){execFileSync('git',['-C',w.row(id).workspaces[0].path,'commit','--allow-empty','-qm','different revision']);}else{const cmd=w.command;w.command=async(...args)=>{const out=await cmd(...args);if(args[0].includes('--report')){f.setFact({...f.fact(),body:'changed during QA'});await assert.rejects(w.sourceCurrent(w.row(id)));}return out;};}writeFileSync(f.mode,'wrong');const qa=await f.deploy('qa');assert.notEqual(w.row(id).state,'completed');assert.notEqual(w.row(id).acceptanceReleaseId,prior.id);assert.notEqual(qa.acceptanceState,'passed');assert.equal(w.releases.row(prior.id).acceptanceState,'passed');});

for(const action of ['mkdir','unlink','rename'])test('v3 last managed file boundary: '+action,async t=>{
 const {RoomFiles}=await import('../packages/god-workflow/room/files.mjs'),{existsSync,readdirSync}=await import('node:fs');const f=workbenchFixture(t),files=new RoomFiles(f.config),root=join(f.dir,'managed');mkdirSync(root);const path=action==='mkdir'?'first/second/file':action==='unlink'?'old':'first/new';if(action==='unlink')writeFileSync(join(root,path),'original');const before=files.current(root,path),bytes=Buffer.from('approved candidate'),blob=files.put(bytes),after=action==='unlink'?null:{kind:'file',hash:blob,mode:0o600};let n=0;
 assert.throws(()=>files.apply(root,{path,before,after,afterBlob:blob},()=>{if(++n===(action==='unlink'?1:2))throw Error('private grant revoked');}),/private grant revoked/);
 if(action==='unlink')assert.equal(readFileSync(join(root,path),'utf8'),'original');else {assert.equal(existsSync(join(root,'first')),true);assert.equal(existsSync(join(root,path)),false);if(action==='mkdir')assert.equal(existsSync(join(root,'first/second')),false);}assert.ok(!readdirSync(files.root).some(n=>n.startsWith('.apply-')));
});

for(const what of ['pause','source','owner','binding','mapping'])test((what==='mapping'?'v4':'v3')+' Flux approval rechecks delivery '+what,async t=>{
 const f=await reviewedRelease(t,{publication:false}),w=f.w,id=f.d.id,project=w.project('p'),target={host:'private.invalid',tenant:'fixture',environment:'qa',job:'app',serviceId:'service'},calls=[];w.saveProject('p',project.revision,{...project,environments:[{id:'qa',repoIndex:0,...target,healthCommands:[],rollback:'fixture'}]});
 const commit=execFileSync('git',['-C',w.row(id).workspaces[0].path,'rev-parse','HEAD'],{encoding:'utf8'}).trim();w.releases.adapter=new FluxReleases({bin:process.execPath,env:{FLUX_API_BASE:'http://private.invalid/'},cli:async(_,args)=>{if(args[0]==='service')return {job_name:'app',app_key:'fixture',environment:'qa',service_id:'service'};const action=args[1]==='--repo'?'request':args[1];calls.push(action);if(action==='status'){if(what==='mapping'){const current=w.project('p');w.saveProject('p',current.revision,{...current,description:'new mapping revision'});}else await withdrawDelivery(f,what);}return {job_name:'app',environment:'qa',commit,status:'approval_required',approval:{canExecute:true,request:{requestId:'private-approval'}}};}});
 f.target.publications=[{environment:'qa',runnerId:'flux',resourceDigest:hash(resourceKey(target)),bindingDigest:hash([null,target,null])}];f.save();const row=await w.releases.prepare(id,{expectedRevision:w.row(id).revision,environmentIds:['qa'],changeContent:'private approval'});await w.releases.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});await w.idle();const before=w.releases.row(row.id);assert.equal(before.state,'approval_required');await w.releases.executeApproval(row.id,before.revision,0);await w.idle();assert.deepEqual(calls,['request','status']);assert.equal(w.releases.row(row.id).steps[0].requestId,'private-approval');
});

async function partialOriginalQA(t){
 const f=await reviewedRelease(t,{twoFindings:true}),w=f.w,id=f.d.id;const grant=env=>{authorizeQA(f,{environment:env});const bs=Object.values(w.row(id).businessRepair);assert.equal(bs.length,2);f.target.regressions.push({...f.target.regressions[0],assertionDigest:hash(bs[1].regression)});f.save();};grant('test');const prior=await f.deploy('test');w.acceptance.assertCompleted(w.row(id));grant('qa');
 const save=w.acceptance.saveEvidence.bind(w.acceptance);let interrupt=true;w.acceptance.saveEvidence=(id,e)=>{if(interrupt&&e.environment==='qa'){interrupt=false;throw Error('fixture interrupted after first command exited');}return save(id,e);};const qa=await f.deploy('qa');assert.equal(w.row(id).state,'unknown');assert.equal(w.row(id).acceptanceReleaseId,prior.id);await w.releases.inspect(qa.id);assert.equal(w.releases.row(qa.id).acceptanceState,'partial');w.acceptance.assertCompleted(w.row(id));assert.equal(w.row(id).acceptanceReleaseId,prior.id);const calls=readFileSync(f.calls,'utf8');assert.equal(calls.split('assert original qa').length-1,1);assert.doesNotMatch(calls,/assert other qa/);
 return {f,w,id,qa,prior};
}
for(const next of ['inspect','continue','revoked','newer','different-commit'])test(next==='inspect'?'v3 partial QA inspection preserves the complete original test and does not replay':'v4 partial QA public continuation '+next,async t=>{
 const {f,w,id,qa,prior}=await partialOriginalQA(t);
 if(next==='inspect')return;const partial=w.releases.row(qa.id),saved=w.db.get('attempt',partial.acceptanceAttemptId),first=saved.evidence[0];assert.equal(first.index,0);
 if(next==='revoked'||next==='different-commit'){if(next==='revoked'){f.target.regressions=[];f.save();}else execFileSync('git',['-C',w.row(id).workspaces[0].path,'commit','--allow-empty','-qm','changed checkout']);await assert.rejects(w.continue(id,w.row(id).revision));}else if(next==='newer'){await f.deploy('qa');const completed=w.releases.row(qa.id);await assert.rejects(w.continue(id,w.row(id).revision));assert.deepEqual(w.releases.row(qa.id),completed);return;}else{const action=w.view(id).availableActions.find(a=>a.id==='continue');assert.ok(action,'public continue must be available');await w.continue(id,action.expectedRevision);await w.idle();assert.equal(w.releases.row(qa.id).acceptanceState,'passed',w.row(id).error);const done=w.db.get('attempt',w.releases.row(qa.id).acceptanceAttemptId);assert.deepEqual(done.evidence[0],first);assert.equal(done.evidence.length,2);await assert.rejects(w.continue(id,w.row(id).revision));}if(next!=='different-commit')w.acceptance.assertCompleted(w.row(id));assert.equal(w.row(id).acceptanceReleaseId,prior.id);const final=readFileSync(f.calls,'utf8');for(const [text,n] of [['deploy qa',1],['assert original qa',1],['assert other qa',next==='continue'?1:0]])assert.equal(final.split(text).length-1,n);

});

// Observe actual synchronous Git / workspace and trusted runner reads, without altering
// their arguments or return values. The builtins are restored before the fixture exits.
async function observeAcceptanceLocks(t,f){
 const {default:fs}=await import('node:fs'),{default:cp}=await import('node:child_process'),{syncBuiltinESMExports}=await import('node:module');
 const paths=new Map([[join(f.w.row(f.d.id).workspaces[0].path,'original.mjs'),'workspace'],[realpathSync(process.execPath),'node'],...f.config.releaseRunners.map(r=>[realpathSync(r.command[1]),r.id])]),fds=new Map(),samples=new Set(),locked=new Set();assert.equal(paths.size,4);let markers=0;
 const observe=key=>{samples.add(key);if(f.store.db.isTransaction)locked.add(key);};
 const restores=[];const wrap=(obj,key,fn)=>{const prior=obj[key];obj[key]=fn(prior);restores.push(()=>{obj[key]=prior;});};
 wrap(f.w.acceptance,'patch',prior=>function(id,fields){if(fields.submitted&&fields.commandIndex===1&&f.store.db.isTransaction)markers++;return prior.call(this,id,fields);});
 wrap(cp,'execFileSync',prior=>function(bin,...args){if(bin==='git')observe('git');return prior.call(this,bin,...args);});
 wrap(fs,'openSync',prior=>function(path,...args){const fd=prior.call(this,path,...args),name=paths.get(path);if(name){fds.set(fd,name);observe('open:'+name);}return fd;});
 wrap(fs,'readSync',prior=>function(fd,...args){if(fds.has(fd))observe('read:'+fds.get(fd));return prior.call(this,fd,...args);});
 wrap(fs,'closeSync',prior=>function(fd){fds.delete(fd);return prior.call(this,fd);});
 syncBuiltinESMExports();t.after(()=>{for(const restore of restores.reverse())restore();syncBuiltinESMExports();});
 return ()=>{assert.equal(markers,1,'observed the real remaining QA command marker');for(const key of ['git',...[...paths.values()].flatMap(n=>['open:'+n,'read:'+n])])assert.ok(samples.has(key),key);assert.deepEqual([...locked],[],'no Git, workspace or runner content reads in the SQLite writer');};
}
for(const stop of ['pause','cancel','preflight','sent-unknown','changed-checkout','successor','changed-runner','changed-publisher','repair-revoked','publication-revoked','changed-source','changed-binding-after-proof'])test('v5 explicit QA continuation interrupted: '+stop,async t=>{
 const {f,w,id,qa,prior}=await partialOriginalQA(t),runs=f.gateway.runs,release=()=>w.releases.row(qa.id);
 const evidence=w.db.get('attempt',release().acceptanceAttemptId).evidence,grants=structuredClone(f.target.regressions),checkLocks=stop==='pause'?await observeAcceptanceLocks(t,f):null;
 const counts=()=>['deploy qa','assert original qa','assert other qa'].map(label=>readFileSync(f.calls,'utf8').split(label).length-1);
 const proceed=()=>{const action=w.view(id).availableActions.find(a=>a.id==='continue');assert.ok(action,'explicit continuation available');return w.continue(id,action.expectedRevision);};
 const changedRunner=['changed-runner','changed-publisher'].includes(stop),revokedPolicy=['repair-revoked','publication-revoked'].includes(stop),preflight=changedRunner||revokedPolicy||stop==='preflight';
 const runner=f.config.releaseRunners.find(r=>r.id===(stop==='changed-publisher'?'publish':'assert')).command[1],runnerBytes=changedRunner&&readFileSync(runner);
 let rebound=false;
 if(stop==='changed-binding-after-proof'){const priorTest=w.acceptance.priorTest.bind(w.acceptance);w.acceptance.priorTest=(d,row,a,opts)=>{const result=priorTest(d,row,a,opts);if(opts?.settlingUnsent&&result&&!rebound){rebound=true;const binding=f.store.sourceBinding(d.sourceId);f.gateway.workitems.updateSource(d.sourceId,{authGeneration:binding.authGeneration+1});}return result;};}
 if(['pause','cancel','changed-checkout','successor','changed-source','changed-binding-after-proof'].includes(stop)){
  f.config.maxConcurrentRuns=1;const gate=Promise.withResolvers(),slot=runs.create({source:'workflow',workflowId:id,project:'p',backend:'local',target:f.store.target('owner')});
  const job=runs.schedule(slot,async()=>{await gate.promise;f.store.updateRun(slot.id,{executionEnded:true});runs.finish(slot.id,'completed');});
  try{await proceed();const a=w.db.get('attempt',w.row(id).activeAttemptId);assert.equal(f.store.runRecord(a.runId).state,'queued');if(stop==='changed-source'){f.setFact({...f.fact(),body:'updated while QA queued'});await assert.rejects(w.sourceCurrent(w.row(id)));await w.pause(id,w.row(id).revision);}else if(stop==='changed-checkout')execFileSync('git',['-C',w.row(id).workspaces[0].path,'commit','--allow-empty','-qm','different checkout while waiting']);else if(stop==='pause')await w.pause(id,w.row(id).revision);else runs.cancel(a.runId);}finally{gate.resolve();await job.done;}
 }else if(preflight){
  // At the actual marker, change either runner or a specific private grant. Disk-only
  // withdrawal must be honored even though the gateway has not reloaded its config.
  const patch=w.acceptance.patch.bind(w.acceptance);let rejectedId;
  w.acceptance.patch=(id,fields)=>{const a=patch(id,fields);if(!rejectedId&&fields.commandIndex===1&&fields.submitted){rejectedId=id;
   if(changedRunner)writeFileSync(runner,Buffer.concat([runnerBytes,Buffer.from('\n// new fixture revision\n')]));
   else if(revokedPolicy){const cfg=JSON.parse(readFileSync(f.config.configPath,'utf8')),target=cfg.deliveryEvolution.targets[0];if(stop==='repair-revoked')target.repair=false;else target.publications=[];writeFileSync(f.config.configPath,JSON.stringify(cfg));}
   else{f.target.regressions=[];f.save();}
  }return a;};
  try{await proceed();await w.idle();assert.ok(rejectedId);assert.equal(w.db.get('attempt',rejectedId).submitted,false,'a rejected send marker was never committed');}finally{w.acceptance.patch=patch;}
 }else{
  const command=w.command;w.command=async(argv,opts)=>{const result=await command(argv,opts);if(argv.includes('--report'))throw Object.assign(Error('private runner lost exit receipt'),{uncertain:true});return result;};
  await proceed();await w.idle();assert.equal(w.row(id).state,'unknown');assert.ok(!w.view(id).availableActions.some(a=>a.id==='continue'));await assert.rejects(w.continue(id,w.row(id).revision));await assert.rejects(w.inspect(id),{code:'acceptance_unknown'});assert.deepEqual(counts(),[1,1,1]);assert.equal(w.row(id).acceptanceReleaseId,prior.id);return;
 }
 await w.idle();assert.deepEqual(counts(),[1,1,0]);assert.equal(release().acceptanceState,'partial');assert.deepEqual(w.db.get('attempt',release().acceptanceAttemptId).evidence,evidence);
 if(['changed-checkout','changed-source','changed-binding-after-proof'].includes(stop)){if(stop==='changed-binding-after-proof')assert.ok(rebound);if(stop==='changed-source')assert.equal(w.row(id).sourceChanged,true);assert.notEqual(w.row(id).state,'completed');await assert.rejects(w.continue(id,w.row(id).revision));assert.deepEqual(counts(),[1,1,0]);return;}
 assert.equal(w.row(id).acceptanceReleaseId,prior.id);w.acceptance.assertCompleted(w.row(id));
 if(stop==='successor'){writeFileSync(f.mode,'approval');const next=await f.deploy('qa');assert.equal(next.state,'approval_required');const before=counts();await assert.rejects(w.continue(id,w.row(id).revision));assert.deepEqual(counts(),before);assert.deepEqual(before,[2,1,0]);assert.deepEqual(w.releases.row(next.id),next);return;}
 if(preflight){await assert.rejects(w.continue(id,w.row(id).revision));assert.deepEqual(counts(),[1,1,0]);if(changedRunner)writeFileSync(runner,runnerBytes);else{f.target.regressions=grants;f.save();}}
 await proceed();await w.idle();assert.equal(release().acceptanceState,'passed',w.row(id).error);const done=w.db.get('attempt',release().acceptanceAttemptId);assert.deepEqual(done.evidence.slice(0,1),evidence);assert.equal(done.evidence.length,2);assert.deepEqual(counts(),[1,1,1]);assert.equal(w.row(id).acceptanceReleaseId,prior.id);w.acceptance.assertCompleted(w.row(id));await assert.rejects(w.continue(id,w.row(id).revision));checkLocks?.();
});

test('v3 old failure without a host-witnessed Git baseline cannot authorize a child',async t=>{const f=await failedCheck(t,{separate:true}),source=new FindingRouting(f.w).source(f.key),{sourceBase,...legacy}=source.a.findingCheck;f.w.db.update('attempt',source.a.id,source.a.revision,{findingCheck:legacy});const finding=f.route();await f.w.idle();assert.ok(finding?.repairRef);assert.equal(f.w.db.all('delivery').filter(d=>d.repairRef===finding.repairRef).length,0);});

test('v3 room writes no replacement after the last file read observes revocation',async t=>{const f=await reportedRoom(t);await f.retry();const task=f.w.db.get('roomTask','write-one'),r=f.r.integrations,scope=f.row(),intent=r.request(scope,[task.activeCandidateId],r.basis(scope)),files=r.files,current=files.current.bind(files);let reads=0;files.current=(root,path)=>{const out=current(root,path);if(root===scope.workspaces[0].path&&path==='original.mjs'&&++reads===2)f.revoke();return out;};assert.throws(()=>r.apply(intent.id));assert.equal(reads,2);assert.equal(readFileSync(join(scope.workspaces[0].path,'original.mjs'),'utf8'),bad);assert.equal(f.w.db.get('roomTask',task.id).state,'reported');});
test('v3 paused room recovery may inspect but not apply or adopt a reported fix',async t=>{const f=await reportedRoom(t);await f.retry();const task=f.w.db.get('roomTask','write-one'),r=f.r.integrations,scope=f.row(),intent=r.request(scope,[task.activeCandidateId],r.basis(scope));await f.w.pause(f.id,f.row().revision);let writes=0;assert.throws(()=>r.apply(intent.id,()=>writes++,true));assert.equal(writes,0);assert.equal(f.w.db.get('roomTask',task.id).state,'reported');assert.equal(readFileSync(join(scope.workspaces[0].path,'original.mjs'),'utf8'),bad);});
test('v3 coordinator cannot adopt unrelated workspace changes alongside a reported fix',async t=>{const f=await reportedRoom(t);await f.retry();const task=f.w.db.get('roomTask','write-one'),r=f.r.integrations,scope=f.row(),intent=r.request(scope,[task.activeCandidateId],r.basis(scope));writeFileSync(join(scope.workspaces[0].path,'feature.txt'),'outside the repair');let writes=0;assert.throws(()=>r.apply(intent.id,()=>writes++));assert.equal(writes,0);assert.equal(f.w.db.get('roomTask',task.id).state,'reported');});

test('v3 late inspection preserves the reconciled release and successor resource generation',async t=>{const f=await reviewedRelease(t),w=f.w,r=w.releases;authorizeQA(f);writeFileSync(f.mode,'approval');const first=await f.deploy('qa'),client=r.adapterFor(w.row(f.d.id),first),read=client.inspect.bind(client),held=Promise.withResolvers(),go=Promise.withResolvers();let delay=true;client.inspect=async s=>{const result=await read(s);if(delay){delay=false;held.resolve();await go.promise;}return result;};const late=r.inspect(first.id);try{await held.promise;writeFileSync(f.mode,'ok');writeFileSync(f.version,first.steps[0].commit);const observed=await r.inspect(first.id);await r.verifyAgain(first.id,observed.revision,0);await w.idle();const settled=r.row(first.id);assert.equal(settled.acceptanceState,'passed');writeFileSync(f.mode,'approval');const next=await f.deploy('qa');assert.equal(next.state,'approval_required');assert.notEqual(next.owners[0].generation,settled.owners[0].generation);go.resolve();await late;assert.deepEqual(r.row(first.id),settled);assert.deepEqual(r.row(next.id),next);assert.ok(w.db.ownership.valid(next.owners[0].resource_key,'release',next.id,next.owners[0].generation));assert.equal(readFileSync(f.calls,'utf8').split('deploy qa').length-1,2);assert.doesNotMatch(readFileSync(f.calls,'utf8'),/execute-approved/);}finally{go.resolve();}});

// Real paired application, transport, paused room and managed workspace. Only the browser's
// cookie jar and EventSource transport are supplied by the local DOM fixture.
let pageBundle;
async function pairedRoomPage(t,f){
 const [{WorkbenchServer},{JSDOM},{buildSync}]=await Promise.all([import('../packages/god-core/http.mjs'),import('jsdom'),import('esbuild')]);
 const server=new WorkbenchServer({gateway:f.gateway,assets:f.dir});await server.start();t.after(()=>server.close());
 const ticket=await fetch(server.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+server.bootstrap,'Content-Type':'application/json'},body:'{}'});assert.ok(ticket.ok);
 const url=new URL((await ticket.json()).url);url.searchParams.set('delivery',f.id);
 const dom=new JSDOM('<div id="root"></div>',{url:url.href,runScripts:'outside-only'}),win=dom.window,doc=win.document;t.after(()=>win.close());
 let cookie;const actions=[],reads=[];win.EventSource=class extends win.EventTarget{close(){}};
 win.fetch=async(path,options={})=>{const to=new URL(path,server.origin);assert.equal(to.origin,server.origin);const res=await fetch(to,{...options,headers:{...options.headers,Origin:server.origin,...(cookie?{Cookie:cookie}:{})}});if(path==='/api/pair'&&res.ok)cookie=res.headers.get('set-cookie').split(';')[0];if(path.endsWith('/actions'))actions.push({request:JSON.parse(options.body),status:res.status,view:await res.clone().json()});if(path==='/api/deliveries/'+f.id)reads.push(res.status);return res;};
 pageBundle??=buildSync({entryPoints:['packages/god-ui/main.jsx'],bundle:true,write:false,format:'iife',platform:'browser',loader:{'.css':'empty'},minify:true,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text;win.eval(pageBundle);
 const button=label=>[...doc.querySelectorAll('button')].find(b=>b.textContent===label&&!b.matches(':disabled'));
 const wait=(fn,label)=>t.waitFor(()=>assert.ok(fn(),label),{timeout:4000,interval:15});
 return {doc,actions,reads,button,wait};
}
for(const scenario of ['before','after','third','revoked','regrant','running','page-before','page-after'])test((scenario.startsWith('page-')?'v5 paired workbench ':'v4 public pause inspect and continue original room intent ')+scenario,async t=>{
 const timing=scenario.replace('page-','');
 const f=await reportedRoom(t),w=f.w,id=f.id;await f.retry();const scope=f.row(),task=w.db.get('roomTask','write-one'),r=f.r.integrations,path=join(scope.workspaces[0].path,'original.mjs');let intent;
 const coordinate=()=>f.active().find(a=>a.purpose==='coordinate');if(timing==='running'){intent=r.request(scope,[task.activeCandidateId],r.basis(scope));}else{const apply=r.apply.bind(r);r.apply=key=>{intent=w.db.get('roomIntegration',key);if(timing==='after')return apply(key,()=>{throw Error('fixture interrupted after file write');});throw Error('fixture interrupted after coordinator reservation');};try{await f.finish(coordinate(),f.plan([f.request([task.activeCandidateId])]));}finally{r.apply=apply;}assert.equal(w.db.get('roomIntegration',intent.id).state,timing==='after'?'unknown':'applying');}
 const coord=coordinate();await w.pause(id,f.row().revision);if(timing==='running'){await assert.rejects(w.continue(id,f.row().revision));assert.equal(readFileSync(path,'utf8'),bad);return;}if(coord&&w.db.get('attempt',coord.id).active)await f.finish(coord,'','interrupted');if(timing==='third')writeFileSync(path,'other local content');if(timing==='revoked')f.revoke();const original=readFileSync(path,'utf8'),apply=r.files.apply.bind(r.files);let wrote=0;r.files.apply=(root,c,g)=>apply(root,c,()=>{g?.();assert.equal(f.row().stopRequested,false,'no writes under pause');wrote++;});
 if(scenario.startsWith('page-')){
  const ui=await pairedRoomPage(t,f),label=w.view(id).availableActions.find(a=>a.id==='inspect').label;
  await ui.wait(()=>ui.button(label),'initial inspect control');ui.button(label).click();await ui.wait(()=>ui.actions.length,'paired inspect response');
  const [inspected]=ui.actions;assert.equal(inspected.status,200);assert.equal(inspected.request.action,'inspect');assert.deepEqual(inspected.view.roomIntegrationObservation,{files:[{repoIndex:0,path:'original.mjs',image:timing}]});
  const summary=()=>ui.doc.querySelector('[aria-label="原整合文件核对结果"]')?.textContent;
  await ui.wait(()=>summary()?.includes('original.mjs')&&summary().includes(timing==='after'?'后像':'前像')&&summary().includes('仓库 1'),'projected file and image visible');
  const reads=ui.reads.length;ui.button('刷新状态').click();await ui.wait(()=>ui.reads.length>reads,'read-only page refresh');assert.equal(wrote,0);assert.equal(readFileSync(path,'utf8'),original);assert.deepEqual(ui.actions.map(x=>x.request.action),['inspect']);assert.notEqual(w.db.get('roomIntegration',intent.id).state,'completed');
  await ui.wait(()=>ui.button('继续原整合'),'explicit continuation control');ui.button('继续原整合').click();await ui.wait(()=>ui.actions.length===2,'paired continue response');assert.deepEqual(ui.actions[1].request,{action:'continue',expectedRevision:inspected.view.revision});assert.equal(ui.actions[1].status,200);await w.idle();assert.equal(w.db.get('roomIntegration',intent.id).state,'completed');assert.equal(w.db.get('roomTask',task.id).state,'accepted');assert.equal(readFileSync(path,'utf8'),good);assert.equal(wrote,timing==='before'?1:0);return;
 }
 if(['third','revoked'].includes(timing)){await assert.rejects(w.inspect(id));await assert.rejects(w.continue(id,f.row().revision));}else{const view=await w.inspect(id);assert.deepEqual(view.roomIntegrationObservation,{intentId:intent.id,files:[{repoIndex:0,path:'original.mjs',image:timing==='after'?'after':'before'}]});assert.equal(wrote,0);assert.equal(readFileSync(path,'utf8'),original);assert.equal(w.db.get('roomTask',task.id).state,'reported');assert.notEqual(w.db.get('roomIntegration',intent.id).state,'completed');assert.ok(view.availableActions.some(a=>a.id==='continue'));if(timing==='regrant'){f.revoke();await assert.rejects(w.continue(id,f.row().revision));assert.equal(wrote,0);assert.equal(readFileSync(path,'utf8'),bad);f.config.deliveryEvolution.targets[0].repair=true;writeFileSync(f.config.configPath,JSON.stringify(f.config));}await w.continue(id,f.row().revision);await w.idle();assert.equal(w.db.get('roomIntegration',intent.id).state,'completed');assert.equal(w.db.get('roomTask',task.id).state,'accepted');}assert.equal(readFileSync(path,'utf8'),['before','after','regrant'].includes(timing)?good:original);assert.equal(wrote,['before','regrant'].includes(timing)?1:0);assert.equal(f.store.runRecords().filter(r=>r.businessCandidate).length,1);
});

test('v4 two sequential room check failures retain both exact coordinator contributions',async t=>{
 const f=await reportedRoom(t,{publication:true,twoFindings:true}),w=f.w,id=f.id,coord=()=>f.active().find(a=>a.purpose==='coordinate'),task=()=>w.db.get('roomTask','write-one'),original=f.row().acceptancePlans[0].commands,refs=[];
 for(const path of ['original.mjs','other.mjs']){const failed=w.db.get('attempt',f.row().roomCheckAttemptId);assert.equal(failed.state,'failed',f.row().error);const key=f.store.deliveryFindings.list(id).items.find(x=>x.actual==='exit:1'&&f.store.deliveryFindings.observation(x.evidenceRef).attemptId===failed.id)?.evidenceRef;assert.ok(key,failed.id);const found=new FindingRouting(w).route(key,'business');assert.equal(task().repairRef,found.repairRef);refs.push(found.id);await f.retry();assert.equal(task().state,'reported',f.row().error);await f.finish(coord(),f.plan([f.request([task().activeCandidateId])]));assert.equal(task().state,'accepted');assert.equal(readFileSync(join(f.row().workspaces[0].path,path),'utf8'),good);await f.finish(coord(),f.plan([{type:'propose_stage_done',stage:'develop',artifactIds:[],evidenceIds:[]}]));assert.equal(f.row().stage,'verify',JSON.stringify([f.row().error,f.row().lastPlanRejection]));}
 assert.equal(new Set(refs).size,2);const d=f.row(),stale={...d,workspaces:d.workspaces.map(ws=>({...ws,roomSnapshot:ws.roomBaseline}))};assert.throws(()=>w.business.roomPlan(stale,d.acceptancePlans));const altered=structuredClone(d.acceptancePlans);altered[0].commands[1].scenarios[0].expected={value:5};assert.throws(()=>w.business.roomPlan(d,altered));assert.deepEqual(f.row().acceptancePlans[0].commands,original.map(c=>({...c,runnerHash:hash(good)})));await (await import('./fixtures/dark-room-review.mjs')).verified(f);assert.equal(f.attempts().filter(a=>a.purpose==='review'&&a.state==='completed').length,2);
 f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);const commit=w.gitChanges.prepare(id,{expectedRevision:f.row().revision,message:'both reviewed fixes',push:false});await w.gitChanges.confirm(commit.id,{expectedRevision:commit.revision,payloadHash:commit.payloadHash});const row=await w.releases.prepare(id,{expectedRevision:f.row().revision,targetIds:['test'],changeContent:'both reviewed fixes'});await w.releases.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});await w.idle();assert.equal(w.releases.row(row.id).acceptanceState,'passed',f.row().error);w.acceptance.assertCompleted(f.row());for(const id of refs)assert.equal(f.store.deliveryFindings.finding(id).progress,'resolved');const calls=readFileSync(f.platform.calls,'utf8');for(const label of ['assert original test','assert other test','deploy test'])assert.equal(calls.split(label).length-1,1);
});

for(const mode of ['lost-report','transport-error'])test('v4 observed deployment dominates late dispatched result '+mode,async t=>{
 const f=await reviewedRelease(t),w=f.w,r=w.releases;authorizeQA(f);writeFileSync(f.mode,'approval');const row=await f.deploy('qa'),client=r.adapterFor(w.row(f.d.id),row),inspect=client.inspect.bind(client),command=client.command,observing=Promise.withResolvers(),observed=Promise.withResolvers(),sent=Promise.withResolvers(),release=Promise.withResolvers();let first=true;
 client.inspect=async s=>{if(first){first=false;observing.resolve();await observed.promise;}return inspect(s);};client.command=async(args,opts)=>{const q=JSON.parse(readFileSync(args.at(-1)));if(q.action!=='execute-approved')return command(args,opts);writeFileSync(f.mode,'ok');const out=await command(args,mode==='transport-error'?{...opts,onSpawn:undefined}:opts);writeFileSync(f.version,q.commit);if(mode==='lost-report')rmSync(q.reportPath);sent.resolve();await release.promise;if(mode==='transport-error')throw Object.assign(Error('fixture transport disconnected without supplying a child PID'),{uncertain:true});return out;};
 const observation=r.inspect(row.id);try{await observing.promise;await r.executeApproval(row.id,r.row(row.id).revision,0);await sent.promise;observed.resolve();await observation;const terminal=r.row(row.id);assert.equal(terminal.steps[0].state,'deployed');assert.equal(terminal.steps[0].receipt.requestId,'original-request');release.resolve();await w.idle();assert.deepEqual(r.row(row.id),terminal);if(mode==='lost-report')assert.equal(f.gateway.runs.slots.has(terminal.steps[0].runId),false,'known-ended local sender cannot occupy a later slot');assert.equal(readFileSync(f.calls,'utf8').split('execute-approved qa').length-1,1);for(const o of terminal.owners)assert.ok(w.db.ownership.valid(o.resource_key,'release',row.id,o.generation));}finally{release.resolve();observed.resolve();}
});
