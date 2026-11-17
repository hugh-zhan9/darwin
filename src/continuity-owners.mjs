import {createHash} from 'node:crypto';
import {requireValue} from '../packages/god-core/errors.mjs';
import {continuityPolicy} from '../packages/god-core/continuity.mjs';
import {assertExecutable} from '../packages/god-core/runtime-compat.mjs';
import {assertSegmentExecutionEnded} from '../packages/god-core/continuity-execution.mjs';
import {contextInstanceId} from './agents/context-health.mjs';
import {backendOf} from './agents/identity.mjs';
import {sameAccount,sameChat,isPrivateTarget} from './target.mjs';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function policyValue(value){try{return continuityPolicy(value);}catch{requireValue(false,'invalid_continuity_policy','续接策略无效。',400);}}

// This facade has no scheduler, business completion state or native executor.
// Admissions live on the original logical/enable intent; owners retain execution.
export class ContinuityOwners {
  constructor(g){this.g=g;this.store=g.store;}
  scope(scope){
    requireValue(!this.g.stopped&&scope&&['private','group'].includes(scope.type),'forbidden','管理入口不可用。',403);
    const target=this.store.target(scope.target??scope.chatId,scope.type),owner=this.store.target(this.g.config.ownerOpenId);
    requireValue(sameAccount(target,owner)&&(scope.actorId===undefined||scope.actorId===this.g.config.ownerOpenId)&&isPrivateTarget(target)===(scope.type==='private'),'forbidden','不是本账号本人管理入口。',403);return target;
  }
  resolve(scope,selector,{current=true,projectFact,allowMissingProject=false}={}){
    const target=this.scope(scope);requireValue(selector&&['chat','workflow','room'].includes(selector.ownerKind),'not_found','连续性归属不存在。',404);
    let logical,segment,a,d,native,currentBinding=true;
    if(selector.ownerKind==='chat'){
      native=selector.sessionId;const b=this.store.continuityForSession(native);if(b){logical=b.logical;segment=this.store.continuitySegment(logical.id,logical.currentEpoch);native=segment.nativeSessionId;}
      requireValue(typeof native==='string'&&!this.store.workflowSession(native)&&!this.store.workSession(native)&&!this.store.collaborationMember(native)&&(!logical||logical.ownerKind==='chat'),'forbidden','不是普通会话归属。',403);
      const route=this.store.route(native);requireValue(route&&this.store.binding(route,backendOf(native))===native&&sameAccount(target,route)&&this.g.management.sessions.allowed(scope,native)&&(scope.type==='private'||sameChat(target,route)),'forbidden','当前入口不能管理此会话。',403);
      currentBinding=this.store.binding(route)===native;requireValue(!current||currentBinding,'forbidden','请先选择此会话的原后端再操作。',403);
    }else{
      requireValue(scope.type==='private','forbidden','交付成员仅本人私聊或本机管理。',403);d=this.g.workflow.db.get('delivery',selector.deliveryId);
      requireValue(d&&Object.hasOwn(this.g.config.projects,d.project),'not_found','交付不存在。',404);
      requireValue((d.executionMode==='room/v1')===(selector.ownerKind==='room'),'forbidden','交付归属类型不匹配。',403);
      if(selector.ownerKind==='room'){const saved=this.store.db.prepare('SELECT * FROM wb_room_sessions WHERE binding_key=?').get(selector.bindingKey);requireValue(saved?.delivery_id===d.id,'not_found','原成员会话键不存在。',404);native=saved.session_id;}
      else {a=this.g.workflow.db.get('attempt',selector.attemptId);requireValue(a?.deliveryId===d.id&&a.sessionId,'not_found','原阶段会话不存在。',404);native=a.sessionId;}
      const b=this.store.continuityForSession(native);if(b){logical=b.logical;segment=this.store.continuitySegment(logical.id,logical.currentEpoch);native=segment.nativeSessionId;}
      const route=this.g.workflow.db.session(native);a=route&&this.g.workflow.db.get('attempt',route.attempt_id);requireValue(a?.deliveryId===d.id&&(!logical||logical.ownerKind===selector.ownerKind&&logical.deliveryId===d.id),'forbidden','原成员当前归属不匹配。',403);
      if(logical)requireValue(logical.accountScope===JSON.stringify(this.store.target(this.g.config.ownerOpenId)),'forbidden','原逻辑会话不属于本账号。',403);
    }
    const run=this.store.runsForSession(native).find(r=>r.purpose!=='continuity-summary'),storedIntent=this.intent(selector),observed=projectFact?.native===native&&projectFact.backend===backendOf(native)?projectFact:null,project=logical?.project??d?.project??run?.project??storedIntent?.identity?.project??observed?.project;
    requireValue(project?Object.hasOwn(this.g.config.projects,project):allowMissingProject,'forbidden','项目不在允许范围。',403);
    if(observed)requireValue(observed.project===project,'continuity_identity_changed','原会话的项目归属已变化。');
    const backend=logical?.backend??a?.backend??backendOf(native),model=logical?.model??a?.model??this.store.sessionModel(native)??run?.model??observed?.model??storedIntent?.identity?.model??null,mode=segment?.mode??a?.mode??this.store.threadMode(native);
    if(observed?.model)requireValue(observed.model===model,'continuity_identity_changed','原生模型与原绑定事实不匹配。');
    const selected=logical?this.selector(logical):selector,meta=this.store.sessionMetadata(native),intent=this.intent(selected);
    const latest=logical&&this.operation(logical.id),operationRuns=latest?[latest.sourceRunId,latest.summaryRunId,latest.sendIntent?.runId].map(id=>[id??null,id?this.store.runRecord(id)?.continuityRevision??0:0]):[];
    const versions={selector:selected,project:project??null,effectiveModel:model,currentBinding,segmentRevision:segment?.revision??0,cwdRevision:segment?.cwdRevision??0,operationRuns,logical:logical?.revision??null,epoch:logical?.currentEpoch??null,operation:logical?this.operation(logical.id)?.revision??null:null,operationId:logical?this.operation(logical.id)?.id??null:null,delivery:d?.revision??null,attempt:a?.revision??null,run:run?.id??null,runRevision:run?.continuityRevision??0,binding:meta?.binding_revision??0,model:meta?.model_revision??0,intent:intent?.revision??null};
    return {selector:selected,logical,segment,a,d,native,run,project,backend,model,mode,target,currentBinding,...(observed?{cwd:observed.cwd}:{}),revision:'cr1.'+hash(versions),intent};
  }
  async facts(scope,selector,{current=true,verifyNative=false}={}){
    const facts=this.resolve(scope,selector,{current,allowMissingProject:true});if(facts.project&&!verifyNative)return facts;
    requireValue(selector.ownerKind==='chat','forbidden','原owner缺少项目事实。',403);
    const agent=this.g.agents.get(facts.backend);requireValue(agent?.available,'dependency_unavailable','原Agent不可用，无法核实项目。',503);
    // Sessions supplies the existing account/project guards. Request metadata
    // only: Sessions.get currently asks Codex for turn items even with false.
    const thread=await agent.read(facts.native,false,false);requireValue(thread?.id===facts.native&&backendOf(thread.id)===facts.backend,'continuity_identity_changed','原生会话身份不匹配。');
    let project;try{project=this.g.management.sessions.project(thread);}catch{requireValue(false,'forbidden','原生会话目录不属于允许项目。',403);}requireValue(scope.type!=='group'||project===this.store.group(scope.target??scope.chatId),'forbidden','项目不属于本群。',403);
    return this.resolve(scope,selector,{current,projectFact:{native:thread.id,backend:facts.backend,project,cwd:thread.cwd,model:thread.model??null}});
  }
  selector(logical){if(logical.ownerKind==='chat')return {ownerKind:'chat',sessionId:this.store.continuitySegment(logical.id,0).nativeSessionId};if(logical.ownerKind==='room')return {ownerKind:'room',deliveryId:logical.deliveryId,bindingKey:logical.ownerKey};const native=this.store.continuitySegment(logical.id,0).nativeSessionId;return {ownerKind:'workflow',deliveryId:logical.deliveryId,attemptId:this.g.workflow.db.session(native)?.attempt_id};}
  operation(id){return this.store.continuations().filter(op=>op.logicalId===id).at(-1)??null;}
  owner(kind){return kind==='chat'?this.g.continuity:kind==='room'?this.g.workflow.roomRunner.continuity:this.g.workflow.continuity;}
  intentKey(selector){return 'continuity-owner-enable:'+hash(selector);}
  intent(selector){const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(this.intentKey(selector));return row?JSON.parse(row.value):null;}
  writeIntent(intent){requireValue(this.store.db.isTransaction,'transaction_required','启用意图须事务保存。');this.store.raiseReader(3);this.store.db.prepare('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(this.intentKey(intent.selector),JSON.stringify(intent));}
  hasHistoricalIntent(native){return this.intents().some(intent=>intent.identity.native===native);}
  intents(){return this.store.db.prepare("SELECT value FROM metadata WHERE key LIKE 'continuity-owner-enable:%'").all().map(row=>JSON.parse(row.value));}
  view(facts){
    const {logical,segment,a,d,native,run,project,backend,model,mode,selector,revision,intent}=facts,op=logical&&this.operation(logical.id);
    const actions=logical?['configure']:['enable'];
    if(logical){if(!op||op.state==='active')actions.push('prepare');else if(op.state==='unknown'||op.state==='creating'||op.state==='starting')actions.push('inspect');else if(op.state!=='cancelled'&&op.state!=='blocked')actions.push('continue','inspect');if(op&&['requested','draining','summarizing','prepared','bound','blocked'].includes(op.state))actions.push('cancel');if(op?.state==='starting'&&this.g.runs.queue.some(job=>job.row.id===op.sendIntent?.runId))actions.push('cancel');if(op?.state==='cancelled'&&logical.ownerKind!=='chat'&&(segment?.firstMaterial?.state==='pending'||op.targetEpoch===undefined&&a?.id===op.sourceAttemptId&&a.active))actions.push('continue');if(segment?.firstMaterial&&['reserved','unknown'].includes(segment.firstMaterial.state)&&!actions.includes('inspect'))actions.push('inspect');}
    if(!facts.currentBinding)actions.length=0;
    return {selector,ownerKind:selector.ownerKind,logicalId:logical?.id??null,revision,owner:{kind:selector.ownerKind,project,backend,model,mode,...(d?{deliveryId:d.id,stage:a.stage}:{}),...(selector.ownerKind==='room'?{memberId:a.memberId,purpose:a.purpose,...(a.axis?{axis:a.axis,reviewRoundId:a.reviewRoundId}:{})}:{})},policy:logical?.policy??intent?.policy??this.store.continuityPolicyFor(project,{historical:true}),contextHealth:run?.contextHealth??null,segments:logical?Array.from({length:logical.currentEpoch+1},(_,epoch)=>{const s=this.store.continuitySegment(logical.id,epoch);return {epoch:s.epoch,state:s.state,nativeSessionId:s.nativeSessionId,previousEpoch:s.previousEpoch,mode:s.mode,model:s.model,...(s.firstMaterial?{materialState:s.firstMaterial.state}:{})};}):[],operation:op?{id:op.id,state:op.state,reason:op.failureCode??null,sourceEpoch:op.sourceEpoch,...(op.targetEpoch!==undefined?{targetEpoch:op.targetEpoch}:{})}:null,allowedActions:actions,reason:!facts.currentBinding?'continuity_inactive_backend':op?.failureCode??(!logical&&intent?'continuity_enable_deferred':null)};
  }
  describe(scope,id){const logical=this.store.continuityLogical(id);requireValue(logical,'not_found','逻辑会话不存在。',404);return this.view(this.resolve(scope,this.selector(logical),{current:false}));}
  async entries(scope,filter={}){
    this.scope(scope);let selectors=[];
    if(filter.deliveryId){const d=this.g.workflow.db.get('delivery',filter.deliveryId);requireValue(d,'not_found','交付不存在。',404);if(d.executionMode==='room/v1')selectors=this.store.db.prepare('SELECT binding_key FROM wb_room_sessions WHERE delivery_id=?').all(d.id).map(row=>({ownerKind:'room',deliveryId:d.id,bindingKey:row.binding_key}));else selectors=this.g.workflow.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.sessionId).map(a=>({ownerKind:'workflow',deliveryId:d.id,attemptId:a.id}));}
    else if(filter.sessionId)selectors=[{ownerKind:'chat',sessionId:filter.sessionId}];
    else selectors=this.store.sessionMetadataRows().filter(row=>this.store.route(row.session_id)&&this.g.management.sessions.allowed(scope,row.session_id)).map(row=>({ownerKind:'chat',sessionId:row.session_id}));
    const seen=new Set(),entries=[];for(const selector of selectors){const row=this.view(await this.facts(scope,selector,{current:false})),key=row.logicalId??hash(row.selector);if(!seen.has(key)){seen.add(key);entries.push(row);}}return entries;
  }
  admission(scope,input,action,selector){const target=this.scope(scope);requireValue(typeof input.requestKey==='string'&&input.requestKey.length>=8&&input.requestKey.length<=150,'invalid_request','请求标识无效。',400);const key=hash([this.store.targetKey(target),input.requestKey]);return {key,action,selector,scope:{type:scope.type,target,actorId:this.g.config.ownerOpenId},inputHash:hash({action,logicalId:input.logicalId??null,ownerRef:input.ownerRef??null,expectedRevision:input.expectedRevision,policy:input.policy??null}),requestKey:input.requestKey};}
  findAdmission(key){for(const row of this.store.db.prepare('SELECT id FROM continuity_logicals').all()){const logical=this.store.continuityLogical(row.id),admission=logical.admissions?.find(x=>x.key===key);if(admission)return {logical,admission};}for(const intent of this.intents()){const admission=intent.admissions?.find(x=>x.key===key);if(admission)return {intent,admission};}return null;}
  replay(scope,request){const previous=this.findAdmission(request.key);if(!previous)return null;requireValue(previous.admission.inputHash===request.inputHash&&previous.admission.action===request.action,'idempotency_conflict','同一请求标识对应不同动作或内容。');if(request.selector)requireValue(hash(request.selector)===hash(previous.admission.selector),'idempotency_conflict','同一请求标识对应不同原owner。');const facts=this.resolve(scope,previous.admission.selector);return {duplicate:true,requestKey:request.requestKey,intentId:previous.intent?.id??null,...this.view(facts),deferred:!facts.logical};}
  async enableHistorical(scope,input){
    const request=this.admission(scope,input,'enable',input.selector),replay=this.replay(scope,request);if(replay)return replay;
    requireValue(input.selector&&typeof input.ownerRef==='string'&&input.ownerRef,'invalid_request','缺少服务器签发原owner引用。',400);const facts=await this.facts(scope,input.selector,{verifyNative:input.selector.ownerKind==='chat'}),policy=policyValue(input.policy);if(facts.d)assertExecutable(facts.d);
    requireValue(facts.revision===input.expectedRevision,'stale_action','原owner版本已变化。');
    const agent=this.g.agents.get(facts.backend),identity={native:facts.native,project:facts.project,cwd:facts.cwd??facts.segment?.cwd??facts.a?.sessionCwd??facts.a?.cwd??facts.run?.sessionCwd??facts.run?.cwd??this.g.config.projects[facts.project],backend:facts.backend,model:facts.model,mode:facts.mode,instanceId:contextInstanceId(facts.backend,agent?.discoveryIdentity?.()),bindingRevision:this.store.sessionMetadata(facts.native)?.binding_revision??0,modelRevision:this.store.sessionMetadata(facts.native)?.model_revision??0,generation:facts.d?.ownershipGeneration??null,snapshotId:facts.d?.snapshotId??null,roomEpoch:facts.d?.roomEpoch??null};
    this.store.atomic(()=>{requireValue(this.resolve(scope,input.selector,{projectFact:facts}).revision===input.expectedRevision,'stale_action','原owner版本已变化。');requireValue(!this.findAdmission(request.key),'idempotency_conflict','请求已经登记。');if(facts.logical){this.store.writeLogical({...facts.logical,policy,admissions:[...(facts.logical.admissions??[]),request]},facts.logical.revision);}else{const old=this.intent(input.selector);this.writeIntent({id:old?.id??'enable-'+hash(input.selector),selector:input.selector,scope:request.scope,policy,identity,revision:(old?.revision??-1)+1,admissions:[...(old?.admissions??[]),request]});}});
    if(!facts.logical)await this.reconcileHistorical(facts.native);
    const current=this.resolve(scope,input.selector);return {requestKey:input.requestKey,intentId:this.intent(input.selector)?.id??null,...this.view(current),deferred:!current.logical};
  }
  async reconcileHistorical(native){
    for(const intent of this.intents().filter(x=>x.identity.native===native)){
      let f;try{f=this.resolve(intent.scope,intent.selector);}catch{continue;}if(f.logical)continue;
      const agent=this.g.agents.get(f.backend),i=intent.identity,meta=this.store.sessionMetadata(native);
      if(f.native!==i.native||f.project!==i.project||f.model!==i.model||f.mode!==i.mode||f.backend!==i.backend||contextInstanceId(f.backend,agent?.discoveryIdentity?.())!==i.instanceId||(meta?.binding_revision??0)!==i.bindingRevision||(meta?.model_revision??0)!==i.modelRevision||(f.d?.ownershipGeneration??null)!==i.generation||(f.d?.snapshotId??null)!==i.snapshotId||(f.d?.roomEpoch??null)!==i.roomEpoch||!agent?.available)continue;
      if(f.a?.active||this.g.submissions.has(native)||this.store.runsForSession(native).some(run=>!run.executionEnded&&['queued','starting','running','waiting','unknown'].includes(run.state)))continue;
      try{const thread=await agent.read(native,true,true);if(thread.id!==native||thread.cwd!==i.cwd||thread.status?.type!=='idle'||this.g.activeTurn(thread)||thread.model&&thread.model!==i.model)continue;const prior=this.store.runsForSession(native).find(run=>run.turnId);if(prior)await assertSegmentExecutionEnded(this.store,agent,native,prior.turnId);
        // Re-resolve after native inspection: no old Run is rewritten as epoch zero.
        const current=this.resolve(intent.scope,intent.selector);if(current.revision!==f.revision)continue;
        if(intent.selector.ownerKind==='chat')await this.g.continuity.enable(thread,this.store.route(native),{policy:intent.policy,historical:true,verify:()=>this.resolve(intent.scope,intent.selector).revision===current.revision});else await this.owner(intent.selector.ownerKind).enable(current.a,thread,{policy:intent.policy,verify:()=>this.resolve(intent.scope,intent.selector).revision===current.revision});
      }catch{/* Durable same-identity intent remains deferred; no replay. */}
    }
  }
  async inspectMaterial(scope,selector){const facts=this.resolve(scope,selector),first=facts.segment?.firstMaterial;if(!first||!['reserved','unknown'].includes(first.state))return;const run=this.store.runRecord(first.runId);if(!run?.turnId)return;const agent=this.g.agents.get(facts.backend);requireValue(contextInstanceId(facts.backend,agent?.discoveryIdentity?.())===facts.segment.instanceId,'continuity_identity_changed','原实例已变化。');const thread=await agent.read(facts.native,true,true);if(thread.id!==facts.native||thread.cwd!==facts.segment.cwd||thread.model&&thread.model!==facts.model||!thread.turns?.some(turn=>turn.id===run.turnId&&turn.status!=='unknown'))return;const current=this.resolve(scope,selector);requireValue(current.segment?.firstMaterial?.runId===run.id,'stale_action','原首次材料归属已变化。');this.store.atomic(()=>{this.store.updateRun(run.id,{nativeAcceptance:'confirmed'});this.store.acceptSegmentMaterial(run.id,run.turnId);});}
  async action(scope,input){
    requireValue(['configure','prepare','continue','inspect','cancel'].includes(input.action),'invalid_request','不支持的续接动作。',400);
    const request=this.admission(scope,input,input.action),replay=this.replay(scope,request);if(replay)return replay;
    const logical=this.store.continuityLogical(input.logicalId);requireValue(logical,'not_found','逻辑会话不存在。',404);request.selector=this.selector(logical);const facts=this.resolve(scope,request.selector),description=this.view(facts),op=this.operation(logical.id);
    requireValue(description.revision===input.expectedRevision,'stale_action','原owner或续接版本已变化。');requireValue(description.allowedActions.includes(input.action),'continuity_action_unavailable','当前状态不允许此动作。');const policy=input.action==='configure'?policyValue(input.policy):null;if(facts.d)assertExecutable(facts.d);
    this.store.atomic(()=>{requireValue(this.resolve(scope,request.selector).revision===input.expectedRevision,'stale_action','原owner版本已变化。');requireValue(!this.findAdmission(request.key),'idempotency_conflict','请求已登记。');this.store.writeLogical({...logical,...(policy?{policy,automaticSuspended:false}:{}),admissions:[...(logical.admissions??[]),request]},logical.revision);});
    const owner=this.owner(logical.ownerKind);
    if(input.action==='prepare')await owner.prepare(logical.id);
    else if(input.action==='inspect'){await this.inspectMaterial(scope,request.selector);if(op)await owner.inspect(op.id);}
    else if(input.action==='cancel'){
      this.store.cancelContinuation(op.id,op.revision,run=>{const job=this.g.runs.queue.find(job=>job.row.id===run.id);if(!job||this.g.runs.slots.has(run.id))return false;this.g.runs.cancel(run.id);return true;});
      if(logical.ownerKind==='chat')this.g.inputs.holdCancelledContinuation(op.id,{includeUnassigned:true});
      if(logical.ownerKind!=='chat'&&op.targetEpoch!==undefined){const member=this.g.workflow.db.session(op.targetSessionId),a=member&&this.g.workflow.db.get('attempt',member.attempt_id);if(a&&!a.turnId)this.g.workflow.db.update('attempt',a.id,a.revision,{submitted:false,state:'preparing'});}
    }else if(input.action==='continue'){
      if(op.state==='cancelled'){
        if(op.targetEpoch===undefined)await owner.resumeSource(op);
        else if(logical.ownerKind==='room')await owner.send(op,{cancelled:true});else if(logical.ownerKind==='workflow')await owner.resumeCancelled(op.id);else requireValue(false,'continuity_action_unavailable','普通聊天等待真实新输入，不新造任务。');
      }else await owner.continue(op.id);
    }
    return {requestKey:input.requestKey,...this.describe(scope,logical.id)};
  }
}
