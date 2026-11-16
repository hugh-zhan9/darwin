import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {defaultMembers} from '../packages/god-workflow/room/team.mjs';
import {writeFixture} from './fixtures/dark-room-write.mjs';

import {reviewing,review,verified,coordinateInput} from './fixtures/dark-room-review.mjs';

test('room runs real host checks and independent frozen same-backend review sessions before release',async t=>{
 const f=await reviewing(t);await verified(f);const reviews=f.attempts().filter(a=>a.purpose==='review');
 assert.equal(reviews.length,2);assert.equal(new Set(reviews.map(a=>a.sessionId)).size,2);assert.ok(reviews.every(a=>a.mode==='inspect'&&a.memberId==='reviewer'));
 for(const a of reviews){const prompt=f.calls.find(c=>c.method==='start'&&c.id===a.sessionId).input[0].text;assert.match(prompt,/END FULL SKILL/);assert.doesNotMatch(prompt,/Independent standards conclusion/);}
 const write=f.attempts().find(a=>a.mode==='write'),run=f.store.runRecord(write.runId);
 const reviewPrompt=f.calls.find(c=>c.method==='start'&&c.id===reviews[0].sessionId).input[0].text;
 assert.ok(reviewPrompt.includes('"runId":"'+run.id+'"'));assert.ok(reviewPrompt.includes('"createdAt":'+run.startedAt));assert.ok(reviewPrompt.includes('"executionStartedAt":'+run.executionStartedAt));assert.ok(reviewPrompt.includes('"endedAt":'+run.endedAt));assert.ok(!reviewPrompt.includes('"target":'));
 assert.match(f.row().checkEvidence[0][0].stdout,/actual host check/);assert.equal(f.row().checkEvidence[0][0].cwd,f.row().workspaces[0].path);
 assert.ok(f.r.stages.assert(f.row(),'verify'));assert.throws(()=>f.w.row(f.id),/旧操作/);assert.equal(f.row().executor,undefined);assert.equal(f.row().execution,undefined);
});
for(const concurrency of [1,2])test(`review evidence uses actual slot admission with ${concurrency} concurrent slots`,async t=>{
 const f=await writeFixture(t,{concurrency,setup(f){const path=join(f.config.workbench.skillRoot,'code-review');mkdirSync(path);writeFileSync(join(path,'SKILL.md'),'Complete review fixture');}});
 let now=1000;f.gateway.runs.now=()=>now;
 const waiters=[],nativeStart=f.agents[0].start,ready=key=>f.active().find(a=>(a.roomTaskId??a.purpose)===key&&a.turnId);
 f.agents[0].start=async(...args)=>{const result=await nativeStart(...args);for(const waiter of waiters)if(ready(waiter.key))waiter.resolve(ready(waiter.key));return result;};
 const started=key=>ready(key)?Promise.resolve(ready(key)):new Promise(resolve=>waiters.push({key,resolve}));
 const finishTurn=async(a,value)=>{const thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1),text=JSON.stringify(value),agent=f.gateway.agents.get(a.backend);turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';await agent.eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text});await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});};
 let coordinator=f.active().find(a=>a.purpose==='coordinate');await finishTurn(coordinator,f.plan([f.writeTask('serial-one'),f.writeTask('serial-two',{memberId:'developer-two'})]));
 const first=await started('serial-one'),second=concurrency===2?await started('serial-two'):f.active().find(a=>a.roomTaskId==='serial-two');
 assert.equal(f.store.runRecord(second.runId).state,concurrency===1?'queued':'running');
 if(concurrency===1)assert.equal(f.store.runRecord(second.runId).executionStartedAt,undefined);
 const finish=async a=>{a=f.w.db.get('attempt',a.id);writeFileSync(join(a.cwd,a.roomTaskId+'.txt'),a.roomTaskId);await finishTurn(a,{...f.writeResult(a),acceptance:{commands:[],reason:'timing fixture'}});};
 now=1100;await finish(first);await started('serial-two');now=1200;await finish(second);await f.w.idle();
 now=1300;f.gateway.runs.finish(first.runId,'completed');
 coordinator=f.active().find(a=>a.purpose==='coordinate');while(coordinateInput(f).candidates.length<2){await f.finish(coordinator,f.plan([]));coordinator=f.active().find(a=>a.purpose==='coordinate');}
 await f.finish(coordinator,f.plan([{type:'request_integration',candidateIds:coordinateInput(f).candidates.map(c=>c.id),expectedIntegrationBasis:coordinateInput(f).integrationBasis}]));
 coordinator=f.active().find(a=>a.purpose==='coordinate');await f.finish(coordinator,f.plan([{type:'propose_stage_done',stage:'develop',artifactIds:[],evidenceIds:[]}]));
 coordinator=f.active().find(a=>a.purpose==='coordinate');await finishTurn(coordinator,f.plan([{type:'request_review',reviewerId:'reviewer',expectedIntegrationBasis:coordinateInput(f).integrationBasis,repoIndices:[0]}]));
 for(const task of f.r.tasks(f.id).filter(t=>t.kind==='review')){const a=await started(task.id);await finishTurn(a,{summary:a.axis,document:'Independent '+a.axis,verdict:'pass',questions:[]});}await f.w.idle();
 const reviewer=f.attempts().find(a=>a.purpose==='review'),text=f.calls.find(c=>c.method==='start'&&c.id===reviewer.sessionId).input[0].text;
 const marker='：'+JSON.stringify({supplements:[]}).slice(0,-1);const start=text.indexOf(marker);assert.ok(start>=0,'frozen review evidence payload');
 const evidence=JSON.parse(text.slice(start+1).split('\n冻结审核成员 ')[0]).executionEvidence;
 const a=evidence.find(e=>e.attemptId===first.id),b=evidence.find(e=>e.attemptId===second.id);
 assert.equal(a.createdAt,1000);assert.equal(b.createdAt,1000);assert.equal(a.executionStartedAt,1000);assert.equal(b.executionStartedAt,concurrency===1?1100:1000);
 assert.equal(a.executionEndedAt,1100);assert.equal(b.executionEndedAt,1200);assert.equal(a.endedAt,1300);assert.equal(Math.max(a.executionStartedAt,b.executionStartedAt)<Math.min(a.executionEndedAt,b.executionEndedAt),concurrency===2);
 assert.match(text,/实际获准执行槽位/);assert.match(text,/创建时间.*不能.*并行/);
});

test('historical room execution timestamps remain explicitly unknown in frozen review evidence',async t=>{
 const f=await reviewing(t),write=f.attempts().find(a=>a.mode==='write');f.store.updateRun(write.runId,{executionStartedAt:null,executionEndedAt:null});await review(f);
 const a=f.attempts().find(a=>a.purpose==='review'),text=f.calls.find(c=>c.method==='start'&&c.id===a.sessionId).input[0].text;
 const start=text.indexOf('：'+JSON.stringify({supplements:[]}).slice(0,-1)),row=JSON.parse(text.slice(start+1).split('\n冻结审核成员 ')[0]).executionEvidence.find(e=>e.attemptId===write.id);
 assert.equal(row.executionStartedAt,null);assert.equal(row.executionEndedAt,null);assert.ok(Number.isFinite(row.createdAt));assert.match(text,/执行时间缺失.*不能推断重叠/);
});

test('self-review and coordinator stage certificates cannot bypass actual evidence',async t=>{
 const f=await reviewing(t),a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([{type:'request_review',reviewerId:'developer',expectedIntegrationBasis:f.r.integrations.basis(f.row()),repoIndices:[0]}]));
 assert.equal(f.attempts().filter(a=>a.purpose==='review').length,0);assert.match(f.row().error,/自审|审核成员/);
 assert.throws(()=>f.r.stages.assert({...f.row(),roomReceipts:{verify:'invented'}},'verify'),/回执/);
 const next=f.active().find(a=>a.purpose==='coordinate');await f.finish(next,f.plan([{type:'propose_stage_done',stage:'verify',artifactIds:[],evidenceIds:[]}]));assert.equal(f.row().stage,'verify');
});
test('changes remain blocking until independent fresh review confirms evidence',async t=>{
 const f=await reviewing(t);const round=await review(f,{verdict:'changes'});assert.equal(f.w.db.get('roomTask','write-one').state,'blocked');
 assert.throws(()=>f.w.releases.assertCode({...f.row(),stage:'release',state:'verified'}),/回执|未采用|未核实/);
 const old=f.attempts().filter(a=>a.purpose==='review').map(a=>a.sessionId);await verified(f);assert.notEqual(f.row().roomReviewRoundId,round.id);
 assert.ok(f.attempts().filter(a=>a.purpose==='review'&&!old.includes(a.sessionId)).length===2);
});
test('workspace edits and tampered check records invalidate already issued room receipt',async t=>{
 const f=await reviewing(t);await verified(f);const d=f.row();f.r.update(f.id,{checkEvidence:{0:[]}});assert.throws(()=>f.w.releases.assertCode(f.row()),/检查/);f.r.update(f.id,{checkEvidence:d.checkEvidence});
 writeFileSync(join(d.workspaces[0].path,'feature.txt'),'unexpected edit');assert.throws(()=>f.w.releases.assertCode(f.row()),/快照/);
});

test('review findings repair original developer task and require new actual checks and both review axes',async t=>{
 const f=await reviewing(t),session=f.attempts().find(a=>a.mode==='write').sessionId;await review(f,{verdict:'changes'});
 const input=coordinateInput(f),failure=input.taskFailures.find(t=>t.taskId==='write-one');assert.equal(failure.retryable,true,JSON.stringify(failure));
 let a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([{type:'request_retry',taskId:failure.taskId,failureEvidenceIds:failure.failureEvidenceIds,reason:'根据独立证据修复',repairInstructions:'修复实际实现'}]));
 a=f.active().find(a=>a.mode==='write');assert.ok(a,f.row().error);assert.equal(a.sessionId,session);writeFileSync(join(a.cwd,'feature.txt'),'corrected implementation\n');await f.finish(a,{...f.writeResult(a),acceptance:{commands:[],reason:'isolated fixture'}});
 a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([f.request([f.candidates().at(-1).id])]));a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([{type:'propose_stage_done',stage:'develop',artifactIds:[],evidenceIds:[]}]));await verified(f);
 assert.equal(f.attempts().filter(a=>a.purpose==='checks').length,2);assert.equal(f.attempts().filter(a=>a.purpose==='review').length,4);
});
test('frozen review cannot accept a changed workspace or missing native execution end',async t=>{
 const f=await reviewing(t);let a=f.active().find(a=>a.purpose==='coordinate'),input=coordinateInput(f);await f.finish(a,f.plan([{type:'request_review',reviewerId:'reviewer',expectedIntegrationBasis:input.integrationBasis,repoIndices:[0]}]));
 a=f.active().find(a=>a.purpose==='review');const ended=f.agents[0].assertExecutionEnded;f.agents[0].assertExecutionEnded=async()=>{throw Error('native descendants unknown');};await f.finish(a,{summary:'fake complete',document:'pass',verdict:'pass',questions:[]});assert.equal(f.w.db.get('attempt',a.id).state,'unknown');assert.ok(f.gateway.runs.slots.has(a.runId));f.agents[0].assertExecutionEnded=ended;
 writeFileSync(join(f.row().workspaces[0].path,'feature.txt'),'changed after frozen review');await f.w.inspect(f.id);assert.notEqual(f.row().stage,'release');assert.equal(f.w.db.get('attempt',a.id).state,'failed');
});

test('review repair: release-stage saved question is processed without changing verified owner state',async t=>{
 const f=await reviewing(t);await verified(f);const receipt=f.row().roomReceipts.verify;
 f.r.inputs.post(f.id,{requestKey:'release-question',expectedRevision:f.row().revision,text:'当前检查结果是什么？'});await f.w.idle();
 let a=f.active().find(a=>a.purpose==='coordinate');assert.ok(a,'release message needs original coordinator');assert.equal(f.row().state,'verified');assert.equal(f.row().activeAttemptId,null);
 const input=coordinateInput(f),message=input.messages.find(m=>m.requestKey==='release-question');assert.ok(message);await f.finish(a,f.plan([{type:'resolve_message',messageId:message.id,classification:'question',reason:'只读问题',affectedTaskIds:[]}]));a=f.active().find(a=>a.purpose==='question');assert.ok(a);await f.finish(a,'实际检查通过，尚未部署。');
 while((a=f.active().find(a=>a.purpose==='coordinate')))await f.finish(a,f.plan([]));
 assert.equal(f.row().state,'verified');assert.equal(f.row().roomReceipts.verify,receipt);f.w.releases.assertCode(f.row());
});
test('review repair: known-unsent reviewer outage settles round and permits original configured reviewer recovery',async t=>{
 const members=defaultMembers();members.find(m=>m.profile==='reviewer').backend='claude';const f=await reviewing(t,{members});f.agents[1].available=false;
 const a=f.active().find(a=>a.purpose==='coordinate'),input=coordinateInput(f);await f.finish(a,f.plan([{type:'request_review',reviewerId:'reviewer',expectedIntegrationBasis:input.integrationBasis,repoIndices:[0]}]));
 const round=f.w.db.get('artifact',f.row().roomReviewRoundId);assert.equal(round.state,'completed');assert.equal(f.r.repairs.groups(f.row()).length,0);assert.ok(f.attempts().filter(a=>a.purpose==='review').every(a=>!a.active&&f.store.runRecord(a.runId).executionEnded));
 f.agents[1].available=true;let waiting;while((waiting=f.active().find(a=>a.purpose==='coordinate')))await f.finish(waiting,f.plan([]));assert.equal(f.r.recovery.unsettled(f.id),false,JSON.stringify(f.active()));await f.w.continue(f.id,f.row().revision);await f.w.idle();await verified(f);assert.equal(f.row().state,'verified');
});
test('review repair: ordinary input after successful host command does not blame or charge developer',async t=>{
 let sends=0;const f=await reviewing(t,{checked:false,setup(f){const command=f.w.command;f.w.command=async(argv,options)=>{const result=await command(argv,options);if(!sends++){f.r.inputs.post(f.id,{requestKey:'during-host-check',expectedRevision:f.row().revision,text:'进度如何？'});}return result;};}});
 assert.equal(f.w.db.get('roomTask','write-one').state,'accepted');assert.equal(f.r.repairs.groups(f.row()).length,0);
 let a=f.active().find(a=>a.purpose==='coordinate'),input=coordinateInput(f),message=input.messages.find(m=>m.requestKey==='during-host-check');await f.finish(a,f.plan([{type:'resolve_message',messageId:message.id,classification:'question',reason:'只读进度',affectedTaskIds:[]}]));a=f.active().find(a=>a.purpose==='question');await f.finish(a,'正在核对实际检查。');
 while((a=f.active().find(a=>a.purpose==='coordinate'))&&f.w.db.get('attempt',f.row().roomCheckAttemptId)?.state!=='completed')await f.finish(a,f.plan([]));
 assert.equal(f.w.db.get('roomTask','write-one').state,'accepted');assert.equal(f.r.repairs.groups(f.row()).length,0);assert.equal(f.w.db.get('attempt',f.row().roomCheckAttemptId)?.state,'completed');
});
