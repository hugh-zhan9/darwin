import test from 'node:test';
import assert from 'node:assert/strict';
import {readCatalogGroups} from '../packages/god-ui/catalog.mjs';
test('multi-type synchronization keeps pagination and detail selections separate, and exposes partial failures',async()=>{
 const calls=[];const groups=await readCatalogGroups(async(path,b)=>{calls.push(b);if(b.type==='issue')throw Error('permission denied');return{items:[{id:'42',type:b.type}],selectionId:b.type+'-selection',nextCursor:b.type+'-page',total:51};},{profile:'work',space:'s',types:['story','issue','task']},'支付');
 assert.deepEqual(calls.map(c=>c.type),['story','issue','task']);assert.ok(calls.every(c=>c.excludeCompleted===true&&c.query==='支付'&&c.profile==='work'&&c.space==='s'));
 assert.equal(groups[0].selectionId,'story-selection');assert.equal(groups[2].nextCursor,'task-page');assert.equal(groups[1].error.message,'permission denied');assert.equal(groups[0].items[0].type,'story');assert.equal(groups[2].items[0].type,'task');
});
test('an empty selection makes no requests and stale synchronization does not start another type',async()=>{
 let current=true,count=0;const read=async()=>{count++;current=false;return{items:[],total:0};};
 assert.deepEqual(await readCatalogGroups(read,{types:[]},''),[]);assert.equal(count,0);
 const groups=await readCatalogGroups(read,{types:['story','issue']},'',()=>current);assert.equal(count,1);assert.equal(groups.length,1);
});

test('a preference conflict cancels queued old choices without overwriting the other window',async()=>{
 const {preferenceWriter}=await import('../packages/god-ui/catalog.mjs');let posts=0;const external={profile:'external',space:'B',types:['issue'],revision:1};
 const writer=preferenceWriter(async(_path,body)=>{if(!body)return external;posts++;throw Object.assign(Error('changed'),{code:'stale_action'});},{profile:'default',space:'A',types:[],revision:0});
 const first=writer.save({profile:'default',space:'A',types:['story']});const second=writer.save({profile:'default',space:'A',types:['story','issue']});await assert.rejects(first,{code:'stale_action'});assert.equal(await second,null);assert.equal(posts,1);assert.deepEqual(writer.current,external);
});

test('cached results publish before background refresh and each type appears independently',async()=>{
 let complete;const seen=[];const pending=readCatalogGroups(async(_path,b)=>b.refresh?new Promise(r=>{complete=r;}):{items:[{id:b.type}],selectionId:b.type,cache:{hit:b.type==='story',syncedAt:1}},{types:['story','issue']},'',()=>true,rows=>seen.push(rows));
 await new Promise(r=>setImmediate(r));assert.equal(seen.at(-1).length,2);assert.equal(seen[0][0].items[0].id,'story');assert.equal(seen[0][0].refreshing,true);
 complete({items:[{id:'fresh'}],selectionId:'new',cache:{hit:false,syncedAt:2}});const final=await pending;assert.equal(final[0].items[0].id,'fresh');assert.equal(final[1].items[0].id,'issue');
});

test('refresh failure retains old rows, identity failure clears all rows, and obsolete responses cannot publish',async()=>{
 for(const code of ['offline','identity_changed']){
  const rows=await readCatalogGroups(async(_p,b)=>{if(b.refresh)throw Object.assign(Error(code),{code});return{items:[{id:'old'}],cache:{hit:true,syncedAt:1}};},{types:['story']},'');
  assert.equal(rows[0].items.length,code==='offline'?1:0);assert.equal((rows[0].updateError??rows[0].error).code,code);assert.ok(!rows[0].refreshing);
 }
 let complete,current=true,publishes=0;
 const pending=readCatalogGroups(async(_p,b)=>b.refresh?new Promise(r=>{complete=r;}):{items:[{id:'old'}],cache:{hit:true}},{types:['story']},'',()=>current,()=>publishes++);
 await new Promise(r=>setImmediate(r));assert.equal(publishes,1);current=false;complete({items:[{id:'late'}]});await pending;assert.equal(publishes,1);
});

test('manual synchronization bypasses cached data and carries the verified account',async()=>{
 const calls=[];await readCatalogGroups(async(_p,b)=>{calls.push(b);return{items:[]};},{profile:'p',space:'s',types:['story'],account:'a',host:'h'},'query',()=>true,()=>{},true);
 assert.equal(calls.length,1);assert.equal(calls[0].refresh,true);assert.equal(calls[0].account,'a');assert.equal(calls[0].host,'h');
});
