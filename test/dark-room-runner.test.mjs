import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultMembers } from '../packages/god-workflow/room/team.mjs';
import { roomFixture } from './fixtures/dark-room.mjs';

test('single Runs slot is released by short coordinator turn before same-backend member execution', async t => {
  const f = await roomFixture(t), a = await f.start();
  assert.ok(a?.turnId); assert.equal(a.mode, 'inspect'); assert.equal(f.gateway.runs.slots.size, 1);
  await f.finish(a, f.plan([f.task()]));
  const member = f.active().find(a => a.roomTaskId);
  assert.ok(member?.turnId, JSON.stringify(f.row())); assert.equal(member.backend,a.backend); assert.notEqual(member.sessionId,a.sessionId);
  assert.equal(f.store.runRecord(a.runId).executionEnded,true); assert.equal(f.gateway.runs.slots.has(a.runId),false);
  assert.equal(f.gateway.runs.slots.has(member.runId),true);
  await f.finish(member, f.memberResult(member));
  assert.equal(f.r.tasks(f.id)[0].state,'accepted');
  const next=f.active().find(a=>a.purpose==='coordinate'); assert.equal(next.sessionId,a.sessionId);
  assert.ok(f.w.artifacts(f.id).some(doc=>doc.text.includes('完整需求分析')));
  assert.ok(f.calls.filter(c=>c.method==='start').every(c=>c.model==='frozen-fixture-model'));
});

test('invalid batch leaves no partial tasks/documents and three invalid plans under same basis escalate', async t => {
  const f=await roomFixture(t);let a=await f.start(); const session=a.sessionId;
  for(let i=0;i<3;i++){
    await f.finish(a,f.plan([f.task('task-'+i),{type:'publish_document',kind:'analysis',summary:'报告',document:'完整内容'},{type:'unknown_authorization',approved:true}]));
    assert.equal(f.r.tasks(f.id).length,0);assert.equal(f.w.artifacts(f.id).length,0);
    if(i<2){a=f.active()[0];assert.equal(a.sessionId,session);}
  }
  assert.equal(f.row().state,'needs_decision');assert.equal(f.row().invalidPlans,3);assert.equal(f.active().length,0);
  assert.equal(f.calls.filter(c=>c.method==='create').length,1);
});

test('empty commands wait without completion or repeated no-input wakeups; old callbacks cannot alter new attempts',async t=>{
 const f=await roomFixture(t),a=await f.start();await f.finish(a,f.plan([]));
 assert.equal(f.row().stage,'analyze');assert.equal(f.row().state,'ready');assert.equal(f.active().length,0);
 const calls=f.calls.length;await f.w.schedule(f.id);await f.w.idle();assert.equal(f.calls.length,calls);
 const before=JSON.stringify(f.row());await f.agents[0].eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});assert.equal(JSON.stringify(f.row()),before);
});

test('future stages stay planned and write/integration commands cannot bypass missing workspace owner',async t=>{
 const f=await roomFixture(t),a=await f.start();await f.finish(a,f.plan([f.task('future',{stage:'develop',kind:'implementation',expectedArtifacts:['report']})]));
 assert.equal(f.r.tasks(f.id)[0].state,'planned');assert.equal(f.active().length,0);assert.equal(f.row().stage,'analyze');
});

test('directory analysis adopts actual authorized repository and full documents before design then waits for design decision',async t=>{
 const f=await roomFixture(t,{directory:true,directoryRoot:true}),a=await f.start();assert.deepEqual(f.row().repositories,[]);
 await f.finish(a,f.plan([{type:'publish_document',kind:'analysis',summary:'分析范围',document:'# 完整分析\n范围、问题、证据。',repositories:[f.repo]}]));
 assert.deepEqual(f.row().repositories,[f.repo]);assert.equal(f.row().scopeSelected,true);
 let coord=f.active()[0],analysis=f.w.artifacts(f.id).find(x=>x.kind==='analysis');
 await f.finish(coord,f.plan([{type:'propose_stage_done',stage:'analyze',artifactIds:[analysis.id],evidenceIds:[]}],coord));
 assert.equal(f.row().stage,'design');coord=f.active()[0];assert.ok(coord?.turnId);assert.notEqual(coord.sessionId,a.sessionId);
 await f.finish(coord,f.plan([{type:'publish_document',kind:'design',summary:'设计',document:'# 完整设计\n边界与验收。'}],coord));
 coord=f.active()[0];const design=f.w.artifacts(f.id).find(x=>x.kind==='design');
 await f.finish(coord,f.plan([{type:'propose_stage_done',stage:'design',artifactIds:[design.id],evidenceIds:[]}],coord));
 assert.equal(f.row().stage,'design');assert.equal(f.row().state,'needs_decision');assert.equal(f.row().approvalReady,true);assert.equal(f.active().length,0);
 assert.equal(f.row().stageSessions.analyze.sessionId,a.sessionId);assert.equal(f.row().stageSessions.design.sessionId,coord.sessionId);
});

test('actual source changes and old generic actions never dispatch room through the legacy executor',async t=>{
 const f=await roomFixture(t);f.setFact({...f.fact(),body:'changed'});
 await assert.rejects(f.w.schedule(f.id),{code:'source_changed'});assert.equal(f.calls.length,0);
 await f.w.pause(f.id,f.row().revision);assert.equal(f.row().state,'paused');await assert.rejects(f.w.continue(f.id,f.row().revision),{code:'source_changed'});
 for(const action of [()=>f.w.retryDocuments(f.id,f.row().revision)])await assert.rejects(action,{code:'execution_unavailable'});
 assert.equal(f.calls.length,0);
});

test('create and submit response-loss windows retain unknown intents and do not create replacement sessions',async t=>{
 const f=await roomFixture(t); f.agents[0].create=async()=>{throw Error('create response lost');};
 await f.start();const a=f.active()[0];assert.equal(a.state,'unknown');assert.equal(f.row().state,'unknown');assert.ok(f.gateway.runs.slots.has(a.runId));
 const before=f.attempts().length;f.w.recover();await f.w.schedule(f.id);assert.equal(f.attempts().length,before);
 await assert.rejects(f.r.inspectAttempt(a),{code:'creation_unknown'});
});

test('native acceptance persisted before later failure holds original turn and end-evidence failure keeps the Runs slot',async t=>{
 const f=await roomFixture(t);const start=f.agents[0].start;
 f.agents[0].start=async(...args)=>{await start(...args);throw Error('response lost after acceptance');};
 await f.start();const a=f.active()[0];assert.equal(a.state,'unknown');assert.ok(a.sessionId&&a.turnId);assert.equal(f.store.runRecord(a.runId).turnId,a.turnId);
 const thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1);turn.status='completed';turn.items=[{type:'agentMessage',text:JSON.stringify(f.plan([],a))}];thread.status.type='idle';
 f.agents[0].assertExecutionEnded=async()=>{throw Error('child still active');};
 await f.r.inspectAttempt(a);assert.equal(f.store.runRecord(a.runId).executionEnded,undefined);assert.ok(f.gateway.runs.slots.has(a.runId));
 assert.equal(f.attempts().length,1);
});

test('facts arriving after coordinator input remain pending and wake its original session',async t=>{
 const f=await roomFixture(t),a=await f.start();
 f.w.db.atomic(()=>f.r.append(f.row(),'late fact','late-fact'));
 await f.finish(a,f.plan([],a));
 const next=f.active().find(x=>x.purpose==='coordinate');assert.ok(next?.turnId);assert.equal(next.sessionId,a.sessionId);assert.equal(next.maxSeq,1);
});

test('a valid empty wait does not reset same-basis invalid plan count',async t=>{
 const f=await roomFixture(t);let a=await f.start();await f.finish(a,'not json');
 a=f.active()[0];await f.finish(a,f.plan([],a));assert.equal(f.row().invalidPlans,1);
});

test('unknown member preserves its slot while independent work and new-fact coordination can proceed',async t=>{
 const members=defaultMembers();members.push({...members[1],memberId:'independent-developer'});
 const f=await roomFixture(t,{concurrency:3,members}),a=await f.start();await f.finish(a,f.plan([f.task()]));
 const member=f.active().find(x=>x.roomTaskId);await f.r.fail(member.id,Object.assign(Error('unknown native result'),{uncertain:true}));
 // Finish any already-queued coordinator before delivering the independent fact.
 for(const c of f.active().filter(x=>x.purpose==='coordinate'))await f.finish(c,f.plan([],c));
 f.w.db.atomic(()=>f.r.append(f.row(),'new host fact','fact-after-unknown'));await f.w.schedule(f.id);await f.w.idle();
 const next=f.active().find(x=>x.purpose==='coordinate');assert.ok(next?.turnId);assert.equal(f.w.db.get('attempt',member.id).state,'unknown');assert.ok(f.gateway.runs.slots.has(member.runId));
 await f.finish(next,f.plan([f.task('independent',{memberId:'independent-developer'})],next));
 assert.ok(f.active().find(x=>x.roomTaskId==='independent')?.turnId);assert.equal(f.w.db.get('attempt',member.id).state,'unknown');
});

test('unavailable backend before submit is known unsent and releases the execution slot',async t=>{
 const f=await roomFixture(t);const resume=f.agents[0].resume;
 f.agents[0].resume=async(...args)=>{const value=await resume(...args);f.agents[0].available=false;return value;};
 await f.start();const a=f.attempts()[0];assert.equal(a.state,'failed');assert.equal(a.submitted,false);assert.equal(f.calls.filter(c=>c.method==='start').length,0);assert.equal(f.gateway.runs.slots.size,0);
});

test('source change or auth change after submission preserves late output but refuses documents and stage progression',async t=>{
 const f=await roomFixture(t),a=await f.start();f.r.update(f.id,{sourceChanged:true});
 await f.finish(a,f.plan([{type:'publish_document',kind:'analysis',summary:'stale',document:'stale content'}],a));
 assert.equal(f.w.artifacts(f.id).length,0);assert.equal(f.w.db.get('attempt',a.id).output.includes('stale content'),true);assert.equal(f.row().stage,'analyze');
});


test('auth change and stop request after submission reject adoption while terminal native tracking is cleared',async t=>{
 const f=await roomFixture(t),a=await f.start(),forgot=[];
 const forget=f.gateway.forget.bind(f.gateway);f.gateway.forget=(id,turn)=>{forgot.push([id,turn]);return forget(id,turn);};
 const source=f.store.sourceBinding('meegle');f.store.saveSource({...source,authGeneration:source.authGeneration+1},source.revision);
 await f.finish(a,f.plan([{type:'publish_document',kind:'analysis',summary:'old auth',document:'old auth output'}],a));
 assert.equal(f.w.artifacts(f.id).length,0);assert.equal(f.w.db.get('attempt',a.id).state,'failed');assert.deepEqual(forgot,[[a.sessionId,a.turnId]]);
 assert.equal(f.store.runRecord(a.runId).executionEnded,true);
});

test('room stage skipping cannot bypass implementation approval or verification evidence',async t=>{
 const f=await roomFixture(t);
 f.r.update(f.id,{stage:'develop',state:'ready'});await f.w.schedule(f.id);assert.equal(f.row().state,'blocked');assert.equal(f.row().errorCode,'execution_unavailable');f.r.update(f.id,{stage:'verify',state:'ready'});await assert.rejects(f.w.schedule(f.id),/回执/);for(const stage of ['release','acceptance']){f.r.update(f.id,{stage,state:'ready'});await f.w.schedule(f.id);assert.equal(f.active().length,0);assert.throws(()=>f.w.releases.assertCode(f.row()));}
 assert.equal(f.calls.length,0);assert.equal(f.attempts().length,0);
});

test('backend unavailable before creation is a known unsent failure and reconnect can use the original intent safely',async t=>{
 const f=await roomFixture(t);let creates=0;const create=f.agents[0].create;
 f.agents[0].create=async(...args)=>{creates++;if(!f.agents[0].available)throw Error('adapter unavailable before save');return create(...args);};f.agents[0].available=false;
 await f.start();const failed=f.attempts()[0];assert.equal(creates,0);assert.equal(failed.state,'failed');assert.equal(failed.submitted,false);assert.equal(f.gateway.runs.slots.size,0);
 f.agents[0].available=true;await f.w.continue(f.id,f.row().revision);await f.w.idle();const resumed=f.active().find(a=>a.purpose==='coordinate');assert.ok(resumed.turnId);assert.equal(creates,1);
});

test('the version actually delivered by a queued coordinator is persisted with its submission',async t=>{
 const f=await roomFixture(t),busy=f.gateway.runs.create({source:'chat',project:'p',backend:'codex',state:'running'});f.gateway.runs.slots.add(busy.id);
 await f.w.schedule(f.id);const queued=f.active()[0];assert.equal(queued.state,'queued');
 f.r.update(f.id,{planVersion:1});f.store.updateRun(busy.id,{executionEnded:true});f.gateway.runs.finish(busy.id,'completed');await f.w.idle();
 const sent=f.w.db.get('attempt',queued.id);assert.equal(sent.expectedPlanVersion,1);assert.ok(sent.turnId);
 assert.match(f.calls.filter(c=>c.method==='start').at(-1).input[0].text,/"expectedPlanVersion":1/);
});

test('in-flight coordinator cannot guess a newer version after member scope adoption and refreshes without a decision deadlock',async t=>{
 const f=await roomFixture(t,{directory:true,directoryRoot:true,concurrency:2}),first=await f.start();await f.finish(first,f.plan([f.task()]));
 const member=f.active().find(a=>a.roomTaskId);
 f.w.db.atomic(()=>f.r.append(f.row(),'new fact','parallel-coordination'));await f.w.schedule(f.id);await f.w.idle();
 const old=f.active().find(a=>a.purpose==='coordinate');assert.ok(old.turnId);
 await f.finish(member,f.memberResult(member,{repositories:[f.repo]}));assert.equal(f.row().planVersion,old.expectedPlanVersion+1);
 const forged=f.plan([{type:'publish_document',kind:'analysis',summary:'forged version',document:'must not adopt'}],old);
 await f.finish(old,forged);
 assert.equal(f.w.artifacts(f.id).some(a=>a.text==='must not adopt'),false);assert.equal(f.row().invalidPlans,0);assert.notEqual(f.row().state,'needs_decision');
 const fresh=f.active().find(a=>a.purpose==='coordinate');assert.ok(fresh?.turnId);assert.equal(fresh.sessionId,old.sessionId);assert.equal(fresh.expectedPlanVersion,f.row().planVersion);assert.ok(f.w.db.get('attempt',old.id).output.includes('must not adopt'));
});

test('the next coordinator prompt receives the prior rejected turn and specific reason',async t=>{
 const f=await roomFixture(t),first=await f.start();await f.finish(first,f.plan([{type:'forbidden_command'}],first));
 const second=f.active()[0],prompt=f.calls.filter(c=>c.method==='start').at(-1).input[0].text;
 assert.match(prompt,/此命令尚未启用或不受支持/);assert.ok(prompt.includes(first.turnId));assert.ok(prompt.includes(first.id));assert.equal(second.sessionId,first.sessionId);assert.equal(f.row().invalidPlans,1);
 await f.finish(second,f.plan([],second));assert.equal(f.active().length,0);assert.equal(f.row().invalidPlans,1);
});

test('failed blocked or unanswered directory analysis preserves proposed scope without adopting it',async t=>{
 for(const extra of [{status:'failed'},{status:'blocked'},{questions:['which repository?']},{blockers:['missing evidence']}]){
  await t.test(JSON.stringify(extra),async t=>{
   const f=await roomFixture(t,{directory:true,directoryRoot:true}),coord=await f.start();await f.finish(coord,f.plan([f.task()]));
   const member=f.active().find(a=>a.roomTaskId);await f.finish(member,f.memberResult(member,{repositories:[f.repo],...extra}));
   assert.equal(f.row().scopeSelected,false);assert.deepEqual(f.row().repositories,[]);
   assert.ok(f.w.db.get('attempt',member.id).output.includes(f.repo));assert.ok(f.w.artifacts(f.id).some(a=>a.text.includes('完整需求分析')));
  });
 }
});
