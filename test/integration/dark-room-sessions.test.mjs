import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { ClaudeAgent } from '../../src/agents/claude.ts';
import { defaultMembers } from '../../packages/god-workflow/room/team.mjs';
import { roomFixture } from '../fixtures/dark-room.mjs';

async function until(predicate) { for(let i=0;i<200;i++){const value=predicate();if(value)return value;await delay(10);}assert.fail('fixture did not reach the expected persisted state'); }
async function fixture(t) {
 const f=await roomFixture(t,{members:defaultMembers('claude')}),calls=[];let output=()=>({commands:[]});
 const queryFn=({options})=>{
  let child;const iterator=(async function*(){
   child=options.spawnClaudeCodeProcess({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],cwd:options.cwd,env:options.env});
   const session_id=options.sessionId??options.resume;calls.push({sessionId:session_id,model:options.model});
   yield {type:'system',subtype:'init',model:options.model,session_id};
   const attempt=f.active().find(a=>a.sessionId==='claude:'+session_id),value=output(attempt,calls.length);
   yield {type:'assistant',session_id,message:{content:[{type:'text',text:JSON.stringify(f.plan(value.commands,attempt))}]}};
   yield {type:'result',subtype:'success',session_id};
  })();iterator.close=()=>{if(child?.pid>1)child.kill('SIGTERM');};iterator.interrupt=async()=>iterator.close();return iterator;
 };
 const previous=f.gateway.agents.get('claude'),agent=new ClaudeAgent({config:f.config,store:f.store,env:{PATH:process.env.PATH,HOME:f.dir,CLAUDE_CONFIG_DIR:join(f.dir,'.claude')},queryFn,log(){}});
 agent.context=previous.context;agent.eventHandler=previous.eventHandler;agent.interactionHandler=previous.interactionHandler;f.gateway.agents.set('claude',agent);
 return {...f,agent,nativeCalls:calls,setOutput(fn){output=fn;}};
}

test('real Claude adapter reuses a Room coordinator session with distinct settled execution evidence per native turn',{timeout:10000},async t=>{
 const f=await fixture(t);f.setOutput((_a,n)=>({commands:n===1?[{type:'publish_document',kind:'analysis',summary:'native fixture',document:'# Native fixture complete document'}]:[]}));
 await f.start();await until(()=>f.attempts().length>=2&&!f.agent.runs.size);await f.w.idle();
 assert.equal(f.nativeCalls.length,2);
 const [first,second]=f.attempts();assert.equal(first.state,'completed');assert.equal(second.state,'completed');assert.equal(first.sessionId,second.sessionId);assert.notEqual(first.turnId,second.turnId);
 assert.equal(first.executionEvidence.turnId,first.turnId);assert.equal(second.executionEvidence.turnId,second.turnId);assert.equal(first.executionEvidence.settledStatus,'completed');assert.equal(second.executionEvidence.settledStatus,'completed');
 assert.equal((await f.agent.read(second.sessionId)).status.type,'idle');assert.ok(f.nativeCalls.every(c=>c.model==='frozen-fixture-model'));
 assert.equal(second.previousExecutionAttemptId,first.id);
 f.w.db.update('attempt',second.id,second.revision,{executionEvidence:null});
 await assert.rejects(f.agent.assertExecutionEnded(second.sessionId,second.turnId),{code:'execution_children_unknown'});
 const current=f.w.db.get('attempt',second.id);f.w.db.update('attempt',second.id,current.revision,{executionEvidence:second.executionEvidence});
 await f.agent.assertExecutionEnded(second.sessionId,second.turnId);
});

test('real Claude Room reuse does not release missing settlement or a known unfinished descendant',{timeout:10000},async t=>{
 const f=await fixture(t);await f.start();await until(()=>f.attempts()[0]?.state==='completed'&&!f.agent.runs.size);
 const first=f.attempts()[0],original=structuredClone(first.executionEvidence);
 for(const patch of [{settledStatus:undefined},{pendingTaskIds:['unfinished-child']}]){
  const row=f.w.db.get('attempt',first.id);f.w.db.update('attempt',first.id,row.revision,{executionEvidence:{...original,...patch}});f.r.update(f.id,{state:'ready',roomNeedsCoordinate:true});
  await f.w.schedule(f.id);await f.w.idle();assert.equal(f.nativeCalls.length,1);assert.equal(f.row().state,'blocked');assert.equal((await f.agent.read(first.sessionId)).status.type,'unknown');
 }
});


test('real Claude unavailable before creation remains unsent and a later unsent reuse preserves the actual preceding turn evidence',{timeout:10000},async t=>{
 const f=await fixture(t);f.agent.available=false;await f.start();
 assert.equal(f.attempts()[0].state,'failed');assert.equal(f.attempts()[0].sessionId,undefined);assert.equal(f.gateway.runs.slots.size,0);assert.equal(f.nativeCalls.length,0);
 f.agent.available=true;await f.w.continue(f.id,f.row().revision);await f.w.idle();
 await until(()=>f.nativeCalls.length===1&&!f.agent.runs.size&&f.attempts().at(-1).state==='completed');
 const first=f.attempts().at(-1),start=f.agent.start.bind(f.agent);
 f.agent.start=async()=>{throw Object.assign(Error('confirmed before native call'),{submitted:false});};f.r.update(f.id,{state:'ready',roomNeedsCoordinate:true});await f.start();
 const unsent=f.attempts().at(-1);assert.equal(unsent.state,'failed');assert.equal(unsent.submitted,false);assert.equal(unsent.turnId,undefined);assert.equal(unsent.previousExecutionAttemptId,first.id);
 f.agent.start=start;f.r.update(f.id,{state:'ready',roomNeedsCoordinate:true});await f.start();
 await until(()=>f.nativeCalls.length===2&&!f.agent.runs.size&&f.attempts().at(-1).state==='completed');
 const next=f.attempts().at(-1);assert.equal(next.sessionId,first.sessionId);assert.equal(next.previousExecutionAttemptId,first.id);assert.notEqual(next.turnId,first.turnId);assert.equal(next.executionEvidence.turnId,next.turnId);
});
