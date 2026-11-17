import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {workbenchFixture} from './fixtures/workbench.mjs';

async function reviewing(t,{continuity=false}={}){
 const f=workbenchFixture(t);f.config.maxConcurrentPerAgent=2;if(continuity)for(const agent of f.agents){agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/review-fixture/'+agent.id});agent.configuredModel=async()=>agent.id+'-fixture-model';}
 const path=join(f.config.workbench.skillRoot,'code-review');mkdirSync(path);writeFileSync(join(path,'SKILL.md'),'FULL REVIEW '+ 'x'.repeat(21000)+' END OF SKILL');
 f.config.workbench.reviewSkillPath=join(path,'SKILL.md');
 let d=await f.start();f.w.update(d.id,{workflowContractVersion:2});d=await f.finish(d.id);d=await f.finish(d.id);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'实施',requestKey:randomUUID()});await f.w.idle();
 d=await f.finish(d.id,{extra:{acceptance:{commands:[],reason:'场景需要后续补充'}}});
 return {...f,d:f.w.view(d.id)};
}
async function finishChild(f,a,result={}){
 const agent=f.gateway.agents.get(a.backend),thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1),text=JSON.stringify({summary:a.axis,document:'report '+a.axis,verdict:'pass',questions:[],...result});
 turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';
 await agent.eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text});await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});
}
test('full review skill reaches isolated Standards and Spec children; both must complete',async t=>{
 const f=await reviewing(t),parent=f.w.db.get('attempt',f.d.activeAttemptId),children=f.w.db.all('attempt').filter(a=>a.parentAttemptId===parent.id);
 assert.deepEqual(children.map(a=>a.axis),['standards','spec']);assert.equal(parent.sessionId,undefined);assert.equal(f.gateway.runs.slots.has(parent.runId),false);
 for(const a of children){const prompt=f.calls.find(c=>c.method==='start'&&c.id===a.sessionId).input[0].text;assert.match(prompt,/END OF SKILL/);assert.equal(f.store.threadMode(a.sessionId),'inspect');}
 await finishChild(f,children[0]);assert.equal(f.w.row(f.d.id).stage,'verify');
 await finishChild(f,children[1]);await f.w.idle();const d=f.w.view(f.d.id);assert.equal(d.state,'verified');assert.equal(d.phaseLabel,'发布');
 const artifact=d.artifacts.find(a=>a.stage==='verify'&&a.valid);assert.match(artifact.text,/## Standards/);assert.match(artifact.text,/## Spec/);
});
test('one axis cannot hide the other axis findings',async t=>{
 const f=await reviewing(t),children=f.w.db.all('attempt').filter(a=>a.parentAttemptId===f.d.activeAttemptId);
 assert.equal(children.length,2);await finishChild(f,children[0],{verdict:'changes',document:'bad standard'});await finishChild(f,children[1]);
 assert.equal(f.w.row(f.d.id).state,'needs_decision');assert.equal(f.w.row(f.d.id).stage,'verify');
});
test('review group recovery keeps completed axis and does not create another turn',async t=>{
 const f=await reviewing(t),children=f.w.db.all('attempt').filter(a=>a.parentAttemptId===f.d.activeAttemptId);assert.equal(children.length,2);
 await finishChild(f,children[0]);const count=f.calls.filter(c=>c.method==='start').length;
 f.w.recover();assert.equal(f.w.row(f.d.id).state,'unknown');await f.w.inspect(f.d.id);assert.equal(f.calls.filter(c=>c.method==='start').length,count);
 await finishChild(f,children[1]);assert.equal(f.w.row(f.d.id).state,'verified');
});
test('continuation resumes only an interrupted axis and retains the completed report',async t=>{
 const f=await reviewing(t,{continuity:true}),parentId=f.d.activeAttemptId,children=f.w.reviews.children(parentId);
 await finishChild(f,children[0]);const a=children[1],thread=f.threads.get(a.sessionId);thread.status.type='idle';thread.turns.at(-1).status='interrupted';
 await f.gateway.agents.get(a.backend).eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'interrupted'});
 let d=f.w.view(f.d.id);assert.equal(d.state,'paused');assert.equal(d.reviewResumeId,parentId);
 const count=f.calls.filter(c=>c.method==='start').length;await f.w.continue(d.id,d.revision);await f.w.idle();assert.equal(f.calls.filter(c=>c.method==='start').length,count+1);
 const next=f.w.reviews.children(parentId);assert.equal(next[0].id,children[0].id);assert.notEqual(next[1].id,children[1].id);assert.notEqual(f.store.continuityForSession(next[1].sessionId).logical.id,f.store.continuityForSession(children[1].sessionId).logical.id);await finishChild(f,next[1]);assert.equal(f.w.row(d.id).state,'verified');
});
test('recovery settles a parent slot after group persistence but before its acknowledgment',async t=>{
 const f=await reviewing(t),parent=f.w.db.get('attempt',f.d.activeAttemptId);
 f.store.updateRun(parent.runId,{state:'unknown',executionEnded:false});f.gateway.runs.slots.add(parent.runId);
 f.w.recover();assert.equal(f.store.runRecord(parent.runId).executionEnded,true);assert.equal(f.gateway.runs.slots.has(parent.runId),false);
});
test('two native review questions remain reachable when first resolves during answer',async t=>{
 const f=await reviewing(t),children=f.w.reviews.children(f.d.activeAttemptId),agent=f.gateway.agents.get(children[0].backend);
 for(const a of children)await agent.interactionHandler({id:'q-'+a.axis,kind:'question',sessionId:a.sessionId,runId:a.turnId,questions:[{id:a.axis,question:a.axis}]});
 let d=f.w.view(f.d.id);assert.equal(d.nativeQuestion.questions[0].id,'standards');
 agent.respond=async()=>agent.eventHandler({type:'requestResolved',sessionId:children[0].sessionId,runId:children[0].turnId,requestId:'q-standards'});
 await f.w.answerNative(d.id,d.revision,d.nativeQuestion.token,{standards:['answer']});d=f.w.view(d.id);assert.equal(d.nativeQuestion.questions[0].id,'spec');assert.equal(d.state,'waiting');
});
test('native resolution without answerNative promotes the other pending axis question',async t=>{
 const f=await reviewing(t),children=f.w.reviews.children(f.d.activeAttemptId),agent=f.gateway.agents.get(children[0].backend);
 for(const a of children)await agent.interactionHandler({id:'q-'+a.axis,kind:'question',sessionId:a.sessionId,runId:a.turnId,questions:[{id:a.axis,question:a.axis}]});
 await agent.eventHandler({type:'requestResolved',sessionId:children[0].sessionId,runId:children[0].turnId,requestId:'q-standards'});
 assert.equal(f.w.view(f.d.id).nativeQuestion.questions[0].id,'spec');
});
test('legacy upgrade rechecks external operation ownership after awaited source lookup',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'实施',requestKey:randomUUID()});await f.w.idle();d=await f.finish(d.id);d=await f.finish(d.id);
 let release;f.w.sourceCurrent=async()=>{release=f.w.db.create('release',{kind:'deploy',deliveryId:d.id,state:'submitting',steps:[]});};
 await assert.rejects(f.w.upgradeWorkflow(d.id,d.revision),/外部操作已变化/);assert.equal(f.w.row(d.id).workflowContractVersion,1);assert.equal(f.w.row(d.id).stage,'release');assert.equal(f.w.db.get('release',release.id).state,'submitting');
});

test('a confirmed idle review session can settle an unsubmitted creation state',async t=>{
 const f=await reviewing(t),children=f.w.reviews.children(f.d.activeAttemptId),child=children[1];
 f.w.db.update('attempt',child.id,child.revision,{state:'creating',submitted:false,turnId:null});const thread=f.threads.get(child.sessionId);thread.status.type='idle';thread.turns=[];
 await f.w.inspect(f.d.id);assert.equal(f.w.db.get('attempt',child.id).active,false);assert.equal(f.w.db.get('attempt',child.id).state,'cancelled');
});
