import { randomUUID } from 'node:crypto';
import { requireValue } from '../../god-core/errors.mjs';
import { workspaceSnapshot } from '../../../src/workspace.mjs';
import { git } from '../../god-core/workspaces.mjs';
import { hash } from '../store.mjs';
import { roomBasis } from './protocol.mjs';
import { identity, same, snapshotIdentity } from './files.mjs';

const canonical = path => path.normalize('NFC').toLowerCase();
export class RoomIntegrations {
  constructor(runner) {this.r=runner;this.db=runner.db;this.ws=runner.workspaces;this.files=this.ws.files;}
  basis(d) {return hash(d.workspaces.map(ws=>[ws.base,ws.roomSnapshot]));}
  live(d) {return this.db.all('roomIntegration').filter(i=>i.deliveryId===d.id&&i.kind==='candidates'&&['applying','unknown'].includes(i.state));}
  validate(d,ids,expected) {
    requireValue(!d.roomChange,'basis_changed','采用输入期间暂停接纳整合。');this.r.w.guard(d);this.r.w.sourceIdentity(d);this.ws.assertApproved(d);requireValue(expected===this.basis(d)&&!this.live(d).length,'integration_changed','整合依据已变化或原整合尚未确认。');
    return ids.map(id=>{const c=this.db.get('artifact',id),t=c&&this.db.get('roomTask',c.roomTaskId),a=c&&this.db.get('attempt',c.attemptId);
      requireValue(c?.kind==='code_candidate'&&c.deliveryId===d.id&&c.valid&&(c.basis===roomBasis(d)||this.r.inputs.equivalent(d,a))&&t?.activeCandidateId===c.id&&t.state==='reported'&&t.memberId===c.memberId&&a&&!a.active&&a.state==='completed'&&this.db.store.runRecord(a.runId)?.executionEnded,'candidate_invalid','候选不属于当前已结束任务或版本。');this.r.w.business.roomWriter(d,a,c);return c;});
  }
  request(d,ids,expected) { return this.db.atomic(()=>this.reserve(d,ids,expected),this.r.w.findings.options(d)); }
  reserve(d,ids,expected) {
    const candidates=this.validate(d,ids,expected),id=randomUUID(),indices=[...new Set(candidates.map(c=>c.repoIndex))].sort((a,b)=>a-b);
    const claims=this.db.reserveResources(id,indices.flatMap(i=>{const ws=this.ws.integration(d,i);return ['room-integration:'+ws.path];}));
    let mismatch;
    try {
      const targets=indices.map(repoIndex=>{const ws=this.ws.integration(d,repoIndex),snapshot=this.files.capture(ws.path);requireValue(snapshot===ws.roomSnapshot,'workspace_changed','当前完整整合快照已变化。');return{repoIndex,path:ws.path,expectedHead:ws.base,beforeSnapshot:snapshot,changes:[]};});
      for(const c of candidates){const target=targets.find(t=>t.repoIndex===c.repoIndex),snapshot=this.files.load(target.beforeSnapshot);
        requireValue(c.expectedHead===target.expectedHead,'unexpected_commit','候选 HEAD 与整合 HEAD 不符。');
        const actualChanges=this.files.changes(this.files.load(c.baseSnapshot),this.files.load(c.resultSnapshot));
        requireValue(same(actualChanges,c.changes),'evidence_changed','候选清单与完整镜像不一致。');
        for(const change of c.changes){
          const actual=identity(snapshot.files.find(f=>f.path===change.path));
          if(!same(actual,change.before)){mismatch={candidate:c,expected:change.before,actual,snapshot:target.beforeSnapshot};requireValue(false,'integration_conflict','候选 preimage 与当前整合文件不同。');}
          for(const prior of target.changes){const a=canonical(prior.path),b=canonical(change.path);if(a===b){requireValue(same(prior,change),'integration_conflict','同路径候选的完整操作不同。');}else requireValue(!a.startsWith(b+'/')&&!b.startsWith(a+'/'),'integration_conflict','候选含父子路径冲突。');}
          // Includes aliases of unchanged files, not just collisions in this batch.
          for(const file of snapshot.files.filter(f=>f.kind!=='missing'&&f.path!==change.path))requireValue(canonical(file.path)!==canonical(change.path)&&!canonical(file.path).startsWith(canonical(change.path)+'/')&&!canonical(change.path).startsWith(canonical(file.path)+'/'),'integration_conflict','目标与已有路径别名或父子路径冲突。');
          if(!target.changes.some(x=>same(x,change)))target.changes.push(change);
        }
      }
      for(const target of targets){const files=new Map(snapshotIdentity(this.files.load(target.beforeSnapshot)).map(f=>[f.path,f]));for(const c of target.changes){if(c.after)files.set(c.path,{path:c.path,...c.after});else files.delete(c.path);}target.afterIdentity=[...files.values()].sort((a,b)=>a.path.localeCompare(b.path));}
      return this.db.create('roomIntegration',{id,deliveryId:d.id,kind:'candidates',state:'applying',basis:roomBasis(d),roomEpoch:d.roomEpoch,generation:d.ownershipGeneration,expectedIntegrationBasis:expected,candidateIds:ids,targets,claims});
    }catch(error){this.ws.release(claims);if(error.code!=='integration_conflict')throw error;
      const conflict=this.db.create('roomIntegration',{id,deliveryId:d.id,kind:'candidates',state:'conflict',basis:roomBasis(d),candidateIds:ids,error:error.message});
      if(mismatch){const {candidate:c,snapshot}=mismatch;this.r.w.findings.record(d,this.db.get('attempt',c.attemptId),{kind:'room-integration',factId:id},'integration_clean','integration_conflict',[snapshot,c.baseSnapshot,mismatch.expected,mismatch.actual],{artifactId:c.id,notify:true});}
      for(const c of candidates){const task=this.db.get('roomTask',c.roomTaskId);this.db.update('roomTask',task.id,task.revision,{state:'blocked',integrationConflictId:id});this.r.repairs.ensure(this.r.row(d.id),this.db.get('roomTask',task.id));}
      this.r.append(d,'整合冲突，原任务须由原成员基于当前整合快照修复：'+error.message,hash([id,'conflict']));return conflict;
    }
  }
  assertCurrent(i,d,recovery=false,pausedEpoch=null,observing=false) {
    if(pausedEpoch!==null){const original=this.interruptedRepair(d);requireValue(original?.id===i.id&&original.revision===i.revision&&i.roomEpoch===pausedEpoch&&i.expectedIntegrationBasis===this.basis(d)&&!this.r.recovery.unsettled(d.id,i.id),'stale_action','原暂停意图、整合基线、代际或其他运行已变化。');}
    requireValue((!d.stopRequested||recovery)&&!d.sourceChanged&&i.basis===roomBasis(d)&&(i.roomEpoch===d.roomEpoch||recovery)&&i.generation===d.ownershipGeneration&&this.db.ownership.valid(d.sourceKey,'workflow',d.id,i.generation),'stale_action','整合意图依据已变化，保留原现场。');
    for(const c of i.claims)requireValue(this.db.ownership.valid(c.resource_key,'release',i.id,c.generation),'resource_busy','原整合资源归属已变化。');
    for(const id of i.candidateIds){const c=this.db.get('artifact',id),t=this.db.get('roomTask',c.roomTaskId);requireValue(t.activeCandidateId===id&&t.state==='reported','candidate_invalid','原候选已变化。');const repair=this.r.w.business.roomWriter(d,this.db.get('attempt',c.attemptId),c,pausedEpoch,observing);if(repair){const target=i.targets.find(t=>t.repoIndex===c.repoIndex);requireValue(target&&this.files.load(target.beforeSnapshot).id===repair.observedCode&&target.changes.some(change=>same(change,c.changes[0]))&&i.targets.filter(t=>t.repoIndex===c.repoIndex).length===1,'candidate_invalid','拟采用工作区或文件不是已核实的原故障候选。');}}
  }
  interruptedRepair(d){
    if(!d.businessRepair)return null;
    const intents=this.live(d),i=intents[0];return intents.length===1&&i.roomEpoch+1===d.roomEpoch&&i.candidateIds.length&&i.candidateIds.every(id=>{const c=this.db.get('artifact',id),a=c&&this.db.get('attempt',c.attemptId);return a?.repairRef&&d.businessRepair[a.repairRef]&&a.roomEpoch===i.roomEpoch;})?i:null;
  }
  preimages(i,d,readOnly=false){
    // A preimage describes current bytes, never whether an action was sent.
    const files=[];
    for(const target of i.targets){const ws=this.ws.integration(d,target.repoIndex);requireValue(ws.path===target.path&&git(target.path,['rev-parse','HEAD'])===target.expectedHead,'unexpected_commit','整合 HEAD 或目录已变化。');
        const current=snapshotIdentity(readOnly?workspaceSnapshot(target.path):this.files.load(this.files.capture(target.path))),known=new Map(snapshotIdentity(this.files.load(target.beforeSnapshot)).map(f=>[f.path,f]));
        for(const change of target.changes){const actual=identity(current.find(f=>f.path===change.path));requireValue(same(actual,change.before)||same(actual,change.after),'workspace_changed','整合中断后出现第三种内容，保留人工修改。');if(readOnly)files.push({repoIndex:target.repoIndex,path:change.path,image:same(actual,change.before)?'before':'after'});if(actual)known.set(change.path,{path:change.path,...actual});else known.delete(change.path);}
        requireValue(same(current,[...known.values()].sort((a,b)=>a.path.localeCompare(b.path))),'workspace_changed','整合目录其他文件已改变，保留现场。');
      }
    return files;
  }
  inspectPaused(i,d){this.assertCurrent(i,d,true,i.roomEpoch,true);return {intentId:i.id,files:this.preimages(i,d,true)};}
  apply(id, afterWrite = () => {}, recovery=false,pausedEpoch=null) {
    let i=this.db.get('roomIntegration',id);if(i?.state==='completed')return i;
    requireValue(i?.kind==='candidates'&&['applying','unknown'].includes(i.state),'integration_invalid','没有可核实的原整合意图。');
    let postMismatch;
    try {
      const d=this.r.row(i.deliveryId);this.assertCurrent(i,d,recovery,pausedEpoch);this.r.w.guard(d);this.r.w.sourceIdentity(d);
      this.preimages(i,d);
      const beforeWrite=d.businessRepair?()=>this.assertCurrent(i,this.r.row(d.id),recovery,pausedEpoch):undefined;
      for(const target of i.targets)for(const change of target.changes){beforeWrite?.();this.files.apply(target.path,change,beforeWrite);afterWrite(target,change);}
      const snapshots=i.targets.map(t=>{const ref=this.files.capture(t.path);if(!same(snapshotIdentity(this.files.load(ref)),t.afterIdentity)){postMismatch=[t.repoIndex,t.beforeSnapshot,hash(t.afterIdentity),ref];requireValue(false,'workspace_changed','整合 postimage 不完整。');}return ref;});
      this.db.atomic(()=>{const d=this.r.row(i.deliveryId);this.assertCurrent(i,d,recovery,pausedEpoch);const workspaces=[...d.workspaces];i.targets.forEach((t,n)=>{workspaces[t.repoIndex]={...workspaces[t.repoIndex],roomSnapshot:snapshots[n]};});
        for(const id of i.candidateIds){const c=this.db.get('artifact',id),t=this.db.get('roomTask',c.roomTaskId);this.db.update('roomTask',t.id,t.revision,{state:'accepted',integrationId:i.id,reviewFailureId:null,checkFailureId:null});}
        this.r.update(d.id,{workspaces,planVersion:d.planVersion+1});this.r.repairs.refreshAttention(this.r.row(d.id));this.r.append(d,'候选整合完成：'+i.id,hash([i.id,'completed']));i=this.db.update('roomIntegration',i.id,this.db.get('roomIntegration',i.id).revision,{state:'completed',resultSnapshots:snapshots});this.ws.release(i.claims);
      });return i;
    }catch(error){const d=this.r.row(i.deliveryId);const save=()=>{const current=this.db.get('roomIntegration',i.id);this.db.update('roomIntegration',i.id,current.revision,{state:'unknown',error:error.message});if(current.state!=='unknown')this.r.append(this.r.row(i.deliveryId),'原整合结果待核实：'+i.id+' '+error.message,hash([i.id,'unknown']));if(postMismatch)this.r.w.findings.record(d,null,{kind:'room-integration',factId:i.id,ordinal:postMismatch[0]},'integration_clean','integration_conflict',postMismatch,{notify:true});};if(postMismatch)this.r.w.findings.write(d,save);else save();throw error;}
  }
  retry(d,c) { return this.r.repairs.retry(d,c); }
  recover() {for(const i of this.db.all('roomIntegration').filter(i=>i.kind==='candidates'&&i.state==='applying'))this.db.update('roomIntegration',i.id,i.revision,{state:'unknown',error:'服务重启，保留原整合意图与资源，等待核实。'});}
}
