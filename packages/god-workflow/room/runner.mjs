import { methodFields, assertMethodCurrent } from '../methods.mjs';
import { autoReleaseIntent } from '../auto-release.mjs';
import { RoomStages } from './stages.mjs';
import { RoomContinuity } from './continuity.mjs';
import { RoomMessages } from './messages.mjs';
import { RoomRecovery } from './recovery.mjs';
import { RoomRepairs } from './repairs.mjs';
import { randomUUID } from 'node:crypto';
import { requireValue, WorkbenchError } from '../../god-core/errors.mjs';
import { assertExecutable, canExecute } from '../../god-core/runtime-compat.mjs';
import { assertAgentExecutionEnded } from '../../god-core/agent-execution.mjs';
import { grantDirectory, grantRepository } from '../../god-core/workspaces.mjs';
import { hash } from '../store.mjs';
import { teamHash } from './team.mjs';
import { RoomSessions } from './sessions.mjs';
import { roomBasis, validatePlan, validateResult } from './protocol.mjs';
import { roomPrompt } from './prompts.mjs';
import { RoomWorkspaces } from './workspaces.mjs';
import { RoomIntegrations } from './integrations.mjs';
import { roomWorkspacePath, grantRoomWorkspace, grantWorkspace } from '../../god-core/workspaces.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
import { protocolFailure } from '../finding-evidence.mjs';

export class RoomStageRunner {
  constructor(workflow) { this.w = workflow; this.db = workflow.db; this.g = workflow.g; this.sessions = new RoomSessions(this); this.completions = new Map(); this.workspaces = new RoomWorkspaces(this); this.integrations = new RoomIntegrations(this); this.inputs=new RoomMessages(this); this.recovery=new RoomRecovery(this); this.repairs=new RoomRepairs(this); this.stages=new RoomStages(this); this.continuity=new RoomContinuity(this); }
  view(id) {
    const d=this.row(id),source=this.db.get('snapshot',d.snapshotId),incoming=d.newSnapshotId&&this.db.get('snapshot',d.newSnapshotId),active=this.active(id),actions=[];
    const pending=d.state==='paused'&&this.integrations.interruptedRepair(d);
    if(pending&&!this.recovery.unsettled(id,pending.id))actions.push({id:'inspect',label:'核对原整合文件'},{id:'continue',label:'继续原整合'});
    else if(d.state==='unknown'||active.some(a=>a.state==='unknown')||d.roomChange||!active.length&&this.recovery.unsettled(id))actions.push({id:'inspect',label:'核实原运行'},{id:'pause',label:'暂停小黑屋'});
    else if(active.length)actions.push({id:'pause',label:'暂停小黑屋'});
    else if(d.state==='needs_decision')actions.push({id:'decide',label:d.approvalReady?'确认完整设计':'补充决定'});
    else if(this.w.acceptance.partialQA(d))actions.push({id:'continue',label:'继续剩余 QA 断言'});
    else if(d.roomAttention?.kind==='agent_unavailable'||this.coordinatorBlocked(d))actions.push({id:'continue',label:'核实原成员恢复并继续'});
    else if(d.roomAttention)actions.push({id:'decide',label:'补充决定'});
    else if(['paused','blocked'].includes(d.state))actions.push({id:'continue',label:'继续原团队'});
    else if(d.stage==='release'&&d.state==='verified')actions.push({id:'prepare_release',label:'核对发布与验收范围'});
    else if(d.state!=='completed')actions.push({id:'pause',label:'暂停小黑屋'});
    return {...d,readOnly:false,frozen:true,taskCounts:Object.fromEntries([...new Set(this.tasks(id).map(t=>t.state))].map(state=>[state,this.tasks(id).filter(t=>t.state===state).length])),availableActions:actions.map(a=>({...a,expectedRevision:d.revision})),canChangeTestBranch:this.w.autoRelease.test.canChangeBranch(d),
      questions:(d.questions??[]).map((q,i)=>typeof q==='string'?{id:'room-question-'+i,text:q}:q),
      phaseLabel:{analyze:'分析',design:'设计',develop:'开发',verify:'代码审查',release:'发布',acceptance:'业务验证'}[d.stage]??d.stage,
      canKeepSource:!!d.sourceIssue&&!this.w.pinnedSource(d)&&!active.length&&!this.w.sourcePinBusy(id),sourcePinned:this.w.pinnedSource(d),notifyFeishu:this.w.notificationsEnabled(d),
      repairGroups:this.repairs.groups(d).filter(g=>this.repairs.open(d,g)).map(g=>({id:g.id,repoIndex:g.repoIndex,attempts:g.attempts,limit:3,noProgress:g.noProgress,requiredTaskIds:g.requiredTaskIds,requiredMessageIds:g.requiredMessageIds,failureEvidenceIds:g.failureEvidenceIds,summary:g.summary})),
      members:d.teamSnapshot.members.map(m=>({...m,execution:active.filter(a=>a.memberId===m.memberId&&a.purpose!=='question').map(a=>({attemptId:a.id,taskId:a.roomTaskId,state:a.state})),questions:active.filter(a=>a.memberId===m.memberId&&a.purpose==='question').map(a=>({attemptId:a.id,messageId:a.roomMessageId,state:a.state}))})),
      sessions:this.db.all('attempt').filter(a=>a.deliveryId===id&&a.sessionId).map(a=>({id:a.id,sessionId:a.sessionId,backend:a.backend,memberId:a.memberId,purpose:a.purpose,stage:a.stage,state:a.state,repoIndex:a.repoIndex,axis:a.axis})),
      incomingRequirement:incoming?{id:incoming.id,title:incoming.fact.title,body:incoming.fact.body,requirementContext:incoming.fact.requirementContext??null,version:incoming.platformVersion}:null,
      requirement:{title:source.fact.title,body:source.fact.body,requirementContext:source.fact.requirementContext??null,version:source.platformVersion},artifacts:this.w.artifacts(id),releases:this.db.all('release').filter(row=>row.deliveryId===id&&['git','deploy'].includes(row.kind)),acceptanceEvidence:this.db.all('attempt').filter(a=>a.deliveryId===id&&a.stage==='acceptance'&&a.backend==='local').map(a=>({id:a.id,state:a.state,error:a.error,targets:a.targets,evidence:this.w.acceptance.evidence(a)})),permissionNote:'团队已冻结；问答只读。发布仍需准确目标授权，业务完成取决于真实环境断言。'};
  }
  async decide(id,input) {
    const previous=this.db.get('operation',hash([id+':decide',input.requestKey]));if(previous){requireValue(previous.inputHash===hash(input),'idempotency_conflict','同一决定标识对应不同输入。');return this.w.view(id);}
    let d=this.row(id);requireValue(d.stage==='design'&&d.approvalReady&&d.state==='needs_decision'&&d.revision===input.expectedRevision&&!this.active(id).length,'execution_unavailable','此房间决定入口只支持待确认的完整设计。');
    this.w.guard(d);this.w.sourceIdentity(d);await this.w.sourceCurrent(d);
    const result=this.db.operation(id+':decide',input.requestKey,input,()=>{
      d=this.row(id);requireValue(d.revision===input.expectedRevision&&!d.sourceChanged,'stale_action','设计依据已变化。');
      const releaseIntent=input.autoRelease===undefined?d.autoRelease:autoReleaseIntent(input.autoRelease);
      requireValue(typeof input.note==='string'&&input.note.trim()&&input.note.length<=20000,'answer_required','请明确本次决定。');
      requireValue((input.approveImplementation===true)!==(input.reviseDesign===true),'implementation_approval','请明确开始开发或修改方案。');
      const docs=this.w.artifacts(id).filter(x=>x.valid&&x.kind==='design'&&x.stage==='design'&&x.basis===roomBasis(d)&&x.text?.trim());
      requireValue(docs.length&&!d.sourceChanged,'stage_incomplete','缺少当前依据的完整设计。');
      const designDigest=hash(docs.map(x=>[x.id,x.text])),approved=input.approveImplementation===true;
      d=this.update(id,{stage:approved?'develop':'design',approvalReady:false,state:'ready',questions:[],roomNeedsCoordinate:true,planVersion:d.planVersion+1,
        decisions:[...d.decisions,{stage:'design',snapshotId:d.snapshotId,text:input.note,implementationAuthorized:approved,designDigest,at:Date.now()}]});
      if(!approved)this.w.findings.decision(d,input.requestKey,input.note,designDigest);
      if(approved){d=this.update(id,{implementationApproval:{basis:roomBasis(d),designDigest,artifactIds:docs.map(x=>x.id)}});this.update(id,{autoRelease:this.w.autoRelease.authorize(d,releaseIntent)});}
      return{id};
    },this.w.findings.options(d));
    if(!result.duplicate)this.w.track(this.schedule(id).catch(e=>this.block(id,e)));return this.w.view(id);
  }
  auxiliary(a) { return ['release','acceptance'].includes(a.stage)&&a.backend!=='local'; }
  coordinating(d,a) { return a.purpose==='coordinate'&&(this.auxiliary(a)?this.active(d.id).filter(x=>x.purpose==='coordinate').length===1:d.activeAttemptId===a.id); }
  holdsMainCoordinator(d,a) {
    const main=d.stageSessions?.[a.stage];
    return !this.auxiliary(a) && this.coordinating(d,a) && !a.roomTaskId && !a.roomMessageId && a.mode==='inspect' &&
      d.teamSnapshot?.members.find(m=>m.profile==='coordinator')?.memberId===a.memberId &&
      !!main && ['memberId','sessionId','backend','mode','model','cwd'].every(k=>main[k]===a[k]);
  }
  owns(id) { return this.db.get('delivery', id)?.executionMode === 'room/v1'; }
  row(id) { const d = this.w.readable(id); assertExecutable(d); requireValue(d.executionMode === 'room/v1' && teamHash(d.teamSnapshot?.members) === d.teamHash, 'invalid_team', '房间冻结团队无效。'); return d; }
  update(id, patch) { const d = this.row(id), row = this.db.update('delivery', id, d.revision, patch); this.w.changed(id); return row; }
  tasks(id) { return this.db.all('roomTask').filter(t => t.deliveryId === id); }
  messages(id) { return this.db.all('roomMessage').filter(m => m.deliveryId === id).sort((a, b) => a.seq - b.seq); }
  active(id) { return this.db.all('attempt').filter(a => a.deliveryId === id && a.active); }
  append(d, text, requestKey, senderId = 'host', extra = {}) {
    return this.db.atomic(()=>{ const seq = (this.messages(d.id).at(-1)?.seq ?? 0) + 1;
    return this.db.create('roomMessage', { deliveryId: d.id, seq, senderKind: senderId === 'host' ? 'host' : 'member', senderId, kind: 'fact', text, requestKey, createdAt: Date.now(), ...extra }); });
  }
  bound(a) {
    const d = a && this.db.get('delivery', a.deliveryId), member = d?.teamSnapshot?.members.find(m => m.memberId === a.memberId);
    return !!a?.active && d?.executionMode === 'room/v1' && d.active && member?.backend === a.backend && member.model === a.model && (a.basis === roomBasis(d) || this.inputs.equivalent(d,a) || a.purpose==='question'&&this.db.get('roomMessage',a.roomMessageId)?.recipientId===a.memberId) && a.stage === d.stage && a.roomEpoch === d.roomEpoch && a.generation === d.ownershipGeneration && this.db.ownership.valid(d.sourceKey, 'workflow', d.id, a.generation);
  }
  acceptedEvidence(d,a) {return this.bound(a) && !d.stopRequested && !a.stopRequested && !d.sourceChanged && !d.roomChange;}
  valid(id) { const a = this.db.get('attempt', id), d = a && this.db.get('delivery', a.deliveryId); if(a?.purpose==='checks')return this.stages.valid(a); return this.bound(a) && a.state !== 'unknown' && !d.stopRequested && !d.sourceChanged && !a.stopRequested && !(a.mode==='write'&&!a.submitted&&this.inputs.writeBarrier(d)) && !this.w.closed && !this.g.stopped; }
  roots(d, a) {
    if(a.purpose==='review')return [grantWorkspace(this.w.config,`${d.id}-${a.repoIndex}`,d.workspaces[a.repoIndex].path)];
    if(a.mode==='write')return [roomWorkspacePath(this.w.config,d.id,a.memberId,a.repoIndex)];
    if(d.stage==='develop'&&a.purpose==='question'){const own=Object.values(d.roomWorkspaces??{}).filter(ws=>ws.path===roomWorkspacePath(this.w.config,d.id,a.memberId,d.workspaces.findIndex(w=>w.root===ws.root))).map(ws=>grantRoomWorkspace(this.w.config,d.id,a.memberId,d.workspaces.findIndex(w=>w.root===ws.root),ws.path));return [...own,...d.workspaces.map((ws,i)=>grantWorkspace(this.w.config,`${d.id}-${i}`,ws.path))];}
    if(['develop','verify','release','acceptance'].includes(d.stage)&&['coordinate','question'].includes(a.purpose))return d.workspaces.map((ws,i)=>grantWorkspace(this.w.config,`${d.id}-${i}`,ws.path));
    if (!d.repositories.length) { requireValue(d.directoryMode && d.stage === 'analyze' && a.repoIndex === null, 'scope_missing', '未选择执行仓库。'); return [grantDirectory(this.w.config, d.project, d.directory)]; }
    return (['coordinate','question'].includes(a.purpose) ? d.repositories : [d.repositories[a.repoIndex]]).map(path => grantRepository(this.w.config, d.project, path));
  }
  agent(a) {
    const agent = this.g.agents.get(a.backend), member = this.row(a.deliveryId).teamSnapshot.members.find(m => m.memberId === a.memberId);
    requireValue(agent?.id === a.backend && agent.available && agent.capabilities?.inspect && member?.backend === a.backend && member.model === a.model, 'agent_unavailable', '冻结后端、模型或只读能力不可用，未调用原生接口。');
    return agent;
  }
  executionEvidence(a) {
    const nativeTurn=a.backend==='claude'&&this.db.store.claudeSession(a.sessionId?.slice(7))?.run_id,summary=nativeTurn&&this.db.store.runForTurn(a.sessionId,nativeTurn);
    if(summary?.purpose==='continuity-summary'&&summary.executionMode==='room/v1')return summary.executionGroup??null;
    // A new turn's evidence, even incomplete, must never fall back to an older
    // execution. The previous record only bridges the idle native row before
    // start persists the new turn identity.
    if (Object.hasOwn(a, 'executionEvidence')) return a.executionEvidence ?? null;
    if (a.turnId || !a.previousExecutionAttemptId) return null;
    const previous = this.db.get('attempt', a.previousExecutionAttemptId), run = previous && this.db.store.runRecord(previous.runId);
    if (!previous || previous.active || !terminal.has(previous.state) || !run?.executionEnded || run.attemptId !== previous.id || run.workflowId !== a.deliveryId || run.sessionId !== a.sessionId || run.turnId !== previous.turnId || !['deliveryId','sessionId','memberId','backend','model','stage','repoIndex','purpose','mode','cwd'].every(key => previous[key] === a[key])) return null;
    const evidence = previous.executionEvidence;
    return evidence?.turnId === previous.turnId && terminal.has(evidence.settledStatus) ? evidence : null;
  }
  context(sessionId) {
    const route = this.db.session(sessionId), a = route && this.db.get('attempt', route.attempt_id);
    if (!a) return { mode: 'inspect', active: false };
    const summary=this.db.store.runsForSession(sessionId).find(run=>run.purpose==='continuity-summary'&&run.executionMode==='room/v1'&&!run.executionEnded);
    if(summary){const op=this.db.store.continuation(summary.continuationId);return {mode:a.mode,queryCwd:a.cwd,queryRoots:a.queryRoots,runId:summary.turnId,active:this.valid(a.id)&&op?.state==='summarizing',acceptsRun:turnId=>this.db.store.runRecord(summary.id)?.turnId===turnId,managedExecution:{evidence:summary.turnId||summary.executionGroup?summary.executionGroup??null:this.executionEvidence(a),persist:evidence=>{const run=this.db.store.runRecord(summary.id);requireValue(!run.turnId||run.turnId===evidence.turnId,'stale_action','摘要结束证据身份不匹配。');this.db.store.updateRun(run.id,{executionGroup:evidence});}}};}
    const d=this.row(a.deliveryId),queryRoots=a.mode==='inspect'&&d.directoryMode&&d.scopeSelected&&a.stage==='analyze'&&a.repoIndex===null?d.repositories.map(path=>grantRepository(this.w.config,d.project,path)):a.queryRoots;
    return { ...this.w.findings.context(a), mode: a.mode, queryCwd: a.cwd, queryRoots, runId: a.turnId, active: this.valid(a.id), acceptsRun: turnId => this.valid(a.id) && this.db.get('attempt', a.id).turnId === turnId,
      managedExecution: { evidence: this.executionEvidence(a), persist: evidence => {
        const current = this.db.get('attempt', a.id);
        requireValue(current?.sessionId === sessionId && (!current.turnId || current.turnId === evidence.turnId), 'stale_action', '结束证据不属于当前成员轮次。');
        this.db.update('attempt', a.id, current.revision, { executionEvidence: evidence });
        this.db.store.updateRun(current.runId,{executionGroup:evidence});
      } } };
  }
  coordinatorBlocked(d) {
    const failed=this.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.purpose==='coordinate'&&a.stage===d.stage&&!a.active&&a.state==='failed'&&a.errorCode==='agent_unavailable'&&this.db.store.runRecord(a.runId)?.executionEnded).at(-1);
    // A confirmed same-identity recovery is a historical owner action, not a
    // completion receipt. Source adoption cannot undo that action; current
    // source/authorization gates are checked separately before every dispatch.
    return !!failed&&!this.db.all('artifact').some(proof=>proof.kind==='room_identity_recovery'&&proof.deliveryId===d.id&&proof.teamHash===d.teamHash&&proof.generation===failed.generation&&proof.attemptIds.includes(failed.id));
  }
  localCoordinatorBlock(d){return d.state==='blocked'&&d.errorCode==='agent_unavailable'&&this.coordinatorBlocked(d);}
  reserve(d, task, question) {
    return this.db.atomic(() => {
      d = this.row(d.id); this.w.guard(d);
      requireValue(!d.stopRequested && !d.sourceChanged && (!['paused', 'needs_decision', 'blocked'].includes(d.state)||(task||question)&&this.localCoordinatorBlock(d)||['release','acceptance'].includes(d.stage)&&!d.stopRequested), 'stale_action', '房间当前不能派发。');
      requireValue(task||question||!this.coordinatorBlocked(d),'recovery_required','原协调员离线失败须明确继续并核实同一身份后恢复。');
      const member = question ? d.teamSnapshot.members.find(m=>m.memberId===question.recipientId) : task ? d.teamSnapshot.members.find(m => m.memberId === task.memberId) : d.teamSnapshot.members.find(m => m.profile === 'coordinator');
      requireValue(member, 'invalid_team', '成员不存在。');
      const purpose = question ? 'question' : task?.kind ?? 'coordinate', repoIndex = task?.repoIndex ?? null;
      requireValue(!this.active(d.id).some(a => a.memberId === member.memberId && (purpose==='question'?a.purpose==='question':a.purpose!=='question')), 'session_busy', '成员已有在途任务。');
      const write=['implementation','repair','test'].includes(purpose);
      requireValue(write||['coordinate','analysis','design','question','review'].includes(purpose),'execution_unavailable','任务用途未启用。');
      if(write){requireValue(!this.inputs.writeBarrier(d),'message_pending','待分流消息暂停新写任务。');this.workspaces.assertApproved(d);requireValue(member.profile==='developer','role_forbidden','只有开发成员可写入。');}
      if (task) { task = this.db.get('roomTask', task.id); requireValue(task?.basis === roomBasis(d) && task.stage === d.stage && !task.activeAttemptId && ['planned', 'waiting_dependency'].includes(task.state) && task.dependencies.every(id => this.db.get('roomTask', id)?.state === 'accepted'), 'stale_action', '任务依赖或版本尚未就绪。'); }
      if(task){this.repairs.reserve(d,task);task=this.db.get('roomTask',task.id);}
      const ref=write&&this.repairs.findingFor(d,task);if(write&&d.businessRepair&&Object.values(d.businessRepair).some(b=>b.originalRepoIndex===repoIndex))requireValue(ref,'business_repair_blocked','修复必须属于协调员引用的原失败任务。');
      const a = this.db.create('attempt', { ...(ref?{repairRef:ref}:{}),deliveryId: d.id, ...methodFields(d,d.stage), executionMode: 'room/v1', memberId: member.memberId, model: member.model, backend: member.backend, purpose, mode: write ? 'write' : 'inspect', stage: d.stage, repoIndex,
        ...(purpose==='review'?{reviewRoundId:task.reviewRoundId,axis:task.axis}:{}), roomTaskId: task?.id ?? null, roomMessageId: question?.id ?? null, state: 'queued', active: true, submitted: false, snapshotId: d.snapshotId, materialDigest: d.materialDigest ?? null, basis: roomBasis(d), roomEpoch: d.roomEpoch, generation: d.ownershipGeneration,
        expectedPlanVersion: d.planVersion, maxSeq: this.messages(d.id).at(-1)?.seq ?? 0, output: '' });
      const roots = this.roots(d, a), saved = this.sessions.get(a);
      const finding=ref&&this.db.store.deliveryFindings.finding(ref.slice(7));const run = ref?this.w.business.createRun(d,a,finding,d.businessRepair[ref],roots[0]):this.g.runs.create({ source: 'workflow', executionMode: 'room/v1', workflowId: d.id, attemptId: a.id, project: d.project, backend: member.backend, model: member.model, access: a.mode, memberId: member.memberId, protected: false, state: 'queued', workspacePaths: roots, ...(saved ? { sessionId: saved.session_id } : {}), target: this.db.store.target(this.g.config.ownerOpenId) });
      this.db.update('attempt', a.id, a.revision, { runId: run.id, cwd: roots[0], queryRoots: roots });
      if (task) this.db.update('roomTask', task.id, task.revision, { activeAttemptId: a.id, state: 'queued' });
      if(question)this.db.update('roomMessage',question.id,question.revision,{activeAttemptId:a.id,state:'running'});
      this.update(d.id, { ...(!this.auxiliary(a)?{state:this.active(d.id).some(x=>x.state==='unknown')?'unknown':'running'}:{}), ...(task || question ? {} : { ...(!this.auxiliary(a)?{activeAttemptId:a.id}:{}),roomWakeSeq:a.maxSeq,roomNeedsCoordinate:false }) });
      return { attempt: this.db.get('attempt', a.id), run };
    });
  }
  enqueue(reservation) {
    if(reservation.run.businessCandidate){const work=async()=>{const a=reservation.attempt,d=this.row(a.deliveryId);await this.w.sourceCurrent(d);requireValue(this.valid(a.id),'stale_action','原协调任务已变化。');const current=this.row(d.id);this.w.business.roomWriter(current,this.db.get('attempt',a.id));const prepared=this.workspaces.prepare(current,a);this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,prepared);await this.w.business.execute(reservation.run);};this.w.track(work().catch(e=>{this.g.runs.finish(reservation.run.id,'cancelled');this.w.business.closeAttempt(reservation.run,e);}));return;}
    try { const job = this.g.runs.schedule(reservation.run, () => this.launch(reservation.attempt.id), () => this.valid(reservation.attempt.id)); this.w.track(job.done.catch(error => this.fail(reservation.attempt.id, error))); }
    catch (error) { this.w.track(this.fail(reservation.attempt.id, Object.assign(error, { submitted: false }))); }
  }
  async schedule(id) {
    let d = this.row(id); this.w.guard(d);
    if(d.roomChange){await this.inputs.advance(id);this.recovery.settle(id);d=this.row(id);if(d.roomChange)return;}
    if(['release','acceptance'].includes(d.stage)){
      if(d.stopRequested||d.sourceChanged||this.coordinatorBlocked(d))return;
      await this.w.sourceCurrent(d);d=this.row(id);
      for(const m of this.messages(id).filter(m=>m.classification==='question'&&m.state==='queued'&&!m.activeAttemptId))if(!this.active(id).some(a=>a.memberId===m.recipientId&&a.purpose==='question'))this.enqueue(this.reserve(d,null,m));
      if(!this.active(id).some(a=>a.purpose==='coordinate')&&(this.inputs.pending(id).length||d.roomNeedsCoordinate&&this.messages(id).some(m=>m.senderKind==='user'&&m.seq>d.coordCursor)))this.enqueue(this.reserve(this.row(id)));return;
    }
    if(!['analyze','design','develop','verify'].includes(d.stage)||d.stage==='develop'&&d.implementationApproval?.basis!==roomBasis(d)){this.block(id,new WorkbenchError('execution_unavailable','此阶段的工作区与验收执行能力尚未启用。'));return;}
    if (d.stopRequested || d.sourceChanged || ['paused', 'needs_decision'].includes(d.state)||d.state==='blocked'&&!this.localCoordinatorBlock(d)) return;
    await this.w.sourceCurrent(d); d = this.row(id);
    if(d.stage==='develop'){
      d=this.workspaces.ensure(d);
      if(d.autoRelease?.enabled&&d.autoRelease.mode==='test_pipeline')d=await this.w.autoRelease.test.beforeDevelopment(d);
      for(const intent of this.integrations.live(d).filter(i=>i.state==='applying')){try{this.integrations.apply(intent.id);}catch{/* Original unknown intent holds its resources. */}}
      d=this.row(id);
    }
    if(d.stage==='verify'&&!this.active(id).length){if(this.stages.schedule(d))return;}
    const tasks = this.tasks(id), ready = tasks.filter(t => t.stage === d.stage && t.basis === roomBasis(d) && ['planned', 'waiting_dependency'].includes(t.state) && !t.activeAttemptId && t.dependencies.every(key => tasks.find(x => x.id === key)?.state === 'accepted'));
    for (const task of ready) {
      if(this.integrations.live(d).some(i=>i.targets.some(target=>target.repoIndex===task.repoIndex)))continue;
      if (!['analysis', 'design','implementation','repair','test','review'].includes(task.kind)) continue;
      if(['implementation','repair','test'].includes(task.kind)&&this.inputs.writeBarrier(this.row(id)))continue;
      if (!this.active(id).some(a => a.memberId === task.memberId&&a.purpose!=='question')){try{this.enqueue(this.reserve(this.row(id), task));}catch(error){if(error.code!=='retry_exhausted')throw error;const current=this.db.get('roomTask',task.id);this.db.update('roomTask',task.id,current.revision,{state:'blocked',repairBudgetAttention:true});const group=(current.inheritedRepairGroupIds??[]).map(id=>this.db.get('artifact',id)).find(g=>g.attempts>=3||g.noProgress>=2);if(group)this.repairs.attend(this.row(id),group);}}
    }
    for(const m of this.messages(id).filter(m=>m.classification==='question'&&m.state==='queued'&&!m.activeAttemptId))if(!this.active(id).some(a=>a.memberId===m.recipientId&&a.purpose==='question'))this.enqueue(this.reserve(this.row(id),null,m));
    if (this.active(id).some(a => a.purpose === 'coordinate')) return;
    d = this.row(id);if(this.coordinatorBlocked(d)||['paused','blocked','needs_decision'].includes(d.state))return;
    if (d.roomNeedsCoordinate !== false || this.messages(id).some(m=>m.seq>(d.roomWakeSeq??-1)&&!(d.roomWakeIgnore??[]).includes(m.seq))) this.enqueue(this.reserve(d));
  }
  async launch(id) {
    let a = this.db.get('attempt', id), d = this.row(a.deliveryId);
    requireValue(this.valid(id), 'stale_action', '运行意图已变化。');
    this.agent(a);
    assertMethodCurrent(d,a);
    await this.w.sourceCurrent(d); requireValue(this.valid(id), 'stale_action', '需求依据已变化。');
    d = await this.w.loadDocuments(id);
    a = this.db.update('attempt', id, this.db.get('attempt', id).revision, { basis: roomBasis(d), materialDigest: d.materialDigest ?? null });
    requireValue(this.valid(id), 'stale_action', '材料采用后运行已变化。');
    if(a.mode==='write'){
      const prepared=this.workspaces.prepare(d,a);a=this.db.update('attempt',a.id,a.revision,prepared);d=this.row(d.id);
    }
    const roots = this.roots(d, a), saved = this.sessions.get(a), cwd = saved?.cwd ?? roots[0];
    if(saved&&a.purpose==='coordinate'&&['develop','verify','release','acceptance'].includes(a.stage))this.w.sessionDirectory(d,a.stage,cwd);
    if(a.mode==='write')grantRoomWorkspace(this.w.config,d.id,a.memberId,a.repoIndex,cwd);
    else if(saved&&!['develop','verify','release','acceptance'].includes(d.stage))this.w.sessionDirectory(d,a.stage,cwd);
    a = this.db.update('attempt', id, a.revision, { cwd, queryRoots: roots });
    a = await this.sessions.prepare(a, cwd);
    await this.w.sourceCurrent(this.row(d.id)); requireValue(this.valid(id), 'stale_action', '提交前依据已变化。');
    d = this.row(d.id); a = this.db.get('attempt', id);
    const agent = this.agent(a);
    assertMethodCurrent(d,a);
    a = this.db.update('attempt', id, a.revision, { expectedPlanVersion: d.planVersion, maxSeq: this.messages(d.id).at(-1)?.seq ?? 0, state: 'submitting', submitted: true });
    const prompt = a.purpose==='review'?this.w.reviews.roomPrompt(d,a):roomPrompt(d, a, this.db.get('snapshot', d.snapshotId), this.tasks(d.id), this.w.artifacts(d.id), this.messages(d.id), this.db.all('roomIntegration').filter(i=>i.deliveryId===d.id),a.purpose==='coordinate'?this.repairs.failures(d):[]);
    const text=this.continuity.firstPrompt(a,prompt);
    await this.g.submitTurn(a.sessionId, accepted => agent.start(a.sessionId, [{ type: 'text', text }], accepted, a.model), null, this.db.store.runRecord(a.runId));
  }
  accepted(record, sessionId, turnId) {
    if(this.continuity.accepted(record,sessionId,turnId))return;
    const a = this.db.get('attempt', record.attemptId);
    requireValue(a?.active && a.runId === record.id && a.sessionId === sessionId && (!a.turnId || a.turnId === turnId), 'stale_action', '原生轮次不属于当前成员意图。');
    this.db.update('attempt', a.id, a.revision, { turnId, state: this.valid(a.id)?'running':'unknown',...this.w.findings.acceptedTurn(a,record,turnId) });
    if(this.row(a.deliveryId).stopRequested||a.stopRequested)this.w.track(this.recovery.stop(this.db.get('attempt',a.id)).then(()=>this.recovery.settle(a.deliveryId)).catch(error=>this.fail(a.id,error)));
  }
  async event(agent, event) {
    await this.g.submissions.get(event.sessionId);
    if(await this.continuity.event(agent,event))return;
    const route = this.db.session(event.sessionId), a = route && this.db.get('attempt', route.attempt_id);
    if (!a?.active || a.backend !== agent.id || a.turnId !== event.runId || a.sessionId !== event.sessionId) return;
    if (event.type === 'message') { requireValue(typeof event.text === 'string' && Buffer.byteLength(event.text) <= 1024 * 1024, 'output_limit', '输出超过保存限制。'); this.db.update('attempt', a.id, a.revision, { output: event.text }); return; }
    if (event.type !== 'completed') return;
    if (this.completions.has(a.id)) return this.completions.get(a.id);
    const pending = this.complete(a.id, event); this.completions.set(a.id, pending);
    try { await pending; } finally { this.completions.delete(a.id); }
  }
  artifact(d, a, doc) {
    return this.db.create('artifact', { deliveryId: d.id, attemptId: a.id, roomTaskId: a.roomTaskId, memberId: a.memberId, stage: d.stage, kind: doc.kind, basis: a.basis, snapshotId: d.snapshotId, materialDigest: d.materialDigest ?? null, summary: doc.summary, text: doc.document, valid: true });
  }
  adoptScope(d, repositories) {
    if (repositories === undefined) return d;
    requireValue(d.directoryMode && d.stage === 'analyze' && !d.scopeSelected, 'invalid_repository', '只有目录模式分析可以采用仓库范围。', 400);
    const roots = this.w.scopeRepositories(d, repositories);
    return this.update(d.id, { repositories: roots, scopeSelected: true, planVersion: d.planVersion + 1 });
  }
  acceptPlan(d, a) {
    return this.db.operation('room-plan:' + d.id, hash([a.sessionId, a.turnId]), { output: a.output }, () => {
      requireValue(this.bound(a) && this.coordinating(d,a), 'stale_action', '协调身份或轮次已变化。');
      let plan;try { plan = validatePlan(a.output, { delivery: d, attempt: a, tasks: this.db.all('roomTask'), artifacts: this.w.artifacts(d.id), messages: this.messages(d.id), attempts: this.db.all('attempt') }); } catch(error) {error.planProtocolRejected=error instanceof SyntaxError || protocolFailure(error.code);throw error;}
      // Validate filesystem scope and stage predicates before the first write.
      for (const c of plan.commands) {
        if (c.repositories !== undefined) { requireValue(d.directoryMode && !d.scopeSelected && d.stage === 'analyze', 'invalid_repository', '当前阶段不能采用范围。'); this.w.scopeRepositories(d, c.repositories); }
        if (c.type === 'propose_stage_done') this.stages.idle(d,a.id);
      }
      const ownSeqs=[];
      for (const [index, c] of plan.commands.entries()) {
        const key = hash([a.turnId, index]);
        if (c.type === 'put_task') {
          const old = this.db.get('roomTask', c.taskId);const budget=this.repairs.plan(this.row(d.id),old,c);const { type, taskId, ...task } = c;
          this.db.save('roomTask', { ...old, ...task, ...budget, id: taskId, deliveryId: d.id, state: 'planned', basis: a.basis, createdAt: old?.createdAt ?? Date.now() }, old?.revision);
          ownSeqs.push(this.append(d, `已保存任务 ${taskId}`, key).seq);
        } else if(c.type==='request_review'){const round=this.w.reviews.requestRoom(this.row(d.id),c);ownSeqs.push(this.append(d,'正式独立审核 '+round.id,key).seq);}
        else if(c.type==='request_integration') { const intent=this.integrations.reserve(this.row(d.id),c.candidateIds,c.expectedIntegrationBasis);ownSeqs.push(this.append(d,'整合意图 '+intent.id, key).seq); }
        else if(c.type==='request_retry') {this.repairs.retry(this.row(d.id),c);ownSeqs.push(this.append(d,'原任务修复 '+c.taskId,key).seq);}
        else if(c.type==='resolve_message'){const question=plan.commands.find(x=>x.type==='ask_owner');this.inputs.resolve(this.row(d.id),c.classification==='change'&&question?{...c,classification:'needs_clarification',reason:question.question}:c);ownSeqs.push(this.append(d,'消息已分流：'+c.messageId,key).seq);}
        else if (c.type === 'publish_document') { const doc = this.artifact(d, a, c); ownSeqs.push(this.append(d, `已保存完整文档 ${doc.id}`, key).seq); d = this.adoptScope(this.row(d.id), c.repositories); }
        else if (c.type === 'ask_owner') { this.update(d.id, { ...(!this.auxiliary(a)?{state:'needs_decision'}:{}), questions: [...new Set([...(this.row(d.id).questions ?? []), c.question])], summary: plan.summary }); ownSeqs.push(this.append(d, c.question, key).seq); }
        else if (c.type === 'propose_stage_done') this.stages.propose(this.row(d.id),a,c);
      }
      const current = this.row(d.id);
      this.update(d.id, { coordCursor: plan.consumedThroughSeq, planVersion: current.planVersion + (plan.commands.some(c => ['put_task','request_retry'].includes(c.type)) ? 1 : 0), invalidPlans: plan.commands.length ? 0 : current.invalidPlans ?? 0, invalidPlanBasis: a.basis, ...(plan.commands.length ? { lastPlanRejection: null } : {}), summary: plan.summary,
        roomWakeSeq: a.maxSeq, roomWakeIgnore: ownSeqs, ...(plan.commands.length&&this.inputs.pending(d.id).some(m=>m.seq<=a.maxSeq)?{roomNeedsCoordinate:true}:{}), ...(plan.commands.some(c => c.type === 'publish_document') ? { roomNeedsCoordinate: true } : {}) });
      return { accepted: true };
    });
  }
  acceptResult(d, a) {
    const task = this.db.get('roomTask', a.roomTaskId);
    requireValue(task?.activeAttemptId === a.id && task.memberId === a.memberId && task.deliveryId === d.id, 'stale_action', '成员结果不属于当前任务。');
    const result = validateResult(a.output, { delivery: a.basis===roomBasis(d)?d:{...d,roomEvidenceBasis:a.basis}, attempt: a, task, artifacts: this.w.artifacts(d.id) });
    const success = result.status === 'completed' && !result.questions.length && !result.blockers.length;
    for (const doc of result.documents) requireValue(doc.repositories === undefined, 'invalid_protocol', '成员仓库范围使用顶层 repositories。', 400);
    if (success && result.repositories !== undefined) { requireValue(d.directoryMode && !d.scopeSelected && d.stage === 'analyze', 'invalid_repository', '当前任务不能采用仓库范围。'); this.w.scopeRepositories(d, result.repositories); }
    const documents = result.documents.map(doc => this.artifact(d, a, doc));
    requireValue(!success || task.expectedArtifacts.every(kind => documents.some(doc => doc.kind === kind) || result.artifactRefs.some(id => { const doc = this.db.get('artifact', id); return doc.kind === kind && doc.basis === a.basis && doc.valid; })), 'artifact_missing', '任务缺少要求的完整产物。');
    const candidate=success&&a.mode==='write'?this.workspaces.candidate(this.row(d.id),a,result):null;
    this.db.update('roomTask', task.id, task.revision, { ...(candidate?{activeCandidateId:candidate.id}:{}),state: success ? candidate?'reported':'accepted' : result.status === 'failed' ? 'failed' : 'blocked', activeAttemptId: null, resultArtifactIds: documents.map(doc => doc.id), proposedRepositories: result.repositories ?? null, summary: result.summary });
    // Blockers and member-authored documents are not host receipts. Concrete
    // command, protocol and review failures are captured by their own owners.
    this.append(d, result.summary, hash([a.turnId, 'result']), a.memberId);
    if(success)this.adoptScope(this.row(d.id), result.repositories);
    if (result.questions.length) this.update(d.id, { state: 'needs_decision', questions: result.questions });
  }
  closureOwner(original,d) {
    const a=this.recovery.sameActiveOperation(original);
    if(a?.purpose==='coordinate'&&!this.auxiliary(a)&&a.roomEpoch!==d.roomEpoch&&(d.stopRequested||a.stopRequested))
      requireValue(this.holdsMainCoordinator(d,a),'stale_action','原协调员不再持有阶段会话，未收拢。');
    return a;
  }
  async complete(id, event) {
    let a = this.db.get('attempt', id);
    try { requireValue(!a.pendingCodexReceipts?.length,'execution_children_unknown','缺少原检查的持久化回执。');await assertAgentExecutionEnded(this.g.agents.get(a.backend), a); }
    catch (error) { await this.fail(id, Object.assign(error, { uncertain: true }),a); return; }
    const opts=this.w.findings.options(this.row(a.deliveryId));let invalid = false;
    const settled=this.db.atomic(() => {
      let d = this.row(a.deliveryId), error;
      a=this.closureOwner(a,d);if(!a)return false;
      if(['interrupted','cancelled'].includes(event.status)&&(d.stopRequested||a.stopRequested)&&this.bound({...a,roomEpoch:d.roomEpoch})){this.recovery.completeStopped(d,a,event.status);return true;}
      const retainedMember=a.purpose!=='coordinate'&&(a.roomTaskId||a.roomMessageId)&&this.bound({...a,roomEpoch:d.roomEpoch});
      if ((!this.bound(a)&&!retainedMember) || d.sourceChanged || a.purpose==='coordinate'&&(d.stopRequested||d.roomChange)) error = new WorkbenchError('stale_action', '原结果依据已过期，保留但不采用。');
      else if (event.status !== 'completed') error = new Error(event.error?.message ?? '成员原运行未成功。');
      else {
        // A savepoint keeps valid terminal evidence while rejecting the entire
        // protocol batch, including documents and scope adoption, on any error.
        this.db.store.db.exec('SAVEPOINT room_output');
        try { this.w.sourceIdentity(d); if (a.purpose === 'coordinate') this.acceptPlan(d, a); else if(a.purpose==='question')this.inputs.answer(d,a);else if(a.purpose==='review')this.w.reviews.completeRoom(d,a);else this.acceptResult(d, a);
          if(d.roomChange&&a.roomTaskId){const task=this.db.get('roomTask',a.roomTaskId);this.db.update('roomTask',task.id,task.revision,{retainedState:task.state,state:'retained'});}
          this.db.store.db.exec('RELEASE room_output'); }
        catch (e) { this.db.store.db.exec('ROLLBACK TO room_output'); this.db.store.db.exec('RELEASE room_output'); if(e.findingWriteFailed)throw e;error = e; }
      }
      d = this.row(d.id);
      if(opts && error && this.acceptedEvidence(d,a)) {
        if(a.purpose==='coordinate' && error.planProtocolRejected)this.w.findings.record(d,a,{kind:'room-plan',factId:a.id},'plan_accepted','plan_rejected',[a.expectedPlanVersion,error.code,hash(a.output)]);
        else if(a.purpose!=='coordinate' && (error instanceof SyntaxError || error.invalidReviewResult || protocolFailure(error.code)))this.w.findings.record(d,a,{kind:a.roomTaskId?'room-task':'stage',factId:a.id},'valid_result','invalid_result',[a.purpose,error.code,hash(a.output)]);
      }
      this.db.update('attempt', a.id, this.db.get('attempt', a.id).revision, { active: false, state: error ? 'failed' : 'completed', errorCode:error?.code??(error?'native_failed':null), error: error ? this.g.safeError(error) : null });
      this.db.store.updateRun(a.runId, { executionEnded: true });
      if (a.roomTaskId && error) { const t = this.db.get('roomTask', a.roomTaskId); this.db.update('roomTask', t.id, t.revision, { state: 'failed', activeAttemptId: null, error: this.g.safeError(error) }); this.append(d, '成员结果未采用：' + this.g.safeError(error), hash([a.turnId, 'failure']), a.memberId); }
      if(a.roomMessageId&&error){const m=this.db.get('roomMessage',a.roomMessageId);this.db.update('roomMessage',m.id,m.revision,{activeAttemptId:null,state:'failed',failureAttemptId:a.id});this.append(d,'问答失败，原回答和会话保留：'+this.g.safeError(error),hash([a.id,'question-failure']),a.memberId);}
      if (a.purpose === 'coordinate' && error) {
        invalid = event.status === 'completed' && !['stale_action', 'plan_changed', 'basis_changed', 'identity_changed', 'source_changed'].includes(error.code);
        const count = invalid ? (d.invalidPlanBasis === a.basis ? d.invalidPlans ?? 0 : 0) + 1 : d.invalidPlans ?? 0;
        const refresh = error.code === 'plan_changed', retry = refresh || invalid && count < 3;
        this.update(d.id, { ...(!this.auxiliary(a)?{activeAttemptId:null}:{}), invalidPlans: count, invalidPlanBasis: a.basis, error: this.g.safeError(error),
          lastPlanRejection: { attemptId: a.id, sessionId: a.sessionId, turnId: a.turnId, basis: a.basis, expectedPlanVersion: a.expectedPlanVersion, code: error.code ?? 'invalid_protocol', reason: this.g.safeError(error) },
          ...(!this.auxiliary(a)?{state:retry?'ready':'needs_decision'}:{}), roomNeedsCoordinate: retry, ...(!refresh && count >= 3 ? { questions: ['同一依据下连续三次协调输出无效，请核对原错误。'] } : {}) });
      } else {
        const waiting = ['needs_decision', 'blocked', 'paused','verified','completed','published'].includes(d.state);
        this.update(d.id, { ...(a.purpose === 'coordinate' && d.activeAttemptId === a.id ? { activeAttemptId: null } : {}), state: this.auxiliary(a)?d.state:waiting ? d.state : this.active(d.id).some(x=>x.id!==a.id&&x.state==='unknown')?'unknown':'ready' });
      }
      if(a.roomTaskId&&a.mode==='write'&&(error||['failed','blocked'].includes(this.db.get('roomTask',a.roomTaskId).retainedState??this.db.get('roomTask',a.roomTaskId).state))){try{this.workspaces.retain(this.row(d.id),this.db.get('attempt',a.id));}catch{/* Uncapturable changes remain preserved and block safe repair. */}}
      if(a.purpose==='review')this.w.reviews.settleRoom(this.row(d.id));
      if(a.roomTaskId&&a.purpose!=='review'){this.repairs.record(this.row(d.id),this.db.get('attempt',a.id));for(const id of this.db.get('roomTask',a.roomTaskId).inheritedRepairGroupIds??[])this.repairs.recordInherited(this.row(d.id),this.db.get('attempt',a.id),id);}
      if(a.roomMessageId)this.repairs.recordQuestion(this.row(d.id),this.db.get('attempt',a.id));
      this.recovery.settle(d.id);
      return true;
    },opts);
    if(!settled)return;
    // Only release the actual Runs slot after durable terminal evidence. The
    // next coordinator/member never waits for a slot held by its predecessor.
    this.g.runs.finish(a.runId, this.db.get('attempt', id).state);
    if(a.sessionId){this.g.forget(a.sessionId,a.turnId);this.db.store.finishTurn(a.sessionId,a.turnId);await this.g.continuityOwners.reconcileHistorical(a.sessionId);}
    if(this.row(a.deliveryId).state==='verified'&&this.row(a.deliveryId).autoRelease?.enabled&&!this.w.closed)this.w.track(this.w.autoRelease.run(a.deliveryId));
    if (!this.w.closed) this.w.track(this.schedule(a.deliveryId).catch(error => this.block(a.deliveryId, error)));
  }
  block(id, error) { const d = this.row(id); if (!this.active(id).length) this.update(id, { state: 'blocked', error: this.g.safeError(error), errorCode: error.code ?? null }); }
  async fail(id, error, originalClosure) {
    let a = this.db.get('attempt', id); if (!a?.active) return;
    if(error.findingWriteFailed || error.code==='delivery_write_busy')throw error;
    if(a.purpose==='checks')return this.stages.fail(id,error);
    if (error.nativeAccepted && error.nativeSessionId === a.sessionId && typeof error.nativeTurnId === 'string') {
      this.db.store.updateRun(a.runId, { sessionId: a.sessionId, turnId: error.nativeTurnId });
      a = this.db.update('attempt', a.id, a.revision, { turnId: error.nativeTurnId, submitted: true });
    }
    if(error.submitted===false&&!a.turnId&&!error.nativeAccepted&&!error.uncertain)a=this.db.update('attempt',a.id,a.revision,{submitted:false});
    if(!a.submitted&&!a.turnId&&!error.uncertain&&a.state==='queued'&&(error.code==='stale_action'||error.status==='cancelled')){this.recovery.cancelUnsent(a);this.recovery.settle(a.deliveryId);return;}
    const unknown = a.submitted || a.state === 'creating' || error.uncertain,globalDecision=this.repairs.requiresGlobalDecision(error.code);
    const saved=this.db.atomic(() => {
      if(originalClosure&&!this.closureOwner(originalClosure,this.row(originalClosure.deliveryId)))return false;
      if(!unknown && this.w.findings.options(this.row(a.deliveryId)) && error.status!=='cancelled' && this.valid(a.id) && (protocolFailure(error.code)||error.code==='unexpected_commit'))this.w.findings.record(this.row(a.deliveryId),a,{kind:a.roomTaskId?'room-task':'stage',factId:a.id},'valid_result','invalid_result',[a.purpose,error.code]);
      this.db.update('attempt', a.id, a.revision, { active: !!unknown, state: unknown ? 'unknown' : 'failed', errorCode:error.code??'native_failed', error: this.g.safeError(error) });
      if (a.roomTaskId) { const task = this.db.get('roomTask', a.roomTaskId); this.db.update('roomTask', task.id, task.revision, { state: unknown ? 'unknown' : 'failed', activeAttemptId: unknown ? a.id : null }); }
      if(a.roomMessageId&&!unknown){const m=this.db.get('roomMessage',a.roomMessageId);this.db.update('roomMessage',m.id,m.revision,{state:'failed',activeAttemptId:null,failureAttemptId:a.id});this.append(this.row(a.deliveryId),'问答未能执行：'+this.g.safeError(error),hash([a.id,'question-failure']),a.memberId);}
      if (!unknown) this.db.store.updateRun(a.runId, { executionEnded: true });
      this.update(a.deliveryId, { state: this.auxiliary(a)?this.row(a.deliveryId).state:unknown ? 'unknown' : globalDecision?(a.purpose==='coordinate'?'blocked':'needs_decision'):this.row(a.deliveryId).state==='needs_decision'?'needs_decision':(a.roomTaskId||a.roomMessageId)?'ready':'blocked', roomNeedsCoordinate:!globalDecision&&!!(a.roomTaskId||a.roomMessageId),...(globalDecision?{roomAttention:null,questions:['原身份、授权或会话尚未恢复，请先处理原权限缺项。']} : {}), errorCode:error.code??null, error: this.g.safeError(error), ...(a.purpose === 'coordinate'&&!this.auxiliary(a) ? { activeAttemptId: unknown ? a.id : null } : {}) });
      return true;
    },this.w.findings.options(this.row(a.deliveryId)));
    if(!saved)return;
    if(a.purpose==='review'&&!unknown)this.w.reviews.settleRoom(this.row(a.deliveryId));
    if(!unknown&&error.code==='agent_unavailable')this.repairs.unavailable(this.row(a.deliveryId),this.db.get('attempt',a.id));
    this.g.runs.finish(a.runId, unknown ? 'unknown' : 'failed');
    if((a.roomTaskId||a.roomMessageId||a.purpose==='coordinate'&&error.code==='agent_unavailable')&&!unknown){this.db.atomic(()=>{if(a.roomTaskId){this.append(this.row(a.deliveryId),'成员明确失败：'+this.g.safeError(error),hash([a.id,'failure']),a.memberId);if(a.purpose!=='review')this.repairs.record(this.row(a.deliveryId),this.db.get('attempt',a.id));}else if(a.roomMessageId&&!globalDecision)this.repairs.recordQuestion(this.row(a.deliveryId),this.db.get('attempt',a.id));});this.w.track(this.schedule(a.deliveryId).catch(e=>this.block(a.deliveryId,e)));}
  }
  authorizeAttempt(a) {
    const d=this.row(a.deliveryId);
    if(a.mode==='write'){
      const saved=d.roomWorkspaces?.[`${a.memberId}:${a.repoIndex}`];
      requireValue(saved?.path===a.cwd,'session_unavailable','原成员工作区登记缺失或不匹配。');
      return grantRoomWorkspace(this.w.config,d.id,a.memberId,a.repoIndex,a.cwd);
    }
    // Scope adoption narrows queryRoots; it does not relocate an existing
    // native session. Only its immutable registry may authorize the original
    // directory cwd, separately from the current project-query capability.
    if(d.directoryMode&&a.stage==='analyze'&&a.repoIndex===null&&a.cwd===d.directory){
      const saved=this.sessions.get(a),main=d.stageSessions?.[a.stage];
      requireValue(saved?.session_id===a.sessionId&&saved.delivery_id===d.id&&saved.member_id===a.memberId&&saved.stage===a.stage&&saved.repo_index===null&&saved.purpose===a.purpose&&saved.mode===a.mode&&saved.model===a.model&&saved.cwd===a.cwd,'session_unavailable','原范围分析会话登记不匹配。');
      if(a.purpose==='coordinate')requireValue(main?.sessionId===a.sessionId&&main.memberId===a.memberId&&main.backend===a.backend&&main.mode===a.mode&&main.model===a.model&&main.cwd===a.cwd,'session_unavailable','原阶段主会话登记不匹配。');
      return grantDirectory(this.w.config,d.project,d.directory);
    }
    if(a.purpose==='coordinate'&&['develop','verify','release','acceptance'].includes(a.stage)){const saved=this.sessions.get(a);requireValue(saved?.session_id===a.sessionId&&saved.cwd===a.cwd,'session_unavailable','原协调会话绑定缺失。');return this.w.sessionDirectory(d,a.stage,a.cwd);}
    const roots=this.roots(d,a);requireValue(roots.includes(a.cwd),'session_unavailable','原只读会话目录不属于本轮范围。');return a.cwd;
  }
  async inspectAttempt(a) {requireValue(!a.repairRef,'business_repair_blocked','隔离候选不能作为原生成员会话接管。');
    const continuation=this.continuity.pending(a);if(continuation)return this.continuity.inspect(continuation.id);
    if(a.purpose==='checks')return this.stages.inspect(a);
    if(a.stage==='acceptance'&&a.backend==='local')return this.w.acceptance.inspect(a);
    this.authorizeAttempt(a);
    requireValue(a.sessionId, 'creation_unknown', '原创建结果未确认，不能新建会话。');
    const agent = this.g.agents.get(a.backend), thread = await this.w.findings.readTurn(agent,a), turn = thread?.turns?.find(t => t.id === a.turnId);
    requireValue(thread?.id === a.sessionId && thread.cwd === a.cwd, 'session_unavailable', '原会话身份未确认。');
    if(!a.submitted&&thread.status?.type==='idle'&&!this.g.activeTurn(thread)){this.recovery.cancelUnsent(a);this.recovery.settle(a.deliveryId);return;}
    if (turn && terminal.has(turn.status)) {
      const output = turn.items?.filter(x => x.type === 'agentMessage').at(-1)?.text;
      if (output) this.db.update('attempt', a.id, this.db.get('attempt', a.id).revision, { output });
      await this.event(agent, { type: 'completed', sessionId: a.sessionId, runId: a.turnId, status: turn.status, error: turn.error });
    }
  }
  recover() {
    this.integrations.recover(); this.workspaces.recover();
    for (let a of this.db.all('attempt').filter(a => this.owns(a.deliveryId)&&!a.repairRef&&!(a.stage==='acceptance'&&a.backend==='local'))) {
      const run = this.db.store.runRecord(a.runId); if (!run) continue;
      if(this.continuity.pending(a))continue;
      if(a.sessionId){try{this.authorizeAttempt(a);}catch(error){a=this.db.update('attempt',a.id,a.revision,{error:this.g.safeError(error)});}}
      if(a.purpose==='checks'&&a.active){this.stages.fail(a.id,Object.assign(Error('服务重启，核实原宿主检查，不自动重发。'),{uncertain:!!a.pendingCheck||a.submitted||!!a.commandPid&&!a.commandEnded}));continue;}
      if (!a.active) { if(a.state==='cancelled'&&!a.submitted&&!a.turnId)this.recovery.cancelUnsent(a);else if (run.executionEnded && terminal.has(a.state)) this.g.runs.finish(run.id, a.state); continue; }
      const unknown = a.submitted || a.state === 'creating' || a.state === 'unknown'||!!a.commandPid&&!a.commandEnded;
      if(!unknown)this.recovery.cancelUnsent(a);
      else {
        this.db.update('attempt',a.id,a.revision,{state:'unknown',active:true});
        if(a.roomTaskId){const task=this.db.get('roomTask',a.roomTaskId);this.db.update('roomTask',task.id,task.revision,{state:'unknown',activeAttemptId:a.id});}
        this.g.runs.finish(run.id,'unknown');
      }
    }
    for(const d of this.db.all('delivery').filter(d=>d.executionMode==='room/v1'&&d.active&&canExecute(d)))this.recovery.settle(d.id,{restart:true});
  }
}
