import test from 'node:test';
import assert from 'node:assert/strict';
import {workbenchFixture} from './fixtures/workbench.mjs';

function fixture(t){
 const f=workbenchFixture(t),agent=f.agents[0],create=agent.create,start=agent.start;
 agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/controlled/workflow'});agent.configuredModel=async()=> 'fixture-model';
 agent.create=async(cwd,mode,options={})=>{const row={id:crypto.randomUUID(),cwd,model:options.model??'fixture-model',status:{type:'idle'},turns:[]};options.reserveCreated?.(row);options.validateCreated?.(row);if(mode==='inspect')f.store.markInspectThread(row.id);f.threads.set(row.id,row);f.calls.push({method:'create',id:row.id,cwd,mode});return row;};
 agent.assertExecutionEnded=async(id,turn)=>{assert.equal(f.threads.get(id)?.status.type,'idle');assert.equal(f.threads.get(id)?.turns.at(-1)?.id,turn);};
 agent.cooperativeYield=async(id,turn)=>{f.calls.push({method:'yield',id,turn});const thread=f.threads.get(id);thread.turns.at(-1).status='completed';thread.status.type='idle';await agent.eventHandler({type:'completed',sessionId:id,runId:turn,status:'completed'});};
 agent.start=async(id,input,accepted,model)=>{const turn=await start(id,input,accepted,model);if(input[0].text.startsWith('只总结'))setImmediate(async()=>{const thread=f.threads.get(id);thread.turns.at(-1).status='completed';thread.status.type='idle';await agent.eventHandler({type:'message',sessionId:id,runId:turn.id,text:'未完成原阶段；没有新授权。'});await agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:'completed'});});return turn;};
 return f;
}
test('active workflow checkpoint keeps stage, adopts atomically and sends exactly once',async t=>{
 const f=fixture(t),d=await f.start(),old=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(old.sessionId);
 assert.ok(binding);const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(op.state,'active',JSON.stringify(op));
 const current=f.w.row(d.id),a=f.w.db.get('attempt',current.activeAttemptId);
 assert.equal(current.stage,'analyze');assert.notEqual(a.id,old.id);assert.equal(a.sessionId,op.targetSessionId);assert.equal(current.stageSessions.analyze.sessionId,a.sessionId);assert.equal(f.w.db.get('attempt',old.id).state,'checkpoint');assert.equal(f.w.artifacts(d.id).filter(x=>x.stage==='analyze').length,0);
 await f.w.continuity.continue(op.id);assert.equal(f.calls.filter(x=>x.method==='yield').length,1);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===a.sessionId).length,1);assert.equal(f.store.continuityForSession(a.sessionId).logical.currentEpoch,1);
 const finished=await f.finish(d.id);assert.equal(finished.stage,'design');await f.agents[0].eventHandler({type:'completed',sessionId:old.sessionId,runId:old.turnId,status:'completed'});assert.equal(f.w.row(d.id).stage,'design');
});
test('unknown source work blocks replacement without making a stage pass',async t=>{
 const f=fixture(t),d=await f.start(),a=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(a.sessionId);f.agents[0].assertExecutionEnded=async()=>{throw Object.assign(Error('pending registered task'),{code:'execution_children_unknown'});};
 const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(op.state,'draining');assert.equal(f.w.row(d.id).activeAttemptId,a.id);assert.equal(f.w.row(d.id).stage,'analyze');assert.equal(f.calls.filter(x=>x.method==='create').length,1);
});
test('lost creation response reconciles only the recorded candidate and never creates twice',async t=>{
 const f=fixture(t),d=await f.start(),old=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(old.sessionId),create=f.agents[0].create;
 f.agents[0].create=async(...args)=>{await create(...args);throw Error('lost create response');};
 const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(op.state,'unknown');assert.ok(op.targetVerified);assert.equal(f.w.row(d.id).stageSessions.analyze.sessionId,old.sessionId);
 await f.w.continuity.continue(op.id);assert.equal(f.calls.filter(x=>x.method==='create').length,2);
 const identity=f.agents[0].discoveryIdentity,read=f.agents[0].read;let reads=0;f.agents[0].discoveryIdentity=()=>({kind:'connection',socketPath:'/changed/instance'});f.agents[0].read=async(...args)=>{reads++;return read(...args);};await assert.rejects(f.w.continuity.inspect(op.id),error=>error.code==='continuity_identity_changed');assert.equal(reads,0);f.agents[0].discoveryIdentity=identity;
 const inspected=await f.w.continuity.inspect(op.id);assert.equal(inspected.state,'bound',JSON.stringify(inspected));assert.equal(f.calls.filter(x=>x.method==='create').length,2);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===op.targetSessionId).length,0);await f.w.continuity.inspect(op.id);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===op.targetSessionId).length,0);await f.w.continuity.continue(op.id);await f.w.continuity.continue(op.id);assert.equal(f.calls.filter(x=>x.method==='start'&&x.id===op.targetSessionId).length,1);
});
test('changed adopted material quarantines an already returned identity without routing it',async t=>{
 const f=fixture(t),d=await f.start(),old=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(old.sessionId),create=f.agents[0].create;
 f.agents[0].create=async(cwd,mode,options)=>{f.w.update(d.id,{decisions:[{text:'material changed',at:1}]});return create(cwd,mode,options);};
 const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(op.state,'unknown');assert.ok(op.creationReceipt.nativeSessionId);assert.equal(f.w.row(d.id).stageSessions.analyze.sessionId,old.sessionId);assert.equal(f.store.continuityLogical(binding.logical.id).currentEpoch,0);assert.equal(f.calls.filter(x=>x.method==='start').length,2);await f.w.continuity.inspect(op.id);assert.equal(f.calls.filter(x=>x.method==='start').length,2);
});
test('legacy workflow without persisted continuity policy keeps original managed lifecycle',async t=>{
 const f=workbenchFixture(t),d=await f.start(),a=f.w.db.get('attempt',d.activeAttemptId);f.store.db.prepare("UPDATE wb_deliveries SET data=json_remove(data,'$.sessionContinuity') WHERE id=?").run(d.id);f.w.db.update('attempt',a.id,a.revision,{backend:'claude'});assert.equal(f.w.context(a.sessionId).managedExecution,undefined);
 f.w.update(d.id,{sessionContinuity:f.store.continuityPolicyFor('p')});assert.ok(f.w.context(a.sessionId).managedExecution);
});
test('host check seals retain real origin and invalidate changed inputs or forged evidence',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:crypto.randomUUID()});await f.w.idle();d=await f.finish(d.id);assert.equal(d.stage,'verify');
 const current=f.w.row(d.id),check=current.checkEvidence[0][0];assert.ok(check.executionInputs);assert.ok(check.evidenceRef);assert.equal(f.w.hostCheckCurrent(current,0,check),true);assert.equal(f.w.hostCheckCurrent(current,0,{...check,stdout:'forged pass'}),false);assert.equal(f.w.hostCheckCurrent(current,0,{...check,origin:{...check.origin,runId:'forged-run'}}),false);
 const lang=process.env.LANG;try{process.env.LANG='darwin-test-environment-change';assert.equal(f.w.hostCheckCurrent(current,0,check),false);}finally{if(lang===undefined)delete process.env.LANG;else process.env.LANG=lang;}
 assert.equal(f.w.hostCheckCurrent({...current,materialDigest:'changed-material'},0,check),false);
 d=await f.finish(d.id);assert.equal(f.w.hostCheckCurrent(f.w.row(d.id),0,check,{ended:true}),true);
 const {writeFileSync}=await import('node:fs');writeFileSync(current.workspaces[0].path+'/main.txt','changed code');assert.equal(f.w.hostCheckCurrent(f.w.row(d.id),0,check,{ended:true}),false);
});
test('workflow supplements partial host checks on their own run once and keeps stage and review roles',async t=>{
 const f=fixture(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,executor:'claude',reviewer:'codex'});let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:crypto.randomUUID()});await f.w.idle();d=await f.finish(d.id);assert.equal(d.stage,'verify');
 const source=f.w.db.get('attempt',d.activeAttemptId),original=f.w.row(d.id).checkEvidence[0][0],binding=f.store.continuityForSession(source.sessionId);assert.equal(f.w.hostCheckCurrent(f.w.row(d.id),0,original,{inherit:true}),false);let calls=0;const command=f.w.command;f.w.command=async(...args)=>{calls++;return command(...args);};
 const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(op.state,'active',JSON.stringify(op));assert.equal(calls,1);const run=f.store.runRecord(op.verificationRunId),checkAttempt=f.w.db.get('attempt',run.attemptId);assert.equal(run.purpose,'continuity-checks');assert.equal(run.backend,'local');assert.equal(run.executionEnded,true);assert.notEqual(run.id,source.runId);assert.equal(checkAttempt.parentAttemptId,source.id);assert.equal(f.w.row(d.id).stage,'verify');assert.equal(f.w.reviews.children(source.id).length,0);assert.equal(f.w.row(d.id).checkEvidence[0][0].origin.runId,run.id);
 await f.w.continuity.continue(op.id);await f.w.continuity.inspect(op.id);assert.equal(calls,1);assert.equal(f.store.continuationMaterialRecord(op.id).material.hostFacts.checks[0].qualification,'freshly_revalidated');
});
async function partialReviewFixture(t){const f=fixture(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,executor:'claude',reviewer:'codex'});let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:crypto.randomUUID()});await f.w.idle();d=await f.finish(d.id);const source=f.w.db.get('attempt',d.activeAttemptId);return {f,d,source,binding:f.store.continuityForSession(source.sessionId)};}
for(const uncertain of [false,true])test(`supplemental host failure unknown=${uncertain} retains original run and never reexecutes`,async t=>{
 const {f,d,source,binding}=await partialReviewFixture(t);let calls=0,child,exit;
 if(uncertain){const {spawn}=await import('node:child_process');child=spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{detached:true,stdio:'ignore'});exit=new Promise(resolve=>child.once('exit',resolve));t.after(()=>exit);}
 f.w.command=async(argv,options)=>{calls++;if(child)options.onSpawn(child.pid);throw Object.assign(Error('controlled missing check result'),{uncertain});};
 const op=await f.w.continuity.prepare(binding.logical.id),run=f.store.runRecord(op.verificationRunId);assert.equal(op.state,'summarizing');assert.equal(run.state,uncertain?'unknown':'failed');assert.equal(op.targetSessionId,undefined);assert.equal(f.w.row(d.id).activeAttemptId,source.id);
 f.w.recover();await f.w.continuity.continue(op.id);await f.w.continuity.inspect(op.id);assert.equal(calls,1);assert.equal(f.w.row(d.id).activeAttemptId,source.id);
 if(child){await exit;await f.w.continuity.inspect(op.id);assert.equal(f.store.runRecord(run.id).state,'interrupted');assert.equal(f.store.runRecord(run.id).executionEnded,true);assert.equal(calls,1);}
});
test('pausing queued supplemental checks cancels their exact run without advancing or submitting a new segment',async t=>{
 const {f,d,source,binding}=await partialReviewFixture(t);let calls=0;f.w.command=async()=>{calls++;throw Error('must remain queued');};f.config.maxConcurrentRuns=0;
 const pending=f.w.continuity.prepare(binding.logical.id);let op;for(let i=0;i<100;i++){op=f.store.continuations().find(x=>x.logicalId===binding.logical.id);if(op?.verificationRunId)break;await new Promise(r=>setTimeout(r,5));}assert.ok(op?.verificationRunId);assert.equal(f.store.runRecord(op.verificationRunId).state,'queued');
 await f.w.pause(d.id,f.w.row(d.id).revision);await pending;assert.equal(calls,0);assert.equal(f.store.runRecord(op.verificationRunId).state,'cancelled');assert.equal(f.store.runRecord(op.verificationRunId).executionEnded,true);assert.equal(f.w.row(d.id).stage,'verify');assert.equal(f.w.row(d.id).state,'paused');assert.equal(f.w.row(d.id).activeAttemptId,null);assert.equal(f.store.continuation(op.id).state,'cancelled');assert.equal(f.w.db.get('attempt',source.id).state,'interrupted');
});
async function queuedContinuationFixture(t,phase){
 const f=fixture(t),d=await f.start(),source=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(source.sessionId);f.config.maxConcurrentRuns=1;
 let blocker;const occupy=()=>{blocker=f.gateway.runs.create({source:'chat',backend:'local',project:'p',access:'inspect'});f.gateway.runs.schedule(blocker,async()=>{});};
 if(phase==='summary')occupy();else{const create=f.agents[0].create;f.agents[0].create=async(...args)=>{const thread=await create(...args);occupy();return thread;};}
 const scheduled=Promise.withResolvers(),schedule=f.gateway.runs.schedule.bind(f.gateway.runs);f.gateway.runs.schedule=(run,...args)=>{const job=schedule(run,...args);if(phase==='summary'?run.purpose==='continuity-summary':run.continuationId&&run.purpose!=='continuity-summary')scheduled.resolve(run);return job;};
 const pending=f.w.continuity.prepare(binding.logical.id),run=await scheduled.promise,op=f.store.continuation(run.continuationId);
 assert.equal(f.store.runRecord(run.id).state,'queued');assert.equal(f.gateway.runs.slots.has(blocker.id),true);
 return {f,d,source,binding,pending,run,op,blocker};
}
for(const phase of ['summary','target'])test(`pausing queued continuity ${phase} cancels before occupied capacity frees and never replays`,async t=>{
 const {f,d,source,binding,pending,run,op,blocker}=await queuedContinuationFixture(t,phase),paused=f.w.pause(d.id,f.w.row(d.id).revision);let timer;
 try{
  await Promise.race([paused,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('pause waited for unrelated occupied capacity')),500);})]);await pending;
  const current=f.store.continuation(op.id),record=f.store.runRecord(run.id),attempt=f.w.db.get('attempt',phase==='summary'?source.id:f.w.db.session(op.targetSessionId).attempt_id);
  assert.equal(current.state,'cancelled');assert.equal(record.state,'cancelled');assert.equal(record.executionEnded,true);assert.deepEqual(record.unsubmittedCancellation,{owner:'runs_queue',continuationId:op.id});assert.equal(record.turnId,undefined);assert.equal(attempt.active,false);assert.equal(attempt.state,'interrupted');assert.equal(attempt.submitted,phase==='summary');
  assert.equal(f.w.row(d.id).state,'paused');assert.equal(f.w.row(d.id).activeAttemptId,null);assert.equal(f.w.row(d.id).stopRequested,false);assert.equal(f.w.row(d.id).stage,'analyze');assert.equal(f.gateway.runs.slots.has(blocker.id),true);
  assert.equal(f.store.continuityLogical(binding.logical.id).currentEpoch,phase==='summary'?0:1);assert.equal(f.w.row(d.id).stageSessions.analyze.sessionId,phase==='summary'?source.sessionId:op.targetSessionId);assert.equal(f.w.db.get('attempt',source.id).state,phase==='summary'?'interrupted':'checkpoint');
  const starts=f.calls.filter(x=>x.method==='start').length;assert.equal(starts,phase==='summary'?1:2);f.gateway.runs.finish(blocker.id,'completed');await f.w.continuity.continue(op.id);await f.w.continuity.inspect(op.id);assert.equal(f.calls.filter(x=>x.method==='start').length,starts);assert.equal(f.store.continuation(op.id).state,'cancelled');
 }finally{clearTimeout(timer);for(const job of [...f.gateway.runs.queue])f.gateway.runs.cancel(job.row.id);await pending;await paused;}
});
for(const phase of ['summary','target'])test(`queued continuity ${phase} cancellation requires exact ownership and successful queue proof`,async t=>{
 const {f,d,pending,run,op,blocker}=await queuedContinuationFixture(t,phase);f.w.update(d.id,{stopRequested:true});
 const before=f.store.runRecord(run.id),cancel=(proof,runId=run.id,revision=op.revision)=>f.store.cancelQueuedWorkflowContinuation(op.id,revision,runId,proof);
 for(const proof of [undefined,()=>false,()=>true])assert.throws(()=>cancel(proof),e=>e.code==='continuity_unsubmitted_unproven');
 assert.throws(()=>cancel(()=>true,blocker.id),e=>e.code==='invalid_continuity');assert.throws(()=>cancel(()=>true,run.id,op.revision-1),e=>e.code==='stale_action');
 assert.deepEqual(f.store.runRecord(run.id),before);assert.deepEqual(f.store.continuation(op.id),op);assert.equal(f.gateway.runs.queue.some(job=>job.row.id===run.id),true);
 for(const patch of [{executionStartedAt:1},{turnId:'accepted-turn'},{nativeAcceptance:'confirmed'}]){f.store.updateRun(run.id,patch);let called=false;assert.throws(()=>cancel(()=>{called=true;return true;}),e=>e.code==='continuity_unsubmitted_unproven');assert.equal(called,false);f.store.updateRun(run.id,Object.fromEntries(Object.keys(patch).map(key=>[key,null])));}
 await f.w.pause(d.id,f.w.row(d.id).revision);await pending;assert.equal(f.store.continuation(op.id).state,'cancelled');
});
for(const phase of ['summary','target'])test(`pausing submitted continuity ${phase} with unknown acceptance never assumes missing turn or queued state is proof`,async t=>{
 const {f,d,pending,run,op,blocker}=await queuedContinuationFixture(t,phase);let submissions=0;f.agents[0].start=async()=>{submissions++;throw Error('submission response lost');};f.gateway.runs.finish(blocker.id,'completed');await pending;
 assert.equal(submissions,1);assert.equal(f.store.runRecord(run.id).state,'unknown');assert.ok(f.store.runRecord(run.id).executionStartedAt);assert.equal(f.store.runRecord(run.id).turnId,undefined);
 for(const state of ['unknown','queued']){
  f.store.updateRun(run.id,{state});const before=f.store.runRecord(run.id),operation=f.store.continuation(op.id);await f.w.pause(d.id,f.w.row(d.id).revision);assert.deepEqual(f.store.runRecord(run.id),before);assert.deepEqual(f.store.continuation(op.id),operation);assert.equal(f.w.row(d.id).stopRequested,true);assert.notEqual(f.w.row(d.id).activeAttemptId,null);
  await f.w.continuity.continue(op.id);await f.w.continuity.inspect(op.id);assert.equal(submissions,1);assert.equal(f.store.runRecord(run.id).unsubmittedCancellation,undefined);
 }
});
test('supplement inherits only a qualified host syntax check and revalidates unqualified inputs',async t=>{
 const f=fixture(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,executor:'claude',reviewer:'codex'});let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:crypto.randomUUID()});await f.w.idle();d=f.w.row(d.id);
 const {writeFileSync}=await import('node:fs'),cwd=d.workspaces[0].path;writeFileSync(cwd+'/.gitignore','syntax.mjs\n');writeFileSync(cwd+'/syntax.mjs',"import './not-present.mjs'; export const n=1;\n");const syntax=['/usr/bin/env','-i','LC_ALL=C',process.execPath,'--check',cwd+'/syntax.mjs'];f.w.update(d.id,{verificationCommands:[syntax,...d.verificationCommands]});d=await f.finish(d.id);
 const source=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(source.sessionId),prior=f.w.row(d.id).checkEvidence[0],calls=[];
 const qualified=process.platform==='darwin'&&process.arch==='arm64'&&process.version==='v26.8.2';
 if(qualified)assert.ok(prior[0].inheritanceProof);
 else{assert.ok(!prior[0].inheritanceProof);assert.equal(prior[0].inheritanceReason,'syntax_inputs_unverified');}
 assert.equal(prior[0].code,0);assert.equal(prior[1].inheritanceReason,'complete_inputs_not_declared');const command=f.w.command;f.w.command=async(argv,...args)=>{calls.push(argv);return command(argv,...args);};
 const op=await f.w.continuity.prepare(binding.logical.id);assert.equal(op.state,'active',JSON.stringify(op));assert.deepEqual(calls,qualified?[d.verificationCommands[1]]:d.verificationCommands);const after=f.w.row(d.id).checkEvidence[0];
 if(qualified)assert.equal(after[0].evidenceRef,prior[0].evidenceRef);
 else{assert.notEqual(after[0].evidenceRef,prior[0].evidenceRef);assert.ok(!after[0].inheritanceProof);assert.equal(after[0].code,0);assert.equal(after[0].inheritanceReason,'syntax_inputs_unverified');}
 assert.notEqual(after[1].evidenceRef,prior[1].evidenceRef);const refs=f.store.continuationMaterialRecord(op.id).material.hostFacts.checks;assert.deepEqual(refs.map(x=>x.qualification),[qualified?'inherited':'freshly_revalidated','freshly_revalidated']);
});
test('authorized current native cwd projection is atomic, preserves origin and fences ABA',async t=>{
 const f=fixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:crypto.randomUUID()});await f.w.idle();d=f.w.row(d.id);let a=f.w.db.get('attempt',d.activeAttemptId);a=f.w.db.update('attempt',a.id,a.revision,{executionKind:'native'});const original=a.cwd,other=f.dir+'/approved-workspace', {mkdirSync}=await import('node:fs');mkdirSync(other);f.w.update(d.id,{workspaces:[...d.workspaces,{...d.workspaces[0],path:other}]});const binding=f.store.continuityForSession(a.sessionId),beforeRun=f.store.runRecord(a.runId),{hash}=await import('../packages/god-workflow/store.mjs');
 const op=f.store.requestContinuation({id:crypto.randomUUID(),logicalId:binding.logical.id,sourceEpoch:0,sourceBoundary:a.turnId,basisDigest:hash(f.w.continuity.basis(a)),sourceAttemptId:a.id,sourceRunId:a.runId,sourceTurnId:a.turnId},binding.logical.revision);assert.equal(f.w.continuity.same(op),true);
 const move=cwd=>{const current=f.w.db.get('attempt',a.id);f.w.db.update('attempt',a.id,current.revision,{cwd});f.w.confirmSessionCwd(a.id,a.sessionId,a.turnId,cwd);};move(other);move(original);const segment=f.store.continuityForSession(a.sessionId).segment;assert.equal(segment.initialCwd,original);assert.equal(segment.cwd,original);assert.equal(segment.cwdRevision,2);assert.equal(segment.cwdHistory.length,2);assert.equal(f.w.continuity.same(op),false);assert.deepEqual(f.store.runRecord(a.runId),beforeRun);
 const logical=f.store.continuityLogical(binding.logical.id),delivery=f.w.row(d.id),attempt=f.w.db.get('attempt',a.id);f.w.confirmSessionCwd(a.id,a.sessionId,a.turnId,original);assert.deepEqual(f.store.continuityLogical(binding.logical.id),logical);assert.equal(f.w.row(d.id).revision,delivery.revision);assert.equal(f.w.db.get('attempt',a.id).revision,attempt.revision);
 assert.throws(()=>f.w.confirmSessionCwd(a.id,a.sessionId,'wrong-turn',original));assert.throws(()=>f.w.confirmSessionCwd(a.id,a.sessionId,a.turnId,'/unauthorized'));assert.throws(()=>f.store.confirmWorkflowContinuityCwd(a.sessionId,'wrong-attempt',a.turnId,original));
 assert.throws(()=>f.store.atomic(()=>{move(other);throw Error('rollback cwd');}),/rollback cwd/);assert.deepEqual(f.store.continuityForSession(a.sessionId).segment,segment);assert.equal(f.w.row(d.id).stageSessions.develop.cwd,original);assert.equal(f.w.db.get('attempt',a.id).sessionCwd,original);assert.deepEqual(f.store.continuityLogical(binding.logical.id),logical);
});
test('manual prepare cannot bypass backend availability, selected instance, model or mode',async t=>{
 const f=fixture(t),d=await f.start(),a=f.w.db.get('attempt',d.activeAttemptId),binding=f.store.continuityForSession(a.sessionId),agent=f.agents[0],identity=agent.discoveryIdentity;
 agent.available=false;await assert.rejects(f.w.continuity.prepare(binding.logical.id),e=>e.code==='continuity_identity_changed');agent.available=true;
 agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/different/instance'});await assert.rejects(f.w.continuity.prepare(binding.logical.id),e=>e.code==='continuity_identity_changed');agent.discoveryIdentity=identity;
 f.store.setSessionModel(a.sessionId,'other-model');await assert.rejects(f.w.continuity.prepare(binding.logical.id),e=>e.code==='continuity_identity_changed');f.store.setSessionModel(a.sessionId,binding.logical.model);
 f.w.db.update('attempt',a.id,a.revision,{mode:'write'});await assert.rejects(f.w.continuity.prepare(binding.logical.id),e=>e.code==='continuity_identity_changed');assert.equal(f.store.continuations().length,0);assert.equal(f.calls.filter(x=>x.method==='create').length,1);
});
