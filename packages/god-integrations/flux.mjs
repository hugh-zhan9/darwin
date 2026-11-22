import { accessSync, constants, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { sourceCli } from '../../src/sources/cli.mjs';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { git } from '../god-core/workspaces.mjs';
export class FluxReleases {
  constructor({ bin=process.env.FLUX_BIN, env=process.env, cli=sourceCli }={}) {Object.assign(this,{bin,env,cli});this.controller=new AbortController();}
  close(){this.controller.abort();}
  executable(){if(this.bin){requireValue(isAbsolute(this.bin),'flux_missing','Flux 路径须为绝对路径。');accessSync(this.bin,constants.X_OK);return this.bin;}for(const dir of (this.env.PATH??'').split(delimiter).filter(isAbsolute)){try{const p=realpathSync(join(dir,'flux'));accessSync(p,constants.X_OK);return p;}catch{}}throw new WorkbenchError('flux_missing','本机尚未找到 Flux，请在项目连接中检查安装。',503);}
  async call(args,cwd,timeoutMs=60000,options={}){const env=Object.fromEntries(Object.entries(this.env).filter(([k])=>['HOME','PATH','TMPDIR','LANG','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY'].includes(k)||k.startsWith('FLUX_')));return this.cli(this.executable(),args,{cwd,env,signal:this.controller.signal,timeoutMs,maxBytes:2*1024*1024,onSpawn:options.onSpawn});}
  async targets(cwd){const rows=await this.call(['service','list','--repo',cwd,'--json','--no-input'],cwd);requireValue(Array.isArray(rows),'invalid_target','发布目标列表响应无效。',502);return rows.map(r=>({environment:r.environment,job:r.job_name,serviceName:r.service_name}));}
  async inspectTarget(environment,job,cwd){const base=new URL(this.env.FLUX_API_BASE??'https://console.nexita.net/deploy-api/');const row=await this.call(['service','inspect','--repo',cwd,'--environment',environment,'--job',job,'--json','--no-input'],cwd);requireValue(row&&row.job_name===job&&typeof row.app_key==='string'&&typeof row.environment==='string','invalid_target','发布目标身份未确认。');return{host:base.host,tenant:row.app_key,environment:row.environment,job:row.job_name,serviceId:row.service_id};}
  async testTarget(environment,job,cwd){
    const base=new URL(this.env.FLUX_API_BASE??'https://console.nexita.net/deploy-api/');
    const row=await this.call(['service','inspect','--repo',cwd,'--environment',environment,'--job',job,'--json','--no-input'],cwd,60000);
    requireValue(row&&row.job_name===job&&row.environment===environment&&['app_key','service_id','git_remote'].every(k=>typeof row[k]==='string'&&row[k]),'invalid_target','平台未返回完整 test 服务与 Git 身份。');
    return {host:base.host,tenant:row.app_key,environment:row.environment,job:row.job_name,serviceId:row.service_id,serviceName:row.service_name,gitRemote:row.git_remote};
  }
  async target(environment,cwd){
    const base=new URL(this.env.FLUX_API_BASE??'https://console.nexita.net/deploy-api/');
    requireValue(environment.host===base.host,'target_mismatch','配置的发布平台与 Flux 当前平台不一致。');
    const result=await this.call(['service','inspect','--repo',cwd,'--environment',environment.environment,'--job',environment.job,'--json','--no-input'],cwd);
    requireValue(result&&result.job_name===environment.job&&typeof result.environment==='string'&&result.service_id&&result.app_key===environment.tenant,'invalid_target','发布平台未返回准确目标身份。',502);
    return {host:base.host,tenant:result.app_key,environment:result.environment,job:result.job_name,serviceId:result.service_id,serviceName:result.service_name,gitRemote:result.git_remote};
  }
  identity(result,step){
    requireValue(result&&result.job_name===step.target.job&&result.environment===step.target.environment&&typeof result.commit==='string'&&git(step.cwd,['rev-parse',result.commit+'^{commit}'])===step.commit,'release_identity','平台回执与授权目标或提交不一致。');
  }
  async deploy(step,options={}){
    if(step.businessAuthority||options.beforeSubmit)requireValue(options.beforeSubmit?.()===true,'permission_denied','本次发布授权已失效，未发送。');
    const result=await this.call(['deploy','--repo',step.cwd,'--environment',step.target.environment,'--job',step.target.job,'--branch',step.branch,'--commit',step.commit,'--change-content',step.changeContent,'--yes','--auto-continue','--no-input','--json'],step.cwd,1800000,options);
    this.identity(result,step);
    if(result.status==='approval_required') {requireValue(result.approval?.request?.requestId,'release_identity','审批回执缺少原申请 ID。');return {state:'approval_required',requestId:result.approval.request.requestId,approval:result.approval,receipt:result};}
    if(result.status==='done')return {state:'deployed',receipt:result};
    return {state:'unknown',receipt:result,reason:'平台没有返回可确认的完成状态。'};
  }
  async inspect(step){
    if(!step.requestId)return {state:'unknown',reason:'发布请求未返回原申请 ID；当前 Flux 不提供按 Darwin 动作 ID 查询，不能用最新任务冒充本次结果。请保留占用并核对平台原记录。'};
    const result=await this.call(['deploy','status','--repo',step.cwd,'--environment',step.target.environment,'--job',step.target.job,'--request',step.requestId,'--json','--no-input'],step.cwd);
    this.identity(result,step);requireValue(result.approval?.request?.requestId===step.requestId,'release_identity','审批申请 ID 已变化。');
    return {state:'approval_required',requestId:step.requestId,approval:result.approval,receipt:result};
  }
  async executeApproved(step,options={}){
    const before=await this.inspect(step);requireValue(before.approval?.canExecute===true&&!before.approval.request.consumedTaskId,'approval_pending','平台尚未允许执行，或申请已经消耗。');
    if(step.businessAuthority||options.beforeSubmit)requireValue(options.beforeSubmit?.()===true,'permission_denied','本次执行授权已失效，保留原审批。');
    const result=await this.call(['deploy','execute','--repo',step.cwd,'--environment',step.target.environment,'--job',step.target.job,'--request',step.requestId,'--yes','--auto-continue','--json','--no-input'],step.cwd,1800000,options);
    this.identity(result,step);return result.status==='done'?{state:'deployed',requestId:step.requestId,receipt:result}:{state:'unknown',requestId:step.requestId,receipt:result};
  }
}

// New deliveries retain neutral identities while the installed CLI stays unchanged.
export class NeutralFluxReleases extends FluxReleases {
 async target(step){const t=await super.target(step.target.providerRef,step.cwd);const {fluxTarget,targetDigest}=await import('./release-target.mjs');const actual=fluxTarget({...t,endpoint:step.target.endpoint},step.target.targetId);requireValue(targetDigest(actual)===targetDigest(step.target),'release_identity','Flux 目标身份已变化。',502);return actual;}
 deploy(step,options){return super.deploy({...step,target:step.target.providerRef},options);}
 inspect(step){return super.inspect({...step,target:step.target.providerRef});}
 executeApproved(step,options){const base=new FluxReleases({bin:this.bin,env:this.env,cli:this.cli});base.controller=this.controller;return base.executeApproved({...step,target:step.target.providerRef},options);}
}
