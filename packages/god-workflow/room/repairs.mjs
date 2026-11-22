import { requireValue } from '../../god-core/errors.mjs';
import { taskInput } from './messages.mjs';
import { hash } from '../store.mjs';
import { roomBasis } from './protocol.mjs';

const immediate=new Set(['agent_unavailable','session_unavailable','identity_changed','permission_denied','authentication_required']);
const terminal=new Set(['completed','failed','cancelled','interrupted']);
const repairLimit=3,noProgressLimit=2;
const write=t=>['implementation','repair','test'].includes(t.kind);
export class RoomRepairs {
  constructor(r){this.r=r;this.db=r.db;}
  linkFinding(d,f,b){
    this.r.append(d,'原验收失败已认领。请按原失败证据协调修复：'+b.evidenceKey,'finding:'+f.repairRef,'host',{repairRef:f.repairRef,failureAttemptId:b.sourceAttempt});
    // Do not reopen a settled task or replace a member already repairing it.
    for(const t of this.r.tasks(d.id).filter(t=>t.checkFailureId===b.sourceAttempt&&t.repoIndex===b.originalRepoIndex&&!t.activeAttemptId&&['failed','blocked'].includes(t.state)))this.db.update('roomTask',t.id,t.revision,{repairRef:f.repairRef});
  }
  findingFor(d,t){if(!t||!d.businessRepair)return;return t.repairRef??Object.entries(d.businessRepair).find(([,b])=>b.originalRepoIndex===t.repoIndex&&b.sourceAttempt===t.checkFailureId)?.[0];}
  candidate(d,a){
    const task=this.db.get('roomTask',a.roomTaskId);requireValue(task.activeAttemptId===a.id&&task.basis===a.basis,'stale_action','原协调任务不再有效。');
    const previous=this.db.get('artifact',task.activeCandidateId);requireValue(previous?.valid&&previous.acceptance,'stage_incomplete','原任务验收依据缺失。');
    return this.r.workspaces.candidate(d,a,{checks:previous.checks,checkReason:previous.checkReason,acceptance:previous.acceptance});
  }
  report(d,a,candidate,adoption){
    const task=this.db.get('roomTask',a.roomTaskId);requireValue(task.activeAttemptId===a.id&&task.basis===a.basis&&candidate.attemptId===a.id,'stale_action','原协调任务不再有效。');
    this.db.update('roomTask',task.id,task.revision,{activeAttemptId:null,state:'reported',activeCandidateId:candidate.id,repairRef:a.repairRef});this.r.append(d,'已收取隔离候选，尚待原协调员整合：'+candidate.id,'repair:'+adoption.id);this.r.update(d.id,{roomNeedsCoordinate:true});
  }
  requiresGlobalDecision(code){return immediate.has(code)&&code!=='agent_unavailable';}
  identityRetryAllowed(d,a) {
    if(!immediate.has(a.errorCode))return true;
    if(a.errorCode!=='agent_unavailable'||a.submitted||a.turnId)return false;
    const proof=this.db.all('artifact').some(x=>x.kind==='room_identity_recovery'&&x.deliveryId===d.id&&x.valid&&x.basis===roomBasis(d)&&x.teamHash===d.teamHash&&x.generation===d.ownershipGeneration&&x.authGeneration===d.authGeneration&&x.sourceBindingRevision===d.sourceBindingRevision&&x.attemptIds.includes(a.id));
    if(!proof)return false;
    try{this.r.w.guard(d);this.r.w.sourceIdentity(d);this.r.agent(a);return !d.stopRequested&&!d.sourceChanged;}catch{return false;}
  }
  plan(d,old,next) {
    const unchanged=old?.basis===roomBasis(d)&&taskInput(old)===taskInput(next);
    return {inheritedRepairGroupIds:unchanged?(old.inheritedRepairGroupIds??[]):this.inherit(d,next),repairBudgetReserved:unchanged&&old.repairBudgetReserved===true};
  }
  groups(d){return this.db.all('artifact').filter(x=>x.deliveryId===d.id&&x.kind==='room_repair_group'&&x.basis===roomBasis(d));}
  open(d,g){if(g.requiredMessageIds)return g.requiredMessageIds.some(id=>this.db.get('roomMessage',id)?.state!=='answered');return g.requiredTaskIds.some(id=>this.db.get('roomTask',id)?.state!=='accepted');}
  facts(d,t) {
    const candidate=t.activeCandidateId&&this.db.get('artifact',t.activeCandidateId),a=this.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.roomTaskId===t.id).at(-1);
    const conflict=t.integrationConflictId&&this.db.get('roomIntegration',t.integrationConflictId);
    const currentConflict=conflict?.state==='conflict'&&conflict.deliveryId===d.id&&candidate?.attemptId===a?.id&&conflict.candidateIds.includes(candidate.id);
    const check=t.checkFailureId&&this.db.get('attempt',t.checkFailureId);
    const review=t.reviewFailureId&&this.db.get('artifact',t.reviewFailureId);
    const failure=check?.purpose==='checks'&&check.basis===roomBasis(d)&&check.state==='failed'?{type:'checks_failed',id:check.id,error:check.error}:review?.kind==='room_review_round'&&review.basis===roomBasis(d)&&review.verdict!=='pass'?{type:'review_changes',id:review.id,error:'独立审核要求修复'}:currentConflict?{type:'integration_conflict',id:conflict.id,error:conflict.error??null}:{type:a?.errorCode??'member_failed',id:a?.id??null};
    return {a,candidate,failure,fingerprint:hash([failure.type,a?.failureChecks??[],a?.failureFindings??[]])};
  }
  evidence(d,t) {
    const facts=this.facts(d,t),{a}=facts;
    requireValue(a&&!a.active&&this.db.store.runRecord(a.runId)?.executionEnded,'retry_unavailable','原运行尚未确认结束。');
    requireValue(['failed','blocked'].includes(t.state)&&t.basis===roomBasis(d),'retry_unavailable','只修复当前依据的明确失败。');
    requireValue(this.identityRetryAllowed(d,a),'retry_unavailable','身份、授权或原会话缺失，需用户处理。');
    return facts;
  }
  findGroup(d,t,fingerprint) {
    const existing=t.repairGroupId&&this.db.get('artifact',t.repairGroupId);if(existing?.basis===roomBasis(d))return existing;
    return this.groups(d).find(g=>g.repoIndex===t.repoIndex&&g.access===(write(t)?'write':'inspect')&&g.fingerprint===fingerprint&&this.open(d,g));
  }
  assertBudget(group) {requireValue((group?.attempts??0)<repairLimit&&(group?.noProgress??0)<noProgressLimit,'retry_exhausted','原失败达到三次修复限额或连续两次没有进展；新任务共享原组预算。');}
  assertKnownSession(a) {
    const saved=this.r.sessions.get(a),history=this.db.all('attempt').filter(old=>old.id!==a.id&&this.r.sessions.key(old)===this.r.sessions.key(a));
    if(!saved){requireValue(!a.sessionId&&!history.some(old=>old.sessionId||['creating','unknown'].includes(old.state)),'session_unavailable','原成员会话登记缺失，不能创建替代会话。');return;}
    requireValue((!a.sessionId||a.sessionId===saved.session_id)&&saved.delivery_id===a.deliveryId&&saved.member_id===a.memberId&&saved.stage===a.stage&&saved.repo_index===a.repoIndex&&saved.purpose===a.purpose&&saved.mode===a.mode&&saved.model===a.model&&saved.cwd===a.cwd,'session_unavailable','原成员会话登记与冻结身份不匹配。');
    const route=this.db.session(saved.session_id),last=route&&this.db.get('attempt',route.attempt_id);
    requireValue(last&&!last.active&&terminal.has(last.state)&&this.db.store.runRecord(last.runId)?.executionEnded&&['deliveryId','memberId','backend','model','stage','repoIndex','purpose','mode','cwd'].every(key=>last[key]===a[key]),'session_unavailable','原会话的当前绑定尚未确认结束或身份不符。');
  }
  publicFeedback(t,a) {
    const empty={questions:[],blockers:[]};
    // A completed member attempt was schema-validated by acceptResult. Extract
    // only its bounded public result fields, never the surrounding native trace.
    if(a?.state!=='completed'||typeof a.output!=='string'||Buffer.byteLength(a.output)>1024*1024)return empty;
    try{const value=JSON.parse(a.output),bounded=items=>Array.isArray(items)&&items.length<=16&&items.every(text=>typeof text==='string'&&text.trim()&&text.length<=20000&&!text.includes('\0'));
      return value.protocol==='room-result/v1'&&value.taskId===t.id&&value.basis===a.basis&&bounded(value.questions)&&bounded(value.blockers)?{questions:value.questions,blockers:value.blockers}:empty;
    }catch{return empty;}
  }
  preserveWorkspace(t,a,failure) {return a?.mode==='write'&&!['integration_conflict','review_changes','checks_failed'].includes(failure.type)&&(a.submitted||!!t.failureSnapshot);}
  failures(d) {
    // Read-only host projection. Never create a group, consume a budget, resume
    // a native session or expose raw attempt output/execution context here.
    return this.r.tasks(d.id).filter(t=>t.kind!=='review'&&['failed','blocked','unknown'].includes(t.state)).map(t=>{
      const {a,failure,fingerprint}=this.facts(d,t),run=a&&this.db.store.runRecord(a.runId),knownEnded=!!a&&!a.active&&terminal.has(a.state)&&run?.executionEnded===true;
      const needsBaseline=a?.mode==='write'&&(!this.preserveWorkspace(t,a,failure)||!d.roomWorkspaces?.[`${t.memberId}:${t.repoIndex}`]);
      const pendingIntent=this.db.all('roomIntegration').find(i=>i.deliveryId===d.id&&['applying','unknown'].includes(i.state)&&(a&&i.attemptId===a.id||a?.mode==='write'&&(i.kind==='candidates'?i.targets.some(target=>target.repoIndex===t.repoIndex):i.repoIndex===t.repoIndex&&(i.kind==='workspace_init'||i.kind==='member_baseline'&&(i.memberId===t.memberId||needsBaseline)))));
      const group=this.findGroup(d,t,fingerprint)??(!a?(t.inheritedRepairGroupIds??[]).map(id=>this.db.get('artifact',id)).find(g=>g?.basis===roomBasis(d)&&this.open(d,g)):null);
      let blocked=null;
      try{
        requireValue(a&&knownEnded,a?'operation_unsettled':'failure_unavailable',a?'原运行结束状态未确认；请通过既有核实入口处理，不要重试。':'没有已确认结束的失败运行，不能自动重试。');
        requireValue(!pendingIntent,'operation_unsettled','原工作区或整合意图尚未收拢；请使用既有核实入口，不要重试。');
        requireValue(this.identityRetryAllowed(d,a),immediate.has(a.errorCode)?a.errorCode:'retry_unavailable','原成员身份、授权或会话需要用户处理；不能替换原配置。');
        this.evidence(d,t);this.r.w.guard(d);this.r.w.sourceIdentity(d);
        requireValue(!d.stopRequested&&!d.sourceChanged&&!['paused','needs_decision'].includes(d.state),'stale_action','当前暂停、来源或用户决定尚未收拢。');
        this.r.agent(a);
        requireValue(!this.r.active(d.id).some(x=>x.memberId===t.memberId&&x.purpose!=='question'),'session_busy','原成员仍有在途工作，不能重排。');
        this.assertKnownSession(a);this.assertBudget(group);
      }catch(error){blocked={code:this.r.g.safeError(String(error.code??'retry_unavailable')),message:this.r.g.safeError(error),...(pendingIntent?{intentId:pendingIntent.id}:{})};}
      return {taskId:t.id,state:t.state,basis:t.basis,memberId:a?.memberId??t.memberId,purpose:a?.purpose??t.kind,
        failureEvidenceIds:knownEnded&&!pendingIntent&&failure.id?[failure.id]:[],...this.publicFeedback(t,a),failure:{type:this.r.g.safeError(String(failure.type)),error:this.r.g.safeError(failure.error??a?.error??t.error??t.summary??'成员任务尚未收拢。')},
        latestAttempt:a?{attemptId:a.id,runId:a.runId,sessionId:a.sessionId??null,turnId:a.turnId??null,backend:a.backend,model:a.model,state:a.state,submitted:!!a.submitted,active:!!a.active,knownEnded}:null,
        group:{id:group?.id??null,attempts:group?.attempts??0,noProgress:group?.noProgress??0,limit:repairLimit,noProgressLimit},retryable:!blocked,blocked,nativeRecheckRequired:true};
    });
  }
  ensure(d,t) {
    const existing=t.repairGroupId&&this.db.get('artifact',t.repairGroupId);if(existing?.basis===roomBasis(d))return existing;
    const {candidate,failure,fingerprint}=this.evidence(d,t);
    const prior=this.findGroup(d,t,fingerprint);
    const group=prior?this.db.update('artifact',prior.id,prior.revision,{requiredTaskIds:[...new Set([...prior.requiredTaskIds,t.id])]}):this.db.create('artifact',{deliveryId:d.id,kind:'room_repair_group',basis:roomBasis(d),fingerprint,access:write(t)?'write':'inspect',repoIndex:t.repoIndex,requiredTaskIds:[t.id],failureEvidenceIds:[failure.id],attempts:0,noProgress:0,lastProduct:candidate?.resultSnapshot??null,summary:'同仓库未解决失败的保守共享修复预算',valid:true});
    this.db.update('roomTask',t.id,t.revision,{repairGroupId:group.id});return group;
  }
  consume(group) {
    this.assertBudget(group);
    return this.db.update('artifact',group.id,group.revision,{attempts:group.attempts+1});
  }
  retry(d,c) {
    let t=this.db.get('roomTask',c.taskId);requireValue(t?.deliveryId===d.id,'retry_unavailable','任务不存在。');
    const {a,failure}=this.evidence(d,t);
    requireValue(c.failureEvidenceIds.length===1&&c.failureEvidenceIds[0]===failure.id&&!this.r.active(d.id).some(x=>x.memberId===t.memberId&&x.purpose!=='question'),'retry_unavailable','须引用宿主原失败且原成员空闲。');
    const group=this.ensure(d,t);this.consume(group);t=this.db.get('roomTask',t.id);
    if(['review_changes','checks_failed'].includes(failure.type)){this.r.stages.idle(d,d.activeAttemptId);this.r.update(d.id,{stage:'develop',state:'ready',roomNeedsCoordinate:true,roomCheckAttemptId:null,roomReviewRoundId:null,verificationSet:null,roomReceipts:{...d.roomReceipts,develop:null,verify:null},planVersion:d.planVersion+1});}
    return this.db.update('roomTask',t.id,t.revision,{state:'planned',activeAttemptId:null,repairBudgetReserved:true,repairInstructions:c.repairInstructions,repairOfAttemptId:a.id,resumeOfAttemptId:null,preserveRepairWorkspace:this.preserveWorkspace(t,a,failure)});
  }
  record(d,a,overrideGroupId=null) {
    let t=this.db.get('roomTask',a.roomTaskId),group=(overrideGroupId??t?.repairGroupId)&&this.db.get('artifact',overrideGroupId??t.repairGroupId);
    if(!group){if(['failed','blocked'].includes(t?.state)){try{this.ensure(d,t);}catch(error){if(a.errorCode==='agent_unavailable')this.unavailable(d,a);else if(immediate.has(a.errorCode))this.r.update(d.id,{state:'needs_decision',questions:['原成员身份、授权或会话不可用，请恢复原配置。']});}}return;}
    const candidate=t.activeCandidateId&&this.db.get('artifact',t.activeCandidateId),product=candidate?.attemptId===a.id?candidate.resultSnapshot:null;
    const docs=this.r.w.artifacts(d.id).filter(x=>x.attemptId===a.id&&x.valid&&x.text&&t.state==='accepted').map(x=>hash(x.text)).sort();
    const diagnostic=docs.length?hash(docs):null,progress=!!product&&product!==group.lastProduct||!!diagnostic&&diagnostic!==group.lastDiagnostic;
    group=this.db.update('artifact',group.id,group.revision,{lastProduct:product??group.lastProduct,lastDiagnostic:diagnostic??group.lastDiagnostic,noProgress:progress?0:group.noProgress+1});
    if(this.open(d,group)&&(group.noProgress>=noProgressLimit||group.attempts>=repairLimit))this.attend(d,group);
  }
  retryQuestion(d,m,instructions) {
    const a=this.db.get('attempt',m.failureAttemptId);
    requireValue(a?.roomMessageId===m.id&&a.stage===d.stage&&!a.active&&this.db.store.runRecord(a.runId)?.executionEnded&&this.identityRetryAllowed(d,a),'retry_unavailable','原问答未确认结束或需要恢复原身份，不能重新发送。');
    this.r.agent(a);
    let group=m.questionRepairGroupId&&this.db.get('artifact',m.questionRepairGroupId);
    if(!group||group.basis!==roomBasis(d))group=this.db.create('artifact',{deliveryId:d.id,kind:'room_repair_group',basis:roomBasis(d),purpose:'question',access:'inspect',repoIndex:null,requiredTaskIds:[],requiredMessageIds:[m.id],failureEvidenceIds:[a.id],fingerprint:hash(['question',a.errorCode??'native_failed',m.id]),attempts:0,noProgress:0,summary:'原只读问答的有界重试',valid:true});
    this.consume(group);
    return this.db.update('roomMessage',m.id,m.revision,{questionRepairGroupId:group.id,questionRepairInstructions:instructions});
  }
  recordQuestion(d,a) {
    const m=this.db.get('roomMessage',a.roomMessageId),group=m.questionRepairGroupId&&this.db.get('artifact',m.questionRepairGroupId);if(!group)return;
    const next=this.db.update('artifact',group.id,group.revision,{noProgress:m.state==='answered'?0:group.noProgress+1});
    if(this.open(d,next)&&(next.attempts>=repairLimit||next.noProgress>=noProgressLimit))this.attend(d,next);else this.refreshAttention(d);
  }
  unavailable(d,a){const current=this.r.row(d.id);if(current.roomAttention?.attemptId===a.id)return;this.r.update(d.id,{roomAttention:{kind:'agent_unavailable',attemptId:a.id,memberId:a.memberId,reason:'原成员后端暂不可用；恢复同一配置后明确继续。其他已计划的独立工作仍可推进。'}});}
  refreshAttention(d){if(!d.roomAttention)return;if(d.roomAttention.kind==='agent_unavailable'){const a=this.db.get('attempt',d.roomAttention.attemptId);if(a&&this.identityRetryAllowed(d,a))this.r.update(d.id,{roomAttention:null});return;}const g=this.db.get('artifact',d.roomAttention.groupId);if(!g||g.basis!==roomBasis(d)||!this.open(d,g))this.r.update(d.id,{roomAttention:null});}
  attend(d,group) {this.r.update(d.id,{roomAttention:{groupId:group.id,reason:'原失败组达到修复限额或连续无进展，请核对原任务和失败证据；其他独立任务仍可推进。'}});}
  recordInherited(d,a,id){if(this.db.get('roomTask',a.roomTaskId)?.repairGroupId!==id)this.record(d,a,id);}
  inherit(d,c) {
    // A new task has no proven independent file scope. Conservatively carry
    // unresolved repository write budgets regardless of its name/member/kind.
    return this.groups(d).filter(g=>g.purpose!=='question'&&g.repoIndex===c.repoIndex&&g.access===(write(c)?'write':'inspect')&&this.open(d,g)).map(g=>g.id);
  }
  reserve(d,t) {
    if(t.repairBudgetReserved)return;
    for(const id of t.inheritedRepairGroupIds??[]){const g=this.db.get('artifact',id);if(this.open(d,g))this.consume(g);}
    if(t.inheritedRepairGroupIds?.length)this.db.update('roomTask',t.id,t.revision,{repairBudgetReserved:true});
  }
}
