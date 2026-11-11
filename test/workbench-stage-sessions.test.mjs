import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {workbenchFixture} from './fixtures/workbench.mjs';

test('questions and retries keep one phase session, independent turns and ignore old events',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const first=d.attempt.sessionId,old=f.w.db.get('attempt',d.activeAttemptId);
 d=await f.finish(d.id,{questions:[{id:'q',text:'范围',options:['A']}]});
 await f.w.decide(d.id,{expectedRevision:d.revision,note:'A',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 assert.equal(d.attempt.sessionId,first);assert.equal(f.calls.filter(c=>c.method==='create').length,1);
 assert.notEqual(f.w.db.get('attempt',d.activeAttemptId).turnId,old.turnId);assert.equal(d.sessions.length,1);
 await f.agents[0].eventHandler({type:'message',sessionId:first,runId:old.turnId,text:'obsolete'});
 assert.equal(f.w.db.get('attempt',d.activeAttemptId).output,'');
 d=await f.finish(d.id,{verdict:'blocked'});f.w.recover();d=f.w.view(d.id);
 // Analysis blocked verdict is a decision; a note continues the same stage.
 await f.w.decide(d.id,{expectedRevision:d.revision,note:'继续核对',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 assert.equal(d.attempt.sessionId,first);
 d=await f.finish(d.id);assert.equal(d.stage,'design');assert.notEqual(d.attempt.sessionId,first);
});

test('missing or busy original phase session never creates a replacement',async t=>{
 for(const failure of ['missing','busy'])await t.test(failure,async t=>{
  const f=workbenchFixture(t);let d=await f.start();const id=d.attempt.sessionId;
  d=await f.finish(d.id,{questions:[{id:'q',text:'范围',options:['A']}]});
  if(failure==='missing')f.agents[0].resume=async()=>{throw Error('原会话缺失');};else f.threads.get(id).status.type='active';
  await f.w.decide(d.id,{expectedRevision:d.revision,note:'A',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
  assert.equal(d.state,'blocked');assert.equal(f.calls.filter(c=>c.method==='create').length,1);assert.equal(d.activeAttemptId,null);
 });
});

test('legacy history selects latest phase session once and persists ownership over recovery',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const id=d.attempt.sessionId;
 d=await f.finish(d.id,{questions:[{id:'q',text:'范围',options:['A']}]});
 f.w.update(d.id,{stageSessions:null});f.w.recover();
 await f.w.decide(d.id,{expectedRevision:f.w.row(d.id).revision,note:'A',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 assert.equal(d.attempt.sessionId,id);assert.equal(f.w.row(d.id).stageSessions.analyze.sessionId,id);
 assert.equal(f.w.db.session(id).attempt_id,d.activeAttemptId);
 const count=f.calls.length;f.w.recover();d=f.w.view(d.id);
 await assert.rejects(f.w.continue(d.id,d.revision),/尚未核实/);assert.equal(f.calls.length,count);
});

test('multiple repositories use one stage session with the current authorized query root',async t=>{
 const f=workbenchFixture(t);
 // A second existing repository under the allowed project directory.
 const {mkdirSync,writeFileSync}=await import('node:fs');const {join}=await import('node:path');const {execFileSync}=await import('node:child_process');
 const second=join(f.dir,'second');mkdirSync(second);execFileSync('git',['init','-q',second]);writeFileSync(join(second,'other.txt'),'other');
 execFileSync('git',['-C',second,'add','.']);execFileSync('git',['-C',second,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','fixture']);
 f.config.projects.p=f.dir;const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,repositories:[f.repo,second]});
 let d=await f.start();const id=d.attempt.sessionId;d=await f.finish(d.id);
 assert.equal(d.stage,'analyze');assert.equal(d.repoIndex,1);assert.equal(d.attempt.sessionId,id);
 assert.equal(f.w.context(id).queryCwd,second);assert.equal(f.threads.get(id).cwd,f.repo);
 assert.match(f.calls.filter(c=>c.method==='start').at(-1).input[0].text,new RegExp(second));
 assert.equal(d.sessions.length,1);
});

test('development retries preserve primary conversation and latest-session ordering after review',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'批准开发',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);const id=d.attempt.sessionId;
 d=await f.finish(d.id);assert.equal(d.stage,'verify');d=await f.finish(d.id,{verdict:'changes'});
 await f.w.decide(d.id,{expectedRevision:d.revision,note:'按审查修正',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 assert.equal(d.stage,'develop');assert.equal(d.attempt.sessionId,id);
 d=await f.finish(d.id,{verdict:'blocked'});assert.equal(d.state,'blocked');assert.equal(d.sessions.at(-1).sessionId,id);
 await f.w.continue(d.id,d.revision);await f.w.idle();assert.equal(f.w.view(d.id).attempt.sessionId,id);
});

test('original native cwd remains authorized after integration replaces workspace and God restarts',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'开发',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 const original=d.workspaces[0];d=await f.finish(d.id,{verdict:'blocked'});
 f.w.update(d.id,{workspaces:[],workspaceHistory:[original]});
 const freshConfig={...f.config};const {Workflow}=await import('../packages/god-workflow/service.mjs');const {isAllowedCwd}=await import('../src/config.mjs');
 assert.equal(isAllowedCwd(freshConfig,original.path),false);
 const restored=new Workflow({gateway:{...f.gateway,config:freshConfig}});assert.equal(isAllowedCwd(freshConfig,original.path),true);restored.close();
});

test('explicit inspection reattaches an exact live loopx turn after gateway recovery without resubmission',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'开发',requestKey:randomUUID()});await f.w.idle();
 d=f.w.row(d.id);const a=f.w.db.get('attempt',d.activeAttemptId);f.w.db.update('attempt',a.id,a.revision,{executionKind:'loopx'});const calls=f.calls.filter(c=>c.method==='start').length;
 f.w.recover();assert.equal(f.w.row(d.id).state,'unknown');const restored=await f.w.inspect(d.id);assert.equal(restored.state,'running');assert.equal(restored.attempt.sessionId,a.sessionId);assert.equal(f.w.db.get('attempt',a.id).turnId,a.turnId);assert.equal(f.calls.filter(c=>c.method==='start').length,calls);
});
test('recovery cannot reattach a newer native turn or override a pending pause',async t=>{
 for(const changed of ['turn','pause'])await t.test(changed,async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'开发',requestKey:randomUUID()});await f.w.idle();d=f.w.row(d.id);const a=f.w.db.get('attempt',d.activeAttemptId);f.w.db.update('attempt',a.id,a.revision,{executionKind:'loopx'});f.w.recover();
 if(changed==='turn')f.threads.get(a.sessionId).turns.push({id:'different',status:'inProgress',items:[]});else f.w.update(d.id,{stopRequested:true});
 const restored=await f.w.inspect(d.id);assert.equal(restored.state,'unknown');assert.equal(f.w.db.get('attempt',a.id).state,'unknown');
 });
});
