import { roomBasis } from './protocol.mjs';
import { requireValue } from '../../god-core/errors.mjs';

export class RoomRecovery {
  constructor(r){this.r=r;this.db=r.db;}
  cancelUnsent(a) {
    // This orchestration boundary owns the outer transaction: Runs may drain
    // only after the durable cancellation and all matching pointers commit.
    requireValue(!this.db.store.db.isTransaction,'cancellation_transaction','未发送取消必须在独立事务边界收拢。');
    const cancelled=this.db.atomic(()=>{
      const current=this.db.get('attempt',a.id);requireValue(current,'creation_unknown','原运行身份缺失。');
      if(!current.active&&current.state!=='cancelled')return null;
      const run=this.db.store.runRecord(current.runId);
      requireValue(!current.submitted&&!current.turnId&&['queued','preparing','cancelled'].includes(current.state)&&run?.attemptId===current.id&&run.workflowId===current.deliveryId&&current.runId===a.runId,'creation_unknown','原创建或提交尚未核实。');
      let changed=false;
      if(current.active||current.state!=='cancelled'){this.db.update('attempt',current.id,current.revision,{active:false,state:'cancelled'});changed=true;}
      if(!run.executionEnded||run.state!=='cancelled'){this.db.store.updateRun(current.runId,{state:'cancelled',executionEnded:true});changed=true;}
      if(current.roomTaskId){const task=this.db.get('roomTask',current.roomTaskId);if(task?.activeAttemptId===current.id){this.db.update('roomTask',task.id,task.revision,{state:task.changePending?'cancelled':'planned',activeAttemptId:null});changed=true;}}
      if(current.roomMessageId){const message=this.db.get('roomMessage',current.roomMessageId);if(message?.activeAttemptId===current.id){this.db.update('roomMessage',message.id,message.revision,{state:'queued',activeAttemptId:null});changed=true;}}
      const d=this.r.row(current.deliveryId);
      if(current.purpose==='coordinate'&&d.activeAttemptId===current.id)this.r.update(d.id,{activeAttemptId:null});
      else if(changed)this.r.w.changed(d.id);
      return current;
    });
    if(cancelled){const run=this.db.store.runRecord(cancelled.runId);if(!run.endedAt||this.r.g.runs.slots.has(run.id))this.r.g.runs.finish(run.id,'cancelled');}
  }
  completeStopped(d,a,status) {
    a=this.db.update('attempt',a.id,a.revision,{active:false,state:status,error:null,errorCode:null});this.db.store.updateRun(a.runId,{executionEnded:true});
    if(a.roomTaskId){const task=this.db.get('roomTask',a.roomTaskId);this.db.update('roomTask',task.id,task.revision,{state:'paused',activeAttemptId:null,resumeOfAttemptId:a.id});if(a.mode==='write'){try{this.r.workspaces.retain(d,a);}catch(error){const current=this.db.get('roomTask',task.id);this.db.update('roomTask',task.id,current.revision,{retainedSnapshotError:this.r.g.safeError(error)});}}}
    if(a.roomMessageId){const m=this.db.get('roomMessage',a.roomMessageId);this.db.update('roomMessage',m.id,m.revision,{state:'paused',activeAttemptId:null,pausedAttemptId:a.id});}
    this.r.append(d,'原运行已核实暂停：'+a.id,'paused:'+a.id,a.memberId);
    this.r.update(d.id,{state:d.stopRequested?'pausing':this.r.auxiliary(a)?d.state:'ready',...(a.purpose==='coordinate'&&!this.r.auxiliary(a)?{activeAttemptId:null}:{})});this.settle(d.id);
  }
  sameActiveOperation(a) {
    const current=this.db.get('attempt',a.id);
    return current?.active&&['deliveryId','runId','sessionId','turnId','memberId','backend','model','stage','purpose','repoIndex','generation'].every(key=>current[key]===a[key])?current:null;
  }
  unknown(a,error) {const current=this.sameActiveOperation(a);if(current)this.db.update('attempt',current.id,current.revision,{state:'unknown',error:this.r.g.safeError(error)});}
  async stop(a) {
    a=this.db.get('attempt',a.id);if(!a?.active)return;
    this.db.update('attempt',a.id,a.revision,{stopRequested:true});
    const continuation=this.r.continuity.pending(a);if(continuation)return this.r.continuity.pause(continuation.id);
    if(a.stage==='acceptance'&&a.backend==='local'){this.r.w.acceptance.controllers.get(a.id)?.abort();if(!a.submitted)this.r.g.runs.cancel(a.runId);return;}
    if(a.purpose==='checks'){this.r.w.controllers.get(a.id)?.abort();if(!a.submitted)this.r.g.runs.cancel(a.runId);return;}
    if(a.state==='creating'&&!a.sessionId)return;
    if(!a.submitted&&a.state==='queued'){this.cancelUnsent(this.db.get('attempt',a.id));return;}
    if(a.sessionId&&a.turnId){try{await this.r.g.agents.get(a.backend).interrupt(a.sessionId,a.turnId);}catch(error){this.unknown(a,error);}}
    const current=this.sameActiveOperation(a);if(!current)return;
    try{await this.r.inspectAttempt(current);}catch(error){this.unknown(current,error);}
  }
  unsettled(id,exceptIntent=null) {
    return this.db.all('attempt').some(a=>a.deliveryId===id&&(a.active||a.state==='unknown'||!this.db.store.runRecord(a.runId)?.executionEnded))||this.db.all('roomIntegration').some(i=>i.deliveryId===id&&i.id!==exceptIntent&&['applying','unknown'].includes(i.state));
  }
  settle(id,{restart=false,inspected=null}={}) {
    const d=this.r.row(id);
    if(!d.active||d.state==='completed'||restart&&!['ready','running','queued','pausing','paused','unknown'].includes(d.state))return;
    if(!restart&&!d.stopRequested&&!['pausing','unknown'].includes(d.state))return;
    if(this.unsettled(id,inspected)){
      if(restart&&d.state!=='unknown')this.r.update(id,{state:'unknown',error:d.error??'服务重启，原运行或工作区意图仍待核实。'});
      return;
    }
    if(d.state!=='paused'||d.activeAttemptId)this.r.update(id,{state:'paused',activeAttemptId:null,...(restart?{error:d.error??'服务重启，原操作已收拢；请明确继续原团队。'}:{})});
  }
  async pause(id,expected) {
    const d=this.r.row(id);requireValue(d.revision===expected,'stale_action','房间已变化。');
    if(d.stopRequested&&this.r.integrations.interruptedRepair(d))return this.r.w.view(id);
    this.db.atomic(()=>{this.r.update(id,{roomEpoch:d.roomEpoch+1,stopRequested:true,state:'pausing'});this.r.inputs.fenceChange(id);});
    for(const a of this.r.active(id))await this.stop(a);
    this.settle(id);return this.r.w.view(id);
  }
  async inspect(id) {
    for(const a of this.r.active(id))await this.r.inspectAttempt(a);
    const d=this.r.row(id),pending=this.r.integrations.interruptedRepair(d);if(pending){const observation=this.r.integrations.inspectPaused(pending,d);this.settle(id,{inspected:pending.id});return {...this.r.w.view(id),roomIntegrationObservation:observation};}
    for(const i of this.db.all('roomIntegration').filter(i=>i.deliveryId===id&&['applying','unknown'].includes(i.state))){if(i.kind==='candidates')this.r.integrations.apply(i.id,()=>{},true);else this.r.workspaces.recoverIntent(i.id,true);}
    this.settle(id);if(this.r.row(id).roomChange)await this.r.inputs.advance(id);
    return this.r.w.view(id);
  }
  async resume(id,expected) {
    let d=this.r.row(id);const pending=d.state==='paused'&&this.r.integrations.interruptedRepair(d);requireValue(d.revision===expected&&!this.unsettled(id,pending?.id)&&(['paused','blocked'].includes(d.state)||['ready','running'].includes(d.state)&&(d.roomAttention?.kind==='agent_unavailable'||this.r.coordinatorBlocked(d))),'stale_action','先核实全部原运行及工作区意图结束。');
    await this.r.w.sourceCurrent(d);d=this.r.row(id);requireValue(d.revision===expected,'stale_action','来源核实期间房间变化。');
    // Validate every established identity before scheduling; session creation is
    // allowed only for a purpose that never had a native identity.
    for(const member of d.teamSnapshot.members)this.r.agent({...member,deliveryId:id});
    const saved=this.db.store.db.prepare('SELECT * FROM wb_room_sessions WHERE delivery_id=?').all(id);
    for(const s of saved){const route=this.db.session(s.session_id),a=route&&this.db.get('attempt',route.attempt_id);requireValue(a&&!a.active&&this.db.store.runRecord(a.runId)?.executionEnded,'session_unavailable','原运行结束证据缺失。');const thread=await this.r.agent(a).resume(s.session_id);requireValue(thread?.id===s.session_id&&thread.cwd===s.cwd&&thread.status?.type==='idle'&&(!thread.model||thread.model===s.model)&&!this.r.g.activeTurn(thread),'session_unavailable','原会话或冻结模型不可恢复，未创建替代会话。');}
    requireValue(this.r.row(id).revision===expected,'stale_action','核实期间房间变化。');
    if(pending)this.r.integrations.inspectPaused(pending,this.r.row(id));
    this.db.atomic(()=>{
      const current=this.r.row(id);requireValue(current.revision===expected,'stale_action','核实期间房间变化。');this.r.w.guard(current);this.r.w.sourceIdentity(current);
      const attemptIds=this.db.all('attempt').filter(a=>a.deliveryId===id&&!a.active&&!a.submitted&&!a.turnId&&a.state==='failed'&&a.errorCode==='agent_unavailable'&&this.db.store.runRecord(a.runId)?.executionEnded&&current.teamSnapshot.members.some(m=>m.memberId===a.memberId&&m.backend===a.backend&&m.model===a.model)).map(a=>a.id);
      if(attemptIds.length)this.db.create('artifact',{deliveryId:id,kind:'room_identity_recovery',basis:roomBasis(current),teamHash:current.teamHash,generation:current.ownershipGeneration,authGeneration:current.authGeneration,sourceBindingRevision:current.sourceBindingRevision,attemptIds,summary:'本人继续后已核实冻结后端与既有会话恢复',valid:true});
      for(const task of this.r.tasks(id).filter(t=>t.state==='paused'&&t.basis===roomBasis(current))){const a=this.db.get('attempt',task.resumeOfAttemptId);requireValue(a&&!a.active&&['interrupted','cancelled'].includes(a.state)&&this.db.store.runRecord(a.runId)?.executionEnded,'retry_unavailable','原暂停任务尚未核实结束。');this.db.update('roomTask',task.id,task.revision,{state:'planned',preserveRepairWorkspace:a.mode==='write'});}
      for(const m of this.r.messages(id).filter(m=>m.state==='paused')){const a=this.db.get('attempt',m.pausedAttemptId);requireValue(a?.stage===current.stage&&!a.active&&this.db.store.runRecord(a.runId)?.executionEnded,'retry_unavailable','原暂停问答尚未核实结束。');this.db.update('roomMessage',m.id,m.revision,{state:'queued',activeAttemptId:null});}
      const next=this.r.update(id,{...(current.stage==='verify'&&this.db.get('attempt',current.roomCheckAttemptId)?.state!=='completed'?{roomCheckAttemptId:null}:{}),state:['release','acceptance'].includes(current.stage)?current.state:'ready',stopRequested:false,error:null,errorCode:null,roomNeedsCoordinate:true});this.r.repairs.refreshAttention(next);
    });
    if(pending)try{this.r.integrations.apply(pending.id,undefined,true,pending.roomEpoch);}catch(error){const current=this.r.row(id);if(!current.stopRequested&&current.roomEpoch===d.roomEpoch)this.r.update(id,{state:'paused',stopRequested:true,error:this.r.g.safeError(error)});throw error;}
    this.r.w.track(this.r.schedule(id).catch(e=>this.r.block(id,e)));return this.r.w.view(id);
  }
}
