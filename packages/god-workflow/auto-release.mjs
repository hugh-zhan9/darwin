import {releaseBinding,selectedTargets,freezeRunnerBinding} from './release-preparation.mjs';
import {targetDigest} from '../god-integrations/release-target.mjs';
import {relative} from 'node:path';
import {roomBasis} from './room/protocol.mjs';
import {TestDelivery} from './test-delivery.mjs';
import {hash} from './store.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {git} from '../god-core/workspaces.mjs';
export function releaseEnvironment(value){
 if(typeof value!=='string')return null;
 const parts=value.toLowerCase().split(/[-_]/);if(parts.some(p=>['prod','production','live'].includes(p)))return null;
 const matches=[...new Set(parts.filter(p=>p==='test'||p==='qa'))];return matches.length===1?matches[0]:null;
}
export function autoReleaseIntent(input){
 requireValue(input?.mode===undefined||['branch','test_pipeline'].includes(input.mode),'invalid_auto_release','未知自动发布模式。',400);
 if(input===undefined||input?.enabled===false)return{enabled:false,status:'off'};
 requireValue(input?.enabled===true&&Array.isArray(input.environments)&&input.environments.length>0&&input.environments.length<=2&&input.environments.every(e=>e==='test'||e==='qa')&&new Set(input.environments).size===input.environments.length,'invalid_auto_release','自动发布只能明确选择 test / qa。',400);
 if(input.mode==='test_pipeline'){requireValue(input.environments.length===1&&input.environments[0]==='test','invalid_auto_release','自动合并交付仅允许 test。',400);return{enabled:true,mode:'test_pipeline',environments:['test'],status:'awaiting_approval'};}
 return{enabled:true,...(input.mode?{mode:input.mode}:{}),environments:[...input.environments],status:'awaiting_approval'};
}
export class AutoRelease{
 constructor(w){this.w=w;this.running=new Set();this.test=new TestDelivery(this);}
 designHash(d){return hash(this.w.artifacts(d.id).filter(a=>a.valid&&a.stage==='design'&&a.snapshotId===d.snapshotId).map(a=>[a.repoIndex,a.text]));}
 authorize(d,intent){if(intent.enabled&&intent.mode==='test_pipeline')return this.test.authorize(d,intent);return{...intent,status:intent.enabled?'idle':'off',...(intent.enabled?{authorization:{...(d.integrationSnapshot?{integrationDigest:d.integrationDigest,provider:d.integrationSnapshot.flux.enabled?'flux':'command'}:{}),...(d.executionMode==='room/v1'?{roomBasis:roomBasis(d),teamHash:d.teamHash}:{}),snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,designHash:this.designHash(d),repositories:d.repositories,branch:d.branchName,environments:intent.environments}}:{})};}
 guard(d){if(d.autoRelease?.mode==='test_pipeline')return this.test.guard(d);requireValue(!d.autoRelease?.authorization?.testPipeline,'auto_release_authorization','旧授权检查不能接收 test 合并授权。');this.w.guard(d);const a=d.autoRelease,proof=a?.authorization;requireValue(a?.enabled&&proof&&(!d.integrationSnapshot||proof.integrationDigest===d.integrationDigest&&proof.provider===(d.integrationSnapshot.flux.enabled?'flux':'command'))&&(d.executionMode!=='room/v1'||proof.roomBasis===roomBasis(d)&&proof.teamHash===d.teamHash)&&proof.snapshotId===d.snapshotId&&(proof.materialDigest??null)===(d.materialDigest??null)&&proof.designHash===this.designHash(d)&&hash(proof.repositories)===hash(d.repositories)&&proof.branch===d.branchName&&proof.branch&&hash(proof.environments)===hash(a.environments)&&a.environments.every(e=>e==='test'||e==='qa'),'auto_release_authorization','自动发布授权已失效，请在当前方案中重新确认。');if(d.businessRepair&&a.targets)this.w.business.automaticTargets(d,a.targets,proof.releaseBinding??null);return proof;}
 patch(id,patch){const d=this.w.executionRow(id);return this.w.executionUpdate(id,{autoRelease:{...d.autoRelease,...patch}});}
 async guardGit(row){
  if(this.w.executionRow(row.deliveryId).autoRelease?.mode==='test_pipeline')return this.test.guardGit(row);
  const d=this.w.executionRow(row.deliveryId);this.guard(d);
  requireValue(row.authorizationHash===hash(d.autoRelease.authorization)&&row.targetHash===d.autoRelease.targetHash&&row.targetHash===hash(d.autoRelease.targets),'auto_release_authorization','自动提交授权或目标已变化。');
  for(const expected of d.autoRelease.targets){const ws=d.workspaces[expected.repoIndex];let actual;if(d.integrationSnapshot){const rows=await selectedTargets(this.w.releases,d,releaseBinding(this.w.releases,d).binding),item=rows.find(x=>x.repoIndex===expected.repoIndex&&targetDigest(x.target)===targetDigest(expected));requireValue(item,'target_mismatch','原绑定目标缺失。');actual=await this.w.releases.adapterFor(d).target({...item,cwd:ws.path});requireValue(targetDigest(actual)===targetDigest(expected),'target_mismatch','准确目标已变化。');}else actual=await this.w.releases.adapter.target(expected,ws.path);requireValue(['host','tenant','environment','job','serviceId'].every(k=>actual[k]===expected[k])&&d.autoRelease.environments.includes(releaseEnvironment(actual.environment)),'target_mismatch','自动提交前发布目标变化。');}
  this.guard(this.w.executionRow(d.id));requireValue(hash(this.w.executionRow(d.id).autoRelease.authorization)===row.authorizationHash,'auto_release_authorization','自动提交授权已变化。');
 }
 async run(id,{explicit=false,expectedRevision}={}){
  const w=this.w;if(this.running.has(id))return w.view(id);if(expectedRevision!==undefined)requireValue(w.executionRow(id).revision===expectedRevision,'stale_action','任务已更新，请刷新。');
  const current=w.executionRow(id);requireValue(!(current.autoRelease?.mode==='test_pipeline'&&current.autoRelease.status==='awaiting_approval'&&!current.autoRelease.authorization),'auto_release_authorization','尚未确认方案，当前只有自动 test 交付意向，没有可执行的授权。');
  this.running.add(id);
  try{
   if(w.executionRow(id).autoRelease?.mode==='test_pipeline')return await this.test.run(id,{explicit});
   let d=w.executionRow(id);if(d.autoRelease?.status==='published'&&d.autoRelease.releaseId&&w.releases.row(d.autoRelease.releaseId).state==='verified')return w.view(id);this.guard(d);
   let inspectedGit,inspectedRelease;
   if(explicit){
    const originalGit=d.autoRelease.gitId&&w.db.get('release',d.autoRelease.gitId);
    if(originalGit?.state==='unknown'){requireValue(originalGit.kind==='git'&&originalGit.deliveryId===id,'invalid_auto_release','原提交归属不匹配。');await w.gitChanges.inspect(originalGit.id);inspectedGit=originalGit.id;}
    const originalRelease=d.autoRelease.releaseId&&w.releases.row(d.autoRelease.releaseId);
    if(originalRelease&&['unknown','submitting','approval_required','running','deployed','verifying','finalizing'].includes(originalRelease.state)){requireValue(originalRelease.deliveryId===id,'invalid_auto_release','原发布归属不匹配。');await w.releases.inspect(originalRelease.id);inspectedRelease=originalRelease.id;}
    d=w.executionRow(id);
   }
   await w.sourceCurrent(d);w.releases.assertCode(d);
   let a=d.autoRelease;
   if(!a.gitId){
    const changed=d.workspaces.map((ws,i)=>git(ws.path,['status','--porcelain','--untracked-files=normal'])?i:null).filter(i=>i!==null);
    requireValue(changed.length,'no_changes','没有需要提交和发布的代码变更。');
    const selectedBinding=d.integrationSnapshot?freezeRunnerBinding(releaseBinding(w.releases,d).binding):null;const raw=await w.releases.targets(id),options=d.integrationSnapshot?raw.map(x=>({...x.target,repoIndex:x.repoIndex})):raw,targets=[];
    for(const repoIndex of changed)for(const environment of a.environments){const choices=options.filter(t=>t.repoIndex===repoIndex&&releaseEnvironment(t.environment)===environment);requireValue(choices.length===1,'release_target_choice','发布目标未唯一确定，请到发布页选择本次准确目标。');targets.push(choices[0]);}
    const binding=selectedBinding;const frozen=binding?.providerId==='flux'?{providerId:'flux',runners:[],targets:targets.map(t=>({repoPath:relative(w.config.projects[d.project],d.workspaces[t.repoIndex].root)||'.',target:t,rollback:'原平台人工回滚'}))}:binding;d=this.patch(id,{targets,targetHash:hash(targets),...(frozen?{authorization:{...d.autoRelease.authorization,releaseBinding:frozen}}:{}),status:'planning'});this.guard(d);
    const row=w.gitChanges.prepare(id,{expectedRevision:d.revision,message:d.title,push:true,automatic:true});this.patch(id,{gitId:row.id,status:'git_prepared'});a=w.executionRow(id).autoRelease;
    await w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});
   }else{
    const row=w.db.get('release',a.gitId);requireValue(row?.kind==='git'&&row.deliveryId===id,'invalid_auto_release','原代码提交记录缺失，不能创建替代操作。');
    if(row.state==='prepared'&&explicit){this.guard(w.executionRow(id));await w.gitChanges.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});}
    else if(row.state==='unknown'&&explicit&&inspectedGit!==row.id)await w.gitChanges.inspect(row.id);
   }
   d=w.executionRow(id);a=d.autoRelease;const originalGit=w.db.get('release',a.gitId);
   if(originalGit?.state!=='completed')return this.patch(id,{status:'needs_inspection',error:'先核实原提交/推送，不能重复发送。'});
   this.guard(d);
   if(!a.releaseId){
    requireValue(a.targetHash===hash(a.targets),'auto_release_authorization','自动发布目标已变化。');
    const row=await w.releases.prepare(id,{expectedRevision:d.revision,targets:a.targets,automatic:true,changeContent:d.title+'：'+(d.summary??'按已确认方案完成开发')});
    this.patch(id,{releaseId:row.id,status:'release_prepared'});await w.releases.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});
   }else{
    const row=w.releases.row(a.releaseId);requireValue(row.deliveryId===id,'invalid_auto_release','原发布归属不匹配。');
    if(row.state==='prepared'&&explicit)await w.releases.confirm(row.id,{expectedRevision:row.revision,payloadHash:row.payloadHash});
    else if(['unknown','submitting','approval_required','running','deployed','verifying','finalizing'].includes(row.state)&&explicit&&inspectedRelease!==row.id)await w.releases.inspect(row.id);
   }
   const row=w.releases.row(w.executionRow(id).autoRelease.releaseId);if(row.state==='verified')w.releases.finalize(row.id);else this.patch(id,{status:['unknown','prepared'].includes(row.state)?'needs_inspection':'release_running',error:null});
   return w.view(id);
  }catch(error){if(w.db.get('delivery',id))this.patch(id,{status:error.code==='test_target_choice'?'needs_target':'needs_inspection',error:w.g.safeError(error)});return w.view(id);}
  finally{this.running.delete(id);}
 }
}
