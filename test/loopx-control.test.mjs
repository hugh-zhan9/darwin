import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,realpathSync,rmSync,mkdirSync} from 'node:fs';
import {CodexAgent} from '../src/agents/codex.mjs';
import {parse,main} from '../bin/darwin.mjs';
import {executionControl} from '../packages/god-core/client.mjs';
import {WorkbenchServer} from '../packages/god-core/http.mjs';
import {workbenchFixture} from './fixtures/workbench.mjs';
const D='01950000-0000-7000-8000-000000000001', A='01950000-0000-7000-8000-000000000002', C='01950000-0000-7000-8000-000000000003';
function agent(t,handler){const cwd=realpathSync(mkdtempSync('/tmp/god-control-native-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));mkdirSync(cwd+'/integration');mkdirSync(cwd+'/other');const rpc=new EventEmitter();rpc.request=(method,args)=>handler(method,args,cwd);return new CodexAgent({rpc,config:{projects:{p:cwd,integration:cwd+'/integration',other:cwd+'/other'}},flux:{close(){}}});}
const parent=cwd=>({id:D,cwd,source:'appServer'});
const child=cwd=>({id:A,cwd,parentThreadId:D,source:{subAgent:{thread_spawn:{parent_thread_id:D}}},createdAt:123});
test('CLI strict execution parameters',()=>{assert.deepEqual(parse(['execution','checkpoint','--delivery',D,'--attempt',A]),{command:'execution',operation:'checkpoint',deliveryId:D,attemptId:A});assert.equal(parse(['execution','complete','--attempt',A,'--delivery',D,'--checkpoint',C]).checkpointId,C);for(const flags of [[],['checkpoint'],['bad','--delivery',D,'--attempt',A],['checkpoint','--delivery',D,'--attempt',A,'--checkpoint',C],['complete','--delivery',D,'--attempt',A],['checkpoint','--delivery',D,'--attempt',A,'--attempt',A],['checkpoint','--delivery','../x','--attempt',A],['checkpoint','--delivery',D,'--attempt',A,'--unknown',C]])assert.throws(()=>parse(['execution',...flags]));});
test('native evidence reads ascending complete pages, filters images, retains command facts',async t=>{const calls=[];const a=agent(t,(m,p,cwd)=>{calls.push([m,p]);if(m==='thread/read')return{thread:parent(cwd)};return p.cursor?{data:[{item:{id:'c',type:'commandExecution',exitCode:0,command:'node test',cwd}}]}:{data:[{item:{type:'userMessage',content:[{type:'image',url:'data:ignored'}]}}],nextCursor:'second'};});const items=await a.executionItems(D,'turn');assert.equal(items.length,1);assert.equal(items[0].exitCode,0);assert.equal(calls[1][1].sortDirection,'asc');assert.equal(calls[1][1].limit,1);assert.equal(a.capabilities.loopxExec,true);});
test('review reads all child turns and rejects parent/cwd impersonation',async t=>{let bad;const a=agent(t,(m,p,cwd)=>{if(m==='thread/read')return {thread:p.threadId===D?parent(cwd):{...child(cwd),...(bad??{})}};if(m==='thread/turns/list')return p.cursor?{data:[{id:'t2',status:'completed',startedAtMs:2}]}:{data:[{id:'t1',status:'completed',startedAtMs:1}],nextCursor:'next'};return {data:[{item:{id:p.turnId,type:p.turnId==='t1'?'fileChange':'agentMessage',text:'report'}}]};});const r=await a.executionReview(D,A);assert.equal(r.firstTurn.id,'t1');assert.equal(r.turn.id,'t2');assert.deepEqual(r.items.map(x=>x.type),['fileChange','agentMessage']);for(const patch of [{parentThreadId:'other'},{source:'appServer'},{cwd:'/'}]){bad=patch;await assert.rejects(a.executionReview(D,A),/归属或目录/);}});
test('native evidence rejects looping cursor, malformed items and over-budget output',async t=>{let mode='loop';const a=agent(t,(m,p,cwd)=>m==='thread/read'?{thread:parent(cwd)}:mode==='loop'?{data:[],nextCursor:'same'}:mode==='bad'?{data:[{}]}:{data:[{item:{type:'agentMessage',text:'x'.repeat(16*1024*1024)}}]});await assert.rejects(a.executionItems(D,'t'),/游标/);mode='bad';await assert.rejects(a.executionItems(D,'t'),/项目无效/);mode='large';await assert.rejects(a.executionItems(D,'t'),/预算/);});
test('native main read still rejects subagents',async t=>{const a=agent(t,(m,p,cwd)=>({thread:child(cwd)}));await assert.rejects(a.executionItems(A,'t'),/主会话/);});
async function server(t){const f=workbenchFixture(t),s=new WorkbenchServer({gateway:f.gateway,assets:f.config.stateDir});await s.start();t.after(()=>s.close());return{...f,s};}
test('execution local client pairs once, routes only bound IDs and prints only result',async t=>{const f=await server(t),calls=[];f.w.execution={checkpoint:(id,b)=>{calls.push([id,b]);return{checkpointId:C};},complete:async(id,b)=>{calls.push([id,b]);return{receiptId:C};}};assert.deepEqual(await executionControl(f.config.stateDir,{operation:'checkpoint',deliveryId:D,attemptId:A}),{checkpointId:C});assert.deepEqual(calls[0],[D,{attemptId:A}]);const logs=[],old=console.log;try{console.log=x=>logs.push(x);await main(['execution','complete','--delivery',D,'--attempt',A,'--checkpoint',C],{config:()=>f.config});}finally{console.log=old;}assert.deepEqual(logs,[JSON.stringify({receiptId:C})]);assert.equal(f.s.tickets.size,0);assert.doesNotMatch(logs.join(''),/csrf|cookie|ticket|bootstrap/i);});
test('execution routes preserve session Origin CSRF and reject arbitrary fields',async t=>{const f=await server(t);let calls=0;f.w.execution={checkpoint:()=>{calls++;return{};}};const endpoint=f.s.origin+`/api/deliveries/${D}/execution/checkpoint`,body=JSON.stringify({attemptId:A});assert.equal((await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body})).status,401);const ticket=await (await fetch(f.s.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+f.s.bootstrap}})).json();const pair=await fetch(f.s.origin+'/api/pair',{method:'POST',headers:{Origin:f.s.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket:new URL(ticket.url).hash.slice(8)})}),csrf=(await pair.json()).csrf,cookie=pair.headers.get('set-cookie').split(';')[0];const headers={Origin:f.s.origin,Cookie:cookie,'X-God-Csrf':csrf,'Content-Type':'application/json'};for(const change of [{'X-God-Csrf':'bad'},{Origin:'https://evil.example'}])assert.equal((await fetch(endpoint,{method:'POST',headers:{...headers,...change},body})).status,403);assert.equal((await fetch(endpoint,{method:'POST',headers,body:JSON.stringify({attemptId:A,command:['evil']})})).status,400);assert.equal(calls,0);assert.equal((await fetch(endpoint,{method:'POST',headers,body})).status,200);assert.equal(calls,1);});

test('execution body failure is unconfirmed without replay; JSON rejection keeps its diagnostic',async t=>{
 const f=await server(t),nativeFetch=globalThis.fetch;let calls=0,broken=true;
 t.after(()=>{globalThis.fetch=nativeFetch;});
 globalThis.fetch=async(url,options)=>{
  if(String(url).includes('/execution/')){calls++;return{ok:!broken,status:409,json:async()=>{if(broken)throw new DOMException('secret body failure','AbortError');return{error:{code:'receipt_stale',message:'检查点已变化。'}};}};}
  return nativeFetch(url,options);
 };
 await assert.rejects(executionControl(f.config.stateDir,{operation:'checkpoint',deliveryId:D,attemptId:A}),/结果未确认.*未自动重发/);
 assert.equal(calls,1);broken=false;
 globalThis.fetch=async(url,options)=>String(url).includes('/execution/')?(calls++,{ok:false,status:409,json:async()=>({error:{code:'receipt_stale',message:'检查点已变化。'}})}):nativeFetch(url,options);
 await assert.rejects(executionControl(f.config.stateDir,{operation:'checkpoint',deliveryId:D,attemptId:A}),error=>error.code==='receipt_stale'&&error.message==='检查点已变化。');assert.equal(calls,2);
});
test('descendant evidence validates each actual dual-parent link without resuming children',async t=>{
 let forged=false;const calls=[];
 const a=agent(t,(m,p,cwd)=>{calls.push(m);if(m==='thread/read'){if(p.threadId===D)return{thread:parent(cwd)};if(p.threadId===A)return{thread:child(cwd)};return{thread:{...child(cwd),id:C,parentThreadId:A,source:{subAgent:{thread_spawn:{parent_thread_id:forged?D:A}}}}};}if(m==='thread/turns/list')return{data:[{id:'t',status:'completed'}]};return{data:[{item:{type:'agentMessage',text:'done'}}]};});
 const r=await a.executionReview(D,C,[A]);assert.equal(r.thread.id,C);assert.equal(r.turn.status,'completed');assert(calls.every(m=>['thread/read','thread/turns/list','thread/items/list'].includes(m)));
 forged=true;await assert.rejects(a.executionReview(D,C,[A]),/归属或目录/);
 await assert.rejects(a.executionReview(D,C),/归属或目录/);
 await assert.rejects(a.read(A,false),/主会话/);
});
test('descendant evidence rejects cycles, invalid chains and excessive ancestors before reading children',async t=>{
 const a=agent(t,(m,p,cwd)=>({thread:parent(cwd)}));
 for(const ancestors of [[D],[C],[A,A],[''],Array.from({length:17},(_,i)=>'child-'+i),'claimed-chain'])await assert.rejects(a.executionReview(D,C,ancestors),/祖先链/);
 await assert.rejects(a.executionReview(D,C,[A]),/归属或目录/);
});


test('loopx start moves the same native session to its authorized execution cwd before confirming binding',async t=>{
 const calls=[],accepted=[];let started=false;const a=agent(t,(m,p,cwd)=>{calls.push([m,p]);if(m==='thread/read')return{thread:{...parent(started?cwd+'/integration':cwd),status:{type:started?'active':'idle'}}};if(m==='turn/start'){started=true;return{turn:{id:'turn',status:'inProgress'}};}throw Error(m);});
 const cwd=a.config.projects.p;a.context=()=>({mode:'write',active:true,sessionCwd:cwd,executionCwd:cwd+'/integration'});
 await a.start(D,[{type:'text',text:'continue'}],(...args)=>accepted.push(args));
 assert.equal(calls.find(([m])=>m==='turn/start')[1].cwd,cwd+'/integration');assert.equal(calls.find(([m])=>m==='turn/start')[1].threadId,D);
 assert.deepEqual(accepted,[['turn','input-accepted'],['turn','cwd-confirmed']]);assert.equal(calls.filter(([m])=>m==='thread/start').length,0);
});
test('loopx cwd drift, inactive authorization and readonly mode prevent any turn submission',async t=>{
 for(const failure of ['drift','inactive','readonly','changed'])await t.test(failure,async t=>{
  let submitted=false,changed=false;const a=agent(t,(m,p,cwd)=>{if(m==='turn/start'){submitted=true;return{turn:{id:'t'}};}changed=true;return{thread:{...parent(failure==='drift'?cwd+'/other':cwd),status:{type:'idle'}}};});const cwd=a.config.projects.p;
  a.context=()=>({mode:failure==='readonly'?'inspect':'write',active:failure!=='inactive',sessionCwd:cwd,executionCwd:failure==='changed'&&changed?cwd+'/other':cwd+'/integration'});
  await assert.rejects(a.start(D,[]),error=>error.submitted===false);assert.equal(submitted,false);
 });
});
test('native acceptance survives unconfirmed cwd without emitting cwd confirmation or resubmitting',async t=>{
 const phases=[];let starts=0;const a=agent(t,(m,p,cwd)=>m==='turn/start'?(starts++,{turn:{id:'accepted'}}):{thread:{...parent(cwd),status:{type:'idle'}}});const cwd=a.config.projects.p;
 a.context=()=>({mode:'write',active:true,sessionCwd:cwd,executionCwd:cwd+'/integration'});
 await assert.rejects(a.start(D,[],(id,phase)=>phases.push([id,phase])),/目录/);assert.equal(starts,1);assert.deepEqual(phases,[['accepted','input-accepted']]);
});


test('loopx can reuse a systemError thread only after observing its latest failed turn',async t=>{
 for(const status of ['failed','inProgress','completed'])await t.test(status,async t=>{
  let starts=0;const a=agent(t,(m,p,cwd)=>{if(m==='thread/read')return{thread:{...parent(cwd),status:{type:starts?'active':'systemError'}}};if(m==='thread/turns/list')return{data:[{id:'previous',status}]};if(m==='turn/start'){starts++;return{turn:{id:'retry'}};}throw Error(m);});const cwd=a.config.projects.p;a.context=()=>({mode:'write',active:true,sessionCwd:cwd,executionCwd:cwd});
  if(status==='failed')await a.start(D,[]);else await assert.rejects(a.start(D,[]),error=>error.submitted===false);
  assert.equal(starts,status==='failed'?1:0);
 });
});

test('task tool registration is explicit and carries no platform routing arguments',async t=>{
 const calls=[];const a=agent(t,(m,p,cwd)=>{calls.push([m,p]);return{thread:{...parent(cwd),status:{type:'idle'}}};});
 await a.create(a.config.projects.p,'write',{taskExecution:true});
 const tool=calls[0][1].dynamicTools[0];assert.equal(tool.name,'prepare_review');assert.deepEqual(tool.inputSchema.properties,{});assert.equal(tool.inputSchema.additionalProperties,false);
 calls.length=0;await a.create(a.config.projects.p,'write');assert.equal(calls[0][1].dynamicTools,undefined);
});
test('task tool checks current write session and turn and does not expose internal errors',async t=>{
 const a=agent(t,()=>{}),responses=[];a.rpc.respond=(id,value)=>responses.push(value);let calls=0;
 const valid={active:true,mode:'write',acceptsRun:id=>id==='current',prepareReview:()=>{calls++;return{codeSnapshots:['code'],requiredChecks:[],acceptancePlanDigest:'digest'};}};
 for(const [context,args,turn,pass] of [[valid,{},'current',true],[valid,{deliveryId:'forged'},'current',false],[valid,{},'old',false],[{...valid,mode:'inspect'}, {},'current',false],[{...valid,prepareReview:undefined},{},'current',false],[{...valid,prepareReview:()=>{throw Error('God private/path/receipt');}},{},'current',false]]){
  a.context=()=>context;await a.handleRequest({id:'call',method:'item/tool/call',params:{threadId:D,turnId:turn,tool:'prepare_review',arguments:args}});
  assert.equal(responses.at(-1).success,pass);assert.doesNotMatch(JSON.stringify(responses.at(-1)),/God|private|deliveryId|receiptId|checkpointId/);
 }
 assert.equal(calls,1);
 a.context=()=>({...valid,active:false});const count=responses.length;await a.handleRequest({id:'ignored',method:'item/tool/call',params:{threadId:D,turnId:'current',tool:'prepare_review',arguments:{}}});assert.equal(responses.length,count);
});
