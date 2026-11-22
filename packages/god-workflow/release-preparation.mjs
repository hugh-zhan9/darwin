import { roomBasis } from './room/protocol.mjs';
import { resolve,relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash } from './store.mjs';
import { requireValue } from '../god-core/errors.mjs';
import { git,repository } from '../god-core/workspaces.mjs';
import { workspaceSnapshot } from '../../src/workspace.mjs';
import { remoteIdentity } from '../god-integrations/test-merge.mjs';
import { runnerIdentity } from '../god-integrations/command-release.mjs';
import { releaseTarget,fluxTarget,resourceKey } from '../god-integrations/release-target.mjs';
export function freezeRunnerBinding(binding){if(binding.providerId!=='command')return binding;const digests={};for(const id of new Set(binding.targets.map(t=>t.runnerId))){const runner=binding.runners.find(r=>r.id===id);requireValue(runner,'integration_dependency_missing','缺少允许的发布入口。',503);const current=runnerIdentity(runner),saved=binding.runnerDigests?.[id];requireValue(saved===undefined||saved===current,'integration_dependency_changed','原发布入口或脚本已变化，未执行。');digests[id]=saved??current;}return {...binding,runnerDigests:digests};}
export function releaseBinding(r,d){
 const authorized=d.autoRelease?.authorization?.testPipeline?.releaseBinding??d.autoRelease?.authorization?.releaseBinding;if(authorized){requireValue(authorized.providerId!=='command'||authorized.runnerDigests&&authorized.targets.every(t=>typeof authorized.runnerDigests[t.runnerId]==='string'),'integration_dependency_changed','原自动发布授权缺少入口摘要，未重解释。');return {binding:authorized,first:false};}
 const old=d.releaseBinding;
 if(old?.targets.length)return {binding:old,first:false};
 const p=r.w.project(d.project),flux=d.integrationSnapshot.flux.enabled;return {binding:{providerId:flux?'flux':'command',targets:flux?[]:p.releaseTargets??[],runners:flux?[]:r.w.integrationDefaults.releaseRunners},first:true,projectRevision:p.revision};
}
export async function selectedTargets(r,d,binding){
 const rows=[];
 if(binding.providerId==='command')for(const t of binding.targets){const root=repository(r.w.config,d.project,resolve(r.w.config.projects[d.project],t.repoPath)),repoIndex=d.repositories.indexOf(root);requireValue(repoIndex>=0,'release_identity','目标仓库不属于本次交付。');const runner=binding.runners.find(x=>x.id===t.runnerId);requireValue(runner,'integration_dependency_missing','缺少允许的发布入口。',503);const currentDigest=runnerIdentity(runner),frozenDigest=binding.runnerDigests?.[runner.id];requireValue(!binding.runnerDigests||frozenDigest===currentDigest,'integration_dependency_changed','原发布入口或脚本已变化，未执行。');rows.push({repoIndex,runner,runnerDigest:frozenDigest??currentDigest,rollback:t.rollback,target:releaseTarget({provider:'command',targetId:t.id,environment:t.environment,resource:t.resource,gitRemote:t.gitRemote,endpoint:t.endpoint,providerRef:{runnerId:t.runnerId,targetName:t.targetName}})});}
 else if(binding.targets.length){for(const item of binding.targets){requireValue(item.target?.provider==='flux'&&typeof item.repoPath==='string','release_identity','原Flux绑定格式无效，未重解释。');const root=repository(r.w.config,d.project,resolve(r.w.config.projects[d.project],item.repoPath)),repoIndex=d.repositories.indexOf(root);requireValue(repoIndex>=0,'release_identity','原绑定仓库不属于当前交付。');rows.push({repoIndex,target:releaseTarget(item.target),rollback:item.rollback});}}
 else for(const [repoIndex,ws]of d.workspaces.entries()){const adapter=r.adapterFor(d);for(const t of await adapter.targets(ws.path)){if(d.businessRepair&&!(['test','qa'].includes(t.environment)))continue;const actual=await adapter.testTarget(t.environment,t.job,ws.path);rows.push({repoIndex,target:fluxTarget(actual),rollback:'核对平台原发布记录，人工回滚。'});}}
 requireValue(rows.length<=40,'invalid_release','发布目标超过40项。',400);return rows;
}
export async function prepareIntegrated(r,d,input){
 requireValue(d.revision===input.expectedRevision&&!d.activeAttemptId,'stale_action','交付已变化。');r.assertCode(d);await r.w.sourceCurrent(d);
 const pipeline=input.automatic&&d.autoRelease?.mode==='test_pipeline';if(input.automatic)r.w.autoRelease.guard(d);
 requireValue(typeof input.changeContent==='string'&&input.changeContent.trim()&&input.changeContent.length<=6000&&!input.changeContent.includes('\0'),'invalid_release','变更说明无效。',400);
 const selected=releaseBinding(r,d),choices=await selectedTargets(r,d,selected.binding),ids=input.targetIds??input.targets?.map(t=>t.targetId??t.id);
 requireValue(Array.isArray(ids)&&ids.length>0&&ids.length<=40&&new Set(ids).size===ids.length,'invalid_release','请选择唯一准确目标。',400);
 const steps=[];for(const id of ids){const matches=choices.filter(t=>t.target.targetId===id);requireValue(matches.length===1,'invalid_release','发布目标缺失或不唯一。',400);const item=matches[0],ws=d.workspaces[item.repoIndex],cwd=ws.path;
 requireValue(!git(cwd,['status','--porcelain','--untracked-files=normal']),'commit_required','请先确认提交当前代码。');
 const commit=git(cwd,['rev-parse','HEAD']),branch=git(cwd,['branch','--show-current']);requireValue(branch||input.automatic,'branch_required','发布分支缺失。');requireValue(remoteIdentity(git(cwd,['remote','get-url','origin']))===remoteIdentity(item.target.gitRemote),'release_identity','发布目标Git归属不一致。',502);
 const step={...item,cwd,repository:ws.root,commit,branch:pipeline?r.w.testMerge.targetRef(d,item.repoIndex).slice('refs/heads/'.length):branch,operationId:randomUUID(),requestId:null,changeContent:input.changeContent,healthCommands:[],verificationMode:item.target.provider==='command'?'command':'platform',state:'pending',codeSnapshot:workspaceSnapshot(cwd).id};if(d.businessRepair){step.businessAuthority=r.w.business.authorityForStep(d,step,selected.binding);}
 const actual=await r.adapterFor(d).target(step);if(d.businessRepair)requireValue(r.w.business.authorityForStep(d,{...step,target:actual},selected.binding)===step.businessAuthority,'permission_denied','实际目标不属于授权。');if(pipeline){await r.w.autoRelease.test.assertTarget(d,item.target,item.repoIndex);await r.w.autoRelease.test.assertPromotion(d,step);}steps.push(step);
 }
 requireValue(new Set(steps.map(s=>s.repoIndex)).size===d.repositories.length,'invalid_release','发布须覆盖全部仓库。');requireValue(new Set(steps.map(s=>resourceKey(s.target))).size===steps.length,'invalid_release','发布目标重复。');
 requireValue(r.w.executionRow(d.id).revision===d.revision&&(!selected.first||r.w.project(d.project).revision===selected.projectRevision),'stale_action','准备期间配置变化。');
 const frozen=selected.first&&selected.binding.providerId==='flux'?{providerId:'flux',runners:[],targets:steps.map(s=>({repoPath:relative(r.w.config.projects[d.project],s.repository)||'.',target:s.target,rollback:s.rollback}))}:selected.binding;
 if(d.businessRepair)for(const step of steps){step.businessAuthority=r.w.business.authorityForStep(d,step,frozen);step.businessObservation=r.w.business.inspectionStamp(d,step,frozen);}
 const payload={...(input.automatic?{automatic:true,...(pipeline?{testPipeline:true,promotionId:d.autoRelease.gitId}:{}),authorizationHash:hash(d.autoRelease.authorization)}:{}),...(d.executionMode==='room/v1'?{roomBasis:roomBasis(d)}:{}),providerId:selected.binding.providerId,integrationDigest:d.integrationDigest,releaseBinding:frozen,bindingDigest:hash(frozen),bindingSourceDigest:hash(selected.binding),firstBinding:selected.first,projectRevision:selected.projectRevision??null,deliveryRevision:d.revision,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,mappingRevision:null,steps};
 return r.db.create('release',{kind:'deploy',deliveryId:d.id,state:'prepared',payloadHash:hash(payload),...payload});
}
