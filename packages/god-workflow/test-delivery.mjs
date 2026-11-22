import { supportsNativeExecution } from '../god-core/agent-execution.mjs';
import { releaseBinding,selectedTargets,freezeRunnerBinding } from './release-preparation.mjs';
import { targetDigest } from '../god-integrations/release-target.mjs';
import { acceptanceProtocol } from './acceptance.mjs';
import {readFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {hash} from './store.mjs';
import {roomBasis} from './room/protocol.mjs';
import {normalizeAcceptance} from './acceptance.mjs';
import {releaseEnvironment} from './auto-release.mjs';
import {git} from '../god-core/workspaces.mjs';
import {remoteIdentity,isTestTargetRef} from '../god-integrations/test-merge.mjs';
import {workspaceSnapshot} from '../../src/workspace.mjs';
import {requireValue as require} from '../god-core/errors.mjs';
const EXISTING_REFS=['refs/heads/test','refs/heads/release/test'];
const scopeHash=(proof,targets,remotes)=>proof.integrationDigest?hash([targets,remotes,proof.releaseBinding,proof.integrationDigest,proof.provider]):proof.targetRefPolicy==='existing-test-branch'?hash([targets,remotes]):hash(targets);
const identity=t=>JSON.stringify([t.repoIndex,t.provider?targetDigest(t):[t.host,t.tenant,t.environment,t.job,t.serviceId]]);
const activeStates=new Set(['submitting','unknown','running','approval_required','deployed','verifying','finalizing','accepting']);
const recordKeys=['sourceGitId','integrationId','gitId','releaseId'];

// An AutoRelease capability, not a second scheduler. Runs and the original
// Git/release/acceptance owners retain all effects and recovery decisions.
export class TestDelivery{
 constructor(auto){this.auto=auto;this.w=auto.w;}
 basis(d){return{...(d.integrationSnapshot?{integrationDigest:d.integrationDigest,provider:d.integrationSnapshot.flux.enabled?'flux':'command'}:{}),...(d.executionMode==='room/v1'?{roomBasis:roomBasis(d),teamHash:d.teamHash}:{}),snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,designHash:this.auto.designHash(d),repositories:d.repositories,sourceBranch:this.w.testMerge.sourceBranch(d),sourceId:d.sourceId,sourceBindingRevision:d.sourceBindingRevision,authGeneration:d.authGeneration};}
 capable(d){if(d.executionMode==='room/v1'){this.w.roomRunner.row(d.id);return;}require(supportsNativeExecution(d,this.w.g.agents.get(d.executor))||d.integrationSnapshot&&this.w.g.agents.get(d.reviewer)?.capabilities?.inspect===true,'execution_capability_missing','自动 test 交付需要支持原生 exec 完整回执的执行器。');}
 authorize(d,intent,scope={}){
  this.capable(d);require(scope.fixedTargetRef===undefined||isTestTargetRef(scope.fixedTargetRef),'invalid_ref','旧固定分支授权无效。');
  const refPolicy=scope.fixedTargetRef===undefined?{targetRefPolicy:'existing-test-branch'}:{targetRef:scope.fixedTargetRef};
  const proof={schema:'god-test-pipeline/v1',...this.basis(d),...refPolicy,targetPolicy:scope.targets?'exact':'unique-test-per-repo',dataPolicy:'retain',...(scope.targets?{targets:scope.targets,remotes:scope.remotes,...(scope.binding?{releaseBinding:scope.binding}:{})}:{}),...(scope.changeContent?{changeContent:scope.changeContent}:{}),...(scope.sourceReceipt?{sourceReceipt:scope.sourceReceipt}:{})};
  return{enabled:true,mode:'test_pipeline',environments:['test'],status:'idle',...(scope.targets?{targets:scope.targets,targetHash:scopeHash(proof,scope.targets,scope.remotes)}:{}),authorization:{testPipeline:proof}};
 }
 guard(d,{allowStopped=false,requireTargets=false}={}){
  this.w.guard(d);this.w.sourceIdentity(d);this.capable(d);
  const a=d.autoRelease,p=a?.authorization?.testPipeline;
  require(a?.enabled&&a.mode==='test_pipeline'&&hash(a.environments)===hash(['test'])&&p?.schema==='god-test-pipeline/v1'&&(p.targetRefPolicy==='existing-test-branch'||p.targetRefPolicy===undefined&&isTestTargetRef(p.targetRef))&&(p.targetRef===undefined||isTestTargetRef(p.targetRef))&&p.dataPolicy==='retain'&&['exact','unique-test-per-repo'].includes(p.targetPolicy)&&Object.entries(this.basis(d)).every(([key,value])=>hash(p[key]??null)===hash(value??null)),'auto_release_authorization','自动 test 交付授权已失效，请核对当前需求、方案、来源与仓库。');
  require(d.state!=='unknown'&&(allowStopped||!d.stopRequested&&d.state!=='paused'),'delivery_paused','任务已暂停或原运行尚未核实。');
  if(p.targetPolicy==='exact')require(Array.isArray(p.targets)&&p.targets.length&&Array.isArray(p.remotes)&&p.remotes.length===d.repositories.length&&hash(a.targets)===hash(p.targets)&&a.targetHash===scopeHash(p,p.targets,p.remotes),'auto_release_authorization','已授权 test 目标发生变化。');
  if(p.targetPolicy==='exact')require(d.repositories.every((_,i)=>p.remotes.filter(r=>r.repoIndex===i).length===1&&isTestTargetRef(this.w.testMerge.targetRef(d,i))),'auto_release_authorization','每个仓库必须绑定唯一准确的既有 test 阶段分支。');
  if(d.businessRepair&&p.targetPolicy==='exact')this.w.business.automaticTargets(d,p.targets,p.releaseBinding??null);
  if(p.sourceReceipt){const source=this.w.db.get('release',p.sourceReceipt.id);require(source?.id===a.sourceGitId&&source.deliveryId===d.id&&source.kind==='git'&&source.operation==='test_source'&&source.state==='completed'&&source.snapshotId===d.snapshotId&&hash(source)===p.sourceReceipt.hash,'source_receipt_changed','原来源提交回执已变化，不能继续复用。');}
  if(requireTargets)require(p.targetPolicy==='exact','test_target_choice','尚未明确本次 test 服务。');
  return p;
 }
 noRecords(d){return !recordKeys.some(key=>d.autoRelease?.[key]);}
 refinement(d){const p=d.autoRelease?.authorization?.testPipeline;return d.autoRelease?.mode==='test_pipeline'&&d.autoRelease.enabled&&d.autoRelease.status==='needs_target'&&p?.targetPolicy==='unique-test-per-repo'&&!d.autoRelease.targets?.length&&!p.targets?.length&&this.noRecords(d)&&(d.stage==='develop'||d.stage==='release'&&d.state==='verified');}
 idle(d){require((d.executionMode!=='room/v1'||!this.w.roomRunner.recovery.unsettled(d.id))&&!d.activeAttemptId&&!d.stopRequested&&!this.w.db.all('release').some(r=>r.deliveryId===d.id&&activeStates.has(r.state)),'release_busy','原执行或外部操作仍在进行/待核实，不能建立新授权。');}
 ready(d){this.w.guard(d);this.w.sourceIdentity(d);this.capable(d);this.idle(d);require(!d.sourceChanged,'source_changed','先核对采用的需求版本。');if(this.refinement(d)){this.guard(d,{allowStopped:true});if(d.stage==='release')this.w.releases.assertCode(d);return;}require(d.stage==='release'&&d.state==='verified','not_verified','先完成当前需求的代码检查和审查。');require(d.autoRelease?.mode!=='test_pipeline'||!d.autoRelease.enabled,'auto_release_authorization','已有自动 test 授权，请核实并继续原操作。');require(!this.w.db.all('release').some(r=>r.deliveryId===d.id&&(r.kind==='test-integration'||r.operation?.startsWith('test_'))),'test_cycle_unsupported','本交付已有 test 整合记录；新的代码修复不能复用原自动合并授权，请核对原记录并使用单独授权的手动流程。');this.w.releases.assertCode(d);}
 allowedRefs(d){const fixed=d.autoRelease?.authorization?.testPipeline?.targetRef;if(fixed!==undefined){require(isTestTargetRef(fixed),'invalid_ref','旧固定分支授权无效。');return[fixed];}return EXISTING_REFS;}
 async candidates(d){
  const projectRevision=this.w.project(d.project).revision;const targets=[],remotes=[],branchCandidates=[];const selected=d.integrationSnapshot?releaseBinding(this.w.releases,d):null;if(selected)selected.binding=freezeRunnerBinding(selected.binding);const neutral=selected?await selectedTargets(this.w.releases,d,selected.binding):null;
  for(const [repoIndex,ws]of d.workspaces.entries()){
   const remote=git(ws.path,['remote','get-url','origin']);remoteIdentity(remote);const branches=[];
   for(const ref of this.allowedRefs(d)){const testHead=await this.w.testMerge.head(ws.path,remote,ref);if(testHead)branches.push({targetBranch:ref.slice('refs/heads/'.length),testHead});}
   require(branches.length,'test_missing','仓库没有允许采用的既有 test 阶段分支（'+this.allowedRefs(d).map(ref=>ref.slice('refs/heads/'.length)).join(' / ')+'），不会创建或改名。');
   remotes.push({repoIndex,remote});branchCandidates.push({repoIndex,repository:ws.root,branches});
   if(neutral){for(const item of neutral.filter(x=>x.repoIndex===repoIndex&&releaseEnvironment(x.target.environment)==='test')){const actual=await this.w.releases.adapterFor(d).target({...item,cwd:ws.path});require(remoteIdentity(actual.gitRemote)===remoteIdentity(remote),'target_mismatch','test服务Git归属不一致。');targets.push({...actual,repoIndex,repository:ws.root});}}
   else {
   const rows=await this.w.releases.adapter.targets(ws.path);require(Array.isArray(rows),'invalid_target','平台未返回完整候选。');
   for(const row of rows.filter(row=>releaseEnvironment(row.environment)==='test')){
    const actual=await this.w.releases.adapter.testTarget(row.environment,row.job,ws.path);
    require(actual&&['host','tenant','environment','job','serviceId','gitRemote'].every(key=>typeof actual[key]==='string'&&actual[key])&&actual.environment===row.environment&&actual.job===row.job&&releaseEnvironment(actual.environment)==='test','target_mismatch','平台未返回准确 test 服务身份。');
    require(remoteIdentity(actual.gitRemote)===remoteIdentity(remote),'target_mismatch','test 服务 Git 仓库与本需求 origin 不一致。');
    targets.push({...actual,repoIndex,repository:ws.root,serviceName:actual.serviceName??row.serviceName});
   }
   }
  }
  if(selected)require(this.w.project(d.project).revision===projectRevision,'stale_action','读取期间项目设置变化。');
  require(new Set(targets.map(identity)).size===targets.length,'invalid_target','平台 test 候选含重复身份。');
  require(d.workspaces.every((_,i)=>targets.some(t=>t.repoIndex===i)),'test_target_missing','部分仓库没有可用 test 服务。');return{targets,remotes,branchCandidates,projectRevision,...(selected?{binding:selected.binding.providerId==='flux'?{providerId:'flux',runners:[],targets:targets.map(t=>({repoPath:relative(this.w.config.projects[d.project],t.repository)||'.',target:t,rollback:'原平台人工回滚'}))}:selected.binding}:{})};
 }
 choose(d,candidates,selected){
  if(selected===undefined){if(d.workspaces.some((_,i)=>candidates.filter(t=>t.repoIndex===i).length!==1))return null;return candidates;}
  require(Array.isArray(selected)&&selected.length&&selected.length<=40&&new Set(selected.map(identity)).size===selected.length,'invalid_target','请选择不重复的准确 test 服务。');
  const targets=selected.map(target=>{const actual=candidates.find(t=>identity(t)===identity(target));require(actual,'target_mismatch','所选目标不属于本次实际 test 候选。');return actual;});
  require(d.workspaces.every((_,i)=>targets.some(t=>t.repoIndex===i)),'test_target_missing','每个仓库至少选择一个 test 服务。');return targets;
 }
 chooseBranches(d,scope,selected){
  if(selected!==undefined)require(Array.isArray(selected)&&selected.length===d.repositories.length&&new Set(selected.map(row=>row?.repoIndex)).size===selected.length&&selected.every(row=>Number.isSafeInteger(row?.repoIndex)&&row.repoIndex>=0&&row.repoIndex<d.repositories.length&&isTestTargetRef('refs/heads/'+row.targetBranch)),'invalid_ref','每个仓库须准确选择一个既有 test 或 release/test 分支。');
  if(selected===undefined&&scope.branchCandidates.some(row=>row.branches.length!==1))return null;
  return d.repositories.map((_,repoIndex)=>{
   const candidates=scope.branchCandidates.find(row=>row.repoIndex===repoIndex)?.branches??[],name=selected?.find(row=>row.repoIndex===repoIndex)?.targetBranch;
   const branch=selected===undefined?candidates[0]:candidates.find(row=>row.targetBranch===name);
   require(branch,'invalid_ref','所选阶段分支不存在或超出原固定授权，未创建替代分支。');
   return{...scope.remotes.find(row=>row.repoIndex===repoIndex),targetRef:'refs/heads/'+branch.targetBranch,testHead:branch.testHead};
  });
 }
 needsAcceptance(d,targets=d.autoRelease?.targets){
  // A business regression is frozen in the claim. Its deployment-side runner
  // is authorized at acceptance, never generated by a repository write agent.
  if(d.businessRepair)return false;
  if(d.workflowContractVersion!==2)return true;
  try{
   this.w.acceptance.readyPlans(d);
   for(const [index,ws]of d.workspaces.entries()){
    const plan=d.acceptancePlans?.[index];require(plan&&hash(normalizeAcceptance(plan,ws.path,d.executionProtocol,acceptanceProtocol(d)))===hash(plan),'acceptance_plan','验收计划指纹已变化。');
    if(targets)for(const command of plan.commands){const environment=JSON.parse(readFileSync(join(ws.path,command.environmentFile),'utf8'));const keys=rows=>rows.map(t=>t.target?targetDigest(t.target):t.provider==='flux'?JSON.stringify([t.providerRef.host,t.providerRef.tenant,t.providerRef.environment,t.providerRef.job,t.providerRef.serviceId]):t.provider?targetDigest(t):JSON.stringify([t.host,t.tenant,t.environment,t.job,t.serviceId])).sort();require(hash(keys(environment.targets??[]))===hash(keys(targets)),'acceptance_environment','验收脚本目标不匹配。');}
   }return false;
  }catch{return true;}
 }
 enable(id,input){
  const w=this.w;
  w.db.operation(id+':enable-auto-test',input.requestKey,input,()=>{
   const d=w.executionRow(id);require(d.revision===input.expectedRevision,'stale_action','任务已更新，请重新读取。');w.guard(d);w.sourceIdentity(d);this.capable(d);
   require(['develop','verify'].includes(d.stage)&&!['unknown','cancelled','completed'].includes(d.state)&&!d.stopRequested&&!d.sourceChanged,'stale_action','当前阶段或原运行尚未核实，不能新增自动test授权。');
   require(d.decisions.some(row=>row.implementationAuthorized&&row.snapshotId===d.snapshotId),'implementation_approval','先确认当前需求的实施方案。');
   require(!d.autoRelease?.enabled&&this.noRecords(d)&&!w.db.all('release').some(row=>row.deliveryId===id&&row.kind!=='test-delivery-preview'),'auto_release_authorization','已有授权或外部操作记录，请核实原操作。');
   const autoRelease=this.authorize(d,{enabled:true,mode:'test_pipeline'});
   w.executionUpdate(id,{autoRelease});return{id};
  });return w.view(id);
 }
 canChangeBranch(d){
  const a=d.autoRelease,source=a?.sourceGitId&&this.w.db.get('release',a.sourceGitId);
  return d.stage==='release'&&d.state==='verified'&&!d.activeAttemptId&&!d.stopRequested&&!d.sourceChanged&&a?.enabled&&a.mode==='test_pipeline'&&a.authorization?.testPipeline?.targetPolicy==='exact'&&!this.auto.running.has(d.id)&&source?.kind==='git'&&source.operation==='test_source'&&source.state==='completed'&&!['integrationId','gitId','releaseId'].some(key=>a[key])&&!this.w.db.all('release').some(r=>r.deliveryId===d.id&&(r.kind==='test-integration'||r.kind==='deploy'||r.kind==='git'&&r.id!==source.id));
 }
 branchBasis(d){
  require(this.canChangeBranch(d),'branch_change_unavailable','只有来源提交已完成且尚未整合或发布时，才能重新确认失效的目标分支。');
  const proof=this.guard(d,{requireTargets:true});this.idle(d);this.w.releases.assertCode(d);
  const source=this.w.db.get('release',d.autoRelease.sourceGitId);
  require(source.deliveryId===d.id&&source.snapshotId===d.snapshotId&&source.steps.length===d.workspaces.length&&new Set(source.steps.map(s=>s.repoIndex)).size===d.workspaces.length,'source_receipt_changed','来源提交回执不完整。');
  require(proof.sourceReceipt?.hash===hash(source)||source.authorizationHash===hash(d.autoRelease.authorization)&&source.targetHash===d.autoRelease.targetHash,'source_receipt_changed','来源回执不属于原授权。');
  if(source.runId)require(this.w.g.store.runRecord(source.runId)?.executionEnded===true&&!this.w.g.runs.slots.has(source.runId),'release_busy','来源提交进程尚未核实结束。');
  for(const [i,ws]of d.workspaces.entries()){
   const step=source.steps.find(s=>s.repoIndex===i),remote=proof.remotes.find(r=>r.repoIndex===i)?.remote;
   require(step?.state==='pushed'&&step.repository===ws.root&&step.cwd===ws.path&&step.remote===remote&&step.pushRef==='refs/heads/'+this.w.testMerge.sourceBranch(d)&&git(ws.path,['remote','get-url','origin'])===remote&&git(ws.path,['rev-parse','HEAD'])===step.commit&&workspaceSnapshot(ws.path).id===step.snapshotId,'source_receipt_changed','当前代码、仓库或远端与已推送来源不一致。');
  }
  return source;
 }
 async branchScope(d,source){
  const branchCandidates=[],remotes=[],previousTargetBranches=[],sourceCommits=[];let missing=false;
  for(const [repoIndex,ws]of d.workspaces.entries()){
   const step=source.steps.find(s=>s.repoIndex===repoIndex),targetRef=this.w.testMerge.targetRef(d,repoIndex);
   require(await this.w.testMerge.head(ws.path,step.remote,step.pushRef)===step.commit,'source_receipt_changed','远端需求分支与已推送提交不一致。');
   const oldHead=await this.w.testMerge.head(ws.path,step.remote,targetRef),branches=[];
   if(oldHead)branches.push({targetBranch:targetRef.slice('refs/heads/'.length),testHead:oldHead});
   else{missing=true;for(const ref of EXISTING_REFS){const head=await this.w.testMerge.head(ws.path,step.remote,ref);if(head)branches.push({targetBranch:ref.slice('refs/heads/'.length),testHead:head});}}
   require(branches.length,'test_missing','仓库没有可用于重新确认的现有 test 阶段分支。');
   branchCandidates.push({repoIndex,repository:ws.root,branches});remotes.push({repoIndex,remote:step.remote});previousTargetBranches.push({repoIndex,targetBranch:targetRef.slice('refs/heads/'.length)});sourceCommits.push({repoIndex,commit:step.commit});
  }
  require(missing,'branch_still_exists','原授权分支仍存在，无需替换发布目标。');return{branchCandidates,remotes,previousTargetBranches,sourceCommits};
 }
 async branchPreview(id,input){
  const w=this.w,d=w.executionRow(id);require(d.revision===input.expectedRevision,'stale_action','任务已更新。');const source=this.branchBasis(d);
  await this.writeGate(d);const scope=await this.branchScope(d,source),remotes=this.chooseBranches(d,scope,input.branches);
  require(w.executionRow(id).revision===d.revision,'stale_action','核对期间任务已变化。');this.branchBasis(w.executionRow(id));
  if(!remotes)return{selectionRequired:true,candidates:d.autoRelease.targets.map(t=>t.provider?t:(({gitRemote,...rest})=>rest)(t)),branchCandidates:scope.branchCandidates,sourceAlreadyPushed:true};
  const payload={basis:this.basis(d),deliveryRevision:d.revision,previousAuthorization:d.autoRelease.authorization,previousAuthorizationHash:hash(d.autoRelease.authorization),sourceReceipt:{id:source.id,hash:hash(source)},remotes,targets:d.autoRelease.targets,previousTargetBranches:scope.previousTargetBranches,sourceCommits:scope.sourceCommits,sourceAlreadyPushed:true,repositories:d.workspaces.map((ws,repoIndex)=>({repoIndex,repository:ws.root,sourceBranch:this.w.testMerge.sourceBranch(d),targetBranch:remotes[repoIndex].targetRef.slice('refs/heads/'.length),remote:remotes[repoIndex].remote,testHead:remotes[repoIndex].testHead})),title:d.title,changeContent:d.title+'：重新确认现有 test 分支，保留已推送的需求提交。',needsAcceptance:this.needsAcceptance(d,d.autoRelease.targets)};
  const row=w.db.create('release',{kind:'test-branch-preview',deliveryId:id,state:'prepared',...payload,payloadHash:hash(payload)});return this.previewView(row);
 }
 async branchConfirm(id,input){
  const w=this.w,scope=id+':test-branch-confirm';
  const replay=()=>{if(!w.db.get('operation',hash([scope,input.requestKey])))return false;w.db.operation(scope,input.requestKey,input,()=>({id}));return true;};
  if(replay())return w.view(id);
  const row=w.db.get('release',input.previewId),d=w.executionRow(id),source=this.branchBasis(d);
  const matches=()=>{const current=w.executionRow(id);this.branchBasis(current);require(row?.kind==='test-branch-preview'&&row.deliveryId===id&&row.state==='prepared'&&row.revision===input.expectedRevision&&row.payloadHash===input.payloadHash&&row.deliveryRevision===current.revision&&row.previousAuthorizationHash===hash(current.autoRelease.authorization)&&row.sourceReceipt.id===source.id&&row.sourceReceipt.hash===hash(w.db.get('release',source.id))&&hash(row.basis)===hash(this.basis(current)),'stale_action','分支确认依据已变化，请重新核对。');};
  try{matches();await this.writeGate(d);const actual=await this.branchScope(d,source),remotes=this.chooseBranches(d,actual,row.repositories.map(r=>({repoIndex:r.repoIndex,targetBranch:r.targetBranch})));
   require(hash(remotes)===hash(row.remotes),'remote_changed','目标分支已变化，请重新核对后确认。');matches();
  }catch(error){if(replay())return w.view(id);throw error;}
  const result=w.db.operation(scope,input.requestKey,input,()=>{
   matches();const current=w.executionRow(id),authorized=this.authorize(current,{enabled:true,mode:'test_pipeline'},{targets:row.targets,remotes:row.remotes,sourceReceipt:row.sourceReceipt,binding:d.autoRelease.authorization.testPipeline.releaseBinding,changeContent:row.changeContent});
   w.db.update('release',row.id,row.revision,{state:'confirmed',confirmedAt:Date.now()});
   w.executionUpdate(id,{autoRelease:{...authorized,sourceGitId:source.id,confirmation:{previewId:row.id,requestKey:input.requestKey}},error:null});return{id};
  });if(!result.duplicate)w.track(this.auto.run(id));return w.view(id);
 }
 async preview(id,input){
  const w=this.w,d=w.executionRow(id);require(d.revision===input.expectedRevision,'stale_action','任务已更新，请重新读取。');this.ready(d);await w.sourceCurrent(d);const scope=await this.candidates(d),candidates=scope.targets;
  require(w.executionRow(id).revision===d.revision,'stale_action','读取期间任务已变化。');this.ready(w.executionRow(id));
  const targets=this.choose(d,candidates,input.targets),remotes=this.chooseBranches(d,scope,input.branches);
  if(!targets||!remotes)return{selectionRequired:true,candidates:candidates.map(t=>t.provider?t:(({gitRemote,...rest})=>rest)(t)),branchCandidates:scope.branchCandidates};
  const sourceBranch=w.testMerge.sourceBranch(d),repositories=d.workspaces.map((ws,repoIndex)=>({repoIndex,repository:ws.root,sourceBranch,targetBranch:remotes[repoIndex].targetRef.slice('refs/heads/'.length),remote:remotes[repoIndex].remote,testHead:remotes[repoIndex].testHead}));
  const payload={basis:this.basis(d),...(scope.binding?{releaseBinding:scope.binding,projectRevision:scope.projectRevision}:{}),...(d.autoRelease?.authorization?.testPipeline?.targetRef?{fixedTargetRef:d.autoRelease.authorization.testPipeline.targetRef}:{}),priorAuthorizationHash:this.refinement(d)?hash(d.autoRelease.authorization):null,deliveryRevision:d.revision,codeSnapshots:d.workspaces.map(ws=>workspaceSnapshot(ws.path).id),heads:d.workspaces.map(ws=>git(ws.path,['rev-parse','HEAD'])),remotes,targets,repositories,title:d.title,changeContent:(d.title+'：'+(d.summary??'按已批准需求交付，合并 test 并执行真实业务验证。')).slice(0,6000),needsAcceptance:this.needsAcceptance(d,targets)};
  const row=w.db.create('release',{kind:'test-delivery-preview',deliveryId:id,state:'prepared',...payload,payloadHash:hash(payload)});
  return this.previewView(row);
 }
 previewView(row){return Object.fromEntries(['id','revision','payloadHash','deliveryRevision','title','changeContent','repositories','targets','needsAcceptance','state','sourceAlreadyPushed','previousTargetBranches','sourceCommits'].map(key=>[key,row[key]]));}
 confirm(id,input){
  const w=this.w,result=w.db.operation(id+':test-delivery-confirm',input.requestKey,input,()=>{
   const row=w.db.get('release',input.previewId),d=w.executionRow(id);this.ready(d);
   require(row?.kind==='test-delivery-preview'&&row.deliveryId===id&&row.state==='prepared'&&row.revision===input.expectedRevision&&row.payloadHash===input.payloadHash&&row.deliveryRevision===d.revision&&hash(row.basis)===hash(this.basis(d)),'stale_action','准确 test 预览已过期，请重新核对。');
   require(hash(row.codeSnapshots)===hash(d.workspaces.map(ws=>workspaceSnapshot(ws.path).id))&&hash(row.heads)===hash(d.workspaces.map(ws=>git(ws.path,['rev-parse','HEAD']))),'snapshot_changed','预览后工作区发生变化。');
   if(d.integrationSnapshot)require(row.projectRevision===w.project(d.project).revision,'stale_action','项目设置已变化。');
   const refining=!!row.priorAuthorizationHash;
   require(!refining||this.refinement(d)&&hash(d.autoRelease.authorization)===row.priorAuthorizationHash,'auto_release_authorization','原待定目标授权已变化。');
   const authorized=this.authorize(d,{enabled:true,mode:'test_pipeline'},{targets:row.targets,remotes:row.remotes,binding:row.releaseBinding,changeContent:row.changeContent,fixedTargetRef:row.fixedTargetRef});
   const autoRelease={...(refining?{...d.autoRelease,...authorized,status:d.testDeliveryPurpose==='acceptance'?'preparing_acceptance':'idle'}:authorized),confirmation:{previewId:row.id,requestKey:input.requestKey}};
   w.db.update('release',row.id,row.revision,{state:'confirmed',confirmedAt:Date.now()});
   w.executionUpdate(id,{autoRelease,error:null,...(refining&&d.stage==='develop'?{state:'ready',stopRequested:false}:{})});return{id,refining:refining&&d.stage==='develop'};
  });
  if(!result.duplicate){if(result.result.refining)w.track(w.schedule(id).catch(error=>w.block(id,error)));else w.track(this.auto.run(id));}
  return w.view(id);
 }
 async ensureTargets(d){
  const p=this.guard(d);if(p.targetPolicy==='exact')return d;
  const original=hash(d.autoRelease.authorization),scope=await this.candidates(d),targets=this.choose(d,scope.targets),remotes=this.chooseBranches(d,scope);
  let current=this.w.executionRow(d.id);if(d.integrationSnapshot)require(scope.projectRevision===this.w.project(d.project).revision,'stale_action','目标解析期间项目设置变化。');this.guard(current);require(hash(current.autoRelease.authorization)===original,'stale_action','读取目标期间授权变化。');
  if(!targets||!remotes){this.auto.patch(d.id,{status:'needs_target',error:'存在多个既有 test 阶段分支或服务，请选择本次准确范围。'});require(false,'test_target_choice','存在多个既有 test 阶段分支或服务，请通过原任务选择本次准确范围。');}
  return this.auto.patch(d.id,{targets,targetHash:scopeHash({...p,...(scope.binding?{releaseBinding:scope.binding}:{})},targets,remotes),authorization:{testPipeline:{...p,targetPolicy:'exact',targets,remotes,...(scope.binding?{releaseBinding:scope.binding}:{})}},error:null});
 }
 async beforeDevelopment(d){d=await this.ensureTargets(d);await this.writeGate(d,{code:false});return this.w.executionRow(d.id);}
 async writeGate(d,{code=true,ownGitId,allowAcceptance=false,allowStopped=false}={}){
  const p=this.guard(d,{requireTargets:true,allowStopped}),authHash=hash(d.autoRelease.authorization);await this.w.sourceCurrent(d);
  for(const target of p.targets){const ws=d.workspaces[target.repoIndex],remote=git(ws.path,['remote','get-url','origin']),expected=p.remotes.find(r=>r.repoIndex===target.repoIndex);require(expected&&remoteIdentity(remote)===remoteIdentity(expected.remote),'target_mismatch','本次 origin 已变化。');const actual=d.integrationSnapshot?await this.neutralTarget(d,target,ws.path):await this.w.releases.adapter.target(target,ws.path);require(identity({...actual,repoIndex:target.repoIndex})===identity(target)&&remoteIdentity(actual.gitRemote)===remoteIdentity(remote),'target_mismatch','平台 test 服务或 Git 仓库已变化。');}
  const current=this.w.executionRow(d.id);this.guard(current,{requireTargets:true,allowStopped});require(hash(current.autoRelease.authorization)===authHash,'auto_release_authorization','核对期间授权已变化。');
  if(code)this.w.releases.assertCode(current,ownGitId,allowAcceptance);return current;
 }
 async neutralTarget(d,target,cwd){const binding=releaseBinding(this.w.releases,d).binding;require(binding,'auto_release_authorization','缺少冻结发布绑定。');const rows=await selectedTargets(this.w.releases,d,binding),item=rows.find(x=>identity({...x.target,repoIndex:x.repoIndex})===identity(target));require(item,'target_mismatch','目标不属于冻结绑定。');return this.w.releases.adapterFor(d).target({...item,cwd});}
 async guardGit(row){const d=await this.writeGate(this.w.executionRow(row.deliveryId),{ownGitId:row.id});require(['test_source','test_promotion'].includes(row.operation)&&row.authorizationHash===hash(d.autoRelease.authorization)&&row.targetHash===d.autoRelease.targetHash,'auto_release_authorization','原 Git 操作与本次 test 授权不匹配。');}
 async assertTarget(d,target,repoIndex){const p=this.guard(d,{requireTargets:true,allowStopped:true}),expected=p.targets.find(t=>identity(t)===identity({...target,repoIndex})),remote=p.remotes.find(r=>r.repoIndex===repoIndex)?.remote;require(expected&&remoteIdentity(target.gitRemote)===remoteIdentity(remote),'target_mismatch','发布平台目标或Git远端与授权不一致。');}
 async assertPromotion(d,step,{observe=false}={}){
  const p=this.guard(d,{requireTargets:true,allowStopped:observe}),row=this.w.db.get('release',d.autoRelease.gitId);
  require(row?.kind==='git'&&row.operation==='test_promotion'&&row.deliveryId===d.id&&row.state==='completed'&&row.authorizationHash===hash(d.autoRelease.authorization)&&row.steps.length===d.workspaces.length&&row.steps.every(s=>s.state==='pushed'),'test_not_promoted','全部仓库尚未确认推送到 test。');
  const selected=row.steps.find(s=>s.repoIndex===step.repoIndex),remote=p.remotes.find(r=>r.repoIndex===step.repoIndex)?.remote,targetRef=this.w.testMerge.targetRef(d,step.repoIndex);
  require(selected&&selected.pushRef===targetRef&&step.branch===targetRef.slice('refs/heads/'.length)&&step.commit===selected.commit&&selected.cwd===step.cwd&&remoteIdentity(selected.remote)===remoteIdentity(remote)&&git(step.cwd,['remote','get-url','origin'])===remote,'target_mismatch','发布不属于本次准确 test 提升。');
  require(await this.w.testMerge.head(step.cwd,remote,targetRef)===step.commit,'remote_changed','远端 '+targetRef+' 已前移，不能发布原计划。');this.guard(this.w.executionRow(d.id),{requireTargets:true,allowStopped:observe});return selected;
 }
 async prepareAcceptance(d){
  require(!d.autoRelease.acceptancePreparationRequested,'acceptance_plan','本轮验收脚本仍不完整，原结果已保留，请补齐具体缺口后继续。');
  this.w.db.atomic(()=>{const current=this.w.executionRow(d.id);this.guard(current,{requireTargets:true});this.idle(current);require(current.revision===d.revision,'stale_action','验收准备期间任务变化。');
   for(const artifact of this.w.artifacts(d.id).filter(a=>a.valid&&['verify','review-axis','acceptance'].includes(a.stage)))this.w.db.update('artifact',artifact.id,artifact.revision,{valid:false});
   if(current.executionMode==='room/v1'){this.w.roomRunner.stages.reopen(current,{purpose:'acceptance'});this.auto.patch(d.id,{status:'preparing_acceptance',acceptancePreparationRequested:true,error:null});return;}
   this.w.executionUpdate(d.id,{workflowContractVersion:2,stage:'develop',state:'ready',repoIndex:0,verificationSet:null,acceptedReceiptId:null,acceptancePlans:{},acceptanceReleaseId:null,testDeliveryPurpose:'acceptance',autoRelease:{...current.autoRelease,status:'preparing_acceptance',acceptancePreparationRequested:true,error:null},summary:'保留已有实现，补齐本次准确 test 目标的真实验收脚本并审查，随后自动接续。',error:null});
  });this.w.track(this.w.schedule(d.id).catch(error=>this.w.block(d.id,error)));return this.w.view(d.id);
 }
 async observe(d){
  for(const key of recordKeys){const id=d.autoRelease?.[key];if(!id)continue;const row=this.w.db.get('release',id);require(row&&row.deliveryId===d.id,'invalid_auto_release','原自动操作记录缺失，不能创建替代。');
   if(key==='integrationId'&&row.state==='unknown')await this.w.testMerge.inspect(id);
   else if(['sourceGitId','gitId'].includes(key)&&row.state==='unknown')await this.w.gitChanges.inspect(id);
   else if(key==='releaseId'&&activeStates.has(row.state))await this.w.releases.inspect(id);
  }
 }
 async gitStep(d,key,prepare,explicit){
  let row=d.autoRelease[key]&&this.w.db.get('release',d.autoRelease[key]);const created=!row;
  if(!row){require(!d.autoRelease[key],'invalid_auto_release','原 Git 记录缺失。');row=await prepare();this.auto.patch(d.id,{[key]:row.id});}
  require(row.deliveryId===d.id&&row.kind==='git'&&row.operation===(key==='sourceGitId'?'test_source':'test_promotion')&&(row.authorizationHash===hash(d.autoRelease.authorization)&&row.targetHash===d.autoRelease.targetHash||key==='sourceGitId'&&row.state==='completed'&&d.autoRelease.authorization.testPipeline.sourceReceipt?.id===row.id&&d.autoRelease.authorization.testPipeline.sourceReceipt.hash===hash(row))&&row.snapshotId===d.snapshotId,'invalid_auto_release','原 Git 归属或授权无效。');
  if(row.state==='prepared'&&(created||explicit))await this.w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});
  row=this.w.db.get('release',row.id);require(row.state==='completed','git_unknown','原 Git 操作尚未完整确认，请核实原记录。');if(d.businessRepair)this.w.business.committed(row);return row;
 }
 async run(id,{explicit=false}={}){
  const w=this.w;let d=w.executionRow(id);
  if(explicit)await this.observe(d);d=w.executionRow(id);
  if(d.activeAttemptId||d.executionMode==='room/v1'&&w.roomRunner.recovery.unsettled(id))return w.view(id);
  if(d.state==='completed'){this.guard(d,{allowStopped:true});await w.sourceCurrent(d);w.acceptance.assertCompleted(d);return this.auto.patch(id,{status:'completed',error:null});}
  this.guard(d,{allowStopped:explicit});
  if(explicit&&['paused','blocked'].includes(d.state)&&d.stage==='develop'){
   require(!d.questions?.length,'business_decision','请先回答原业务问题。');await w.sourceCurrent(d);this.guard(w.executionRow(id),{allowStopped:true});w.executionUpdate(id,{state:'ready',stopRequested:false,error:null});w.track(w.schedule(id).catch(error=>w.block(id,error)));return w.view(id);
  }
  if(explicit&&d.state==='paused'&&d.stage==='release'){await w.sourceCurrent(d);w.releases.assertCode({...w.executionRow(id),state:'verified'});w.executionUpdate(id,{state:'verified',stopRequested:false,error:null});d=w.executionRow(id);}
  if(d.stage==='acceptance'){
   const release=d.autoRelease.releaseId&&w.releases.row(d.autoRelease.releaseId);if(explicit&&release&&['blocked','partial','passed'].includes(release.acceptanceState))await w.acceptance.retry(d);return w.view(id);
  }
  if(this.noRecords(d))d=this.auto.patch(id,{status:'planning',error:null});
  d=await this.ensureTargets(d);d=await this.writeGate(d);
  if(this.needsAcceptance(d))return this.prepareAcceptance(d);
  const message=(d.title+'：test 交付').slice(0,500);
  if(!d.autoRelease.sourceGitId||w.db.get('release',d.autoRelease.sourceGitId)?.state!=='completed')this.auto.patch(id,{status:'source_committing',error:null});
  const source=await this.gitStep(w.executionRow(id),'sourceGitId',()=>w.gitChanges.prepareTestSource(id,{expectedRevision:w.executionRow(id).revision,message}),explicit);
  d=w.executionRow(id);this.guard(d,{requireTargets:true});let integration=d.autoRelease.integrationId&&w.db.get('release',d.autoRelease.integrationId),created=!integration;
  if(!integration){require(!d.autoRelease.integrationId,'invalid_auto_release','原整合记录缺失。');integration=await w.testMerge.prepare(d,source);this.auto.patch(id,{integrationId:integration.id,status:'integrating'});}
  if(integration.state==='prepared'&&(created||explicit))await w.testMerge.integrate(integration.id);
  integration=w.db.get('release',integration.id);require(integration?.kind==='test-integration'&&integration.deliveryId===id&&integration.snapshotId===d.snapshotId&&integration.authorizationHash===hash(d.autoRelease.authorization)&&integration.sourceGitId===source.id&&integration.state==='completed','integration_unknown','原 test 整合尚未核实。');
  d=w.executionRow(id);
  if(d.autoRelease.adoptedIntegrationId!==integration.id){const adoption=w.testMerge.adoption(integration.id);w.db.atomic(()=>{const current=w.executionRow(id);this.guard(current,{requireTargets:true});require(current.revision===d.revision&&!current.activeAttemptId,'stale_action','整合采用期间任务变化。');
    if(adoption.requiresVerification)for(const a of w.artifacts(id).filter(a=>a.valid&&['verify','changes','review-axis'].includes(a.stage)))w.db.update('artifact',a.id,a.revision,{valid:false});
    if(current.executionMode==='room/v1'&&adoption.requiresVerification){w.roomRunner.stages.reopen(current,{adoption,purpose:'integration'});this.auto.patch(id,{adoptedIntegrationId:integration.id,status:'integration_review'});return;}
    w.executionUpdate(id,{workspaces:adoption.workspaces,workspaceHistory:adoption.workspaceHistory,testIntegration:adoption.context,autoRelease:{...current.autoRelease,adoptedIntegrationId:integration.id,status:adoption.requiresVerification?'integration_review':'promoting_test'},...(adoption.requiresVerification?{stage:'develop',state:'ready',repoIndex:0,verificationSet:null,execution:null,acceptedReceiptId:null,testDeliveryPurpose:'integration',summary:'保留来源提交，在隔离 test 整合工作区核对差异、修复必要冲突并完成检查与双轴审查。',error:null}:{})});
   });if(adoption.requiresVerification){w.track(w.schedule(id).catch(error=>w.block(id,error)));return w.view(id);}}
  d=await this.writeGate(w.executionRow(id));if(!d.autoRelease.gitId||w.db.get('release',d.autoRelease.gitId)?.state!=='completed')this.auto.patch(id,{status:'promoting_test',error:null});
  await this.gitStep(w.executionRow(id),'gitId',()=>w.gitChanges.prepareTestPromotion(id,{expectedRevision:w.executionRow(id).revision,integrationId:integration.id,message}),explicit);
  d=w.executionRow(id);this.guard(d,{requireTargets:true});let release=d.autoRelease.releaseId&&w.releases.row(d.autoRelease.releaseId);const newRelease=!release;
  if(!release){release=await w.releases.prepare(id,{expectedRevision:d.revision,targets:d.autoRelease.targets,automatic:true,changeContent:d.autoRelease.authorization.testPipeline.changeContent??(d.title+'：按已批准范围交付 test 并真实验证。')});this.auto.patch(id,{releaseId:release.id,status:'release_running'});}
  require(release.deliveryId===id&&release.automatic&&release.testPipeline&&release.promotionId===w.executionRow(id).autoRelease.gitId&&release.authorizationHash===hash(w.executionRow(id).autoRelease.authorization),'auto_release_authorization','原发布记录不属于本次 test 授权。');
  if(release.state==='prepared'&&(newRelease||explicit))await w.releases.confirm(release.id,{expectedRevision:release.revision,payloadHash:release.payloadHash});
  else if(release.state==='finalizing'&&release.steps.every(step=>step.state==='verified')){await w.releases.guard(release);w.releases.finalize(release.id);}
  else if(explicit){for(let i=0;i<release.steps.length;i++){const step=w.releases.row(release.id).steps[i];if(step.state==='approval_required'&&step.approval?.canExecute&&!step.executionRequested){await w.releases.executeApproval(release.id,w.releases.row(release.id).revision,i);break;}if(step.state==='deployed'){await w.releases.verifyAgain(release.id,w.releases.row(release.id).revision,i);break;}}}
  const final=w.releases.row(release.id);if(['unknown','failed','prepared'].includes(final.state))this.auto.patch(id,{status:'needs_inspection',error:final.error??'原发布尚未完整确认，请核实原记录，不重复发送。'});
  return w.view(id);
 }
}
