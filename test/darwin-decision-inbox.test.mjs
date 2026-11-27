import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDarwinRecords} from '../src/darwin-records.mjs';
import {ContinuityStore} from '../src/darwin-continuity.mjs';
import {runDarwinRecordsCli} from '../src/darwin-records-cli.mjs';

const bin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
function fixture(t){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'darwin-inbox-')));
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const root=join(parent,'repo'),stateDir=join(parent,'state'),config=join(parent,'config.json');
  mkdirSync(root);mkdirSync(stateDir,{mode:0o700});
  execFileSync('/usr/bin/git',['-C',root,'init','-q']);
  writeFileSync(config,JSON.stringify({projects:{demo:root,other:root},stateDir}),{mode:0o600});
  const now=Date.now(),scope={project:'demo',root,stateDir}, clock=()=>now;
  const records=openDarwinRecords(scope), store=new ContinuityStore({...scope,clock});
  return {config,root,stateDir,records,store,scope,clock,now};
}

test('empty real CLI inbox is read-only and pending objections preserve exact ids without exposing text',t=>{
  const f=fixture(t);
  const run=(project='demo')=>JSON.parse(execFileSync(process.execPath,[bin,'agent','records','--project',project,
    '--config',f.config,'inbox'],{encoding:'utf8'}));
  assert.deepEqual(run().counts,{waitingForOwner:0,review:0,inProgress:0,reconciliation:0});
  assert.deepEqual(readdirSync(f.stateDir),[]);
  const row=f.records.add('objection',{decisionId:randomUUID(),proposedAction:'private data',risk:'do not copy',
    whatWouldChange:'evidence',evidence:{source:'private path',finding:'private result'}});
  const inbox=run();
  assert.equal(inbox.counts.waitingForOwner,1);
  assert.deepEqual(inbox.waitingForOwner,[{source:'objection',id:row.id,revision:1,state:'pending',
    reason:'decision-not-recorded',inspect:'records show',decisionId:row.data.decisionId}]);
  assert.doesNotMatch(JSON.stringify(inbox),/private data|private path|do not copy/);
  assert.deepEqual(run('other').waitingForOwner,[]);
  f.records.resolveObjection(row.id,1,{decisionId:row.data.decisionId,disposition:'decline',reason:'done'});
  assert.deepEqual(run().waitingForOwner,[]);
});

test('correlates exact waiting/captured sessions, never reclassifies live or unconfirmed work as owner consent',async t=>{
  const f=fixture(t), s=f.store;
  const unexpired=s.previewSchedule({phrase:'1 小时后',goal:'private reminder',path:'sample.mjs'});
  const expired=s.previewSchedule({phrase:'2 小时后',goal:'private expired',path:'sample.mjs'});
  const running=s.createGoal({goal:'running goal',path:'sample.mjs'});s.claim(running.id,1);
  const unknown=s.createGoal({goal:'unknown goal',path:'sample.mjs'}), claimed=s.claim(unknown.id,1);
  s.markUnknown(unknown.id,claimed.revision,claimed.attempt.id);
  const rapport=f.records.add('rapport',{topic:'private topic',preference:'do not spill',appliesWhen:'matches',doesNotApplyWhen:'exception',source:'user'});
  const heads=new Map(), rows={};
  s.write((state,at)=>{
    state.schedules[expired.id].confirmBefore=f.now;
    state.chatGoals={};
    function row(key,stateName,response,pending,steps=[]){
      const id=randomUUID(),session=randomUUID();
      const row={id,session,scope:s.scope,revision:3,updatedAt:at,state:stateName,pending,steps};
      state.chatGoals[id]=row;rows[key]=row;
      if(response)heads.set(session,{id:session,...response});
    }
    const prior=randomUUID(), review=randomUUID();
    row('owner','awaiting_user_turn',{state:'ready',lastTurn:{id:prior}}, {priorTurn:prior,prompt:'private prompt'});
    row('worker','awaiting_user_turn',{state:'running',writerPresent:true},{priorTurn:prior,mode:'read-only/v1'});
    row('runningUnknown','awaiting_user_turn',{state:'ready',lastTurn:{id:prior}},{priorTurn:prior,mode:'read-only/v1'});
    row('missing','awaiting_user_turn',null,{priorTurn:prior});
    row('review','awaiting_review',{state:'ready',lastTurn:{id:review,state:'answered'}},undefined,[{turnId:review}]);
    row('superseded','awaiting_review',{state:'ready',lastTurn:{id:prior,state:'answered'}},undefined,[{turnId:review}]);
    row('unknown','unknown',null);
    state.repairGoals={};
    for(const status of ['draft','written','applying']){
      const id=randomUUID(), item={id,scope:s.scope,state:status,revision:2,updatedAt:at,attempt:{id:randomUUID()}};
      state.repairGoals[id]=item;rows[status]=item;
    }
    return true;
  });
  const filename=join(f.stateDir,'darwin-continuity-v1','state.json'), snapshot=readFileSync(filename);
  const inbox=await runDarwinRecordsCli(['inbox','--project','demo'],{
    loadConfig:()=>f.scope,clock:f.clock,inspectSession:(_,__,id)=>heads.get(id),output(){},
  });
  const pick=list=>list.map(x=>x.id).sort();
  assert.deepEqual(pick(inbox.waitingForOwner),[unexpired.id,rows.owner.id,rows.draft.id].sort());
  assert.deepEqual(pick(inbox.review),[rapport.id,rows.review.id,rows.written.id].sort());
  assert.deepEqual(pick(inbox.inProgress),[running.id,rows.worker.id].sort());
  assert.deepEqual(pick(inbox.reconciliation),[unknown.id,rows.runningUnknown.id,rows.missing.id,rows.superseded.id,rows.applying.id,rows.unknown.id].sort());
  assert.equal(inbox.review.find(r=>r.id===rows.review.id).sessionId,rows.review.session);
  assert.equal(inbox.reconciliation.find(r=>r.id===unknown.id).attemptId,claimed.attempt.id);
  assert.doesNotMatch(JSON.stringify(inbox),/private reminder|private prompt|private topic|do not spill/);
  assert.deepEqual(readFileSync(filename),snapshot);
});

test('task index stays anchored to the durable task when work is claimed, without sharing goal details', t=>{
  const f=fixture(t);
  const run=(project='demo')=>JSON.parse(execFileSync(process.execPath,[bin,'agent','records','--project',project,
    '--config',f.config,'tasks'],{encoding:'utf8'}));
  assert.deepEqual(run(),{project:'demo',count:0,tasks:[],truncated:false});
  assert.deepEqual(readdirSync(f.stateDir),[]);
  const task=f.store.createGoal({goal:'private task text',path:'sample.mjs'});
  assert.equal(run().tasks[0].taskId,task.id);
  const claim=f.store.claim(task.id,1);
  const view=run();
  assert.equal(view.count,1);
  assert.equal(view.tasks[0].taskId,task.id);
  assert.equal(view.tasks[0].attemptId,claim.attempt.id);
  assert.equal(view.tasks[0].state,'running');
  assert.doesNotMatch(JSON.stringify(view),/private task text|sample\.mjs/);
  assert.equal(run('other').count,0);
});
