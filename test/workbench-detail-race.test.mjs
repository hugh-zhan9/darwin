import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
// Exercise the production async handlers with controlled network response ordering.
function handlers(api){
 const source=readFileSync(new URL('../packages/god-ui/requirements.jsx',import.meta.url),'utf8');
 const code=source.slice(source.indexOf(' const updateDetail=async'),source.indexOf(' const start=async'));
 const env={api,detailGeneration:{current:0},preview:{objectId:'42',type:'story',selectionId:'s',requirement:{body:'A'}},project:'p',directory:'/p',projects:[{id:'p',repositories:['repo']}],repositories:['repo'],prepared:null,setProject(){},setCollaboration(){},setAutoRelease(){},open(){}};
 env.setPreview=value=>{env.preview=typeof value==='function'?value(env.preview):value;};env.setPrepared=value=>{env.prepared=value;};
 return{env,...runInNewContext(`(()=>{${code};return {updateDetail,prepare,choose};})()`,env)};
}
test('an older background refresh cannot replace the version just adopted by delivery preparation',async()=>{
 let resolve;const flow=handlers(async path=>path==='/catalog/requirement'?new Promise(r=>{resolve=r;}):{snapshotId:'snapshot-B',requirement:{body:'B'}});
 const background=flow.updateDetail(flow.env.preview,0);await flow.prepare();resolve({objectId:'42',selectionId:'s',requirement:{body:'A'}});await background;
 assert.equal(flow.env.preview.requirement.body,'B');assert.equal(flow.env.prepared.snapshotId,'snapshot-B');assert.equal(flow.env.preview.requirement.body,flow.env.prepared.requirement.body);
});

test('recent cached detail opens without another full refresh, while older detail updates in the background',async()=>{
 for(const age of [1000,120000]){
  const calls=[];const flow=handlers(async(_path,body)=>{calls.push(body);return{objectId:'42',type:'story',selectionId:'s',requirement:{body:body.refresh?'B':'A'},cache:{hit:!body.refresh,syncedAt:Date.now()-age}};});
  await flow.choose({id:'42',type:'story',title:'需求'},'s');await new Promise(r=>setImmediate(r));assert.equal(calls.length,age<60000?1:2);assert.equal(flow.env.preview.requirement.body,age<60000?'A':'B');
 }
});

test('view stays read-only while develop focuses the handoff and reuses an existing delivery',async()=>{
 let calls=0;const flow=handlers(async()=>{calls++;return{objectId:'42',type:'story',selectionId:'s',requirement:{body:'A'},existingDeliveryId:'existing'};});let opened=null;flow.env.open=id=>{opened=id;};
 await flow.choose({id:'42',type:'story',title:'需求',deliveryId:'existing'},'s','view');assert.equal(opened,null);assert.equal(flow.env.preview.developmentFocus,false);assert.equal(calls,1);
 await flow.choose({id:'42',type:'story',title:'需求',deliveryId:'existing'},'s','develop');assert.equal(opened,'existing');assert.equal(calls,1);
 const next=handlers(async path=>{assert.equal(path,'/catalog/requirement');return{objectId:'42',selectionId:'s',requirement:{body:'A'}};});await next.choose({id:'42',type:'story',title:'需求'},'s','develop');assert.equal(next.env.preview.developmentFocus,true);assert.equal(next.env.prepared,null);
});

function directoryHandler({bridge,api}){
 const source=readFileSync(new URL('../packages/god-ui/repositories.jsx',import.meta.url),'utf8');
 const env={bridge,api,project:{id:'p',root:'/p'},generation:{current:1},current:{current:[]},change:{current:value=>{env.paths=value;}},setChoosing(){},setError(value){env.error=value;}};
 return{env,choose:runInNewContext(`(()=>{${source.slice(source.indexOf(' const choose=async'),source.indexOf(' const options='))};return choose;})()`,env)};
}
test('Finder cancellation makes no request and a selection returned after project change cannot alter the new project',async()=>{
 let calls=0,resolve;const cancelled=directoryHandler({bridge:{postMessage:async()=>null},api:async()=>{calls++;}});await cancelled.choose();assert.equal(calls,0);assert.equal(cancelled.env.paths,undefined);
 const old=directoryHandler({bridge:{postMessage:()=>new Promise(r=>{resolve=r;})},api:async()=>{calls++;}});const pending=old.choose();old.env.generation.current++;resolve('/p/repo');await pending;assert.equal(calls,0);assert.equal(old.env.paths,undefined);
 const valid=directoryHandler({bridge:{postMessage:async()=>'/p/repo'},api:async(path,body)=>{assert.equal(path,'/repositories/validate');assert.equal(body.projectId,'p');return{path:'/p/repo'};}});await valid.choose();assert.deepEqual(Array.from(valid.env.paths),['/p/repo']);
});
