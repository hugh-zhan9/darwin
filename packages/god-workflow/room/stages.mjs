import { readFileSync } from 'node:fs';
import { requireValue } from '../../god-core/errors.mjs';
import { grantWorkspace } from '../../god-core/workspaces.mjs';
import { workspaceSnapshot } from '../../../src/workspace.mjs';
import { normalizeAcceptance, acceptanceProtocol } from '../acceptance.mjs';
import { hash } from '../store.mjs';
import { roomBasis } from './protocol.mjs';

// Room supplies evidence to the existing check/review/release owners. Only this
// host path issues receipts; consuming a receipt rechecks its live associations.
export class RoomStages {
  constructor(r) { this.r=r;this.w=r.w;this.db=r.db; }
  idle(d,except) {
    requireValue(!this.r.inputs.writeBarrier(d)&&!d.questions?.length&&!this.r.messages(d.id).some(m=>m.classification==='question'&&m.state!=='answered')&&!d.roomChange&&!d.sourceChanged&&!d.stopRequested&&!this.r.active(d.id).some(a=>a.id!==except)&&!this.db.all('roomIntegration').some(i=>i.deliveryId===d.id&&['applying','unknown'].includes(i.state)), 'stage_incomplete','仍有未分流输入、未回答的只读问答、必要问题或未核实的运行/整合。');
  }
  tasks(d,stage) {
    const tasks=this.r.tasks(d.id).filter(t=>t.stage===stage&&(stage!=='verify'||t.kind!=='review'||t.reviewRoundId===d.roomReviewRoundId)&&t.basis===roomBasis(d)&&!['cancelled','superseded'].includes(t.state));
    requireValue(tasks.every(t=>t.state==='accepted'&&!t.activeAttemptId),'stage_incomplete','本阶段仍有未采用或需要修复的任务。');
    for(const t of tasks){
      const attempts=this.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.roomTaskId===t.id),a=attempts.at(-1),run=a&&this.db.store.runRecord(a.runId);
      requireValue(a&&!a.active&&a.state==='completed'&&run?.executionEnded&&run.attemptId===a.id&&run.workflowId===d.id&&(a.basis===roomBasis(d)||this.r.inputs.equivalent(d,a)), 'stage_incomplete','任务缺少当前依据下已结束的实际运行。');
      if(a.mode==='write'){const c=this.db.get('artifact',t.activeCandidateId),i=this.db.get('roomIntegration',t.integrationId);requireValue(c?.valid&&c.attemptId===a.id&&c.roomTaskId===t.id&&i?.state==='completed'&&i.candidateIds.includes(c.id),'stage_incomplete','代码任务缺少完整候选整合证据。');}
    }
    return tasks;
  }
  snapshots(d) {
    requireValue(d.workspaces.length===d.repositories.length&&d.workspaces.length>0,'workspace_incomplete','缺少完整仓库整合快照。');
    return d.workspaces.map((ws,i)=>{grantWorkspace(this.w.config,`${d.id}-${i}`,ws.path);const snapshot=this.r.workspaces.files.capture(ws.path);requireValue(snapshot===ws.roomSnapshot,'snapshot_changed','当前工作区已偏离宿主整合快照。');return {repoIndex:i,cwd:ws.path,snapshotId:workspaceSnapshot(ws.path).id,roomSnapshot:snapshot};});
  }
  development(d) {
    const tasks=this.tasks(d,'develop'),plans={},acceptance={};
    for(const [i,ws] of d.workspaces.entries()){
      const candidates=tasks.filter(t=>t.repoIndex===i&&t.activeCandidateId).map(t=>this.db.get('artifact',t.activeCandidateId));
      requireValue(candidates.length&&(!d.testIntegration||candidates.some(c=>c.integrationContextId===d.testIntegration.integrationId)),'stage_incomplete','每个仓库须有已采用的开发或测试任务。');
      const commands=[...new Map(candidates.flatMap(c=>c.checks??[]).map(c=>[hash(c.argv),c.argv])).values()];
      if(!d.directoryMode)for(const argv of d.verificationCommands??[])if(!commands.some(c=>hash(c)===hash(argv)))commands.push(argv);
      this.w.validateCommands(commands);
      const reason=candidates.map(c=>c.checkReason??'').filter(Boolean).join('\n');requireValue(commands.length||reason.trim(),'checks_missing','无实际检查须说明理由。');plans[i]={commands,reason};
      const proposed=candidates.map(c=>c.acceptance).filter(Boolean);
      requireValue(proposed.length,'acceptance_plan','开发结果缺少业务验收计划及缺项说明。');
      const normalized=proposed.map(p=>normalizeAcceptance(p,ws.path,d.executionProtocol,acceptanceProtocol(d)));
      const merged={commands:[...new Map(normalized.flatMap(p=>p.commands).map(c=>[hash(c),c])).values()],reason:normalized.map(p=>p.reason).join('\n'),environment:'test',dataPolicy:'retain',...(acceptanceProtocol(d)?{runnerProtocol:acceptanceProtocol(d)}:{})};
      requireValue(merged.commands.length<=8,'acceptance_plan','合并验收命令超过限制。');acceptance[i]=merged;
    }
    return {verificationPlans:plans,acceptancePlans:acceptance};
  }
  material(d,stage,artifactIds=[]) {
    const tasks=this.tasks(d,stage),base={protocol:'room-stage-receipt/v1',deliveryId:d.id,stage,basis:roomBasis(d),teamHash:d.teamHash,taskIds:tasks.map(t=>t.id),tasks:tasks.map(t=>[t.id,t.memberId,t.activeCandidateId??null,t.integrationId??null,t.resultArtifactIds??[]]),artifactIds,unresolved:[]};
    if(['analyze','design'].includes(stage)){
      const kind=stage==='analyze'?'analysis':'design';
      requireValue((!d.directoryMode||d.scopeSelected)&&artifactIds.length&&artifactIds.every(id=>{const doc=this.db.get('artifact',id),a=doc&&this.db.get('attempt',doc.attemptId);return doc?.valid&&doc.deliveryId===d.id&&doc.stage===stage&&doc.kind===kind&&doc.basis===base.basis&&doc.text?.trim()&&a?.deliveryId===d.id&&a.basis===base.basis;}),'stage_incomplete','缺少当前阶段的完整文档及有效范围。');
      return {...base,documents:artifactIds.map(id=>[id,hash(this.db.get('artifact',id).text)])};
    }
    const snapshots=this.snapshots(d),common={...base,snapshots,verificationPlanDigest:hash(d.verificationPlans??{}),acceptancePlanDigest:hash(d.acceptancePlans??{})};
    if(stage==='develop')return common;
    requireValue(stage==='verify','stage_incomplete','该阶段由原发布或验收 owner 核实。');
    this.assert(d,'develop');this.assertChecks(d);
    const reviews=this.w.reviews.assertRoom(d);
    return {...common,checkAttemptId:d.roomCheckAttemptId,reviewAttemptIds:reviews.map(a=>a.id)};
  }
  issue(d,stage,artifactIds=[]) {
    const receipt=this.material(d,stage,artifactIds),artifact=this.db.create('artifact',{deliveryId:d.id,kind:'room_stage_receipt',stage,basis:roomBasis(d),snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,receipt,digest:hash(receipt),valid:true,summary:`宿主已核实 ${stage} 阶段证据`});
    this.r.update(d.id,{roomReceipts:{...d.roomReceipts,[stage]:artifact.id}});return artifact;
  }
  assert(d,stage='verify') {
    const id=d.roomReceipts?.[stage],a=id&&this.db.get('artifact',id);
    requireValue(a?.valid&&a.kind==='room_stage_receipt'&&a.deliveryId===d.id&&a.stage===stage&&a.basis===roomBasis(d)&&a.digest===hash(a.receipt),'receipt_invalid','缺少当前宿主阶段回执。');
    requireValue(hash(this.material(d,stage,a.receipt.artifactIds))===a.digest,'receipt_invalid','阶段回执与真实任务、快照或证据不一致。');return a;
  }
  propose(d,a,c) {
    this.w.guard(d);this.w.sourceIdentity(d);this.idle(d,a.id);
    if(d.stage==='develop'){
      this.r.workspaces.assertApproved(d);this.snapshots(d);const plans=this.development(d);if(d.businessRepair)this.w.business.roomPlan(d,plans.acceptancePlans);d=this.r.update(d.id,plans);
      this.issue(d,'develop');this.r.update(d.id,{stage:'verify',state:'ready',roomNeedsCoordinate:true,planVersion:d.planVersion+1,roomCheckAttemptId:null,roomReviewRoundId:null,verificationSet:null});return;
    }
    this.issue(d,d.stage,c.artifactIds);
    if(d.stage==='analyze')this.r.update(d.id,{stage:'design',state:'ready',roomNeedsCoordinate:true,planVersion:d.planVersion+1,activeAttemptId:null});
    else if(d.stage==='design')this.r.update(d.id,{state:'needs_decision',approvalReady:true,questions:['请核对完整设计并明确是否开始开发。']});
    else this.r.update(d.id,{stage:'release',state:'verified',roomNeedsCoordinate:false,activeAttemptId:null,questions:[],summary:'当前整合版本的实际检查和独立两轴审查已通过，等待准确发布授权。'});
  }
  reopen(d,{adoption,purpose}={}) {
    this.idle(d);const workspaces=(adoption?.workspaces??d.workspaces).map((ws,i)=>({...ws,roomBaseline:adoption?this.r.workspaces.files.save(JSON.parse(this.readBaseline(ws))):ws.roomBaseline,roomSnapshot:this.r.workspaces.files.capture(ws.path)}));
    for(const a of this.w.artifacts(d.id).filter(a=>a.valid&&['verify','review-axis','acceptance','changes'].includes(a.stage)))this.db.update('artifact',a.id,a.revision,{valid:false});
    const next=this.r.update(d.id,{workspaces,...(adoption?{workspaceHistory:adoption.workspaceHistory,testIntegration:adoption.context}:{}),stage:'develop',state:'ready',roomNeedsCoordinate:true,roomCheckAttemptId:null,roomReviewRoundId:null,roomReceipts:{...d.roomReceipts,develop:null,verify:null},verificationSet:null,planVersion:d.planVersion+1,testDeliveryPurpose:purpose,questions:[],error:null});
    this.r.append(next,purpose==='integration'?'已采用原 test 整合，请原成员核对当前合并差异、必要冲突及增量检查，再请求独立审核。':'请原开发成员补齐准确 test 目标的真实业务验收计划，随后重新检查与独立审核。',hash([d.id,d.planVersion,purpose]));return next;
  }
  readBaseline(ws){if(ws.roomBaseline)return JSON.stringify(this.r.workspaces.files.load(ws.roomBaseline));const text=readFileSync(ws.baselineFile,'utf8');requireValue(hash(text)===ws.baselineHash,'evidence_changed','test 整合原始基线改变。');return text;}
  valid(a) {
    const d=this.r.row(a.deliveryId);return a.active&&a.purpose==='checks'&&a.backend==='local'&&a.basis===roomBasis(d)&&a.roomEpoch===d.roomEpoch&&a.stage===d.stage&&!d.stopRequested&&!d.sourceChanged&&!d.roomChange&&!this.r.inputs.writeBarrier(d)&&this.db.ownership.valid(d.sourceKey,'workflow',d.id,a.generation)&&!this.w.closed&&!this.r.g.stopped;
  }
  assertChecks(d) {
    const a=this.db.get('attempt',d.roomCheckAttemptId),run=a&&this.db.store.runRecord(a.runId);
    requireValue(a?.purpose==='checks'&&a.deliveryId===d.id&&a.basis===roomBasis(d)&&!a.active&&a.state==='completed'&&run?.executionEnded&&run.attemptId===a.id&&run.workflowId===d.id&&a.checkDigest===hash(d.checkEvidence)&&a.planDigest===hash(d.verificationPlans)&&hash(a.snapshots)===hash(this.snapshots(d)),'checks_missing','缺少当前冻结整合版本的实际宿主检查。');
    for(const [i,plan]of Object.entries(d.verificationPlans))requireValue(d.checkEvidence?.[i]?.length===plan.commands.length&&d.checkEvidence[i].every((e,n)=>hash(e.argv)===hash(plan.commands[n])&&e.code===0&&e.status==='completed'&&e.cwd===d.workspaces[i].path&&e.snapshotId===a.snapshots[i].snapshotId),'checks_failed','实际检查命令或结果不完整。');
    return a;
  }
  schedule(d) {
    if(d.roomCheckAttemptId||this.r.inputs.writeBarrier(d)||this.r.messages(d.id).some(m=>m.classification==='question'&&m.state!=='answered'))return false;
    this.idle(d);this.assert(d,'develop');const snapshots=this.snapshots(d);
    const a=this.db.atomic(()=>{const a=this.db.create('attempt',{deliveryId:d.id,executionMode:'room/v1',stage:'verify',purpose:'checks',backend:'local',mode:'inspect',active:true,state:'queued',submitted:false,basis:roomBasis(d),roomEpoch:d.roomEpoch,generation:d.ownershipGeneration,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,snapshots,planDigest:hash(d.verificationPlans)}),run=this.r.g.runs.create({source:'workflow',executionMode:'room/v1',workflowId:d.id,attemptId:a.id,project:d.project,backend:'local',access:'write',workspacePaths:d.workspaces.map(ws=>ws.path),purpose:'room-checks',target:this.db.store.target(this.w.config.ownerOpenId)});this.r.update(d.id,{roomCheckAttemptId:a.id,state:'running',checkEvidence:{}});return this.db.update('attempt',a.id,a.revision,{runId:run.id});});
    try{const job=this.r.g.runs.schedule(this.db.store.runRecord(a.runId),()=>this.check(a.id),()=>this.valid(this.db.get('attempt',a.id)));this.w.track(job.done.catch(e=>this.fail(a.id,e)));}catch(e){this.fail(a.id,e);}return true;
  }
  async check(id) {
    let a=this.db.get('attempt',id),d=this.r.row(a.deliveryId);this.db.update('attempt',id,a.revision,{state:'running'});
    for(const [i,ws]of d.workspaces.entries()){await this.w.sourceCurrent(this.r.row(d.id));requireValue(this.valid(this.db.get('attempt',id)),'stale_action','检查依据已变化。');this.assert(d,'develop');await this.w.checks(this.r.row(d.id),{...this.db.get('attempt',id),repoIndex:i},ws.path);this.assert(this.r.row(d.id),'develop');}
    this.db.atomic(()=>{a=this.db.get('attempt',id);d=this.r.row(d.id);requireValue(this.valid(a)||!d.stopRequested&&!d.sourceChanged&&!d.roomChange&&a.basis===roomBasis(d)&&a.roomEpoch===d.roomEpoch&&this.db.ownership.valid(d.sourceKey,'workflow',d.id,a.generation)&&!this.w.closed&&!this.r.g.stopped,'stale_action','检查结束依据已变化。');this.db.update('attempt',id,a.revision,{active:false,state:'completed',checkDigest:hash(d.checkEvidence)});this.db.store.updateRun(a.runId,{executionEnded:true});this.r.update(d.id,{state:'ready',verificationSet:a.snapshots.map(s=>s.snapshotId),roomNeedsCoordinate:true});this.r.append(d,'宿主实际检查已完成：'+id,'checks:'+id);});
    this.r.g.runs.finish(a.runId,'completed');this.w.track(this.r.schedule(d.id).catch(e=>this.r.block(d.id,e)));
  }
  fail(id,error) {
    const a=this.db.get('attempt',id);if(!a?.active)return;
    if(!a.pendingCheck && (error.findingWriteFailed || error.code==='delivery_write_busy'))throw error;
    const unknown=!!a.pendingCheck||error.uncertain===true||!!a.commandPid&&!a.commandEnded;
    const gated=!unknown&&(error.status==='cancelled'||['stale_action','message_pending','basis_changed','source_changed','identity_changed'].includes(error.code));
    this.db.atomic(()=>{this.db.update('attempt',id,a.revision,{active:unknown,state:unknown?'unknown':gated?'cancelled':'failed',error:this.r.g.safeError(error)});if(!unknown)this.db.store.updateRun(a.runId,{executionEnded:true});const d=this.r.row(a.deliveryId);if(!unknown&&!gated&&!d.stopRequested)for(const t of this.r.tasks(d.id).filter(t=>t.stage==='develop'&&t.basis===roomBasis(d)&&t.state==='accepted'))this.db.update('roomTask',t.id,t.revision,{state:'blocked',checkFailureId:a.id});this.r.update(a.deliveryId,{state:unknown?'unknown':d.stopRequested?'paused':'ready',...(gated?{roomCheckAttemptId:null}:{}),roomNeedsCoordinate:!unknown&&!d.stopRequested,error:this.r.g.safeError(error)});if(!a.pendingCheck)this.r.append(this.r.row(a.deliveryId),(gated?'宿主检查等待当前输入分流：':'宿主检查未通过：')+this.r.g.safeError(error),'checks-failed:'+id);});this.r.g.runs.finish(a.runId,unknown?'unknown':gated?'cancelled':'failed');if(!unknown&&!this.r.row(a.deliveryId).stopRequested)this.w.track(this.r.schedule(a.deliveryId).catch(e=>this.r.block(a.deliveryId,e)));
  }
  async inspect(a) {
    requireValue(!a.pendingCheck,'command_unknown','原宿主检查结果未持久化，不能释放或重新执行。');
    requireValue(!this.w.controllers.has(a.id),'command_unknown','原检查仍在执行。');
    if(a.commandPid&&!a.commandEnded)requireValue(!this.w.releases.groupAlive(a.commandPid),'command_unknown','原检查进程组仍在运行。');
    requireValue(a.commandEnded||a.commandPid||!a.submitted,'command_unknown','原检查结束证据缺失。');
    this.db.update('attempt',a.id,a.revision,{commandEnded:true,active:false,state:'interrupted'});this.db.store.updateRun(a.runId,{executionEnded:true});this.r.g.runs.finish(a.runId,'interrupted');this.r.update(a.deliveryId,{state:'paused',roomCheckAttemptId:null});
  }
}
