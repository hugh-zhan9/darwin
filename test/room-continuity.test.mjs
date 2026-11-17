import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {roomFixture} from './fixtures/dark-room.mjs';
import {writeFixture} from './fixtures/dark-room-write.mjs';
import {reviewing,coordinateInput} from './fixtures/dark-room-review.mjs';
import {contextInstanceId} from '../src/agents/context-health.mjs';

function install(f){
 for(const agent of f.agents){const start=agent.start;
  agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/controlled/room/'+agent.id});
  agent.create=async(cwd,mode,options={})=>{const row={id:(agent.id==='claude'?'claude:':'')+randomUUID(),cwd,model:options.model??'frozen-fixture-model',status:{type:'idle'},turns:[]};options.reserveCreated?.(row);options.validateCreated?.(row);if(mode==='inspect')f.store.markInspectThread(row.id);f.threads.set(row.id,row);f.calls.push({method:'create',id:row.id,cwd,mode});return row;};
  agent.cooperativeYield=async(id,turnId)=>{f.calls.push({method:'yield',id,turnId});const thread=f.threads.get(id);thread.turns.at(-1).status='completed';thread.status.type='idle';void agent.eventHandler({type:'completed',sessionId:id,runId:turnId,status:'completed'}).catch(()=>{});};
  agent.start=async(id,input,accepted,model)=>{const turn=await start(id,input,accepted,model);if(input[0].text.startsWith('只生成接棒摘要'))setImmediate(async()=>{const thread=f.threads.get(id);thread.turns.at(-1).status='completed';thread.status.type='idle';await agent.eventHandler({type:'message',sessionId:id,runId:turn.id,text:'未完成原成员工作；保留准确证据，不增加授权。'});await agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:'completed'});});return turn;};
 }
 return f;
}
async function rotate(f,a){const b=f.store.continuityForSession(a.sessionId);assert.ok(b,JSON.stringify(a));const op=await f.r.continuity.prepare(b.logical.id);assert.equal(op.state,'active',JSON.stringify(op));const next=f.w.db.get('attempt',f.w.db.session(op.targetSessionId).attempt_id);assert.equal(f.r.sessions.key(next),f.r.sessions.key(a));assert.equal(next.memberId,a.memberId);assert.equal(next.cwd,a.cwd);assert.equal(next.mode,a.mode);assert.equal(next.model,a.model);assert.equal(next.maxSeq,a.maxSeq);assert.equal(next.expectedPlanVersion,a.expectedPlanVersion);assert.equal(f.store.continuityForSession(next.sessionId).segment.firstMaterial.state,'accepted');return {op,next};}

test('room coordinator automatic context continuation retains binding key, frozen team and message cursor',async t=>{
 const f=install(await roomFixture(t)),a=await f.start(),team=f.row().teamHash,agent=f.gateway.agents.get(a.backend),instanceId=contextInstanceId(agent.id,agent.discoveryIdentity());
 await agent.eventHandler({type:'contextHealth',sessionId:a.sessionId,runId:a.turnId,contextHealth:{sessionId:a.sessionId,turnId:a.turnId,instanceId,model:a.model,usedTokens:90,limitTokens:100,quality:'backend_estimate',source:'codex_last',sequence:1,compactionGeneration:0,observedAt:Date.now()}});await f.w.idle();
 const op=f.store.continuations()[0];assert.equal(op?.state,'active',JSON.stringify(op));const next=f.active()[0];assert.equal(next.purpose,'coordinate');assert.equal(next.mode,'inspect');assert.equal(next.maxSeq,a.maxSeq);assert.equal(f.row().coordCursor,0);assert.equal(f.row().teamHash,team);assert.equal(f.row().stageSessions.analyze.sessionId,next.sessionId);assert.equal(f.w.db.get('attempt',a.id).state,'checkpoint');assert.equal(f.w.artifacts(f.id).length,0);
 await f.r.continuity.continue(op.id);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===next.sessionId).length,1);
 await agent.eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text:JSON.stringify(f.plan([],a))});await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});assert.equal(f.active()[0].id,next.id);
});
test('room developer keeps private root and unrelated member can complete while its managed closure blocks',async t=>{
 const f=await writeFixture(t,{setup:install}),coord=f.active().find(a=>a.purpose==='coordinate');await f.finish(coord,f.plan([f.writeTask('one'),f.writeTask('two',{memberId:'developer-two'})]));
 const a=f.active().find(a=>a.roomTaskId==='one'),other=f.active().find(a=>a.roomTaskId==='two'),agent=f.gateway.agents.get(a.backend),ended=agent.assertExecutionEnded;
 agent.assertExecutionEnded=async(id,turn)=>{if(id===a.sessionId)throw Object.assign(Error('registered child still running'),{code:'execution_children_unknown'});return ended(id,turn);};
 let op=await f.r.continuity.prepare(f.store.continuityForSession(a.sessionId).logical.id);assert.equal(op.state,'draining');assert.equal(f.w.db.get('attempt',other.id).state,'running');assert.notEqual(a.cwd,other.cwd);
 await f.finish(other,{...f.writeResult(other),status:'blocked',blockers:['fixture intentional pause']});assert.equal(f.w.db.get('attempt',other.id).active,false);assert.equal(f.w.db.get('attempt',a.id).active,true);
 agent.assertExecutionEnded=ended;op=await f.r.continuity.continue(op.id);assert.equal(op.state,'active',JSON.stringify(op));const next=f.w.db.get('attempt',f.w.db.session(op.targetSessionId).attempt_id);assert.equal(next.cwd,a.cwd);assert.equal(next.mode,'write');assert.equal(f.w.db.get('roomTask','one').activeAttemptId,next.id);assert.equal(f.w.db.get('attempt',other.id).active,false);
});
test('room unfinished reviewer restarts complete current axis without splicing prior output or redoing completed axis',async t=>{
 const f=await reviewing(t,{setup:install});let coord=f.active().find(a=>a.purpose==='coordinate');await f.finish(coord,f.plan([{type:'request_review',reviewerId:'reviewer',expectedIntegrationBasis:coordinateInput(f).integrationBasis,repoIndices:[0]}]));
 let first=f.active().find(a=>a.purpose==='review');await f.finish(first,{summary:first.axis,document:'Complete first axis',verdict:'pass',questions:[]});const a=f.active().find(a=>a.purpose==='review');assert.ok(a);
 await f.gateway.agents.get(a.backend).eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text:'incomplete report must not pass'});
 const {op,next}=await rotate(f,a);assert.equal(next.output,'');assert.equal(next.reviewRoundId,a.reviewRoundId);assert.equal(next.axis,a.axis);const text=f.calls.find(x=>x.method==='start'&&x.id===next.sessionId).input[0].text;assert.match(text,/END FULL SKILL/);assert.match(text,/重做本轴/);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===first.sessionId).length,1);
 await f.finish(next,{summary:next.axis,document:'Complete second axis freshly reviewed',verdict:'pass',questions:[]});assert.equal(f.w.db.get('artifact',a.reviewRoundId).verdict,'pass');assert.equal(f.w.reviews.assertRoom(f.row()).length,2);assert.equal(f.store.continuation(op.id).state,'active');
});
test('room pause cancels an exact queued target and original room resume carries pending segment material',async t=>{
 const f=install(await roomFixture(t)),a=await f.start(),agent=f.gateway.agents.get(a.backend),create=agent.create;agent.create=async(...args)=>{const thread=await create(...args);f.config.maxConcurrentRuns=0;return thread;};const logical=f.store.continuityForSession(a.sessionId).logical,pending=f.r.continuity.prepare(logical.id);let op;for(let i=0;i<1000;i++){op=f.store.continuations()[0];if(op?.state==='starting')break;await new Promise(r=>setImmediate(r));}assert.equal(op.state,'starting');await f.w.pause(f.id,f.row().revision);await pending;assert.equal(f.row().state,'paused');assert.equal(f.store.continuation(op.id).state,'cancelled');assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'pending');
 f.config.maxConcurrentRuns=1;await f.w.continue(f.id,f.row().revision);await f.w.idle();const current=f.active()[0];assert.equal(current.sessionId,op.targetSessionId);assert.equal(f.store.continuityForSession(current.sessionId).segment.firstMaterial.state,'accepted');assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===current.sessionId).length,1);assert.equal(f.store.continuation(op.id).state,'cancelled');
});
for(const patch of [{purpose:'question'},{repoIndex:99},{mode:'write'}])test('room creation cannot adopt changed original binding role '+JSON.stringify(patch),async t=>{
 const f=install(await roomFixture(t)),a=await f.start(),agent=f.gateway.agents.get(a.backend),create=agent.create;agent.create=async(...args)=>{const current=f.w.db.get('attempt',a.id);f.w.db.update('attempt',a.id,current.revision,patch);return create(...args);};const logical=f.store.continuityForSession(a.sessionId).logical,op=await f.r.continuity.prepare(logical.id);assert.equal(op.state,'unknown');assert.ok(op.creationReceipt);assert.equal(f.store.continuityLogical(logical.id).currentEpoch,0);assert.equal(f.row().stageSessions.analyze.sessionId,a.sessionId);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===op.creationReceipt.nativeSessionId).length,0);await f.r.continuity.inspect(op.id);assert.equal(f.store.continuityLogical(logical.id).currentEpoch,0);
});
test('room unknown creation inspect never creates or sends before explicit continue',async t=>{
 const f=install(await roomFixture(t)),a=await f.start(),agent=f.gateway.agents.get(a.backend),create=agent.create;agent.create=async(...args)=>{await create(...args);throw Error('lost response');};const op=await f.r.continuity.prepare(f.store.continuityForSession(a.sessionId).logical.id);assert.equal(op.state,'unknown');assert.ok(op.targetVerified);
 const creates=f.calls.filter(x=>x.method==='create').length;let current=await f.r.continuity.inspect(op.id);assert.equal(current.state,'bound');await f.r.continuity.inspect(op.id);assert.equal(f.calls.filter(x=>x.method==='create').length,creates);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===op.targetSessionId).length,0);current=await f.r.continuity.continue(op.id);assert.equal(current.state,'active');assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===op.targetSessionId).length,1);
});
