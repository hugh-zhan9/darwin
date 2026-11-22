import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { PiAgent } from '../src/agents/pi.mjs';
import { managedBashOperations } from '../src/agents/pi-execution.mjs';
import { CodexAgent } from '../src/agents/codex.mjs';
import { Store } from '../src/store.mjs';
import { Gateway } from '../src/gateway.mjs';
import { validateReport } from '../packages/god-workflow/acceptance.mjs';
import { hash } from '../packages/god-workflow/store.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { roomFixture } from './fixtures/dark-room.mjs';
import { writeFixture } from './fixtures/dark-room-write.mjs';
import { reviewing } from './fixtures/dark-room-review.mjs';

const enable = f => { f.config.deliveryEvolution = {enabled:true,observeProjects:['p']}; };
const rows = (f,id=f.id) => f.store.deliveryFindings.list(id).items;
async function approval(f) { let d=await f.start(); await f.finish(d.id); return f.finish(d.id); }
async function decide(f,d,approved) { await f.w.decide(d.id,{expectedRevision:d.revision,requestKey:randomUUID(),note:'private decision rationale',...(approved?{approveImplementation:true}:{reviseDesign:true})});await f.w.idle();return f.w.row(d.id); }

test('ordinary approval page and approval do not create facts; the actual revision decision does',async t=>{
  const f=workbenchFixture(t);enable(f);let d=await approval(f);assert.deepEqual(rows(f,d.id),[]);
  await decide(f,d,false);let [r]=rows(f,d.id);assert.equal(r?.actual,'decision_returned');assert.equal(r.stage,'design');
  d=await f.finish(d.id);await decide(f,d,true);assert.equal(rows(f,d.id).length,1);assert.doesNotMatch(JSON.stringify(rows(f,d.id)),/private decision/);
});
test('ordinary check failure is committed with the check before retry replaces its evidence',async t=>{
  const f=workbenchFixture(t);enable(f);let d=await approval(f);d=await decide(f,d,true);
  const run=f.w.command;let first=true;f.w.command=async(...args)=>{if(!first)return run(...args);first=false;throw Object.assign(Error('local fake backend'),{evidence:{argv:args[0],code:7,stderr:'private stderr'}});};
  d=await f.finish(d.id);assert.equal(d.state,'blocked');assert.equal(d.checkEvidence[0][0].code,7);const observed=f.store.deliveryFindings.observation(rows(f,d.id)[0].evidenceRef),check=d.checkEvidence[0][0];assert.equal(check.origin.attemptId,observed.attemptId);assert.equal(f.store.runRecord(check.origin.runId).attemptId,observed.attemptId);assert.deepEqual(rows(f,d.id).map(x=>x.actual),['exit:7']);
  await f.w.continue(d.id,d.revision);await f.w.idle();assert.equal(f.w.row(d.id).checkEvidence[0][0].code,0);assert.deepEqual(rows(f,d.id).map(x=>x.actual),['exit:7']);
});
test('ordinary individual review report appears before the sibling; parent and replay add no fact',async t=>{
  const f=workbenchFixture(t);enable(f);f.config.maxConcurrentPerAgent=2;
  const path=join(f.dir,'review');writeFileSync(path,'Independent review');f.config.workbench.reviewSkillPath=path;
  let d=await approval(f);f.w.update(d.id,{workflowContractVersion:2});await decide(f,f.w.row(d.id),true);d=await f.finish(d.id,{extra:{acceptance:{commands:[],reason:'fixture'}}});
  const [first,second]=f.w.reviews.children(d.activeAttemptId);
  for(const [i,a] of [first,second].entries()){
    const agent=f.gateway.agents.get(a.backend),base={sessionId:a.sessionId,runId:a.turnId};
    await agent.eventHandler({...base,type:'message',text:JSON.stringify({summary:'reviewed',document:'private independent report',questions:[],verdict:i?'pass':'changes'})});
    const done={...base,type:'completed',status:'completed'};await agent.eventHandler(done);await agent.eventHandler(done);
    assert.deepEqual(rows(f,d.id).map(r=>r.actual),['review_returned']);if(!i)assert.equal(f.w.db.get('attempt',second.id).active,true);
  }
  assert.equal(f.w.row(d.id).state,'needs_decision');assert.doesNotMatch(JSON.stringify(rows(f,d.id)),/private independent/);
});
test('missing stage result is a protocol fact, not a claim of a software defect',async t=>{
  const f=workbenchFixture(t);enable(f);const d=await f.start(),a=f.w.db.get('attempt',d.activeAttemptId);
  const e={sessionId:a.sessionId,runId:a.turnId};await f.agents[0].eventHandler({...e,type:'message',text:'not a stage result'});await f.agents[0].eventHandler({...e,type:'completed',status:'completed'});
  assert.deepEqual(rows(f,d.id).map(r=>[r.expected,r.actual,r.findingId]),[['valid_result','invalid_result',undefined]]);
});
for(const taskId of ['a'.repeat(200),'constructor'])test('host-confirmed missing room artifact retains exact task ID: '+taskId.slice(0,16),async t=>{
  const f=await roomFixture(t,{concurrency:3});enable(f);let a=await f.start();await f.finish(a,f.plan([f.task(taskId)]));
  a=f.active().find(a=>a.roomTaskId===taskId);await f.finish(a,f.memberResult(a,{documents:[{kind:'report',summary:'claims completion',document:'not the required analysis artifact'}]}));
  const [r]=rows(f);assert.equal(r?.actual,'invalid_result');assert.equal(f.w.db.get('attempt',a.id).state,'failed');assert.equal(f.w.db.get('roomTask',taskId).state,'failed');await f.finish(a,f.memberResult(a));assert.equal(rows(f).length,1);
  const obs=f.store.deliveryFindings.observation(r.evidenceRef);assert.equal(obs.taskId,taskId);assert.equal(obs.attemptId,a.id);
  const input={deliveryId:f.id,stage:'analyze',attemptId:a.id,taskId,expected:'task_completed',actual:'task_blocked',basisDigest:obs.basisDigest,origin:{kind:'room-task',factId:'second-report'}};
  assert.equal(f.store.deliveryFindings.observe(input).status,'created');assert.equal(f.store.deliveryFindings.observe(input).status,'duplicate');
  assert.throws(()=>f.store.deliveryFindings.observe({...input,taskId:'a'.repeat(201)}));const another=f.w.db.create('delivery',{project:'p'}),other=f.w.db.create('roomTask',{deliveryId:another.id});assert.throws(()=>f.store.deliveryFindings.observe({...input,taskId:other.id,origin:{kind:'room-task',factId:'wrong-task'}}));
});
test('room records the actual rejection of an invalid protocol, not a stale plan',async t=>{
  const f=await roomFixture(t,{concurrency:2});enable(f);let a=await f.start();f.r.update(f.id,{planVersion:f.row().planVersion+1});await f.finish(a,f.plan([f.task('stale-task')]));assert.deepEqual(rows(f),[]);
  a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([f.task('not-adopted'),{type:'invented'}]));assert.equal(f.w.db.get('roomTask','not-adopted'),undefined);assert.deepEqual(rows(f).map(r=>r.actual),['plan_rejected']);
});
test('room host check records its exit, not the blocked tasks or verification aggregate',async t=>{
  const f=await reviewing(t,{setup:enable,checks:[[process.execPath,'-e','process.exit(9)']],checked:false});assert.deepEqual(rows(f).map(x=>[x.stage,x.actual]),[['verify','exit:9']]);
});
test('room review-axis is visible independently of the round',async t=>{
  const f=await reviewing(t,{setup:enable});let a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([{type:'request_review',reviewerId:'reviewer',expectedIntegrationBasis:f.r.integrations.basis(f.row()),repoIndices:[0]}]));
  a=f.active().find(a=>a.purpose==='review');await f.finish(a,{summary:'reviewed',document:'specified protocol differs',verdict:'changes',questions:[]});assert.deepEqual(rows(f).map(r=>r.actual),['review_returned']);assert.equal(f.w.db.get('artifact',f.row().roomReviewRoundId).state,'running');
});

test('validated acceptance report keeps each independent mismatch once across inspect/replay',async t=>{
  const f=workbenchFixture(t);enable(f);const d=await f.start(),a=f.w.db.create('attempt',{deliveryId:d.id,stage:'acceptance',snapshotId:d.snapshotId,planDigest:'frozen',commandIndex:1,active:true,backend:'local',state:'running'});
  const http=value=>({kind:'http_status',value}),scenarios=[{id:'http',expected:http(204)},{id:'business',expected:{status:202}},{id:'pass',expected:{state:'ok'}}];
  const context={runId:a.id+'-1',planDigest:'frozen',targets:[],scenarios},calls=[{protocol:'http',endpoint:'https://private.invalid',method:'GET',response:200,observedAt:10}];
  const report=validateReport({schema:'god-e2e/v1',runId:context.runId,planDigest:'frozen',environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before:[],after:[]},scenarios:scenarios.map(({id},i)=>({id,actual:[http(200),{status:200},{state:'ok'}][i],fixtures:[],calls}))},context);
  f.w.acceptance.saveEvidence(a.id,report);f.w.acceptance.saveEvidence(a.id,report);assert.deepEqual(rows(f,d.id).map(r=>[r.expected,r.actual]),[[http(204),http(200)],['assertion_met','assertion_failed']]);
});

test('real Codex command-completed consumer reads only a managed, approved failing item before later success in that turn',async t=>{
  const f=workbenchFixture(t);const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[['node','--check','file.mjs']]});let d=await approval(f);d=await decide(f,d,true);
  const a=f.w.db.get('attempt',d.activeAttemptId),rpc=new EventEmitter(),reads=[],items=[];
  rpc.request=async(method,args)=>{assert.equal(f.store.db.isTransaction,false);reads.push([method,args]);assert.equal(args.threadId,a.sessionId);if(method==='thread/read')return {thread:{...f.threads.get(a.sessionId),source:'appServer'}};assert.equal(method,'thread/items/list');assert.equal(args.turnId,a.turnId);return {data:items.map(item=>({item})),nextCursor:null};};
  const agent=new CodexAgent({config:f.config,rpc,log(){}});const g=new Gateway({config:f.config,store:f.store,agents:[agent],sourceProviders:{meegle:f.provider},messenger:f.gateway.messenger,log(){}});rpc.close=()=>{};try {
  const send=(method,params)=>Promise.all(rpc.listeners('notification').map(consume=>consume({method,params})));
  const notify=async(id,code,command,extra={})=>{const item={type:'commandExecution',id,command,cwd:a.cwd,status:'completed',exitCode:code,startedAtMs:Date.now(),...extra};items.push(item);await send('item/completed',{threadId:a.sessionId,turnId:a.turnId,item});};
  await notify('disabled',1,'node --check file.mjs');assert.equal(reads.length,0);enable(f);
  await assert.rejects(f.store.deliveryFindings.readCodexCommand(agent,{deliveryId:d.id,attemptId:a.id,itemId:''}),e=>e.code==='invalid_delivery_evidence');assert.equal(reads.length,0,'reject malformed receipt locators before reading the backend');
  await notify('not-a-check',1,'some-other-check');await notify('wrong-cwd',1,'node --check file.mjs',{cwd:f.repo});await notify('contradictory-argv',6,'unrelated',{argv:['node','--check','file.mjs']});assert.equal(reads.length,0);
  for (const patch of [{command:'unrelated'},{cwd:f.repo},{startedAtMs:1}]){
    const item={type:'commandExecution',id:randomUUID(),command:'node --check file.mjs',cwd:a.cwd,status:'completed',exitCode:4,startedAtMs:Date.now()};items.push({...item,...patch});
    await send('item/completed',{threadId:a.sessionId,turnId:a.turnId,item});assert.deepEqual(rows(f,d.id),[]);
  }
  f.store.db.exec("CREATE TEMP TRIGGER unavailable BEFORE INSERT ON delivery_evo_observations BEGIN SELECT RAISE(ABORT,'injected storage interruption'); END");
  await notify('first',3,'node --check file.mjs');const item=items.at(-1),end={threadId:a.sessionId,turn:{id:a.turnId,status:'completed'}};
  await send('turn/completed',end);assert.equal(f.w.db.get('attempt',a.id).active,true);assert.deepEqual(rows(f,d.id),[]);
  f.store.db.exec('DROP TRIGGER unavailable');const before=reads.length;await send('item/completed',{threadId:a.sessionId,turnId:a.turnId,item});assert.deepEqual(rows(f,d.id).map(r=>r.actual),['exit:3']);assert.equal(f.w.db.get('attempt',a.id).active,true);
  await notify('later',0,'node --check file.mjs');writeFileSync(join(a.cwd,'file.mjs'),'export const ok=true;');
  await send('item/completed',{threadId:a.sessionId,turnId:a.turnId,item:{id:'final',type:'agentMessage',text:JSON.stringify({verdict:'pass',summary:'complete',document:'implementation',questions:[]})}});
  await send('turn/completed',{threadId:a.sessionId,turn:{id:a.turnId,status:'completed'}});await g.workflow.idle();assert.equal(g.workflow.db.get('attempt',a.id).state,'completed');assert.deepEqual(rows(f,d.id).map(r=>r.actual),['exit:3']);assert.deepEqual(reads.slice(before).map(([m])=>m),['thread/read','thread/items/list']);
  } finally {g.runs.close();await g.close();}
});

async function competing(t){
  const f=await writeFixture(t,{setup:enable});let a=f.active()[0];await f.finish(a,f.plan([f.writeTask('first'),f.writeTask('second',{memberId:'developer-two'})]));
  for(const member of f.active().filter(a=>a.mode==='write')){writeFileSync(join(member.cwd,'main.txt'),member.roomTaskId);await f.finish(member,f.writeResult(member));}return f;
}
test('overlapping candidates alone are not a finding',async t=>{
  const f=await competing(t);const intent=f.r.integrations.request(f.row(),f.candidates().map(c=>c.id),f.r.integrations.basis(f.row()));assert.equal(intent.state,'conflict');assert.deepEqual(rows(f),[]);
});
test('concrete integration preimage mismatch rolls back with rejected batch, then records only on adoption',async t=>{
  const f=await competing(t);const [first,second]=f.candidates();const intent=f.r.integrations.request(f.row(),[first.id],f.r.integrations.basis(f.row()));f.r.integrations.apply(intent.id);
  const submit=async()=>{let a=f.active().find(a=>a.purpose==='coordinate');if(a.expectedPlanVersion!==f.row().planVersion){await f.finish(a,f.plan([]));a=f.active().find(a=>a.purpose==='coordinate');}await f.finish(a,f.plan([f.request([second.id])]));};
  const append=f.r.append;f.r.append=function(d,text,...rest){if(text.startsWith('整合意图 '))throw Error('refuse batch after reserving');return append.call(this,d,text,...rest);};await submit();f.r.append=append;
  assert.deepEqual(rows(f),[]);assert.equal(f.w.db.get('roomTask',second.roomTaskId).state,'reported');await submit();assert.equal(f.w.db.get('roomTask',second.roomTaskId).state,'blocked');assert.deepEqual(rows(f).map(x=>x.actual),['integration_conflict']);
});

test('native independent review returned at verify_review is recorded only for the bound code and child turn',async t=>{
  const f=workbenchFixture(t);enable(f);for(const name of ['plan2exec','exec','code-review']){const dir=join(f.config.workbench.skillRoot,name);mkdirSync(dir);writeFileSync(join(dir,'SKILL.md'),'Complete fixture skill');}
  const agent=f.agents[0];agent.capabilities.loopxExec=true;agent.executionItems=async()=>[];agent.executionReview=async()=>({});
  let d=await approval(f);d=await decide(f,d,true);const a=f.w.db.get('attempt',d.activeAttemptId),argv=['node','--version'];
  const plan={schema:'loopx-plan/v1',source:d.execution.sourcePath,status:'complete',slices:[{id:'P-001',status:'done',depends:[]}],god_checks:[{id:'syntax',repoIndex:0,argv}]};
  writeFileSync(d.execution.planPath,`---\n${JSON.stringify(plan)}\n---\n## P-001 Test\n> writes: file\n> anchors: requirement\n> architecture: existing\n> verify: check\n`);
  const cp=f.w.execution.checkpoint(d.id,{attemptId:a.id}),now=Date.now()+5;
  const command=(id,cmd,output,n)=>({id,type:'commandExecution',command:cmd,cwd:a.cwd,status:'completed',exitCode:0,aggregatedOutput:output,startedAtMs:now+n,completedAtMs:now+n+1});
  const items=[command('anchor',[...d.execution.controlCommand,'execution','checkpoint','--delivery',d.id,'--attempt',a.id].join(' '),cp.checkpointId,0),command('check','node --version','ok',2),{id:'spawn',type:'subAgentActivity',kind:'started',agentThreadId:'child',startedAtMs:now+4}];agent.executionItems=async()=>items;
  const report={kind:'god-review',axis:'spec',verdict:'changes',findings:[{severity:'Important',text:'private mismatch'}],codeSnapshots:['wrong']};
  agent.executionReview=async()=>({thread:{id:'child',parentThreadId:a.sessionId,status:{type:'idle'},cwd:a.cwd,createdAtMs:now+4},turn:{id:'review-turn',status:'completed',startedAtMs:now+5},items:[{id:'report',type:'agentMessage',text:JSON.stringify(report)}]});
  const verify=()=>f.w.execution.complete(d.id,{attemptId:a.id,checkpointId:cp.checkpointId});await assert.rejects(verify());assert.deepEqual(rows(f,d.id),[]);
  report.codeSnapshots=cp.codeSnapshots;await assert.rejects(verify());await assert.rejects(verify());assert.deepEqual(rows(f,d.id).map(r=>r.actual),['review_returned']);assert.equal(f.w.db.get('attempt',a.id).active,true);
});

for(const mode of ['observed','interrupted','disabled'])test(`managed Pi process receipts: ${mode}`,async t=>{
  const f=workbenchFixture(t);if(mode!=='disabled')enable(f);let d=await approval(f);
  d=f.w.update(d.id,{executor:'pi',verificationCommands:[['false']],sessionContinuity:{schema:'darwin-continuity/v1',mode:'notify',thresholdPercent:80}});
  let worker,begin;const a=new PiAgent({config:f.config,store:f.store,env:{HOME:f.dir},rpcFactory:(args,handlers)=>{
    const opt=JSON.parse(args[1]);const client={handlers,child:{pid:process.pid},request:async type=>type==='get_state'?{sessionId:opt.id,sessionFile:join(opt.sessionDir,opt.id+'.jsonl'),isStreaming:false,model:{provider:'fixture',id:'original'}}:type==='get_available_models'?{models:[{provider:'fixture',id:'original'}]}:type==='set_model'?{provider:'fixture',id:'original'}:undefined,
      control:async(type,value)=>{if(type==='god_begin')begin=value;},send:msg=>{client.last=msg;},fail(){},close:async()=>{handlers.exited();}};
    worker=client;queueMicrotask(()=>handlers.ipc({type:'god_ready',tools:['read','bash','edit','write','grep','find','ls']}));return client;
  }});
  const g=new Gateway({config:f.config,store:f.store,agents:[a],messenger:f.gateway.messenger,sourceProviders:{meegle:f.provider},log(){}});
  try {await g.workflow.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,requestKey:randomUUID(),note:'approved'});await g.workflow.idle();d=g.workflow.row(d.id);assert.equal(d.state,'running',d.error);assert.equal(begin.observeCommands===true,mode!=='disabled');
    const attempt=g.workflow.db.get('attempt',d.activeAttemptId);const bash=managedBashOperations((event,command)=>{worker.handlers.ipc({type:'god_execution',id:randomUUID(),runId:begin.runId,event,command});if(!worker.last.success)throw Error('worker received negative receipt');},{shellPath:'/bin/sh',observeCommands:()=>begin.observeCommands});
    if(mode==='interrupted'){
      unavailable(f.store);await assert.rejects(bash.exec('false',attempt.cwd,{onData(){}}),/negative receipt/);
      worker.handlers.event({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify({verdict:'pass',summary:'done',document:'implementation',questions:[]})}]}});
      worker.handlers.event({type:'agent_settled'});await g.workflow.idle();
      const original=f.store.runRecord(attempt.runId);assert.equal(original.executionGroup.executionUnknown,true);assert.equal(original.executionGroup.toolGroups[0].state,'running');
      assert.equal(g.workflow.row(d.id).activeAttemptId,attempt.id);assert.equal(g.workflow.row(d.id).state,'unknown');assert.notEqual(original.executionEnded,true);assert.deepEqual(rows(f,d.id),[]);
      await g.workflow.inspect(d.id);assert.equal(g.workflow.row(d.id).stage,'develop');assert.equal(g.workflow.db.get('attempt',attempt.id).active,true);return;
    }
    for(const cmd of ['exit 2','false','true'])await bash.exec(cmd,attempt.cwd,{onData(){}});
    assert.deepEqual(rows(f,d.id).map(x=>x.actual),mode==='disabled'?[]:['exit:1']);const groups=f.store.runRecord(attempt.runId).executionGroup.toolGroups;assert.deepEqual(groups.map(g=>g.exitCode),[2,1,0]);assert.ok(groups.every(g=>!('command' in g)&&!('cwd' in g)));
    if(mode==='disabled'){worker.handlers.event({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify({verdict:'pass',summary:'done',document:'implementation',questions:[]})}]}});worker.handlers.event({type:'agent_settled'});await g.workflow.idle();assert.equal(g.workflow.db.get('attempt',attempt.id).state,'completed');assert.equal(g.workflow.row(d.id).stage,'verify');assert.deepEqual(rows(f,d.id),[]);}
  }finally{g.runs.close();await g.close();}
});

test('room observation storage failure withholds terminal acknowledgement and rolls the member report back',async t=>{
  const f=await roomFixture(t,{concurrency:2});enable(f);let a=await f.start();await f.finish(a,f.plan([f.task()]));a=f.active().find(a=>a.roomTaskId);
  const result=f.memberResult(a,{documents:[{kind:'report',summary:'claims completion without the required analysis',document:'private evidence'}]});
  f.store.db.exec("CREATE TEMP TRIGGER unavailable BEFORE INSERT ON delivery_evo_observations BEGIN SELECT RAISE(ABORT,'injected storage interruption'); END");
  await assert.rejects(f.finish(a,result),/injected storage interruption/);assert.equal(f.w.db.get('attempt',a.id).active,true);assert.equal(f.w.db.get('roomTask',a.roomTaskId).activeAttemptId,a.id);assert.equal(f.w.artifacts(f.id).some(x=>x.attemptId===a.id),false);assert.deepEqual(rows(f),[]);
  f.store.db.exec('DROP TRIGGER unavailable');await f.finish(a,result);assert.deepEqual(rows(f).map(r=>r.actual),['invalid_result']);assert.equal(f.w.db.get('attempt',a.id).active,false);
});

function unavailable(store){store.db.exec("CREATE TEMP TRIGGER unavailable BEFORE INSERT ON delivery_evo_observations BEGIN SELECT RAISE(ABORT,'observation unavailable'); END");}
function gateway(f,store,agents=[]){return new Gateway({config:f.config,store,agents,messenger:f.gateway.messenger,sourceProviders:{meegle:f.provider},log(){}});}
// Only the transport is a fixture: both the live callback and recovered proof use the real Codex adapter.
function nativeTurn(f,a){
  const thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1),items=[],reads=[];
  const native={thread,turn,items,reads,headerId:a.turnId,wire(){
    const rpc=new EventEmitter();rpc.close=()=>{};rpc.request=async(method,args)=>{
      assert.equal(args.threadId,a.sessionId);reads.push(method);
      if(method==='thread/read')return {thread:{...thread,source:'appServer',turns:undefined}};
      if(method==='thread/turns/list'){assert.equal(args.limit,1);return {data:[{id:native.headerId,status:turn.status}],nextCursor:null};}
      assert.equal(method,'thread/items/list');assert.equal(args.turnId,a.turnId);return {data:items.map(item=>({item})),nextCursor:null};
    };return new CodexAgent({config:f.config,rpc,log(){}});
  },async add(agent,item){items.push(item);await agent.notification({method:'item/completed',params:{threadId:a.sessionId,turnId:a.turnId,item}});}};
  return native;
}
for(const mode of ['ordinary','room','mid-turn opt-in'])test(`exact Codex receipt survives restart in ${mode} inspection`,async t=>{
  const room=mode==='room',f=room?await writeFixture(t,{setup:enable}):workbenchFixture(t);if(mode!=='mid-turn opt-in')enable(f);
  let a,id;
  if(room){id=f.id;f.r.update(id,{verificationCommands:[['false']]});await f.finish(f.active()[0],f.plan([f.writeTask()]));a=f.active().find(a=>a.mode==='write');}
  else {const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[['false']]});const d=await decide(f,await approval(f),true);id=d.id;a=f.w.db.get('attempt',d.activeAttemptId);}
  const native=nativeTurn(f,a),{thread,turn,items,reads,wire}=native;
  const first=wire(),g=gateway(f,f.store,[first]);const receipt=(name,code)=>({type:'commandExecution',id:name,command:'false',cwd:a.cwd,status:'completed',startedAtMs:Date.now(),exitCode:code});
  const add=item=>native.add(first,item);
  try{if(mode==='mid-turn opt-in'){await add(receipt('not-observed',5));assert.equal(reads.length,0);enable(f);}
    unavailable(f.store);await assert.rejects(add(receipt('failed-item',1)),/observation unavailable/);await add(receipt('passed-item',0));items.push({...receipt('permission-protection',null),status:'declined'});
    const result=room?{...f.writeResult(a),status:'blocked',blockers:['not authorized']}: {summary:'done',document:'verified implementation',verdict:'pass',questions:[]};
    await add({type:'agentMessage',id:'summary',text:JSON.stringify(result)});turn.status='completed';thread.status.type='idle';
    await assert.rejects(first.notification({method:'turn/completed',params:{threadId:a.sessionId,turn:{id:a.turnId,status:'completed'}}}),/observation unavailable/);
    assert.deepEqual(rows(f,id),[]);assert.equal(f.w.db.get('attempt',a.id).active,true);
  }finally{g.runs.close();await g.close();}
  const store=new Store(f.config.stateDir,f.config),g2=gateway(f,store,[wire()]);
  try{g2.runs.recover();g2.workflow.recover();const inspect=()=>room?g2.workflow.roomRunner.inspectAttempt(g2.workflow.db.get('attempt',a.id)):g2.workflow.inspect(id);
    unavailable(store);await assert.rejects(inspect(),/observation unavailable/);assert.equal(g2.workflow.db.get('attempt',a.id).active,true);store.db.exec('DROP TRIGGER unavailable');
    native.headerId='unrelated-turn';const offset=reads.length;await inspect();assert.deepEqual(reads.slice(offset),['thread/read','thread/turns/list']);assert.equal(g2.workflow.db.get('attempt',a.id).active,true);native.headerId=a.turnId;
    if(mode==='ordinary')g2.workflow.update(id,{stopRequested:true});
    const index=items.findIndex(i=>i.id==='failed-item'),[failed]=items.splice(index,1);await assert.rejects(inspect());assert.equal(g2.workflow.db.get('attempt',a.id).active,true);items.splice(index,0,{...failed,status:'inProgress',exitCode:null});await assert.rejects(inspect());assert.equal(g2.workflow.db.get('attempt',a.id).active,true);assert.equal(store.runRecord(a.runId).state,'unknown');items[index]=failed;
    await inspect();await g2.workflow.idle();assert.equal(g2.workflow.db.get('attempt',a.id).active,false);const [row]=store.deliveryFindings.list(id).items;assert.equal(row?.actual,'exit:1');const obs=store.deliveryFindings.observation(row.evidenceRef);assert.equal(obs.attemptId,a.id);assert.equal(store.deliveryFindings.list(id).items.length,1);assert.ok(reads.every(method=>['thread/read','thread/turns/list','thread/items/list'].includes(method)));
  }finally{g2.runs.close();await g2.close();store.close();}
});

for(const observed of [false,true])test(`paused room coordinator settles its original interrupted turn without a command receipt; observation=${observed}`,async t=>{
  const f=await writeFixture(t,{setup:observed?enable:undefined}),a=f.active().find(a=>a.purpose==='coordinate'),agent=f.gateway.agents.get(a.backend),thread=f.threads.get(a.sessionId);
  const starts=()=>f.calls.filter(c=>c.method==='start').length,count=starts(),attempt=()=>f.w.db.get('attempt',a.id);let reads=0;
  const read=agent.read.bind(agent);agent.read=(id,...args)=>{assert.equal(id,a.sessionId);++reads;return read(id,...args);};
  assert.equal(a.stage,'develop');assert.equal(a.backend,'codex');assert.equal(f.row().activeAttemptId,a.id);assert.ok(!a.roomTaskId&&!a.roomMessageId&&!a.pendingCodexReceipts?.length);
  await f.w.pause(f.id,f.row().revision);assert.equal(f.row().state,'pausing');assert.ok(f.calls.some(c=>c.method==='interrupt'&&c.id===a.sessionId&&c.turnId===a.turnId));
  thread.turns.at(-1).status='interrupted';thread.status.type='idle'; // The backend sends no completion event.
  if(observed){
    const before=reads,main=f.row().stageSessions;
    for(const [invalid,original] of [
      [{activeAttemptId:'different-holder'},{activeAttemptId:a.id}],
      [{stageSessions:{...main,develop:{...main.develop,sessionId:'different-session'}}},{stageSessions:main}],
    ]){
      f.r.update(f.id,invalid);await assert.rejects(f.w.inspect(f.id),{code:'execution_children_unknown'});assert.equal(reads,before);assert.equal(attempt().active,true);assert.ok(!f.store.runRecord(a.runId).executionEnded);assert.equal(f.row().activeAttemptId,invalid.activeAttemptId??a.id);f.r.update(f.id,original);
    }
    // Losing the direct holder during the independent native closure read must not clear its replacement.
    const close=agent.assertExecutionEnded.bind(agent),effects=[[f.gateway.runs,'finish'],[f.gateway,'forget'],[f.store,'finishTurn'],[f.r,'schedule']].map(([owner,method])=>t.mock.method(owner,method));
    for(const outcome of ['ended','unreadable','inactive']){
      const retained=outcome!=='inactive';
      agent.assertExecutionEnded=async(...args)=>{await close(...args);f.r.update(f.id,{activeAttemptId:'replacement-during-closure'});if(!retained)f.w.db.update('attempt',a.id,attempt().revision,{active:false});if(outcome==='unreadable')throw Error('native closure lost');};
      const error=await f.w.inspect(f.id).then(()=>null,e=>e);assert.equal(f.row().activeAttemptId,'replacement-during-closure');if(retained)assert.equal(error?.code,'stale_action');else assert.equal(error,null);assert.equal(attempt().active,retained);assert.ok(!f.store.runRecord(a.runId).executionEnded);assert.deepEqual(effects.map(s=>s.mock.callCount()),[0,0,0,0]);
      f.w.db.update('attempt',a.id,attempt().revision,{active:true});f.r.update(f.id,{activeAttemptId:a.id});
    }
    agent.assertExecutionEnded=close;
  }
  await f.w.inspect(f.id);await f.w.idle();assert.equal(attempt().state,'interrupted');assert.equal(attempt().active,false);assert.equal(f.store.runRecord(a.runId).executionEnded,true);assert.equal(f.row().state,'paused');assert.equal(f.row().activeAttemptId,null);assert.equal(f.row().stopRequested,true);assert.equal(starts(),count);assert.deepEqual(rows(f),[]);
});

test('paused room coordinator cannot settle over a missing pending command or adopt a stale plan',async t=>{
  const f=await writeFixture(t,{setup:enable}),a=f.active().find(a=>a.purpose==='coordinate'),native=nativeTurn(f,a),agent=native.wire(),g=gateway(f,f.store,[agent]);
  const failed={id:'original',type:'commandExecution',command:'false',cwd:a.cwd,startedAtMs:Date.now(),status:'completed',exitCode:3};f.r.update(f.id,{verificationCommands:[['false']]});
  try{
    unavailable(f.store);await assert.rejects(native.add(agent,failed),/observation unavailable/);f.store.db.exec('DROP TRIGGER unavailable');await f.w.pause(f.id,f.row().revision);
    native.items.splice(0,1,{...failed,id:'not-observed-after-pause',exitCode:7},{id:'stale-plan',type:'agentMessage',text:JSON.stringify(f.plan([f.writeTask('never-dispatched')],a))});native.thread.status.type='idle';native.turn.status='completed';
    const inspect=()=>g.workflow.inspect(f.id),starts=f.calls.filter(c=>c.method==='start').length;await assert.rejects(inspect(),{code:'execution_children_unknown'});
    assert.equal(f.row().activeAttemptId,a.id);assert.equal(f.w.db.get('attempt',a.id).pendingCodexReceipts.length,1);assert.deepEqual(rows(f),[]);
    native.items.unshift(failed);await inspect();await g.workflow.idle();assert.deepEqual(rows(f).map(r=>r.actual),['exit:3']);assert.equal(f.w.db.get('roomTask','never-dispatched'),undefined);assert.equal(f.row().state,'paused');assert.equal(f.calls.filter(c=>c.method==='start').length,starts);
  }finally{g.runs.close();await g.close();}
});

for(const alreadyEnded of [false,true])test(`paused room member reconciles only its original pending receipt; terminal=${alreadyEnded}`,async t=>{
  const f=await writeFixture(t,{setup:enable});f.r.update(f.id,{verificationCommands:[['false']]});await f.finish(f.active()[0],f.plan([f.writeTask()]));
  const a=f.active().find(a=>a.mode==='write'),native=nativeTurn(f,a),agent=native.wire(),g=gateway(f,f.store,[agent]),attempt=()=>f.w.db.get('attempt',a.id);
  const failed={id:'private-first-item',type:'commandExecution',command:'false',cwd:a.cwd,startedAtMs:Date.now(),status:'completed',exitCode:1};
  try{
    unavailable(f.store);await assert.rejects(native.add(agent,failed),/observation unavailable/);assert.equal(attempt().pendingCodexReceipts.length,1);f.store.db.exec('DROP TRIGGER unavailable');
    await f.w.pause(f.id,f.row().revision);const starts=f.calls.filter(c=>c.method==='start').length;
    assert.equal(f.row().roomEpoch,a.roomEpoch+1);assert.equal(attempt().roomEpoch,a.roomEpoch);assert.equal(f.r.bound(attempt()),false);assert.equal(f.r.valid(a.id),false);
    const inspect=()=>g.workflow.roomRunner.inspectAttempt(attempt());const task=()=>f.w.db.get('roomTask',a.roomTaskId);
    const initialReads=native.reads.length;f.w.db.update('roomTask',task().id,task().revision,{memberId:'developer-two'});
    await assert.rejects(inspect());assert.equal(native.reads.length,initialReads);assert.deepEqual(rows(f),[]);f.w.db.update('roomTask',task().id,task().revision,{memberId:a.memberId});
    f.store.updateRun(a.runId,{memberId:'developer-two'});await assert.rejects(inspect());assert.equal(native.reads.length,initialReads);f.store.updateRun(a.runId,{memberId:a.memberId});
    f.config.deliveryEvolution.observeProjects=[];await assert.rejects(inspect(),{code:'permission_denied'});enable(f);assert.equal(native.reads.length,initialReads);
    native.items.push({...failed,id:'unobserved-after-stop',exitCode:9});
    if(!alreadyEnded){
      // The turn is still stopping; only its original command has an authorized terminal receipt.
      await inspect();await inspect();assert.deepEqual(rows(f).map(r=>r.actual),['exit:1']);assert.equal(attempt().active,true);assert.equal(task().activeAttemptId,a.id);assert.equal(f.r.valid(a.id),false);
    }
    native.items.push({id:'stale-result',type:'agentMessage',text:JSON.stringify({...f.writeResult(a),basis:'superseded'})});native.thread.status.type='idle';native.turn.status='completed';
    if(alreadyEnded){unavailable(f.store);await assert.rejects(inspect(),/observation unavailable/);assert.deepEqual(rows(f),[]);assert.equal(attempt().active,true);f.store.db.exec('DROP TRIGGER unavailable');}
    await inspect();await g.workflow.idle();
    assert.deepEqual(rows(f).map(r=>r.actual),['exit:1']);assert.equal(f.row().stopRequested,true);assert.equal(f.candidates().length,0);assert.notEqual(task().state,'reported');assert.equal(f.calls.filter(c=>c.method==='start').length,starts);
  }finally{g.runs.close();await g.close();}
});

for(const alreadyEnded of [true,false])test(`superseded checkpoint reconciles its exact failed command after restart without crediting the replacement; terminal=${alreadyEnded}`,async t=>{
  const f=workbenchFixture(t);enable(f);for(const name of ['plan2exec','exec','code-review']){const dir=join(f.config.workbench.skillRoot,name);mkdirSync(dir);writeFileSync(join(dir,'SKILL.md'),'Fixture skill');}
  Object.assign(f.agents[0].capabilities,{loopxExec:true});f.agents[0].executionItems=async()=>[];f.agents[0].executionReview=async()=>({});
  const d=await decide(f,await approval(f),true),a=f.w.db.get('attempt',d.activeAttemptId),check={id:'syntax',repoIndex:0,argv:['node','--version']};
  const plan={schema:'loopx-plan/v1',source:d.execution.sourcePath,status:'complete',slices:[{id:'P-001',status:'done',depends:[]}],god_checks:[check]};
  writeFileSync(d.execution.planPath,`---\n${JSON.stringify(plan)}\n---\n## P-001 Fixture\n> writes: file\n> anchors: requirement\n> architecture: existing\n> verify: check\n`);
  const checkpoint=()=>f.w.execution.checkpoint(d.id,{attemptId:a.id}),A=checkpoint(),native=nativeTurn(f,a),agent=native.wire(),g=gateway(f,f.store,[agent]);
  const failed={id:'private-failed-at-A',type:'commandExecution',command:'node --version',cwd:a.cwd,startedAtMs:Date.now(),status:'completed',exitCode:1};let B;
  try{
    unavailable(f.store);await assert.rejects(native.add(agent,failed),/observation unavailable/);const pending=f.w.db.get('attempt',a.id).pendingCodexReceipts;assert.equal(pending.length,1);assert.doesNotMatch(JSON.stringify(pending),/private-failed-at-A|node --version|worktrees/);
    writeFileSync(join(a.cwd,'main.txt'),'fixed since checkpoint A');B=checkpoint();assert.notDeepEqual(A.codeSnapshots,B.codeSnapshots);await native.add(agent,{...failed,id:'successful-at-B',startedAtMs:Date.now(),exitCode:0});
    native.items.push({id:'summary',type:'agentMessage',text:JSON.stringify({verdict:'blocked',summary:'awaiting independent review',document:'implementation',questions:[]})});
    if(alreadyEnded){native.thread.status.type='idle';native.turn.status='completed';}assert.deepEqual(rows(f,d.id),[]);
  }finally{g.runs.close();await g.close();}
  const store=new Store(f.config.stateDir,f.config),g2=gateway(f,store,[native.wire()]),w=g2.workflow,inspect=()=>w.inspect(d.id),actual=()=>store.deliveryFindings.list(d.id).items;
  try{
    g2.runs.recover();w.recover();const artifact=store.db.prepare('SELECT data FROM wb_artifacts WHERE id=?').get(A.checkpointId).data;
    const move=store.db.prepare('UPDATE wb_artifacts SET id=? WHERE id=?');move.run('unavailable-checkpoint-A',A.checkpointId);await assert.rejects(inspect());assert.deepEqual(actual(),[]);move.run(A.checkpointId,'unavailable-checkpoint-A');
    const mutate=store.db.prepare('UPDATE wb_artifacts SET data=? WHERE id=?');
    for(const patch of [{valid:false},{planHash:'changed original plan'},{turnId:'other-turn'},{codeSnapshots:B.codeSnapshots}]){
      mutate.run(JSON.stringify({...JSON.parse(artifact),...patch}),A.checkpointId);await assert.rejects(inspect());assert.equal(w.db.get('attempt',a.id).active,true);assert.deepEqual(actual(),[]);
    }mutate.run(artifact,A.checkpointId);
    f.config.deliveryEvolution.observeProjects=[];await assert.rejects(inspect(),{code:'permission_denied'});enable(f);
    native.headerId='unrelated-turn';const before=native.reads.length;await inspect();assert.deepEqual(native.reads.slice(before),['thread/read','thread/turns/list']);native.headerId=a.turnId;
    native.items[0]={...failed,turnId:'other-turn'};await assert.rejects(inspect());assert.deepEqual(actual(),[]);native.items[0]=failed;
    await inspect();await w.idle();const [row]=actual();assert.equal(row?.actual,'exit:1');assert.equal(row.stage,'verify');
    const obs=store.deliveryFindings.observation(row.evidenceRef);assert.equal(obs.attemptId,a.id);assert.equal(obs.basisDigest,hash([a.snapshotId,a.materialDigest??null,a.basis??null,[A.checkpointId,0,check.id,A.codeSnapshots[0],hash(check.argv)]]));
    if(!alreadyEnded){assert.equal(w.db.get('attempt',a.id).state,'unknown');assert.equal(store.runRecord(a.runId).state,'unknown');native.thread.status.type='idle';native.turn.status='completed';}
    await inspect();assert.equal(actual().length,1);assert.equal(w.row(d.id).execution.checkpointId,B.checkpointId);assert.ok(!w.row(d.id).execution.pendingReceiptId);assert.ok(!w.row(d.id).acceptedReceiptId);assert.equal(w.artifacts(d.id).filter(x=>x.stage==='execution-receipt').length,0);
  }finally{g2.runs.close();await g2.close();store.close();}
});

function failCheckSave(f){
  f.store.db.exec(`CREATE TEMP TRIGGER missing_check BEFORE UPDATE ON wb_deliveries WHEN json_extract(NEW.data,'$.checkEvidence."0"[0].code')=7 BEGIN SELECT RAISE(ABORT,'cannot save original check'); END`);
  let starts=0;const execute=f.w.command;f.w.command=(argv,options)=>execute(argv,{...options,onSpawn(pid){++starts;options.onSpawn(pid);}});return ()=>starts;
}
const exitSeven=[process.execPath,'-e','process.exit(7)'];
for(const mode of ['ordinary','review-group','room'])test(`host check source write failure holds original ${mode} run through inspect`,async t=>{
  let f,id,count;
  if(mode==='room'){f=await reviewing(t,{checked:false,checks:[exitSeven],setup(x){enable(x);count=failCheckSave(x);}});id=f.id;}
  else {f=workbenchFixture(t);enable(f);const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[exitSeven]});let d=await approval(f);if(mode==='review-group')f.w.update(d.id,{workflowContractVersion:2});d=await decide(f,f.w.row(d.id),true);id=d.id;count=failCheckSave(f);await f.finish(id,{extra:{acceptance:{commands:[],reason:'fixture'}}});}
  const a=f.w.db.all('attempt').findLast(a=>a.deliveryId===id&&a.stage==='verify');assert.ok(a.commandPid);assert.equal(count(),1);
  const retained=(w,store)=>{const current=w.db.get('attempt',a.id),d=w.executionRow(id);assert.equal(current.active,true);assert.equal(current.runId,a.runId);assert.equal(mode==='room'?d.roomCheckAttemptId:d.activeAttemptId,a.id);assert.notEqual(store.runRecord(a.runId).executionEnded,true);assert.deepEqual(rows({store},id),[]);};
  const continued=await f.w.continue(id,f.w.executionRow(id).revision).then(()=>true,()=>false);await f.w.idle();assert.equal(count(),1,'continue must not launch the command twice');assert.equal(continued,false);retained(f.w,f.store);
  const store=new Store(f.config.stateDir,f.config),g=gateway(f,store);try{g.workflow.command=f.w.command;g.runs.recover();g.workflow.recover();await assert.rejects(g.workflow.inspect(id),e=>e.code==='command_unknown');retained(g.workflow,store);await assert.rejects(g.workflow.continue(id,g.workflow.executionRow(id).revision));assert.equal(count(),1);}finally{g.runs.close();await g.close();store.close();}
});

for(const lostExit of [false,true])test(`acceptance inspect adopts the same failed command report; lost successful exit=${lostExit}`,async t=>{
  const f=workbenchFixture(t);enable(f);const d=await f.start(),w=f.w;
  const target={host:'fixture',tenant:'local',environment:'test',job:'job',serviceId:'service',endpoint:'http://127.0.0.1:1'},cwd=f.repo;
  writeFileSync(join(cwd,'env.json'),JSON.stringify({environment:'test',targets:[target]}));writeFileSync(join(cwd,'runner.mjs'),`import {readFileSync,writeFileSync} from 'node:fs';const c=JSON.parse(readFileSync(process.argv.at(-1)));const versions=c.targets.map(t=>({...t,source:'fixture',observedAt:1}));writeFileSync(c.reportPath,JSON.stringify({schema:'god-e2e/v1',planDigest:c.planDigest,runId:c.runId,environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before:versions,after:versions},scenarios:[{id:'check',expected:{n:2},actual:{n:2},fixtures:[],calls:[{method:'GET',protocol:'http',endpoint:c.endpoints[0].endpoint,observedAt:1,response:2}]}]}));process.exitCode=${lostExit?0:7};`);
  const {normalizeAcceptance}=await import('../packages/god-workflow/acceptance.mjs');const plans={0:normalizeAcceptance({reason:'fixture',commands:[{runner:'runner.mjs',interpreter:'node',args:[],environmentFile:'env.json',scenarios:[{id:'check',requirement:'frozen',expected:{n:lostExit?2:1}}]}]},cwd)};
  const release=w.db.create('release',{deliveryId:d.id,kind:'deploy',steps:[{repoIndex:0,target,commit:'fixture',state:'verified'}],owners:[]});
  w.update(d.id,{activeAttemptId:null,stage:'release',state:'verified',workspaces:[{path:cwd}],acceptancePlans:plans});
  const a=w.acceptance.begin(release.id,[],{deferSchedule:true});w.acceptance.guard=async()=>({d:w.row(d.id),row:w.releases.row(release.id)});
  if(lostExit){
    f.store.db.exec(`CREATE TEMP TRIGGER no_success BEFORE UPDATE ON wb_attempts WHEN NEW.id='${a.id}' AND json_extract(NEW.data,'$.commandResult.code')=0 BEGIN SELECT RAISE(ABORT,'cannot save command exit'); END`);
    await w.acceptance.execute(a.id);const held=w.db.get('attempt',a.id);assert.equal(held.active,true);assert.notEqual(held.commandFailed,true);assert.equal(held.state,'unknown');await assert.rejects(w.inspect(d.id),e=>e.code==='acceptance_unknown');assert.deepEqual(rows(f,d.id),[]);return;
  }
  // Only interrupt the final state write after saveEvidence has committed.
  f.store.db.exec(`CREATE TEMP TRIGGER stop_finish BEFORE UPDATE ON wb_attempts WHEN NEW.id='${a.id}' AND json_extract(NEW.data,'$.state')='completed' BEGIN SELECT RAISE(ABORT,'interrupted after report save'); END`);
  await w.acceptance.execute(a.id);f.store.db.exec('DROP TRIGGER stop_finish');const before=w.db.get('attempt',a.id),artifact=before.evidence[0].artifactId;assert.equal(before.state,'unknown');assert.equal(before.commandResult.code,7);const original=readFileSync(before.context.reportPath,'utf8');const changed=JSON.parse(original);changed.scenarios[0].actual.n=3;writeFileSync(before.context.reportPath,JSON.stringify(changed));
  await assert.rejects(w.inspect(d.id),e=>e.code==='idempotency_conflict');writeFileSync(before.context.reportPath,original);await w.inspect(d.id);const end=w.db.get('attempt',a.id);assert.equal(end.passed,false);assert.equal(end.evidence[0].artifactId,artifact);assert.equal(w.db.get('artifact',artifact).report.commandFailed,true);assert.deepEqual(w.db.get('artifact',artifact).report.scenarios[0].expected,{n:1});assert.equal(rows(f,d.id).length,1);
});
test('ordinary permission denial receipt is not a software observation',async t=>{const f=workbenchFixture(t);enable(f);const d=await f.start();await f.finish(d.id,{status:'failed',error:{code:'permission_denied',message:'not authorized'}});assert.deepEqual(rows(f,d.id),[]);assert.equal(f.w.row(d.id).state,'blocked');});
test('room permission blocker and prose report cannot prove that a check failed',async t=>{const f=await roomFixture(t,{concurrency:2});enable(f);await f.finish(await f.start(),f.plan([f.task()]));const a=f.active().find(a=>a.roomTaskId);await f.finish(a,f.memberResult(a,{status:'blocked',blockers:['not authorized; check did not run'],documents:[{kind:'report',summary:'blocked',document:'not authorized; check did not run'}]}));assert.deepEqual(rows(f),[]);assert.equal(f.w.db.get('roomTask',a.roomTaskId).state,'blocked');});

test('supplemental verification keeps the same failed-save attempt when its process group disappears',async t=>{
  const f=workbenchFixture(t);enable(f);const agent=f.agents[0];agent.configuredModel=async()=>'fixture-model';agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/fixture/supplement'});
  agent.assertExecutionEnded=async(id,turn)=>{assert.equal(f.threads.get(id).turns.at(-1).id,turn);assert.equal(f.threads.get(id).status.type,'idle');};
  agent.cooperativeYield=async(id,turn)=>{const thread=f.threads.get(id);thread.status.type='idle';thread.turns.at(-1).status='completed';await agent.eventHandler({type:'completed',sessionId:id,runId:turn,status:'completed'});};
  const mark=join(f.dir,'supplement-fails'),argv=[process.execPath,'-e',"process.exit(require('node:fs').existsSync(process.argv[1])?7:0)",mark];
  const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,executor:'claude',reviewer:'codex',verificationCommands:[argv]});let d=await decide(f,await approval(f),true);d=await f.finish(d.id);assert.equal(d.stage,'verify');
  const source=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(source.sessionId),count=failCheckSave(f);writeFileSync(mark,'force a real nonzero exit');
  const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(count(),1);const run=f.store.runRecord(op.verificationRunId);assert.equal(run.state,'unknown');assert.notEqual(run.id,source.runId);
  const store=new Store(f.config.stateDir,f.config),g=gateway(f,store);try{g.workflow.command=f.w.command;g.runs.recover();g.workflow.recover();await g.workflow.continuity.inspect(op.id);await g.workflow.continuity.continue(op.id);assert.equal(count(),1);assert.equal(store.runRecord(run.id).state,'unknown');assert.notEqual(store.runRecord(run.id).executionEnded,true);assert.equal(g.workflow.db.get('attempt',run.attemptId).active,true);assert.equal(g.workflow.row(d.id).activeAttemptId,source.id);assert.deepEqual(rows({store},d.id),[]);}finally{g.runs.close();await g.close();store.close();}
});

for(const fault of ['missing terminal receipt','failed final seal'])test(`observed host command keeps its owner after ${fault}`,async t=>{
  const f=workbenchFixture(t);enable(f);const d=await decide(f,await approval(f),true),execute=f.w.command;let starts=0;
  if(fault==='failed final seal')f.store.db.exec(`CREATE TEMP TRIGGER no_seal BEFORE INSERT ON wb_artifacts WHEN json_extract(NEW.data,'$.stage')='host-check' BEGIN SELECT RAISE(ABORT,'seal unavailable'); END`);
  f.w.command=async(argv,opts)=>{const result=await execute(argv,{...opts,onSpawn(pid){starts++;opts.onSpawn(pid);}});if(fault==='missing terminal receipt')throw Error('no original result');return result;};
  await f.finish(d.id);assert.equal(starts,1);const original=f.w.db.all('attempt').findLast(a=>a.deliveryId===d.id&&a.stage==='verify');assert.equal(f.w.row(d.id).activeAttemptId,original.id);assert.notEqual(f.store.runRecord(original.runId).executionEnded,true);await assert.rejects(f.w.inspect(d.id),e=>e.code==='command_unknown');await assert.rejects(f.w.continue(d.id,f.w.row(d.id).revision));assert.equal(starts,1);assert.deepEqual(rows(f,d.id),[]);
});

test('disabled ordinary inspection uses the original read only, even over a failed native item',async t=>{
  const f=workbenchFixture(t),d=await decide(f,await approval(f),true),a=f.w.db.get('attempt',d.activeAttemptId),agent=f.agents[0],thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1);
  const reads=[],original=agent.read;agent.read=async(...args)=>{reads.push(args);return original(...args);};agent.executionItems=()=>assert.fail('disabled inspection read native command history');
  turn.items=[{type:'commandExecution',id:'unobserved',command:'false',cwd:a.cwd,status:'completed',exitCode:1,startedAtMs:Date.now()},{type:'agentMessage',text:JSON.stringify({summary:'blocked',document:'waiting',questions:[],verdict:'blocked'})}];turn.status='completed';thread.status.type='idle';f.w.recover();await f.w.inspect(d.id);
  assert.deepEqual(reads,[[a.sessionId,true,true]]);assert.deepEqual(rows(f,d.id),[]);assert.equal(f.w.db.get('attempt',a.id).active,false);
});
