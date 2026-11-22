import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { Gateway } from '../src/gateway.mjs';
import { deliveryRepositoryDigest } from '../src/delivery-evolution-policy.mjs';
import { hash } from '../packages/god-workflow/store.mjs';
import { workspaceSnapshot } from '../src/workspace.mjs';
import { runCommand } from '../packages/god-core/commands.mjs';
import { roomBasis } from '../packages/god-workflow/room/protocol.mjs';
import { findingAcceptanceRef } from '../packages/god-workflow/finding-routing.mjs';
import { Worker } from 'node:worker_threads';
import { validateReport } from '../packages/god-workflow/acceptance.mjs';
import { deliveryView } from '../packages/god-core/http.mjs';
import { syncBuiltinESMExports } from 'node:module';
import cp from 'node:child_process';
import fs from 'node:fs';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { reviewing } from './fixtures/dark-room-review.mjs';

const instruction='Classify this observation as business, tool, or unknown. Return only {"suggestion":"business|tool|unknown"}.';
async function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'finding-route-'))), repo=join(dir,'private-source'), state=join(dir,'state');
  mkdirSync(repo); mkdirSync(state); execFileSync('git',['init','-q',repo]);
  const fields=['stage','expected','actual'], requests=[], response={suggestion:'business'};
  const server=createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;requests.push({method:req.method,url:req.url,headers:req.headers,body:JSON.parse(text)});await server.beforeReply?.();res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response));});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const endpoint=`http://127.0.0.1:${server.address().port}`, recipient='attr_'+hash(endpoint);
  const config={stateDir:state,projects:{p:repo,q:repo,tools:repo},ownerOpenId:'private-owner',deliveryEvolution:{enabled:true,observeProjects:['p','q'],attribution:{origin:endpoint},egress:[{sourceProject:'p',recipient,purpose:'attribution',fields}],targets:[]}};
  const target={sourceProject:'p',targetId:'app',type:'business',project:'p',repositoryDigest:deliveryRepositoryDigest(config,'p',repo),repair:true};config.deliveryEvolution.targets=[target];
  const path='original.mjs',side='unrelated.mjs';for(const file of [path,side])writeFileSync(join(repo,file),'const PRIVATE_TOKEN = ; // PRIVATE_RAW_TRACE\n');
  let s,g,w;
  function open(){s=new Store(state,config);g=new Gateway({config,store:s,agents:[],messenger:{},log(){}});w=g.workflow;}
  async function close(){g.runs.close();await g.close();await g.idle();s.close();}
  open();t.after(async()=>{await close();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});});
  const plans={0:{commands:[{runner:path,runnerHash:hash('const PRIVATE_TOKEN = ; // PRIVATE_RAW_TRACE\n'),scenarios:[{id:'original',requirement:'private clause',expected:{valid:true}}]}]}};
  function delivery(id='delivery',project='p',room=false,extra={}){
    const sourceId='source-'+project,sourceKey='private-key-'+id;
    if(!s.sourceBinding(sourceId))s.saveSource({id:sourceId,config:{project},bindingRevision:1,authGeneration:1});
    const snap=w.db.snapshot({id:sourceId},{id:id,type:'test',title:'private title',body:'private user message'});
    const lease=w.db.ownership.claim(sourceKey,'workflow',id);
    const row={id,project,sourceKey,sourceId,snapshotId:snap.id,sourceBindingRevision:1,authGeneration:1,active:true,ownershipGeneration:lease.generation,stage:'verify',state:'blocked',verificationCommands:[],verificationPlans:{},acceptancePlans:plans,workspaces:[{root:repo,path:repo}],repositories:[repo],decisions:[{snapshotId:snap.id,implementationAuthorized:true,designDigest:hash('design')}],...(room&&{executionMode:'room/v1',inputVersion:1,teamHash:'fixture',roomEpoch:1}),...extra};
    if(room)row.implementationApproval={basis:roomBasis(row)};return w.db.create('delivery',row);
  }
  async function observe(id,file=path,argv=[realpathSync(process.execPath),'--check',file]){
    let d=w.db.get('delivery',id);const i=d.verificationCommands.length;const commands=[...d.verificationCommands,argv];d=w.db.update('delivery',id,d.revision,{verificationCommands:commands,verificationPlans:{0:{commands}}});
    const a=w.db.create('attempt',{deliveryId:id,stage:'verify',snapshotId:d.snapshotId,generation:d.ownershipGeneration,repoIndex:0,backend:'local',state:'failed',active:false,checkExecutionCount:1,commandEnded:true,...(d.executionMode&&{basis:roomBasis(d),roomEpoch:d.roomEpoch})});
    const run=g.runs.create({source:'workflow',workflowId:id,attemptId:a.id,project:d.project,backend:'local',executionEnded:true,state:'failed'}); w.db.update('attempt',a.id,a.revision,{runId:run.id});
    const before=workspaceSnapshot(repo);let receipt;try{await runCommand(argv,{cwd:repo,values:{workspace:repo,project:d.project}});}catch(e){receipt=e.evidence;}assert.ok(receipt?.code);
    const check={...receipt,origin:{attemptId:a.id,runId:run.id,sessionId:null,turnId:null},snapshotId:before.id};
    w.db.atomic(()=>{d=w.db.get('delivery',id);w.db.update('delivery',id,d.revision,{checkEvidence:{0:[...(d.checkEvidence?.[0]??[]),check]}});
      const origin={repoIndex:0,executionIndex:0,commandIndex:i};const input=before.files.find(x=>x.path===file&&x.kind==='file');
      w.db.update('attempt',a.id,w.db.get('attempt',a.id).revision,{findingCheck:{...origin,detailDigest:hash(check),...(input&&{snapshotFileHash:input.hash})}});
      w.findings.record(d,a,{kind:'check',...origin},'check_passed',`exit:${receipt.code}`,[before.id,argv]);}, {deliveryFindings:true});
    return s.deliveryFindings.list(id).items.at(-1).evidenceRef;
  }
  const wake=async id=>{w.changed(id);await Promise.resolve();await g.idle();};
  return {config,target,requests,response,server,path,side,repo,dir,delivery,observe,wake,get s(){return s;},get g(){return g;},get w(){return w;},restart:async()=>{await close();open();}};
}

test('committed evidence wakes a real read Run: complete recipient request contains only the permitted single turn',async t=>{
  const f=await fixture(t);f.delivery();const key=await f.observe('delivery');await f.wake('delivery');
  assert.equal(f.requests.length,1);const {headers,...request}=f.requests[0];assert.deepEqual(request,{method:'POST',url:'/v1/attribution',body:{instruction,observation:{stage:'verify',expected:'check_passed',actual:'exit:1'}}});
  assert.deepEqual(Object.keys(headers).sort(),['connection','content-length','content-type','host']);assert.doesNotMatch(JSON.stringify(f.requests),/PRIVATE|private-|\.mjs|owner|token|history|tools|session|system|cwd/i);
  const o=f.s.deliveryFindings.observation(key),finding=f.s.deliveryFindings.finding(o.findingId);assert.equal(finding.owner,'original_delivery');assert.equal(finding.claimEventKey,key);assert.equal(finding.observedVersion,hash('const PRIVATE_TOKEN = ; // PRIVATE_RAW_TRACE\n'));
  assert.deepEqual(f.s.runRecords().filter(r=>r.purpose==='delivery-attribution').map(r=>[r.access,r.state,r.executionEnded]),[['read','completed',true]]);
  assert.deepEqual(f.s.evolutionRecords(),[]);
});

test('scope, exact endpoint, purpose, fields, source remap and opt-out deny even a loopback recipient',async t=>{
  const f=await fixture(t);f.delivery();f.delivery('different','q');await f.observe('different');await f.wake('different');
  const p=f.config.deliveryEvolution,grant=p.egress[0],orig={...grant};
  for(const patch of [{recipient:'other'},{sourceProject:'q'},{purpose:'inspect'},{fields:['actual','stdout']},{fields:[]}]){Object.assign(grant,orig,patch);await f.observe('delivery');await f.wake('delivery');}
  Object.assign(grant,orig);delete p.egress;await f.observe('delivery');await f.wake('delivery');p.egress=[grant];
  p.enabled=false;await f.wake('delivery');p.enabled=true;
  const key=await f.observe('delivery');const d=f.w.db.get('delivery','delivery');f.w.db.update('delivery',d.id,d.revision,{project:'q'});await f.wake(d.id);p.enabled=false;assert.equal(f.s.deliveryFindings.observation(key).findingId,undefined);assert.deepEqual(f.requests,[]);
});

test('unreadable original artifact gets a local diagnostic, no substitute read or request',async t=>{
  const f=await fixture(t),d=f.delivery(),a=f.w.db.create('attempt',{deliveryId:d.id,stage:'verify',snapshotId:d.snapshotId}),doc=f.w.db.create('artifact',{deliveryId:d.id,attemptId:a.id});
  const row=f.s.deliveryFindings.observe({deliveryId:d.id,attemptId:a.id,artifactId:doc.id,origin:{kind:'review',factId:doc.id},stage:'verify',basisDigest:hash('original fact'),expected:'review_passed',actual:'review_returned'}).observation;
  f.s.db.prepare('DELETE FROM wb_artifacts WHERE id=?').run(doc.id);await f.wake(d.id);assert.deepEqual(f.requests,[]);assert.equal(f.s.deliveryFindings.observation(row.eventKey).findingId,undefined);
  assert.equal(f.s.runRecords().find(r=>r.evidenceKey===row.eventKey)?.attributionOutcome,'evidence_unavailable');
});

const finding=(f,key)=>{const obs=f.s.deliveryFindings.observation(key);return obs.findingId&&f.s.deliveryFindings.finding(obs.findingId);};
for(const revoke of ['file','fields','endpoint','snapshot','source','receipt'])test(`queued Run rechecks ${revoke} at the actual send boundary`,async t=>{
  const f=await fixture(t);f.config.maxConcurrentRuns=1;f.delivery();const key=await f.observe('delivery');
  f.config.configPath=join(f.dir,'owner.json');const disk=structuredClone(f.config);writeFileSync(f.config.configPath,JSON.stringify(disk));
  const latch=Promise.withResolvers(),slot=f.g.runs.create({source:'task',project:'p',backend:'local'});
  const held=f.g.runs.schedule(slot,()=>latch.promise);f.w.changed('delivery');await new Promise(setImmediate);
  assert.equal(f.g.runs.queue.filter(j=>j.row.purpose==='delivery-attribution').length,1);
  if(revoke==='file'){disk.deliveryEvolution.egress=[];writeFileSync(f.config.configPath,JSON.stringify(disk));}
  else if(revoke==='fields')f.config.deliveryEvolution.egress[0].fields=['actual'];
  else if(revoke==='endpoint')f.config.deliveryEvolution.attribution.origin='http://127.0.0.1:1';
  else if(revoke==='source'){const src=f.s.sourceBinding('source-p');f.s.saveSource({...src,authGeneration:2},src.revision);}
  else{const d=f.w.db.get('delivery','delivery');f.w.db.update('delivery',d.id,d.revision,revoke==='receipt'?{checkEvidence:{0:[{...d.checkEvidence[0][0],stderr:'different detail'}]}}:{acceptancePlans:{}});}
  latch.resolve();await held.done;f.s.updateRun(slot.id,{executionEnded:true});f.g.runs.finish(slot.id,'completed');await f.g.idle();
  assert.deepEqual(f.requests,[]);assert.equal(finding(f,key),undefined);
  if(revoke==='receipt')assert.equal(f.s.runRecords().find(r=>r.evidenceKey===key)?.attributionOutcome,'evidence_unavailable');
});

test('an intact prior-format receipt without the argument-file version remains readable but unconfirmed',async t=>{
  const f=await fixture(t);f.delivery();const key=await f.observe('delivery'),a=f.w.db.get('attempt',f.s.deliveryFindings.observation(key).attemptId);f.w.db.update('attempt',a.id,a.revision,{findingCheck:null});
  await f.wake('delivery');assert.equal(finding(f,key),undefined);assert.equal(f.requests.length,1);assert.equal(f.s.deliveryFindings.observation(key).actual,'exit:1');assert.equal(f.s.runRecords().find(r=>r.evidenceKey===key)?.attributionOutcome,'unconfirmed');
});

test('a proven business file with a different hash from the adopted runner cannot claim the original delivery',async t=>{
  const f=await fixture(t),d=f.delivery(),code='const PRIVATE_TOKEN = ; // PRIVATE_RAW_TRACE\n// newer runner\n';
  assert.notEqual(d.acceptancePlans[0].commands[0].runnerHash,hash(code));writeFileSync(join(f.repo,f.path),code);
  const key=await f.observe(d.id);await f.wake(d.id);const found=finding(f,key);assert.equal(found?.observedVersion,hash(code));assert.equal(found.owner,'pending');assert.equal(found.repairRef,null);
});

test('original clause, owner-confirmed unrelated fault and unknown exits stay distinct; repeats only link',async t=>{
  const f=await fixture(t),d=f.delivery();f.delivery('room','p',true);
  f.target.separateFindings=[{acceptanceRef:findingAcceptanceRef(d),faultDigest:hash(['node-syntax/v1',f.side,hash('const PRIVATE_TOKEN = ; // PRIVATE_RAW_TRACE\n')])}];
  const original=await f.observe(d.id),side=await f.observe(d.id,f.side),generic=await f.observe(d.id,'unused',[process.execPath,'-e','process.exit(1)']);await f.wake(d.id);
  const first=finding(f,original),other=finding(f,side);assert.equal(first?.owner,'original_delivery');assert.equal(other?.owner,'independent_repair');assert.notEqual(first.repairRef,other.repairRef);assert.equal(finding(f,generic),undefined);
  const room=await f.observe('room');await f.wake('room');assert.deepEqual(finding(f,room),first);
  const child=f.delivery('repair','p',false,{repairRef:other.repairRef}),nested=await f.observe(child.id);const sends=f.requests.length;await f.wake(child.id);assert.equal(f.requests.length,sends);assert.deepEqual(finding(f,nested),other);
  assert.equal(f.w.db.all('delivery').length,3);assert.ok(!f.s.runRecords().some(r=>r.access==='write'));
});

for(const room of [false,true])test(`target repair grant alone cannot borrow original implementation approval (room=${room})`,async t=>{
  const f=await fixture(t),d=f.delivery('delivery','p',room,room?{}:{decisions:[]});if(room)f.w.db.update('delivery',d.id,d.revision,{implementationApproval:{basis:hash('old room basis')}});
  const key=await f.observe('delivery');await f.wake('delivery');assert.equal(finding(f,key)?.owner,'pending');assert.equal(finding(f,key)?.repairRef,null);
});

test('absence from original acceptance is not proof of unrelatedness, including a ruling for an obsolete snapshot',async t=>{
  const f=await fixture(t);f.delivery();f.target.separateFindings=[{acceptanceRef:hash('old scope'),faultDigest:hash(['node-syntax/v1',f.side,hash('const PRIVATE_TOKEN = ; // PRIVATE_RAW_TRACE\n')])}];
  const key=await f.observe('delivery',f.side);await f.wake('delivery');assert.equal(finding(f,key)?.owner,'pending');assert.equal(finding(f,key)?.repairRef,null);
  await f.restart();await f.g.restore();await f.g.idle();assert.equal(finding(f,key)?.owner,'pending');assert.equal(f.requests.length,1);
});

// Count real source opens AFTER the original command's execution receipt was
// saved. A late denial at claim time cannot make an earlier read disappear.
async function sourceOpens(fn, files) {
  const open=fs.openSync,seen=[];fs.openSync=function(path,...args){if(files.includes(path))seen.push(path);return open.call(this,path,...args);};syncBuiltinESMExports();
  try{await fn();return seen;}finally{fs.openSync=open;syncBuiltinESMExports();}
}
test('business diagnosis opens only the check argument, not its siblings or sensitive sources',async t=>{
  const f=await fixture(t),d=f.delivery(),secret='secrets.mjs';writeFileSync(join(f.repo,secret),'const invalid = ;\n');const key=await f.observe(d.id),other=await f.observe(d.id,secret);
  assert.deepEqual(await sourceOpens(()=>f.wake(d.id),[join(f.repo,f.side),join(f.repo,secret)]),[]);assert.equal(finding(f,key)?.owner,'original_delivery');assert.equal(finding(f,other),undefined);assert.equal(f.s.runRecords().find(r=>r.evidenceKey===other)?.attributionOutcome,'unconfirmed');
});

test('disappearance of the business runner does not make the original command receipt unreadable',async t=>{
  const f=await fixture(t),d=f.delivery(),key=await f.observe(d.id);rmSync(join(f.repo,f.path));await f.wake(d.id);
  assert.equal(f.s.deliveryFindings.observation(key).actual,'exit:1');assert.equal(finding(f,key),undefined);assert.equal(f.s.runRecords().find(r=>r.evidenceKey===key)?.attributionOutcome,'unconfirmed');
});

test('disk rebind of only the tool project denies the old source open, not the permitted summary',async t=>{
  const f=await fixture(t);f.delivery();f.response.suggestion='tool';const root=join(f.dir,'tool'),replacement=join(f.dir,'new');mkdirSync(root);mkdirSync(replacement);execFileSync('git',['init','-q',root]);f.config.projects.tools=root;
  const file=join(root,'helper.cjs');writeFileSync(file,'#!'+realpathSync(process.execPath)+'\nconst broken = ;\n',{mode:0o700});
  f.config.deliveryEvolution.targets=[{...f.target,project:'tools',type:'plugin',targetId:'helper',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(f.config,'tools',root),allowedPaths:['helper.cjs']}];
  const key=await f.observe('delivery',null,[file]);f.config.configPath=join(f.dir,'owner.json');writeFileSync(f.config.configPath,JSON.stringify({...f.config,projects:{...f.config.projects,tools:replacement}}));
  const opens=await sourceOpens(()=>f.wake('delivery'),[file]);assert.deepEqual(opens,[]);assert.equal(f.requests.length,1);assert.equal(finding(f,key),undefined);
});

for(const state of ['queued','in flight','before claim'])test(`ordinary pause when attribution is ${state} fences further actions`,async t=>{
  const f=await fixture(t),d=f.delivery();f.config.maxConcurrentRuns=1;
  // Exercise both original-delivery and independent-repair paths.
  if(state!=='in flight'){f.response.suggestion='tool';f.config.deliveryEvolution.targets=[{...f.target,project:'tools',type:'plugin',repositoryRoot:f.repo,allowedPaths:[f.path]}];}
  const key=await f.observe(d.id),pause=()=>f.w.pause(d.id,f.w.row(d.id).revision);let paused;
  if(state==='queued'){
    const latch=Promise.withResolvers(),slot=f.g.runs.create({project:'p',backend:'local',source:'task'}),held=f.g.runs.schedule(slot,()=>latch.promise);
    f.w.changed(d.id);await new Promise(setImmediate);assert.equal(f.g.runs.queue.length,1);await pause();latch.resolve();await held.done;f.s.updateRun(slot.id,{executionEnded:true});f.g.runs.finish(slot.id,'completed');await f.g.idle();
  }else{
    if(state==='in flight')f.server.beforeReply=pause;
    else{const atomic=f.s.atomic.bind(f.s);f.s.atomic=(fn,opts)=>{if(opts?.prepareFindingWrite)paused=pause();return atomic(fn,opts);};}
    await f.wake(d.id);await paused;
  }
  assert.equal(f.w.row(d.id).state,'paused');assert.equal(f.w.row(d.id).stopRequested,false);assert.equal(f.requests.length,state==='queued'?0:1);assert.ok(f.s.deliveryFindings.observation(key));assert.ok(!finding(f,key)?.repairRef);
  if(state==='before claim'){assert.ok(paused);assert.equal(finding(f,key)?.owner,'pending');}else assert.equal(finding(f,key),undefined);
});
for(const state of ['pausing','paused'])test(`room ${state} prevents new attribution even with an otherwise current room basis`,async t=>{
  const f=await fixture(t),d=f.delivery('room','p',true,{state,stopRequested:false}),key=await f.observe(d.id);await f.wake(d.id);assert.equal(f.requests.length,0);assert.equal(finding(f,key),undefined);
});

test('ignored tool input is absent from the observed version even when its current parser error matches',async t=>{
  const f=await fixture(t);f.delivery();f.response.suggestion='tool';writeFileSync(join(f.repo,'.gitignore'),f.side+'\n');f.config.deliveryEvolution.targets=[{...f.target,project:'tools',type:'plugin',repositoryRoot:f.repo,allowedPaths:[f.side]}];
  const before=workspaceSnapshot(f.repo);assert.ok(!before.files.some(x=>x.path===f.side));const key=await f.observe('delivery',f.side);await f.wake('delivery');
  writeFileSync(join(f.repo,f.side),'export const valid = true;\n');assert.equal(workspaceSnapshot(f.repo).id,before.id);assert.equal(f.s.deliveryFindings.observation(key).actual,'exit:1');assert.equal(finding(f,key),undefined);assert.equal(f.s.runRecords().find(r=>r.evidenceKey===key)?.attributionOutcome,'unconfirmed');
});

for(const registration of ['none','wrong-path','child-read','gitlink'])test(`a parent tool prefix cannot read or own a nested executable: ${registration}`,async t=>{
  const f=await fixture(t);f.delivery();f.response.suggestion='tool';const root=join(f.dir,'parent'),child=join(root,'modules','child');mkdirSync(child,{recursive:true});execFileSync('git',['init','-q',root]);f.config.projects.tools=root;
  if(registration==='gitlink')execFileSync('git',['-C',root,'update-index','--add','--cacheinfo','160000,'+'1'.repeat(40)+',modules/child']);
  else execFileSync('git',['init','-q',child]);
  const file=join(child,'helper.cjs'),code='#!'+realpathSync(process.execPath)+'\nconst bad = ;\n';writeFileSync(file,code,{mode:0o700});
  const parent={...f.target,type:'plugin',project:'tools',targetId:'parent',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(f.config,'tools',root),allowedPaths:['modules'],repair:true};
  const childTarget={...parent,targetId:'nested',repositoryRoot:child,repositoryDigest:deliveryRepositoryDigest(f.config,'tools',child),allowedPaths:[registration==='child-read'?'helper.cjs':'other.cjs'],repair:false};
  f.config.deliveryEvolution.targets=[parent,...(['wrong-path','child-read'].includes(registration)?[childTarget]:[])];
  const key=await f.observe('delivery',null,[file]),opens=await sourceOpens(()=>f.wake('delivery'),[file]),result=finding(f,key);
  if(registration==='child-read'){assert.ok(opens.length>0);assert.equal(result?.targetId,'nested');assert.equal(result.owner,'pending');assert.equal(result.repairRef,null);}
  else{assert.deepEqual(opens,[]);assert.equal(result,undefined);}
});

test('tool recipient hint cannot choose a target, tools, commands, or authority; only a bound repository and path can claim',async t=>{
  const f=await fixture(t);f.delivery('room','p',true);const tgrant={...f.target,project:'tools',type:'plugin',targetId:'plugin',repositoryRoot:f.repo,allowedPaths:[f.path]};f.config.deliveryEvolution.targets=[tgrant];
  const wrong=await f.observe('room');await f.wake('room');assert.equal(finding(f,wrong),undefined);
  f.response.suggestion='tool';f.response.tool_calls=[{name:'project_query'}];const attack=await f.observe('room');await f.wake('room');assert.equal(finding(f,attack),undefined);assert.equal(f.requests.length,2);delete f.response.tool_calls;
  f.config.deliveryEvolution.egress[0].fields=['actual'];tgrant.repair=false;const noWrite=await f.observe('room');
  const sidePath=join(f.repo,f.side);assert.deepEqual(await sourceOpens(()=>f.wake('room'),[sidePath]),[]);assert.equal(finding(f,noWrite)?.owner,'pending');assert.deepEqual(f.requests.at(-1).body.observation,{actual:'exit:1'});
  tgrant.repair=true;const badScope=await f.observe('room',f.side);assert.deepEqual(await sourceOpens(()=>f.wake('room'),[sidePath]),[]);assert.equal(finding(f,badScope),undefined);
  const prep=[],atomic=f.s.atomic.bind(f.s);f.s.atomic=(fn,options)=>{if(options?.prepareFindingWrite)prep.push([f.s.db.isTransaction,options.prepareFindingWrite]);return atomic(fn,options);};
  const ok=await f.observe('room');const git=cp.execFileSync,gitCalls=[];
  cp.execFileSync=function(file,...args){if(file==='git')gitCalls.push(f.s.db.isTransaction);return git.call(this,file,...args);};syncBuiltinESMExports();
  try{await f.wake('room');}finally{cp.execFileSync=git;syncBuiltinESMExports();}assert.ok(gitCalls.length>0);assert.ok(gitCalls.every(inTxn=>!inTxn));assert.equal(finding(f,ok)?.targetProject,'tools');assert.equal(finding(f,ok)?.owner,'independent_repair');assert.equal(finding(f,ok).id,finding(f,noWrite).id);
  assert.deepEqual(prep.map(([inTxn,op])=>[inTxn,op.kind,op.evidenceKey]),[[false,'claim',ok]]);
});

test('a tool file becoming a child repository after read cannot be linked back to its old parent',async t=>{
  const f=await fixture(t);f.delivery();f.response.suggestion='tool';const root=join(f.dir,'parent'),module=join(root,'part');mkdirSync(module,{recursive:true});execFileSync('git',['init','-q',root]);f.config.projects.tools=root;
  const file=join(module,'helper.cjs');writeFileSync(file,'#!'+realpathSync(process.execPath)+'\nconst bad = ;\n',{mode:0o700});
  f.config.deliveryEvolution.targets=[{...f.target,type:'plugin',project:'tools',targetId:'parent',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(f.config,'tools',root),allowedPaths:['part'],repair:false}];
  const key=await f.observe('delivery',null,[file]),spawn=cp.spawnSync;let parsed=0;
  cp.spawnSync=function(bin,argv,opts){const r=spawn.call(this,bin,argv,opts);if(bin===process.execPath && argv?.includes('--check')){parsed++;execFileSync('git',['init','-q',module]);}return r;};syncBuiltinESMExports();
  try{await f.wake('delivery');}finally{cp.spawnSync=spawn;syncBuiltinESMExports();}assert.equal(parsed,1);assert.equal(finding(f,key),undefined);
});

test('a scoped same-repository syntax witness does not need a repair grant or read its unapproved siblings',async t=>{
  const f=await fixture(t);f.delivery();f.response.suggestion='tool';const grant={...f.target,type:'plugin',project:'tools',targetId:'helper',repositoryRoot:f.repo,allowedPaths:[f.side],repair:false};f.config.deliveryEvolution.targets=[grant];
  const key=await f.observe('delivery',f.side);assert.deepEqual(await sourceOpens(()=>f.wake('delivery'),[join(f.repo,f.path)]),[]);
  assert.equal(finding(f,key)?.targetId,'helper');assert.equal(finding(f,key)?.owner,'pending');
});

test('a business run can identify the exact bytes of a separate broken tool, not any executable that exits one',async t=>{
  const f=await fixture(t);f.delivery();const root=join(f.dir,'separate-tool');mkdirSync(root);execFileSync('git',['init','-q',root]);f.config.projects.tools=root;
  const file=join(root,'command.cjs'),valid=join(root,'normal.cjs'),code='#!'+realpathSync(process.execPath)+'\nconst broken = ;\n';writeFileSync(file,code,{mode:0o700});
  // An executable can print the same diagnostic. It does not establish that its
  // bytes are syntactically invalid; the host never executes it to decide this.
  writeFileSync(valid,'#!'+realpathSync(process.execPath)+'\nconsole.error(__filename+":1\\nSyntaxError: fabricated");process.exit(1);\n',{mode:0o700});
  f.response.suggestion='tool';const grant={...f.target,targetId:'parser',type:'skill',project:'tools',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(f.config,'tools',root),allowedPaths:['command.cjs','normal.cjs']};f.config.deliveryEvolution.targets.push(grant);
  const key=await f.observe('delivery',null,[file]),unknown=await f.observe('delivery',null,[valid]);
  // Even an older direct-executable receipt witnessed the executable bytes, unlike node's argv[2].
  const a=f.w.db.get('attempt',f.s.deliveryFindings.observation(key).attemptId);f.w.db.update('attempt',a.id,a.revision,{findingCheck:null});await f.wake('delivery');
  const match=finding(f,key);assert.equal(match?.observedVersion,hash(code));assert.equal(match?.repositoryDigest,grant.repositoryDigest);assert.equal(match?.owner,'independent_repair');assert.equal(finding(f,unknown),undefined);
  assert.doesNotMatch(JSON.stringify(f.requests),/separate-tool|command\.cjs|fabricated/);
});

for(const mode of ['ordinary','room'])test(`the real ${mode} workflow hands an external tool failure to its owner before delivery completes`,async t=>{
  const receiver=await fixture(t);receiver.response.suggestion='tool';
  const code='#!'+realpathSync(process.execPath)+'\nconst bad = ;\n',tool=join(receiver.repo,'helper.cjs');writeFileSync(tool,code,{mode:0o700});
  const setup=({config})=>{config.projects.tools=receiver.repo;config.deliveryEvolution={...receiver.config.deliveryEvolution,targets:[{sourceProject:'p',project:'tools',type:'plugin',targetId:'helper',repair:true,repositoryRoot:receiver.repo,repositoryDigest:deliveryRepositoryDigest(config,'tools',receiver.repo),allowedPaths:['helper.cjs']}]};};
  let f,id;
  if(mode==='ordinary'){
    f=workbenchFixture(t);setup(f);const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[[tool]]});let d=await f.start();id=d.id;await f.finish(id);d=await f.finish(id);
    await f.w.decide(id,{expectedRevision:d.revision,requestKey:'fixture-approval',note:'private decision',approveImplementation:true});await f.w.idle();await f.finish(id);
  }else{f=await reviewing(t,{checks:[[tool]],checked:false,setup});id=f.id;}
  await f.w.idle();const [o]=f.store.deliveryFindings.list(id).items;assert.equal(o?.owner,'independent_repair');assert.equal(f.store.deliveryFindings.finding(o.findingId).observedVersion,hash(code));assert.notEqual(f.w.db.get('delivery',id).state,'completed');assert.equal(receiver.requests.length,1);
});

for(const change of ['none','runner restored','sibling only'])test(`real business acceptance runner uses the file version at its check: ${change}`,async t=>{
  const receiver=await fixture(t),f=workbenchFixture(t),runner='runner.mjs',code='const invalid = ;\n',node=realpathSync(process.execPath);
  f.config.deliveryEvolution={...receiver.config.deliveryEvolution,targets:[{...receiver.target,repositoryDigest:deliveryRepositoryDigest(f.config,'p',f.repo)}]};
  const checks=[[node,'--check',runner]],modified=change==='runner restored'?runner:'main.txt';
  if(change!=='none')checks.unshift([node,'-e',`require('node:fs').appendFileSync('${modified}','// changed during batch\\n')`]);
  let atLaunch;const command=f.w.command;f.w.command=(argv,options)=>{if(argv[1]==='--check')atLaunch=workspaceSnapshot(options.cwd);return command(argv,options);};
  const project=f.w.project('p');f.w.saveProject('p',project.revision,{...project,verificationCommands:checks});
  const source=await f.w.prepare('p','42','story');let d=await f.startModern({projectId:'p',objectId:'42',type:'story',snapshotId:source.snapshotId,mappingRevision:source.mappingRevision,requestKey:'real-business-syntax'});await f.w.idle();await f.finish(d.id);d=await f.finish(d.id);
  await f.w.decide(d.id,{expectedRevision:d.revision,requestKey:'fixture-approval',approveImplementation:true,note:'fixture'});await f.w.idle();const cwd=f.w.row(d.id).workspaces[0].path;writeFileSync(join(cwd,runner),code);
  writeFileSync(join(cwd,'test.json'),JSON.stringify({environment:'test',targets:[{host:'local',tenant:'local',environment:'test',job:'app',serviceId:'app',endpoint:receiver.config.deliveryEvolution.attribution.origin}]}));
  if(change==='runner restored')receiver.server.beforeReply=()=>writeFileSync(join(cwd,runner),code);
  d=await f.finish(d.id,{extra:{acceptance:{reason:'read business state',commands:[{runner,interpreter:'node',environmentFile:'test.json',args:[],scenarios:[{id:'read',requirement:'record is present',expected:{present:true}}]}]}}});
  const [row]=f.store.deliveryFindings.list(d.id).items,receipt=d.checkEvidence[0].at(-1),actual=atLaunch.files.find(x=>x.path===runner).hash,found=row.findingId&&f.store.deliveryFindings.finding(row.findingId);
  assert.equal(d.acceptancePlans[0].commands[0].runnerHash,hash(code));assert.equal(receipt.code,1);assert.equal(f.store.deliveryFindings.observation(row.evidenceRef).actual,'exit:1');assert.equal(receiver.requests.length,1);
  if(change!=='none')assert.notEqual(atLaunch.id,receipt.snapshotId);
  if(change==='runner restored'){
    assert.notEqual(actual,hash(code));assert.equal(workspaceSnapshot(cwd).id,receipt.snapshotId);assert.ok(!found);assert.equal(f.store.runRecords().find(r=>r.evidenceKey===row.evidenceRef)?.attributionOutcome,'unconfirmed');
  }else{assert.equal(actual,hash(code));assert.equal(found?.owner,'original_delivery');assert.equal(found.observedVersion,actual);}
});

for(const mode of ['ordinary','room','batch change','restored after launch','ignored'])test(`real scoped input receipt: ${mode}`,async t=>{
  const receiver=await fixture(t);receiver.response.suggestion='tool';const path='helper.mjs',code='const broken = ;\n',node=realpathSync(process.execPath),argv=[node,'--check',path];
  const checks=mode==='batch change'?[[node,'-e',`require('node:fs').appendFileSync('${path}','// new bytes\\n')`],argv]:[argv];
  const setup=({config,repo})=>{config.projects.tools=repo;config.deliveryEvolution={...receiver.config.deliveryEvolution,targets:[{sourceProject:'p',project:'tools',type:'plugin',targetId:'syntax',repair:false,repositoryRoot:repo,repositoryDigest:deliveryRepositoryDigest(config,'tools',repo),allowedPaths:[path]}]};};
  let f,id;
  if(mode==='room'){f=await reviewing(t,{checks,checked:false,setup,write:(_f,a)=>writeFileSync(join(a.cwd,path),code)});id=f.id;}
  else{
    f=workbenchFixture(t);setup(f);const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:checks});let d=await f.start();id=d.id;await f.finish(id);d=await f.finish(id);
    await f.w.decide(id,{expectedRevision:d.revision,requestKey:'fixture-approval',note:'fixture',approveImplementation:true});await f.w.idle();const cwd=f.w.row(id).workspaces[0].path;
    writeFileSync(join(cwd,path),code);if(mode==='ignored')writeFileSync(join(cwd,'.gitignore'),path+'\n');
    if(mode==='restored after launch')receiver.server.beforeReply=()=>{writeFileSync(join(cwd,path),'export const valid=true;');writeFileSync(join(cwd,path),code);};await f.finish(id);
  }
  await f.w.idle();const [row]=f.store.deliveryFindings.list(id).items,obs=f.store.deliveryFindings.observation(row.evidenceRef),attempt=f.w.db.get('attempt',obs.attemptId);
  assert.equal(obs.actual,'exit:1');assert.equal(receiver.requests.length,1);assert.equal(attempt.findingCheck?.detailDigest,hash(f.w.db.get('delivery',id).checkEvidence[0][obs.origin.commandIndex]));
  assert.equal(attempt.findingCheck.snapshotFileHash,mode==='ignored'?undefined:hash(code));
  assert.doesNotMatch(JSON.stringify([deliveryView(f.w.view(id)),receiver.requests,f.calls.filter(c=>c.method==='start').map(c=>c.input)]),/findingCheck|snapshotFileHash|detailDigest/);
  if(['ordinary','room'].includes(mode)){const found=f.store.deliveryFindings.finding(row.findingId);assert.equal(found?.owner,'pending');assert.equal(found.observedVersion,hash(code));assert.equal(found.repairRef,null);}
  else{assert.ok(!row.findingId);assert.equal(f.store.runRecords().find(r=>r.evidenceKey===row.evidenceRef)?.attributionOutcome,'unconfirmed');}
});

test('restart after explicit successful retry diagnoses the lost original detailed receipt without sending',async t=>{
  const receiver=await fixture(t),f=workbenchFixture(t),tool=join(f.dir,'check.cjs');writeFileSync(tool,'#!'+realpathSync(process.execPath)+'\nconst broken = ;\n',{mode:0o700});
  const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[[tool]]});f.config.deliveryEvolution={enabled:true,observeProjects:['p']};
  let d=await f.start();await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,requestKey:'fixture-approval',approveImplementation:true,note:'fixture'});await f.w.idle();d=await f.finish(d.id);assert.equal(d.state,'blocked');
  const [row]=f.store.deliveryFindings.list(d.id).items,key=row.evidenceRef,original=f.store.deliveryFindings.observation(key);assert.equal(d.checkEvidence[0][0].origin.attemptId,original.attemptId);
  writeFileSync(tool,'#!'+realpathSync(process.execPath)+'\nprocess.exit(0);\n');await f.w.continue(d.id,d.revision);await f.w.idle();const current=f.w.row(d.id).checkEvidence[0][0];assert.equal(current.code,0);assert.notEqual(current.origin.attemptId,original.attemptId);
  f.gateway.runs.close();await f.gateway.close();await f.gateway.idle();const config={...f.config,deliveryEvolution:receiver.config.deliveryEvolution},s=new Store(config.stateDir,config),g=new Gateway({config,store:s,agents:[],messenger:{},log(){}});
  try{g.runs.recover();await g.restore();await g.idle();assert.deepEqual(s.deliveryFindings.observation(key),original);assert.equal(s.runRecords().find(r=>r.evidenceKey===key)?.attributionOutcome,'evidence_unavailable');assert.deepEqual(receiver.requests,[]);}
  finally{g.runs.close();await g.close();await g.idle();s.close();}
});

test('restart reads committed observations missed before notification without reviving a writer',async t=>{
  const f=await fixture(t);f.delivery();const key=await f.observe('delivery');assert.deepEqual(f.requests,[]);
  const interrupted=f.g.runs.create({source:'attribution',purpose:'delivery-attribution',backend:'attribution',access:'read',project:'p',evidenceKey:key,state:'running'});
  await f.restart();f.g.runs.recover();await f.g.restore();await f.g.idle();assert.equal(f.requests.length,1);assert.equal(finding(f,key)?.owner,'original_delivery');assert.equal(f.s.runRecord(interrupted.id).executionEnded,true);
  await f.restart();await f.g.restore();await f.g.idle();assert.equal(f.requests.length,1);
});

for(const change of ['owner','snapshot','file','permission','ambiguous'])test(`confirmed request, then ${change} changes before response: no claim`,async t=>{
  const f=await fixture(t);f.delivery();const key=await f.observe('delivery'),ready=Promise.withResolvers(),release=Promise.withResolvers();f.server.beforeReply=()=>{ready.resolve();return release.promise;};const pending=f.wake('delivery');await ready.promise;
  const d=f.w.db.get('delivery','delivery');
  if(change==='owner')f.w.db.ownership.release(d.sourceKey,'workflow',d.id,d.ownershipGeneration);
  if(change==='snapshot')f.w.db.update('delivery',d.id,d.revision,{materialDigest:hash('new materials')});
  if(change==='file')writeFileSync(join(f.repo,f.path),'export const fixed = true;');
  if(change==='permission')f.target.repair=false;
  if(change==='ambiguous')f.config.deliveryEvolution.targets.push({...f.target,targetId:'alias'});
  release.resolve();await pending;assert.ok(!finding(f,key)?.repairRef);assert.equal(f.requests.length,1);
});

for(const proof of ['matched','repointed service','indirect actual'])test(`an acceptance response is an observation, not a diagnosis of service code: ${proof}`,async t=>{
  const f=await fixture(t),d=f.delivery(),targets=[{repoIndex:0,host:'fixture',tenant:'local',environment:'test',job:'job',serviceId:'app',commit:'b'.repeat(40)}];const {db}=f.w,plans=d.acceptancePlans;
  const rel=db.create('release',{deliveryId:d.id,snapshotId:d.snapshotId,steps:[{repoIndex:0,state:'verified',commit:targets[0].commit,target:targets[0]}]});
  const command={...plans[0].commands[0],repoIndex:0},a=db.create('attempt',{deliveryId:d.id,stage:'acceptance',snapshotId:d.snapshotId,generation:d.ownershipGeneration,backend:'local',releaseId:rel.id,commandIndex:0,targets,commands:[command],evidence:[],planDigest:hash([plans,targets])});
  db.update('release',rel.id,rel.revision,{acceptanceAttemptId:a.id});db.update('delivery',d.id,d.revision,{acceptanceReleaseId:rel.id});
  const records=new Set(),server=createServer((req,res)=>{const present=records.has(req.url);res.writeHead(present?200:404,{'content-type':'application/json'});res.end(JSON.stringify({valid:present}));});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(done=>server.close(done)));
  const endpoint=`http://127.0.0.1:${server.address().port}/record`,failed=await fetch(endpoint);assert.equal(failed.status,404);const actual=await failed.json();
  const context={runId:a.id+'-0',planDigest:a.planDigest,scenarios:command.scenarios,targets,endpoints:[{endpoint}]},v={...targets[0],source:'fixture GET version',observedAt:50};
  const run=f.g.runs.create({source:'workflow',workflowId:d.id,project:d.project,attemptId:a.id,purpose:'business-acceptance',backend:'local',state:'completed',executionEnded:true});
  db.update('attempt',a.id,a.revision,{context,runId:run.id});
  const result=validateReport({schema:'god-e2e/v1',runId:context.runId,planDigest:a.planDigest,environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before:[v],after:[v]},scenarios:[{id:'original',actual,fixtures:[],calls:[{endpoint,method:'GET',response:proof==='indirect actual'?{valid:true}:actual,protocol:'http',observedAt:50}]}]},context);
  f.w.acceptance.saveEvidence(a.id,result);
  if(proof==='repointed service'){const r=db.get('release',rel.id);db.update('release',r.id,r.revision,{steps:[{...r.steps[0],target:{...targets[0],serviceId:'not-the-observed-service'}}]});}
  await f.wake(d.id);const k=f.s.deliveryFindings.list(d.id).items[0].evidenceRef;
  records.add('/record');assert.deepEqual(await (await fetch(endpoint)).json(),command.scenarios[0].expected); // no software or deployment change
  assert.equal(f.s.deliveryFindings.observation(k).actual,'assertion_failed');assert.equal(finding(f,k),undefined);assert.equal(f.s.runRecords().find(r=>r.evidenceKey===k)?.attributionOutcome,'unconfirmed');
});

for(const rollback of [false,true])test(`two live claim transactions see the first writer's ${rollback?'rollback':'commit'} without replay`,async t=>{
  const f=await fixture(t);f.delivery();f.delivery('room','p',true);const keys=[await f.observe('delivery'),await f.observe('room')];
  const gate=new Int32Array(new SharedArrayBuffer(12));
  const worker=(index)=>new Worker(`const {parentPort:p,workerData:w}=require('node:worker_threads');(async()=>{
    const [{Store},{WorkflowStore},{FindingRouting}]=await Promise.all(w.modules.map(m=>import(m)));
    const s=new Store(w.config.stateDir,w.config),db=new WorkflowStore(s),r=new FindingRouting({config:w.config,db});
    const wait=(i)=>{while(Atomics.load(w.gate,i)===0)if(Atomics.wait(w.gate,i,0,5000)==='timed-out')throw Error('claim barrier timed out');};
    const atomic=s.atomic.bind(s),claim=r.f.claim.bind(r.f);let writes=0,callbacks=0;
    s.atomic=(fn,opts)=>{if(!opts?.prepareFindingWrite)return atomic(fn,opts);p.postMessage('prepared');wait(w.index);
      if(w.index===1){Atomics.store(w.gate,2,1);Atomics.notify(w.gate,2);}
      return atomic(()=>{callbacks++;return fn();},opts);};
    r.f.claim=(...args)=>{writes++;const result=claim(...args);if(!w.index){p.postMessage('uncommitted');wait(2);Atomics.wait(w.gate,2,1,200);if(w.rollback)throw Error('fixture rollback');}return result;};
    try{r.route(w.key,'business');}catch(e){if(!w.rollback||w.index||e.message!=='fixture rollback')throw e;}
    finally{s.close();}p.postMessage({writes,callbacks});})().catch(e=>{throw e;});`,{eval:true,workerData:{config:f.config,gate,index,rollback,key:keys[index],modules:['../src/store.mjs','../packages/god-workflow/store.mjs','../packages/god-workflow/finding-routing.mjs'].map(path=>import.meta.resolve(path))}});
  const first=worker(0);t.after(()=>first.terminate());const done1=once(first,'exit');assert.deepEqual(await once(first,'message'),['prepared']);
  const second=worker(1);t.after(()=>second.terminate());const done2=once(second,'exit');assert.deepEqual(await once(second,'message'),['prepared']);
  const uncommitted=once(first,'message');Atomics.store(gate,0,1);Atomics.notify(gate,0);assert.deepEqual(await uncommitted,['uncommitted']);
  assert.equal(finding(f,keys[1]).owner,'pending');const results=Promise.all([once(first,'message'),once(second,'message')]);Atomics.store(gate,1,1);Atomics.notify(gate,1);
  assert.deepEqual(await results,[[{writes:1,callbacks:1}],[{writes:rollback?1:0,callbacks:1}]]);assert.deepEqual(await Promise.all([done1,done2]),[[0],[0]]);
  const winner=finding(f,keys[0]);assert.equal(winner.claimEventKey,keys[Number(rollback)]);assert.equal(winner.revision,1);assert.deepEqual(winner,finding(f,keys[1]));
});
