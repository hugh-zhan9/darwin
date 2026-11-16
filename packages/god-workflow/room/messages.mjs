import { requireValue } from '../../god-core/errors.mjs';
import { hash } from '../store.mjs';
import { fields } from './team.mjs';
import { roomBasis } from './protocol.mjs';

const publicMessage = m => Object.fromEntries(['id','seq','senderKind','senderId','recipientId','kind','text','classification','answerTo','replyToMessageId','resolvedBy','requestKey','state','createdAt'].filter(k=>m[k]!==undefined).map(k=>[k,m[k]]));
export class RoomMessages {
  constructor(r) { this.r=r; this.db=r.db; }
  pending(id) { return this.r.messages(id).filter(m=>m.senderKind==='user'&&!m.classification); }
  writeBarrier(d) { return !!d.roomChange || this.pending(d.id).length>0 || this.r.messages(d.id).some(m=>m.classification==='needs_clarification'&&!m.resolvedBy); }
  post(id,input) {
    fields(input,['requestKey','expectedRevision','recipientId','text','replyToMessageId'],'invalid_request');
    requireValue(typeof input.text==='string'&&input.text.trim()&&input.text.length<=20000&&!input.text.includes('\0')&&Number.isSafeInteger(input.expectedRevision),'invalid_request','消息正文或版本无效。',400);
    const op=this.db.operation('room-message:'+id,input.requestKey,input,()=>{
      const d=this.r.row(id);this.r.w.guard(d);
      requireValue(d.revision===input.expectedRevision,'stale_action','房间版本已变化。');
      if(input.replyToMessageId){const parent=this.db.get('roomMessage',input.replyToMessageId);requireValue(parent?.deliveryId===id&&parent.classification==='needs_clarification'&&!parent.resolvedBy,'stale_action','原澄清问题已变化。');}
      const recipientId=input.recipientId??d.teamSnapshot.members.find(m=>m.profile==='coordinator').memberId;
      requireValue(d.teamSnapshot.members.some(m=>m.memberId===recipientId),'invalid_team','接收人不属于冻结团队。',400);
      const message=this.r.append(d,input.text,input.requestKey,'user',{senderKind:'user',recipientId,kind:'input',state:'saved',...(input.replyToMessageId?{replyToMessageId:input.replyToMessageId}:{})});
      this.r.update(id,{roomNeedsCoordinate:true,...(d.state==='needs_decision'&&!d.approvalReady?{state:'ready'}:{})});
      return {messageId:message.id,seq:message.seq,state:'saved'};
    });
    if(!op.duplicate)this.r.w.track(this.r.schedule(id).catch(e=>this.r.block(id,e)));
    return op.result;
  }
  list(id,{afterSeq=0,limit=50}={}) {
    this.r.row(id);requireValue(Number.isSafeInteger(afterSeq)&&afterSeq>=0&&Number.isSafeInteger(limit)&&limit>=1&&limit<=100,'invalid_request','消息分页无效。',400);
    const rows=this.r.messages(id).filter(m=>m.seq>afterSeq),items=rows.slice(0,limit);
    return {messages:items.map(publicMessage),nextCursor:rows.length>limit?items.at(-1).seq:null};
  }
  resolve(d,c) {
    let m=this.db.get('roomMessage',c.messageId);if(m.classification==='question'&&m.state==='failed')m=this.r.repairs.retryQuestion(d,m,c.reason);
    const clarifiesMessageId=c.clarifiesMessageId??m.replyToMessageId;
    this.db.update('roomMessage',m.id,m.revision,{clarifiesMessageId:clarifiesMessageId??null,classification:c.classification,reason:c.reason,state:c.classification==='question'?'queued':'resolved'});
    if(c.classification==='needs_clarification')this.r.update(d.id,{...(!['release','acceptance'].includes(d.stage)?{state:'needs_decision'}:{}),questions:this.r.messages(d.id).filter(x=>x.classification==='needs_clarification'&&!x.resolvedBy).map(x=>x.reason)});
    if(c.classification==='question'&&clarifiesMessageId){const original=this.db.get('roomMessage',clarifiesMessageId);this.db.update('roomMessage',original.id,original.revision,{resolvedBy:m.id});this.r.update(d.id,{questions:this.r.messages(d.id).filter(x=>x.classification==='needs_clarification'&&!x.resolvedBy).map(x=>x.reason)});}
    if(c.classification!=='change')return;
    const affected=new Set(c.affectedTaskIds),tasks=this.r.tasks(d.id);for(const task of tasks.filter(t=>t.kind==='review'&&!['cancelled','superseded'].includes(t.state)))affected.add(task.id);
    for(let grew=true;grew;){grew=false;for(const t of tasks)if(!affected.has(t.id)&&t.dependencies.some(id=>affected.has(id))){affected.add(t.id);grew=true;}}
    const change={messageId:m.id,roomEpoch:d.roomEpoch,generation:d.ownershipGeneration,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,authGeneration:d.authGeneration,sourceBindingRevision:d.sourceBindingRevision,basis:roomBasis(d),affectedTaskIds:[...affected],taskStates:tasks.filter(t=>affected.has(t.id)).map(t=>({id:t.id,state:t.state,activeAttemptId:t.activeAttemptId??null})),createdAt:Date.now()};
    for(const t of tasks.filter(t=>affected.has(t.id))){this.db.update('roomTask',t.id,t.revision,{changePending:m.id,...(!t.activeAttemptId&&['planned','waiting_dependency'].includes(t.state)?{state:'cancelled'}:{})});}
    this.r.update(d.id,{roomChange:change,roomNeedsCoordinate:false});
  }
  async advance(id) {
    let d=this.r.row(id),change=d.roomChange;if(!change)return;
    // Complete/inspect only the affected original operations. Unknown integrations
    // hold the adoption barrier; no replacement operation is ever manufactured.
    for(const a of this.r.active(id).filter(a=>change.affectedTaskIds.includes(a.roomTaskId)||a.purpose==='checks'))await this.r.recovery.stop(a);
    d=this.r.row(id);if(this.db.all('release').some(row=>row.deliveryId===id&&['submitting','unknown','running','approval_required','deployed','verifying','finalizing','accepting'].includes(row.state)))return;if(this.r.active(id).some(a=>change.affectedTaskIds.includes(a.roomTaskId)||a.purpose==='checks'||a.stage==='acceptance'&&a.backend==='local')||this.db.all('roomIntegration').some(i=>i.deliveryId===id&&['applying','unknown'].includes(i.state)))return;
    this.db.atomic(()=>{
      d=this.r.row(id);change=d.roomChange;if(!change)return;
      this.r.w.guard(d);this.r.w.sourceIdentity(d);
      requireValue(!d.stopRequested&&!d.sourceChanged&&change.roomEpoch===d.roomEpoch&&change.generation===d.ownershipGeneration&&change.snapshotId===d.snapshotId&&change.materialDigest===(d.materialDigest??null)&&change.authGeneration===d.authGeneration&&change.sourceBindingRevision===d.sourceBindingRevision,'stale_action','变更采用身份、来源或暂停围栏已变化。');
      requireValue(change.basis===roomBasis(d),'basis_changed','变更原依据已变化。');
      d=this.r.workspaces.adoptRetained(d,change.affectedTaskIds);
      const m=this.db.get('roomMessage',change.messageId),oldBasis=roomBasis(d),approval=d.implementationApproval;
      const clarified=m.clarifiesMessageId?[this.db.get('roomMessage',m.clarifiesMessageId)]:[];
      requireValue(clarified.every(x=>x?.deliveryId===id&&x.classification==='needs_clarification'&&!x.resolvedBy&&x.seq<m.seq),'stale_action','原澄清关联已变化。');
      const adoptionId=hash([d.id,m.id,'adoption']);
      const next=this.r.update(id,{...(['verify','release','acceptance'].includes(d.stage)&&approval?{stage:'develop',roomCheckAttemptId:null,roomReviewRoundId:null,roomReceipts:{...d.roomReceipts,develop:null,verify:null},verificationSet:null,autoRelease:{...d.autoRelease,enabled:false,authorization:null,status:'off'}}:{}),inputVersion:d.inputVersion+1,inputDigest:hash([d.inputDigest??null,...clarified.map(x=>[x.id,x.text]),m.id,m.text]),inputHeadId:adoptionId,planVersion:d.planVersion+1,roomAttention:null,roomChange:null,roomNeedsCoordinate:true,state:d.stopRequested?'pausing':'ready',questions:this.r.messages(id).filter(x=>x.classification==='needs_clarification'&&!x.resolvedBy&&x.id!==m.clarifiesMessageId).map(x=>x.reason)});
      this.db.create('artifact',{id:adoptionId,deliveryId:id,kind:'room_input_adoption',basis:roomBasis(next),previousId:d.inputHeadId??null,fromBasis:oldBasis,messageId:m.id,clarifiedMessageIds:clarified.map(x=>x.id),affectedTaskIds:change.affectedTaskIds,summary:'采用用户补充',valid:true});
      this.db.update('roomMessage',m.id,m.revision,{state:'adopted',adoptedSnapshotId:d.snapshotId});
      if(approval?.basis===oldBasis){
        const reference=this.db.create('artifact',{deliveryId:id,kind:'implementation_approval_reference',basis:roomBasis(next),fromBasis:oldBasis,previousId:approval.referenceId??null,designDigest:approval.designDigest,artifactIds:approval.artifactIds,messageId:m.id,teamHash:d.teamHash,repositories:d.repositories,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,summary:'在原开发权限内采用用户补充',valid:true});
        this.r.update(id,{implementationApproval:{basis:roomBasis(next),originalBasis:approval.originalBasis??oldBasis,designDigest:approval.designDigest,artifactIds:approval.artifactIds,referenceId:reference.id}});
      }
      for(const task of this.r.tasks(id)){
        if(change.affectedTaskIds.includes(task.id)){this.db.update('roomTask',task.id,task.revision,{state:'cancelled',activeAttemptId:null,changePending:null});continue;}
        const equivalence=this.db.create('artifact',{deliveryId:id,kind:'task_input_equivalence',roomTaskId:task.id,basis:roomBasis(next),fromBasis:oldBasis,previousId:task.equivalenceId??null,messageId:m.id,inputHash:this.inputHash(d,task),summary:'闭包外任务输入与依赖证据未变',valid:true});
        this.db.update('roomTask',task.id,task.revision,{basis:roomBasis(next),equivalenceId:equivalence.id,...(task.state==='retained'?{state:task.retainedState,retainedState:null}:{})});
      }
      for(const clarification of clarified)this.db.update('roomMessage',clarification.id,clarification.revision,{resolvedBy:m.id,state:'adopted',adoptedSnapshotId:d.snapshotId});
      this.r.append(next,'已采用用户补充；来源原文及原授权范围保持。',hash([m.id,'adopted']));
    });
  }
  fenceChange(id) {
    const d=this.r.row(id),intent=d.roomChange;if(!intent)return;
    this.db.create('artifact',{deliveryId:id,kind:'room_change_intent',basis:intent.basis,intent,state:'superseded',summary:'暂停使旧变更采用意图失效，原消息等待重新分流',valid:false});
    for(const prior of intent.taskStates??[]){const task=this.db.get('roomTask',prior.id);if(task?.changePending!==intent.messageId)continue;const original=prior.activeAttemptId&&this.db.get('attempt',prior.activeAttemptId);const restored=prior.activeAttemptId&&!original?.submitted&&!original?.active?'planned':prior.state;this.db.update('roomTask',task.id,task.revision,{changePending:null,...(task.state==='cancelled'&&!task.activeAttemptId?{state:restored}:{})});}
    const m=this.db.get('roomMessage',intent.messageId);this.db.update('roomMessage',m.id,m.revision,{classification:null,state:'saved'});
    this.r.update(id,{roomChange:null,roomNeedsCoordinate:true});
  }
  inputHash(d,t) {
    return hash([d.teamHash,d.repositories,d.snapshotId,d.materialDigest??null,taskInput(t),t.dependencies.map(id=>{const dep=this.db.get('roomTask',id);return [id,dep?.retainedState??dep?.state,dep?.activeCandidateId??null,dep?.integrationId??null,dep?.resultArtifactIds??[]];})]);
  }
  equivalent(d,a) {
    const task=this.db.get('roomTask',a.roomTaskId);if(!task)return false;
    let basis=roomBasis(d),id=task.equivalenceId;const seen=new Set();
    while(id&&!seen.has(id)){seen.add(id);const edge=this.db.get('artifact',id);if(!edge?.valid||edge.kind!=='task_input_equivalence'||edge.deliveryId!==d.id||edge.roomTaskId!==task.id||edge.basis!==basis||edge.inputHash!==this.inputHash(d,task))return false;basis=edge.fromBasis;if(basis===a.basis)return true;id=edge.previousId;}
    return false;
  }
  answer(d,a) {
    const m=this.db.get('roomMessage',a.roomMessageId);
    requireValue(m?.deliveryId===d.id&&m.activeAttemptId===a.id&&m.recipientId===a.memberId&&a.mode==='inspect'&&typeof a.output==='string'&&a.output.trim(),'invalid_protocol','问答结果与原消息不匹配。');
    this.r.append(d,a.output,hash([a.id,'answer']),a.memberId,{kind:'answer',answerTo:m.id,recipientId:'user'});
    this.db.update('roomMessage',m.id,m.revision,{state:'answered',activeAttemptId:null,answerAttemptId:a.id});
  }
}
export const taskInput=t=>hash([t.memberId,t.stage,t.kind,t.objective,t.repoIndex,t.dependencies,t.expectedArtifacts]);
