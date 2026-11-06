import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { FluxReleases } from '../packages/god-integrations/flux.mjs';

async function ready(t,{manualOnly=false}={}){const f=workbenchFixture(t);if(manualOnly){f.source.manualOnly=true;f.gateway.workitems.configure([f.source]);}f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'实现已确认的范围',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);writeFileSync(join(d.workspaces[0].path,'main.txt'),'feature\n');d=await f.finish(d.id);d=await f.finish(d.id);
 const preview=f.w.gitChanges.prepare(d.id,{expectedRevision:d.revision,message:'fixture delivery',push:false});await f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash});d=f.w.view(d.id);
 const project=f.w.project('p');f.w.saveProject('p',project.revision,{...project,environments:[{id:'qa',host:'console.nexita.net',tenant:'youfi',environment:'qa',job:'account',repoIndex:0,healthCommands:[[process.execPath,'-e','process.stdout.write("healthy")']],rollback:'previous commit and configuration snapshot'}]});
 let deploys=0;f.w.releases.adapter={target:async env=>({host:env.host,tenant:env.tenant,environment:'full-qa',job:env.job,serviceId:'service-1'}),deploy:async()=>{deploys++;return{state:'deployed',receipt:{status:'done'}};},inspect:async()=>({state:'unknown'}),close(){}};
 const prepare=()=>f.w.releases.prepare(d.id,{expectedRevision:f.w.row(d.id).revision,environmentIds:['qa'],changeContent:'fixture change'});return{...f,d,prepare,deploys:()=>deploys};}

test('explicit Git commit is isolated, release preview is side-effect free and verification is recorded separately',async t=>{
 const f=await ready(t);assert.equal(f.git(['show','HEAD:main.txt']),'baseline');const r=await f.prepare();assert.equal(f.deploys(),0);
 await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();const result=f.w.releases.row(r.id);assert.equal(f.deploys(),1);assert.equal(result.state,'verified');assert.equal(result.steps[0].verification[0].code,0);assert.equal(f.w.row(f.d.id).state,'completed');assert.ok(result.owners.every(o=>!f.w.db.ownership.get(o.resource_key).active));
 await assert.rejects(f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash}),/已变化/);assert.equal(f.deploys(),1);
});

test('accepted-but-lost release remains unknown and retains resource ownership through recovery',async t=>{
 const f=await ready(t);let calls=0;f.w.releases.adapter.deploy=async()=>{calls++;throw Error('response lost after dispatch');};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();let observed=f.w.releases.row(r.id);assert.equal(observed.state,'unknown');assert.ok(observed.owners.every(o=>f.w.db.ownership.get(o.resource_key).active));
 f.w.releases.recover();await f.w.releases.inspect(r.id);assert.equal(calls,1);assert.equal(f.w.releases.row(r.id).state,'unknown');
 const next=await f.prepare();await assert.rejects(f.w.releases.confirm(next.id,{expectedRevision:next.revision,payloadHash:next.payloadHash}),/已有执行/);assert.equal(calls,1);
});

test('source and code changes invalidate release previews before the writer',async t=>{
 const f=await ready(t),r=await f.prepare();writeFileSync(join(f.w.row(f.d.id).workspaces[0].path,'main.txt'),'changed\n');await assert.rejects(f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash}),/验证结论/);assert.equal(f.deploys(),0);
});

test('platform approval requires separate execution and cannot be double-clicked',async t=>{
 const f=await ready(t);let execute=0;f.w.releases.adapter.deploy=async()=>({state:'approval_required',requestId:'approval-42',approval:{canExecute:true}});f.w.releases.adapter.executeApproved=async()=>{execute++;return{state:'deployed'};};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();let observed=f.w.releases.row(r.id);assert.equal(observed.state,'approval_required');assert.equal(execute,0);
 await f.w.releases.executeApproval(r.id,observed.revision,0);await assert.rejects(f.w.releases.executeApproval(r.id,observed.revision,0),/已变化/);await f.w.idle();assert.equal(execute,1);assert.equal(f.w.releases.row(r.id).state,'verified');
});

test('deployment success with failed health checks remains deployed and does not resubmit deployment',async t=>{
 const f=await ready(t);f.w.releases.command=async()=>{throw Object.assign(Error('unhealthy'),{evidence:{code:1,stderr:'probe failed'}});};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();const observed=f.w.releases.row(r.id);assert.equal(observed.state,'deployed');assert.equal(observed.steps[0].verification[0].code,1);assert.equal(f.w.row(f.d.id).state,'verified');assert.equal(f.deploys(),1);
});

test('Flux adapter uses concrete installed CLI contract and refuses unrelated receipt identity',async t=>{
 const f=workbenchFixture(t),commit=f.git(['rev-parse','HEAD']),calls=[];
 const adapter=new FluxReleases({bin:process.execPath,cli:async(_bin,args)=>{calls.push(args);return{job_name:'account',environment:'qa',commit,status:'done'};}});
 const step={cwd:f.repo,commit,branch:'main',changeContent:'change',target:{job:'account',environment:'qa'}};
 assert.equal((await adapter.deploy(step)).state,'deployed');assert.ok(calls[0].includes('--no-input'));assert.ok(calls[0].includes('--yes'));assert.equal(calls[0][calls[0].indexOf('--commit')+1],commit);
 adapter.cli=async()=>({job_name:'other',environment:'qa',commit,status:'done'});await assert.rejects(adapter.deploy(step),/授权目标/);
 const before=calls.length;assert.equal((await adapter.inspect({...step,requestId:null})).state,'unknown');assert.equal(calls.length,before);
});

test('retrying failed acceptance only reruns checks, never deployment',async t=>{
 const f=await ready(t);f.w.releases.command=async()=>{throw Object.assign(Error('unhealthy'),{evidence:{code:1}});};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();let observed=f.w.releases.row(r.id);assert.equal(observed.state,'deployed');
 f.w.releases.command=async()=>({code:0,stdout:'verified'});await f.w.releases.verifyAgain(r.id,observed.revision,0);await f.w.idle();assert.equal(f.deploys(),1);assert.equal(f.w.releases.row(r.id).state,'verified');
});

test('multi-service partial release keeps successful evidence and all unresolved ownership',async t=>{
 const f=await ready(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,environments:[...p.environments,{...p.environments[0],id:'qa-two',job:'second'}]});let calls=0;
 f.w.releases.adapter.target=async e=>({host:e.host,tenant:e.tenant,environment:e.environment,job:e.job,serviceId:e.job});f.w.releases.adapter.deploy=async()=>{if(++calls===2)throw Error('second response lost');return{state:'deployed'};};
 const r=await f.w.releases.prepare(f.d.id,{expectedRevision:f.w.row(f.d.id).revision,environmentIds:['qa','qa-two'],changeContent:'ordered release'});await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();const result=f.w.releases.row(r.id);assert.equal(result.steps[0].state,'verified');assert.equal(result.steps[1].state,'unknown');assert.ok(result.owners.every(o=>f.w.db.ownership.get(o.resource_key).active));assert.equal(calls,2);
});

test('new requirement invalidates a prepared release without invoking platform writer',async t=>{
 const f=await ready(t),r=await f.prepare(),next=f.fact();next.body='new release scope';f.setFact(next);
 await assert.rejects(f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash}),/新版本/);assert.equal(f.deploys(),0);
});

test('queued release rechecks source generation before any platform mutation',async t=>{
 const f=await ready(t),blocker=f.gateway.runs.create({source:'chat',project:'p',backend:'local',target:f.store.target('owner')});f.gateway.runs.slots.add(blocker.id);f.store.updateRun(blocker.id,{state:'running'});
 const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(f.gateway.runs.queue.length,1);f.w.update(f.d.id,{sourceChanged:true});f.gateway.runs.finish(blocker.id,'completed');await f.w.idle();assert.equal(f.deploys(),0);assert.equal(f.w.releases.row(r.id).state,'failed');
});

test('verified steps recover atomic finalization rather than leaving verified release with held resources',async t=>{
 const f=await ready(t);const r=await f.prepare(),key=JSON.stringify(['flux','host','tenant','env','service']);const owners=f.w.db.reserveResources(r.id,[key]);f.w.releases.change(r.id,{state:'verifying',owners});f.w.releases.step(r.id,0,{state:'verified'});
 assert.equal(f.w.releases.row(r.id).state,'finalizing');assert.equal(f.w.db.ownership.get(key).active,1);assert.equal(f.w.row(f.d.id).state,'verified');
 f.w.releases.recover();assert.equal(f.w.releases.row(r.id).state,'verified');assert.equal(f.w.row(f.d.id).state,'completed');assert.equal(f.w.db.ownership.get(key).active,0);
});

test('completed workflow previews platform writeback through the existing verified action ledger',async t=>{
 const f=await ready(t,{manualOnly:true}),r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();f.gateway.workitems.configure([{...f.source,enabled:true}]);let writes=0;
 f.provider.availableActions=async()=>['comment'];f.provider.performAction=async(_s,_a,context)=>{context.beforeWrite();writes++;return{remoteId:'comment-1'};};f.provider.reconcileAction=async(_s,a)=>({state:'delivered',verified:true,remoteId:'comment-1',author:f.source.account,payloadHash:a.payloadHash});
 const draft=await f.w.previewWriteback(f.d.id,[{kind:'comment',body:'QA 已发布并通过验收'}]);assert.equal(writes,0);assert.equal(draft.actions[0].sourceConfig.account,f.source.account);
 const result=await f.gateway.workitems.confirmAction(draft.id,draft.revision);assert.equal(writes,1);assert.equal(result.state,'delivered');await assert.rejects(f.gateway.workitems.confirmAction(draft.id,draft.revision),/草稿已变化/);
});

test('unknown health process cannot borrow the earlier deployment process termination proof',async t=>{
 const {spawn}=await import('node:child_process');const f=await ready(t),child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});await new Promise(resolve=>child.once('spawn',resolve));t.after(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}});
 f.w.releases.command=async(_args,options)=>{options.onSpawn(child.pid);throw Object.assign(Error('descendant alive'),{uncertain:true});};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();let row=f.w.releases.row(r.id);assert.equal(row.state,'unknown');assert.equal(row.steps[0].processEnded,true);assert.equal(row.steps[0].healthEnded,false);assert.ok(f.gateway.runs.slots.has(row.steps[0].runId));
 await f.w.releases.inspect(r.id);assert.equal(f.w.releases.row(r.id).state,'unknown');assert.ok(f.gateway.runs.slots.has(row.steps[0].runId));
 const exited=new Promise(resolve=>child.once('exit',resolve));process.kill(-child.pid,'SIGKILL');await exited;await f.w.releases.inspect(r.id);row=f.w.releases.row(r.id);assert.equal(row.state,'deployed');assert.equal(f.gateway.runs.slots.has(row.steps[0].runId),false);
});

test('old release finalization never completes a different adopted requirement snapshot',async t=>{
 const f=await ready(t),r=await f.prepare(),key=JSON.stringify(['flux','test','tenant','qa','service']);const owners=f.w.db.reserveResources(r.id,[key]);f.w.releases.change(r.id,{state:'verifying',owners});f.w.releases.step(r.id,0,{state:'verified'});
 f.w.update(f.d.id,{sourceChanged:true,newSnapshotId:'new'});assert.throws(()=>f.w.adopt(f.d.id,f.w.row(f.d.id).revision,'new'),/原发布/);
 f.w.update(f.d.id,{snapshotId:'new',state:'ready',stage:'analyze',sourceChanged:false});f.w.releases.finalize(r.id);assert.equal(f.w.row(f.d.id).state,'ready');assert.equal(f.w.releases.row(r.id).state,'verified');
});

test('queued Git confirmation rechecks HEAD even when file contents are unchanged',async t=>{
 const f=await ready(t),d=f.w.view(f.d.id),preview=f.w.gitChanges.prepare(d.id,{expectedRevision:d.revision,message:'approved commit',push:false});const blocker=f.gateway.runs.create({source:'chat',project:'p',backend:'local',target:f.store.target('owner')});f.gateway.runs.slots.add(blocker.id);f.store.updateRun(blocker.id,{state:'running'});
 const pending=f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash});const rejected=assert.rejects(pending,/HEAD/);await new Promise(resolve=>setImmediate(resolve));
 const {git}=await import('../packages/god-core/workspaces.mjs');git(d.workspaces[0].path,['-c','commit.gpgsign=false','commit','--allow-empty','-m','new parent']);f.gateway.runs.finish(blocker.id,'completed');await rejected;assert.equal(f.w.db.get('release',preview.id).state,'failed');
});

test('release confirmation requires the exact preview payload hash',async t=>{
 const f=await ready(t),r=await f.prepare();await assert.rejects(f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:'different'}),/预览已变化/);assert.equal(f.deploys(),0);
});

test('Git admission rejection and queued cancellation release resources with non-execution proof',async t=>{
 const f=await ready(t),prepare=()=>f.w.gitChanges.prepare(f.d.id,{expectedRevision:f.w.row(f.d.id).revision,message:'queued commit',push:false});
 let preview=prepare();f.gateway.runs.maintenance=true;await assert.rejects(f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash}),/更新本机/);f.gateway.runs.maintenance=false;
 let row=f.w.db.get('release',preview.id);assert.equal(row.state,'failed');assert.ok(row.owners.every(o=>!f.w.db.ownership.get(o.resource_key).active));assert.equal(f.store.runRecord(row.runId).executionEnded,true);
 const blocker=f.gateway.runs.create({source:'chat',project:'p',backend:'local',target:f.store.target('owner')});f.gateway.runs.slots.add(blocker.id);f.store.updateRun(blocker.id,{state:'running'});preview=prepare();
 const pending=f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash}),rejected=assert.rejects(pending,/取消/);await new Promise(resolve=>setImmediate(resolve));row=f.w.db.get('release',preview.id);f.gateway.runs.cancel(row.runId);await rejected;assert.equal(f.w.db.get('release',row.id).state,'failed');assert.ok(row.owners.every(o=>!f.w.db.ownership.get(o.resource_key).active));assert.equal(f.store.runRecord(row.runId).executionEnded,true);
});

test('Git preview cannot authorize a different adopted requirement even with identical verified code',async t=>{
 const f=await ready(t),preview=f.w.gitChanges.prepare(f.d.id,{expectedRevision:f.w.row(f.d.id).revision,message:'old scope',push:false});const next=f.fact();next.body='new confirmed requirement';f.setFact(next);let d=await f.w.refreshSource(f.d.id);f.w.adopt(d.id,d.revision,d.newSnapshotId);await f.w.idle();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'确认新范围',requestKey:randomUUID()});await f.w.idle();await f.finish(d.id);await f.finish(d.id);
 await assert.rejects(f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash}),/需求版本/);assert.equal(f.w.db.get('release',preview.id).state,'prepared');
});

test('unknown approved execution never becomes executable again from a stale approval observation',async t=>{
 const f=await ready(t);let executes=0;f.w.releases.adapter.deploy=async()=>({state:'approval_required',requestId:'req',approval:{canExecute:true}});f.w.releases.adapter.executeApproved=async()=>{executes++;throw Error('execution response lost');};f.w.releases.adapter.inspect=async()=>({state:'approval_required',requestId:'req',approval:{canExecute:true}});
 const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();let row=f.w.releases.row(r.id);await f.w.releases.executeApproval(r.id,row.revision,0);await f.w.idle();await f.w.releases.inspect(r.id);row=f.w.releases.row(r.id);assert.equal(row.state,'unknown');await assert.rejects(f.w.releases.executeApproval(r.id,row.revision,0),/已变化/);assert.equal(executes,1);
});

test('unknown re-verification settles the new health Run rather than the earlier deployment Run',async t=>{
 const {spawn}=await import('node:child_process');const f=await ready(t);f.w.releases.command=async()=>{throw Object.assign(Error('initial probe failed'),{evidence:{code:1}});};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();const old=f.w.releases.row(r.id).steps[0].runId;
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});await new Promise(resolve=>child.once('spawn',resolve));t.after(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}});
 f.w.releases.command=async(_a,o)=>{o.onSpawn(child.pid);throw Object.assign(Error('still alive'),{uncertain:true});};let row=f.w.releases.row(r.id);await f.w.releases.verifyAgain(r.id,row.revision,0);await f.w.idle();row=f.w.releases.row(r.id);const fresh=row.steps[0].runId;assert.notEqual(fresh,old);assert.ok(f.gateway.runs.slots.has(fresh));const ended=new Promise(resolve=>child.once('exit',resolve));process.kill(-child.pid,'SIGKILL');await ended;await f.w.releases.inspect(r.id);assert.equal(f.gateway.runs.slots.has(fresh),false);assert.equal(f.store.runRecord(fresh).executionEnded,true);
});

test('re-verification rejected or cancelled before execution remains retryable without deployment replay',async t=>{
 const f=await ready(t);f.w.releases.command=async()=>{throw Object.assign(Error('initial check failed'),{evidence:{code:1}});};const r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();let row=f.w.releases.row(r.id);f.gateway.runs.maintenance=true;
 await f.w.releases.verifyAgain(r.id,row.revision,0).catch(()=>{});await f.w.idle();row=f.w.releases.row(r.id);assert.equal(row.state,'deployed');assert.equal(f.store.runRecord(row.steps[0].runId).executionEnded,true);f.gateway.runs.maintenance=false;
 const blocker=f.gateway.runs.create({source:'chat',project:'p',backend:'local',target:f.store.target('owner')});f.gateway.runs.slots.add(blocker.id);f.store.updateRun(blocker.id,{state:'running'});await f.w.releases.verifyAgain(r.id,row.revision,0);row=f.w.releases.row(r.id);f.gateway.runs.cancel(row.steps[0].runId);await f.w.idle();assert.equal(f.w.releases.row(r.id).state,'deployed');assert.equal(f.store.runRecord(row.steps[0].runId).executionEnded,true);assert.equal(f.deploys(),1);
});

test('release recovery settles terminal local Runs and proves queued actions never wrote',async t=>{
 const f=await ready(t),r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();const row=f.w.releases.row(r.id),runId=row.steps[0].runId;
 f.store.updateRun(runId,{executionEnded:false,state:'unknown'});f.gateway.runs.slots.add(runId);f.w.recover();assert.equal(f.gateway.runs.slots.has(runId),false);assert.equal(f.store.runRecord(runId).executionEnded,true);
});

test('changed PRD material invalidates confirmed writeback before the platform writer',async t=>{
 const f=await ready(t,{manualOnly:true}),r=await f.prepare();await f.w.releases.confirm(r.id,{expectedRevision:r.revision,payloadHash:r.payloadHash});await f.w.idle();f.gateway.workitems.configure([{...f.source,enabled:true}]);let writes=0;
 f.provider.availableActions=async()=>['comment'];f.provider.performAction=async()=>{writes++;return{remoteId:'c'};};f.provider.reconcileAction=async()=>({state:'unknown'});
 const draft=await f.w.previewWriteback(f.d.id,[{kind:'comment',body:'verified'}]);f.provider.requirementContext=async()=>({documents:[{key:'prd',name:'PRD',text:'https://example.test/new',links:['https://example.test/new']}],descriptions:[],schedules:[]});await assert.rejects(f.gateway.workitems.confirmAction(draft.id,draft.revision),/远端源版本已变化/);assert.equal(writes,0);
});
