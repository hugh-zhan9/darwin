import test from 'node:test';
import assert from 'node:assert/strict';
import { runTea, teaPerspectiveTask, teaResponseFromWorker } from '../src/darwin-tea.mjs';

const options={id:'session-1',projectId:'project-42',question:'如何减少回归测试重复？'};
const evidence=[{path:'test/demo.test.mjs',line:4}];
const finding=(topic,stance='support',refs=evidence)=>({topic,stance,reason:'观察到相关证据',evidence:refs});
const respond=(request,findings=[],unresolved=[],status='answered')=>({requestId:request.requestId,status,findings,unresolved});
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve};};

test('runs two independent contexts concurrently; reports consensus, dissent and unsupported proposals explicitly',async()=>{
  const twoStarted=deferred(), requests=[];
  const result=await runTea({...options,runPerspective:async(request)=>{
    requests.push(request);
    if(requests.length===2)twoStarted.resolve();
    await twoStarted.promise;
    return respond(request,[
      finding('保留现有记录'),
      finding('立即合并',request.perspective==='explore'?'support':'oppose'),
      finding('迁移全部测试','support',[]),
    ]);
  }});
  assert.equal(result.state,'answered');
  assert.deepEqual(requests.map(r=>r.requestId),['session-1:independent:explore','session-1:independent:challenge']);
  assert.ok(requests.every(r=>r.mode==='read-only'&&r.projectId===options.projectId&&
    r.question===options.question&&!('peerObservation' in r)&&!('history' in r)));
  assert.equal(result.recommendations.length,1);
  assert.equal(result.recommendations[0].agreement,'both_perspectives');
  assert.equal(result.dissent[0].topic,'立即合并');
  assert.equal(result.dissent[0].support[0].perspective,'explore');
  assert.equal(result.dissent[0].opposition[0].perspective,'challenge');
  assert.equal(result.unresolved[0].reason,'unsupported');
});

test('cross-question waits for both initial replies and sends only one bounded peer finding',async()=>{
  const requests=[], first=deferred();
  const pending=runTea({...options,crossQuestion:true,runPerspective:async(request)=>{
    requests.push(request);
    if(request.phase==='cross_question') {
      assert.equal(request.peerObservation.topic,request.perspective==='explore'?'challenge':'explore');
      assert.deepEqual(Object.keys(request.peerObservation).sort(),['evidence','reason','stance','topic']);
      assert.ok(Object.isFrozen(request.peerObservation.evidence[0]));
      return respond(request,[finding(request.peerObservation.topic,'oppose')]);
    }
    if(request.perspective==='explore')await first.promise;
    return respond(request,[finding(request.perspective),finding('不传递这条')],['私有的未解问题']);
  }});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,2);
  first.resolve();
  const result=await pending;
  assert.equal(requests.length,4);
  assert.deepEqual(requests.slice(2).map(r=>r.requestId),['session-1:cross_question:explore','session-1:cross_question:challenge']);
  assert.deepEqual(result.dissent.map(x=>x.topic),['explore','challenge']);
});

test('keeps a single supported recommendation provisional when a worker is blocked',async()=>{
  let calls=0;
  const result=await runTea({...options,crossQuestion:true,runPerspective:r=>{
    calls++;
    return r.perspective==='explore'?respond(r,[finding('保留记录')]):respond(r,[finding('不可信')],['缺少访问证据'],'blocked');
  }});
  assert.equal(calls,2);
  assert.equal(result.state,'partial');
  assert.deepEqual(result.recommendations.map(x=>[x.topic,x.agreement]),[['保留记录','provisional']]);
  assert.ok(result.unresolved.some(v=>v.reason==='blocked'));
});

test('rejects stale identities, unsafe evidence and oversized input without re-dispatch',async()=>{
  let calls=0;
  const runPerspective=r=>{
    calls++;
    return r.perspective==='explore'?{...respond(r,[finding('错身份')]),requestId:r.requestId+':old'}
      :respond(r,[finding('越界','support',[{path:'../private.txt',line:1}])]);
  };
  const result=await runTea({...options,crossQuestion:true,runPerspective});
  assert.equal(result.state,'partial');
  assert.equal(calls,2);
  assert.ok(result.reports.every(x=>x.response.status==='unknown'));
  assert.deepEqual(result.recommendations,[]);
  await assert.rejects(runTea({...options,question:'x'.repeat(1501),runPerspective}),/茶话需要/);
  assert.equal(calls,2);
});

test('cancellation fences a late response and preserves already returned supported observations',async()=>{
  const cancellation=new AbortController(), slow=deferred(), started=deferred();
  let calls=0;
  const pending=runTea({...options,crossQuestion:true,signal:cancellation.signal,runPerspective:(r,{signal})=>{
    calls++;
    if(r.perspective==='explore')return respond(r,[finding('直接观察')]);
    assert.equal(signal.aborted,false);
    started.resolve(r);
    return slow.promise;
  }});
  const request=await started.promise;
  await new Promise(resolve=>setImmediate(resolve));
  cancellation.abort();
  const result=await pending;
  assert.equal(result.state,'cancelled');
  assert.deepEqual(result.recommendations.map(x=>x.topic),['直接观察']);
  slow.resolve(respond(request,[finding('迟到')]));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,2);
  assert.deepEqual(result.recommendations.map(x=>x.topic),['直接观察']);
});

test('overall time budget ends a stalled port without starting a second round',async()=>{
  let calls=0;
  const result=await runTea({...options,timeoutMs:20,crossQuestion:true,runPerspective:()=>{
    calls++;
    return new Promise(()=>{});
  }});
  assert.equal(result.state,'timed_out');
  assert.ok(result.reports.every(x=>x.response.status==='timed_out'));
  assert.equal(calls,2);
});

test('native worker adapter binds exact dispatch and discards citations absent from that dispatch',()=>{
  const r={...options,requestId:'session-1:cross_question:explore',perspective:'explore',phase:'cross_question',
    question:'问'.repeat(800),
    peerObservation:{topic:'topic',stance:'support',reason:'"'.repeat(480),evidence},
    history:['PRIVATE NEVER IN PROMPT'],
  };
  const prompt=teaPerspectiveTask(r);
  assert.ok(prompt.length<=1500);
  assert.match(prompt,/finish/);
  assert.doesNotMatch(prompt,/PRIVATE NEVER IN PROMPT/);
  const receipt={id:'child-1',revision:2,state:'answered',
    answer:JSON.stringify({findings:[finding('主张','support',[
      {path:'src/demo.js',line:7},{path:'src/demo.js',line:8},{path:'src/unread.js',line:7},
    ])],unresolved:[]}),
    steps:[{action:'read',state:'observed',fact:{path:'src/demo.js',digest:'a'.repeat(64),from:7}},
      {action:'read',state:'rejected',fact:{path:'src/unread.js',digest:'b'.repeat(64),from:7}}],
  };
  assert.equal(teaResponseFromWorker(r,{childId:'child-1',revision:1,receipt}).status,'unknown');
  assert.equal(teaResponseFromWorker(r,{childId:'other',revision:2,receipt}).status,'unknown');
  const response=teaResponseFromWorker(r,{childId:'child-1',revision:2,receipt});
  assert.equal(response.requestId,r.requestId);
  assert.deepEqual(response.findings[0].evidence,[{path:'src/demo.js',line:7}]);
});
