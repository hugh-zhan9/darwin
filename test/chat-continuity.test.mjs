import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {Gateway} from '../src/gateway.mjs';
import {Store} from '../src/store.mjs';
const pause=()=>new Promise(r=>setImmediate(r));
async function fixture(t,{mode='write',integrations}={}){
 const dir=realpathSync(mkdtempSync('/tmp/darwin-chat-continuity-')),config={projects:{p:dir},ownerOpenId:'owner',...(integrations?{integrations}:{})},store=new Store(dir,config),calls=[],sessions=new Map();let seq=0;
 const agent={id:'codex',label:'fixture',available:true,capabilities:{steer:true,readOnly:true},discoveryIdentity:()=>({kind:'connection',socketPath:'/fixture/one'}),configuredModel:async()=>'same-model',async create(cwd,mode,{validateCreated,model}={}){const session={id:'session-'+(++seq),cwd,model:model??'same-model',status:{type:'idle'},turns:[]};validateCreated?.(session);if(mode==='read')agent.markRead(session.id);const policy=agent.toolPolicy?.(cwd,mode);if(policy)agent.saveToolPolicy?.(session.id,policy);sessions.set(session.id,session);calls.push({type:'create',id:session.id,model});return structuredClone(session);},async read(id){return structuredClone(sessions.get(id));},async assertExecutionEnded(id,turnId){const s=sessions.get(id);assert.equal(s.status.type,'idle');assert.equal(s.turns.at(-1).id,turnId);},async start(id,input,accepted,model){const s=sessions.get(id),turn={id:'turn-'+(++seq),status:'inProgress',items:[]};s.turns.push(turn);s.status.type='active';calls.push({type:'start',id,input,model});accepted(turn.id);setImmediate(()=>{turn.items=[{type:'agentMessage',text:'Goal: fixture. Done: original finite task. Remaining: none. No external operation.'}];turn.status='completed';s.status.type='idle';void agent.eventHandler({type:'message',sessionId:id,runId:turn.id,text:turn.items[0].text}).then(()=>agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:'completed'}));});return {...turn};},async steer(id,turnId,input){calls.push({type:'steer',id,turnId,input});const s=sessions.get(id);s.status.type='idle';s.turns.find(t=>t.id===turnId).status='completed';},forget:()=>{},unsubscribe:async()=>{},close:async()=>{}};
 const messenger={send:async()=>{},card:async()=>{},progress:async()=>{},finish:async()=>{},acknowledge:async()=>{}};
 const g=new Gateway({config,store,agents:[agent],messenger,log:()=>{}});t.after(async()=>{await pause();await pause();await g.idle();g.runs.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const session=await agent.create(dir,mode);store.bind('owner',session.id);g.continuity.created(session,'owner');await g.continuity.enable(session,'owner');
 return {g,store,agent,session,calls,sessions,dir};
}
test('chat owner idle path summarizes original segment, atomically adopts same model and sends no synthetic task',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial task');await pause();await pause();
 const binding=f.store.continuityForSession(f.session.id);const op=await f.g.continuity.prepare(binding.logical.id);
 assert.equal(op.state,'bound',JSON.stringify(op));const current=f.store.continuityForSession(op.targetSessionId);assert.equal(current.logical.currentEpoch,1);assert.equal(f.store.binding('owner'),op.targetSessionId);assert.equal(current.logical.model,'same-model');assert.equal(f.calls.filter(c=>c.type==='create').length,2);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===f.session.id).length,2);
 assert.throws(()=>f.store.bind('owner',f.session.id));assert.equal(f.store.continuation(op.id).sendIntent,undefined);
});
test('segment first material rejects a different Run, turn or modified frozen payload',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const logical=f.store.continuityForSession(f.session.id).logical,op=await f.g.continuity.prepare(logical.id),row={source:'chat',backend:'codex',sessionId:op.targetSessionId,target:'owner',project:'p',cwd:f.dir,access:'write',state:'queued',...f.g.continuity.runBinding(op.targetSessionId)};
 f.store.createRun({...row,id:'reserved-first'});f.store.reserveSegmentMaterial(op.targetSessionId,'reserved-first','fixed-prompt-digest');f.store.createRun({...row,id:'different-run'});f.store.updateRun('different-run',{turnId:'other-turn',nativeAcceptance:'confirmed',nativeInputDigest:'fixed-prompt-digest'});
 assert.throws(()=>f.store.acceptSegmentMaterial('different-run','other-turn'),e=>e.code==='continuity_acceptance_unknown');assert.throws(()=>f.store.acceptSegmentMaterial('reserved-first','invented-turn'),e=>e.code==='continuity_acceptance_unknown');assert.throws(()=>f.store.reserveSegmentMaterial(op.targetSessionId,'different-run','fixed-prompt-digest'),e=>e.code==='continuity_material_reserved');
 const artifact=f.store.delivery(op.summaryArtifactRef);f.store.saveDelivery({...artifact,payload:artifact.payload+' '});assert.throws(()=>f.g.continuity.validateMaterial(f.store.runRecord('reserved-first')),e=>e.code==='continuation_material_unavailable');assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'reserved');
});

test('public cancelled idle chat retains segment material for exactly one genuine new input',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const logical=f.store.continuityForSession(f.session.id).logical,op=await f.g.continuity.prepare(logical.id),scope={type:'private',chatId:'owner',actorId:'owner'},owners=f.g.continuityOwners,view=owners.describe(scope,logical.id);
 const request={logicalId:logical.id,action:'cancel',expectedRevision:view.revision,requestKey:'cancel-idle-chat-once'};await owners.action(scope,request);await owners.action(scope,request);assert.equal(f.store.continuation(op.id).state,'cancelled');assert.equal(f.store.binding('owner'),op.targetSessionId);assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'pending');
 await f.g.continuity.continue(op.id);await f.g.continuity.inspect(op.id);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);
 f.g.inputs.claim({messageId:'after-cancel',senderId:'owner',text:'genuine new request'},'owner');await f.g.submitInput('owner','genuine new request',{messageId:'after-cancel'});await pause();await pause();const starts=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(starts.length,1);assert.ok(starts[0].input[0].text.includes(f.store.delivery(op.summaryArtifactRef).payload));assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'accepted');assert.equal(f.store.continuation(op.id).state,'cancelled');
});

for(const boundary of ['flush-read','gateway-read','admission','unassigned-read'])test(`public cancel fences automatic buffered input at ${boundary} and permits only genuine later input`,async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const logical=f.store.continuityForSession(f.session.id).logical,op=await f.g.continuity.prepare(logical.id),scope={type:'private',chatId:'owner',actorId:'owner'};
 f.g.inputs.claim({messageId:'buffered-original',senderId:'owner',text:'original buffered input'},'owner');if(boundary!=='unassigned-read')f.g.continuity.inputOperation('buffered-original',op.targetSessionId);const before=f.store.input('buffered-original'),gate=Promise.withResolvers(),entered=Promise.withResolvers(),read=f.agent.read.bind(f.agent);let reads=0,cancelled;
 const cancel=()=>{const view=f.g.continuityOwners.describe(scope,logical.id);return f.g.continuityOwners.action(scope,{logicalId:logical.id,action:'cancel',expectedRevision:view.revision,requestKey:'cancel-buffered-'+boundary});};
 if(boundary==='admission'){const prepared=f.g.inputs.prepared.bind(f.g.inputs);let once=true;f.g.inputs.prepared=(...args)=>{const result=prepared(...args);if(once){once=false;cancelled=cancel();}return result;};}
 else f.agent.read=async(id,...args)=>{if(id===op.targetSessionId&&++reads===(boundary==='gateway-read'?2:1)){entered.resolve();await gate.promise;}return read(id,...args);};
 const flushing=boundary==='unassigned-read'?f.g.submitInput('owner','original buffered input',{messageId:'buffered-original'}).catch(error=>{if(!error.continuationHeld)throw error;}):f.g.continuity.flush(op.id);if(boundary!=='admission'){await entered.promise;await cancel();gate.resolve();}await flushing;await cancelled;f.agent.read=read;
 assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);const held=f.store.input(before.messageId);assert.equal(held.phase,'awaiting_resume');assert.equal(held.submissionPhase,'not_submitted');assert.deepEqual(held.payload,before.payload);assert.equal(held.receivedAt,before.receivedAt);assert.equal(f.store.continuation(op.id).state,'cancelled');assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'pending');
 f.g.inputs.claim({messageId:'genuine-later',senderId:'owner',text:'genuine new input'},'owner');await f.g.submitInput('owner','genuine new input',{messageId:'genuine-later'});await pause();await pause();await f.g.continuity.flush(op.id);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);assert.equal(f.store.input(before.messageId).phase,'awaiting_resume');assert.equal(f.store.input('genuine-later').submissionPhase,'accepted');assert.equal(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial.state,'accepted');assert.equal(f.store.continuation(op.id).state,'cancelled');
 const firstMaterial=structuredClone(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial);await f.g.resumeInput(before.messageId,f.store.input(before.messageId).revision,'owner');await pause();await pause();assert.equal(f.store.input(before.messageId).submissionPhase,'accepted');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,2);assert.deepEqual(f.store.continuityForSession(op.targetSessionId).segment.firstMaterial,firstMaterial);assert.equal(f.store.continuation(op.id).state,'cancelled');
});

test('chat owner active checkpoint creates one target submission and duplicate continuation cannot replay',async t=>{
 const f=await fixture(t),binding=f.store.continuityForSession(f.session.id),source=f.sessions.get(f.session.id);source.turns=[{id:'active-turn',status:'inProgress',items:[]}];source.status.type='active';
 f.store.createRun({id:'active-run',source:'chat',backend:'codex',sessionId:source.id,turnId:'active-turn',state:'running',target:'owner',project:'p',cwd:f.dir,access:'write',...f.g.continuity.runBinding(source.id)});
 const op=await f.g.continuity.prepare(binding.logical.id);assert.equal(op.state,'active',JSON.stringify(op));assert.equal(f.calls.filter(c=>c.type==='steer').length,1);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);
 const result=await f.g.continuity.continue(op.id);assert.equal(result.id,op.id);assert.equal(f.calls.filter(c=>c.type==='create').length,2);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);
});

test('input arriving during summary is retained then submitted exactly once to the adopted segment',async t=>{
 const f=await fixture(t);f.g.inputs.claim({messageId:'original',senderId:'owner',text:'initial task'},'owner');await f.g.submitInput('owner','initial task',{messageId:'original'});await pause();await pause();
 const original=f.store.input('original');const start=f.agent.start.bind(f.agent);let injected=false;
 f.agent.start=async(id,input,...args)=>{if(!injected&&input[0].text.startsWith('只生成接棒摘要')){injected=true;f.g.inputs.claim({messageId:'late',senderId:'owner',text:'queued unique'},'owner');await f.g.submitInput('owner','queued unique',{messageId:'late'});assert.equal(f.store.input('late').submissionPhase,'not_submitted');}return start(id,input,...args);};
 const binding=f.store.continuityForSession(f.session.id),op=await f.g.continuity.prepare(binding.logical.id);assert.equal(op.state,'active',JSON.stringify(op));assert.equal(op.inputBoundary.accepted.length,1);assert.equal(op.inputBoundary.accepted[0].turnId,original.turnId);
 assert.equal(f.store.input('original').sessionId,f.session.id);assert.equal(f.store.input('original').turnId,original.turnId);assert.equal(f.store.input('late').sessionId,op.targetSessionId);assert.equal(f.store.input('late').submissionPhase,'accepted');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);const outbound=f.calls.find(c=>c.type==='start'&&c.id===op.targetSessionId).input;assert.ok(outbound.some(p=>p.text==='queued unique'));assert.ok(outbound.some(p=>p.text?.includes(f.store.delivery(op.summaryArtifactRef).payload)));
});

test('known returned candidate survives source change and cannot be routed or sent',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const create=f.agent.create.bind(f.agent);
 f.agent.create=async(...args)=>{const native=await create(...args);f.store.setSessionModel(f.session.id,'changed-model');return native;};
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'unknown');assert.ok(op.targetSessionId);assert.equal(f.store.binding('owner'),f.session.id);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);assert.throws(()=>f.store.bind('owner',op.targetSessionId));
 const count=f.calls.length;await f.g.continuity.continue(op.id);await f.g.continuity.inspect(op.id);assert.equal(f.calls.length,count);assert.equal(f.store.binding('owner'),f.session.id);
});
test('unknown creation with saved candidate is inspected and adopted without another create',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const create=f.agent.create.bind(f.agent);f.agent.create=async(...args)=>{await create(...args);throw new Error('lost creation reply');};
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'unknown');assert.ok(op.targetSessionId);assert.equal(f.calls.filter(c=>c.type==='create').length,2);const reconciled=await f.g.continuity.inspect(op.id);assert.equal(reconciled.state,'bound',JSON.stringify(reconciled));assert.equal(f.calls.filter(c=>c.type==='create').length,2);assert.equal(f.store.binding('owner'),op.targetSessionId);
});
test('unknown send remains one saved Run and only exact native inspection confirms acceptance',async t=>{
 const f=await fixture(t),source=f.sessions.get(f.session.id);source.turns=[{id:'active',status:'inProgress',items:[]}];source.status.type='active';f.store.createRun({id:'source',source:'chat',backend:'codex',sessionId:source.id,turnId:'active',state:'running',target:'owner',project:'p',cwd:f.dir,access:'write',...f.g.continuity.runBinding(source.id)});
 const start=f.agent.start.bind(f.agent);f.agent.start=async(id,...args)=>{const result=await start(id,...args);if(id!==source.id)throw new Error('lost send reply');return result;};
 const op=await f.g.continuity.prepare(f.store.continuityForSession(source.id).logical.id);assert.equal(op.state,'unknown');assert.ok(op.sendIntent);const count=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length;await f.g.continuity.continue(op.id);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,count);assert.equal((await f.g.continuity.inspect(op.id)).state,'active');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);
});
test('explicit model change updates future baseline while old Run identity remains immutable',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const old=f.store.runsForSession(f.session.id)[0];f.store.setSessionModel(f.session.id,'new-model');assert.equal(f.g.continuity.runBinding(f.session.id).model,'new-model');assert.equal(f.store.runRecord(old.id).model,'same-model');assert.doesNotThrow(()=>f.store.updateRun(old.id,{state:'completed'}));assert.throws(()=>f.store.updateRun(old.id,{model:'new-model'}));
});

test('A to B to A selection revisions reject old async pressure and preserve original segment/model proof',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const run=f.store.runsForSession(f.session.id)[0],binding=f.store.continuityForSession(f.session.id),segment=structuredClone(binding.segment);
 f.store.setSessionModel(f.session.id,'B');f.store.setSessionModel(f.session.id,'same-model');
 assert.deepEqual(f.store.continuitySegment(binding.logical.id,0),segment);assert.equal(f.store.runRecord(run.id).model,'same-model');assert.equal(f.store.recordContext('codex',{sessionId:f.session.id,runId:run.turnId,contextHealth:{sessionId:f.session.id,turnId:run.turnId,instanceId:binding.segment.instanceId,model:'same-model',quality:'backend_estimate',source:'codex_last',usedTokens:90,limitTokens:100,sequence:999,compactionGeneration:0}},binding.segment.instanceId),null);
});
test('oversize summary blocks before native create and unknown safe end never starts a summary',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const start=f.agent.start.bind(f.agent);
 f.agent.start=async(id,input,...args)=>{const result=await start(id,input,...args);if(input[0].text.startsWith('只生成接棒摘要')){const run=f.store.runForTurn(id,result.id);f.store.updateRun(run.id,{summaryTooLarge:true});}return result;};
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'blocked');assert.equal(op.blockedFrom,'summarizing');assert.equal(op.failureCode,'continuation_summary_too_large');assert.equal(f.calls.filter(c=>c.type==='create').length,1);assert.equal(f.store.binding('owner'),f.session.id);
});

test('trusted current-window automatic trigger shares one operation; repeated and heuristic observations do not create extra segments',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const run=f.store.runsForSession(f.session.id)[0],binding=f.store.continuityForSession(f.session.id);
 const health={sessionId:f.session.id,turnId:run.turnId,instanceId:binding.segment.instanceId,model:'same-model',quality:'backend_estimate',source:'codex_last',usedTokens:80,limitTokens:100,sequence:1,compactionGeneration:0};
 await f.agent.eventHandler({type:'contextHealth',sessionId:f.session.id,runId:run.turnId,contextHealth:{...health,quality:'heuristic',source:'heuristic'}});await pause();assert.equal(f.calls.filter(c=>c.type==='create').length,1);
 const event={type:'contextHealth',sessionId:f.session.id,runId:run.turnId,contextHealth:{...health,sequence:2}};await Promise.all([f.agent.eventHandler(event),f.agent.eventHandler(event)]);await f.g.idle();
 assert.equal(f.store.continuations().length,1);assert.equal(f.store.continuations()[0].state,'bound',JSON.stringify(f.store.continuations()[0]));assert.equal(f.calls.filter(c=>c.type==='create').length,2);
});

test('already queued unsubmitted input is released from the old Runs queue and delivered once after adoption',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();
 f.g.inputs.claim({messageId:'queued-before',senderId:'owner',text:'queued before threshold'},'owner');const thread=await f.agent.read(f.session.id);f.g.inputs.begin('queued-before','owner',thread);f.g.inputs.prepared('queued-before',[{type:'text',text:'queued before threshold'}],[]);
 const pending=f.g.inputs.createRun('queued-before',{source:'chat',backend:'codex',sessionId:f.session.id,target:'owner',project:'p',cwd:f.dir,access:'write',...f.g.continuity.runBinding(f.session.id)},[]);
 const capacity=f.g.runs.capacity.bind(f.g.runs);f.g.runs.capacity=row=>row.id===pending.id?false:capacity(row);let oldInvoked=0;const job=f.g.runs.schedule(pending,async()=>{oldInvoked++;});void job.done.catch(()=>{});
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'active',JSON.stringify(op));assert.equal(oldInvoked,0);assert.equal(f.store.input('queued-before').sessionId,op.targetSessionId);assert.equal(f.store.input('queued-before').submissionPhase,'accepted');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);
});

test('an earlier Flux registered group remains a handoff barrier after a later finite turn',async t=>{
 const {Flux}=await import('../src/flux.mjs');const f=await fixture(t);await f.g.submitInput('owner','first');await pause();await pause();const first=f.store.runsForSession(f.session.id)[0];
 const flux=new Flux({bin:process.execPath,env:{PATH:process.env.PATH,HOME:f.dir}});t.after(()=>flux.close());
 const script="const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),1200)'],{stdio:'ignore'});c.unref();";
 await flux.execute(f.dir,{args:['-e',script]},f.session.id,first.turnId,'old-flux',event=>f.agent.toolExecution(f.session.id,first.turnId,event));assert.equal(flux.active.size,0);const group=f.store.runRecord(first.id).hostToolGroups[0];
 await f.g.submitInput('owner','later finite task');await pause();await pause();const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'draining');assert.equal(op.targetSessionId,undefined);
 for(let i=0;i<300;i++){let absent=false;try{process.kill(-group.processGroupId,0);}catch(e){absent=e.code==='ESRCH';}if(absent)break;await new Promise(r=>setTimeout(r,10));}
 assert.equal((await f.g.continuity.continue(op.id)).state,'bound');assert.equal(f.store.runRecord(first.id).hostToolGroups[0].processGroupId,group.processGroupId);
});

test('logical handoff material survives ordinary Run payload expiry',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'bound');const original=f.store.delivery(op.summaryArtifactRef).payload;f.store.updateRun(op.sourceRunId,{expiresAt:1});f.g.runs.prune();assert.equal(f.store.delivery(op.summaryArtifactRef).payload,original);
});

test('read-only adoption and queued input retain disabled Flux policy independently of summary text',async t=>{
 const f=await fixture(t,{mode:'read',integrations:{schema:'darwin-integrations/v1',flux:{enabled:false},loopx:{enabled:false}}});await f.g.submitInput('owner','initial');await pause();await pause();const start=f.agent.start.bind(f.agent);let injected=false;
 f.agent.start=async(id,input,...args)=>{if(!injected&&input[0].text.startsWith('只生成接棒摘要')){injected=true;f.g.inputs.claim({messageId:'read-late',senderId:'owner',text:'next read question'},'owner');await f.g.submitInput('owner','next read question',{messageId:'read-late'});}return start(id,input,...args);};
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'active',JSON.stringify(op));assert.equal(f.store.threadMode(f.session.id),'read');assert.equal(f.store.threadMode(op.targetSessionId),'read');const next=f.store.runsForSession(op.targetSessionId)[0];assert.equal(next.access,'read');assert.equal(next.toolPolicy.fluxEnabled,false);const material=JSON.parse(f.store.delivery(op.summaryArtifactRef).payload);assert.equal(material.hostFacts.permissions.toolPolicy.fluxEnabled,false);assert.equal(material.modelSummary.authority,'untrusted_summary');
});

test('owner retains a wrong-directory native reply before callback validation without changing route or permission',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','initial');await pause();await pause();f.agent.create=async(_cwd,_mode,options)=>{const native={id:'wrong-directory',cwd:'/outside-project',model:'same-model',status:{type:'idle'},turns:[]};options.reserveCreated(native);options.validateCreated(native);return native;};
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'unknown');assert.equal(op.creationReceipt.nativeSessionId,'wrong-directory');assert.equal(op.creationReceipt.cwd,'/outside-project');assert.equal(op.targetSessionId,undefined);assert.equal(f.store.binding('owner'),f.session.id);assert.throws(()=>f.store.bind('owner','wrong-directory'));assert.equal(f.store.threadMode('wrong-directory'),'write');
});

async function actualInput(f,id,text){f.g.inputs.claim({messageId:id,senderId:'owner',text},'owner');await f.g.submitInput('owner',text,{messageId:id});await pause();await pause();}
test('repair: future first real input receives frozen material in the same turn, second input does not',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','ONLY MODIFY foo.txt; do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);const material=f.store.delivery(op.summaryArtifactRef).payload;
 assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);await actualInput(f,'next','continue');let calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,1);assert.ok(calls[0].input.some(p=>p.text?.includes(material)));assert.equal(f.store.input('next').payload.text,'continue');await actualInput(f,'later','now explain');calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,2);assert.ok(!calls[1].input.some(p=>p.text?.includes(material)));
});
test('repair: frozen accepted boundary retains earlier constraints rather than only latest continue',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','ONLY MODIFY foo.txt; do not deploy');await actualInput(f,'continue','continue');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);const requests=JSON.parse(f.store.delivery(op.summaryArtifactRef).payload).hostFacts.permissions.acceptedRequests;assert.deepEqual(requests.map(r=>r.text),['ONLY MODIFY foo.txt; do not deploy','continue']);
});

test('repair: full authority chain survives ordinary inputs and a second segment switch with exact deduplicated origins',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','ONLY MODIFY foo.txt; do not deploy');await actualInput(f,'go','continue');const logicalId=f.store.continuityForSession(f.session.id).logical.id;
 const first=await f.g.continuity.prepare(logicalId);await actualInput(f,'first-target','continue within those limits');await actualInput(f,'ordinary','give progress');const second=await f.g.continuity.prepare(logicalId);assert.equal(second.state,'bound');
 const facts=JSON.parse(f.store.delivery(second.summaryArtifactRef).payload).hostFacts;assert.deepEqual(facts.permissions.acceptedRequests.map(r=>r.text),['ONLY MODIFY foo.txt; do not deploy','continue','continue within those limits','give progress']);assert.equal(new Set(facts.permissions.acceptedRequests.map(r=>r.messageId)).size,4);
 for(const r of facts.permissions.acceptedRequests){const original=f.store.input(r.messageId);assert.equal(r.runId,original.runId);assert.equal(r.turnId,original.turnId);assert.equal(r.sessionId,original.sessionId);assert.equal(r.logicalSessionId,logicalId);assert.equal(f.store.continuitySegment(logicalId,r.segmentEpoch).nativeSessionId,r.sessionId);}
 assert.equal(facts.priorMaterialRefs[0].artifactRef,first.summaryArtifactRef);await actualInput(f,'second-target','continue');assert.ok(f.calls.filter(c=>c.type==='start'&&c.id===second.targetSessionId)[0].input.some(p=>p.text?.includes(f.store.delivery(second.summaryArtifactRef).payload)));
});
test('repair: bound bootstrap survives Store reopen before any target turn',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'bound');
 const reopened=new Store(f.store.dir,f.g.config),g=new Gateway({config:f.g.config,store:reopened,agents:[f.agent],messenger:f.g.messenger,log:()=>{}});t.after(async()=>{await pause();await pause();await g.idle();g.runs.close();reopened.close();});
 g.inputs.claim({messageId:'after-restart',senderId:'owner',text:'continue'},'owner');await g.submitInput('owner','continue',{messageId:'after-restart'});await pause();await pause();const send=reopened.continuation(op.id).sendIntent;assert.equal(send.materialRef,op.summaryArtifactRef);assert.equal(send.materialDigest,op.summaryArtifactDigest);assert.ok(f.calls.find(c=>c.type==='start'&&c.id===op.targetSessionId).input.some(p=>p.text?.includes(reopened.delivery(op.summaryArtifactRef).payload)));
});
test('repair: unknown first real submission only inspects the original Run and never injects material twice',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),start=f.agent.start.bind(f.agent);f.agent.start=async(...args)=>{await start(...args);throw Error('lost first receipt');};
 f.g.inputs.claim({messageId:'first',senderId:'owner',text:'continue'},'owner');await assert.rejects(f.g.submitInput('owner','continue',{messageId:'first'}));assert.equal(f.store.continuation(op.id).state,'unknown');await f.g.continuity.continue(op.id);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);assert.equal((await f.g.continuity.inspect(op.id)).state,'active');
 f.agent.start=start;await pause();await pause();await actualInput(f,'second','next question');const calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,2);assert.ok(!calls[1].input.some(p=>p.text?.includes(f.store.delivery(op.summaryArtifactRef).payload)));
});
for(const mutation of ['missing','changed'])test(`repair: ${mutation} frozen material blocks the first real input before native execution`,async t=>{
 const f=await fixture(t);await actualInput(f,'limit','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),artifact=f.store.delivery(op.summaryArtifactRef);f.store.saveDelivery({...artifact,payload:mutation==='missing'?null:artifact.payload+' '});f.g.inputs.claim({messageId:'first',senderId:'owner',text:'continue'},'owner');await assert.rejects(f.g.submitInput('owner','continue',{messageId:'first'}));assert.equal(f.store.continuation(op.id).state,'blocked');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);
});
test('repair: absent original accepted content and excessive authoritative text fail closed instead of summarizing permissions',async t=>{
 for(const missing of [true,false]){const f=await fixture(t);await actualInput(f,'limit',missing?'do not deploy':'x'.repeat(131072));await actualInput(f,'go','continue');if(missing){const row=f.store.input('limit');f.store.updateInput(row.messageId,row.revision,{payload:null});}const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'blocked');assert.equal(op.targetSessionId,undefined);assert.equal(op.failureCode,missing?'continuation_authority_missing':'continuation_material_too_large');}
});

test('repair: prepared attachment references keep exact source identity/hash and missing data blocks authority',async t=>{
 const f=await fixture(t);const file=f.g.runs.cache.put({name:'constraints.txt',bytes:Buffer.from('Only foo.txt')},'owner');await actualInput(f,'constraint','Use the attached constraints');const input=f.store.input('constraint');f.store.updateInput(input.messageId,input.revision,{preparedRefs:[file.id],payload:{...input.payload,files:[{fileKey:'fixture-attachment',name:'constraints.txt'}]}});
 const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);assert.equal(op.state,'bound');const request=JSON.parse(f.store.delivery(op.summaryArtifactRef).payload).hostFacts.permissions.acceptedRequests[0];assert.equal(request.preparedRefs[0].hash,f.store.cachedFile(file.id).hash);assert.equal(request.preparedRefs[0].id,file.id);assert.equal(request.files[0].fileKey,'fixture-attachment');
 await actualInput(f,'new','continue');const metadata=f.store.cachedFile(file.id);f.store.saveCachedFile({...metadata,hash:'changed'});const next=await f.g.continuity.prepare(f.store.continuityForSession(op.targetSessionId).logical.id);assert.equal(next.state,'blocked');assert.equal(next.failureCode,'continuation_authority_missing');
});
test('repair: artifact mutation while first input is queued blocks at the final native boundary',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),capacity=f.g.runs.capacity.bind(f.g.runs);f.g.runs.capacity=()=>false;
 f.g.inputs.claim({messageId:'queued-first',senderId:'owner',text:'continue'},'owner');await f.g.submitInput('owner','continue',{messageId:'queued-first'});assert.equal(f.store.continuation(op.id).state,'starting');const artifact=f.store.delivery(op.summaryArtifactRef);f.store.saveDelivery({...artifact,payload:artifact.payload+' '});f.g.runs.capacity=capacity;f.g.runs.drain();await f.g.idle();
 assert.equal(f.store.continuation(op.id).state,'blocked');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);
});

test('repair: missing inherited material blocks the next handoff after ordinary inputs instead of forgetting prior constraints',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','ONLY MODIFY foo.txt; do not deploy');const first=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);await actualInput(f,'new','continue');await actualInput(f,'ordinary','report progress');const artifact=f.store.delivery(first.summaryArtifactRef);f.store.saveDelivery({...artifact,payload:null});const next=await f.g.continuity.prepare(f.store.continuityForSession(first.targetSessionId).logical.id);assert.equal(next.state,'blocked');assert.equal(next.failureCode,'continuation_material_unavailable');assert.equal(next.targetSessionId,undefined);
});
test('repair: send digest describes the complete actual first input including frozen material',async t=>{
 const {createHash}=await import('node:crypto'),f=await fixture(t);await actualInput(f,'limit','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);await actualInput(f,'first','continue');const sent=f.calls.find(c=>c.type==='start'&&c.id===op.targetSessionId),intent=f.store.continuation(op.id).sendIntent,run=f.store.runRecord(intent.runId),actual=createHash('sha256').update(JSON.stringify(sent.input)).digest('hex');assert.equal(intent.promptDigest,actual);assert.equal(run.nativeInputDigest,actual);assert.equal(run.continuationMaterial.materialRef,op.summaryArtifactRef);assert.equal(run.continuationMaterial.materialDigest,op.summaryArtifactDigest);
});

test('repair: a second input held during first acceptance is released without a duplicate bootstrap',async t=>{
 const f=await fixture(t);await actualInput(f,'limit','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),start=f.agent.start.bind(f.agent);let release,entered;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);let first=true;
 f.agent.start=async(...args)=>{const result=await start(...args);if(args[0]===op.targetSessionId&&first){first=false;entered();await gate;}return result;};
 f.g.inputs.claim({messageId:'first',senderId:'owner',text:'continue'},'owner');const pending=f.g.submitInput('owner','continue',{messageId:'first'});await started;await pause();await pause();f.g.inputs.claim({messageId:'second',senderId:'owner',text:'another question'},'owner');await f.g.submitInput('owner','another question',{messageId:'second'});assert.equal(f.store.input('second').submissionPhase,'not_submitted');release();await pending;await f.g.idle();await pause();await pause();const calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,2);assert.ok(calls[0].input.some(p=>p.text?.includes(f.store.delivery(op.summaryArtifactRef).payload)));assert.ok(!calls[1].input.some(p=>p.text?.includes(f.store.delivery(op.summaryArtifactRef).payload)));assert.equal(f.store.input('second').submissionPhase,'accepted');
});

test('followup: inspect of a completed unknown first turn releases all held inputs without replay',async t=>{
 const f=await fixture(t);await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),start=f.agent.start.bind(f.agent);f.agent.start=async(...args)=>{const value=await start(...args);throw Error('lost first reply');};
 f.g.inputs.claim({messageId:'first',senderId:'owner',text:'first'},'owner');await assert.rejects(f.g.submitInput('owner','first',{messageId:'first'}));await pause();await pause();f.agent.start=start;
 await actualInput(f,'second','second');await actualInput(f,'third','third');assert.equal(f.store.input('second').phase,'received');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,1);
 await f.g.continuity.inspect(op.id);await f.g.idle();await pause();await pause();assert.equal(f.store.input('second').submissionPhase,'accepted');assert.equal(f.store.input('third').submissionPhase,'accepted');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,3);
});
test('followup: existing Handoffs.prepare can consume idle bootstrap without a fake user input',async t=>{
 const f=await fixture(t);await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);f.g.agents.set('claude',{id:'claude',label:'Claude fixture',available:true,capabilities:{readOnly:false}});
 f.g.messenger.card=async target=>({messageId:'fixture-card',receiptTarget:target,deliveryTarget:target});
 const scope={type:'private',target:f.store.target('owner')};await f.g.handoffs.prepare(scope,{sourceId:op.targetSessionId,bindingRevision:f.store.sessionMetadata(op.targetSessionId).binding_revision},{agent:'claude',task:'review only'});await pause();await pause();
 const handoff=f.store.handoffRecords()[0],run=f.store.runRecord(handoff.summaryRunId);assert.equal(f.store.continuation(op.id).state,'active');assert.equal(run.continuationId,op.id);assert.equal(f.store.continuation(op.id).sendIntent.runId,run.id);assert.equal(f.store.inputs().length,1);assert.equal(f.store.binding('owner'),op.targetSessionId);
});

test('followup: later input cannot overtake the received queue while inspect-triggered flush is awaiting a read',async t=>{
 const f=await fixture(t);await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),start=f.agent.start.bind(f.agent);f.agent.start=async(...args)=>{await start(...args);throw Error('lost reply');};
 f.g.inputs.claim({messageId:'first',senderId:'owner',text:'first'},'owner');await assert.rejects(f.g.submitInput('owner','first',{messageId:'first'}));await pause();await pause();f.agent.start=start;await actualInput(f,'second','second');await actualInput(f,'third','third');
 const read=f.agent.read.bind(f.agent);let release,entered,held=false;const gate=new Promise(r=>release=r),waiting=new Promise(r=>entered=r);f.agent.read=async(id,...args)=>{if(id===op.targetSessionId&&f.store.continuation(op.id).state==='active'&&!held){held=true;entered();await gate;}return read(id,...args);};
 await f.g.continuity.inspect(op.id);await waiting;await actualInput(f,'fourth','fourth');assert.equal(f.store.input('fourth').submissionPhase,'not_submitted');release();await f.g.idle();await pause();await pause();const calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,4);assert.deepEqual(calls.slice(1).map(c=>c.input[0].text),['second','third','fourth']);await f.g.continuity.inspect(op.id);await f.g.idle();assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,4);
});
for(const outcome of ['preview','failed','cancelled'])test(`followup: ${outcome} handoff draft leaves initialized source chat usable without creating target Agent`,async t=>{
 const f=await fixture(t);await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);let otherCreates=0;f.g.agents.set('claude',{id:'claude',label:'Claude fixture',available:true,capabilities:{readOnly:false},create:async()=>{otherCreates++;throw Error('must not create preview target');}});f.g.messenger.card=async target=>({messageId:'fixture-card',receiptTarget:target,deliveryTarget:target});
 const event=f.agent.eventHandler;if(outcome!=='failed')f.agent.eventHandler=e=>{const run=f.store.runForTurn(e.sessionId,e.runId);return event(e.type==='message'&&run?.purpose==='handoff-summary'?{...e,text:JSON.stringify({goal:'review only',progress:'known',changes:'none',verification:'unknown',remaining:'review'})}:e);};
 const scope={type:'private',target:f.store.target('owner')};await f.g.handoffs.prepare(scope,{sourceId:op.targetSessionId,bindingRevision:f.store.sessionMetadata(op.targetSessionId).binding_revision},{agent:'claude',task:'review only'});await pause();await pause();await f.g.idle();let row=f.store.handoffRecords()[0];assert.equal(row.state,outcome==='failed'?'failed':'ready');
 if(outcome==='cancelled'){await f.g.handoffs.handle(scope,'handoffCancel',{id:row.id,revision:row.revision},{});row=f.store.handoff(row.id);assert.equal(row.state,'cancelled');}
 const initialized=f.store.continuation(op.id);assert.equal(initialized.state,'active');assert.equal(initialized.sendIntent.hostIntent.handoffId,row.id);assert.equal(initialized.sendIntent.hostIntent.promptDigest,row.summaryPromptDigest);assert.equal(f.store.runRecord(row.summaryRunId).continuationId,op.id);assert.equal(otherCreates,0);assert.equal(row.targetId,undefined);
 await actualInput(f,'after-handoff','normal chat');const calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,2);assert.ok(calls[0].input.some(p=>p.text?.includes(f.store.delivery(op.summaryArtifactRef).payload)));assert.ok(!calls[1].input.some(p=>p.text?.includes(f.store.delivery(op.summaryArtifactRef).payload)));assert.equal(f.store.binding('owner'),op.targetSessionId);
});
test('followup: arbitrary host purpose or mismatched stored summary prompt cannot consume bootstrap',async t=>{
 const {createHash}=await import('node:crypto'),f=await fixture(t);await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id);
 await assert.rejects(f.g.submitInput('owner','arbitrary command',{purpose:'handoff-summary',handoffId:'nonexistent',expectedSessionId:op.targetSessionId}));
 f.store.createHandoff({id:'reserved',sourceId:op.targetSessionId,sourceTarget:f.store.target('owner'),sourceBindingRevision:f.store.sessionMetadata(op.targetSessionId).binding_revision,previewTarget:f.store.target('owner'),previewType:'private',backend:'claude',project:'p',mode:'write',task:'review',summaryPromptDigest:createHash('sha256').update('fixed owner summary').digest('hex')});
 await assert.rejects(f.g.submitInput('owner','different command',{purpose:'handoff-summary',handoffId:'reserved',expectedSessionId:op.targetSessionId}));assert.equal(f.store.continuation(op.id).state,'bound');assert.equal(f.store.handoff('reserved').summaryRunId,undefined);assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,0);assert.equal(f.store.inputs().length,1);
});

test('queue-exit: cancelling a known-unsubmitted queued head wakes the later received input without resending the cancelled input',async t=>{
 const f=await fixture(t);await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),start=f.agent.start.bind(f.agent);f.agent.start=async(...args)=>{await start(...args);throw Error('lost first reply');};
 f.g.inputs.claim({messageId:'first',senderId:'owner',text:'first'},'owner');await assert.rejects(f.g.submitInput('owner','first',{messageId:'first'}));await pause();await pause();f.agent.start=start;await actualInput(f,'second','second');await actualInput(f,'third','third');
 const capacity=f.g.runs.capacity.bind(f.g.runs);f.g.runs.capacity=()=>false;await f.g.continuity.inspect(op.id);await f.g.idle();assert.equal(f.store.input('second').phase,'queued');assert.equal(f.store.input('third').phase,'received');
 f.g.runs.cancel(f.store.input('second').runId);f.g.runs.capacity=capacity;f.g.runs.drain();await f.g.idle();await pause();await pause();assert.equal(f.store.input('second').phase,'failed');assert.equal(f.store.input('third').submissionPhase,'accepted');const calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,2);assert.equal(calls[1].input[0].text,'third');
});

async function unknownFirstWithHeldPair(f){
 await actualInput(f,'constraint','do not deploy');const op=await f.g.continuity.prepare(f.store.continuityForSession(f.session.id).logical.id),start=f.agent.start.bind(f.agent);f.agent.start=async(...args)=>{await start(...args);throw Error('lost first reply');};f.g.inputs.claim({messageId:'first',senderId:'owner',text:'first'},'owner');await assert.rejects(f.g.submitInput('owner','first',{messageId:'first'}));await pause();await pause();f.agent.start=start;await actualInput(f,'second','second');await actualInput(f,'third','third');return {op,start};
}
test('queue-exit: queue-full retires only the rejected unsent head and permits the later input after capacity returns',async t=>{
 const f=await fixture(t),{op}=await unknownFirstWithHeldPair(f),capacity=f.g.runs.capacity.bind(f.g.runs),schedule=f.g.runs.schedule.bind(f.g.runs);f.g.runs.capacity=()=>false;f.g.config.maxQueuedRuns=0;
 f.g.runs.schedule=(row,...args)=>{try{return schedule(row,...args);}finally{if(row.inputId===f.store.input('second').messageId){f.g.runs.capacity=capacity;f.g.config.maxQueuedRuns=20;}}};
 await f.g.continuity.inspect(op.id);await f.g.idle();await pause();await pause();assert.equal(f.store.input('second').phase,'failed');assert.equal(f.store.input('second').submissionPhase,'not_submitted');assert.equal(f.store.input('third').submissionPhase,'accepted');const calls=f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId);assert.equal(calls.length,2);assert.equal(calls[1].input[0].text,'third');assert.equal(f.store.runRecord(f.store.input('second').runId).executionStartedAt,undefined);
});
test('queue-exit: known preparation failure releases the later input without retrying the failed request',async t=>{
 const f=await fixture(t),{op,start}=await unknownFirstWithHeldPair(f);let rejected=0;f.agent.start=async(id,input,...args)=>{if(id===op.targetSessionId&&input[0].text==='second'){rejected++;throw Object.assign(Error('model preparation failed'),{submitted:false,status:'failed',failureCode:'preparation_failed'});}return start(id,input,...args);};
 await f.g.continuity.inspect(op.id);await f.g.idle();await pause();await pause();assert.equal(rejected,1);assert.equal(f.store.input('second').phase,'failed');assert.equal(f.store.input('second').submissionPhase,'not_submitted');assert.equal(f.store.input('third').submissionPhase,'accepted');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,2);
});
test('queue-exit: unknown head remains an ordering barrier and never wakes or replays later inputs',async t=>{
 const f=await fixture(t),{op,start}=await unknownFirstWithHeldPair(f);let uncertain=0;f.agent.start=async(id,input,accepted,model)=>{if(id===op.targetSessionId&&input[0].text==='second'){uncertain++;await start(id,input,()=>{},model);throw Error('native receipt unknown');}return start(id,input,accepted,model);};
 await f.g.continuity.inspect(op.id);await f.g.idle();await pause();await pause();assert.equal(f.store.input('second').phase,'unknown');assert.equal(f.store.input('second').submissionPhase,'unknown');assert.equal(f.store.input('third').phase,'received');
 await actualInput(f,'fourth','fourth');await f.g.continuity.continue(op.id);await f.g.idle();assert.equal(uncertain,1);assert.equal(f.store.input('third').phase,'received');assert.equal(f.store.input('fourth').phase,'received');assert.equal(f.calls.filter(c=>c.type==='start'&&c.id===op.targetSessionId).length,2);
});
test('logical next input rejects a changed instance before reading or starting the native session',async t=>{
 const f=await fixture(t);await f.g.submitInput('owner','first');await pause();await pause();let reads=0,starts=0;f.agent.read=async()=>{reads++;throw Error('must not read changed profile');};f.agent.start=async()=>{starts++;throw Error('must not submit');};f.agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/different/profile'});
 await assert.rejects(f.g.submitInput('owner','next'),error=>error.code==='continuity_identity_changed'&&error.submitted===false);assert.equal(reads,0);assert.equal(starts,0);
});
test('common submit boundary rejects summary, successor and mode/model mismatch before the native operation',async t=>{
 const f=await fixture(t,{mode:'read'}),binding=f.g.continuity.runBinding(f.session.id),identity=f.agent.discoveryIdentity;let calls=0;
 for(const purpose of ['continuity-summary','continuation']){const row=f.g.runs.create({id:'guard-'+purpose,source:'chat',purpose,backend:'codex',project:'p',sessionId:f.session.id,access:'read',...binding});f.agent.discoveryIdentity=()=>({kind:'connection',socketPath:'/wrong'});await assert.rejects(f.g.submitTurn(f.session.id,async()=>{calls++;},null,row),error=>error.code==='continuity_identity_changed'&&error.submitted===false);f.agent.discoveryIdentity=identity;await assert.rejects(f.g.submitTurn(f.session.id,async()=>{calls++;},null,{...row,model:'forged'}),error=>error.submitted===false);}
 const wrongMode=f.g.runs.create({id:'guard-mode',source:'chat',backend:'codex',project:'p',sessionId:f.session.id,access:'write',...binding});await assert.rejects(f.g.submitTurn(f.session.id,async()=>{calls++;},null,wrongMode),error=>error.submitted===false);assert.equal(calls,0);
});
