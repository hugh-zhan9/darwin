import {fileIdentity as runnerFileIdentity,stableFileIdentity} from '../god-core/file-identity.mjs';
import { safeError } from '../../src/diagnostics.mjs';
import { mkdtempSync,writeFileSync,lstatSync,openSync,readSync,fstatSync,closeSync,rmSync,constants,realpathSync,accessSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,isAbsolute } from 'node:path';
import { randomUUID,createHash } from 'node:crypto';
import { runCommand } from '../god-core/commands.mjs';
import { integrationHash as hash } from '../god-core/integrations.mjs';
import { WorkbenchError,requireValue } from '../god-core/errors.mjs';
import { targetDigest,releaseTarget } from './release-target.mjs';
const runnerPaths=runner=>[runner.command[0],...(/^(?:node|nodejs|python(?:[0-9.]+)?|ruby|bash|sh|zsh|perl)$/.test(runner.command[0].split('/').at(-1))?[runner.command[1]]:[])];
// A host-local witness for one submission. Re-checking it cannot read contents,
// add paths, or accept a digest/callback supplied in a persisted release row.
class RunnerInputs {
 #files=new Map();
 constructor(runners){for(const runner of runners)for(const path of runnerPaths(runner))if(!this.#files.has(path))this.#files.set(path,stableFileIdentity(path));}
 static identity(inputs,path){
  const file=inputs.#files.get(path);requireValue(file&&realpathSync(path)===file.resolved,'integration_dependency_changed','原入口或脚本路径已变化。');
  const stat=lstatSync(file.resolved,{bigint:true});requireValue(Object.entries(file.stat).every(([key,value])=>String(stat[key])===value),'integration_dependency_changed','已核实的入口或脚本文件已变化。');
  return [file.path,file.resolved,file.sha256];
 }
}
export const prepareRunnerInputs=runners=>new RunnerInputs(runners);
export function runnerIdentity(runner,inputs){
 try{
  accessSync(runner.command[0],constants.X_OK);
  return hash({runner,files:runnerPaths(runner).map(inputs===undefined?runnerFileIdentity:path=>RunnerInputs.identity(inputs,path))});
 }catch(e){if(e instanceof WorkbenchError)throw e;throw new WorkbenchError('integration_dependency_missing','原发布入口或脚本不可访问。',503);}
}

export class CommandReleases {
 constructor({command=runCommand}={}){this.command=command;this.controller=new AbortController();}
 close(){this.controller.abort();}
 async call(action,step,{onSpawn,beforeSubmit}={}){
  try{requireValue(runnerIdentity(step.runner)===step.runnerDigest,'integration_dependency_changed','原发布入口或脚本已变化，未执行。');}catch(error){throw Object.assign(error,{submitted:false});}
  const dir=mkdtempSync(join(tmpdir(),'darwin-release-')),reportPath=join(dir,'report.json'),requestPath=join(dir,'request.json');let spawned=false;
  const request={schema:'darwin-release-request/v1',action,operationId:step.operationId??randomUUID(),requestId:step.requestId??null,target:releaseTarget(step.target),commit:action==='inspect-target'?null:step.commit,branch:step.branch??null,changeContent:step.changeContent??'',reportPath};
  try{
   writeFileSync(requestPath,JSON.stringify(request),{mode:0o600,flag:'wx'});
   if(['deploy','execute-approved'].includes(action) && (step.businessAuthority || beforeSubmit))requireValue(beforeSubmit?.()===true,'permission_denied','本次发布授权已失效，未发送。');
   await this.command([...step.runner.command,'--request',requestPath],{cwd:step.cwd,interpolate:false,timeoutMs:step.runner.timeoutMs,signal:this.controller.signal,onSpawn:pid=>{spawned=true;onSpawn?.(pid);}});
   let report;try{const st=lstatSync(reportPath);requireValue(st.isFile()&&!st.isSymbolicLink()&&st.size<=1048576,'release_report_invalid','发布报告文件无效。',502);const fd=openSync(reportPath,constants.O_RDONLY|constants.O_NOFOLLOW);try{const actual=fstatSync(fd);requireValue(actual.isFile()&&actual.size<=1048576&&actual.ino===st.ino,'release_report_invalid','发布报告文件已变化。',502);const bytes=Buffer.alloc(1048577);const count=readSync(fd,bytes,0,bytes.length,0);requireValue(count<=1048576,'release_report_invalid','发布报告超过限制。',502);report=JSON.parse(bytes.subarray(0,count).toString('utf8'));}finally{closeSync(fd);}}catch{throw new WorkbenchError('release_report_invalid','发布报告缺失、损坏或超过限制。',502);}
   requireValue(report?.schema==='darwin-release-report/v1'&&report.action===action&&report.operationId===request.operationId&&targetDigest(report.target)===targetDigest(request.target)&&Number.isFinite(report.observedAt)&&report.observedAt>0&&typeof report.source==='string'&&report.source&&typeof report.effectsKnown==='boolean','release_identity','发布报告与原操作身份不一致。',502);
   if(action==='inspect-target'){requireValue(report.state==='target'&&report.effectsKnown&&report.gitRemote===request.target.gitRemote,'release_identity','目标核实报告无效。',502);return request.target;}
   requireValue(report.commit===request.commit&&['running','approval_required','deployed','failed','unknown'].includes(report.state)&&(request.requestId===null||report.requestId===request.requestId)&&(report.requestId===null||typeof report.requestId==='string'&&report.requestId),'release_identity','发布版本、申请或状态不一致。',502);
   if(report.state==='deployed')requireValue(report.effectsKnown&&Array.isArray(report.versions)&&report.versions.length>0&&report.versions.every(v=>v.commit===request.commit&&typeof v.source==='string'&&v.source&&Number.isFinite(v.observedAt)&&v.observedAt>0),'release_identity','缺少实际部署版本证据。',502);
   const receipt={schema:report.schema,action,operationId:request.operationId,target:request.target,commit:report.commit,requestId:report.requestId,state:report.state,effectsKnown:report.effectsKnown,observedAt:report.observedAt,source:safeError(report.source),versions:report.versions?.map(v=>({commit:v.commit,source:safeError(v.source),observedAt:v.observedAt}))};
   if(!report.effectsKnown)return {state:'unknown',requestId:report.requestId,receipt,effectsKnown:false};
   if(report.state==='approval_required'){
    requireValue(typeof report.requestId==='string'&&typeof report.canExecute==='boolean','release_identity','审批报告缺原申请。',502);
    if(!step.runner.supportsApproval)return {state:'unknown',requestId:report.requestId,receipt,error:'发布入口不支持原审批执行。'};
    return {state:'approval_required',requestId:report.requestId,approval:{canExecute:report.canExecute},receipt};
   }
   const state=!report.effectsKnown?'unknown':report.state==='failed'&&report.submitted!==false?'unknown':report.state;
   return {state,requestId:report.requestId,receipt,effectsKnown:report.effectsKnown,submitted:report.submitted===false?false:true};
  }catch(e){if(action!=='inspect-target'&&spawned)return {state:'unknown',requestId:step.requestId??null,error:'原发布结果无法确认，保留原操作等待核实。'};throw e;}finally{rmSync(dir,{recursive:true,force:true});}
 }
 target(step){return this.call('inspect-target',step);}
 deploy(step,options){return this.call('deploy',step,options);}
 inspect(step){return this.call('inspect-operation',step);}
 async executeApproved(step,options){requireValue(step.runner.supportsApproval&&step.requestId,'approval_pending','原审批入口不可用。');const before=await this.inspect(step);requireValue(before.state==='approval_required'&&before.receipt?.effectsKnown===true&&before.approval?.canExecute,'approval_pending','原申请尚不可执行。');return this.call('execute-approved',step,options);}
}
