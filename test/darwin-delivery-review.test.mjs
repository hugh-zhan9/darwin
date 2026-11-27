import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectDeliveryReviews} from '../src/darwin-delivery-review.mjs';

const head='a'.repeat(40), old='c'.repeat(40);
const rev=(id, reviewerId, login, state='APPROVED', fields={})=>({
  id,user:{id:reviewerId,login,type:'User'},state,commit_id:head,
  submitted_at:'2026-11-24T01:00:'+String(id%60).padStart(2,'0')+'Z',
  author_association:'COLLABORATOR',body:'private provider data',...fields,
});
const run=async (rows,extra={})=>{
  let calls=[];
  const api=async path=>{calls.push(path);return rows;};
  const result=await inspectDeliveryReviews({repo:'owner/project',prNumber:42,headSha:head,author:{login:'writer',id:9},api,...extra});
  return {result,calls};
};
test('exact distinct trusted accounts; no author self-approvals; comments do not replace latest decisions',async()=>{
  const {result,calls}=await run([
    rev(1,1,'r1'),rev(2,1,'r1','COMMENTED'),rev(3,9,'renamed-author'),
    rev(4,12,'WRITER'),rev(5,10,'external','APPROVED',{author_association:'CONTRIBUTOR'}),
    rev(6,3,'review-runner[bot]','APPROVED',{user:{id:3,login:'review-runner[bot]',type:'Bot'}}),
  ]);
  assert.deepEqual(calls,['/repos/owner/project/pulls/42/reviews?per_page=100&page=1']);
  assert.equal(result.status,'approved');
  assert.deepEqual(result.approvals.map(x=>[x.reviewId,x.reviewer,x.accountKind]),[
    [1,'r1','human-account'],[6,'review-runner[bot]','bot-account'],
  ]);
  assert.deepEqual(result.excluded,{self:2,untrusted:1,nonDecision:1});
  assert.doesNotMatch(JSON.stringify(result),/private provider data/);
});
test('latest meaningful states block even with another good approval; a later exact trusted approval can resolve its own prior rejection',async()=>{
  const rows=[rev(1,1,'first'),rev(2,2,'old','APPROVED',{commit_id:old}),
    rev(3,3,'changed'),rev(4,3,'changed','CHANGES_REQUESTED'),rev(5,3,'changed','COMMENTED'),
    rev(6,4,'dismissed','DISMISSED'),rev(7,5,'unknown','APPROVED',{commit_id:null})];
  const {result}=await run(rows);
  assert.equal(result.status,'blocked');
  assert.deepEqual(result.blockers.map(x=>x.reason),['stale-approval','changes-requested','dismissed','unknown-commit']);
  const fixed=[...rows,rev(8,2,'old'),rev(9,3,'changed'),rev(10,4,'dismissed'),rev(11,5,'unknown')];
  assert.equal((await run(fixed)).result.status,'approved');
});
test('latest account association can become untrusted, and contradictory ordering/identity or malformed API never pass',async()=>{
  assert.equal((await run([rev(1,1,'one'),rev(2,1,'one','APPROVED',{author_association:'NONE'})])).result.status,'pending');
  for(const rows of [
    [rev(1,1,'one'),rev(2,2,'ONE')],
    [rev(1,1,'one'),rev(2,1,'one','CHANGES_REQUESTED',{submitted_at:'2026-11-24T01:00:01Z'})],
    [rev(1,1,'one'),rev(2,2,'two','UNKNOWN')],
    [rev(1,1,'one'),rev(2,2,'two','APPROVED',{submitted_at:null})],
    [rev(1,1,'one'),rev(1,1,'one')],
    {message:'HTTP error'},
  ])assert.equal((await run(rows)).result.status,'unavailable');
  assert.equal((await run([],{api:async()=>{throw new Error('private transport detail');}})).result.reason,'review-api-unavailable');
  await assert.rejects(run([],{repo:'owner/..'}),/Invalid GitHub/);
});
test('pagination reads the later blocking decision, but an incomplete window fails closed',async()=>{
  const first=[rev(1,1,'one'),...Array.from({length:99},(_,i)=>rev(i+10,50,'commenter','COMMENTED'))];
  let calls=[];
  const {result}=await run([],{api:async path=>{
    calls.push(path);
    if(calls.length===1)return {data:first};
    return [rev(129,1,'one','CHANGES_REQUESTED',{submitted_at:'2026-11-24T02:00:00Z'})];
  }});
  assert.equal(calls.length,2);
  assert.equal(result.status,'blocked');
  assert.equal(result.reviewCount,101);
  assert.equal((await run([],{api:async()=>first})).result.reason,'review-pagination-limit');
});
