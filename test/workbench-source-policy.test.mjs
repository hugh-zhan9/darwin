import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {workbenchFixture} from './fixtures/workbench.mjs';
import {Workflow} from '../packages/god-workflow/service.mjs';
const input=d=>({expectedRevision:d.revision,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,issueId:d.sourceIssue.id,requestKey:randomUUID()});
const change=f=>{const next=f.fact();next.body='新版需求';next.facts[0].text=next.body;f.setFact(next);};
const decision=async f=>f.finish((await f.start()).id,{questions:[{id:'scope',text:'请确认业务规则',options:['方案 A','方案 B']}]});

test('coordination changes leave the adopted snapshot, decisions and artifacts intact and do not accumulate snapshots',async t=>{
 const f=workbenchFixture(t);f.source.manualOnly=true;f.gateway.workitems.configure([f.source]);let context={documents:[{key:'prd',name:'PRD',text:'link',links:[]}],descriptions:[],schedules:[{key:'dev',state:'doing',people:[{id:'a'}],start:1}]};f.provider.requirementContext=async()=>structuredClone(context);
 let d=await decision(f);const old=d.snapshotId,count=f.w.db.all('snapshot').length;
 const next=f.fact();next.state='closed';next.version=999;next.facts.push({id:'context:nodes',kind:'body',text:'changed node owner'});f.setFact(next);context.schedules=[{key:'dev',state:'done',people:[{id:'b'}],start:999}];
 await f.w.sourceCurrent(f.w.row(d.id));d=await f.w.refreshSource(d.id);
 assert.equal(d.snapshotId,old);assert.ok(!d.sourceChanged);assert.ok(!d.sourceIssue);assert.equal(f.w.db.all('snapshot').length,count);assert.ok(d.artifacts.every(a=>a.valid));
 await f.w.decide(d.id,{expectedRevision:d.revision,note:'选择 A',requestKey:randomUUID()});await f.w.idle();assert.equal(f.w.row(d.id).state,'running');
});

test('content change holds the next phase but preserves the completed original run and an explicit pin resumes the same delivery',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const snapshot=d.snapshotId;change(f);d=await f.w.refreshSource(d.id);
 assert.equal(d.sourceChanged,true);assert.equal(d.canKeepSource,false);await assert.rejects(f.w.keepSource(d.id,input(d)),/当前运行/);
 d=await f.finish(d.id,{document:'原阶段完整产物'});assert.equal(d.state,'blocked');assert.equal(d.stage,'design');assert.ok(d.artifacts.some(a=>a.text==='原阶段完整产物'&&a.valid));
 const count=f.calls.length,request=input(d);d=await f.w.keepSource(d.id,request);assert.equal(d.sourcePinned,true);assert.equal(d.snapshotId,snapshot);assert.equal(f.calls.length,count);assert.equal(d.sourceChanged,false);
 await f.w.keepSource(d.id,request);assert.equal(f.w.row(d.id).decisions.filter(x=>x.kind==='source_pin').length,1);
 await f.w.continue(d.id,d.revision);await f.w.idle();assert.equal(f.w.row(d.id).state,'running');assert.equal(f.w.row(d.id).snapshotId,snapshot);assert.equal(f.calls.filter(c=>c.method==='start').length,2);
});

test('unstable content has a distinct warning and can be pinned without treating it as a known new version',async t=>{
 const f=workbenchFixture(t);let d=await decision(f);f.provider.read=async()=>{throw Object.assign(Error('Meegle 来源 revision_changed。'),{code:'revision_changed'});};
 await assert.rejects(f.w.sourceCurrent(f.w.row(d.id)),{code:'source_unstable'});d=f.w.view(d.id);assert.equal(d.sourceIssue.kind,'unstable');assert.equal(d.sourceIssue.newSnapshotId,null);assert.equal(d.state,'needs_decision');
 d=await f.w.keepSource(d.id,input(d));await f.w.sourceCurrent(f.w.row(d.id));assert.equal(d.sourcePinned,true);
 const reads=f.calls.filter(c=>c.method==='start').length;await f.w.decide(d.id,{expectedRevision:d.revision,note:'选择 A',requestKey:randomUUID()});await f.w.idle();assert.equal(f.calls.filter(c=>c.method==='start').length,reads+1);
});

test('pins survive service reconstruction but stale confirmations, new basis and identity changes cannot use them',async t=>{
 const f=workbenchFixture(t);let d=await decision(f);change(f);d=await f.w.refreshSource(d.id);const req=input(d);
 await assert.rejects(f.w.keepSource(d.id,{...req,issueId:'old'}),{code:'stale_action'});await assert.rejects(f.w.keepSource(d.id,{...req,materialDigest:'different'}),{code:'stale_action'});
 d=await f.w.keepSource(d.id,req);const restarted=new Workflow({gateway:f.gateway});t.after(()=>restarted.close());assert.equal(restarted.pinnedSource(restarted.row(d.id)),true);await restarted.sourceCurrent(restarted.row(d.id));
 f.w.update(d.id,{materialDigest:'changed'});assert.equal(f.w.pinnedSource(f.w.row(d.id)),false);f.w.update(d.id,{materialDigest:null});
 const source=f.store.sourceBinding('meegle');f.gateway.workitems.updateSource('meegle',{authGeneration:source.authGeneration+1});assert.equal(f.w.pinnedSource(f.w.row(d.id)),false);await assert.rejects(f.w.sourceCurrent(f.w.row(d.id)),{code:'identity_changed'});
});

test('adoption or explicit material reread clears the pin and old authorization',async t=>{
 for(const operation of ['adopt','reread'])await t.test(operation,async t=>{
  const f=workbenchFixture(t);let d=await decision(f);change(f);d=await f.w.refreshSource(d.id);d=await f.w.keepSource(d.id,input(d));
  if(operation==='adopt')f.w.adopt(d.id,d.revision,d.newSnapshotId);else await f.w.retryDocuments(d.id,d.revision);
  await f.w.idle();assert.equal(f.w.row(d.id).sourcePin,null);assert.equal(f.w.view(d.id).sourcePinned,false);assert.equal(f.w.row(d.id).autoRelease.enabled,false);
 });
});

test('pending or unknown external effects must be inspected, while settled approval/verification waits allow a pin without sending',async t=>{
 for(const [state,allowed] of [['unknown',false],['submitting',false],['running',false],['verifying',false],['approval_required',true],['deployed',true]])await t.test(state,async t=>{
  const f=workbenchFixture(t);let d=await decision(f);change(f);d=await f.w.refreshSource(d.id);
  const release=f.w.db.create('release',{kind:'deploy',deliveryId:d.id,state,steps:[{state,processEnded:true}]});const before=f.calls.length;
  if(allowed){await f.w.keepSource(d.id,input(d));assert.equal(f.w.view(d.id).sourcePinned,true);}else await assert.rejects(f.w.keepSource(d.id,input(d)),{code:'release_busy'});
  assert.equal(f.w.db.get('release',release.id).state,state);assert.equal(f.calls.length,before);
 });
});

test('a pinned requirement cannot bypass latest content validation for platform writeback',async t=>{
 const f=workbenchFixture(t);let d=await decision(f);change(f);d=await f.w.refreshSource(d.id);d=await f.w.keepSource(d.id,input(d));f.w.update(d.id,{state:'completed'});
 await assert.rejects(f.w.writebackContext(d.id),{code:'source_changed'});assert.equal(f.w.view(d.id).sourcePinned,true);
});
