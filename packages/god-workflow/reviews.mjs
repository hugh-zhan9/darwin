import { protocolFailure } from './finding-evidence.mjs';
import { methodReview, methodFields, assertMethodCurrent } from './methods.mjs';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {hash} from './store.mjs';
import {parseStageResult,stagePrompt} from './prompts.mjs';
import {roomBasis} from './room/protocol.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {workspaceSnapshot} from '../../src/workspace.mjs';

export function reviewSkill(config={},delivery) {
 if(delivery?.integrationSnapshot)return methodReview(delivery);
 const candidates=config.reviewSkillPath?[config.reviewSkillPath]:[join(config.skillRoot??join(homedir(),'.agents/skills'),'code-review/SKILL.md'),join(homedir(),'.codex/skills/code-review/SKILL.md')];
 const path=candidates.find(existsSync);requireValue(path,'review_skill_missing','未找到完整 code-review skill，请配置 workbench.reviewSkillPath。');
 const text=readFileSync(path,'utf8');requireValue(text.trim()&&Buffer.byteLength(text)<=256*1024,'review_skill_invalid','code-review skill 为空或超过可完整读取的大小。');
 return {path,text,digest:hash(text)};
}

// The parent is a durable coordinator. Only its preflight and children use Runs slots.
export class Reviews {
 constructor(w){this.w=w;this.db=w.db;}
 requestRoom(d,c) {
  const r=this.w.roomRunner;r.stages.assertChecks(d);
  requireValue(d.stage==='verify'&&!r.inputs.writeBarrier(d)&&!r.active(d.id).some(a=>a.purpose!=='coordinate')&&c.expectedIntegrationBasis===r.integrations.basis(d),'stage_incomplete','审查须使用当前冻结整合版本及已结束的实际检查。');
  const reviewer=d.teamSnapshot.members.find(m=>m.memberId===c.reviewerId);
  for(const a of this.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.purpose==='review'&&a.memberId===c.reviewerId&&a.basis===roomBasis(d)&&a.errorCode==='agent_unavailable'))requireValue(!a.active&&this.db.store.runRecord(a.runId)?.executionEnded&&r.repairs.identityRetryAllowed(d,a),'recovery_required','先明确继续并核实原配置审核员恢复，不能替换或自动重发。');
  requireValue(reviewer?.profile==='reviewer'&&!r.tasks(d.id).some(t=>t.memberId===reviewer.memberId&&['implementation','repair','test'].includes(t.kind)),'role_forbidden','必须由冻结审核成员独立审查，开发者不能自审。');
  const indices=c.repoIndices;requireValue(indices.length===d.repositories.length&&indices.every((n,i)=>n===i),'invalid_protocol','正式审查必须覆盖全部仓库。');
  const old=d.roomReviewRoundId&&this.db.get('artifact',d.roomReviewRoundId);const prior=this.w.artifacts(d.id).filter(x=>x.kind==='room_review_round'&&x.basis===roomBasis(d)&&x.state==='completed'&&x.verdict!=='pass'&&hash(x.snapshots)===hash(r.stages.snapshots(d)));requireValue(prior.length<3,'review_disagreement','同一整合版本的独立复核仍未收敛，请提交具体证据并由用户决定业务取舍。');requireValue(!old||old.state==='completed','review_busy','原审查尚未结束。');
  const skill=reviewSkill(this.w.config.workbench,d),prompts={};
  for(const repoIndex of indices)for(const axis of ['standards','spec']){
   const priorReports=this.w.artifacts(d.id).filter(x=>x.kind==='room_review'&&x.axis===axis&&x.repoIndex===repoIndex&&x.basis===roomBasis(d)).map(({id,reviewRoundId,codeSnapshot,verdict,text})=>({id,reviewRoundId,codeSnapshot,verdict,text}));
   const supplements=r.messages(d.id).filter(m=>m.senderKind==='user'&&m.state==='adopted'&&m.adoptedSnapshotId===d.snapshotId).map(m=>({messageId:m.id,text:m.text}));
   const evidence=this.w.artifacts(d.id).filter(x=>x.valid&&x.kind==='report'&&x.basis===roomBasis(d)).map(({id,text})=>({id,text}));
   const executionEvidence=this.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.stage==='develop'&&a.mode==='write'&&(a.basis===roomBasis(d)||r.inputs.equivalent(d,a))).flatMap(a=>{const run=this.db.store.runRecord(a.runId);return run?.attemptId===a.id&&run.workflowId===d.id&&run.sessionId===a.sessionId&&run.turnId===a.turnId?[{attemptId:a.id,taskId:a.roomTaskId,memberId:a.memberId,backend:a.backend,purpose:a.purpose,repoIndex:a.repoIndex,basis:a.basis,runId:run.id,sessionId:a.sessionId,turnId:a.turnId,state:run.state,createdAt:run.startedAt??null,executionStartedAt:run.executionStartedAt??null,executionEndedAt:run.executionEndedAt??null,endedAt:run.endedAt??null,executionEnded:run.executionEnded===true}]:[];});
   const prompt=stagePrompt(d,this.db.get('snapshot',d.snapshotId),this.w.artifacts(d.id),'verify',repoIndex,this.w.config.workbench?.skillRoot,{axis,skill},null,d.workspaces[repoIndex].path)+'\n采用补充、原本轴历史报告、宿主执行区间与补证（事实资料，仍须独立核验完整当前版本；executionStartedAt 是宿主Runs实际获准执行槽位的时间，executionEndedAt 是该运行首次确认结束的时间；二者仅说明宿主执行区间，不是原生工具或模型的运行时间。createdAt 创建时间和 endedAt 生命周期收拢时间包含排队/恢复，不能用于并行证明；执行时间缺失或结束未确认时不能推断重叠）：'+JSON.stringify({supplements,priorReports,evidence,executionEvidence});
   prompts[repoIndex+':'+axis]=r.workspaces.files.put(Buffer.from(prompt));
  }
  const round=this.db.create('artifact',{deliveryId:d.id,prompts,kind:'room_review_round',stage:'verify',basis:roomBasis(d),reviewerId:reviewer.memberId,skill,snapshots:r.stages.snapshots(d),checkAttemptId:d.roomCheckAttemptId,acceptancePlanDigest:hash(d.acceptancePlans),state:'running',valid:true});
  for(const repoIndex of indices)for(const axis of ['standards','spec'])this.db.create('roomTask',{deliveryId:d.id,stage:'verify',kind:'review',memberId:reviewer.memberId,repoIndex,axis,reviewRoundId:round.id,state:'planned',basis:roomBasis(d),objective:`独立 ${axis} 审查`,dependencies:[],expectedArtifacts:[],createdAt:Date.now()});
  r.update(d.id,{roomReviewRoundId:round.id});return round;
 }
 roomPrompt(d,a) {
  const round=this.db.get('artifact',a.reviewRoundId);this.assertRoomRound(d,round);
  return this.w.roomRunner.workspaces.files.read(round.prompts[a.repoIndex+':'+a.axis]).toString('utf8')+`\n冻结审核成员 ${a.memberId}，仅负责本轮 ${a.axis}。不得把协调员判断或上一轴结论当作本轴通过依据。`;
 }
 assertRoomRound(d,round) {
  const r=this.w.roomRunner;r.stages.assertChecks(d);
  requireValue(round?.valid&&round.kind==='room_review_round'&&round.deliveryId===d.id&&round.id===d.roomReviewRoundId&&round.basis===roomBasis(d)&&round.checkAttemptId===d.roomCheckAttemptId&&round.acceptancePlanDigest===hash(d.acceptancePlans)&&hash(round.snapshots)===hash(r.stages.snapshots(d))&&round.skill.digest===reviewSkill(this.w.config.workbench,d).digest,'snapshot_changed','审查轮次、完整材料或冻结检查已变化。');
 }
 completeRoom(d,a) {
  const r=this.w.roomRunner,round=this.db.get('artifact',a.reviewRoundId);this.assertRoomRound(d,round);
  requireValue(Buffer.byteLength(a.output)<=256*1024,'review_output_limit','单轴审查报告超过完整保存预算。');
  let result;try{result=parseStageResult(a.output);}catch(error){error.invalidReviewResult=true;throw error;}
  const task=this.db.get('roomTask',a.roomTaskId);
  requireValue(task?.activeAttemptId===a.id&&task.kind==='review'&&task.axis===a.axis&&task.reviewRoundId===round.id&&task.memberId===round.reviewerId&&a.mode==='inspect','role_forbidden','审核身份与本轴任务不符。');
  const artifact=this.db.create('artifact',{deliveryId:d.id,attemptId:a.id,memberId:a.memberId,roomTaskId:task.id,kind:'room_review',stage:'review-axis',repoIndex:a.repoIndex,axis:a.axis,reviewRoundId:round.id,basis:a.basis,snapshotId:d.snapshotId,codeSnapshot:round.snapshots[a.repoIndex].snapshotId,verdict:result.verdict,summary:result.summary,text:result.document,questions:result.questions,valid:true});
  if(this.w.findings.options(d) && r.acceptedEvidence(d,a))this.w.findings.review(d,a,artifact,result);
  this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{reviewResult:result,reviewArtifactId:artifact.id});
  this.db.update('roomTask',task.id,task.revision,{state:'accepted',activeAttemptId:null,resultArtifactIds:[artifact.id]});
  r.append(d,`${a.axis} 审查 ${result.verdict}：${result.summary}`,hash([a.id,'review']),a.memberId);
 }
 settleRoom(d) {
  const round=d.roomReviewRoundId&&this.db.get('artifact',d.roomReviewRoundId);if(!round||round.state!=='running')return;
  const tasks=this.w.roomRunner.tasks(d.id).filter(t=>t.reviewRoundId===round.id),attempts=tasks.map(t=>this.db.all('attempt').filter(a=>a.roomTaskId===t.id).at(-1));
  if(tasks.length!==d.repositories.length*2||attempts.some(a=>!a||a.active)||tasks.some(t=>!['accepted','failed','blocked'].includes(t.state)))return;
  const passed=attempts.every(a=>a.state==='completed'&&a.reviewResult?.verdict==='pass'&&!a.reviewResult.questions.length),findings=attempts.filter(a=>a.state==='completed'&&a.reviewResult&&(a.reviewResult.verdict!=='pass'||a.reviewResult.questions.length));
  this.db.update('artifact',round.id,round.revision,{state:'completed',verdict:passed?'pass':findings.length?'changes':'blocked',attemptIds:attempts.map(a=>a.id)});
  const r=this.w.roomRunner;
  if(!passed){for(const t of r.tasks(d.id).filter(t=>t.stage==='develop'&&t.state==='accepted'&&findings.some(a=>a.repoIndex===t.repoIndex)))this.db.update('roomTask',t.id,t.revision,{state:'blocked',reviewFailureId:round.id});}
  else for(const t of r.tasks(d.id).filter(t=>t.state==='blocked'&&t.reviewFailureId&&t.basis===roomBasis(d)))this.db.update('roomTask',t.id,t.revision,{state:'accepted',reviewFailureId:null});
  r.update(d.id,{roomNeedsCoordinate:true});r.append(d,'独立审核已收拢：'+round.id+' '+(passed?'pass':'changes'),hash([round.id,'settled']));
 }
 assertRoom(d) {
  const round=this.db.get('artifact',d.roomReviewRoundId);this.assertRoomRound(d,round);
  requireValue(round.state==='completed'&&round.verdict==='pass','review_missing','当前独立两轴尚未全部通过。');
  const tasks=this.w.roomRunner.tasks(d.id).filter(t=>t.reviewRoundId===round.id),attempts=round.attemptIds.map(id=>this.db.get('attempt',id)),sessions=new Set();
  requireValue(tasks.length===d.repositories.length*2&&attempts.length===tasks.length,'review_missing','审核范围不完整。');
  for(const repoIndex of d.repositories.keys())for(const axis of ['standards','spec']){
   const matches=attempts.filter(a=>a?.repoIndex===repoIndex&&a.axis===axis);requireValue(matches.length===1,'review_missing','审核轴缺失或重复。');const a=matches[0],task=tasks.find(t=>t.id===a.roomTaskId),artifact=this.db.get('artifact',a.reviewArtifactId),run=this.db.store.runRecord(a.runId),binding=this.w.roomRunner.sessions.get(a);
   requireValue(task?.state==='accepted'&&a.deliveryId===d.id&&a.reviewRoundId===round.id&&a.memberId===round.reviewerId&&a.basis===roomBasis(d)&&a.mode==='inspect'&&!a.active&&a.state==='completed'&&run?.executionEnded&&run.attemptId===a.id&&run.workflowId===d.id&&run.sessionId===a.sessionId&&run.turnId===a.turnId&&a.purpose==='review'&&d.teamSnapshot.members.some(member=>member.memberId===a.memberId&&member.profile==='reviewer'&&member.backend===a.backend&&member.model===a.model)&&binding?.session_id===a.sessionId&&artifact?.valid&&artifact.attemptId===a.id&&artifact.reviewRoundId===round.id&&artifact.verdict==='pass'&&a.reviewResult?.verdict==='pass'&&!a.reviewResult.questions.length&&!sessions.has(a.sessionId),'review_missing','缺少独立、已结束且归属准确的审核证据。');sessions.add(a.sessionId);
  }
  return attempts;
 }
 children(id){const latest=new Map();for(const a of this.db.all('attempt').filter(a=>a.parentAttemptId===id&&a.purpose!=='continuity-checks'))latest.set(a.axis,a);return [...latest.values()];}
 async start(a,cwd){
  const w=this.w,d=w.row(a.deliveryId),skill=reviewSkill(w.config.workbench,d);
  const children=this.db.atomic(()=>{
   requireValue(w.valid(a.id),'stale_action','审查准备已失效。');
   const parent=this.db.get('attempt',a.id);
   requireValue(!parent.reviewGroup,'stale_action','原审查组已创建。');
   this.db.update('attempt',a.id,parent.revision,{reviewGroup:true,cwd,state:'running',skill,materialDigest:d.materialDigest??null});
   return ['standards','spec'].map(axis=>{
    const child=this.db.create('attempt',{parentAttemptId:a.id,deliveryId:d.id,...methodFields(d,'verify'),stage:'verify',repoIndex:a.repoIndex,axis,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,codeSnapshot:parent.codeSnapshot,cwd,mode:'inspect',backend:d.reviewer,state:'queued',active:true,submitted:false,output:'',generation:d.ownershipGeneration});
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
 assertMaterials(d,parent,children=[]) {
  if(!d.integrationSnapshot)return;
  assertMethodCurrent(d,parent);
  requireValue(parent.skill?.digest===methodReview(d).digest,'integration_dependency_changed','审查材料已变化，未采用旧轮次结论。');
  for(const child of children){assertMethodCurrent(d,child);requireValue(child.methodId===parent.methodId&&child.methodDigest===parent.methodDigest,'integration_dependency_changed','审查材料归属已变化。');}
 }
 async complete(a,event){
  const d=this.w.row(a.deliveryId);let result,error,invalid=false,parsing=false;
  try{
   requireValue(event.status==='completed','review_interrupted',event.error?.message??'审查未完成。');
   requireValue(Buffer.byteLength(a.output)<=256*1024,'review_output_limit','单轴审查报告超过完整保存预算，请缩小报告；未截断或采用结论。');
   this.w.assertVerificationSet(d);this.assertMaterials(d,this.db.get('attempt',a.parentAttemptId),[a]);
   requireValue(workspaceSnapshot(a.cwd).id===a.codeSnapshot,'snapshot_changed','审查期间代码变化。');
   parsing=true;result=parseStageResult(a.output);parsing=false;
  }catch(e){invalid=parsing || protocolFailure(e.code);error=this.w.g.safeError(e);}
  this.db.atomic(()=>{
   const current=this.db.get('attempt',a.id);if(!current.active)return;
   const capture=this.w.findings.options(d) && this.w.valid(a.id);
   this.db.update('attempt',a.id,current.revision,{active:false,state:error?(event.status==='interrupted'?'interrupted':'failed'):'completed',result,error});
   const artifact=this.db.create('artifact',{deliveryId:a.deliveryId,attemptId:a.id,stage:'review-axis',axis:a.axis,repoIndex:a.repoIndex,snapshotId:a.snapshotId,codeSnapshot:a.codeSnapshot,summary:result?.summary??error,text:result?.document??a.output,verdict:result?.verdict??'blocked',valid:!error});
   if(capture){if(invalid)this.w.findings.record(d,a,{kind:'review',factId:artifact.id},'valid_result','invalid_result',[a.axis,a.codeSnapshot,hash(a.output)],{artifactId:artifact.id,notify:true});else this.w.findings.review(d,a,artifact,result);}
  },this.w.findings.options(d));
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
  let materialError;try{this.assertMaterials(d,parent,children);}catch(error){materialError=w.g.safeError(error);}
  const ok=!materialError&&children.length===2&&children.every(a=>a.result);
  const result={summary:ok?'代码规范与需求审查已完成':materialError??'审查证据不完整',document:children.map(a=>`## ${a.axis==='standards'?'Standards':'Spec'}\n\n${a.result?.document??a.error??'缺少结果'}`).join('\n\n'),questions:children.flatMap(a=>(a.result?.questions??[]).map((q,i)=>({...q,id:a.axis+'-'+i}))),verdict:materialError?'blocked':ok&&children.every(a=>a.result.verdict==='pass')?'pass':children.some(a=>a.result?.verdict==='changes')?'changes':'blocked'};
  this.db.update('attempt',id,parent.revision,{output:JSON.stringify(result)});
  await w.completeAttempt(this.db.get('attempt',id),{status:'completed'});
 }
 async pause(parent){
  for(const a of this.children(parent.id).filter(a=>a.active)){
   const continuation=this.w.continuity.pending(a);if(continuation){await this.w.continuity.pause(continuation.id);continue;}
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
   if(this.w.continuity.pending(a))continue;
   if(!a.active){if(!this.w.g.store.runRecord(a.runId)?.executionEnded){this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,a.state);}continue;}
   const unknown=a.submitted||a.state==='creating';
   this.db.update('attempt',a.id,a.revision,{active:unknown,state:unknown?'unknown':'cancelled'});
   if(!unknown){this.w.g.store.updateRun(a.runId,{executionEnded:true});this.w.g.runs.finish(a.runId,'cancelled');}
  }
  this.w.track(this.aggregate(parent.id));
 }
 async resume(d){
  const w=this.w,parent=this.db.get('attempt',d.reviewResumeId);requireValue(parent?.reviewGroup&&!parent.active,'stale_action','没有可恢复的原审查组。');
  let unchanged=true;try{w.assertVerificationSet(d);unchanged=reviewSkill(w.config.workbench,d).digest===parent.skill.digest;}catch{unchanged=false;}
  if(!unchanged){w.resetVerification(d.id);w.update(d.id,{reviewResumeId:null,state:'ready'});await w.schedule(d.id);return;}
  const children=this.db.atomic(()=>{
   requireValue(w.row(d.id).revision===d.revision,'stale_action','审查恢复依据已变化。');
   this.db.update('attempt',parent.id,parent.revision,{active:true,state:'running'});w.update(d.id,{activeAttemptId:parent.id,reviewResumeId:null,state:'running',stopRequested:false,projectTicket:d.projectTicket??w.g.store.collaborationTicket()});
   return this.children(parent.id).filter(a=>a.state!=='completed').map(old=>{
    requireValue(!old.active,'stale_action','原子审查尚未结束。');
    const child=this.db.create('attempt',{parentAttemptId:parent.id,deliveryId:d.id,...methodFields(d,'verify'),stage:'verify',repoIndex:parent.repoIndex,axis:old.axis,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,codeSnapshot:parent.codeSnapshot,cwd:parent.cwd,mode:'inspect',backend:d.reviewer,state:'queued',active:true,submitted:false,output:'',generation:d.ownershipGeneration});
    const run=w.g.runs.create({source:'workflow',workflowId:d.id,attemptId:child.id,project:d.project,backend:d.reviewer,access:'inspect',target:w.g.store.target(w.config.ownerOpenId)});return this.db.update('attempt',child.id,child.revision,{runId:run.id});
   });
  });this.scheduleChildren(children);await this.aggregate(parent.id);
 }
}
