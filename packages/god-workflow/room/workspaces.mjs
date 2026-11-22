import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { requireValue } from '../../god-core/errors.mjs';
import { createWorkspace, createRoomWorkspace, roomWorkspacePath, grantWorkspace, grantRoomWorkspace, grantRepository, git } from '../../god-core/workspaces.mjs';
import { roomBasis } from './protocol.mjs';
import { RoomFiles, same, snapshotIdentity } from './files.mjs';

export class RoomWorkspaces {
  constructor(runner) { this.r=runner;this.db=runner.db;this.files=new RoomFiles(runner.w.config); }
  release(claims) { for(const c of claims)this.db.ownership.release(c.resource_key,'release',c.owner_id,c.generation); }
  assertApproved(d,recovery=false) { requireValue((!d.stopRequested||recovery)&&!d.sourceChanged&&d.stage==='develop'&&d.implementationApproval?.basis===roomBasis(d)&&d.decisions.some(x=>x.implementationAuthorized&&x.snapshotId===d.snapshotId&&x.designDigest), 'execution_unavailable','尚未按当前完整设计批准开发。'); }
  intent(d,data,keys) {
    return this.db.atomic(()=>{const id=randomUUID(),claims=this.db.reserveResources(id,keys);return this.db.create('roomIntegration',{id,deliveryId:d.id,state:'applying',basis:roomBasis(d),roomEpoch:d.roomEpoch,generation:d.ownershipGeneration,claims,...data});});
  }
  unknown(intent,error) {const current=this.db.get('roomIntegration',intent.id);this.db.update('roomIntegration',intent.id,current.revision,{state:'unknown',error:error.message});}
  gitKey(root) {return 'room-git:'+git(root,['rev-parse','--path-format=absolute','--git-common-dir']);}
  ensure(d) {
    this.assertApproved(d);
    for(const [i,root] of d.repositories.entries()) {
      if(d.workspaces[i])continue;
      grantRepository(this.r.w.config,d.project,root);
      const base=git(root,['rev-parse','HEAD']),path=join(this.r.w.config.stateDir,'workbench-worktrees',`${d.id}-${i}`);
      const intent=this.intent(d,{kind:'workspace_init',repoIndex:i,root,base,path},[this.gitKey(root)]);
      try {
        const ws=createWorkspace(this.r.w.config,d.id,i,root);
        requireValue(ws.base===base,'unexpected_commit','创建期间仓库 HEAD 变化。');
        this.recoverIntent(intent.id);d=this.r.row(d.id);
      }catch(error){this.unknown(intent,error);throw error;}
    }
    return this.r.row(d.id);
  }
  integration(d,index) {
    const ws=d.workspaces[index];requireValue(ws?.roomSnapshot,'workspace_incomplete','整合基线未保存。');
    const path=grantWorkspace(this.r.w.config,`${d.id}-${index}`,ws.path);
    requireValue(git(path,['rev-parse','HEAD'])===ws.base,'unexpected_commit','整合工作区 HEAD 已改变。');
    return ws;
  }
  prepare(d,a) {
    const guard=()=>this.r.w.business.roomWriter(this.r.row(d.id),this.db.get('attempt',a.id));const repair=guard();
    this.assertApproved(d);const ws=this.integration(d,a.repoIndex),memberKey=`${a.memberId}:${a.repoIndex}`,old=d.roomWorkspaces?.[memberKey];
    requireValue(!this.r.active(d.id).some(x=>x.id!==a.id&&x.memberId===a.memberId&&x.purpose!=='question'),'session_busy','成员仍有在途执行，不能更新基线。');
    requireValue(this.files.capture(ws.path)===ws.roomSnapshot,'workspace_changed','整合目录已偏离宿主快照。');
    const path=roomWorkspacePath(this.r.w.config,d.id,a.memberId,a.repoIndex);
    if(old){grantRoomWorkspace(this.r.w.config,d.id,a.memberId,a.repoIndex,old.path);requireValue(old.path===path&&git(path,['rev-parse','HEAD'])===old.base&&(this.files.capture(path)===old.lastSnapshot||this.db.get('roomTask',a.roomTaskId)?.preserveRepairWorkspace&&this.files.capture(path)===this.db.get('roomTask',a.roomTaskId)?.failureSnapshot),'workspace_changed','成员目录含未收拢改动，不能覆盖。');}
    const task=this.db.get('roomTask',a.roomTaskId);
    if(task?.preserveRepairWorkspace&&old){let prior=this.db.get('attempt',task.resumeOfAttemptId??task.repairOfAttemptId);if(!prior?.baseSnapshot&&task.retainedSnapshotId){const retained=this.db.get('artifact',task.retainedSnapshotId);requireValue(retained?.kind==='member_retained_snapshot'&&retained.deliveryId===d.id&&retained.roomTaskId===task.id&&retained.memberId===a.memberId,'evidence_changed','原保留快照归属不符。');prior=this.db.get('attempt',retained.attemptId);}requireValue(prior?.baseSnapshot&&prior.expectedHead&&!prior.active&&this.db.store.runRecord(prior.runId)?.executionEnded,'retry_unavailable','原失败运行尚未结束。');return {cwd:path,baseSnapshot:prior.baseSnapshot,expectedHead:prior.expectedHead};}
    const beforeSnapshot=old?.lastSnapshot??ws.roomBaseline,targetSnapshot=ws.roomSnapshot;
    // Review validation precedes the claim; invalid files do not poison Git ownership.
    const changes=this.files.changes(this.files.load(beforeSnapshot),this.files.load(targetSnapshot));
    if(old&&old.base!==ws.base)requireValue(d.testIntegration?.steps.some(step=>step.repoIndex===a.repoIndex&&step.workspace===ws.path),'unexpected_commit','成员 HEAD 只能随已采用的原 test 整合前移。');
    if(repair)requireValue(this.files.load(targetSnapshot).id===repair.observedCode,'stale_action','原故障整合基线已变化。');guard();
    const intent=this.intent(d,{kind:'member_baseline',...(repair?{repairRef:a.repairRef}:{}),memberKey,memberId:a.memberId,repoIndex:a.repoIndex,attemptId:a.id,path,root:ws.root,base:ws.base,previousHead:old?.base??ws.base,beforeSnapshot,targetSnapshot,changes},[this.gitKey(ws.root),'room-integration:'+ws.path]);
    try {
      guard();if(!old)createRoomWorkspace(this.r.w.config,d.id,a.memberId,a.repoIndex,ws.root,ws.base);
      const completed=this.recoverIntent(intent.id);
      return {cwd:path,baseSnapshot:completed.resultSnapshot,expectedHead:ws.base};
    }catch(error){this.unknown(intent,error);throw error;}
  }
  recoverIntent(id,recovery=false) {
    let i=this.db.get('roomIntegration',id);if(i?.state==='completed')return i;
    requireValue(i&&['workspace_init','member_baseline'].includes(i.kind)&&['applying','unknown'].includes(i.state),'workspace_incomplete','缺少原工作区意图。');
    try {
      let d=this.r.row(i.deliveryId);this.assertApproved(d,recovery);this.r.w.guard(d);this.r.w.sourceIdentity(d);
      requireValue(i.basis===roomBasis(d)&&(i.roomEpoch===d.roomEpoch||recovery)&&this.db.ownership.valid(d.sourceKey,'workflow',d.id,i.generation),'stale_action','原工作区依据已变化。');
      for(const c of i.claims)requireValue(this.db.ownership.valid(c.resource_key,'release',i.id,c.generation),'resource_busy','原资源归属已变化。');
      // Never recreate after an uncertain Git operation; recover only its exact
      // existing worktree, confirmed HEAD and common repository metadata.
      const guard=()=>{if(i.kind!=='member_baseline')return;const d=this.r.row(i.deliveryId),a=this.db.get('attempt',i.attemptId),b=this.r.w.business.roomWriter(d,a);if(b||i.repairRef||Object.values(d.businessRepair??{}).some(x=>x.originalRepoIndex===i.repoIndex))requireValue(b&&a.repairRef===i.repairRef&&a.memberId===i.memberId&&a.repoIndex===i.repoIndex&&a.cwd===i.path&&this.files.load(i.targetSnapshot).id===b.observedCode,'stale_action','原工作区意图不属于本次受限修复。');};guard();
      if(i.kind==='workspace_init')grantWorkspace(this.r.w.config,`${d.id}-${i.repoIndex}`,i.path);
      else {grantRoomWorkspace(this.r.w.config,d.id,i.memberId,i.repoIndex,i.path);requireValue(!this.r.active(d.id).some(a=>a.id!==i.attemptId&&a.memberId===i.memberId&&a.purpose!=='question'),'session_busy','原成员还在执行。');const a=this.db.get('attempt',i.attemptId);requireValue(!a?.submitted,'session_busy','已提交成员不能更新基线。');}
      requireValue((git(i.path,['rev-parse','HEAD'])===i.base||i.kind==='member_baseline'&&git(i.path,['rev-parse','HEAD'])===i.previousHead)&&this.gitKey(i.path)===this.gitKey(i.root),'unexpected_commit','原工作区 Git 身份不符。');
      if(i.kind==='workspace_init')requireValue(git(i.path,['status','--porcelain','--untracked-files=all'])==='','workspace_changed','新整合工作区含未归属修改。');
      else {
        const current=snapshotIdentity(this.files.load(this.files.capture(i.path))),known=new Map(snapshotIdentity(this.files.load(i.beforeSnapshot)).map(f=>[f.path,f]));
        for(const change of i.changes){const actual=this.files.current(i.path,change.path);requireValue(same(actual,change.before)||same(actual,change.after),'workspace_changed','成员基线出现第三种内容。');if(actual)known.set(change.path,{path:change.path,...actual});else known.delete(change.path);}
        requireValue(same(current,[...known.values()].sort((a,b)=>a.path.localeCompare(b.path))),'workspace_changed','成员基线之外出现未归属修改。');
        for(const change of i.changes){guard();this.files.apply(i.path,change,i.repairRef?guard:undefined);}
        if(git(i.path,['rev-parse','HEAD'])!==i.base){requireValue(git(i.path,['branch','--show-current'])==='','unexpected_commit','成员工作区必须保持 detached HEAD。');guard();git(i.path,['update-ref','--no-deref','HEAD',i.base,i.previousHead]);}
        guard();git(i.path,['read-tree',i.base]);
      }
      const snapshot=this.files.capture(i.path);
      if(i.kind==='member_baseline')requireValue(same(snapshotIdentity(this.files.load(snapshot)),snapshotIdentity(this.files.load(i.targetSnapshot))),'workspace_changed','成员基线未完整应用。');
      this.db.atomic(()=>{guard();d=this.r.row(d.id);if(i.kind==='workspace_init'){requireValue(!d.workspaces[i.repoIndex],'workspace_changed','整合目录已登记。');const workspaces=[...d.workspaces];workspaces[i.repoIndex]={path:i.path,root:i.root,base:i.base,roomSnapshot:snapshot,roomBaseline:snapshot};this.r.update(d.id,{workspaces});}
        else this.r.update(d.id,{roomWorkspaces:{...d.roomWorkspaces,[i.memberKey]:{path:i.path,root:i.root,base:i.base,lastSnapshot:snapshot}}});
        i=this.db.update('roomIntegration',i.id,this.db.get('roomIntegration',i.id).revision,{state:'completed',resultSnapshot:snapshot});this.release(i.claims);
      });return i;
    }catch(error){this.unknown(i,error);throw error;}
  }
  recover() {for(const i of this.db.all('roomIntegration').filter(i=>['workspace_init','member_baseline'].includes(i.kind)&&i.state==='applying'))this.unknown(i,Error('服务重启，核实原工作区后恢复。'));}
  retain(d,a) {
    requireValue(!a.active&&this.db.store.runRecord(a.runId)?.executionEnded,'retry_unavailable','原成员尚未核实结束。');
    const path=grantRoomWorkspace(this.r.w.config,d.id,a.memberId,a.repoIndex,a.cwd);
    requireValue(git(path,['rev-parse','HEAD'])===a.expectedHead,'unexpected_commit','原成员改变 HEAD，保留现场待核实。');
    const resultSnapshot=this.files.capture(path),artifact=this.db.create('artifact',{deliveryId:d.id,roomTaskId:a.roomTaskId,attemptId:a.id,memberId:a.memberId,kind:'member_retained_snapshot',basis:a.basis,repoIndex:a.repoIndex,expectedHead:a.expectedHead,baseSnapshot:a.baseSnapshot,resultSnapshot,summary:'已核实终止的未完成成员改动，保留原字节供恢复',valid:false});
    const task=this.db.get('roomTask',a.roomTaskId);this.db.update('roomTask',task.id,task.revision,{failureSnapshot:resultSnapshot,retainedSnapshotId:artifact.id});
    return artifact;
  }
  adoptRetained(d,taskIds) {
    const roomWorkspaces={...d.roomWorkspaces};let changed=false;
    for(const id of taskIds){const task=this.db.get('roomTask',id),artifact=task.retainedSnapshotId&&this.db.get('artifact',task.retainedSnapshotId);if(!artifact)continue;
      const a=this.db.get('attempt',artifact.attemptId),key=`${task.memberId}:${task.repoIndex}`,saved=roomWorkspaces[key];
      requireValue(artifact.kind==='member_retained_snapshot'&&artifact.deliveryId===d.id&&artifact.roomTaskId===task.id&&artifact.memberId===task.memberId&&a?.roomTaskId===task.id&&!a.active&&this.db.store.runRecord(a.runId)?.executionEnded,'evidence_changed','原终止快照归属未确认。');
      if(!saved||saved.path!==a.cwd||this.r.active(d.id).some(x=>x.memberId===task.memberId&&x.repoIndex===task.repoIndex&&x.mode==='write'))continue;
      const path=grantRoomWorkspace(this.r.w.config,d.id,task.memberId,task.repoIndex,saved.path);
      // Only the exact captured image is attributable. Later human edits retain
      // the old watermark and will fail the ordinary baseline preimage guard.
      if(git(path,['rev-parse','HEAD'])===artifact.expectedHead&&this.files.capture(path)===artifact.resultSnapshot){roomWorkspaces[key]={...saved,lastSnapshot:artifact.resultSnapshot};changed=true;}
    }
    return changed?this.r.update(d.id,{roomWorkspaces}):d;
  }
  candidate(d,a,result) {
    const path=grantRoomWorkspace(this.r.w.config,d.id,a.memberId,a.repoIndex,a.cwd);
    requireValue(git(path,['rev-parse','HEAD'])===a.expectedHead,'unexpected_commit','成员改变 HEAD，候选未采用。');
    const resultSnapshot=this.files.capture(path),base=this.files.load(a.baseSnapshot),after=this.files.load(resultSnapshot),changes=this.files.changes(base,after);
    const candidate=this.db.create('artifact',{deliveryId:d.id,roomTaskId:a.roomTaskId,attemptId:a.id,memberId:a.memberId,kind:'code_candidate',stage:d.stage,basis:a.basis,repoIndex:a.repoIndex,expectedHead:a.expectedHead,baseSnapshot:a.baseSnapshot,resultSnapshot,changes,checks:result.checks??[],checkReason:result.checkReason??null,acceptance:result.acceptance??null,integrationContextId:d.testIntegration?.integrationId??null,valid:true});
    const key=`${a.memberId}:${a.repoIndex}`;this.r.update(d.id,{roomWorkspaces:{...d.roomWorkspaces,[key]:{...d.roomWorkspaces[key],lastSnapshot:resultSnapshot}}});return candidate;
  }
}
