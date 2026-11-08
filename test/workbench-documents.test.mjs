import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {workbenchFixture} from './fixtures/workbench.mjs';
const url='https://example.feishu.cn/wiki/WikiDocForFixture';
function withDocument(f){const fact=f.fact();fact.requirementContext={documents:[{name:'PRD',links:[url]}],descriptions:[],schedules:[]};f.setFact(fact);}
const document=(text='真实PRD正文')=>({url,labels:['PRD'],title:'业务需求',markdown:text,status:'read',digest:text,observedAt:100,totalLength:Array.from(text).length});

test('host reads linked PRD before readonly analysis and reuses its adopted version in design',async t=>{
 const f=workbenchFixture(t);withDocument(f);let reads=0;f.w.documents={read:async()=>{reads++;return[document(reads===1?'原PRD完整正文':'后续变化的PRD')];}};
 let d=await f.start();assert.equal(reads,1);assert.equal(f.calls.find(c=>c.method==='create').mode,'inspect');assert.match(f.calls.find(c=>c.method==='start').input[0].text,/原PRD完整正文/);assert.ok(d.materialDigest);assert.equal(f.w.db.get('attempt',d.activeAttemptId).materialDigest,d.materialDigest);
 d=await f.finish(d.id);assert.equal(reads,1);assert.match(f.calls.findLast(c=>c.method==='start').input[0].text,/原PRD完整正文/);assert.doesNotMatch(f.calls.findLast(c=>c.method==='start').input[0].text,/后续变化的PRD/);
});
test('explicit document reread retains the delivery but invalidates old design and automatic authorization',async t=>{
 const f=workbenchFixture(t);withDocument(f);let reads=0;f.w.documents={read:async()=>[document(++reads===1?'旧资料':'新资料')]};let d=await f.start();d=await f.finish(d.id,{document:'必须丢弃的旧分析'});d=await f.finish(d.id,{document:'必须丢弃的旧设计'});const old=d.materialDigest;f.w.update(d.id,{autoRelease:{enabled:true,status:'idle',authorization:{snapshotId:d.snapshotId}}});
 await f.w.retryDocuments(d.id,f.w.row(d.id).revision);await f.w.idle();d=f.w.view(d.id);assert.equal(d.stage,'analyze');assert.equal(reads,2);assert.notEqual(d.materialDigest,old);assert.equal(d.autoRelease.enabled,false);assert.ok(d.artifacts.filter(a=>a.stage==='design').every(a=>!a.valid));assert.equal(d.decisions.length,0);assert.doesNotMatch(f.calls.findLast(c=>c.method==='start').input[0].text,/必须丢弃的旧分析|必须丢弃的旧设计/);
});
test('material version is part of automatic publication authorization',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=f.w.update(d.id,{branchName:'god-delivery/'+d.id.slice(0,12),materialDigest:'adopted'});const proof=f.w.autoRelease.authorize(d,{enabled:true,environments:['qa']});f.w.update(d.id,{autoRelease:proof});assert.doesNotThrow(()=>f.w.autoRelease.guard(f.w.row(d.id)));f.w.update(d.id,{materialDigest:'new-version'});assert.throws(()=>f.w.autoRelease.guard(f.w.row(d.id)),/授权已失效/);
});

test('a late document response after pause cannot create a native session or fill adopted materials',async t=>{
 const f=workbenchFixture(t);withDocument(f);let release,started;const reading=new Promise(r=>{started=r;});f.w.documents={read:async()=>{started();return new Promise(r=>{release=r;});}};
 const p=await f.w.prepare('p','42','story'),d=await f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID()});let timer;try{await Promise.race([reading,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('document reader did not start')),3000);})]);await f.w.pause(d.id,f.w.row(d.id).revision);}finally{clearTimeout(timer);release?.([document('晚到正文')]);}await f.w.idle();assert.equal(f.w.row(d.id).state,'paused');assert.equal(f.w.row(d.id).referenceDocuments,undefined);assert.equal(f.calls.filter(c=>c.method==='create').length,0);
});
test('new source adoption clears frozen reference materials and reads the new adopted version',async t=>{
 const f=workbenchFixture(t);withDocument(f);let reads=0;f.w.documents={read:async()=>[document(++reads===1?'旧正文':'重新读取的新正文')]};let d=await f.start();const oldSnapshot=d.snapshotId,oldDigest=d.materialDigest;await f.w.pause(d.id,d.revision);d=await f.finish(d.id,{status:'interrupted'});const next=f.fact();next.body='新版本';next.facts[0].text='新版本';f.setFact(next);d=await f.w.refreshSource(d.id);const adopted=f.w.adopt(d.id,d.revision,d.newSnapshotId);assert.equal(adopted.referenceDocuments,null);assert.equal(adopted.materialDigest,null);await f.w.idle();d=f.w.view(d.id);assert.notEqual(d.snapshotId,oldSnapshot);assert.notEqual(d.materialDigest,oldDigest);assert.equal(d.materialSnapshotId,d.snapshotId);assert.equal(d.referenceDocuments[0].markdown,'重新读取的新正文');assert.equal(reads,2);
});
test('upgraded tasks cannot silently inject new documents into already approved development',async t=>{
 const f=workbenchFixture(t);withDocument(f);let reads=0;f.w.documents={read:async()=>{reads++;return[document()];}};let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);d=f.w.update(d.id,{referenceDocuments:null,materialSnapshotId:null,materialDigest:null});await f.w.decide(d.id,{expectedRevision:d.revision,note:'确认原方案',approveImplementation:true,requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);assert.equal(d.state,'blocked');assert.match(d.error,/重新读取文档并分析/);assert.equal(reads,1);assert.ok(!f.calls.some(c=>c.method==='create'&&c.mode==='write'));
});

test('rereading cannot invalidate materials when an external operation starts during source verification',async t=>{
 for(const state of ['submitting','unknown']){const f=workbenchFixture(t);withDocument(f);f.w.documents={read:async()=>[document()]};let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);const oldDigest=d.materialDigest;let resolve;const original=f.w.sourceCurrent.bind(f.w);f.w.sourceCurrent=async()=>new Promise(r=>{resolve=r;});const retry=f.w.retryDocuments(d.id,d.revision);f.w.db.create('release',{kind:'git',deliveryId:d.id,state,steps:[]});resolve();f.w.sourceCurrent=original;await assert.rejects(retry,/原外部操作/);assert.equal(f.w.row(d.id).materialDigest,oldDigest);assert.equal(f.w.row(d.id).stage,'design');assert.ok(f.w.artifacts(d.id).some(a=>a.stage==='design'&&a.valid));}
});
test('rereading retires known-unsent operation previews instead of leaving old confirmations valid',async t=>{
 const f=workbenchFixture(t);withDocument(f);f.w.documents={read:async()=>[document()]};let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);const preview=f.w.db.create('release',{kind:'git',deliveryId:d.id,state:'prepared',steps:[]});await f.w.retryDocuments(d.id,d.revision);await f.w.idle();assert.equal(f.w.db.get('release',preview.id).state,'failed');assert.match(f.w.db.get('release',preview.id).error,/旧操作预览已失效/);
});

test('a changed source binding while CLI reads cannot fill an old delivery with the late text',async t=>{
 const f=workbenchFixture(t);withDocument(f);let release,started;const reading=new Promise(r=>{started=r;});f.w.documents={read:async()=>{started();return new Promise(r=>{release=r;});}};const prepared=await f.w.prepare('p','42','story'),d=await f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:prepared.snapshotId,mappingRevision:prepared.mappingRevision,requestKey:randomUUID()});let timer;
 try{await Promise.race([reading,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('reader did not start')),3000);})]);const source=f.store.sourceBinding('meegle');f.gateway.workitems.updateSource('meegle',{authGeneration:source.authGeneration+1});}finally{clearTimeout(timer);release?.([document('不得采用的晚到正文')]);}
 await f.w.idle();assert.equal(f.w.row(d.id).referenceDocuments,undefined);assert.equal(f.calls.filter(c=>c.method==='create').length,0);assert.match(f.w.row(d.id).error,/来源身份已变化/);
});

test('rereading archives the original user decisions without applying them to the new document version',async t=>{
 const f=workbenchFixture(t);withDocument(f);f.w.documents={read:async()=>[document()]};let d=await f.start();d=await f.finish(d.id,{questions:[{id:'scope',text:'请确认范围',options:[]}]});await f.w.decide(d.id,{expectedRevision:d.revision,note:'原版本的重要范围决定',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);await f.w.pause(d.id,d.revision);d=await f.finish(d.id,{status:'interrupted'});
 await f.w.retryDocuments(d.id,d.revision);await f.w.idle();d=f.w.view(d.id);assert.equal(d.decisions.length,0);assert.ok(d.artifacts.some(a=>a.stage==='decision'&&!a.valid&&a.text.includes('原版本的重要范围决定')));assert.doesNotMatch(f.calls.findLast(c=>c.method==='start').input[0].text,/原版本的重要范围决定/);
});

test('adopting a new requirement retains the previous user decisions as invalid history',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id,{questions:[{id:'scope',text:'请确认',options:[]}]});await f.w.decide(d.id,{expectedRevision:d.revision,note:'旧需求的原始决定',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);await f.w.pause(d.id,d.revision);d=await f.finish(d.id,{status:'interrupted'});const oldSnapshot=d.snapshotId,fact=f.fact();fact.body='新需求说明';fact.facts[0].text=fact.body;f.setFact(fact);d=await f.w.refreshSource(d.id);f.w.adopt(d.id,d.revision,d.newSnapshotId);await f.w.idle();d=f.w.view(d.id);assert.equal(d.decisions.length,0);assert.ok(d.artifacts.some(a=>a.stage==='decision'&&!a.valid&&a.snapshotId===oldSnapshot&&a.text.includes('旧需求的原始决定')));assert.doesNotMatch(f.calls.findLast(c=>c.method==='start').input[0].text,/旧需求的原始决定/);
});
