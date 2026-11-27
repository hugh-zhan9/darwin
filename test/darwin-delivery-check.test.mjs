import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectDelivery,runDeliveryCheckCli} from '../src/darwin-delivery-check.mjs';

const repo='example/darwin', prNumber=9, headSha='a'.repeat(40), baseSha='b'.repeat(40);
const workflowPath='.github/workflows/darwin-platform-checks.yml';
const binding='Delivery binding PR '+prNumber+' head '+headSha+' base '+baseSha;
const steps=['Check JavaScript and TypeScript','Verify real local Unix socket round trip','Test socket-backed services and Darwin Agent'];
function fixture(){
  const pr={number:prNumber,state:'open',draft:false,user:{login:'writer',id:55},
    head:{sha:headSha,repo:{full_name:repo}},base:{sha:baseSha,ref:'main',repo:{full_name:repo}}};
  const run={id:44,run_number:20,run_attempt:1,event:'pull_request',workflow_id:33,head_sha:headSha,path:workflowPath,
    status:'completed',conclusion:'success',pull_requests:[]};
  const jobs=['ubuntu-24.04','macos-15'].map((platform,i)=>({id:60+i,run_id:44,status:'completed',conclusion:'success',
    name:'Socket and Agent checks ('+platform+')',steps:[...steps,binding].map(name=>({name,status:'completed',conclusion:'success'}))}));
  const f={pr,run,jobs,runs:[run],headBlob:'f'.repeat(40),finalPr:null,finalRun:null,baseTip:baseSha,reviewState:'approved',calls:[]};
  let prReads=0;
  const api=path=>{
    f.calls.push(path);
    const prefix='repos/'+repo+'/';assert.ok(path.startsWith(prefix),path);
    const suffix=path.slice(prefix.length);
    if(suffix==='pulls/'+prNumber)return (++prReads>1&&f.finalPr)||f.pr;
    if(suffix==='branches/main')return {commit:{sha:f.baseTip}};
    if(suffix==='actions/workflows/darwin-platform-checks.yml')return {id:33,path:workflowPath,state:'active'};
    if(suffix==='contents/'+workflowPath+'?ref='+baseSha)return {type:'file',sha:'f'.repeat(40)};
    if(suffix==='contents/'+workflowPath+'?ref='+headSha)return {type:'file',sha:f.headBlob};
    if(suffix.startsWith('actions/workflows/33/runs?'))return {total_count:f.runs.length,workflow_runs:f.runs};
    if(suffix==='actions/runs/44/jobs?filter=latest&per_page=30')return {total_count:f.jobs.length,jobs:f.jobs};
    if(suffix==='actions/runs/44')return f.finalRun??f.run;
    throw new Error('unexpected synthetic endpoint');
  };
  const review=async ({author,headSha:target})=>{
    assert.deepEqual(author,{login:'writer',id:55});assert.equal(target,headSha);
    return {status:f.reviewState};
  };
  return Object.assign(f,{api,review,inspect:(options={})=>inspectDelivery({repo,prNumber,api,review,...options})});
}
test('gate requires both platforms with actual completed E2E step, same base, independent review and latest readback',async()=>{
  const f=fixture();
  const passed=await f.inspect({expectedHead:headSha});
  assert.equal(passed.state,'passed');
  assert.deepEqual(passed.checks.map(x=>x.state),['passed','passed']);
  assert.equal(passed.headSha,headSha);assert.equal(passed.baseSha,baseSha);
  assert.ok(f.calls.includes('repos/'+repo+'/actions/runs/44'));
});
test('missing, queued, failed, ambiguous or skipped evidence never passes',async()=>{
  for(const fault of [
    f=>f.jobs.pop(),
    f=>{f.jobs[1].status='queued';},
    f=>{f.jobs[1].conclusion='failure';},
    f=>f.jobs.push({...f.jobs[1],id:99}),
    f=>{f.jobs[1].steps[2].conclusion='skipped';},
    f=>{f.jobs[1].steps.length=0;},
  ]){
    const f=fixture();fault(f);assert.notEqual((await f.inspect()).state,'passed');
  }
});
test('stale base/commits, changed workflow, reruns and missing or denied reviews block',async()=>{
  for(const [fault,expected] of [
    [f=>{f.baseTip='c'.repeat(40);},'base-changed'],
    [f=>{f.jobs[1].steps[3].name=binding.replace(baseSha,'c'.repeat(40));},'required-check-not-passed'],
    [f=>{f.headBlob='e'.repeat(40);},'required-workflow-changed'],
    [f=>{f.finalRun={...f.run,run_attempt:2};},'workflow-changed-during-check'],
    [f=>{f.finalPr={...f.pr,head:{...f.pr.head,sha:'c'.repeat(40)}};},'revision-changed-during-check'],
    [f=>{f.reviewState='blocked';},'independent-review-not-passed'],
    [f=>{f.reviewState='pending';},'independent-review-not-passed'],
  ]){
    const f=fixture();fault(f);assert.equal((await f.inspect()).reason,expected);
  }
  const f=fixture();
  assert.equal((await f.inspect({expectedHead:'c'.repeat(40)})).reason,'head-changed');
});
test('CLI nonzero for incomplete state and no partial list can claim success',async()=>{
  const f=fixture();
  const args=['check','--repo',repo,'--pr',String(prNumber)];
  const out=[];
  const code=await runDeliveryCheckCli(args,{review:f.review,api:path=>
    path.includes('/jobs?')?{total_count:300,jobs:f.jobs}:f.api(path),write:line=>out.push(JSON.parse(line))});
  assert.equal(code,2);assert.equal(out[0].reason,'incomplete-job-evidence');
  await assert.rejects(runDeliveryCheckCli([...args,'--pr','01'],{api:()=>assert.fail()}));
});

test('gate blocks when a review is withdrawn during readback or a newer run appears',async()=>{
  let calls=0;
  const f=fixture();
  assert.equal((await f.inspect({review:async()=>({status:++calls===1?'approved':'blocked'})})).reason,
    'review-changed-during-check');
  const g=fixture(),baseApi=g.api;
  let runs=0;
  assert.equal((await g.inspect({api:path=>{
    if(path.includes('/runs?')&&++runs===2)return {total_count:2,workflow_runs:[g.run,{...g.run,id:99,run_number:21}]};
    return baseApi(path);
  }})).reason,'workflow-changed-during-check');
});
