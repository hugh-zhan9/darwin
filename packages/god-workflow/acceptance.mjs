import { targetDigest } from '../god-integrations/release-target.mjs';
import { prepareRunnerInputs,runnerIdentity } from '../god-integrations/command-release.mjs';
import {readFileSync,writeFileSync,mkdirSync,lstatSync,realpathSync,existsSync} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {hash} from './store.mjs';
import {fingerprint} from '../../src/evolution-policy.mjs';
import {findingAcceptanceRef} from './finding-routing.mjs';
import {roomBasis} from './room/protocol.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {within,git} from '../god-core/workspaces.mjs';
import {workspaceSnapshot} from '../../src/workspace.mjs';
import {releaseEnvironment} from './auto-release.mjs';
import {isDeepStrictEqual} from 'node:util';

function file(cwd,path){
 requireValue(typeof path==='string'&&!isAbsolute(path),'acceptance_plan','验收文件必须是仓库内相对路径。');
 const full=realpathSync(resolve(cwd,path));requireValue(within(cwd,full)&&lstatSync(full).isFile(),'acceptance_plan','验收文件超出工作区或不是普通文件。');return full;
}
function jsonFile(path){const stat=lstatSync(path);requireValue(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=1024*1024,'acceptance_report','验收材料不是有界普通文件。');return JSON.parse(readFileSync(path,'utf8'));}
function redact(value){
 if(Array.isArray(value))return value.map(redact);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,/(?:password|secret|token|authorization|cookie|api[_-]?key)/i.test(key)?'[redacted]':redact(v)]));
 if(typeof value==='string')return value.replace(/\b(?:Bearer|Basic)\s+[^\s,"';]+/gi,'[redacted]').replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,'[redacted]').replace(/https?:\/\/[^\s<>"']+/g,s=>{try{const u=new URL(s);u.username='';u.password='';u.search='';u.hash='';return u.href;}catch{return '[redacted-url]';}});
 return value;
}
function endpointEqual(a,b){try{return ['http:','https:','grpc:','grpcs:'].includes(new URL(a).protocol)&&new URL(a).href===new URL(b).href;}catch{return false;}}
export const acceptanceProtocol=d=>d.integrationSnapshot&&!d.integrationSnapshot.flux.enabled?'e2e/v2':d.executionProtocol==='task/v1'?'e2e/v1':undefined;
export function normalizeAcceptance(input,cwd,protocol,runnerProtocol=protocol==='task/v1'?'e2e/v1':undefined){
 requireValue(input&&typeof input.reason==='string'&&input.reason.trim()&&Array.isArray(input.commands)&&input.commands.length<=8,'acceptance_plan','开发结果需要 acceptance.commands 与明确的场景依据；缺项不能冒充验收通过。');
 const commands=input.commands.map(c=>{
  requireValue(c&&['node','python3','bash',null,undefined].includes(c.interpreter)&&Array.isArray(c.args)&&c.args.every(x=>typeof x==='string'&&x&&!x.includes('\0'))&&Array.isArray(c.scenarios)&&c.scenarios.length>0&&c.scenarios.length<=100,'acceptance_plan','验收 runner、参数或场景无效。');
  const runner=file(cwd,c.runner),environmentFile=file(cwd,c.environmentFile),environment=jsonFile(environmentFile);
  requireValue(environment.environment==='test'&&Array.isArray(environment.targets)&&environment.targets.length>0&&environment.targets.every(t=>runnerProtocol==='e2e/v2'?environment.schema==='e2e-environment/v2'&&t.target?.provider==='command'&&targetDigest(t.target)&&endpointEqual(t.endpoint,t.target.endpoint)&&releaseEnvironment(t.target.environment)==='test':['host','tenant','environment','job','serviceId','endpoint'].every(k=>typeof t[k]==='string'&&t[k])&&releaseEnvironment(t.environment)==='test'),'acceptance_environment','业务验证配置必须明确 test 目标身份和服务 endpoint。');
  const ids=new Set();for(const s of c.scenarios){requireValue(s&&typeof s.id==='string'&&/^[\w.-]{1,100}$/.test(s.id)&&!ids.has(s.id)&&typeof s.requirement==='string'&&s.requirement.trim()&&s.expected&&typeof s.expected==='object'&&!Array.isArray(s.expected)&&Object.keys(s.expected).length,'acceptance_plan','每个场景必须关联需求并声明独立业务预期值。');ids.add(s.id);}
  requireValue(Buffer.byteLength(JSON.stringify(c.scenarios))<=256*1024,'acceptance_plan','单个验收命令的场景预期超过证据预算，请拆分命令。');
  const timeoutMs=c.timeoutMs??600000;requireValue(Number.isSafeInteger(timeoutMs)&&timeoutMs>=1000&&timeoutMs<=1800000,'acceptance_plan','验收 deadline 必须在 1 秒至 30 分钟内。');
  return {runner:c.runner,interpreter:c.interpreter??null,args:c.args,environmentFile:c.environmentFile,runnerHash:hash(readFileSync(runner,'utf8')),environmentHash:hash(readFileSync(environmentFile,'utf8')),scenarios:c.scenarios,timeoutMs};
 });return {commands,reason:input.reason,environment:'test',dataPolicy:'retain',...(runnerProtocol?{runnerProtocol}:{})};
}
const targetKey=t=>JSON.stringify([identityKey(t),t.commit]);
const identityKey=t=>t.target?targetDigest(t.target):t.provider?targetDigest(t):JSON.stringify([t.host,t.tenant,t.environment,t.job,t.serviceId]);
function environmentTargets(environment,targets,protocol){
 if(protocol==='e2e/v2')requireValue(environment.schema==='e2e-environment/v2','acceptance_environment','验收环境版本不匹配。');
 requireValue(environment.environment==='test'&&Array.isArray(environment.targets)&&environment.targets.length===targets.length&&new Set(environment.targets.map(identityKey)).size===targets.length&&targets.every(t=>environment.targets.some(e=>identityKey(e)===identityKey(t)&&(protocol!=='e2e/v2'||endpointEqual(e.endpoint,t.endpoint))&&typeof e.endpoint==='string'&&/^(https?|grpcs?):\/\//.test(e.endpoint))),'acceptance_environment','runner 配置的目标身份与本次 test 发布不一致。');
 return environment.targets;
}
export function validateReport(report,context){
 if(context.runnerProtocol==='e2e/v2'&&context.endpoints)requireValue(context.endpoints.every(e=>context.targets.some(t=>endpointEqual(e.endpoint,t.endpoint))),'acceptance_environment','报告调用地址不属于冻结目标。');
 if(['e2e/v1','e2e/v2'].includes(context.runnerProtocol)){
  requireValue(report?.schema===context.runnerProtocol&&!Object.hasOwn(report,'planDigest'),'acceptance_report','独立验收报告格式无效。');
  report={...report,schema:'god-e2e/v1',planDigest:context.planDigest};
 }
 requireValue(report?.schema==='god-e2e/v1'&&report.runId===context.runId&&report.planDigest===context.planDigest&&report.environment===(context.businessRegression?context.environment:'test')&&report.dataPolicy==='retain'&&report.mode==='execute'&&report.effectsKnown===true,'acceptance_report','缺少匹配本次运行的真实执行报告，或写入效果仍未核实。');
 if(context.businessRegression)requireValue(['test','qa'].includes(context.environment)&&context.credentialUse==='none'&&Array.isArray(context.fixtureIds),'acceptance_environment','缺少此次回归运行授权。');
 for(const point of ['before','after']){
  const rows=report.versions?.[point];requireValue(Array.isArray(rows)&&rows.length===context.targets.length&&new Set(rows.map(targetKey)).size===rows.length,'acceptance_versions','缺少验证前后的服务版本观测。');
  for(const target of context.targets)requireValue(rows.some(row=>targetKey(row)===targetKey(target)&&typeof row.source==='string'&&row.source.trim()&&Number.isFinite(row.observedAt)&&(!context.businessRegression||row.observedAt>=context.startedAt&&row.observedAt<=Date.now()&&(point==='before'||row.observedAt>=report.versions.before.find(v=>targetKey(v)===targetKey(row))?.observedAt))),'acceptance_versions','实际服务版本与发布版本不一致，或缺少版本观测来源。');
 }
 requireValue(Array.isArray(report.scenarios)&&report.scenarios.length===context.scenarios.length&&new Set(report.scenarios.map(s=>s.id)).size===report.scenarios.length,'acceptance_report','报告缺少必要场景或含有重复场景。');
 const scenarios=context.scenarios.map(expected=>{
  const actual=report.scenarios.find(s=>s.id===expected.id);
  requireValue(actual&&Object.hasOwn(actual,'actual')&&Array.isArray(actual.fixtures)&&actual.fixtures.every(x=>typeof x==='string'&&x)&&Array.isArray(actual.calls)&&actual.calls.length>0,'acceptance_report','缺少实际业务结果、数据标识或接口调用。');
  for(const call of actual.calls){
   requireValue(['http','grpc'].includes(call.protocol)&&typeof call.endpoint==='string'&&call.endpoint.trim()&&typeof call.method==='string'&&call.method.trim()&&Number.isFinite(call.observedAt)&&Object.hasOwn(call,'response'),'acceptance_report','接口调用证据不完整。');
   if(context.businessRegression){const t=context.targets.length===1&&context.targets[0],before=t&&report.versions.before.find(v=>targetKey(v)===targetKey(t)),after=t&&report.versions.after.find(v=>targetKey(v)===targetKey(t));requireValue(before&&after&&call.observedAt>=before.observedAt&&call.observedAt<=after.observedAt,'acceptance_versions','本次业务调用的时间不在准确目标的前后版本观测区间内。');}
   if(context.businessRegression)requireValue(context.fixtureIds.every(id=>typeof id==='string')&&actual.fixtures.every(id=>context.fixtureIds.includes(id))&&endpointEqual(call.endpoint,context.endpoint),'acceptance_environment','调用或使用的数据不在本次断言授权内。');
   const endpoints=context.businessRegression?[{endpoint:context.endpoint}]:context.runnerProtocol==='e2e/v2'?context.targets:context.endpoints;
   if(endpoints)requireValue(endpoints.some(t=>{const allowed=new URL(t.endpoint),actual=new URL(call.endpoint);return allowed.protocol===actual.protocol&&allowed.host===actual.host;}),'acceptance_environment','接口调用不属于冻结的 test 服务地址。');
  }
  return {...actual,expected:expected.expected,passed:isDeepStrictEqual(actual.actual,expected.expected)};
 });return {...report,scenarios,passed:scenarios.every(s=>s.passed)};
}

const originalQA=(d,row)=>!!d.businessRepair&&!d.repairRef&&row?.steps.length===1&&row.steps[0].target.environment==='qa';

export class Acceptance {
 constructor(w){this.w=w;this.db=w.db;this.controllers=new Map();}
 valid(a){const d=this.w.executionRow(a.deliveryId);return a.active&&a.backend==='local'&&a.stage==='acceptance'&&d.activeAttemptId===a.id&&a.snapshotId===d.snapshotId&&a.basis===roomBasis(d)&&a.generation===d.ownershipGeneration&&this.db.ownership.valid(d.sourceKey,'workflow',d.id,a.generation)&&!d.sourceChanged&&!d.stopRequested&&!this.w.roomRunner.inputs.writeBarrier(d)&&!this.w.closed&&!this.w.g.stopped;}
 close(){for(const controller of this.controllers.values())controller.abort();}
 evidence(a){return (a.evidence??[]).map(e=>({...e,report:this.db.get('artifact',e.artifactId)?.report}));}
 // A finding can be verified on QA, but only observations on the adopted test
 // targets can discharge an original delivery's plan. Never execute repo scripts here.
 originalTestPlan(d,row){
  if(d.repairRef||originalQA(d,row))return [];this.readyPlans(d);const plan=[];
  for(const [i,ws] of d.workspaces.entries()){
   const steps=row.steps.filter(s=>s.repoIndex===i&&s.target.environment==='test');requireValue(steps.length,'acceptance_environment','缺少本仓库的原 test 发布目标。');
   for(const [index,command] of d.acceptancePlans[i].commands.entries()){
    const text=readFileSync(file(ws.path,command.environmentFile),'utf8');requireValue(hash(text)===command.environmentHash,'snapshot_changed','原验收环境绑定已变化。');
    const endpoints=environmentTargets(JSON.parse(text),steps.map(s=>s.target.provider==='flux'?s.target.providerRef:s.target),d.acceptancePlans[i].runnerProtocol).map(t=>t.endpoint);
    plan.push({endpoints,key:`${i}:${index}`,digest:hash([i,command]),repoIndex:i,command});
   }
  }return plan;
 }
 originalTestPassed(d,row,a){
  if(!row||originalQA(d,row)||row.deliveryId!==d.id||row.snapshotId!==d.snapshotId||row.acceptanceState!=='passed'||!a?.passed||a.basisError||a.partial||a.id!==row.acceptanceAttemptId||a.releaseId!==row.id||a.snapshotId!==d.snapshotId||(a.materialDigest??null)!==(d.materialDigest??null)||(d.executionMode==='room/v1'&&a.basis!==roomBasis(d))||a.planDigest!==hash([d.acceptancePlans,a.targets,a.commands]))return false;
  const needed=this.originalTestPlan(d,row),seen=new Set();
  for(const e of this.evidence(a)){const c=a.commands[e.index],report=e.report;if(!c||!report?.passed||report.planDigest!==a.planDigest||report.environment!=='test')return false;
   for(const key of c.originals??[]){const command=needed.find(n=>n.key===key)?.command;if(!command||!command.scenarios.every(s=>report.scenarios?.some(result=>result.id===s.id&&result.passed&&isDeepStrictEqual(result.actual,redact(s.expected)))))return false;seen.add(key);}
  }return needed.length>0&&needed.every(c=>seen.has(c.key));
 }
 // A QA attempt owns its release evidence, not an earlier test conclusion.
 priorTest(d,row,a,{settlingUnsent=false}={}){
  const stoppedReceipt=settlingUnsent&&a.continuedFromAttemptId&&a.submitted===false&&a.active&&d.activeAttemptId===a.id&&row.acceptanceAttemptId===a.id;
  if(!originalQA(d,row)||!a.previousTest||d.sourceChanged||d.stopRequested&&!stoppedReceipt||d.roomChange||!d.active)return null;
  const refs=Object.values(d.businessRepair);if(!refs.length||!refs.every(b=>b.sourceGeneration===d.ownershipGeneration&&b.authGeneration===d.authGeneration&&b.sourceBindingRevision===d.sourceBindingRevision&&(d.executionMode==='room/v1'||b.acceptanceRef===findingAcceptanceRef(d))))return null;
  const prior=this.db.get('release',a.previousTest),proof=prior&&this.db.get('attempt',prior.acceptanceAttemptId);
  if(!proof||proof.generation!==d.ownershipGeneration||!row.steps.every(s=>prior.steps.some(t=>t.repoIndex===s.repoIndex&&t.commit===s.commit&&t.codeSnapshot===s.codeSnapshot)))return null;
  try{this.w.guard(d);this.w.sourceIdentity(d);for(const t of prior.steps){if(d.workspaces[t.repoIndex]?.path!==t.cwd||git(t.cwd,['rev-parse','HEAD'])!==t.commit||workspaceSnapshot(t.cwd).id!==t.codeSnapshot)return null;}
   return this.originalTestPassed(d,prior,proof)?prior.id:null;
  }catch{return null;} // An unavailable original basis is never a pass.
 }
 partialQA(d){
  if(!d.businessRepair||d.repairRef||d.state!=='completed'||d.stage!=='acceptance'||!d.acceptanceReleaseId||d.activeAttemptId||d.sourceChanged||d.stopRequested)return null;
  const eligible=this.db.all('release').filter(row=>{
   if(row.deliveryId!==d.id||row.kind!=='deploy'||row.state!=='verified'||row.acceptanceState!=='partial'||!originalQA(d,row))return false;
   const a=this.db.get('attempt',row.acceptanceAttemptId);if(!a?.partial||a.active||a.basisError||a.releaseId!==row.id||a.previousTest!==d.acceptanceReleaseId)return false;
   // No successor may have used the target after this release relinquished it.
   return row.owners.length&&row.owners.every(o=>{const live=this.db.ownership.get(o.resource_key);return live&&!live.active&&live.owner_id===row.id&&live.owner_kind==='release'&&live.generation===o.generation+1;});
  });return eligible.length===1?eligible[0]:null;
 }
 restoreTest(id,previous,qaState){if(previous)this.w.executionUpdate(id,{stage:'acceptance',state:'completed',acceptanceReleaseId:previous,error:null,summary:`原 test 完整验收仍有效；本次 QA 结果：${qaState}。`});}
 assertCompleted(d){
  const row=d.acceptanceReleaseId&&this.w.releases.row(d.acceptanceReleaseId),a=row&&this.db.get('attempt',row.acceptanceAttemptId);
  const current=d.state==='completed'&&row?.acceptanceState==='passed'&&a?.passed&&a.snapshotId===d.snapshotId&&(a.materialDigest??null)===(d.materialDigest??null)&&(d.executionMode!=='room/v1'||a.basis===roomBasis(d));
  requireValue(current&&(d.businessRepair&&!d.repairRef?this.originalTestPassed(d,row,a):a.planDigest===hash(d.businessRepair?[d.acceptancePlans,a.targets,this.w.business.regression(d,row)]:[d.acceptancePlans,a.targets])),'acceptance_report','缺少当前需求、计划与发布版本的业务验收证据。');
 }
 readyPlans(d){
  const plans=d.acceptancePlans??{};if(d.integrationSnapshot)requireValue(Object.values(plans).every(p=>p.runnerProtocol===acceptanceProtocol(d)),'acceptance_plan','验收协议与冻结provider不一致。');
  requireValue(d.workspaces.every((_,i)=>plans[i]),'acceptance_plan','缺少经代码审查的业务验收计划。');
  const commands=d.workspaces.flatMap((_,i)=>plans[i].commands.map(command=>({repoIndex:i,...command,...(plans[i].runnerProtocol?{runnerProtocol:plans[i].runnerProtocol}:{})})));
  requireValue(commands.length>0,'acceptance_plan','尚无可执行的业务验收场景，不能将空计划视为通过。');return commands;
 }
 applies(d,row){if(d.businessRepair)return true;return d.workflowContractVersion===2&&row.steps.some(s=>releaseEnvironment(s.target.environment)==='test');}
 begin(releaseId,priorEvidence=[],{deferSchedule=false,continuedTest=null,continuedFromAttemptId=null}={}){
  const w=this.w,row=w.releases.row(releaseId),d=w.executionRow(row.deliveryId);
  requireValue(row.steps.every(s=>s.state==='verified'),'release_pending','所需服务尚未全部部署完成。');
  if(row.acceptanceAttemptId)return;
  if(row.testPipeline&&(d.state==='paused'||d.stopRequested||w.closed)){w.autoRelease.patch(d.id,{status:'needs_inspection',error:'test 已发布，任务暂停，尚未启动新的真实业务验证。'});return;}
  if(row.testPipeline){w.autoRelease.guard(d);if(!d.businessRepair)this.readyPlans(d);}
  const previous=continuedTest??(d.state==='completed'?this.priorTest(d,row,{previousTest:d.acceptanceReleaseId}):null);
  const attempt=this.db.atomic(()=>{
   const current=w.executionRow(d.id);w.guard(current);requireValue(!current.activeAttemptId&&(!this.w.roomRunner.owns(current.id)||!this.w.roomRunner.active(current.id).length)&&(current.stage==='release'||current.stage==='acceptance'&&current.state==='completed')&&!current.sourceChanged,'stale_action','交付尚不能进入业务验证。');
   const a=this.db.create('attempt',{...(d.executionMode==='room/v1'?{executionMode:'room/v1',basis:roomBasis(d)}:{}),...(previous&&current.revision===d.revision?{previousTest:previous,...(continuedFromAttemptId?{continuedFromAttemptId}:{})}:{}),deliveryId:d.id,stage:'acceptance',releaseId,repoIndex:0,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,mode:'inspect',backend:'local',state:'queued',active:true,submitted:false,generation:d.ownershipGeneration,evidence:priorEvidence});
   const run=w.g.runs.create({source:'workflow',workflowId:d.id,attemptId:a.id,project:d.project,backend:'local',access:'write',protected:true,target:w.g.store.target(w.config.ownerOpenId),purpose:'business-acceptance'});
   const saved=this.db.update('attempt',a.id,a.revision,{runId:run.id});
   w.releases.change(row.id,{state:'accepting',acceptanceAttemptId:a.id});
   w.executionUpdate(d.id,{stage:'acceptance',state:'queued',activeAttemptId:a.id,acceptanceReleaseId:a.previousTest??row.id,projectTicket:d.projectTicket??w.g.store.collaborationTicket(),summary:(d.businessRepair?row.steps[0].target.environment:'test')+' 已部署，等待真实业务验证；测试数据保留。',...(row.testPipeline?{autoRelease:{...d.autoRelease,status:'accepting',error:null}}:{})});return saved;
  });
  if(!deferSchedule)this.schedule(attempt);return attempt;
 }
 schedule(a){
  try{const job=this.w.g.runs.schedule(this.w.g.store.runRecord(a.runId),()=>this.execute(a.id),()=>this.w.valid(a.id));this.w.track(job.done.catch(e=>this.fail(a.id,e)));}catch(e){this.w.track(this.fail(a.id,e));}
 }
 async guard(a,{observe=false}={}){
  const w=this.w,d=w.executionRow(a.deliveryId),row=w.releases.row(a.releaseId);
  requireValue((w.valid(a.id)||observe&&a.active&&d.activeAttemptId===a.id&&d.snapshotId===a.snapshotId&&!d.sourceChanged&&!w.closed)&&row.acceptanceAttemptId===a.id&&row.snapshotId===a.snapshotId&&(row.materialDigest??null)===(a.materialDigest??null),'stale_action','业务验证依据已变化。');
  if(d.businessRepair)w.releases.businessGuard(row);await w.sourceCurrent(d);w.releases.assertCode(d,undefined,true);
  for(const owner of row.owners)requireValue(this.db.ownership.valid(owner.resource_key,'release',row.id,owner.generation),'stale_action','业务验证的环境资源已变化。');
  for(const step of row.steps){
   requireValue(step.codeSnapshot===workspaceSnapshot(step.cwd).id&&git(step.cwd,['rev-parse','HEAD'])===step.commit,'snapshot_changed','验收代码或发布版本已变化。');
   const actual=d.integrationSnapshot?await w.releases.adapterFor(d,row).target(step):await w.releases.adapter.target(step.target,step.cwd);requireValue(identityKey(actual)===identityKey(step.target),'target_mismatch','验收目标身份已变化。');
   if(row.testPipeline){await w.autoRelease.test.assertTarget(d,actual,step.repoIndex);await w.autoRelease.test.assertPromotion(d,step,{observe});}
  }
  const current=w.executionRow(d.id),latest=this.db.get('attempt',a.id),release=w.releases.row(row.id);
  requireValue((observe?writable(latest,current)&&!w.closed&&!current.sourceChanged:w.valid(a.id))&&current.snapshotId===d.snapshotId&&(current.materialDigest??null)===(d.materialDigest??null)&&release.acceptanceAttemptId===a.id,'stale_action','等待环境核对期间任务已暂停或依据已变化。');
  w.releases.assertCode(current,undefined,true);
  for(const owner of release.owners)requireValue(this.db.ownership.valid(owner.resource_key,'release',release.id,owner.generation),'stale_action','等待期间资源所有权变化。');
  for(const step of release.steps)requireValue(step.codeSnapshot===workspaceSnapshot(step.cwd).id&&git(step.cwd,['rev-parse','HEAD'])===step.commit,'snapshot_changed','等待期间代码或提交变化。');
  if(current.businessRepair){w.releases.businessGuard(release);if(a.commands)requireValue(hash(w.business.regression(current,release))===hash(a.commands),'business_repair_blocked','断言入口或具体数据授权已变化。');}return {d:current,row:release};
 }
 async execute(id){
  const w=this.w;let a=this.db.get('attempt',id);const {d,row}=await this.guard(a),commands=d.businessRepair?w.business.regression(d,row):this.readyPlans(d);
  const testSteps=d.businessRepair?row.steps:row.steps.filter(s=>releaseEnvironment(s.target.environment)==='test');
  const requiredRepos=[...new Set(commands.map(c=>c.repoIndex))];requireValue(requiredRepos.every(i=>testSteps.some(s=>s.repoIndex===i)),'acceptance_environment','验收脚本涉及的仓库尚未部署到本次 test 目标。');
  const targets=testSteps.map(s=>({...((!d.businessRepair&&d.integrationSnapshot&&d.integrationSnapshot.flux.enabled)?s.target.providerRef:s.target),commit:s.commit,repoIndex:s.repoIndex}));
  const planDigest=hash(d.businessRepair?[d.acceptancePlans,targets,commands]:[d.acceptancePlans,targets]),folder=join(w.config.stateDir,'workbench-evidence',id);mkdirSync(folder,{recursive:true,mode:0o700});
  requireValue(this.evidence(a).every(e=>e.report?.planDigest===planDigest&&e.report.passed),'acceptance_report','原已完成场景与当前计划不一致。');
  a=this.db.update('attempt',id,a.revision,{state:'running',planDigest,targets,commands,folder});w.executionUpdate(d.id,{state:'running'});
  const controller=new AbortController();this.controllers.set(id,controller);
  try{
   for(let i=0;i<commands.length;i++){
    if(this.evidence(a).some(e=>e.index===i&&e.report.passed))continue;
    await this.guard(this.db.get('attempt',id));const c=commands[i],cwd=d.workspaces[c.repoIndex].path;
    let context,argv;
    if(d.businessRepair){
      const live=w.business.regression(w.executionRow(d.id),w.releases.row(row.id))[i];requireValue(hash(live)===hash(c),'business_repair_blocked','排队后验收授权已变化。');
      const environmentFile=join(folder,i+'.environment.json'),scenariosPath=join(folder,i+'.scenarios.json');
      context={businessRegression:true,startedAt:Date.now(),runnerProtocol:'e2e/v2',schema:'god-e2e-context/v1',runId:id+'-'+i,planDigest,environment:c.environment,dataPolicy:'retain',targets,scenarios:c.scenarios,fixtureIds:c.fixtureIds,endpoint:c.endpoint,credentialUse:c.credentialUse,runnerDigest:c.runnerDigest,reportPath:join(folder,i+'.report.json')};
      writeFileSync(environmentFile,JSON.stringify({schema:'e2e-environment/v2',environment:c.environment,dataPolicy:'retain',fixtureIds:c.fixtureIds,credentialUse:c.credentialUse,targets:testSteps.map(s=>({target:s.target,endpoint:c.endpoint}))}),{flag:'wx',mode:0o600});writeFileSync(scenariosPath,JSON.stringify(c.scenarios),{flag:'wx',mode:0o600});
      argv=[...c.runner.command,'--environment',environmentFile,'--scenarios',scenariosPath,'--run-id',context.runId,'--report',context.reportPath];
    }else{
    requireValue(hash(readFileSync(file(cwd,c.runner),'utf8'))===c.runnerHash&&hash(readFileSync(file(cwd,c.environmentFile),'utf8'))===c.environmentHash,'snapshot_changed','已审查的验收文件发生变化。');
    const environment=jsonFile(file(cwd,c.environmentFile)),endpoints=environmentTargets(environment,targets,c.runnerProtocol);
    context={...(c.runnerProtocol?{runnerProtocol:c.runnerProtocol}:{}),schema:'god-e2e-context/v1',runId:id+'-'+i,planDigest,environment:'test',dataPolicy:'retain',targets,endpoints,scenarios:c.scenarios,environmentFile:file(cwd,c.environmentFile),reportPath:join(folder,i+'.report.json')};const contextPath=join(folder,i+'.context.json');
    let runnerArgs;
    if(['e2e/v1','e2e/v2'].includes(c.runnerProtocol)){
     const scenariosPath=join(folder,i+'.scenarios.json');
     writeFileSync(scenariosPath,JSON.stringify(c.scenarios),{mode:0o600,flag:'wx'});
     runnerArgs=['--environment',context.environmentFile,'--scenarios',scenariosPath,'--run-id',context.runId,'--report',context.reportPath];
    }else{
     writeFileSync(contextPath,JSON.stringify(context),{mode:0o600,flag:'wx'});
     runnerArgs=['--god-context',contextPath];
    }
    argv=[...(c.interpreter?[c.interpreter]:[]),file(cwd,c.runner),...c.args,...runnerArgs];
    }
    const markSubmitted=()=>this.patch(id,{commandIndex:i,context,submitted:true,commandEnded:false,commandFailed:false,commandResult:null,commandPid:null});
    if(d.businessRepair){
     const sender=w.executionRow(d.id),release=w.releases.row(row.id),attempt=this.db.get('attempt',id),policy=hash(w.config.deliveryEvolution);
     const inputs=prepareRunnerInputs([...commands.map(cmd=>cmd.runner),...release.steps.filter(s=>s.runner).map(s=>s.runner)]);
     requireValue(hash(w.business.regression(sender,release,inputs)[i])===hash(c),'business_repair_blocked','实际调用前验收授权已撤销。');
     // roomPlan and runner hashing are outside SQLite. Adopt only their exact basis;
     // recheck live grants, repository bindings and the prepared runner at the marker.
     this.db.atomic(()=>{
      const current=w.executionRow(d.id),live=w.releases.row(row.id);
      requireValue(current.revision===sender.revision&&live.revision===release.revision&&this.db.get('attempt',id).revision===attempt.revision&&w.valid(id)&&live.acceptanceAttemptId===id&&row.owners.every(o=>this.db.ownership.valid(o.resource_key,'release',row.id,o.generation)),'stale_action','实际调用前任务或环境占用已变化。');
      markSubmitted();w.sourceIdentity(current);w.releases.businessGuard(live,inputs);
      const assertions=w.integrationDefaults.releaseRunners.filter(r=>r.id===c.runner.id);
      requireValue(policy===hash(w.config.deliveryEvolution)&&assertions.length===1&&runnerIdentity(assertions[0],inputs)===c.runnerDigest,'business_repair_blocked','实际调用前验收授权或入口已变化。');
     });
    }else markSubmitted();
    let result;
    try{result=await w.command(argv,{cwd:d.businessRepair?folder:cwd,...(d.businessRepair?{env:{PATH:'/usr/bin:/bin'},interpolate:false}:{}),timeoutMs:d.businessRepair?c.runner.timeoutMs:c.timeoutMs,signal:controller.signal,maxBytes:65536,onSpawn:pid=>this.patch(id,{commandPid:pid})});}
    catch(error){
     const receipt=error.evidence,known=!error.uncertain && (Number.isInteger(receipt?.code)||/^SIG[A-Z0-9]+$/.test(receipt?.signal));
     if(!error.uncertain)this.patch(id,{commandEnded:true,commandFailed:known,commandResult:receipt??null});
     if(known&&existsSync(context.reportPath)){
      const evidence=validateReport(jsonFile(context.reportPath),context);this.saveEvidence(id,{...evidence,passed:false,commandFailed:true});await this.finish(id,false);return;
     }throw error;
    }
    // A failed write here is not a failed command. Inspect must still require
    // the original exit receipt before adopting a positive report.
    this.patch(id,{commandEnded:true,commandResult:result});
    requireValue(result.code===0,'acceptance_failed','业务验收命令未通过。');
    const evidence=validateReport(jsonFile(context.reportPath),context);this.saveEvidence(id,evidence);
    if(!evidence.passed){await this.finish(id,false);return;}
   }
   await this.finish(id,true);
  }catch(error){await this.fail(id,error);}finally{this.controllers.delete(id);}
 }
 patch(id,patch){const a=this.db.get('attempt',id);return this.db.update('attempt',id,a.revision,patch);}
 saveEvidence(id,evidence){
  const d=this.w.config.deliveryEvolution?.enabled && this.db.get('delivery',this.db.get('attempt',id).deliveryId),opts=this.w.findings.options(d);
  this.db.atomic(()=>{const a=this.db.get('attempt',id),saved=opts && a.evidence?.find(e=>e.index===a.commandIndex),prior=saved && this.db.get('artifact',saved.artifactId),report=redact(evidence);
   if(prior)requireValue(prior.attemptId===id && isDeepStrictEqual(prior.report,report) && (!prior.reportDigest||prior.reportDigest===fingerprint(evidence)),'idempotency_conflict','同一原验收命令的报告已变化，保留首次证据。');
   const artifact=prior || this.db.create('artifact',{deliveryId:a.deliveryId,attemptId:id,stage:'acceptance-command',snapshotId:a.snapshotId,valid:true,report,...(opts?{reportDigest:fingerprint(evidence)}:{}),text:`场景结果：${evidence.passed?'通过':'未通过'}；运行 ${evidence.runId}；数据保留。`});this.patch(id,{evidence:[...(a.evidence??[]).filter(e=>e.index!==a.commandIndex),{index:a.commandIndex,artifactId:artifact.id}]});
   if(opts)for(const [ordinal,scenario] of evidence.scenarios.entries()) {
     this.w.findings.assertion(d,a,evidence,scenario,ordinal,artifact.id);
   }
  },opts);
 }
 async finish(id,passed,{partial=false}={}){
  let a=this.db.get('attempt',id),basisError;
  try{await this.guard(a,{observe:true});}catch(error){basisError=this.w.g.safeError(error);}
  const d=this.w.executionRow(a.deliveryId),row=this.w.releases.row(a.releaseId),prior=this.priorTest(d,row,a);
  requireValue(!passed||a.evidence?.length===a.commands.length&&this.evidence(a).every(e=>e.report?.passed),'acceptance_report','必要验收场景尚未全部通过。');
  this.db.atomic(()=>{
   a=this.db.get('attempt',id);requireValue(writable(a,this.w.executionRow(d.id)),'stale_action','原验收已变化。');
   this.patch(id,{state:'completed',active:false,passed,partial,basisError});
   this.db.create('artifact',{deliveryId:d.id,attemptId:id,stage:'acceptance',snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,valid:true,verdict:passed?'pass':'changes',summary:(a.context?.environment??'test')+(passed?' 真实业务验证通过':' 业务断言未通过'),text:JSON.stringify({environment:a.context?.environment??'test',dataPolicy:'retain',targets:a.targets,evidence:a.evidence},null,2)});
   for(const owner of row.owners)this.db.ownership.release(owner.resource_key,'release',row.id,owner.generation);
   this.w.releases.change(row.id,{state:'verified',acceptanceState:partial?'partial':!passed?'failed':d.businessRepair&&basisError?'blocked':'passed',verifiedAt:Date.now()});
   this.w.executionUpdate(d.id,{...(originalQA(d,row)?{acceptanceReleaseId:row.id}:{}),stage:'acceptance',state:basisError?'blocked':partial?'paused':passed?'completed':row.testPipeline?'blocked':'needs_decision',activeAttemptId:null,projectTicket:null,stopRequested:false,error:basisError??(row.testPipeline&&!passed&&!partial?'test 业务断言未通过；请查看真实预期与实际结果。部署和测试数据已保留，未自动重试。':null),summary:basisError?'原接口结果已保存；需求或版本依据变化，处理后再采纳结论。':partial?'原命令结果已核实，可明确继续剩余场景；不会重跑已完成场景。':passed?'test 业务验证通过；测试数据已保留。':'test 业务断言失败；部署、证据和测试数据已保留。',...(row.automatic?{autoRelease:{...d.autoRelease,status:row.testPipeline?(passed&&!partial&&!basisError?'completed':'needs_inspection'):'published',error:row.testPipeline?(basisError??(passed&&!partial?null:'真实业务验证未通过或尚未完整完成，部署和测试数据已保留。')):null}}:{})});
   if(d.businessRepair){const env=a.context?.environment??row.steps[0].target.environment;this.w.executionUpdate(d.id,{summary:basisError?'部署证据保留；原断言的依据已变化。':env+(passed?' 原业务断言通过。':' 原业务断言未通过。')});}
   if(d.businessRepair&&!basisError){
    if(passed&&!partial&&!d.repairRef){
     if(originalQA(d,row)){
      if(!prior)this.w.executionUpdate(d.id,{stage:'release',state:'published',acceptanceReleaseId:null,summary:'QA 缺陷回归通过；原交付仍待本次版本的 test 验收。'});
     }else requireValue(this.originalTestPassed(d,this.w.releases.row(row.id),this.db.get('attempt',id)),'acceptance_report','未取得完整原 test 计划的执行证据。');
    }
    this.w.business.resolved(d,row,this.db.get('attempt',id));
   }
   this.restoreTest(d.id,prior,this.w.releases.row(row.id).acceptanceState);
  },d.businessRepair?{deliveryFindings:true}:undefined);this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,'completed');
 }
 async fail(id,error){
  const a=this.db.get('attempt',id);if(!a?.active)return;
  const unknown=a.submitted===true,d=this.w.executionRow(a.deliveryId),pipeline=d.autoRelease?.mode==='test_pipeline',from=!unknown&&a.continuedFromAttemptId;
  const observed=!unknown&&this.w.releases.row(a.releaseId),testRow=from&&this.db.get('release',a.previousTest),proof=testRow&&this.db.get('attempt',testRow.acceptanceAttemptId);
  // Verifying the historical test reads Git and the whole checkout. A stop fences
  // new sends, not this read of a result predating the unsent continuation.
  const prior=!unknown&&this.priorTest(d,observed,a,{settlingUnsent:!!from});
  this.db.atomic(()=>{
   let test=prior;
   if(from){
    const current=this.w.executionRow(d.id),live=this.w.releases.row(a.releaseId);
    requireValue(current.activeAttemptId===id&&this.db.get('attempt',id).revision===a.revision&&live.revision===observed.revision&&live.acceptanceAttemptId===id,'stale_action','原验收已变化。');
    if(test){const source=this.w.g.store.sourceBinding(current.sourceId);
     if(!testRow||!proof||current.revision!==d.revision||current.sourceChanged||current.acceptanceReleaseId!==test||!this.db.ownership.valid(current.sourceKey,'workflow',d.id,a.generation)||source?.authGeneration!==current.authGeneration||source?.bindingRevision!==current.sourceBindingRevision||this.db.get('release',test)?.revision!==testRow.revision||this.db.get('attempt',proof.id)?.revision!==proof.revision)test=null;
    }
   }
   this.patch(id,{state:unknown?'unknown':'failed',active:unknown,error:this.w.g.safeError(error)});
   this.w.executionUpdate(a.deliveryId,{state:unknown?'unknown':this.w.executionRow(a.deliveryId).stopRequested?'paused':'blocked',activeAttemptId:unknown?id:null,stopRequested:unknown?this.w.executionRow(a.deliveryId).stopRequested:false,projectTicket:unknown?this.w.executionRow(a.deliveryId).projectTicket:null,error:this.w.g.safeError(error),summary:unknown?'接口效果需要核实；原数据保留，不会自动重跑。':'业务验证尚未开始，请补齐执行条件。',...(pipeline?{autoRelease:{...this.w.executionRow(a.deliveryId).autoRelease,status:'needs_inspection',error:this.w.g.safeError(error)}}:{})});
   if(!unknown){
    const row=this.w.releases.row(a.releaseId);
    for(const o of row.owners){if(!from||this.db.ownership.valid(o.resource_key,'release',row.id,o.generation))this.db.ownership.release(o.resource_key,'release',row.id,o.generation);}
    // An unsent continuation has no new QA result. Keep the proven attempt as the
    // release receipt; the failed attempt and its run remain separate history.
    const state=from?'partial':'blocked';this.w.releases.change(row.id,{state:'verified',acceptanceState:state,...(from?{acceptanceAttemptId:from}:{})});
    if(a.previousTest&&!test)this.w.executionUpdate(d.id,{acceptanceReleaseId:row.id});this.restoreTest(d.id,test,state);
   }
  });
  // An ended local process frees its slot, but unknown external effects keep the release resources.
  if(a.commandEnded||!unknown)this.w.g.store.updateRun(a.runId,{executionEnded:true});
  this.w.g.runs.finish(a.runId,unknown&&!a.commandEnded?'unknown':'failed');
 }
 async inspect(a){
  requireValue(!this.controllers.has(a.id),'acceptance_running','原业务验证仍在执行。');
  if(a.commandPid&&!a.commandEnded)requireValue(!this.w.releases.groupAlive(a.commandPid),'command_unknown','原验收进程组仍在运行。');
  requireValue(a.context&&existsSync(a.context.reportPath),'acceptance_unknown','没有原运行的完整报告，不能重放造数或接口调用。');
  const report=validateReport(jsonFile(a.context.reportPath),a.context);
  const previous=a.evidence?.find(e=>e.index===a.commandIndex);
  const failed=a.commandEnded && (a.commandFailed===true || a.commandResult?.code>0 || (previous && this.db.get('artifact',previous.artifactId)?.report?.commandFailed===true));
  const evidence=failed?{...report,passed:false,commandFailed:true}:report;
  requireValue(!evidence.passed||a.commandResult?.code===0,'acceptance_unknown','缺少原命令成功退出的回执，不能仅凭报告判定通过。');
  this.patch(a.id,{commandEnded:true});this.saveEvidence(a.id,evidence);
  // Inspection observes only. Remaining writers need an explicit continuation.
  if(evidence.passed&&this.db.get('attempt',a.id).evidence.length<a.commands.length){await this.finish(a.id,false,{partial:true});return this.w.view(a.deliveryId);}
  await this.finish(a.id,evidence.passed);return this.w.view(a.deliveryId);
 }
 recover(a){this.w.track(this.fail(a.id,new Error('业务验证中断，先核实原报告与接口效果。')));}
 async retry(d){
  const qa=this.partialQA(d),row=qa??this.w.releases.row(d.acceptanceReleaseId);requireValue((!d.businessRepair||d.repairRef||d.state!=='completed'||qa)&&!d.activeAttemptId&&['blocked','partial','passed'].includes(row.acceptanceState),'acceptance_unknown','只有已核实的验收可以继续；失败场景请先按需求修复。');
  await this.w.sourceCurrent(d);this.w.releases.assertCode(d,undefined,true);if(d.businessRepair)this.w.business.regression(d,row);else this.readyPlans(d);
  if(row.testPipeline){await this.w.autoRelease.test.writeGate(d,{allowAcceptance:true,allowStopped:true});for(const step of row.steps)await this.w.autoRelease.test.assertPromotion(d,step,{observe:true});}
  if(row.acceptanceState==='passed'){this.assertCompleted({...d,state:'completed'});this.w.executionUpdate(d.id,{state:'completed',error:null,summary:'test 业务验证通过；已核实当前采用依据。'});return;}
  const previous=this.db.get('attempt',row.acceptanceAttemptId),evidence=row.acceptanceState==='partial'?previous.evidence:[];
  if(originalQA(d,row)&&row.acceptanceState==='partial'&&previous.previousTest)requireValue(qa,'acceptance_report','原 test 或 QA 资源依据已变化，不能继续。');
  let continuedTest=null;if(qa){continuedTest=this.priorTest(d,row,previous);const commands=this.w.business.regression(d,row);requireValue(continuedTest&&previous.generation===d.ownershipGeneration&&previous.planDigest===hash([d.acceptancePlans,previous.targets,commands])&&evidence.length>0&&evidence.length<commands.length&&evidence.every((e,n)=>{const art=this.db.get('artifact',e.artifactId),a=art&&this.db.get('attempt',art.attemptId);return e.index===n&&art?.valid&&art.deliveryId===d.id&&art.snapshotId===d.snapshotId&&a?.releaseId===row.id&&a.planDigest===previous.planDigest&&art.report?.passed&&art.report.environment==='qa'&&art.report.planDigest===a.planDigest&&art.report.runId===a.id+'-'+n;}),'acceptance_report','原 test 或 QA 部分回执不再匹配，不能继续。');}
  const attempt=this.db.atomic(()=>{requireValue(this.w.executionRow(d.id).revision===d.revision&&(!qa||this.partialQA(d)?.revision===row.revision),'stale_action','任务已变化。');const owners=this.db.reserveResources(row.id,row.owners.map(o=>o.resource_key));this.w.releases.change(row.id,{owners,acceptanceAttemptId:null,acceptanceState:null});this.w.executionUpdate(d.id,{stage:'release',state:'verified'});return this.begin(row.id,evidence,{deferSchedule:true,continuedTest,continuedFromAttemptId:qa?previous.id:null});});this.schedule(attempt);
 }
}
function writable(a,d){return a.active&&d.activeAttemptId===a.id&&d.snapshotId===a.snapshotId&&(d.executionMode!=='room/v1'||a.basis===roomBasis(d));}

export const acceptanceInstructionsFor=d=>acceptanceProtocol(d)==='e2e/v2'?'本次使用 e2e/v2 独立业务报告与 e2e-environment/v2 环境文件。环境 targets 每项为 {target:ReleaseTarget/v1,endpoint}；报告 versions.before/after 每项为 {target,commit,source,observedAt}，须实际观测。CLI --environment/--scenarios/--run-id/--report 不变；runner 不得提交 planDigest。场景、独立 expected/actual、fixtures、真实 HTTP/gRPC calls 及 dataPolicy=retain、effectsKnown 要求不变。以下旧身份示例仅适用于旧协议，本次必须使用上述中性目标身份。':'';
