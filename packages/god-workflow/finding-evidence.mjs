import { deliveryObservationAllowed, deliverySummaryValue } from '../../src/delivery-evolution-policy.mjs';
import { requireValue } from '../god-core/errors.mjs';
import { contextInstanceId } from '../../src/agents/context-health.mjs';
import { hash } from './store.mjs';

// This adapter only describes facts accepted by their owning workflow. It does
// not interpret prose, attribute faults, or schedule anything.
export class FindingEvidence {
  constructor(workflow) { this.w = workflow; }
  options(d) { return deliveryObservationAllowed(this.w.config, d?.project) ? {deliveryFindings:true} : undefined; }
  write(d, fn) { const options=this.options(d); return options ? this.w.db.atomic(fn, options) : fn(); }
  record(d, a, origin, expected, actual, basis, {stage=a?.stage??d.stage, artifactId, proof, notify=false}={}) {
    if (!this.options(d)) return;
    try {
      const result=this.w.db.store.deliveryFindings.observe({deliveryId:d.id, stage,
        ...(a && {attemptId:a.id}), ...(artifactId && {artifactId}), origin, expected, actual,
        basisDigest:hash([a?.snapshotId ?? d.snapshotId, a?.materialDigest ?? d.materialDigest ?? null, a?.basis ?? null, basis])}, proof);
      if (notify && result.status==='created') this.w.changed(d.id,result.observation.eventKey);
      return result.status==='created' || result.status==='duplicate';
    } catch (error) {
      // This is a storage failure, not a malformed agent report. Never turn it
      // into a failed plan/attempt or acknowledge an executed command as saved.
      error.findingWriteFailed=true; throw error;
    }
  }
  review(d,a,artifact,result) {
    if(!this.options(d))return;
    if (result?.verdict==='changes' && artifact.valid) this.record(d,a,{kind:'review',factId:artifact.id},'review_passed','review_returned',
      [a.axis,a.repoIndex,artifact.codeSnapshot,artifact.reviewRoundId ?? a.parentAttemptId,hash(result.document)],{artifactId:artifact.id,notify:true});
  }
  decision(d,key,note,basis) {
    if(!this.options(d))return;
    this.record(d,null,{kind:'decision',factId:hash([d.id,'decide',key])},'decision_applied','decision_returned',[basis,hash(note)]);
  }
  assertion(d,a,report,scenario,ordinal,artifactId) {
    if (scenario.passed!==false) return;
    const http=value=>{
      if (value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===1 && Object.hasOwn(value,'httpStatus')) value={kind:'http_status',value:value.httpStatus};
      return value?.kind==='http_status' && deliverySummaryValue('actual',value);
    };
    const expected=http(scenario.expected),actual=http(scenario.actual),typed=expected&&actual&&expected.value!==actual.value;
    this.record(d,a,{kind:'stage',factId:hash(['scenario',report.runId,a.commandIndex,scenario.id]),ordinal},typed?expected:'assertion_met',typed?actual:'assertion_failed',
      [report.planDigest,scenario.id,scenario.expected,scenario.actual],{artifactId,notify:true});
  }
  acceptedTurn(a,run,turnId) {
    return ['codex','pi'].includes(a.backend) && ['develop','verify'].includes(a.stage) && this.options(run) ? {observedCommandTurnId:turnId} : {};
  }
  context(a) {
    if (!a || !this.w.config.deliveryEvolution?.enabled || !this.options(this.w.db.get('delivery',a.deliveryId)))return {};
    return {observeCommands:true, commandResult:(agent,turnId,item)=>this.codex(agent,a.sessionId,turnId,item)};
  }
  pausedRecipient(d,a) {
    const r=this.w.roomRunner;
    if(!d.stopRequested||!a.stopRequested||!(a.roomEpoch<d.roomEpoch)||d.roomChange)return false;
    if(a.purpose==='coordinate'){
      if(!r.holdsMainCoordinator(d,a))return false;
    }else{
      const task=a.roomTaskId && this.w.db.get('roomTask',a.roomTaskId),message=a.roomMessageId && this.w.db.get('roomMessage',a.roomMessageId);
      const recipient=task?.memberId===a.memberId?task:message?.recipientId===a.memberId?message:null;
      if(recipient?.deliveryId!==d.id||recipient.activeAttemptId!==a.id)return false;
    }
    const s=r.sessions.get(a);
    // The room owner retains this original member across the pause, but the
    // adjusted epoch is never passed to dispatch, output adoption or persistence.
    return s?.session_id===a.sessionId &&
      s.delivery_id===d.id && s.member_id===a.memberId && s.stage===a.stage && s.purpose===a.purpose && s.repo_index===a.repoIndex &&
      s.cwd===a.cwd && s.model===a.model && s.mode===a.mode && r.bound({...a,roomEpoch:d.roomEpoch});
  }
  // Resolve only the live workspace/turn currently owned by this delivery.
  // Never look through session history or ask a provider to discover failures.
  nativeOwner(agent,sessionId,turnId,inspection=false) {
    const w=this.w,run=w.g.store.runForTurn(sessionId,turnId);
    if (!run || run.source!=='workflow' || run.external || run.executionEnded || run.backend!==agent.id || !this.options(run)) return;
    if(!['running','waiting'].includes(run.state) && !(inspection && run.state==='unknown'))return;
    const a=w.db.get('attempt',run.attemptId),d=w.db.get('delivery',run.workflowId);
    if (!d?.active || !a?.active || run.project!==d.project || w.g.agents.get(agent.id)!==agent ||
        a.backend!==agent.id || !(a.state==='running'||inspection&&a.state==='unknown') || a.deliveryId!==d.id || a.runId!==run.id ||
        a.sessionId!==sessionId || a.turnId!==turnId || !['develop','verify'].includes(a.stage) ||
        w.db.session(sessionId)?.attempt_id!==a.id ||
        !w.db.ownership.valid(d.sourceKey,'workflow',d.id,a.generation)) return;
    let pendingOnly=false;
    if(inspection){
      if(w.closed||w.g.stopped||d.sourceChanged||a.generation!==d.ownershipGeneration||
        run.instanceId!=null && run.instanceId!==contextInstanceId(agent.id,agent.discoveryIdentity?.()))return;
      w.sourceIdentity(d);
      if(d.executionMode==='room/v1'){
        if(run.memberId!==a.memberId||run.model!==a.model||run.access!==a.mode)return;
        pendingOnly=!w.roomRunner.bound(a);
        if(pendingOnly&&!this.pausedRecipient(d,a))return;
      }else if(!w.supported(d.id)||d.activeAttemptId!==(a.parentAttemptId??a.id)||a.snapshotId!==d.snapshotId||
        (a.materialDigest??null)!==(d.materialDigest??null)||a.parentAttemptId&&!w.db.get('attempt',a.parentAttemptId)?.active)return;
    }else if(!w.valid(a.id))return;
    return {d,a,run,pendingOnly};
  }
  expectation({d,a},item,checkpointId=d.execution?.checkpointId) {
    const argv=item.argv ?? this.w.execution.checkArgv(item.command);
    if (checkpointId) {
      const cp=this.w.db.get('artifact',checkpointId);
      if (!d.execution || cp?.stage!=='execution-checkpoint' || !cp.valid || cp.attemptId!==a.id || cp.deliveryId!==d.id ||
          cp.sessionId!==a.sessionId || cp.turnId!==a.turnId || cp.snapshotId!==a.snapshotId ||
          cp.materialDigest!==(d.materialDigest??null) || hash(cp.basis)!==hash(d.execution.basis) ||
          !Number.isFinite(item.startedAtMs) || item.startedAtMs<cp.createdAt) return;
      for(const c of cp.checks){
        if(cp.inheritedChecks?.[c.id] || d.workspaces[c.repoIndex]?.path!==item.cwd)continue;
        const syntax=cp.syntaxProfiles?.[c.id];
        if(syntax ? item.command===syntax.nativeCommand : argv && hash(c.argv)===hash(argv))
          return [cp.id,c.repoIndex,c.id,cp.codeSnapshots[c.repoIndex],hash(c.argv)];
      }
      return; // A missing or superseded checkpoint cannot fall back to a project check.
    }
    if (!argv) return;
    for(const [i,ws] of (d.workspaces??[]).entries()){
      if (!ws || !(ws.path===item.cwd || d.executionMode==='room/v1' && a.mode==='write' && i===a.repoIndex && a.cwd===item.cwd)) continue;
      const commands=[...(d.verificationPlans?.[i]?.commands??[]),...(!d.directoryMode?(d.verificationCommands??[]):[])];
      if (commands.some(c=>hash(c)===hash(argv))) return ['verification',i,ws.base,hash(argv),hash(item.cwd)];
    }
  }
  async codex(agent,sessionId,turnId,item) {
    if (!failedCode(item?.exitCode) || !['failed','completed'].includes(item.status) || typeof item.id!=='string' || !item.id || Buffer.byteLength(item.id)>512) return;
    const host=this.nativeOwner(agent,sessionId,turnId);
    if(!host || typeof item.command!=='string' || typeof item.cwd!=='string' || !Number.isSafeInteger(item.startedAtMs) || item.startedAtMs<Math.max(host.a.createdAt,host.run.executionStartedAt??0))return;
    const basis=this.expectation(host,item);if(!basis)return;
    const proof=await this.w.db.store.deliveryFindings.readCodexCommand(agent,{deliveryId:host.d.id,attemptId:host.a.id,itemId:item.id,commandDigest:hash([item.command,item.cwd,item.startedAtMs])});
    if (proof?.exitCode!==item.exitCode) return;
    return this.saveCodex(agent,host,item,proof,basis,false);
  }
  saveCodex(agent,host,item,proof,basis,inspection,locator) {
    const {sessionId,turnId}=host.a,checkpoint=locator?.checkpointId??host.d.execution?.checkpointId;
    const receipt={item:hash(item.id),digest:hash([host.run.id,sessionId,turnId,item.id,item.command,item.cwd,item.startedAtMs,proof.exitCode,basis])};
    if(checkpoint && !locator?.checkpointId){
      // Only the live checkpoint owner can attest that the workspace actually
      // matched this artifact. Keep its ID and hash, never command/output text.
      let cp;try{cp=this.w.execution.checkpointRecord(host.d,host.a,checkpoint);}catch(error){if(inspection)throw error;return;}
      Object.assign(receipt,{checkpointId:cp.id,checkpointDigest:hash(cp)});
    }
    const current=()=>{
      const now=this.nativeOwner(agent,sessionId,turnId,inspection);
      if(now?.a.id!==host.a.id)return;
      const old=now.a.pendingCodexReceipts?.find(r=>r.item===receipt.item);
      if(now.pendingOnly&&!old || locator && (!old||old.digest!==locator.digest))return;
      // This exception is for documenting the original failure, never for
      // completing a checkpoint. Both the original receipt AND frozen A must match.
      if(locator?.checkpointId){
        const cp=this.w.db.get('artifact',locator.checkpointId);
        if(!cp||old.checkpointId!==cp.id||old.checkpointDigest!==locator.checkpointDigest||hash(cp)!==locator.checkpointDigest)return;
      }else if(now.d.execution?.checkpointId!==host.d.execution?.checkpointId)return;
      const accepted=this.expectation(now,item,checkpoint);
      return accepted && hash(accepted)===hash(basis) ? now : null;
    };
    try {
      // This is a locator to reconcile, not a durable failure result. If the
      // source disappears during an outage, a later green item cannot clear it.
      if(!inspection)this.write(host.d,()=>{
        const now=current();if(!now)return;
        const pending=now.a.pendingCodexReceipts??[],old=pending.find(r=>r.item===receipt.item);
        requireValue(!old||old.digest===receipt.digest,'idempotency_conflict','原检查回执身份变化。');
        if(!old)this.w.db.update('attempt',now.a.id,now.a.revision,{pendingCodexReceipts:[...pending,receipt]});
      });
      return this.write(host.d,()=>{
        const now=current();if(!now)return;
        const pending=now.a.pendingCodexReceipts??[],old=pending.find(r=>r.item===receipt.item);
        requireValue(!old||old.digest===receipt.digest,'idempotency_conflict','原检查回执身份变化。');
        const saved=this.record(now.d,now.a,{kind:'native',backend:'codex',sessionId,turnId,itemId:item.id},'check_passed',`exit:${proof.exitCode}`,basis,{stage:checkpoint?'verify':host.a.stage,proof,notify:true});
        if(old && saved)this.w.db.update('attempt',now.a.id,now.a.revision,{pendingCodexReceipts:pending.filter(r=>r!==old)});
        return saved;
      });
    }catch(error){error.findingWriteFailed=true;throw error;}
  }
  async readTurn(agent,a) {
    if(agent.id!=='codex'||(a.turnId!==a.observedCommandTurnId||!a.turnId)&&!a.pendingCodexReceipts?.length)return agent.read(a.sessionId,true,true);
    if(!this.options(this.w.db.get('delivery',a.deliveryId))){
      requireValue(!a.pendingCodexReceipts?.length,'permission_denied','原检查仍待核实，项目观察授权已关闭。');return agent.read(a.sessionId,true,true);
    }
    const bound=()=>this.nativeOwner(agent,a.sessionId,a.turnId,true),host=bound();
    requireValue(host?.a.id===a.id,'execution_children_unknown','原受管运行或后端身份未确认。');
    // Read only the latest turn header. Never fetch items from an unrelated or
    // superseded turn. Command proofs and the final output come from one read.
    const thread=await agent.read(a.sessionId,true),turn=thread.turns?.[0];
    if(turn?.id!==a.turnId)return {...thread,turns:[]};
    const pending=new Map((host.a.pendingCodexReceipts??[]).map(r=>[r.item,r])),terminal=['completed','failed','interrupted','cancelled'].includes(turn.status);
    if(!terminal && !(turn.status==='inProgress' && pending.size))return thread;
    const wholeTurn=terminal && !host.pendingOnly && host.a.observedCommandTurnId===a.turnId;
    const exact=latest=>latest.id===a.sessionId && [a.cwd,a.sessionCwd].includes(latest.cwd) && (!a.model||!latest.model||latest.model===a.model) && latest.turns?.[0]?.id===a.turnId && latest.turns[0].status===turn.status &&
      (terminal ? latest.active!==true && (['idle','notLoaded'].includes(latest.status?.type)||latest.status?.type==='systemError'&&turn.status==='failed') : latest.status?.type==='active');
    requireValue(exact(thread),'execution_children_unknown','原受管轮次归属或终态未确认。');
    if(host.pendingOnly && a.purpose==='coordinate' && !pending.size){
      // The fenced coordinator cannot submit a plan. With no pending command,
      // only the terminal header is needed by the room's own closure check.
      const now=bound();requireValue(now?.a.id===a.id && now.pendingOnly && !now.a.pendingCodexReceipts?.length,'execution_children_unknown','暂停协调会话的持有者或待核实回执已变化。');
      return {...thread,turns:[{...turn,items:[]}]};
    }
    const bases=new Map(),{commands,output}=await this.w.db.store.deliveryFindings.inspectCodexTurn(agent,{deliveryId:a.deliveryId,attemptId:a.id},item=>{
      // If observation was enabled mid-turn, only a live, saved locator
      // authorizes recovery. Earlier items were not being observed.
      const locator=typeof item.id==='string' && pending.get(hash(item.id));
      if(!wholeTurn && !locator)return false;
      const basis=this.expectation(host,item,locator?.checkpointId);if(!basis)return false;
      requireValue(Number.isSafeInteger(item.startedAtMs),'execution_children_unknown','原检查启动时点未确认。');
      if(item.startedAtMs<Math.max(a.createdAt,host.run.executionStartedAt??0))return false;
      bases.set(item.id,basis);return true;
    });
    const latest=await agent.read(a.sessionId,true);requireValue(exact(latest) && bound()?.a.id===a.id,'execution_children_unknown','原受管轮次归属或状态已变化。');
    for(const {item,proof} of commands)requireValue(this.saveCodex(agent,host,item,proof,bases.get(item.id),true,pending.get(hash(item.id))),'execution_children_unknown','原检查依据已变化，未采用核实结果。');
    const now=bound();requireValue(now?.a.id===a.id&&!now.a.pendingCodexReceipts?.length,'execution_children_unknown','原运行归属已变化或仍缺原检查回执。');
    return terminal?{...thread,turns:[{...turn,items:output?[{type:'agentMessage',text:output}]:[]}]}:thread;
  }
  group(agent,sessionId,turnId,event,command,save) {
    if (!command || event.state!=='exited' || !failedCode(event.exitCode) && !(event.exitCode==null && /^SIG[A-Z0-9]+$/.test(event.exitSignal))) return save();
    const host=this.nativeOwner(agent,sessionId,turnId);if(!host || !this.expectation(host,command))return save();
    return this.write(host.d,()=>{
      const now=this.nativeOwner(agent,sessionId,turnId),basis=now && this.expectation(now,command);const result=save();
      if (basis && now.a.id===host.a.id) this.record(now.d,now.a,{kind:'native',backend:agent.id,sessionId,turnId,itemId:event.id},'check_passed',event.exitCode==null?'check_failed':`exit:${event.exitCode}`,basis,{notify:true});
      return result;
    });
  }
}
export const failedCode=n=>Number.isInteger(n)&&n>0&&n<=255;
export const protocolFailure=code=>['invalid_artifact','invalid_protocol','invalid_task_graph','review_output_limit','artifact_missing'].includes(code);
