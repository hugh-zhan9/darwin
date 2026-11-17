import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertNativeExecutionEnded, assertProcessGroupEnded } from '../packages/god-core/agent-execution.mjs';

const attempt = {sessionId:'parent',turnId:'turn',submitted:true};
function native() {
  return {read:async()=>({id:'parent',status:{type:'idle'},turns:[{id:'turn',status:'completed'}]}),
    executionItems:async()=>[{type:'subAgentActivity',kind:'started',agentThreadId:'child'}],
    executionReview:async()=>({thread:{id:'child',parentThreadId:'parent',status:{type:'idle'}},latestTurn:{id:'child-turn',status:'completed'},items:[]})};
}
test('native closure requires exact parent turn, ancestry and every descendant terminal', async()=>{
  await assertNativeExecutionEnded(native(),attempt);
  for(const mutate of [
    a=>{a.read=async()=>({id:'parent',status:{type:'idle'},turns:[{id:'old',status:'completed'}]});},
    a=>{a.executionReview=async()=>({thread:{id:'child',parentThreadId:'other',status:{type:'idle'}},latestTurn:{status:'completed'},items:[]});},
    a=>{a.executionReview=async()=>({thread:{id:'child',parentThreadId:'parent',status:{type:'active'}},latestTurn:{status:'inProgress'},items:[]});},
    a=>{a.executionItems=async()=>null;},
  ]) {const a=native();mutate(a);await assert.rejects(assertNativeExecutionEnded(a,attempt),{code:'execution_children_unknown'});}
});
test('no identity is safe only before submission, and parent is rechecked after descendants',async()=>{
  await assertNativeExecutionEnded(native(),{submitted:false});
  await assert.rejects(assertNativeExecutionEnded(native(),{submitted:true}),{code:'execution_children_unknown'});
  const a=native();let count=0;const read=a.read;a.read=async()=>{const row=await read();if(++count>1)row.status.type='active';return row;};
  await assert.rejects(assertNativeExecutionEnded(a,attempt),{code:'execution_children_unknown'});
});
test('process-group evidence rejects missing identities, probe failure and known unfinished tools',()=>{
  for(const evidence of [null,{turnId:'old',processGroupId:42,pendingTaskIds:[],pendingToolUseIds:[]},{turnId:'turn',processGroupId:null,pendingTaskIds:[],pendingToolUseIds:[]},{turnId:'turn',processGroupId:42,pendingTaskIds:['shell'],pendingToolUseIds:[]},{turnId:'turn',processGroupId:42,pendingTaskIds:[],pendingToolUseIds:['foreground']},{turnId:'turn',processGroupId:42,pendingTaskIds:[]}])
    assert.throws(()=>assertProcessGroupEnded(evidence,'turn',()=>{throw Object.assign(new Error(),{code:'ESRCH'});}),{code:'execution_children_unknown'});
  assert.throws(()=>assertProcessGroupEnded({turnId:'turn',processGroupId:42,pendingTaskIds:[],pendingToolUseIds:[]},'turn',()=>{throw Object.assign(new Error(),{code:'EPERM'});}),{code:'execution_children_unknown'});
  assert.doesNotThrow(()=>assertProcessGroupEnded({turnId:'turn',processGroupId:42,pendingTaskIds:[],pendingToolUseIds:[]},'turn',()=>{throw Object.assign(new Error(),{code:'ESRCH'});}));
});
test('a departed group leader is not evidence its background child ended', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'darwin-group-')),file=join(dir,'child.pid');let childPid;
  const leader=spawn(process.execPath,['-e',`const{spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e',${JSON.stringify('setInterval(()=>{},1000) // '+dir)}],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(file)},String(c.pid));c.unref();`],{detached:true,stdio:'ignore'});
  const killChild=()=>{if(Number.isSafeInteger(childPid)&&childPid>1)try{if(execFileSync('ps',['-p',String(childPid),'-o','command='],{encoding:'utf8'}).includes(dir))process.kill(childPid,'SIGKILL');}catch{}};
  t.after(()=>{killChild();rmSync(dir,{recursive:true,force:true});});
  await once(leader,'exit');assert(existsSync(file));childPid=Number(readFileSync(file,'utf8'));
  const evidence={turnId:'turn',processGroupId:leader.pid,pendingTaskIds:[],pendingToolUseIds:[]};
  assert.throws(()=>assertProcessGroupEnded(evidence,'turn'),{code:'execution_children_unknown'});
  assert(Number.isSafeInteger(childPid)&&childPid>1);killChild();
  for(let i=0;i<100;i++){try{assertProcessGroupEnded(evidence,'turn');childPid=null;return;}catch{}await delay(20);}
  assert.fail('fixture group did not end');
});

test('continuation enumerates older native registrations and brackets complete history with current-parent identity',async t=>{
 const {CodexAgent}=await import('../src/agents/codex.mjs'),{EventEmitter}=await import('node:events');const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-segment-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 let childEnded=false,parentChanged=false,reads=0,oldItems=[{type:'subAgentActivity',kind:'started',agentThreadId:'older-child'}];const rpc=new EventEmitter();rpc.closed=false;
 rpc.request=async(method,p)=>{
  if(method==='thread/read')return {thread:{id:'parent',cwd:dir,source:'appServer',status:{type:parentChanged&&++reads>1?'active':'idle'}}};
  if(method==='thread/turns/list'){if(p.sortDirection==='desc')return{data:[{id:'latest',status:'completed'}]};return p.cursor?{data:[{id:'latest',status:'completed'}]}:{data:[{id:'earlier',status:'completed'}],nextCursor:'later-page'};}
  if(method==='thread/items/list')return {data:p.turnId==='earlier'?oldItems.map(item=>({item})):[]};throw Error(method);
 };
 const agent=new CodexAgent({rpc,config:{projects:{p:dir}},log:()=>{}});agent.executionReview=async(parent,id)=>({thread:{id,parentThreadId:parent,status:{type:childEnded?'idle':'active'}},latestTurn:{id:'child-turn',status:childEnded?'completed':'inProgress'},items:[]});
 await assert.rejects(agent.assertSegmentExecutionEnded('parent','latest'),{code:'execution_children_unknown'});childEnded=true;await agent.assertSegmentExecutionEnded('parent','latest');
 oldItems=[{type:'commandExecution',status:'inProgress'}];await assert.rejects(agent.assertSegmentExecutionEnded('parent','latest'),{code:'execution_children_unknown'});
 oldItems=[];parentChanged=true;reads=0;await assert.rejects(agent.assertSegmentExecutionEnded('parent','latest'),{code:'execution_children_unknown'});
});

test('segment closure sees registered MCP and dynamic tools in descendants without changing review receipt projection',async t=>{
 const {CodexAgent}=await import('../src/agents/codex.mjs'),{EventEmitter}=await import('node:events');const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-child-tools-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 let type='mcpToolCall',status='inProgress';const rpc=new EventEmitter();rpc.closed=false;rpc.request=async(method,p)=>{
  if(method==='thread/read')return {thread:p.threadId==='parent'?{id:'parent',cwd:dir,source:'appServer',status:{type:'idle'}}:{id:'child',parentThreadId:'parent',cwd:dir,source:{subAgent:{thread_spawn:{parent_thread_id:'parent'}}},status:{type:'idle'}}};
  if(method==='thread/turns/list')return {data:[{id:p.threadId==='parent'?'latest':'child-turn',status:'completed'}]};
  if(method==='thread/items/list')return {data:[{item:p.threadId==='parent'?{type:'subAgentActivity',kind:'started',agentThreadId:'child'}:{type,status}}]};throw Error(method);
 };
 const agent=new CodexAgent({rpc,config:{projects:{p:dir}},log:()=>{}});
 for(type of ['mcpToolCall','dynamicToolCall']){assert.deepEqual((await agent.executionReview('parent','child')).items,[]);await assert.rejects(agent.assertSegmentExecutionEnded('parent','latest'),{code:'execution_children_unknown'});}
 status='completed';await agent.assertSegmentExecutionEnded('parent','latest');assert.deepEqual((await agent.executionReview('parent','child')).items,[]);
});
