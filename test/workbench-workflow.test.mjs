import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { workbenchFixture } from './fixtures/workbench.mjs';

test('real source selection proceeds through readonly analysis/design, explicit implementation and actual verification',async t=>{
 const f=workbenchFixture(t);const listed=await f.w.listRequirements('p','需求');assert.equal(listed.items.length,1);
 let d=await f.start();assert.equal(d.stage,'analyze');assert.equal(d.state,'running');assert.equal(f.calls.find(c=>c.method==='create').mode,'inspect');
 d=await f.finish(d.id);assert.equal(d.stage,'design');d=await f.finish(d.id);assert.equal(d.state,'needs_decision');assert.equal(d.approvalReady,true);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'确认范围并开始开发',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);assert.equal(d.stage,'develop');assert.equal(d.state,'running');
 const ws=d.workspaces[0];assert.notEqual(ws.path,f.repo);writeFileSync(join(ws.path,'main.txt'),'implemented\n');assert.equal(readFileSync(join(f.repo,'main.txt'),'utf8'),'baseline\n');
 d=await f.finish(d.id);assert.equal(d.stage,'verify');assert.equal(d.state,'running');assert.equal(f.w.db.get('attempt',d.activeAttemptId).backend,'claude');assert.equal(d.checkEvidence[0][0].code,0);
 d=await f.finish(d.id);assert.equal(d.state,'verified');assert.equal(d.stage,'release');assert.equal(d.artifacts.filter(a=>a.stage==='changes').length,1);assert.equal(d.availableActions[0].id,'prepare_release');
});

test('duplicate start and repeated source selection return one delivery and one native turn',async t=>{
 const f=workbenchFixture(t),p=await f.w.prepare('p','42','story'),input={projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:'request-123'};
 const first=await f.w.start(input);await f.w.idle();const second=await f.w.start(input);const third=await f.w.start({...input,requestKey:'request-456'});await f.w.idle();
 assert.equal(first.id,second.id);assert.equal(second.id,third.id);assert.equal(f.calls.filter(c=>c.method==='start').length,1);
 assert.throws(()=>f.store.bind('dm',f.w.db.get('attempt',f.w.row(first.id).activeAttemptId).sessionId),/协作/);
});

test('a new source version blocks later writes and adoption waits for the exact prior run to end',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const changed=f.fact();changed.body='扩大范围';changed.version=2;changed.facts[0].text='扩大范围';f.setFact(changed);
 d=await f.w.refreshSource(d.id);assert.equal(d.sourceChanged,true);assert.throws(()=>f.w.adopt(d.id,d.revision,d.newSnapshotId),/原运行/);
 d=await f.finish(d.id);assert.equal(d.state,'blocked');assert.equal(d.activeAttemptId,null);
 const before=f.calls.filter(c=>c.method==='start').length;
 d=f.w.adopt(d.id,d.revision,d.newSnapshotId);await f.w.idle();assert.equal(f.calls.filter(c=>c.method==='start').length,before+1);assert.ok(f.w.artifacts(d.id).every(a=>!a.valid));
});

test('unknown submission stays owned over restart and cannot be blindly continued',async t=>{
 const f=workbenchFixture(t);f.agents[0].start=async()=>{throw Error('transport lost');};let d=await f.start();assert.equal(d.state,'unknown');assert.ok(d.activeAttemptId);
 f.w.recover();d=f.w.view(d.id);assert.equal(d.state,'unknown');await assert.rejects(f.w.continue(d.id,d.revision),/尚未核实/);assert.equal(f.w.db.ownership.get(d.sourceKey).owner_id,d.id);
});

test('questions remain in original delivery and stale decisions do not create duplicate implementation',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id,{questions:[{id:'scope',text:'范围？',options:['A','B']}]});assert.equal(d.state,'needs_decision');
 const input={expectedRevision:d.revision,note:'A',requestKey:randomUUID()};await f.w.decide(d.id,input);await f.w.idle();await assert.rejects(f.w.decide(d.id,input),/已变化/);assert.equal(f.w.row(d.id).stage,'analyze');assert.equal(f.w.row(d.id).decisions[0].text,'A');
});

test('failed host checks retain evidence and never let model verdict mark verified',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'同意开发',requestKey:randomUUID()});await f.w.idle();
 f.w.command=async()=>{throw Object.assign(Error('real check failed'),{evidence:{code:1,stdout:'failure evidence'}});};d=await f.finish(d.id);assert.equal(d.state,'blocked');assert.equal(d.stage,'verify');assert.equal(d.checkEvidence[0][0].code,1);assert.equal(d.activeAttemptId,null);
});

test('an obsolete completion and an outdated source snapshot cannot advance a delivery',async t=>{
 const f=workbenchFixture(t);const d=await f.start(),a=f.w.db.get('attempt',d.activeAttemptId),agent=f.gateway.agents.get(a.backend);
 await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:'wrong-turn',status:'completed'});assert.equal(f.w.row(d.id).activeAttemptId,a.id);
 const p=await f.w.prepare('p','42','story'),changed=f.fact();changed.body='changed';f.setFact(changed);
 await assert.rejects(f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID()}),/已变化/);
});

test('native question answers stay bound to exact run and callback cannot be reused',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const a=f.w.db.get('attempt',d.activeAttemptId),agent=f.gateway.agents.get(a.backend);
 await agent.interactionHandler({id:'q-native',kind:'question',sessionId:a.sessionId,runId:a.turnId,questions:[{id:'q',question:'确认范围'}]});d=f.w.view(d.id);assert.equal(d.state,'waiting');
 await f.w.answerNative(d.id,d.revision,d.nativeQuestion.token,{q:['保持原范围']});assert.equal(f.w.row(d.id).state,'running');await assert.rejects(f.w.answerNative(d.id,d.revision,d.nativeQuestion.token,{q:['重复']}),/已变化/);
});

test('review receipt cannot certify code changed after host verification',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'确认开发',requestKey:randomUUID()});await f.w.idle();d=await f.finish(d.id);assert.equal(d.stage,'verify');
 writeFileSync(join(d.workspaces[0].path,'main.txt'),'changed after verification\n');d=await f.finish(d.id);assert.equal(d.state,'blocked');assert.match(d.error,/审查期间代码变化/);
});

test('restart never treats a recorded live check command as an unsubmitted idle attempt',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const a=f.w.db.get('attempt',d.activeAttemptId);
 f.w.db.update('attempt',a.id,a.revision,{submitted:false,state:'queued',commandPid:process.pid,commandEnded:false});f.w.recover();d=f.w.view(d.id);assert.equal(d.state,'unknown');assert.equal(d.activeAttemptId,a.id);assert.equal(f.w.db.get('attempt',a.id).active,true);
});

test('restoring the original source account requires explicit reauthorization and never changes its owner',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);f.provider.authenticate=async()=>({host:f.source.host,account:'another'});await assert.rejects(f.w.refreshSource(d.id),/身份已变化/);d=f.w.view(d.id);assert.equal(d.availableActions[0].id,'reauthorize_source');
 f.provider.authenticate=async()=>({host:f.source.host,account:f.source.account});d=await f.w.reauthorizeSource(d.id,d.revision);assert.equal(d.state,'needs_decision');assert.equal(f.store.sourceBinding(f.source.id).authConflict,false);assert.equal(d.authGeneration,f.store.sourceBinding(f.source.id).authGeneration);assert.equal(d.id,f.w.list()[0].id);
});

test('unpublished ready phase is held with an actionable continuation after restart',async t=>{
 const f=workbenchFixture(t);const original=f.w.schedule;f.w.schedule=async()=>{};let d=await f.start();assert.equal(d.state,'ready');assert.equal(d.activeAttemptId,null);f.w.schedule=original;f.w.recover();d=f.w.view(d.id);assert.equal(d.state,'paused');assert.equal(d.availableActions[0].id,'continue');assert.equal(f.calls.filter(c=>c.method==='start').length,0);
});

test('terminal output and stage transition are atomic when persistence fails',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const update=f.w.db.update.bind(f.w.db);let injected=false;
 f.w.db.update=(kind,id,expected,patch)=>{if(!injected&&kind==='delivery'&&patch.stage==='design'){injected=true;throw Error('transition persistence failure');}return update(kind,id,expected,patch);};
 d=await f.finish(d.id);assert.equal(d.state,'blocked');assert.equal(d.activeAttemptId,null);assert.equal(d.artifacts.length,1);assert.equal(d.artifacts[0].valid,false);assert.equal(f.w.db.all('attempt')[0].active,false);
});

test('pause racing with completion preserves the finished phase and holds only the next phase',async t=>{
 const f=workbenchFixture(t);let d=await f.start();await f.w.pause(d.id,d.revision);d=await f.finish(d.id);assert.equal(d.state,'paused');assert.equal(d.stage,'design');assert.equal(f.calls.filter(c=>c.method==='start').length,1);assert.equal(d.artifacts[0].valid,true);
 await f.w.continue(d.id,d.revision);await f.w.idle();assert.deepEqual(f.w.db.all('attempt').map(a=>a.stage),['analyze','design']);
});

test('native answer acknowledgment cannot overwrite a phase completed while responding',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);const a=f.w.db.get('attempt',d.activeAttemptId),agent=f.gateway.agents.get(a.backend);
 await agent.interactionHandler({id:'question',kind:'question',sessionId:a.sessionId,runId:a.turnId,questions:[{id:'scope',question:'范围？'}]});d=f.w.view(d.id);agent.respond=async()=>{await f.finish(d.id);};await f.w.answerNative(d.id,d.revision,d.nativeQuestion.token,{scope:['保持原范围']});const after=f.w.view(d.id);assert.equal(after.state,'needs_decision');assert.equal(after.activeAttemptId,null);
});

test('recovery settles a terminal attempt whose Run acknowledgment was interrupted',async t=>{
 const f=workbenchFixture(t);let d=await f.start();const a=f.w.db.get('attempt',d.activeAttemptId),update=f.store.updateRun.bind(f.store);let crash=true;
 f.store.updateRun=(id,patch)=>{if(crash&&id===a.runId&&patch.executionEnded){crash=false;throw Error('crash before Run acknowledgment');}return update(id,patch);};
 await assert.rejects(f.finish(d.id),/crash before Run/);assert.equal(f.w.db.get('attempt',a.id).active,false);assert.equal(f.store.runRecord(a.runId).executionEnded,undefined);
 f.gateway.runs.recover();f.w.recover();assert.equal(f.store.runRecord(a.runId).executionEnded,true);assert.equal(f.gateway.runs.slots.has(a.runId),false);d=f.w.view(d.id);assert.equal(d.state,'paused');assert.equal(d.stage,'design');assert.equal(d.artifacts[0].valid,true);
});

test('manual Meegle material reaches analysis and changed PRD requires choosing an adopted version',async t=>{
 const f=workbenchFixture(t);f.source.manualOnly=true;f.gateway.workitems.configure([f.source]);
 let context={documents:[{key:'prd',name:'PRD',text:'https://example.test/v1',links:['https://example.test/v1']}],descriptions:[],schedules:[]};f.provider.requirementContext=async()=>structuredClone(context);
 const d=await f.start();assert.equal(f.w.view(d.id).requirement.requirementContext.documents[0].text,'https://example.test/v1');assert.match(JSON.stringify(f.calls.find(c=>c.method==='start').input),/https:\/\/example.test\/v1/);assert.match(JSON.stringify(f.calls.find(c=>c.method==='start').input),/不能把文档链接当成已读内容/);
 context.documents[0].text='https://example.test/v2';context.documents[0].links=['https://example.test/v2'];const changed=await f.w.refreshSource(d.id);assert.equal(changed.sourceChanged,true);assert.equal(f.w.view(d.id).requirement.requirementContext.documents[0].text,'https://example.test/v1');
});

test('unconfigured single-repository projects prepare automatically and return real session IDs with the selected Agent',async t=>{
 const f=workbenchFixture(t);f.config.projects.fresh=f.repo;f.gateway.workitems.updateSource('meegle',{config:{...f.source,project:'fresh'}});
 const p=await f.w.prepare('fresh','42','story','meegle');
 assert.deepEqual(p.repositories,[f.repo]);
});

test('per-delivery Agent choice is retained without changing project settings and sessions survive phase completion',async t=>{
 const f=workbenchFixture(t),p=await f.w.prepare('p','42','story');
 let d=await f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID(),agent:'claude'});await f.w.idle();d=f.w.view(d.id);
 assert.equal(f.w.row(d.id).executor,'claude');assert.equal(f.w.row(d.id).analyst,'claude');assert.equal(f.w.row(d.id).reviewer,'codex');assert.equal(f.w.project('p').executor,'codex');
 const a=f.w.db.get('attempt',d.activeAttemptId);assert.equal(d.attempt.sessionId,a.sessionId);assert.equal(d.attempt.backend,'claude');assert.equal(d.sessions[0].sessionId,a.sessionId);
 d=await f.finish(d.id);assert.equal(d.sessions.length,2);assert.equal(d.sessions[0].sessionId,a.sessionId);assert.notEqual(d.attempt.sessionId,a.sessionId);
});

test('invalid or unavailable Agent does not create a delivery or native session',async t=>{
 const f=workbenchFixture(t),p=await f.w.prepare('p','42','story'),input={projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID()};
 for(const agent of ['unknown',{},'pi'])await assert.rejects(f.w.start({...input,agent}));
 assert.equal(f.w.list().length,0);assert.equal(f.calls.filter(c=>c.method==='create').length,0);
});

test('repository changes preserve deployment target identity by path and reject removing a referenced repository',async t=>{
 const {mkdirSync,cpSync}=await import('node:fs');const f=workbenchFixture(t),other=join(f.dir,'other');mkdirSync(other);cpSync(f.repo,other,{recursive:true});f.config.projects.p=f.dir;
 let p=f.w.project('p');p=f.w.saveProject('p',p.revision,{...p,repositories:[f.repo,other],environments:[{id:'test-a',environment:'test',job:'a',repoIndex:0,host:'host',tenant:'tenant'}]});
 p=f.w.saveProject('p',p.revision,{...p,repositories:[other,f.repo]});assert.equal(p.environments[0].repoIndex,1);assert.equal(p.repositories[p.environments[0].repoIndex],f.repo);
 assert.throws(()=>f.w.saveProject('p',p.revision,{...p,repositories:[other]}),/已有发布目标/);assert.deepEqual(f.w.project('p').repositories,[other,f.repo]);
 p=f.w.saveProject('p',p.revision,{...p,repositories:[other],environments:[]});assert.deepEqual(p.repositories,[other]);
});

test('empty and multi-repository projects require selection and symlinks cannot widen discovery',async t=>{
 const {mkdirSync,cpSync,symlinkSync}=await import('node:fs');const {discoverRepositories}=await import('../packages/god-core/workspaces.mjs');const f=workbenchFixture(t),empty=join(f.dir,'empty'),multi=join(f.dir,'multi');mkdirSync(empty);mkdirSync(multi);f.config.projects.empty=empty;f.config.projects.multi=multi;
 assert.deepEqual(discoverRepositories(f.config,'empty').repositories,[]);await assert.rejects(f.w.prepare('empty','42','story'),/未识别/);assert.equal(f.w.project('empty').revision,-1);
 cpSync(f.repo,join(multi,'a'),{recursive:true});cpSync(f.repo,join(multi,'b'),{recursive:true});symlinkSync(f.repo,join(multi,'outside'),'dir');assert.equal(discoverRepositories(f.config,'multi').repositories.length,2);await assert.rejects(f.w.prepare('multi','42','story'),/多个仓库/);assert.equal(f.w.project('multi').revision,-1);
});

test('successful start replays its original delivery even when its Agent is now unavailable',async t=>{
 const f=workbenchFixture(t),p=await f.w.prepare('p','42','story'),input={projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:'original-start-key',agent:'claude'};
 const first=await f.w.start(input);await f.w.idle();f.gateway.agents.get('claude').available=false;
 assert.equal((await f.w.start(input)).id,first.id);assert.equal((await f.w.start({...input,requestKey:'other-start-key'})).id,first.id);assert.equal(f.calls.filter(c=>c.method==='create').length,1);
});

test('a failed initial baseline resumes only its original clean workspace and handles exact orphan evidence without overwriting',async t=>{
 for(const scenario of ['clean','dirty','orphan','different-orphan','assume-unchanged','skip-worktree','prior-session'])await t.test(scenario,async t=>{
  const {mkdirSync}=await import('node:fs');const {workspaceSnapshot}=await import('../src/workspace.mjs');const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);
  const update=f.w.db.update.bind(f.w.db);let fail=true;f.w.db.update=(kind,id,revision,patch)=>{const result=update(kind,id,revision,patch);if(fail&&kind==='delivery'&&patch.workspaces?.some(ws=>ws?.path&&!ws.baselineFile)){fail=false;throw Error('simulated baseline capture failure');}return result;};
  await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'确认设计',requestKey:randomUUID()});await f.w.idle();f.w.db.update=update;d=f.w.view(d.id);assert.equal(d.state,'blocked');const ws=d.workspaces[0],starts=f.calls.filter(c=>c.method==='start').length;assert.ok(ws.path);assert.equal(ws.baselineFile,undefined);
  if(['assume-unchanged','skip-worktree'].includes(scenario)){const {git}=await import('../packages/god-core/workspaces.mjs');git(ws.path,['update-index','--'+scenario,'main.txt']);writeFileSync(join(ws.path,'main.txt'),'hidden user work');assert.equal(git(ws.path,['status','--porcelain']),'');}
  if(scenario==='prior-session')f.w.db.create('attempt',{deliveryId:d.id,stage:'develop',repoIndex:0,sessionId:'old-session',cwd:ws.path,active:false,state:'completed'});
  if(scenario==='dirty')writeFileSync(join(ws.path,'main.txt'),'user work');
  const baselineFile=join(f.config.stateDir,'workbench-evidence',`${d.id}-0.baseline.json`);if(scenario.includes('orphan')){mkdirSync(join(f.config.stateDir,'workbench-evidence'),{recursive:true});writeFileSync(baselineFile,scenario==='orphan'?JSON.stringify(workspaceSnapshot(ws.path)):'do not replace');}
  await f.w.continue(d.id,d.revision);await f.w.idle();d=f.w.view(d.id);assert.equal(d.workspaces[0].path,ws.path);
  if(['clean','orphan'].includes(scenario)){assert.equal(d.state,'running');assert.ok(d.workspaces[0].baselineHash);assert.equal(f.calls.filter(c=>c.method==='start').length,starts+1);}
  else{assert.equal(d.state,'blocked');assert.equal(f.calls.filter(c=>c.method==='start').length,starts);if(scenario==='dirty')assert.equal(readFileSync(join(ws.path,'main.txt'),'utf8'),'user work');else if(scenario==='different-orphan')assert.equal(readFileSync(baselineFile,'utf8'),'do not replace');else if(['assume-unchanged','skip-worktree'].includes(scenario))assert.equal(readFileSync(join(ws.path,'main.txt'),'utf8'),'hidden user work');}
 });
});

test('source failure after a confirmed empty session is known unsubmitted and does not require unknown execution recovery',async t=>{
 const f=workbenchFixture(t),resume=f.agents[0].resume;f.agents[0].resume=async id=>{const ready=await resume(id);f.provider.read=async()=>{throw Object.assign(Error('Meegle workitem get 执行失败（退出码 1）。'),{code:'exit',exitCode:1});};return ready;};const d=await f.start();assert.equal(d.state,'blocked');assert.equal(d.activeAttemptId,null);assert.equal(d.availableActions[0].id,'continue');assert.equal(f.calls.filter(c=>c.method==='start').length,0);const a=f.w.db.all('attempt').at(-1);assert.ok(a.sessionId);assert.equal(a.submitted,false);assert.equal(a.active,false);
});

test('decisions are saved without waiting for slow source IO, while a failed later check still prevents a native turn',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id,{questions:[{id:'q',text:'待决事项',options:['A']}]});const starts=f.calls.filter(c=>c.method==='start').length;
 let entered,release;const reading=new Promise(r=>{entered=r;}),barrier=new Promise(r=>{release=r;});f.provider.read=async()=>{entered();await barrier;throw Error('source unavailable');};let returned=false;
 const saving=f.w.decide(d.id,{expectedRevision:d.revision,note:'明确选择 A',requestKey:randomUUID()}).then(value=>{returned=true;return value;});
 try{await reading;await Promise.resolve();assert.equal(returned,true);assert.equal(f.w.row(d.id).decisions.at(-1).text,'明确选择 A');assert.equal(f.calls.filter(c=>c.method==='start').length,starts);}finally{release();await saving;await f.w.idle();}
 assert.equal(f.w.row(d.id).state,'blocked');assert.equal(f.calls.filter(c=>c.method==='start').length,starts);assert.equal(f.w.row(d.id).decisions.at(-1).text,'明确选择 A');
});

test('reserved execution capacity displays startup steps instead of queueing',async t=>{
 const f=workbenchFixture(t);
 const gate=()=>{let enter,release;return {entered:new Promise(r=>{enter=r;}),wait:new Promise(r=>{release=r;}),enter:()=>enter(),release:()=>release()};};
 const gates=Array.from({length:6},gate),source=f.w.sourceCurrent.bind(f.w),documents=f.w.loadDocuments.bind(f.w),agent=f.agents[0],create=agent.create,resume=agent.resume,start=agent.start;let sourceCalls=0;
 const hold=async g=>{g.enter();await g.wait;};
 f.w.sourceCurrent=async(...args)=>{sourceCalls++;if(sourceCalls===2)await hold(gates[0]);if(sourceCalls===3)await hold(gates[4]);return source(...args);};
 f.w.loadDocuments=async(...args)=>{await hold(gates[1]);return documents(...args);};
 agent.create=async(...args)=>{await hold(gates[2]);return create(...args);};agent.resume=async(...args)=>{await hold(gates[3]);return resume(...args);};agent.start=async(...args)=>{await hold(gates[5]);return start(...args);};
 const prepared=await f.w.prepare('p','42','story');const d=await f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:prepared.snapshotId,mappingRevision:prepared.mappingRevision,requestKey:randomUUID()});
 try{for(const [i,label]of ['正在核对需求','正在读取需求文档','正在创建会话','正在准备会话','正在核对最新需求','正在提交执行任务'].entries()){
  await gates[i].entered;const view=f.w.view(d.id);assert.equal(view.state,'ready');assert.equal(view.queueReason,null);assert.match(view.attempt.progress,new RegExp(label));assert.equal(f.w.list().find(x=>x.id===d.id).state,'ready');assert.equal(f.w.row(d.id).state,'queued');gates[i].release();
 }}finally{for(const g of gates)g.release();await f.w.idle();}
 const running=f.w.view(d.id);assert.equal(running.state,'running');assert.equal(running.attempt.progress,null);assert.equal(running.queueReason,null);
});

test('actual capacity queue remains queueing and starts automatically when released',async t=>{
 const f=workbenchFixture(t),blocker=f.gateway.runs.create({source:'chat',project:'p',backend:'codex'});f.gateway.runs.schedule(blocker,async()=>{});
 const prepared=await f.w.prepare('p','42','story');const d=await f.w.start({projectId:'p',objectId:'42',type:'story',snapshotId:prepared.snapshotId,mappingRevision:prepared.mappingRevision,requestKey:randomUUID()});await new Promise(setImmediate);
 try{const queued=f.w.view(d.id);assert.equal(queued.state,'queued');assert.equal(queued.queueReason,'正在排队，等待其他任务结束后自动开始');assert.equal(queued.attempt.state,'queued');assert.equal(f.calls.length,0);}finally{f.gateway.runs.finish(blocker.id,'completed');await f.w.idle();}
 assert.equal(f.w.view(d.id).state,'running');
});
