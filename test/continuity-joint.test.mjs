import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WorkbenchServer} from '../packages/god-core/http.mjs';
import {ContinuityOwners} from '../src/continuity-owners.mjs';
import {workbenchFixture} from './fixtures/workbench.mjs';
import {roomFixture} from './fixtures/dark-room.mjs';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const policy={schema:'darwin-continuity/v1',mode:'auto',thresholdPercent:80};

// Only the native adapter is controlled. Runs, Store, owner state transitions,
// facade admissions, Management references and the paired HTTP server are real.
function native(f){
 const agent=f.agents[0],start=agent.start;
 agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/controlled/joint'});
 agent.configuredModel=async()=> 'frozen-fixture-model';
 agent.assertExecutionEnded=async(id,turnId)=>{const thread=f.threads.get(id);assert.equal(thread.status.type,'idle');assert.equal(thread.turns.at(-1).id,turnId);assert.equal(thread.turns.at(-1).status,'completed');};
 agent.create=async(cwd,mode,options={})=>{const row={id:randomUUID(),cwd,model:options.model??'frozen-fixture-model',status:{type:'idle'},turns:[]};options.reserveCreated?.(row);options.validateCreated?.(row);if(mode==='inspect')f.store.markInspectThread(row.id);f.threads.set(row.id,row);f.calls.push({method:'create',id:row.id});return row;};
 agent.cooperativeYield=async(id,turnId)=>complete(f,id,turnId,'保留原授权，未完成原任务。');
 agent.start=async(id,input,accepted,model)=>{const turn=await start(id,input,accepted,model);if(/^只(生成|总结)/.test(input[0].text))setImmediate(()=>void complete(f,id,turn.id,'保留原授权，未完成原任务。'));return turn;};
 return f;
}
async function complete(f,id,turnId,text='原输入已完成。'){
 const thread=f.threads.get(id),turn=thread.turns.find(t=>t.id===turnId);assert.ok(turn);turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';
 await f.agents[0].eventHandler({type:'message',sessionId:id,runId:turnId,text});
 await f.agents[0].eventHandler({type:'completed',sessionId:id,runId:turnId,status:'completed'});
}
async function setup(t,kind,{historical=false,empty=false}={}){
 const f=kind==='room'?await roomFixture(t):workbenchFixture(t);if(!historical)native(f);
 let original,deliveryId;
 if(kind==='chat'&&empty){const created=await f.gateway.management.create({type:'private',chatId:'owner',target:f.store.target('owner')},'p','codex');original={sessionId:created.thread.id};}
 else if(kind==='chat'){
  const thread=await f.agents[0].create(f.repo,'write');f.store.bind('owner',thread.id);
  if(!historical){f.gateway.continuity.created(thread,'owner');await f.gateway.continuity.enable(thread,'owner');}
  await f.gateway.submitInput('owner','本次明确的原始工作');await f.gateway.idle();original=f.store.runsForSession(thread.id).find(r=>r.source==='chat');assert.ok(original?.turnId);
 }else{
  const d=await f.start();deliveryId=kind==='room'?f.id:d.id;const a=kind==='room'?f.active()[0]:f.w.db.get('attempt',f.w.row(deliveryId).activeAttemptId);original=f.store.runRecord(a.runId);assert.ok(original?.turnId);f.originalAttempt=a;
 }
 if(historical){native(f);f.store.setSessionModel(original.sessionId,'frozen-fixture-model');f.threads.get(original.sessionId).model='frozen-fixture-model';}
 else if(kind==='chat'&&!empty){await complete(f,original.sessionId,original.turnId);await f.gateway.idle();}
 assert.ok(f.gateway.continuityOwners instanceof ContinuityOwners);
 const server=new WorkbenchServer({gateway:f.gateway,assets:f.dir});await server.start();t.after(()=>server.close());
 const ticket=await fetch(server.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+server.bootstrap}}),url=(await ticket.json()).url;
 const paired=await fetch(server.origin+'/api/pair',{method:'POST',headers:{Origin:server.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket:new URL(url).hash.slice(8)})}),cookie=paired.headers.get('set-cookie').split(';')[0],csrf=(await paired.json()).csrf;
 const call=async(path,body)=>{const r=await fetch(server.origin+'/api'+path,{signal:AbortSignal.timeout(10000),...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{Cookie:cookie,...(body===undefined?{}:{Origin:server.origin,'Content-Type':'application/json','X-God-Csrf':csrf})}});return {status:r.status,value:await r.json()};};
 const entriesPath=kind==='chat'?'/sessions/continuity':'/deliveries/'+deliveryId+'/continuity';
 const entries=async()=>{const r=await call(entriesPath);assert.equal(r.status,200,JSON.stringify(r));return r.value.entries;};
 const detail=async id=>{const r=await call('/continuity/'+id);assert.equal(r.status,200,JSON.stringify(r));return r.value;};
 const action=async(row,action,extra={})=>{assert.ok(row.allowedActions.includes(action),JSON.stringify(row));return call('/continuity/'+row.logicalId+'/actions',{action,expectedRevision:row.revision,requestKey:randomUUID(),...extra});};
 return {...f,kind,original,deliveryId,call,entries,detail,action};
}
for(const kind of ['chat','workflow','room'])test(`real ${kind} HTTP owner lifecycle preserves CAS, unknown inspection and one continuation`,async t=>{
 const f=await setup(t,kind),[entry]=await f.entries();assert.ok(entry.logicalId);assert.equal(entry.ownerKind,kind);assert.equal(entry.segments,undefined);assert.doesNotMatch(JSON.stringify(entry),new RegExp(f.original.sessionId));
 let current=await f.detail(entry.logicalId);assert.equal(current.segments[0].nativeSessionId,f.original.sessionId);assert.deepEqual(current.policy,policy);
 const configure={action:'configure',expectedRevision:current.revision,requestKey:randomUUID(),policy:{...policy,mode:'notify',thresholdPercent:75}},configured=await f.call('/continuity/'+entry.logicalId+'/actions',configure);assert.equal(configured.status,200,JSON.stringify(configured));assert.equal(configured.value.policy.mode,'notify');assert.notEqual(configured.value.revision,current.revision);
 const replay=await f.call('/continuity/'+entry.logicalId+'/actions',configure);assert.equal(replay.status,200);assert.equal(replay.value.revision,configured.value.revision);
 assert.equal((await f.call('/continuity/'+entry.logicalId+'/actions',{...configure,requestKey:randomUUID()})).value.error.code,'stale_action');
 assert.equal((await f.call('/continuity/'+entry.logicalId+'/actions',{...configure,policy})).value.error.code,'idempotency_conflict');
 const scope=f.gateway.management.continuityManagement.localScope();await assert.rejects(f.gateway.management.continuityManagement.describe({...scope,target:{...scope.target,accountId:'foreign'}},entry.logicalId),e=>e.status===403);
 const create=f.agents[0].create;f.agents[0].create=async(...args)=>{await create(...args);throw Error('controlled lost create response');};
 current=await f.detail(entry.logicalId);const prepared=await f.action(current,'prepare');assert.equal(prepared.status,200,JSON.stringify(prepared));assert.equal(prepared.value.operation.state,'unknown');
 const op=f.store.continuation(prepared.value.operation.id),creates=f.calls.filter(c=>c.method==='create').length;assert.ok(op.targetSessionId);assert.equal(f.calls.filter(c=>c.method==='start'&&c.id===op.targetSessionId).length,0);
 const inspect={action:'inspect',expectedRevision:prepared.value.revision,requestKey:randomUUID()},inspected=await f.call('/continuity/'+entry.logicalId+'/actions',inspect);assert.equal(inspected.status,200,JSON.stringify(inspected));assert.equal(inspected.value.operation.state,'bound');assert.equal(f.calls.filter(c=>c.method==='create').length,creates);assert.equal(f.calls.filter(c=>c.method==='start'&&c.id===op.targetSessionId).length,0);
 const inspectedAgain=await f.call('/continuity/'+entry.logicalId+'/actions',inspect);assert.equal(inspectedAgain.status,200);assert.equal(f.calls.filter(c=>c.method==='create').length,creates);
 current=await f.detail(entry.logicalId);const cancelled=await f.action(current,'cancel');assert.equal(cancelled.status,200,JSON.stringify(cancelled));assert.equal(cancelled.value.operation.state,'cancelled');assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'pending');
 if(kind==='chat'){
  assert.equal(cancelled.value.allowedActions.includes('continue'),false);await f.gateway.submitInput('owner','取消续接后的一条真实新输入');await f.gateway.idle();
 }else{const continued=await f.action(await f.detail(entry.logicalId),'continue');assert.equal(continued.status,200,JSON.stringify(continued));assert.equal(continued.value.operation.state,'cancelled');}
 assert.equal(f.calls.filter(c=>c.method==='start'&&c.id===op.targetSessionId).length,1);assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'accepted');assert.equal(f.store.continuation(op.id).state,'cancelled');assert.equal(f.store.continuityLogical(entry.logicalId).currentEpoch,1);
});
for(const kind of ['chat','workflow','room'])test(`real ${kind} historical HTTP enable defers, replays expired ownerRef and preserves original Run`,async t=>{
 const f=await setup(t,kind,{historical:true}),[entry]=await f.entries();assert.equal(entry.logicalId,null);assert.ok(entry.ownerRef);assert.equal(entry.policy.mode,'notify');
 const input={ownerRef:entry.ownerRef,policy,expectedRevision:entry.revision,requestKey:randomUUID()},enabled=await f.call('/continuity/enable',input);assert.equal(enabled.status,200,JSON.stringify(enabled));assert.equal(enabled.value.deferred,true);assert.ok(enabled.value.intentId);assert.equal(f.gateway.continuityOwners.intents().length,1);
 const original=structuredClone(f.store.runRecord(f.original.id));assert.equal(original.logicalSessionId,undefined);
 f.gateway.management.now=()=>Date.now()+31*60*1000;
 const duplicate=await f.call('/continuity/enable',input);assert.equal(duplicate.status,200,JSON.stringify(duplicate));assert.equal(duplicate.value.intentId,enabled.value.intentId);assert.equal(duplicate.value.deferred,true);assert.equal(f.gateway.continuityOwners.intents().length,1);
 assert.equal((await f.call('/continuity/enable',{...input,requestKey:randomUUID()})).status,400);
 assert.equal((await f.call('/continuity/enable',{...input,policy:{...policy,mode:'off'}})).value.error.code,'idempotency_conflict');
 if(kind==='chat')await complete(f,f.original.sessionId,f.original.turnId);else if(kind==='room')await f.finish(f.originalAttempt,f.plan([]));else await f.finish(f.deliveryId,{verdict:'blocked',questions:[]});
 await f.gateway.continuityOwners.reconcileHistorical(f.original.sessionId);await f.gateway.idle();
 const binding=f.store.continuityForSession(f.original.sessionId);assert.ok(binding,JSON.stringify(f.gateway.continuityOwners.intents()));assert.equal(binding.segment.epoch,0);assert.equal(f.store.runRecord(f.original.id).logicalSessionId,undefined);assert.equal(f.store.runRecord(f.original.id).turnId,original.turnId);assert.equal(f.calls.filter(c=>c.method==='create').length,1);
 const adopted=await f.detail(binding.logical.id);assert.equal(adopted.ownerKind,kind);assert.deepEqual(adopted.policy,policy);
 const repeated=await f.call('/continuity/enable',input);assert.equal(repeated.status,200);assert.equal(repeated.value.logicalId,binding.logical.id);assert.equal(repeated.value.deferred,false);
});
test('real newly created ordinary session is listed before its first Run',async t=>{
 const f=await setup(t,'chat',{empty:true});assert.equal(f.store.runsForSession(f.original.sessionId).length,0);assert.ok(f.store.continuityEnableIntent('new-chat',f.original.sessionId));
 const result=await f.call('/sessions/continuity');assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.value.entries.length,1);assert.equal(result.value.entries[0].owner.project,'p');assert.equal(f.store.runsForSession(f.original.sessionId).length,0);
});
test('real ordinary session list preserves both backend bindings when the selected backend changes',async t=>{
 const f=await setup(t,'chat'),original=f.original.sessionId,other=await f.agents[1].create(f.repo,'write');f.store.select('owner','claude');f.store.bind('owner',other.id);await f.gateway.submitInput('owner','第二后端的明确工作');await f.gateway.idle();
 assert.equal(f.store.binding('owner','codex'),original);assert.equal(f.store.binding('owner','claude'),other.id);
 const result=await f.call('/sessions/continuity');assert.equal(result.status,200,JSON.stringify(result));assert.deepEqual(result.value.entries.map(e=>e.owner.backend).sort(),['claude','codex']);assert.equal(f.store.binding('owner','codex'),original);assert.equal(f.store.binding('owner','claude'),other.id);
 const existing=result.value.entries.find(e=>e.owner.backend==='codex');assert.ok(existing.logicalId);assert.equal((await f.detail(existing.logicalId)).segments[0].nativeSessionId,original);
});
for(const kind of ['workflow','room'])test(`real ${kind} HTTP cancel fences queued target and explicit continuation submits once`,async t=>{
 const f=await setup(t,kind),[entry]=await f.entries(),create=f.agents[0].create;
 f.agents[0].create=async(...args)=>{const row=await create(...args);f.config.maxConcurrentRuns=0;return row;};
 const pending=f.action(await f.detail(entry.logicalId),'prepare');let op;
 for(let i=0;i<1000;i++){op=f.store.continuations().find(x=>x.logicalId===entry.logicalId);if(op?.state==='starting')break;await tick();}
 assert.equal(op?.state,'starting',JSON.stringify(op));const queued=f.store.runRecord(op.sendIntent.runId);assert.equal(queued.state,'queued');
 const cancel=await f.action(await f.detail(entry.logicalId),'cancel');assert.equal(cancel.status,200,JSON.stringify(cancel));assert.equal((await pending).status,200);assert.equal(f.store.runRecord(queued.id).unsubmittedCancellation.owner,'runs_queue');assert.equal(f.store.continuation(op.id).state,'cancelled');assert.equal(f.calls.filter(c=>c.method==='start'&&c.id===op.targetSessionId).length,0);
 f.config.maxConcurrentRuns=2;const current=await f.detail(entry.logicalId),input={action:'continue',expectedRevision:current.revision,requestKey:randomUUID()};assert.ok(current.allowedActions.includes('continue'));
 const continued=await f.call('/continuity/'+entry.logicalId+'/actions',input);assert.equal(continued.status,200,JSON.stringify(continued));assert.equal((await f.call('/continuity/'+entry.logicalId+'/actions',input)).status,200);assert.equal(f.calls.filter(c=>c.method==='start'&&c.id===op.targetSessionId).length,1);assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'accepted');assert.equal(f.store.continuation(op.id).state,'cancelled');
});
