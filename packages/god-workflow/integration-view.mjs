import { supportsNativeExecution } from '../god-core/agent-execution.mjs';
import { existsSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { Flux } from '../../src/flux.mjs';
import { NeutralFluxReleases } from '../god-integrations/flux.mjs';
import { repository } from '../god-core/workspaces.mjs';
import { requireValue,WorkbenchError } from '../god-core/errors.mjs';
import { releaseBinding,selectedTargets } from './release-preparation.mjs';
export const pick=(v,keys)=>Object.fromEntries(keys.filter(k=>v?.[k]!==undefined).map(k=>[k,v[k]]));
export function integrationSummary(w,p,{executionMode}={}) {
 const selection=w.effectiveIntegrations(p),v=selection.integrationSnapshot??w.integrationDefaults;
 return Object.fromEntries(['flux','loopx'].map(key=>{
  const enabled=v[key].enabled,source=Object.hasOwn(p.integrations?.[key]??{},'enabled')?'project':w.integrationDefaults.explicit?'global':'legacy';
  let reason;
  if(enabled){
   if(key==='flux'){try{if(!new Flux({bin:v.flux.bin==='flux'?undefined:v.flux.bin,skillPath:v.flux.skillPath}).inspect().available)reason='Flux 本机程序或方法材料不可访问。';}catch{reason='Flux 本机依赖不可访问。';}}
   else {
    const native=executionMode!=='room/v1'&&supportsNativeExecution(selection,w.g.agents.get(p.executor));
    const required=[['clarify',join(v.loopx.skillRoot,'clarify/SKILL.md')],['spec',join(v.loopx.skillRoot,'spec/SKILL.md')],['code-review',v.loopx.reviewSkillPath],...(native?[['plan2exec',join(v.loopx.skillRoot,'plan2exec/SKILL.md')],['exec',join(v.loopx.skillRoot,'exec/SKILL.md')]]:[])];
    const missing=required.filter(([,path])=>!existsSync(path)).map(([name])=>name);
    if(missing.length)reason=(native?'普通原生执行':'分析、设计与独立审查')+'缺少方法材料：'+missing.join('、')+'。';
   }
  }
  return [key,{enabled,source,status:!enabled?'disabled':reason?'missing':'ready',...(reason?{reason}:{})}];
 }));
}
export function frozenSummary(d){return d.integrationSnapshot?{integrations:{origin:d.integrationSnapshot.origin,flux:{enabled:d.integrationSnapshot.flux.enabled},loopx:{enabled:d.integrationSnapshot.loopx.enabled}},integrationFrozen:true}:{integrations:{origin:'legacy'},integrationFrozen:true};}
export function targetView(t){return t?.provider?{...pick(t,['provider','targetId','environment','gitRemote','endpoint']),resource:pick(t.resource,['authority','namespace','id']),providerRef:pick(t.providerRef,['runnerId','targetName','host','tenant','job','serviceId','environment'])}:pick(t,['host','tenant','environment','job','serviceId','serviceName','endpoint','gitRemote']);}
export function previewView(row){const v=pick(row,['id','revision','state','payloadHash','deliveryRevision','title','changeContent','needsAcceptance','selectionRequired','branchCandidates','repositories','sourceAlreadyPushed','previousTargetBranches','sourceCommits']);for(const k of ['targets','candidates'])if(row[k])v[k]=row[k].map(t=>({...targetView(t),...pick(t,['repoIndex','repository'])}));return v;}
export function autoView(a){if(!a)return a;const v=pick(a,['enabled','mode','environments','status','error','sourceGitId','integrationId','gitId','releaseId','targetHash','confirmation']);if(a.targets)v.targets=a.targets.map(t=>({...targetView(t),...pick(t,['repoIndex'])}));if(a.authorization)v.authorization={...pick(a.authorization,['snapshotId','designHash','repositories','branch','environments']),...(a.authorization.testPipeline?{testPipeline:{...pick(a.authorization.testPipeline,['schema','dataPolicy','targetPolicy','targetRef','targetRefPolicy']),targets:a.authorization.testPipeline.targets?.map(t=>({...targetView(t),...pick(t,['repoIndex'])}))}}:{})};return v;}
export function projectFlux(w,id){const p=w.project(id),s=w.effectiveIntegrations(p);requireValue(!s.integrationSnapshot||s.integrationSnapshot.flux.enabled,'integration_disabled','此项目已禁用 Flux。');if(!s.integrationSnapshot)return w.releases.adapter;const f=s.integrationSnapshot.flux;return new NeutralFluxReleases({bin:f.bin==='flux'?undefined:f.bin,env:{...process.env,FLUX_API_BASE:f.apiBase}});}
export async function queryTargets(w,b){try{return await queryTargetsInternal(w,b);}catch(e){if(e instanceof WorkbenchError)throw e;throw new WorkbenchError('integration_dependency_missing','目标查询依赖不可访问，请检查原配置。',503);}}
async function queryTargetsInternal(w,b){const project=Object.hasOwn(b,'projectId')||Object.hasOwn(b,'repository'),delivery=Object.hasOwn(b,'deliveryId')||Object.hasOwn(b,'repoIndex');requireValue(project!==delivery,'invalid_request','请选择项目仓库或交付仓库一种查询方式。',400);let provider,rows;
if(project){requireValue(Object.keys(b).every(k=>['projectId','repository'].includes(k))&&typeof b.projectId==='string'&&typeof b.repository==='string','invalid_request','项目查询参数无效。',400);const p=w.project(b.projectId),cwd=repository(w.config,b.projectId,b.repository),s=w.effectiveIntegrations(p);provider=s.integrationSnapshot?.flux.enabled===false?'command':'flux';if(provider==='command'){const d={project:p.id,repositories:[cwd],workspaces:[{path:cwd}],integrationSnapshot:s.integrationSnapshot,releaseBinding:s.releaseBinding};const binding={...s.releaseBinding,targets:s.releaseBinding.targets.filter(t=>repository(w.config,p.id,resolve(w.config.projects[p.id],t.repoPath))===cwd)};rows=(await selectedTargets(w.releases,d,binding)).map(x=>x.target);}else{const a=projectFlux(w,p.id);rows=await a.targets(cwd);rows=await Promise.all(rows.map(async t=>({...t,...await a.testTarget(t.environment,t.job,cwd)})));}}
else{requireValue(Object.keys(b).every(k=>['deliveryId','repoIndex'].includes(k))&&typeof b.deliveryId==='string'&&Number.isInteger(b.repoIndex),'invalid_request','交付查询参数无效。',400);const d=w.readable(b.deliveryId);requireValue(d.repositories[b.repoIndex],'invalid_request','仓库索引无效。',400);provider=d.integrationSnapshot?.flux.enabled===false?'command':'flux';rows=(await w.releases.targets(d.id)).filter(x=>x.repoIndex===b.repoIndex).map(x=>x.target??x);}
return {provider,targets:rows.map(t=>({id:t.targetId??t.job,environment:t.environment,resource:t.resource??{authority:t.host,namespace:t.tenant,id:t.serviceId},gitRemote:t.gitRemote,...(t.endpoint?{endpoint:t.endpoint}:{}),displayName:t.providerRef?.targetName??t.providerRef?.job??t.job??t.targetId}))};}
