import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runDarwinChat} from '../src/darwin-chat.mjs';
import {ContinuityStore} from '../src/darwin-continuity.mjs';
import {ChatGoalBridge,continueReadOnly} from '../src/darwin-continuity-chat.mjs';
import {runContinuityCli} from '../src/darwin-continuity-cli.mjs';

function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-cont-chat-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'root'),stateDir=join(dir,'state'),project='fixture';
  mkdirSync(root);mkdirSync(stateDir);
  writeFileSync(join(root,'file.mjs'),'export const x=1;\n');
  execFileSync('/usr/bin/git',['-C',root,'init','-q']);
  execFileSync('/usr/bin/git',['-C',root,'add','file.mjs']);
  const store=()=>new ContinuityStore({stateDir,root,project});
  async function chat(prompt,resume,{check=false,ask=false}={}) {
    let calls=0;
    const questions=[prompt,'/quit'];
    const rec=await runDarwinChat({config:{root,stateDir},options:{project,resume},signal:new AbortController().signal,
      transport:{async decide(){return JSON.stringify(++calls===1&&check?{action:'check',args:{path:'file.mjs'}}:
        {action:ask?'ask':'finish',args:{text:'This is model prose, not acceptance.'}});}},
      io:{question:async()=>questions.shift(),progress:()=>{},answer:()=>{},confirm:async()=>assert.fail('no write')}});
    return {rec,calls};
  }
  return {store,chat,dir,root,stateDir,project};
}

test('generic 着落 binds a real Darwin session, reads only exact new follow-up, and does not turn syntax evidence into generic verification',async t=>{
  const f=fixture(t), start=await f.chat('Original task');
  const bridge=new ChatGoalBridge(f.store());
  const item=bridge.bind({session:start.rec.id,goal:'Compare two implementations',acceptance:'Owner understands the tradeoffs'});
  assert.equal(item.startingTurn,start.rec.turns[0].id);
  assert.throws(()=>bridge.capture(item.id,1));
  assert.throws(()=>bridge.prepare(item.id,1,item.contract.goal),/不要重放/);
  const next=bridge.prepare(item.id,1,'The second implementation is now available.');
  assert.equal(next.session,start.rec.id);
  assert.match(next.prompt,/验收条件：Owner understands/);
  const reopened=new ChatGoalBridge(f.store());
  assert.equal(reopened.get(item.id).state,'awaiting_user_turn');
  assert.throws(()=>reopened.prepare(item.id,2,'duplicate later'),/不可发起续接/);
  const unrelated=await f.chat('An unrelated newer turn',start.rec.id);
  assert.equal(unrelated.rec.turns.length,2);
  assert.throws(()=>reopened.capture(item.id,2),/精确新回执/);
  const newTurn=await f.chat(next.prompt,start.rec.id,{check:true});
  assert.equal(newTurn.calls,2);
  const captured=reopened.capture(item.id,2);
  assert.equal(captured.steps[0].turnId,newTurn.rec.turns[2].id);
  assert.equal(captured.steps[0].artifacts[0].profile,'node-syntax/v1');
  assert.equal(captured.state,'awaiting_review');
  assert.throws(()=>reopened.capture(item.id,2));
  const accepted=reopened.accept(item.id,3,'I checked that the comparison covers both tradeoffs.');
  assert.equal(accepted.state,'accepted_by_user');
  assert.equal(accepted.ownerAcceptance.turnId,captured.steps[0].turnId);
  assert.equal(accepted.verifiedAcceptance,undefined);
});

test('blocked replies do not become accepted; abandoning unconfirmed follow-up never queues a replacement',async t=>{
  const f=fixture(t), start=await f.chat('Start');
  const bridge=new ChatGoalBridge(f.store());
  const item=bridge.bind({session:start.rec.id,goal:'Review',acceptance:'Provide relevant evidence'});
  const first=bridge.prepare(item.id,1,'Check this case');
  await f.chat(first.prompt,first.session,{ask:true});
  const captured=bridge.capture(item.id,2);
  assert.equal(captured.state,'blocked');
  assert.throws(()=>bridge.accept(item.id,3,'I approve'),/不能确认完成/);
  bridge.prepare(item.id,3,'This should unblock the review');
  const unknown=bridge.abandon(item.id,4);
  assert.equal(unknown.state,'unknown');
  assert.throws(()=>bridge.prepare(item.id,5,'Do it again'),/不可发起续接/);
  assert.equal(new ChatGoalBridge(f.store()).get(item.id).steps.length,1);
});

test('authorized CLI runs one new read-only turn on the bound real chat and leaves the result for owner review',async t=>{
  const f=fixture(t), start=await f.chat('Original request');
  const bridge=new ChatGoalBridge(f.store());
  const item=bridge.bind({session:start.rec.id,goal:'Find the implementation',acceptance:'Owner confirms the relevant file'});
  const config=join(f.dir,'config.json');
  writeFileSync(config,JSON.stringify({projects:{fixture:f.root},stateDir:f.stateDir}));
  const args=['chat-run-read-only','--project','fixture','--id',item.id,'--revision','1','--note','Check file.mjs'];
  let started=0,closed=0;
  const calls=[];
  const dependencies={emit(){},createTransport:async()=>{
    started++;
    return {async decide(input){
      calls.push(input);
      return JSON.stringify(calls.length===1?{action:'read',args:{path:'file.mjs'}}:
        {action:'finish',args:{text:'Found file.mjs.'}});
    },close(){closed++;}};
  }};
  await assert.rejects(runContinuityCli(args,config,dependencies),/--allow-provider/);
  assert.equal(started,0);
  const result=await runContinuityCli([...args,'--allow-provider'],config,dependencies);
  assert.equal(started,1);assert.equal(closed,1);
  assert.equal(result.goal.state,'awaiting_review');
  assert.equal(result.goal.session,start.rec.id);
  assert.equal(result.answer,'Found file.mjs.');
  assert.equal(calls.length,2);
  assert.match(calls[0].goal,/继续同一个目标：Find the implementation/);
  assert.equal(calls[0].history.at(-1).prompt,'Original request');
  assert.deepEqual(calls[0].capabilities,['list','search','read','check','finish','ask']);
  assert.equal(bridge.receipt(start.rec.id).lastTurn.id,result.goal.steps[0].turnId);
  assert.equal(result.goal.ownerAcceptance,undefined);
  await assert.rejects(runContinuityCli([...args,'--allow-provider'],config,dependencies),/版本已变化/);
  assert.equal(calls.length,2);
});

test('read-only driver rejects model-proposed writes and does not replay an unclaimed reservation after restart',async t=>{
  const f=fixture(t), start=await f.chat('Start');
  const bridge=new ChatGoalBridge(f.store());
  const item=bridge.bind({session:start.rec.id,goal:'Inspect implementation',acceptance:'Report what is present'});
  let calls=0;
  const result=await continueReadOnly(bridge,{id:item.id,revision:1,note:'Inspect file.mjs',transport:{async decide(){
    return JSON.stringify(++calls===1?{action:'edit',args:{path:'file.mjs',digest:'a'.repeat(64),find:'x=1',replace:'x=2'}}:
      {action:'finish',args:{text:'Tried to edit.'}});
  }}});
  assert.equal(result.goal.state,'blocked');
  assert.equal(readFileSync(join(f.root,'file.mjs'),'utf8'),'export const x=1;\n');
  const pending=bridge.prepare(item.id,result.goal.revision,'Review available evidence',{readOnly:true});
  const reopened=new ChatGoalBridge(f.store());
  await assert.rejects(continueReadOnly(reopened,{id:item.id,revision:pending.revision,note:'Replay',transport:{async decide(){assert.fail('no replay');}}}),/不可发起续接/);
  assert.equal(reopened.get(item.id).pending.mode,'read-only/v1');
});

test('explicit handoff exports the exact existing goal and captured artifact, no prompt or extra authority',async t=>{
  const f=fixture(t), start=await f.chat('ORIGINAL_PRIVATE_PROMPT');
  const bridge=new ChatGoalBridge(f.store());
  const item=bridge.bind({session:start.rec.id,goal:'Review implementation',acceptance:'Explain the actual file'});
  const config=join(f.dir,'config.json');
  writeFileSync(config,JSON.stringify({projects:{fixture:f.root,alias:f.root},stateDir:f.stateDir}));
  const handoff=(revision,project='fixture')=>runContinuityCli(['chat-handoff','--project',project,'--id',item.id,'--revision',String(revision)],config,{emit(){}});
  const pending=bridge.prepare(item.id,1,'PRIVATE_PENDING_NOTE');
  assert.equal((await handoff(2)).next,'reconcile-only');
  assert.doesNotMatch(JSON.stringify(await handoff(2)),/PRIVATE_PENDING_NOTE|ORIGINAL_PRIVATE_PROMPT/);
  await assert.rejects(()=>handoff(1),/版本已变化/);
  await assert.rejects(()=>handoff(2,'alias'),/不属于当前项目/);
  const chat=await f.chat(pending.prompt,pending.session,{check:true});
  const captured=bridge.capture(item.id,2);
  const report=await handoff(captured.revision);
  assert.equal(report.format,'darwin-goal-handoff/v1');
  assert.equal(report.goal.id,item.id);
  assert.equal(report.goal.session,start.rec.id);
  assert.deepEqual(report.lastCaptured.artifacts,captured.steps[0].artifacts);
  assert.equal(report.lastCaptured.turnId,chat.rec.turns.at(-1).id);
  assert.equal(report.next,'owner-review');
  assert.equal(report.acceptedByOwner,null);
  assert.equal(report.permissions,'none');
  assert.doesNotMatch(JSON.stringify(report),/model prose|PRIVATE_PENDING_NOTE|ORIGINAL_PRIVATE_PROMPT/);
  assert.equal(bridge.get(item.id).revision,captured.revision);
  const accepted=bridge.accept(item.id,captured.revision,'PRIVATE_ACCEPTANCE_PROSE');
  const done=await handoff(accepted.revision);
  assert.equal(done.next,'complete');
  assert.equal(done.acceptedByOwner.turnId,report.lastCaptured.turnId);
  assert.doesNotMatch(JSON.stringify(done),/PRIVATE_ACCEPTANCE_PROSE/);
});

test('handoff does not offer acceptance of a captured turn superseded in the attached session',async t=>{
  const f=fixture(t),{rec}=await f.chat('Start'),bridge=new ChatGoalBridge(f.store());
  const goal=bridge.bind({session:rec.id,goal:'Review one implementation',acceptance:'Explain the result'});
  const step=bridge.prepare(goal.id,1,'Look at the tracked fixture');
  await f.chat(step.prompt,rec.id,{check:true});
  const captured=bridge.capture(goal.id,2);
  await f.chat('UNRELATED_NEW_TASK_PROMPT',rec.id);
  const handoff=bridge.handoff(goal.id,captured.revision);
  assert.equal(handoff.next,'reconcile-only');
  assert.equal(handoff.lastCaptured.turnId,captured.steps[0].turnId);
  assert.doesNotMatch(JSON.stringify(handoff),/UNRELATED_NEW_TASK_PROMPT/);
});
