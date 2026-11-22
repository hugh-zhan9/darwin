import { roomBasis } from '../god-workflow/room/protocol.mjs';
import { hash } from '../god-workflow/store.mjs';
import { git, gitAsync } from '../god-core/workspaces.mjs';
import { workspaceSnapshot } from '../../src/workspace.mjs';
import { requireValue } from '../god-core/errors.mjs';
export class GitChanges {
  constructor(workflow){this.w=workflow;this.db=workflow.db;}
  prepareTestSource(id,input){return this.w.testMerge.prepareSource(id,input);}
  prepareTestPromotion(id,input){return this.w.testMerge.preparePromotion(id,input);}
  prepare(id,input){const d=this.w.executionRow(id);requireValue(d.revision===input.expectedRevision,'stale_action','交付已变化。');this.w.releases.assertCode(d);
    requireValue(typeof input.message==='string'&&input.message.trim()&&!input.message.includes('\0')&&input.message.length<=500,'invalid_commit','提交说明须为1～500字符。',400);
    const steps=d.workspaces.map((ws,i)=>({repoIndex:i,repository:ws.root,cwd:ws.path,head:git(ws.path,['rev-parse','HEAD']),snapshotId:workspaceSnapshot(ws.path).id,branch:d.branchName??`${d.executionProtocol==='task/v1'?'task':'god-delivery'}/${d.id.slice(0,12)}-${i}`,remote:input.push?git(ws.path,['remote','get-url','origin']):null,state:'pending'})).filter(step=>!d.directoryMode||git(step.cwd,['status','--porcelain','--untracked-files=normal']));
    requireValue(steps.length,'no_changes','没有需要提交的代码变更。');
    for(const step of steps)if(step.remote?.startsWith('http')){const url=new URL(step.remote);requireValue(!url.username&&!url.password&&!url.search,'invalid_remote','远端URL含凭据或查询参数，请先改为凭据管理器认证。');}
    if(input.automatic)this.w.autoRelease.guard(d);
    const businessScope=d.businessRepair&&this.w.business.gitScope(d,steps,input.push===true);
    const payload={...(businessScope?{businessScope,businessObservation:this.inspectionStamp(d,{businessScope,steps,push:input.push===true})}:{}),...(d.executionMode==='room/v1'?{roomBasis:roomBasis(d)}:{}),...(input.automatic?{automatic:true,authorizationHash:hash(d.autoRelease.authorization),targetHash:d.autoRelease.targetHash}:{}),deliveryId:id,snapshotId:d.snapshotId,message:input.message,push:input.push===true,steps};return this.db.create('release',{kind:'git',state:'prepared',payloadHash:hash(payload),...payload});
  }
  inspectionStamp(d,row){return hash([d.id,Object.keys(d.businessRepair),row.businessScope,row.push,row.steps.map(s=>[s.repoIndex,s.repository,s.cwd,s.head,s.snapshotId,s.branch,s.remote])]);}
  businessGuard(d,row){if(d.businessRepair)requireValue(!!row.businessScope&&row.businessScope===this.w.business.gitScope(d,row.steps,row.push),'permission_denied','代码预览缺少本次修复及准确远端授权。');}
  async confirm(id,input){let row=this.db.get('release',id);if(row?.operation?.startsWith('test_'))return this.w.testMerge.confirmGit(id,input);requireValue(row?.kind==='git'&&row.state==='prepared'&&row.revision===input.expectedRevision&&row.payloadHash===input.payloadHash,'stale_action','代码提交预览已变化。');
    const d=this.w.executionRow(row.deliveryId);requireValue(d.snapshotId===row.snapshotId&&(d.executionMode!=='room/v1'||row.roomBasis===roomBasis(d)),'stale_action','采用需求版本已变化，旧代码提交授权失效。');this.w.releases.assertCode(d);await this.w.sourceCurrent(d);if(row.automatic)await this.w.autoRelease.guardGit(row);
    this.businessGuard(this.w.executionRow(d.id),row);for(const s of row.steps)requireValue(git(s.cwd,['rev-parse','HEAD'])===s.head&&workspaceSnapshot(s.cwd).id===s.snapshotId&&(!row.push||git(s.cwd,['remote','get-url','origin'])===s.remote),'snapshot_changed','提交前代码或远端变化。');
    row=this.db.atomic(()=>{const current=this.db.get('release',id);requireValue(current.revision===row.revision&&current.state==='prepared'&&this.w.executionRow(row.deliveryId).snapshotId===row.snapshotId,'stale_action','原动作或采用需求版本已变化。');const owners=this.db.reserveResources(id,row.steps.map(s=>JSON.stringify(['git',s.cwd])));return this.db.update('release',id,current.revision,{state:'submitting',owners,writeStarted:false});});
    const run=this.w.g.runs.create({source:'workflow',workflowId:row.deliveryId,project:d.project,backend:'local',purpose:'git',target:this.w.g.store.target(this.w.config.ownerOpenId)});
    this.db.update('release',id,row.revision,{runId:run.id});
    try{const job=this.w.g.runs.schedule(run,()=>this.apply(id),()=>!this.w.closed);const done=job.done.catch(error=>{this.unstarted(id,error);throw error;});this.w.track(done.catch(()=>{}));return await done;}
    catch(error){this.unstarted(id,error);throw error;}
  }
  unstarted(id,error){const row=this.db.get('release',id);if(row.state!=='submitting'||row.writeStarted!==false)return;this.db.atomic(()=>{for(const o of row.owners)if(this.db.ownership.valid(o.resource_key,'release',id,o.generation))this.db.ownership.release(o.resource_key,'release',id,o.generation);this.db.update('release',id,row.revision,{state:'failed',error:this.w.g.safeError(error)});});if(row.runId){this.w.g.store.updateRun(row.runId,{executionEnded:true});this.w.g.runs.finish(row.runId,'failed');}this.w.changed(row.deliveryId);}
  recover(){for(const row of this.db.all('release').filter(r=>(this.w.supported(r.deliveryId)||this.w.roomRunner.owns(r.deliveryId))&&r.kind==='git')){if(row.operation?.startsWith('test_')&&row.state==='submitting'){if(row.executionStarted===false){this.w.testMerge.unstarted(row.id,row.runId,new Error('原 Git 操作已确认未启动，可继续原批次。'));continue;}this.db.update('release',row.id,row.revision,{state:'unknown',error:'服务重启，先核实原 test Git 操作。'});continue;}if(row.state==='submitting'&&row.writeStarted===false)this.unstarted(row.id,new Error('原代码操作尚未进入写入，已释放占用；可重新预览确认。'));else if(row.state==='submitting')this.db.update('release',row.id,row.revision,{state:'unknown',error:'服务重启，先核实原Git操作。'});else if(['completed','failed'].includes(row.state)&&row.runId){const run=this.w.g.store.runRecord(row.runId);if(run?.source==='workflow'&&run.workflowId===row.deliveryId&&(!run.executionEnded||this.w.g.runs.slots.has(run.id))){this.w.g.store.updateRun(run.id,{executionEnded:true});this.w.g.runs.finish(run.id,row.state);}}}}
  async apply(id){
    let row=this.db.get('release',id),started=false;
    try{
      const d=this.w.executionRow(row.deliveryId);requireValue(d.snapshotId===row.snapshotId&&(d.executionMode!=='room/v1'||row.roomBasis===roomBasis(d)),'stale_action','采用需求版本已变化，旧代码提交授权失效。');this.w.releases.assertCode(d,id);await this.w.sourceCurrent(d);if(row.automatic)await this.w.autoRelease.guardGit(row);
      requireValue(!this.w.closed&&this.db.get('release',id).state==='submitting','stale_action','原Git操作已变化。');
      for(const o of row.owners)requireValue(this.db.ownership.valid(o.resource_key,'release',id,o.generation),'stale_action','原Git资源占用已变化。');
      for(let i=0;i<row.steps.length;i++){
        if(row.automatic)await this.w.autoRelease.guardGit(row);
        const step=this.db.get('release',id).steps[i];
        requireValue(git(step.cwd,['rev-parse','HEAD'])===step.head&&workspaceSnapshot(step.cwd).id===step.snapshotId&&(!row.push||git(step.cwd,['remote','get-url','origin'])===step.remote),'snapshot_changed','排队期间 HEAD、代码或远端变化。');
        this.businessGuard(this.w.executionRow(d.id),row);if(!started)this.db.update('release',id,this.db.get('release',id).revision,{writeStarted:true});started=true;
        if(git(step.cwd,['branch','--show-current'])!==step.branch)git(step.cwd,['switch','-c',step.branch]);
        git(step.cwd,['add','--all']);
        if(git(step.cwd,['status','--porcelain']))git(step.cwd,['-c','commit.gpgsign=false','commit','-m',row.message]);
        const commit=git(step.cwd,['rev-parse','HEAD']);requireValue(workspaceSnapshot(step.cwd).id===step.snapshotId,'snapshot_changed','提交后的代码与已验证快照不一致。');
        this.step(id,i,{commit,state:'committed'});if(d.businessRepair)this.w.business.committed(this.db.get('release',id));
        if(row.push){try{if(row.automatic)await this.w.autoRelease.guardGit(row);this.businessGuard(this.w.executionRow(d.id),row);}catch(error){if(d.businessRepair){this.step(id,i,{pushNotSent:true});error.businessPushNotSent=true;}throw error;}await gitAsync(step.cwd,['push',step.remote,`${commit}:refs/heads/${step.branch}`]);this.step(id,i,{state:'pushed'});}
      }
      return this.finish(id);
    }catch(error){const current=this.db.get('release',id),known=!started||error.businessPushNotSent===true;this.db.atomic(()=>{if(known)for(const o of current.owners)if(this.db.ownership.valid(o.resource_key,'release',id,o.generation))this.db.ownership.release(o.resource_key,'release',id,o.generation);this.db.update('release',id,current.revision,{state:known?'failed':'unknown',...(error.businessPushNotSent&&!current.steps.some(s=>s.state==='pushed')?{pushNotSent:true}:{}),error:this.w.g.safeError(error)});});if(known)this.w.g.store.updateRun(row.runId,{executionEnded:true});this.w.g.runs.finish(row.runId,known?'failed':'unknown');this.w.changed(row.deliveryId);throw error;}
  }
  step(id,index,patch){const row=this.db.get('release',id);return this.db.update('release',id,row.revision,{steps:row.steps.map((s,i)=>i===index?{...s,...patch}:s)});}
  finish(id){const row=this.db.get('release',id),d=this.w.executionRow(row.deliveryId);const result=this.db.atomic(()=>{for(const o of row.owners)this.db.ownership.release(o.resource_key,'release',id,o.generation);const workspaces=d.workspaces.map((ws,i)=>({...ws,base:row.steps.find(s=>s.repoIndex===i)?.commit??ws.base,branch:row.steps.find(s=>s.repoIndex===i)?.branch??ws.branch}));this.w.executionUpdate(d.id,{workspaces});return this.db.update('release',id,row.revision,{state:'completed',completedAt:Date.now()});});if(row.runId){this.w.g.store.updateRun(row.runId,{executionEnded:true});this.w.g.runs.finish(row.runId,'completed');}return result;}
  async inspect(id){let row=this.db.get('release',id);if(row?.operation?.startsWith('test_'))return this.w.testMerge.inspectGit(id);requireValue(row?.kind==='git'&&row.state==='unknown','invalid_git','此代码操作无需核实。');
    const d=this.w.executionRow(row.deliveryId);if(d.businessRepair)requireValue(row.businessScope&&row.businessObservation===this.inspectionStamp(d,row),'permission_denied','旧 Git 操作缺少准确远端核实依据。');
    for(let i=0;i<row.steps.length;i++){const s=this.db.get('release',id).steps[i];if(!s.commit)return row;requireValue(git(s.cwd,['rev-parse','HEAD'])===s.commit&&workspaceSnapshot(s.cwd).id===s.snapshotId,'snapshot_changed','当前代码与原操作不同，未标记完成。');if(row.push){const ref='refs/heads/'+s.branch,remote=await gitAsync(s.cwd,['ls-remote','--heads',s.remote,ref]);if(remote!==s.commit+'\t'+ref)return row;}this.step(id,i,{state:row.push?'pushed':'committed'});}
    return this.finish(id);
  }
}
