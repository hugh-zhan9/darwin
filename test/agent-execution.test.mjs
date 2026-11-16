import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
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
