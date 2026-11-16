import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { integrationConfig, resolveIntegrations } from '../packages/god-core/integrations.mjs';
import { methodMaterial, methodFields, assertMethodCurrent, methodReview } from '../packages/god-workflow/methods.mjs';
import { supportsNativeExecution } from '../packages/god-core/agent-execution.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { reviewing,verified } from './fixtures/dark-room-review.mjs';
const integrations={schema:'darwin-integrations/v1',flux:{enabled:false},loopx:{enabled:false,skillRoot:'/uninstalled/loopx',reviewSkillPath:'/uninstalled/review'}};
test('bundled full materials avoid all external reads and do not fabricate native capability',()=>{
 const d=resolveIntegrations(integrationConfig({integrations}),{deliveryRules:'project rule'}),read=fs.readFileSync;let calls=0;
 fs.readFileSync=()=>{calls++;throw Error('external read');};syncBuiltinESMExports();
 try {for(const stage of ['analyze','design','develop','verify']){const m=methodMaterial(d,stage,{native:stage==='develop'});assert.equal(m.id,'builtin/v1');assert.match(m.text,/project rule/);assert.match(m.text,/权限/);assert.equal(m.digest.length,64);}assert.equal(calls,0);}finally{fs.readFileSync=read;syncBuiltinESMExports();}
 assert.equal(supportsNativeExecution(d,{capabilities:{loopxExec:true}}),false);
 assert.equal(supportsNativeExecution(d,{capabilities:{nativeExecutionEvidence:true}}),false);
 assert.equal(supportsNativeExecution(d,{capabilities:{nativeExecutionEvidence:true},read(){},executionItems(){},executionReview(){}}),true);
});
test('external methods read complete text, reject oversized or missing files and queued drift',t=>{
 const f=workbenchFixture(t),config={...f.config,integrations:{...integrations,loopx:{enabled:true,skillRoot:f.config.workbench.skillRoot,reviewSkillPath:join(f.config.workbench.skillRoot,'code-review/SKILL.md'),rules:'plugin rule'}}},d=resolveIntegrations(integrationConfig(config),{}),path=join(f.config.workbench.skillRoot,'clarify/SKILL.md');
 fs.writeFileSync(path,'BEGIN '+'x'.repeat(25000)+' END');const fields=methodFields(d,'analyze'),m=methodMaterial(d,'analyze');assert.match(m.text,/ END/);assert.match(m.text,/plugin rule/);
 fs.writeFileSync(path,'changed');assert.throws(()=>assertMethodCurrent(d,{...fields,stage:'analyze'}),/已变化/);
 fs.writeFileSync(path,'x'.repeat(256*1024+1));assert.throws(()=>methodMaterial(d,'analyze'),/预算/);
 fs.rmSync(path);assert.throws(()=>methodMaterial(d,'analyze'),/无法完整读取/);assert.throws(()=>methodReview(d),/无法完整读取/);
});
test('builtin ordinary analysis/design/development keep method fields and original stage sessions',async t=>{
 const f=workbenchFixture(t);f.config.maxConcurrentPerAgent=2;f.w.integrationDefaults=integrationConfig({integrations});const p=await f.w.prepare('p','42','story');let d=await f.startModern({...p,objectId:'42',type:'story',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 assert.equal(d.state,'running',d.error);let a=f.w.db.get('attempt',d.activeAttemptId);assert.equal(a.methodId,'builtin/v1');assert.equal(a.executionKind,undefined);
 const session=a.sessionId;d=await f.finish(d.id,{status:'interrupted'});await f.w.continue(d.id,d.revision);await f.w.idle();d=f.w.view(d.id);assert.equal(f.w.db.get('attempt',d.activeAttemptId).sessionId,session);
 while(!d.approvalReady)d=await f.finish(d.id);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'批准',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);assert.equal(d.state,'running',d.error);a=f.w.db.get('attempt',d.activeAttemptId);assert.equal(a.stage,'develop');assert.equal(a.executionKind,undefined);assert.equal(a.methodId,'builtin/v1');
 assert.ok(f.calls.filter(c=>c.method==='start').every(c=>!c.input[0].text.includes('/uninstalled/')));
 d=await f.finish(d.id,{extra:{acceptance:{commands:[],reason:'No real target in controlled fixture'}}});
 const parent=f.w.db.get('attempt',d.activeAttemptId);assert.ok(parent.reviewGroup,d.error);
 for(let i=0;i<2;i++){const child=f.w.reviews.children(parent.id).find(a=>a.active&&a.turnId),agent=f.gateway.agents.get(child.backend),thread=f.threads.get(child.sessionId),turn=thread.turns.at(-1),text=JSON.stringify({summary:child.axis,document:'Independent '+child.axis,verdict:'pass',questions:[]});turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';await agent.eventHandler({type:'message',sessionId:child.sessionId,runId:child.turnId,text});await agent.eventHandler({type:'completed',sessionId:child.sessionId,runId:child.turnId,status:'completed'});await f.w.idle();}
 assert.equal(f.w.row(d.id).state,'verified');assert.equal(f.w.reviews.children(parent.id).length,2);assert.ok(f.w.row(d.id).checkEvidence[0].length);

});
test('builtin room keeps real checks and independent two-axis review without external methods',async t=>{
 const f=await reviewing(t,{integrations});await verified(f);
 const reviews=f.attempts().filter(a=>a.purpose==='review');assert.equal(reviews.length,2);assert.equal(new Set(reviews.map(a=>a.sessionId)).size,2);assert.ok(f.attempts().filter(a=>a.backend!=='local').every(a=>a.methodId==='builtin/v1'));
 for(const a of reviews){const text=f.calls.find(c=>c.method==='start'&&c.id===a.sessionId).input[0].text;assert.match(text,/完整差异|全部差异/);assert.doesNotMatch(text,/END FULL SKILL|plan2exec|另建控制器/);}
 assert.match(f.row().checkEvidence[0][0].stdout,/actual host check/);
});

test('queued stage persists material digest and refuses changed external text before creating a native session',async t=>{
 const f=workbenchFixture(t);f.w.integrationDefaults=integrationConfig({...f.config,integrations:{schema:'darwin-integrations/v1',loopx:{enabled:true,skillRoot:f.config.workbench.skillRoot}}});
 let work;f.gateway.runs.schedule=(_run,fn)=>{work=fn;return {done:Promise.resolve()};};
 const p=await f.w.prepare('p','42','story'),d=await f.startModern({...p,objectId:'42',type:'story',requestKey:randomUUID()});await f.w.idle();
 const a=f.w.db.get('attempt',f.w.row(d.id).activeAttemptId);assert.equal(a.methodId,'loopx/v1');assert.equal(a.methodDigest.length,64);
 fs.writeFileSync(join(f.config.workbench.skillRoot,'clarify/SKILL.md'),'material changed after queue');
 await assert.rejects(work(),e=>e.code==='integration_dependency_changed');assert.equal(f.calls.length,0);assert.equal(f.w.db.get('attempt',a.id).submitted,false);
});

for (const afterFirst of [false,true,'aggregate']) test(`review material drift after submission rejects certification (${afterFirst==='aggregate'?'before aggregate':afterFirst?'between axes':'before both axes'})`,async t=>{
 const f=workbenchFixture(t);f.config.maxConcurrentPerAgent=2;
 const reviewPath=join(f.config.workbench.skillRoot,'code-review/SKILL.md');fs.mkdirSync(join(reviewPath,'..'),{recursive:true});fs.writeFileSync(reviewPath,'original review');
 f.w.integrationDefaults=integrationConfig({...f.config,integrations:{schema:'darwin-integrations/v1',loopx:{enabled:true,reviewSkillPath:reviewPath}}});
 const p=await f.w.prepare('p','42','story');let d=await f.startModern({...p,objectId:'42',type:'story',requestKey:randomUUID()});await f.w.idle();
 while(!d.approvalReady)d=await f.finish(d.id);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:randomUUID()});await f.w.idle();
 d=await f.finish(d.id,{extra:{acceptance:{commands:[],reason:'controlled fixture'}}});const parent=f.w.db.get('attempt',d.activeAttemptId);assert.ok(parent.reviewGroup);
 const children=f.w.reviews.children(parent.id);assert.equal(children.length,2);assert.ok(children.every(a=>a.turnId));
 const aggregate=f.w.reviews.aggregate.bind(f.w.reviews);if(afterFirst==='aggregate')f.w.reviews.aggregate=async()=>{};
 for(let i=0;i<2;i++){
  if(afterFirst!=='aggregate'&&i===(afterFirst?1:0))fs.writeFileSync(reviewPath,'changed review');
  const child=children[i],agent=f.gateway.agents.get(child.backend),thread=f.threads.get(child.sessionId),turn=thread.turns.at(-1),text=JSON.stringify({summary:child.axis,document:'independent report',verdict:'pass',questions:[]});
  turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';
  await agent.eventHandler({type:'message',sessionId:child.sessionId,runId:child.turnId,text});await agent.eventHandler({type:'completed',sessionId:child.sessionId,runId:child.turnId,status:'completed'});await f.w.idle();
 }
 if(afterFirst==='aggregate'){fs.writeFileSync(reviewPath,'changed before aggregation');await aggregate(parent.id);}
 assert.notEqual(f.w.row(d.id).state,'verified');
 for(const child of children){const current=f.w.db.get('attempt',child.id);assert.equal(current.sessionId,child.sessionId);assert.equal(current.turnId,child.turnId);assert.equal(current.active,false);assert.equal(f.store.runRecord(current.runId).executionEnded,true);}
});
