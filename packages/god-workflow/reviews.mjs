import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {hash} from './store.mjs';
import {parseStageResult} from './prompts.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {workspaceSnapshot} from '../../src/workspace.mjs';

export function reviewSkill(config={}) {
 const candidates=config.reviewSkillPath?[config.reviewSkillPath]:[join(config.skillRoot??join(homedir(),'.agents/skills'),'code-review/SKILL.md'),join(homedir(),'.codex/skills/code-review/SKILL.md')];
 const path=candidates.find(existsSync);requireValue(path,'review_skill_missing','未找到完整 code-review skill，请配置 workbench.reviewSkillPath。');
 const text=readFileSync(path,'utf8');requireValue(text.trim()&&Buffer.byteLength(text)<=256*1024,'review_skill_invalid','code-review skill 为空或超过可完整读取的大小。');
 return {path,text,digest:hash(text)};
}

// The parent is a durable coordinator. Only its preflight and children use Runs slots.
export class Reviews {
 constructor(w){this.w=w;this.db=w.db;}
 children(id){const latest=new Map();for(const a of this.db.all('attempt').filter(a=>a.parentAttemptId===id))latest.set(a.axis,a);return [...latest.values()];}
 async start(a,cwd){
  const w=this.w,d=w.row(a.deliveryId),skill=reviewSkill(w.config.workbench);
  const children=this.db.atomic(()=>{
   requireValue(w.valid(a.id),'stale_action','审查准备已失效。');
   const parent=this.db.get('attempt',a.id);
   requireValue(!parent.reviewGroup,'stale_action','原审查组已创建。');
   this.db.update('attempt',a.id,parent.revision,{reviewGroup:true,cwd,state:'running',skill,materialDigest:d.materialDigest??null});
   return ['standards','spec'].map(axis=>{
    const child=this.db.create('attempt',{parentAttemptId:a.id,deliveryId:d.id,stage:'verify',repoIndex:a.repoIndex,axis,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,codeSnapshot:parent.codeSnapshot,cwd,mode:'inspect',backend:d.reviewer,state:'queued',active:true,submitted:false,output:'',generation:d.ownershipGeneration});
    const run=w.g.runs.create({source:'workflow',workflowId:d.id,attemptId:child.id,project:d.project,backend:d.reviewer,access:'inspect',target:w.g.store.target(w.config.ownerOpenId)});
    return this.db.update('attempt',child.id,child.revision,{runId:run.id});
   });
  });
  w.g.store.updateRun(a.runId,{executionEnded:true});w.g.runs.finish(a.runId,'completed');
  w.update(d.id,{state:'running',summary:'正在独立审查代码规范与需求符合度。'});
  this.scheduleChildren(children);
 }
 scheduleChildren(children){
  const w=this.w;
  for(const child of children){
   try{const run=w.g.store.runRecord(child.runId),job=w.g.runs.schedule(run,()=>w.launch(child.id),()=>w.valid(child.id));w.track(job.done.catch(e=>this.fail(child.id,e)));}
   catch(e){w.track(this.fail(child.id,e));}
  }
 }
 async fail(id,error){
  const a=this.db.get('attempt',id);if(!a?.active)return;
  const unknown=a.submitted||a.state==='creating'&&!a.sessionId||error.uncertain===true;
  this.db.update('attempt',id,a.revision,{state:unknown?'unknown':error.status==='cancelled'?'cancelled':'failed',active:unknown,error:this.w.g.safeError(error)});
  if(!unknown)this.w.g.store.updateRun(a.runId,{executionEnded:true});
  this.w.g.runs.finish(a.runId,unknown?'unknown':'failed');
  this.w.syncQuestions(a.deliveryId);
  await this.aggregate(a.parentAttemptId);
 }
 async complete(a,event){
  let result,error;
  try{
   requireValue(event.status==='completed','review_interrupted',event.error?.message??'审查未完成。');
   requireValue(Buffer.byteLength(a.output)<=256*1024,'review_output_limit','单轴审查报告超过完整保存预算，请缩小报告；未截断或采用结论。');
   const d=this.w.row(a.deliveryId);this.w.assertVerificationSet(d);
   requireValue(workspaceSnapshot(a.cwd).id===a.codeSnapshot,'snapshot_changed','审查期间代码变化。');
   result=parseStageResult(a.output);
  }catch(e){error=this.w.g.safeError(e);}
  this.db.atomic(()=>{
   const current=this.db.get('attempt',a.id);if(!current.active)return;
   this.db.update('attempt',a.id,current.revision,{active:false,state:error?(event.status==='interrupted'?'interrupted':'failed'):'completed',result,error});
   this.db.create('artifact',{deliveryId:a.deliveryId,attemptId:a.id,stage:'review-axis',axis:a.axis,repoIndex:a.repoIndex,snapshotId:a.snapshotId,codeSnapshot:a.codeSnapshot,summary:result?.summary??error,text:result?.document??a.output,verdict:result?.verdict??'blocked',valid:!error});
  });
  this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,error?'failed':'completed');
  this.w.g.forget(a.sessionId,a.turnId);this.w.g.store.finishTurn(a.sessionId,a.turnId);
  await this.aggregate(a.parentAttemptId);
 }
 async aggregate(id){
  const parent=this.db.get('attempt',id);if(!parent?.active)return;
  const children=this.children(id),w=this.w,d=w.row(parent.deliveryId);
  if(children.some(a=>a.active)){
   w.update(d.id,{state:children.some(a=>a.state==='unknown')?'unknown':d.nativeQuestion?'waiting':'running'});return;
  }
  if(d.stopRequested||children.some(a=>['interrupted','cancelled'].includes(a.state))){
   this.db.atomic(()=>{this.db.update('attempt',id,parent.revision,{state:'interrupted',active:false});w.update(d.id,{state:'paused',activeAttemptId:null,reviewResumeId:id,stopRequested:false,projectTicket:null,nativeQuestion:null});});return;
  }
  const ok=children.length===2&&children.every(a=>a.result);
  const result={summary:ok?'代码规范与需求审查已完成':'审查证据不完整',document:children.map(a=>`## ${a.axis==='standards'?'Standards':'Spec'}\n\n${a.result?.document??a.error??'缺少结果'}`).join('\n\n'),questions:children.flatMap(a=>(a.result?.questions??[]).map((q,i)=>({...q,id:a.axis+'-'+i}))),verdict:ok&&children.every(a=>a.result.verdict==='pass')?'pass':children.some(a=>a.result?.verdict==='changes')?'changes':'blocked'};
  this.db.update('attempt',id,parent.revision,{output:JSON.stringify(result)});
  await w.completeAttempt(this.db.get('attempt',id),{status:'completed'});
 }
 async pause(parent){
  for(const a of this.children(parent.id).filter(a=>a.active)){
   const run=this.w.g.store.runRecord(a.runId);
   if(run?.state==='queued')this.w.g.runs.cancel(a.runId);
   else if(a.sessionId&&a.turnId)await this.w.g.agents.get(a.backend).interrupt(a.sessionId,a.turnId);
  }
  await this.aggregate(parent.id);
 }
 async inspect(parent){
  for(const a of this.children(parent.id).filter(a=>a.active))await this.w.inspectAttempt(a);
  await this.aggregate(parent.id);return this.w.view(parent.deliveryId);
 }
 recover(parent){
  this.w.g.store.updateRun(parent.runId,{executionEnded:true});this.w.g.runs.finish(parent.runId,'completed');
  for(const a of this.children(parent.id)){
   if(!a.active){if(!this.w.g.store.runRecord(a.runId)?.executionEnded){this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,a.state);}continue;}
   const unknown=a.submitted||a.state==='creating';
   this.db.update('attempt',a.id,a.revision,{active:unknown,state:unknown?'unknown':'cancelled'});
   if(!unknown){this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,'cancelled');}
  }
  this.w.track(this.aggregate(parent.id));
 }
 async resume(d){
  const w=this.w,parent=this.db.get('attempt',d.reviewResumeId);requireValue(parent?.reviewGroup&&!parent.active,'stale_action','没有可恢复的原审查组。');
  let unchanged=true;try{w.assertVerificationSet(d);unchanged=reviewSkill(w.config.workbench).digest===parent.skill.digest;}catch{unchanged=false;}
  if(!unchanged){w.resetVerification(d.id);w.update(d.id,{reviewResumeId:null,state:'ready'});await w.schedule(d.id);return;}
  const children=this.db.atomic(()=>{
   requireValue(w.row(d.id).revision===d.revision,'stale_action','审查恢复依据已变化。');
   this.db.update('attempt',parent.id,parent.revision,{active:true,state:'running'});w.update(d.id,{activeAttemptId:parent.id,reviewResumeId:null,state:'running',stopRequested:false,projectTicket:d.projectTicket??w.g.store.collaborationTicket()});
   return this.children(parent.id).filter(a=>a.state!=='completed').map(old=>{
    requireValue(!old.active,'stale_action','原子审查尚未结束。');
    const child=this.db.create('attempt',{parentAttemptId:parent.id,deliveryId:d.id,stage:'verify',repoIndex:parent.repoIndex,axis:old.axis,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,codeSnapshot:parent.codeSnapshot,cwd:parent.cwd,mode:'inspect',backend:d.reviewer,state:'queued',active:true,submitted:false,output:'',generation:d.ownershipGeneration});
    const run=w.g.runs.create({source:'workflow',workflowId:d.id,attemptId:child.id,project:d.project,backend:d.reviewer,access:'inspect',target:w.g.store.target(w.config.ownerOpenId)});return this.db.update('attempt',child.id,child.revision,{runId:run.id});
   });
  });this.scheduleChildren(children);await this.aggregate(parent.id);
 }
}
