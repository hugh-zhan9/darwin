import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runDarwinChat} from '../src/darwin-chat.mjs';
import {ContinuityStore} from '../src/darwin-continuity.mjs';
import {ChatGoalBridge} from '../src/darwin-continuity-chat.mjs';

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
  return {store,chat};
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
