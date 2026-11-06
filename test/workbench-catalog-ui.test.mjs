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
