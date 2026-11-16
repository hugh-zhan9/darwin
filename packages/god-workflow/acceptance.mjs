import { targetDigest } from '../god-integrations/release-target.mjs';
import {readFileSync,writeFileSync,mkdirSync,lstatSync,realpathSync,existsSync} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {hash} from './store.mjs';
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
 requireValue(report?.schema==='god-e2e/v1'&&report.runId===context.runId&&report.planDigest===context.planDigest&&report.environment==='test'&&report.dataPolicy==='retain'&&report.mode==='execute'&&report.effectsKnown===true,'acceptance_report','缺少匹配本次运行的真实执行报告，或写入效果仍未核实。');
 for(const point of ['before','after']){
  const rows=report.versions?.[point];requireValue(Array.isArray(rows)&&rows.length===context.targets.length&&new Set(rows.map(targetKey)).size===rows.length,'acceptance_versions','缺少验证前后的服务版本观测。');
  for(const target of context.targets)requireValue(rows.some(row=>targetKey(row)===targetKey(target)&&typeof row.source==='string'&&row.source.trim()&&Number.isFinite(row.observedAt)),'acceptance_versions','实际服务版本与发布版本不一致，或缺少版本观测来源。');
 }
 requireValue(Array.isArray(report.scenarios)&&report.scenarios.length===context.scenarios.length&&new Set(report.scenarios.map(s=>s.id)).size===report.scenarios.length,'acceptance_report','报告缺少必要场景或含有重复场景。');
 const scenarios=context.scenarios.map(expected=>{
  const actual=report.scenarios.find(s=>s.id===expected.id);
  requireValue(actual&&Object.hasOwn(actual,'actual')&&Array.isArray(actual.fixtures)&&actual.fixtures.every(x=>typeof x==='string'&&x)&&Array.isArray(actual.calls)&&actual.calls.length>0,'acceptance_report','缺少实际业务结果、数据标识或接口调用。');
  for(const call of actual.calls){
   requireValue(['http','grpc'].includes(call.protocol)&&typeof call.endpoint==='string'&&call.endpoint.trim()&&typeof call.method==='string'&&call.method.trim()&&Number.isFinite(call.observedAt)&&Object.hasOwn(call,'response'),'acceptance_report','接口调用证据不完整。');
   const endpoints=context.runnerProtocol==='e2e/v2'?context.targets:context.endpoints;
   if(endpoints)requireValue(endpoints.some(t=>{const allowed=new URL(t.endpoint),actual=new URL(call.endpoint);return allowed.protocol===actual.protocol&&allowed.host===actual.host;}),'acceptance_environment','接口调用不属于冻结的 test 服务地址。');
  }
  return {...actual,expected:expected.expected,passed:isDeepStrictEqual(actual.actual,expected.expected)};
 });return {...report,scenarios,passed:scenarios.every(s=>s.passed)};
}

export class Acceptance {
 constructor(w){this.w=w;this.db=w.db;this.controllers=new Map();}
 valid(a){const d=this.w.executionRow(a.deliveryId);return a.active&&a.backend==='local'&&a.stage==='acceptance'&&d.activeAttemptId===a.id&&a.snapshotId===d.snapshotId&&a.basis===roomBasis(d)&&a.generation===d.ownershipGeneration&&this.db.ownership.valid(d.sourceKey,'workflow',d.id,a.generation)&&!d.sourceChanged&&!d.stopRequested&&!this.w.roomRunner.inputs.writeBarrier(d)&&!this.w.closed&&!this.w.g.stopped;}
 close(){for(const controller of this.controllers.values())controller.abort();}
 evidence(a){return (a.evidence??[]).map(e=>({...e,report:this.db.get('artifact',e.artifactId)?.report}));}
 assertCompleted(d){
  const row=d.acceptanceReleaseId&&this.w.releases.row(d.acceptanceReleaseId),a=row&&this.db.get('attempt',row.acceptanceAttemptId);
  requireValue(d.state==='completed'&&row?.acceptanceState==='passed'&&a?.passed&&a.snapshotId===d.snapshotId&&(a.materialDigest??null)===(d.materialDigest??null)&&a.planDigest===hash([d.acceptancePlans,a.targets])&&(d.executionMode!=='room/v1'||a.basis===roomBasis(d)),'acceptance_report','缺少当前需求、计划与发布版本的业务验收证据。');
 }
 readyPlans(d){
  const plans=d.acceptancePlans??{};if(d.integrationSnapshot)requireValue(Object.values(plans).every(p=>p.runnerProtocol===acceptanceProtocol(d)),'acceptance_plan','验收协议与冻结provider不一致。');
  requireValue(d.workspaces.every((_,i)=>plans[i]),'acceptance_plan','缺少经代码审查的业务验收计划。');
  const commands=d.workspaces.flatMap((_,i)=>plans[i].commands.map(command=>({repoIndex:i,...command,...(plans[i].runnerProtocol?{runnerProtocol:plans[i].runnerProtocol}:{})})));
  requireValue(commands.length>0,'acceptance_plan','尚无可执行的业务验收场景，不能将空计划视为通过。');return commands;
 }
 applies(d,row){return d.workflowContractVersion===2&&row.steps.some(s=>releaseEnvironment(s.target.environment)==='test');}
 begin(releaseId,priorEvidence=[],{deferSchedule=false}={}){
  const w=this.w,row=w.releases.row(releaseId),d=w.executionRow(row.deliveryId);
  requireValue(row.steps.every(s=>s.state==='verified'),'release_pending','所需服务尚未全部部署完成。');
  if(row.acceptanceAttemptId)return;
  if(row.testPipeline&&(d.state==='paused'||d.stopRequested||w.closed)){w.autoRelease.patch(d.id,{status:'needs_inspection',error:'test 已发布，任务暂停，尚未启动新的真实业务验证。'});return;}
  if(row.testPipeline){w.autoRelease.guard(d);this.readyPlans(d);}
  const attempt=this.db.atomic(()=>{
   const current=w.executionRow(d.id);w.guard(current);requireValue(!current.activeAttemptId&&(!this.w.roomRunner.owns(current.id)||!this.w.roomRunner.active(current.id).length)&&(current.stage==='release'||current.stage==='acceptance'&&current.state==='completed')&&!current.sourceChanged,'stale_action','交付尚不能进入业务验证。');
   const a=this.db.create('attempt',{...(d.executionMode==='room/v1'?{executionMode:'room/v1',basis:roomBasis(d)}:{}),deliveryId:d.id,stage:'acceptance',releaseId,repoIndex:0,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,mode:'inspect',backend:'local',state:'queued',active:true,submitted:false,generation:d.ownershipGeneration,evidence:priorEvidence});
   const run=w.g.runs.create({source:'workflow',workflowId:d.id,attemptId:a.id,project:d.project,backend:'local',access:'write',protected:true,target:w.g.store.target(w.config.ownerOpenId),purpose:'business-acceptance'});
   const saved=this.db.update('attempt',a.id,a.revision,{runId:run.id});
   w.releases.change(row.id,{state:'accepting',acceptanceAttemptId:a.id});
   w.executionUpdate(d.id,{stage:'acceptance',state:'queued',activeAttemptId:a.id,acceptanceReleaseId:row.id,projectTicket:d.projectTicket??w.g.store.collaborationTicket(),summary:'test 已部署，等待真实业务验证；测试数据保留。',...(row.testPipeline?{autoRelease:{...d.autoRelease,status:'accepting',error:null}}:{})});return saved;
  });
  if(!deferSchedule)this.schedule(attempt);return attempt;
 }
 schedule(a){
  try{const job=this.w.g.runs.schedule(this.w.g.store.runRecord(a.runId),()=>this.execute(a.id),()=>this.w.valid(a.id));this.w.track(job.done.catch(e=>this.fail(a.id,e)));}catch(e){this.w.track(this.fail(a.id,e));}
 }
 async guard(a,{observe=false}={}){
  const w=this.w,d=w.executionRow(a.deliveryId),row=w.releases.row(a.releaseId);
  requireValue((w.valid(a.id)||observe&&a.active&&d.activeAttemptId===a.id&&d.snapshotId===a.snapshotId&&!d.sourceChanged&&!w.closed)&&row.acceptanceAttemptId===a.id&&row.snapshotId===a.snapshotId&&(row.materialDigest??null)===(a.materialDigest??null),'stale_action','业务验证依据已变化。');
  await w.sourceCurrent(d);w.releases.assertCode(d,undefined,true);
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
  return {d:current,row:release};
 }
 async execute(id){
  const w=this.w;let a=this.db.get('attempt',id);const {d,row}=await this.guard(a),commands=this.readyPlans(d);
  const testSteps=row.steps.filter(s=>releaseEnvironment(s.target.environment)==='test');
  const requiredRepos=[...new Set(commands.map(c=>c.repoIndex))];requireValue(requiredRepos.every(i=>testSteps.some(s=>s.repoIndex===i)),'acceptance_environment','验收脚本涉及的仓库尚未部署到本次 test 目标。');
  const targets=testSteps.map(s=>({...((d.integrationSnapshot&&d.integrationSnapshot.flux.enabled)?s.target.providerRef:s.target),commit:s.commit,repoIndex:s.repoIndex}));
  const planDigest=hash([d.acceptancePlans,targets]),folder=join(w.config.stateDir,'workbench-evidence',id);mkdirSync(folder,{recursive:true,mode:0o700});
  requireValue(this.evidence(a).every(e=>e.report?.planDigest===planDigest&&e.report.passed),'acceptance_report','原已完成场景与当前计划不一致。');
  a=this.db.update('attempt',id,a.revision,{state:'running',planDigest,targets,commands,folder});w.executionUpdate(d.id,{state:'running'});
  const controller=new AbortController();this.controllers.set(id,controller);
  try{
   for(let i=0;i<commands.length;i++){
    if(this.evidence(a).some(e=>e.index===i&&e.report.passed))continue;
    await this.guard(this.db.get('attempt',id));const c=commands[i],cwd=d.workspaces[c.repoIndex].path;
    requireValue(hash(readFileSync(file(cwd,c.runner),'utf8'))===c.runnerHash&&hash(readFileSync(file(cwd,c.environmentFile),'utf8'))===c.environmentHash,'snapshot_changed','已审查的验收文件发生变化。');
    const environment=jsonFile(file(cwd,c.environmentFile)),endpoints=environmentTargets(environment,targets,c.runnerProtocol);
    const context={...(c.runnerProtocol?{runnerProtocol:c.runnerProtocol}:{}),schema:'god-e2e-context/v1',runId:id+'-'+i,planDigest,environment:'test',dataPolicy:'retain',targets,endpoints,scenarios:c.scenarios,environmentFile:file(cwd,c.environmentFile),reportPath:join(folder,i+'.report.json')},contextPath=join(folder,i+'.context.json');
    let runnerArgs;
    if(['e2e/v1','e2e/v2'].includes(c.runnerProtocol)){
     const scenariosPath=join(folder,i+'.scenarios.json');
     writeFileSync(scenariosPath,JSON.stringify(c.scenarios),{mode:0o600,flag:'wx'});
     runnerArgs=['--environment',context.environmentFile,'--scenarios',scenariosPath,'--run-id',context.runId,'--report',context.reportPath];
    }else{
     writeFileSync(contextPath,JSON.stringify(context),{mode:0o600,flag:'wx'});
     runnerArgs=['--god-context',contextPath];
    }
    const argv=[...(c.interpreter?[c.interpreter]:[]),file(cwd,c.runner),...c.args,...runnerArgs];
    this.patch(id,{commandIndex:i,context,submitted:true,commandEnded:false,commandPid:null});
    let result;
    try{result=await w.command(argv,{cwd,timeoutMs:c.timeoutMs,signal:controller.signal,maxBytes:65536,onSpawn:pid=>this.patch(id,{commandPid:pid})});this.patch(id,{commandEnded:true,commandResult:result});}
    catch(error){
     if(!error.uncertain)this.patch(id,{commandEnded:true,commandResult:error.evidence??null});
     if(!error.uncertain&&existsSync(context.reportPath)){
      const evidence=validateReport(jsonFile(context.reportPath),context);this.saveEvidence(id,{...evidence,passed:false,commandFailed:true});await this.finish(id,false);return;
     }throw error;
    }
    requireValue(result.code===0,'acceptance_failed','业务验收命令未通过。');
    const evidence=validateReport(jsonFile(context.reportPath),context);this.saveEvidence(id,evidence);
    if(!evidence.passed){await this.finish(id,false);return;}
   }
   await this.finish(id,true);
  }catch(error){await this.fail(id,error);}finally{this.controllers.delete(id);}
 }
 patch(id,patch){const a=this.db.get('attempt',id);return this.db.update('attempt',id,a.revision,patch);}
 saveEvidence(id,evidence){
  this.db.atomic(()=>{const a=this.db.get('attempt',id),artifact=this.db.create('artifact',{deliveryId:a.deliveryId,attemptId:id,stage:'acceptance-command',snapshotId:a.snapshotId,valid:true,report:redact(evidence),text:`场景结果：${evidence.passed?'通过':'未通过'}；运行 ${evidence.runId}；数据保留。`});this.patch(id,{evidence:[...(a.evidence??[]).filter(e=>e.index!==a.commandIndex),{index:a.commandIndex,artifactId:artifact.id}]});});
 }
 async finish(id,passed,{partial=false}={}){
  let a=this.db.get('attempt',id),basisError;
  try{await this.guard(a,{observe:true});}catch(error){basisError=this.w.g.safeError(error);}
  const d=this.w.executionRow(a.deliveryId),row=this.w.releases.row(a.releaseId);
  requireValue(!passed||a.evidence?.length===a.commands.length&&this.evidence(a).every(e=>e.report?.passed),'acceptance_report','必要验收场景尚未全部通过。');
  this.db.atomic(()=>{
   a=this.db.get('attempt',id);requireValue(writable(a,this.w.executionRow(d.id)),'stale_action','原验收已变化。');
   this.patch(id,{state:'completed',active:false,passed,partial,basisError});
   this.db.create('artifact',{deliveryId:d.id,attemptId:id,stage:'acceptance',snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,valid:true,verdict:passed?'pass':'changes',summary:passed?'test 真实业务验证通过':'test 业务断言未通过',text:JSON.stringify({environment:'test',dataPolicy:'retain',targets:a.targets,evidence:a.evidence},null,2)});
   for(const owner of row.owners)this.db.ownership.release(owner.resource_key,'release',row.id,owner.generation);
   this.w.releases.change(row.id,{state:'verified',acceptanceState:partial?'partial':passed?'passed':'failed',verifiedAt:Date.now()});
   this.w.executionUpdate(d.id,{stage:'acceptance',state:basisError?'blocked':partial?'paused':passed?'completed':row.testPipeline?'blocked':'needs_decision',activeAttemptId:null,projectTicket:null,stopRequested:false,error:basisError??(row.testPipeline&&!passed&&!partial?'test 业务断言未通过；请查看真实预期与实际结果。部署和测试数据已保留，未自动重试。':null),summary:basisError?'原接口结果已保存；需求或版本依据变化，处理后再采纳结论。':partial?'原命令结果已核实，可明确继续剩余场景；不会重跑已完成场景。':passed?'test 业务验证通过；测试数据已保留。':'test 业务断言失败；部署、证据和测试数据已保留。',...(row.automatic?{autoRelease:{...d.autoRelease,status:row.testPipeline?(passed&&!partial&&!basisError?'completed':'needs_inspection'):'published',error:row.testPipeline?(basisError??(passed&&!partial?null:'真实业务验证未通过或尚未完整完成，部署和测试数据已保留。')):null}}:{})});
  });this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,'completed');
 }
 async fail(id,error){
  const a=this.db.get('attempt',id);if(!a?.active)return;
  const unknown=a.submitted===true,pipeline=this.w.executionRow(a.deliveryId).autoRelease?.mode==='test_pipeline';
  this.db.atomic(()=>{
   this.patch(id,{state:unknown?'unknown':'failed',active:unknown,error:this.w.g.safeError(error)});
   this.w.executionUpdate(a.deliveryId,{state:unknown?'unknown':this.w.executionRow(a.deliveryId).stopRequested?'paused':'blocked',activeAttemptId:unknown?id:null,stopRequested:unknown?this.w.executionRow(a.deliveryId).stopRequested:false,projectTicket:unknown?this.w.executionRow(a.deliveryId).projectTicket:null,error:this.w.g.safeError(error),summary:unknown?'接口效果需要核实；原数据保留，不会自动重跑。':'业务验证尚未开始，请补齐执行条件。',...(pipeline?{autoRelease:{...this.w.executionRow(a.deliveryId).autoRelease,status:'needs_inspection',error:this.w.g.safeError(error)}}:{})});
   if(!unknown){const row=this.w.releases.row(a.releaseId);for(const owner of row.owners)this.db.ownership.release(owner.resource_key,'release',row.id,owner.generation);this.w.releases.change(row.id,{state:'verified',acceptanceState:'blocked'});}
  });
  // An ended local process frees its slot, but unknown external effects keep the release resources.
  if(a.commandEnded||!unknown)this.w.g.store.updateRun(a.runId,{executionEnded:true});
  this.w.g.runs.finish(a.runId,unknown&&!a.commandEnded?'unknown':'failed');
 }
 async inspect(a){
  requireValue(!this.controllers.has(a.id),'acceptance_running','原业务验证仍在执行。');
  if(a.commandPid&&!a.commandEnded)requireValue(!this.w.releases.groupAlive(a.commandPid),'command_unknown','原验收进程组仍在运行。');
  requireValue(a.context&&existsSync(a.context.reportPath),'acceptance_unknown','没有原运行的完整报告，不能重放造数或接口调用。');
  const evidence=validateReport(jsonFile(a.context.reportPath),a.context);
  requireValue(!evidence.passed||a.commandResult?.code===0,'acceptance_unknown','缺少原命令成功退出的回执，不能仅凭报告判定通过。');
  this.patch(a.id,{commandEnded:true});this.saveEvidence(a.id,evidence);
  // Inspection observes only. Remaining writers need an explicit continuation.
  if(evidence.passed&&this.db.get('attempt',a.id).evidence.length<a.commands.length){await this.finish(a.id,false,{partial:true});return this.w.view(a.deliveryId);}
  await this.finish(a.id,evidence.passed);return this.w.view(a.deliveryId);
 }
 recover(a){this.w.track(this.fail(a.id,new Error('业务验证中断，先核实原报告与接口效果。')));}
 async retry(d){
  const row=this.w.releases.row(d.acceptanceReleaseId);requireValue(!d.activeAttemptId&&['blocked','partial','passed'].includes(row.acceptanceState),'acceptance_unknown','只有已核实的验收可以继续；失败场景请先按需求修复。');
  await this.w.sourceCurrent(d);this.w.releases.assertCode(d,undefined,true);this.readyPlans(d);
  if(row.testPipeline){await this.w.autoRelease.test.writeGate(d,{allowAcceptance:true,allowStopped:true});for(const step of row.steps)await this.w.autoRelease.test.assertPromotion(d,step,{observe:true});}
  if(row.acceptanceState==='passed'){this.assertCompleted({...d,state:'completed'});this.w.executionUpdate(d.id,{state:'completed',error:null,summary:'test 业务验证通过；已核实当前采用依据。'});return;}
  const previous=this.db.get('attempt',row.acceptanceAttemptId),evidence=row.acceptanceState==='partial'?previous.evidence:[];
  const attempt=this.db.atomic(()=>{requireValue(this.w.executionRow(d.id).revision===d.revision,'stale_action','任务已变化。');const owners=this.db.reserveResources(row.id,row.owners.map(o=>o.resource_key));this.w.releases.change(row.id,{owners,acceptanceAttemptId:null,acceptanceState:null});this.w.executionUpdate(d.id,{stage:'release',state:'verified'});return this.begin(row.id,evidence,{deferSchedule:true});});this.schedule(attempt);
 }
}
function writable(a,d){return a.active&&d.activeAttemptId===a.id&&d.snapshotId===a.snapshotId&&(d.executionMode!=='room/v1'||a.basis===roomBasis(d));}

export const acceptanceInstructionsFor=d=>acceptanceProtocol(d)==='e2e/v2'?'本次使用 e2e/v2 独立业务报告与 e2e-environment/v2 环境文件。环境 targets 每项为 {target:ReleaseTarget/v1,endpoint}；报告 versions.before/after 每项为 {target,commit,source,observedAt}，须实际观测。CLI --environment/--scenarios/--run-id/--report 不变；runner 不得提交 planDigest。场景、独立 expected/actual、fixtures、真实 HTTP/gRPC calls 及 dataPolicy=retain、effectsKnown 要求不变。以下旧身份示例仅适用于旧协议，本次必须使用上述中性目标身份。':'';
