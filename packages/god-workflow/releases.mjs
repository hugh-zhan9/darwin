import { prepareIntegrated,releaseBinding,selectedTargets } from './release-preparation.mjs';
import { CommandReleases } from '../god-integrations/command-release.mjs';
import { NeutralFluxReleases } from '../god-integrations/flux.mjs';
import { resourceKey } from '../god-integrations/release-target.mjs';
import {roomBasis} from './room/protocol.mjs';
import {releaseEnvironment} from './auto-release.mjs';
import { randomUUID } from 'node:crypto';
import { hash } from './store.mjs';
import { requireValue } from '../god-core/errors.mjs';
import { FluxReleases } from '../god-integrations/flux.mjs';
import { git } from '../god-core/workspaces.mjs';
import { workspaceSnapshot } from '../../src/workspace.mjs';
import { runCommand } from '../god-core/commands.mjs';
const busy=new Set(['submitting','unknown','approval_required','running','deployed','verifying','finalizing','accepting']);
export class Releases {
  constructor(workflow,{adapter=new FluxReleases(),command=runCommand}={}){this.w=workflow;this.db=workflow.db;this.adapter=adapter;this.command=command;this.clients=new Map();this.closed=false;this.controllers=new Map();this.executions=new Set();}
  close(){this.closed=true;this.adapter.close?.();for(const a of this.clients.values())a.close?.();for(const c of this.controllers.values())c.abort();}
  adapterFor(d,row){if(!d.integrationSnapshot)return this.adapter;const provider=row?.providerId??(d.integrationSnapshot.flux.enabled?'flux':'command');requireValue(provider===(d.integrationSnapshot.flux.enabled?'flux':'command')&&(!row||row.integrationDigest===d.integrationDigest),'release_identity','发布集成身份已变化。');const key=hash([provider,d.integrationSnapshot.flux]);if(!this.clients.has(key))this.clients.set(key,provider==='command'?new CommandReleases():new NeutralFluxReleases({bin:d.integrationSnapshot.flux.bin==='flux'?undefined:d.integrationSnapshot.flux.bin,env:{...process.env,FLUX_API_BASE:d.integrationSnapshot.flux.apiBase}}));return this.clients.get(key);}
  row(id){const row=this.db.get('release',id);requireValue(row?.kind==='deploy','not_found','发布记录不存在。',404);return row;}
  change(id,patch){const old=this.row(id),next=this.db.update('release',id,old.revision,patch);this.w.changed(old.deliveryId);return next;}
  list(deliveryId){return this.db.all('release').filter(r=>r.kind==='deploy'&&r.deliveryId===deliveryId);}
  assertCode(d,ownGitId,allowAcceptance=false){
    if(d.executionMode==='room/v1'){const r=this.w.roomRunner;requireValue(!r.inputs.writeBarrier(d)&&!d.roomChange&&!r.active(d.id).some(a=>a.stage!=='acceptance'||!allowAcceptance)&&!this.db.all('roomIntegration').some(i=>i.deliveryId===d.id&&['applying','unknown'].includes(i.state)),'not_verified','小黑屋仍有活动或未核实执行。');r.stages.assert(d,'verify');}
    requireValue(!this.db.all('release').some(r=>r.kind==='git'&&r.id!==ownGitId&&r.deliveryId===d.id&&['submitting','unknown'].includes(r.state)),'git_unknown','先核实原代码提交或推送。');
    requireValue((['verified','completed','published'].includes(d.state)&&d.stage==='release'&&!d.activeAttemptId||d.workflowContractVersion===2&&d.stage==='acceptance'&&(allowAcceptance||d.state==='completed'&&!d.activeAttemptId))&&!d.sourceChanged,'not_verified','先完成当前需求的检查和审查。');
    if(d.executionMode==='room/v1')return;
    for(let i=0;i<d.repositories.length;i++) {const ws=d.workspaces[i],artifact=this.w.artifacts(d.id).filter(a=>a.stage==='verify'&&a.repoIndex===i&&a.valid&&a.snapshotId===d.snapshotId&&a.verdict==='pass').at(-1);requireValue(ws&&artifact?.codeSnapshot===workspaceSnapshot(ws.path).id&&(d.workflowContractVersion!==2||artifact.acceptancePlanDigest===hash(d.acceptancePlans??{})),'snapshot_changed','当前代码与验证结论不一致。');}
  }
  async targets(id){
    const d=this.w.executionRow(id);this.assertCode(d);if(d.integrationSnapshot){const {binding}=releaseBinding(this,d);const rows=await selectedTargets(this,d,binding);for(const item of rows)await this.adapterFor(d).target({...item,cwd:d.workspaces[item.repoIndex].path});return rows.map(({repoIndex,target,rollback})=>({repoIndex,target,rollback}));}const rows=[];
    for(const [repoIndex,ws]of d.workspaces.entries())for(const item of await this.adapter.targets(ws.path)){
      requireValue(typeof item.environment==='string'&&typeof item.job==='string','invalid_target','发布目标列表无效。');
      const target=await this.adapter.inspectTarget(item.environment,item.job,ws.path);
      requireValue(target.environment===item.environment&&target.job===item.job,'invalid_target','平台目标身份不一致。');rows.push({...target,repoIndex,repository:ws.root,serviceName:item.serviceName});
    }return rows;
  }
  async prepare(id,input){
    const d=this.w.executionRow(id);if(d.integrationSnapshot)return prepareIntegrated(this,d,input);requireValue(!d.activeAttemptId&&(d.stage==='release'||d.stage==='acceptance'&&d.state==='completed'),'release_busy','先结束当前运行再准备发布。');requireValue(d.revision===input.expectedRevision,'stale_action','交付已变化。');this.assertCode(d);await this.w.sourceCurrent(d);
    requireValue(typeof input.changeContent==='string'&&input.changeContent.trim()&&!input.changeContent.includes('\0')&&input.changeContent.length<=6000,'invalid_release','请填写本次变更与影响。',400);
    const project=this.w.project(d.project),steps=[],dynamic=input.targets!==undefined,pipeline=input.automatic&&d.autoRelease?.mode==='test_pipeline';
    requireValue(!(dynamic&&input.environmentIds!==undefined),'invalid_release','发布目标不能同时使用两种来源。',400);
    requireValue(!dynamic||d.directoryMode||pipeline,'invalid_release','当前交付不支持目录目标选择。',400);
    const targets=dynamic?input.targets:input.environmentIds?.map(id=>project.environments.find(e=>e.id===id));
    requireValue(Array.isArray(targets)&&targets.length>0&&targets.length<=40&&targets.every(Boolean),'invalid_release','请选择准确发布目标。',400);
    const keys=new Set();
    if(input.automatic)this.w.autoRelease.guard(d);
    for(const env of targets){
      requireValue(Number.isSafeInteger(env.repoIndex)&&typeof env.environment==='string'&&typeof env.job==='string','invalid_release','发布目标信息无效。',400);
      const key=JSON.stringify([env.repoIndex,env.environment,env.job]);requireValue(!keys.has(key),'invalid_release','发布目标重复。',400);keys.add(key);
      const cwd=d.workspaces[env.repoIndex]?.path;requireValue(cwd,'workspace_missing','发布仓库工作区缺失。');
      requireValue(!git(cwd,['status','--porcelain','--untracked-files=normal']),'commit_required','验证后的代码尚未提交，请先在代码变更页确认提交。');
      const commit=git(cwd,['rev-parse','HEAD']),branch=pipeline?this.w.testMerge.targetRef(d,env.repoIndex).slice('refs/heads/'.length):git(cwd,['branch','--show-current']);requireValue(branch,'branch_required','发布需要明确分支。');
      const inspected=pipeline?env:dynamic?await this.adapter.inspectTarget(env.environment,env.job,cwd):env;
      const target=await this.adapter.target(inspected,cwd);
      requireValue(!dynamic||(target.environment===env.environment&&target.job===env.job&&target.host===inspected.host&&target.tenant===inspected.tenant&&target.serviceId===inspected.serviceId),'target_mismatch','平台目标身份已变化。');
      if(input.automatic){requireValue(d.autoRelease.environments.includes(releaseEnvironment(target.environment)),'invalid_auto_release','自动发布仅允许已授权 test / qa 环境。',403);for(const field of ['host','tenant','serviceId','job','environment'])requireValue(env[field]===target[field],'target_mismatch','自动发布目标变化，请重新核对。');}
      if(pipeline){requireValue(target.gitRemote,'target_mismatch','平台缺少 Git 仓库身份。');await this.w.autoRelease.test.assertTarget(d,target,env.repoIndex);await this.w.autoRelease.test.assertPromotion(d,{repoIndex:env.repoIndex,cwd,commit,branch});}
      const commands=dynamic?[]:(env.healthCommands??[]);this.w.validateCommands(commands);if(!dynamic){requireValue(commands.length,'checks_missing','发布目标尚未配置上线后检查命令。');requireValue(typeof env.rollback==='string'&&env.rollback.trim(),'rollback_missing','请在项目设置中明确回滚依据。');}
      steps.push({environmentId:env.id??key,repoIndex:env.repoIndex,repository:d.workspaces[env.repoIndex].root,cwd,commit,branch,target,changeContent:input.changeContent,healthCommands:commands,rollback:env.rollback??'未配置自动回滚；需核对平台历史发布记录。',...(dynamic?{verificationMode:'platform'}:{}),state:'pending',codeSnapshot:workspaceSnapshot(cwd).id});
    }
    this.assertCode(this.w.executionRow(d.id));requireValue(this.w.executionRow(d.id).revision===input.expectedRevision&&this.w.project(d.project).revision===project.revision,'stale_action','准备期间交付或目标配置变化。');
    const payload={...(d.executionMode==='room/v1'?{roomBasis:roomBasis(d)}:{}),snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,mappingRevision:dynamic?null:project.revision,...(input.automatic?{automatic:true,authorizationHash:hash(d.autoRelease.authorization)}:{}),...(pipeline?{testPipeline:true,promotionId:d.autoRelease.gitId}:{}),steps};const row=this.db.create('release',{kind:'deploy',deliveryId:d.id,state:'prepared',payloadHash:hash(payload),...payload});this.w.changed(d.id);return row;
  }
  async guard(row){
    const d=this.w.executionRow(row.deliveryId);this.assertCode(d);if(d.integrationSnapshot){requireValue(row.integrationDigest===d.integrationDigest&&row.bindingDigest===hash(row.releaseBinding),'release_identity','发布绑定已变化。');if(row.state==='prepared'){requireValue(row.automatic?row.authorizationHash===hash(d.autoRelease.authorization)&&d.autoRelease.releaseId===row.id:d.revision===row.deliveryRevision,'stale_action','交付已变化。');if(row.firstBinding)requireValue(this.w.project(d.project).revision===row.projectRevision&&hash(releaseBinding(this,d).binding)===row.bindingSourceDigest,'stale_action','首次绑定配置已变化。');}for(const step of row.steps)await this.adapterFor(d,row).target(step);}requireValue((d.executionMode!=='room/v1'||row.roomBasis===roomBasis(d))&&d.snapshotId===row.snapshotId&&(row.mappingRevision===null||this.w.project(d.project).revision===row.mappingRevision),'stale_action','需求或发布配置变化，旧授权失效。');await this.w.sourceCurrent(d);
    if(row.automatic){this.w.autoRelease.guard(d);requireValue(hash(d.autoRelease.authorization)===row.authorizationHash,'auto_release_authorization','自动发布授权已变化。');}
    for(const step of row.steps)if(!d.integrationSnapshot&&step.verificationMode==='platform'){
      const target=await this.adapter.target(step.target,step.cwd);requireValue(['host','tenant','environment','job','serviceId'].every(key=>target[key]===step.target[key]),'target_mismatch','发布目标身份已变化。');
      if(row.testPipeline){requireValue(row.promotionId===d.autoRelease.gitId,'test_not_promoted','发布不属于原 test 提升。');await this.w.autoRelease.test.assertTarget(d,target,step.repoIndex);await this.w.autoRelease.test.assertPromotion(d,step);}
      if(row.automatic)requireValue(d.autoRelease.environments.includes(releaseEnvironment(target.environment)),'invalid_auto_release','自动发布不能进入未授权环境。',403);
    }
    for(const step of row.steps)requireValue(git(step.cwd,['rev-parse','HEAD'])===step.commit&&workspaceSnapshot(step.cwd).id===step.codeSnapshot,'snapshot_changed','准备发布后代码发生变化。');
    if(row.testPipeline)this.w.autoRelease.guard(this.w.executionRow(d.id));
    requireValue(!this.closed&&!this.w.closed,'service_closed','服务正在关闭。');
  }
  async confirm(id,input){
    let row=this.row(id);requireValue(row.revision===input.expectedRevision&&row.state==='prepared'&&row.payloadHash===input.payloadHash,'stale_action','发布预览已变化。');await this.guard(row);
    const resources=row.steps.map(s=>resourceKey(s.target));
    row=this.db.atomic(()=>{const current=this.row(id);requireValue(current.revision===row.revision&&current.state==='prepared','stale_action','发布状态已变化。');if(current.firstBinding)this.db.store.bindRelease(current);const owners=this.db.reserveResources(id,row.testPipeline?[...new Set(resources)]:resources);return this.change(id,{state:'submitting',owners,bindingConfirmed:true,authorizedAt:Date.now()});});
    this.w.track(this.execute(id).catch(e=>this.unknown(id,e)));return this.row(id);
  }
  async execute(id,onlyIndex){
    requireValue(!this.executions.has(id),'release_busy','原发布仍在执行。');this.executions.add(id);try{return await this.executeSteps(id,onlyIndex);}finally{this.executions.delete(id);}
  }
  scheduleStep(id,index,purpose,work){
    const row=this.row(id),step=row.steps[index];
    const run=this.db.atomic(()=>{const run=this.w.g.runs.create({source:'workflow',workflowId:row.deliveryId,project:this.w.executionRow(row.deliveryId).project,backend:'local',target:this.w.g.store.target(this.w.config.ownerOpenId),purpose});this.change(id,{steps:row.steps.map((s,i)=>i===index?{...s,runId:run.id,pendingLocal:true,resumeState:step.state}:s)});return run;});
    try{return this.w.g.runs.schedule(run,()=>work(run),()=>!this.closed).done.catch(error=>{this.unstarted(id,index,run.id,error);throw error;});}
    catch(error){this.unstarted(id,index,run.id,error);return Promise.reject(error);}
  }
  unstarted(id,index,runId,error){
    const step=this.row(id).steps[index];if(step.runId!==runId||step.pendingLocal!==true)return;
    const state=step.resumeState==='approval_submitting'?'approval_required':step.resumeState==='pending'?'failed':step.resumeState;
    this.db.atomic(()=>{this.step(id,index,{state,pendingLocal:false,executionRequested:step.resumeState==='approval_submitting'?false:step.executionRequested,error:this.w.g.safeError(error)});this.w.g.store.updateRun(runId,{executionEnded:true});});
    this.w.g.runs.finish(runId,'failed');
  }
  async executeSteps(id,onlyIndex){
    let row=this.row(id);
    for(let index=0;index<row.steps.length;index++){
      if(onlyIndex!==undefined&&index!==onlyIndex)continue;
      const step=this.row(id).steps[index];if(step.state==='verified')continue;
      if(!['pending','approval_submitting'].includes(step.state))return;
      await this.guard(this.row(id));for(const owner of this.row(id).owners)requireValue(this.db.ownership.valid(owner.resource_key,'release',id,owner.generation),'stale_action','发布资源已变化。');
      const done=this.scheduleStep(id,index,'release',async run=>{
        try {
          const current=this.row(id);await this.guard(current);
          requireValue(!this.closed && this.row(id).steps[index].state===step.state,'stale_action','排队期间发布状态变化。');
          for(const owner of this.row(id).owners)requireValue(this.db.ownership.valid(owner.resource_key,'release',id,owner.generation),'stale_action','排队期间发布资源变化。');
        } catch(error){throw Object.assign(error,{status:'failed',submitted:false});}
        this.step(id,index,{state:'submitting',pendingLocal:false,runId:run.id,processPid:null,processEnded:false,receiptState:null,healthStarted:false,healthPid:null,healthEnded:false});
        try{
          const onSpawn=pid=>this.step(id,index,{processPid:pid,processEnded:false});
          const result=step.state==='approval_submitting'?await this.adapterFor(this.w.executionRow(this.row(id).deliveryId),this.row(id)).executeApproved(step,{onSpawn}):await this.adapterFor(this.w.executionRow(this.row(id).deliveryId),this.row(id)).deploy(step,{onSpawn});
          this.step(id,index,{...result,receiptState:result.state,processEnded:false});
          const observed=this.row(id).steps[index];if(observed.processPid&&this.groupAlive(observed.processPid))throw Object.assign(new Error('原发布命令进程组尚未退出。'),{uncertain:true});
          this.step(id,index,{...result,processEnded:true});
          if(result.state==='deployed')await this.verify(id,index);if(result.state==='failed')this.unknown(id,new Error('发布未提交。'));
          this.w.g.store.updateRun(run.id,{executionEnded:result.state!=='unknown'});this.w.g.runs.finish(run.id,['unknown','failed'].includes(result.state)?result.state:'completed');
        }catch(error){if(step.state==='pending'&&error.submitted===false&&!this.row(id).steps[index].processPid){this.step(id,index,{state:'failed',processEnded:true,error:this.w.g.safeError(error)});this.w.g.store.updateRun(run.id,{executionEnded:true});this.w.g.runs.finish(run.id,'failed');throw error;}const known=this.row(id).steps[index].state==='deployed'&&!error.uncertain;this.step(id,index,{state:known?'deployed':'unknown',error:this.w.g.safeError(error)});if(known)this.w.g.store.updateRun(run.id,{executionEnded:true});this.w.g.runs.finish(run.id,known?'failed':'unknown');const current=this.row(id).steps[index];if(this.localEnded(current))this.settleLocal(current,known?'failed':'unknown');throw error;}
      });
      await done;
      row=this.row(id);if(row.steps[index].state!=='verified')return;
    }
    row=this.row(id);if(row.steps.every(s=>s.state==='verified'))this.finalize(id);
    else if(onlyIndex!==undefined&&row.steps.some(s=>s.state==='pending'))await this.executeSteps(id);
  }
  finalize(id){
    const candidate=this.row(id),delivery=this.w.executionRow(candidate.deliveryId);
    if(this.w.acceptance.applies(delivery,candidate)){if(!candidate.acceptanceAttemptId)this.w.acceptance.begin(id);return this.row(id);}
    return this.db.atomic(()=>{
    const row=this.row(id),alreadyVerified=row.state==='verified';
    requireValue(row.steps.every(s=>s.state==='verified'),'release_pending','仍有发布步骤未验收。');
    let result=row;
    if(!alreadyVerified){for(const o of row.owners)this.db.ownership.release(o.resource_key,'release',id,o.generation);result=this.change(id,{state:'verified',verifiedAt:Date.now()});}
    const d=this.w.executionRow(row.deliveryId);
    if(d.snapshotId===row.snapshotId&&!d.sourceChanged&&!d.activeAttemptId&&(d.stage==='release'||d.stage==='acceptance'&&d.state==='completed')&&['verified','published','completed'].includes(d.state)){
      if(alreadyVerified){
        this.assertCode(d);requireValue((row.materialDigest??null)===(d.materialDigest??null),'snapshot_changed','原发布的文档依据与当前采用版本不一致。');
        if(row.automatic){this.w.autoRelease.guard(d);requireValue(d.autoRelease.releaseId===row.id&&hash(d.autoRelease.authorization)===row.authorizationHash,'auto_release_authorization','原发布授权已变化。');}
        for(const step of row.steps)requireValue(d.workspaces[step.repoIndex]?.path===step.cwd&&step.codeSnapshot===workspaceSnapshot(step.cwd).id&&step.commit===git(step.cwd,['rev-parse','HEAD']),'snapshot_changed','原发布版本与当前代码不一致。');
      }
      if(d.workflowContractVersion===2&&d.stage==='acceptance'&&d.state==='completed'){this.w.acceptance.assertCompleted(d);return result;}
      const platformOnly=d.workflowContractVersion===2||row.steps.some(s=>['platform','command'].includes(s.verificationMode)),state=platformOnly?'published':'completed';
      if(d.state!==state||row.automatic&&(d.autoRelease?.status!=='published'||d.autoRelease?.error))this.w.executionUpdate(row.deliveryId,{state,summary:platformOnly?'所选环境平台发布已完成；尚未执行额外业务验收。':'所选环境发布及验收完成；平台回写单独确认。',...(row.automatic?{autoRelease:{...d.autoRelease,status:'published',error:null}}:{})});
    }
    return result;
  });}
  step(id,index,patch){const row=this.row(id),steps=row.steps.map((s,i)=>i===index?{...s,...patch}:s);const states=steps.map(s=>s.state),state=states.includes('unknown')?'unknown':states.includes('approval_required')?'approval_required':states.includes('deployed')?'deployed':states.includes('verifying')?'verifying':states.every(s=>s==='verified')?'finalizing':'running';return this.change(id,{steps,state});}
  async verify(id,index){
    const step=this.row(id).steps[index],controller=new AbortController();this.controllers.set(id,controller);this.step(id,index,{state:'verifying'});const evidence=[];
    try{if(step.verificationMode==='command'){requireValue(step.receipt?.state==='deployed'&&step.receipt.effectsKnown,'release_pending','缺少真实发布报告。');evidence.push({kind:'command',commit:step.commit,target:step.target,versions:step.receipt.versions});}else if(step.verificationMode==='platform'){requireValue(step.receipt?.status==='done','release_pending','缺少平台本次发布完成回执。');evidence.push({kind:'platform',status:'done',commit:step.commit,environment:step.target.environment,job:step.target.job,note:'仅平台发布完成，未执行额外业务验收。'});}
      for(const args of step.healthCommands){let result;this.step(id,index,{healthStarted:true,healthEnded:false,healthPid:null});try{result=await this.command(args,{cwd:step.cwd,values:{workspace:step.cwd,commit:step.commit},signal:controller.signal,maxBytes:65536,onSpawn:pid=>this.step(id,index,{healthPid:pid,healthEnded:false})});this.step(id,index,{healthEnded:true});}catch(e){if(!e.uncertain)this.step(id,index,{healthEnded:true});if(e.evidence)evidence.push(e.evidence);this.step(id,index,{state:e.uncertain?'unknown':'deployed',verification:evidence,error:this.w.g.safeError(e)});throw e;}evidence.push(result);requireValue(result.code===0,'health_failed','上线后检查未通过。');}
      this.step(id,index,{state:'verified',verification:evidence,verifiedAt:Date.now()});
    }finally{this.controllers.delete(id);}
  }
  unknown(id,error){const row=this.row(id);if(row.acceptanceAttemptId)return;if(row.automatic&&row.state!=='verified')this.w.autoRelease.patch(row.deliveryId,{status:'needs_inspection',error:this.w.g.safeError(error)});if(row.state==='verified')return;if(row.steps.every(s=>s.state==='verified')){this.change(id,{state:'finalizing',error:this.w.g.safeError(error)});return;}if(row.steps.every(s=>['pending','verified','failed'].includes(s.state))){this.db.atomic(()=>{for(const o of row.owners)if(this.db.ownership.valid(o.resource_key,'release',id,o.generation))this.db.ownership.release(o.resource_key,'release',id,o.generation);this.change(id,{state:'failed',error:this.w.g.safeError(error)});});return;}this.change(id,{state:row.steps.some(s=>s.state==='unknown'||s.state==='submitting'||s.state==='approval_submitting')?'unknown':row.state,error:this.w.g.safeError(error)});}
  groupAlive(pid){try{process.kill(-pid,0);return true;}catch(error){return error.code!=='ESRCH';}}
  localEnded(step){if(step.healthStarted)return step.healthEnded===true||!!step.healthPid&&!this.groupAlive(step.healthPid);return step.processEnded===true||!!step.processPid&&!this.groupAlive(step.processPid);}
  settleLocal(step,state){if(!step.runId)return;this.w.g.store.updateRun(step.runId,{executionEnded:true});this.w.g.runs.finish(step.runId,state);this.w.g.runs.slots.delete(step.runId);this.w.g.runs.drain();}
  async inspect(id){
    let row=this.row(id);if(row.acceptanceAttemptId){const a=this.db.get('attempt',row.acceptanceAttemptId);if(a?.active)await this.w.acceptance.inspect(a);return this.row(id);}if(this.executions.has(id))return row;if(row.state==='finalizing')return row.testPipeline?row:this.finalize(id);requireValue(busy.has(row.state),'invalid_release','此发布无需核实。');
    for(let i=0;i<row.steps.length;i++){const step=this.row(id).steps[i];if((step.healthStarted||step.processPid)&&!this.localEnded(step))continue;if(step.runId&&this.localEnded(step))this.settleLocal(step,['unknown','submitting'].includes(step.state)?'unknown':'completed');if(step.state==='unknown'&&step.receiptState&&['deployed','approval_required'].includes(step.receiptState)&&this.localEnded(step)){this.step(id,i,{state:step.receiptState,processEnded:true,healthEnded:step.healthStarted?true:step.healthEnded});continue;}if(['unknown','approval_required','submitting','running'].includes(step.state)){const result=await this.adapterFor(this.w.executionRow(row.deliveryId),row).inspect(step);this.step(id,i,step.executionRequested&&result.state==='approval_required'?{...result,state:'unknown'}:result);}}
    return this.row(id);
  }
  async executeApproval(id,expected,index){const row=this.row(id);requireValue(row.revision===expected&&!this.executions.has(id)&&row.steps[index]?.state==='approval_required'&&!row.steps[index]?.executionRequested,'stale_action','原审批状态已变化。');await this.guard(row);requireValue(this.row(id).revision===expected,'stale_action','核实期间审批状态变化。');this.step(id,index,{state:'approval_submitting',executionRequested:true});this.w.track(this.execute(id,index).catch(e=>this.unknown(id,e)));return this.row(id);}
  async verifyAgain(id,expected,index){
    const row=this.row(id);requireValue(row.revision===expected&&!this.executions.has(id)&&row.steps[index]?.state==='deployed','stale_action','原部署或验收状态已变化。');await this.guard(row);requireValue(this.row(id).revision===expected,'stale_action','核实期间状态变化。');
    // Hold the operation while queued as well, so another UI cannot enqueue a
    // second health check against the same already-deployed release.
    this.executions.add(id);
    const done=this.scheduleStep(id,index,'release-verify',async run=>{
      await this.guard(this.row(id));for(const owner of this.row(id).owners)requireValue(this.db.ownership.valid(owner.resource_key,'release',id,owner.generation),'stale_action','排队期间发布资源变化。');
      this.step(id,index,{pendingLocal:false,state:'verifying',healthStarted:false,healthPid:null,healthEnded:false});
      try{await this.verify(id,index);this.w.g.store.updateRun(run.id,{executionEnded:true});this.w.g.runs.finish(run.id,'completed');await this.executeSteps(id);}
      catch(error){if(!error.uncertain)this.w.g.store.updateRun(run.id,{executionEnded:true});this.w.g.runs.finish(run.id,error.uncertain?'unknown':'failed');throw error;}
    });
    this.w.track(done.catch(e=>this.unknown(id,e)).finally(()=>this.executions.delete(id)));return this.row(id);
  }
  recover(){
    for(const row of this.db.all('release').filter(r=>(this.w.supported(r.deliveryId)||this.w.roomRunner.owns(r.deliveryId))&&r.kind==='deploy'&&r.state!=='prepared')){
      if(row.acceptanceAttemptId)continue;
      for(let index=0;index<row.steps.length;index++){
        let step=this.row(row.id).steps[index];
        if(step.pendingLocal===true)this.unstarted(row.id,index,step.runId,new Error('服务重启，原排队操作尚未执行。'));
        step=this.row(row.id).steps[index];const run=step.runId&&this.w.g.store.runRecord(step.runId);
        if(run?.source==='workflow'&&run.workflowId===row.deliveryId&&this.localEnded(step)&&(!run.executionEnded||this.w.g.runs.slots.has(run.id)))this.settleLocal(step,['unknown','submitting','verifying'].includes(step.state)?'unknown':'completed');
        if(['submitting','approval_submitting','running','verifying'].includes(step.state))this.step(row.id,index,{state:'unknown',error:'服务重启，先核实原发布，不自动重发。'});
        else if(step.state==='pending')this.step(row.id,index,{state:'failed',error:'上次尚未开始此发布步骤，需要重新准备准确候选。'});
      }
      const current=this.row(row.id);
      if(current.state==='finalizing')try{this.finalize(row.id);}catch(error){this.change(row.id,{error:this.w.g.safeError(error)});}
      else if(current.steps.every(s=>['verified','failed'].includes(s.state)))this.unknown(row.id,new Error('未开始的发布步骤已停止；已完成证据保留。'));
    }
  }
}
