import { randomUUID } from 'node:crypto';
import { readFileSync,writeFileSync,realpathSync,mkdirSync,lstatSync,renameSync,unlinkSync } from 'node:fs';
import { join,dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hash } from './store.mjs';
import { findingAcceptanceRef } from './finding-routing.mjs';
import { roomBasis } from './room/protocol.mjs';
import { createWorkspace,grantWorkspace,grantRoomWorkspace,git,within } from '../god-core/workspaces.mjs';
import { requireValue } from '../god-core/errors.mjs';
import { workspaceSnapshot,isSensitiveWorkspacePath } from '../../src/workspace.mjs';
import { prepareDeliveryExecution } from '../../src/delivery-evolution-executor.mjs';
import { attributionPolicyCurrent, prepareAttributionRepository, deliveryTargetGrant, attributionFileAllowed } from '../../src/delivery-evolution-policy.mjs';
import { releaseBinding } from './release-preparation.mjs';
import { remoteIdentity } from '../god-integrations/test-merge.mjs';
import { resourceKey,releaseTarget } from '../god-integrations/release-target.mjs';
import { runnerIdentity } from '../god-integrations/command-release.mjs';

const check=(v,message='缺陷的来源、授权或原验收依据已变化。')=>requireValue(v,'business_repair_blocked',message);
const inactive=new Set(['paused','pausing','unknown','completed','published','abandoned','cancelled']);
const request=f=>({sourceProject:f.claimSourceProject,targetId:f.targetId,type:'business',project:f.targetProject,repositoryDigest:f.repositoryDigest});
const targetFor=(config,f)=>config.deliveryEvolution?.targets?.find(t=>t.targetId===f.targetId&&t.sourceProject===f.claimSourceProject);
const rule=(t,f)=>t.separateFindings?.find(x=>x.acceptanceRef===f.acceptanceRef&&x.faultDigest===f.faultDigest);
const parser=(text,path)=>spawnSync(process.execPath,['--input-type='+ (path.endsWith('.cjs')?'commonjs':'module'),'--check','-'],{input:text,cwd:'/',env:{LC_ALL:'C'},timeout:3000,maxBuffer:65536});
export const businessRefs=d=>Object.keys(d.businessRepair??{});

// The source is a local fact owned by this workflow, never an external issue or a
// writable project binding. The finding claim and the child / original link share
// one SQLite writer. Git setup and the candidate are explicitly outside it.
export class BusinessFindings {
  constructor(w){this.w=w;this.db=w.db;this.store=w.g.store;this.config=w.config;this.repositories=new Map();}
  claim(f,source,proof){
    const {d,o,a}=source,ref=f.repairRef,target=targetFor(this.config,f),independent=f.owner==='independent_repair';
    if(!this.config.configPath || !target?.executor || !ref || !proof.path)return;
    const repoIndex=o.origin.repoIndex,scope=independent?rule(target,{...f,acceptanceRef:o.attribution.acceptanceRef}):null;
    if(independent&&(!scope||!proof.base))return;
    const commands=d.acceptancePlans?.[repoIndex]?.commands??[],original=commands.filter(c=>c.runner===proof.path&&c.runnerHash===f.observedVersion);
    const regression=independent?scope.scenarios??[{id:'syntax',requirement:'已定位的模块可以解析',expected:{valid:true}}]:original.flatMap(c=>c.scenarios);
    check(Array.isArray(regression)&&regression.length&&regression.length<=100&&new Set(regression.map(s=>s?.id)).size===regression.length&&regression.every(s=>typeof s?.id==='string'&&s.id&&Object.hasOwn(s,'expected')),'缺少明确的原回归断言。');
    const basis={...(independent?{base:proof.base}:{}),evidenceKey:o.eventKey,sourceSnapshot:d.snapshotId,sourceMaterial:d.materialDigest??null,sourceBindingRevision:d.sourceBindingRevision,authGeneration:d.authGeneration,acceptanceRef:o.attribution.acceptanceRef,sourceAttempt:a.id,observedCode:source.check.snapshotId,detailDigest:hash(source.check),repository:proof.root,path:proof.path,regression,originalRepoIndex:repoIndex,policyDigest:f.repairPolicyDigest,sourceGeneration:d.ownershipGeneration};
    if(!independent){
      if(inactive.has(d.state)||d.sourceChanged||!d.active||!original.length)return;
      const room=d.executionMode==='room/v1',prior=room?this.w.roomRunner.active(d.id).find(x=>{const t=this.db.get('roomTask',x.roomTaskId);return x.mode==='write'&&x.repoIndex===repoIndex&&t?.checkFailureId===a.id&&t.repairOfAttemptId&&t.activeAttemptId===x.id;}):this.db.get('attempt',d.activeAttemptId);
      if(prior?.active&&prior.mode==='write'&&prior.stage==='develop'&&prior.repoIndex===repoIndex&&prior.snapshotId===d.snapshotId&&prior.generation===d.ownershipGeneration){
        this.db.update('attempt',prior.id,prior.revision,{businessEvidence:{...prior.businessEvidence,[ref]:o.eventKey},minReader:4});
        if(room)this.w.roomRunner.append(d,'原修复已在执行，附加失败证据：'+o.eventKey,'finding:'+ref,'host',{repairRef:ref,failureAttemptId:a.id});return;
      }
      this.db.update('delivery',d.id,d.revision,{businessRepair:{...d.businessRepair,[ref]:basis}});
      if(room){this.w.roomRunner.repairs.linkFinding(this.w.roomRunner.row(d.id),f,basis);return;}
      if(!d.activeAttemptId&&['blocked','needs_decision'].includes(d.state)&&d.stage==='verify')return {id:d.id,ref};
      return;
    }
    const id=randomUUID(),sourceKey='delivery-finding:'+ref,snapshot=this.db.snapshot({id:sourceKey},{id:ref,type:'business-finding',title:'修复 '+proof.path,body:'独立修复已核实的语法故障；不包含父需求改动。',facts:[{id:o.eventKey,kind:'regression',text:JSON.stringify(regression)}],version:o.basisDigest});
    const owner=this.db.ownership.claim(sourceKey,'workflow',id),p=this.w.project(f.targetProject),selection=this.w.effectiveIntegrations(p);
    const child=this.db.create('delivery',{id,project:f.targetProject,sourceKey,sourceId:sourceKey,snapshotId:snapshot.id,repairRef:ref,businessRepair:{[ref]:basis},active:true,ownershipGeneration:owner.generation,
      ...(selection.integrationSnapshot?{integrationSnapshot:selection.integrationSnapshot,integrationDigest:selection.integrationDigest,releaseBinding:selection.releaseBinding,minReader:4}:{}),repositories:[proof.root],workspaces:[],branchName:'task/'+id.slice(0,12),
      title:snapshot.fact.title,workflowContractVersion:2,executionProtocol:'task/v1',executor:p.executor,analyst:p.analyst,reviewer:p.reviewer,repoIndex:0,stage:'design',state:'needs_decision',approvalReady:true,questions:[],decisions:[],activeAttemptId:null,
      verificationCommands:[[realpathSync(process.execPath),'--check',proof.path]],acceptancePlans:{0:{reason:'独立原故障断言',commands:[],regression,...(selection.integrationSnapshot?{runnerProtocol:selection.integrationSnapshot.flux.enabled?'e2e/v1':'e2e/v2'}:{})}},autoRelease:{enabled:false,status:'off'},notifyFeishu:false});
    this.db.create('artifact',{deliveryId:id,stage:'design',valid:true,snapshotId:snapshot.id,repoIndex:0,text:snapshot.fact.body+'\n'+JSON.stringify(regression),summary:child.title,verdict:'pass'});
    this.w.changed(id);return {id,ref,child:true};
  }
  repoCurrent(f,root){const t=targetFor(this.config,f),key=hash([f.targetProject,f.repositoryDigest,root]);if(!t)return false;
    if(!this.store.db.isTransaction){const bound=prepareAttributionRepository(this.config,t,root);if(!bound){this.repositories.delete(key);return false;}this.repositories.set(key,bound);}
    return this.repositories.get(key)?.()===true;
  }
  authority(d,ref){
    const b=d.businessRepair?.[ref],f=this.store.deliveryFindings.finding(ref.slice(7)),o=f&&this.store.deliveryFindings.observation(f.claimEventKey),a=b&&this.db.get('attempt',b.sourceAttempt),parent=f&&this.db.get('delivery',f.claimDeliveryId);
    check(b&&f?.repairRef===ref&&o?.eventKey===b.evidenceKey&&o.findingId===f.id&&o.attribution?.acceptanceRef===b.acceptanceRef&&parent?.project===f.claimSourceProject&&a?.deliveryId===parent.id&&a.snapshotId===b.sourceSnapshot&&a.findingCheck?.detailDigest===b.detailDigest);
    check(f.targetProject===d.project&&f.targetType==='business'&&(d.repairRef===ref?f.owner==='independent_repair'&&d.id!==parent.id&&d.sourceKey==='delivery-finding:'+ref:f.owner==='original_delivery'&&d.id===parent.id));
    check(this.config.configPath&&attributionPolicyCurrent(this.config,[d.project])&&this.repoCurrent(f,b.repository)&&deliveryTargetGrant(this.config,{...request(f),action:'repair'})?.policyDigest===b.policyDigest&&b.policyDigest===f.repairPolicyDigest);
    if(d.repairRef){const binding=this.store.sourceBinding(parent.sourceId);check(binding?.config.project===parent.project&&binding.bindingRevision===b.sourceBindingRevision&&binding.authGeneration===b.authGeneration);check(parent.snapshotId===b.sourceSnapshot&&(parent.materialDigest??null)===b.sourceMaterial&&parent.sourceBindingRevision===b.sourceBindingRevision&&parent.authGeneration===b.authGeneration&&!parent.sourceChanged);const ruling=rule(targetFor(this.config,f),{...f,acceptanceRef:b.acceptanceRef});check(ruling&&(!ruling.scenarios||hash(ruling.scenarios)===hash(b.regression)));const snap=this.db.get('snapshot',d.snapshotId),fact=snap?.fact;check(snap?.sourceId===d.sourceKey&&fact.id===ref&&fact.version===o.basisDigest&&snap.id===hash([snap.sourceId,ref,fact.type,hash({title:fact.title,body:fact.body,facts:fact.facts})])&&fact.facts[0].id===o.eventKey&&fact.facts[0].text===JSON.stringify(b.regression));}
    else check(d.snapshotId===b.sourceSnapshot&&(d.materialDigest??null)===b.sourceMaterial&&d.sourceBindingRevision===b.sourceBindingRevision&&d.authGeneration===b.authGeneration&&d.ownershipGeneration===b.sourceGeneration);
    return {b,f,target:targetFor(this.config,f)};
  }
  localSource(d){const {f}=this.authority(d,d.repairRef);this.w.guard(d);return {id:d.sourceKey,repairRef:f.repairRef};}
  // Worktree creation is not replayed following an interrupted initialization.
  workspace(id){const d=this.w.row(id),{b}=this.authority(d,d.repairRef);this.w.guard(d);check(b.base,'独立修复缺少已核实的原始提交。');const ws=createWorkspace(this.config,id,0,b.repository,d.branchName,b.base),baseline=workspaceSnapshot(ws.path),data=JSON.stringify(baseline);check(baseline.files.some(x=>x.path===b.path&&x.hash===this.store.deliveryFindings.finding(d.repairRef.slice(7)).observedVersion));const folder=join(this.config.stateDir,'workbench-evidence');mkdirSync(folder,{recursive:true,mode:0o700});const baselineFile=join(folder,id+'-0.baseline.json');writeFileSync(baselineFile,data,{mode:0o600,flag:'wx'});this.w.update(id,{workspaces:[{...ws,baselineId:baseline.id,baselineHash:hash(data),baselineFile}]});}
  after(link){if(!link)return;const work=link.child?Promise.resolve().then(()=>this.workspace(link.id)):this.start(link.id,link.ref);this.w.track(work.catch(error=>this.w.block(link.id,error)));}
  async start(id,ref){
    let d=this.w.row(id);await this.w.sourceCurrent(d);d=this.w.row(id);this.w.guard(d);const {f,b}=this.authority(d,ref);
    check(!inactive.has(d.state)&&!d.activeAttemptId&&!d.stopRequested&&!d.sourceChanged&&d.decisions.some(x=>x.snapshotId===d.snapshotId&&x.implementationAuthorized===true));
    const child=d.repairRef===ref,index=child?0:b.originalRepoIndex;
    check(child?d.stage==='develop'&&d.state==='ready':d.stage==='verify'&&['blocked','needs_decision'].includes(d.state)&&hash([d.snapshotId,d.materialDigest??null,d.decisions??null,d.acceptancePlans??null])===b.acceptanceRef);
    const ws=d.workspaces[index];check(ws?.root===b.repository&&workspaceSnapshot(ws.path).id===(child?ws.baselineId:b.observedCode),'已观察的代码基线已变化，未发起修复。');const cwd=grantWorkspace(this.config,id+'-'+index,ws.path);
    const reservation=this.db.atomic(()=>{
      const current=this.w.row(id);check(current.revision===d.revision&&!current.activeAttemptId);const past=this.store.runRecords().find(r=>r.businessCandidate&&r.repairRef===ref);if(past)return;
      const a=this.db.create('attempt',{deliveryId:id,repairRef:ref,stage:'develop',mode:'write',backend:'local',snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,repoIndex:index,generation:d.ownershipGeneration,state:'queued',active:true,cwd});
      const run=this.createRun(d,a,f,b,cwd);this.db.update('attempt',a.id,a.revision,{runId:run.id});this.w.update(id,{activeAttemptId:a.id,stage:'develop',state:'queued',error:null});return {run,a};
    });if(reservation)await this.execute(reservation.run);
  }
  createRun(d,a,f,b,cwd){return this.w.g.runs.create({source:'workflow',workflowId:d.id,attemptId:a.id,project:d.project,backend:'local',access:'write',protected:true,purpose:'delivery-repair',businessCandidate:true,repairRef:f.repairRef,cwd,workspacePaths:[cwd],...(d.executionMode?{executionMode:d.executionMode,memberId:a.memberId}:{}),deliveryExecution:{phase:'repair',findingRevision:f.revision,repositoryRoot:b.repository,files:[{path:b.path,sha256:f.observedVersion}]}});}
  live(run,f){try{const d=this.w.executionRow(run.workflowId),a=this.db.get('attempt',run.attemptId),{b}=this.authority(d,run.repairRef);this.w.guard(d);if(!a?.active||a.runId!==run.id||a.repairRef!==run.repairRef||a.cwd!==run.cwd||d.stopRequested||d.sourceChanged||inactive.has(d.state)||a.snapshotId!==d.snapshotId||a.generation!==d.ownershipGeneration||d.stage!=='develop')return false;
    if(d.executionMode==='room/v1'){const t=this.db.get('roomTask',a.roomTaskId);if(!t||t.activeAttemptId!==a.id||t.memberId!==a.memberId||a.basis!==roomBasis(d)||d.implementationApproval?.basis!==a.basis||this.w.roomRunner.inputs.writeBarrier(d))return false;grantRoomWorkspace(this.config,d.id,a.memberId,a.repoIndex,a.cwd);}
    else if(d.activeAttemptId!==a.id||!d.decisions.some(x=>x.implementationAuthorized===true&&x.snapshotId===d.snapshotId)||d.workspaces[a.repoIndex]?.path!==a.cwd)return false;
    if(!d.repairRef){this.w.sourceIdentity(d);if(hash([d.snapshotId,d.materialDigest??null,d.executionMode==='room/v1'?roomBasis(d):d.decisions??null,d.acceptancePlans??null])!==b.acceptanceRef)return false;}
    return d.repositories[a.repoIndex]===b.repository&&f.repairRef===run.repairRef;
  }catch{return false;}}
  async execute(run){
    const runs=this.w.g.runs,signal=new AbortController(),ref=run.repairRef;this.w.controllers.set(run.attemptId,signal);
    try{
      const host={config:this.config,store:this.store,currentTask:(r,f)=>this.live(r,f)};
      const work=prepareDeliveryExecution(host,run.id,{signal:signal.signal});
      const candidate=await runs.schedule(run,work).done;
      runs.confirmDeliveryResult(run.id,work,candidate);
      let d=this.w.executionRow(run.workflowId);await this.w.sourceCurrent(d);d=this.w.executionRow(d.id);const {b,f,target}=this.authority(d,ref);check(this.live(run,f));
      if(d.executionMode!=='room/v1'){const ws=d.workspaces[this.db.get('attempt',run.attemptId).repoIndex];check(workspaceSnapshot(ws.path).id===(d.repairRef?ws.baselineId:b.observedCode),'隔离执行期间本次代码基线已变化。');}
      const a=this.db.get('attempt',run.attemptId),cwd=run.cwd,change=candidate.changes[0];check(candidate.changes.length===1&&change.path===b.path&&typeof change.text==='string'&&parser(change.text,b.path).status===0,'候选未通过原始的独立语法断言。');
      check(attributionFileAllowed(this.config,target,b.repository,b.path,cwd));const path=join(cwd,b.path);check(realpathSync(path)===path&&lstatSync(path).isFile()&&hash(readFileSync(path,'utf8'))===f.observedVersion);
      // Atomic replacement never follows a changed leaf or writes a hardlink's sibling.
      const tmp=join(dirname(path),'.darwin-'+randomUUID());writeFileSync(tmp,change.text,{mode:lstatSync(path).mode&0o777,flag:'wx'});
      try{check(this.live(run,f)&&realpathSync(path)===path&&hash(readFileSync(path,'utf8'))===f.observedVersion);renameSync(tmp,path);}finally{try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
      const result=workspaceSnapshot(cwd),roomCandidate=d.executionMode==='room/v1'&&this.w.roomRunner.repairs.candidate(d,a);this.db.atomic(()=>{
        const current=this.w.executionRow(d.id);check(this.live(run,f));const accepted=this.db.create('artifact',{deliveryId:d.id,attemptId:a.id,repairRef:ref,stage:'develop',repoIndex:a.repoIndex,snapshotId:d.snapshotId,codeSnapshot:result.id,valid:true,kind:'business_fix',path:b.path,fileDigest:hash(change.text),regression:b.regression,verdict:'pass',summary:'原语法断言已核实，待独立审查。',text:'仅采用已认领文件的修复。'});
        if(roomCandidate)this.w.roomRunner.repairs.report(current,a,roomCandidate,accepted);
        else this.w.update(d.id,{stage:'verify',state:'ready',repoIndex:0,activeAttemptId:null,verificationSet:null,checkEvidence:{},error:null});
        this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{active:false,state:'completed',adoptedArtifactId:accepted.id});
      });this.w.track(this.w.schedule(d.id).catch(e=>this.w.block(d.id,e)));
    }catch(error){const r=this.store.runRecord(run.id);if(!r.endedAt)runs.finish(r.id,'unknown');this.closeAttempt(run,error);}finally{this.w.controllers.delete(run.attemptId);}
  }
  closeAttempt(run,error){const a=this.db.get('attempt',run.attemptId);if(!a?.active)return;const r=this.store.runRecord(run.id),unknown=r.state==='unknown'||!!r.repairHandoff&&!a.adoptedArtifactId;
    this.db.atomic(()=>{this.db.update('attempt',a.id,a.revision,{state:unknown?'unknown':'failed',active:unknown,error:this.w.g.safeError(error)});if(a.roomTaskId){const task=this.db.get('roomTask',a.roomTaskId);this.db.update('roomTask',task.id,task.revision,{state:unknown?'unknown':'blocked',activeAttemptId:unknown?a.id:null});}this.w.executionUpdate(a.deliveryId,{state:unknown?'unknown':'blocked',...(!a.roomTaskId&&{activeAttemptId:unknown?a.id:null}),error:this.w.g.safeError(error)});});
  }
  // Room staging is a separate writer from the isolated member. Preserve that
  // distinction after handoff and on every recovery of the original intent.
  roomWriter(d,a,candidate=null,pausedEpoch=null,observing=false){
    const scoped=businessRefs(d).some(ref=>d.businessRepair[ref].originalRepoIndex===a?.repoIndex);
    if(!scoped&&!a?.repairRef)return;
    const ref=a?.repairRef;check(ref&&d.businessRepair?.[ref]);const {b,f}=this.authority(d,ref),t=this.db.get('roomTask',a.roomTaskId),run=this.store.runRecord(a.runId);
    this.w.guard(d);this.w.sourceIdentity(d);
    const sameIntent=candidate&&pausedEpoch!==null&&a.roomEpoch===pausedEpoch&&d.roomEpoch===pausedEpoch+1;
    check((sameIntent&&observing||!d.stopRequested&&!['paused','pausing','unknown'].includes(d.state))&&!d.sourceChanged&&!d.roomChange&&!this.w.roomRunner.inputs.writeBarrier(d)&&d.stage==='develop'&&d.implementationApproval?.basis===roomBasis(d));
    check(findingAcceptanceRef(d)===b.acceptanceRef&&a.deliveryId===d.id&&a.generation===d.ownershipGeneration&&(sameIntent||a.roomEpoch===d.roomEpoch)&&a.basis===roomBasis(d)&&a.repoIndex===b.originalRepoIndex&&a.mode==='write'&&d.repositories[a.repoIndex]===b.repository);
    check(t?.deliveryId===d.id&&t.repairRef===ref&&t.memberId===a.memberId&&t.repoIndex===a.repoIndex&&t.checkFailureId===b.sourceAttempt&&run?.businessCandidate&&run.repairRef===ref&&run.workflowId===d.id&&run.attemptId===a.id);
    if(!candidate)check(a.active&&!a.submitted&&t.activeAttemptId===a.id&&hash(run.deliveryExecution.files)===hash([{path:b.path,sha256:f.observedVersion}]));
    else{check(!a.active&&t.state==='reported'&&t.activeCandidateId===candidate.id);this.roomCandidate(d,ref,candidate);}
    return b;
  }
  roomCandidate(d,ref,c){
    const b=d.businessRepair[ref],f=this.store.deliveryFindings.finding(ref.slice(7)),a=this.db.get('attempt',c?.attemptId),fix=a&&this.db.get('artifact',a.adoptedArtifactId),run=a&&this.store.runRecord(a.runId),change=c?.changes?.[0];
    check(c?.kind==='code_candidate'&&c.valid&&c.deliveryId===d.id&&c.repoIndex===b.originalRepoIndex&&c.basis===roomBasis(d)&&a?.repairRef===ref&&a.deliveryId===d.id&&c.memberId===a.memberId&&c.roomTaskId===a.roomTaskId&&a.state==='completed'&&run?.repairHandoff&&run.workflowId===d.id&&run.repairRef===ref&&run.attemptId===a.id);
    check(fix?.valid&&fix.kind==='business_fix'&&fix.deliveryId===d.id&&fix.repairRef===ref&&fix.path===b.path&&fix.attemptId===a.id&&fix.snapshotId===d.snapshotId&&hash(fix.regression)===hash(b.regression));
    const files=this.w.roomRunner.workspaces.files;check(files.load(c.baseSnapshot).id===b.observedCode&&files.load(c.resultSnapshot).id===fix.codeSnapshot&&c.changes.length===1&&change.path===b.path&&change.before?.hash===f.observedVersion&&change.after?.hash===fix.fileDigest&&change.before.mode===change.after.mode,'房间修复不匹配原文件、整合基线或已收取的候选。');return fix;
  }
  roomPlan(d,plans){
    const refs=businessRefs(d),versions=new Map(),receipts=new Map(),targets=new Map(),files=this.w.roomRunner.workspaces.files;
    // Attempts and completed coordinator intents outlive a task's mutable
    // activeCandidateId: the same developer task can own the next failed check.
    for(const i of this.db.all('roomIntegration').filter(i=>i.deliveryId===d.id&&i.kind==='candidates'&&i.state==='completed'&&i.basis===roomBasis(d))){
      for(const id of i.candidateIds){const c=this.db.get('artifact',id),a=c&&this.db.get('attempt',c.attemptId),ref=a?.repairRef;if(!refs.includes(ref))continue;
        const {b,f}=this.authority(d,ref),task=this.db.get('roomTask',c.roomTaskId),fix=this.roomCandidate(d,ref,c),n=i.targets.findIndex(t=>t.repoIndex===c.repoIndex),target=i.targets[n];
        check(!receipts.has(ref)&&task?.deliveryId===d.id&&task.state==='accepted'&&task.memberId===c.memberId&&i.generation===b.sourceGeneration&&target&&target.path===d.workspaces[c.repoIndex].path&&target.expectedHead===c.expectedHead&&target.beforeSnapshot===c.baseSnapshot,'缺少原协调员已采用的准确候选。');
        const key=i.id+':'+n,group=targets.get(key)??{target,result:i.resultSnapshots[n],changes:[]};group.changes.push(c.changes[0]);targets.set(key,group);
        const commands=plans[b.originalRepoIndex]?.commands.filter(cmd=>cmd.runner===b.path);check(commands?.length&&commands.every(cmd=>cmd.runnerHash===fix.fileDigest),'原验收入口必须是已采用的修复版本。');versions.set(ref,fix.fileDigest);receipts.set(ref,{b,f});
      }
    }
    check(receipts.size===refs.length,'缺少原协调员已采用的准确候选。');
    for(const index of new Set([...receipts.values()].map(({b})=>b.originalRepoIndex))){
      const groups=[...targets.values()].filter(g=>g.target.repoIndex===index);let cursor=d.workspaces[index].roomSnapshot;
      while(groups.length){const matches=groups.filter(g=>g.result===cursor);check(matches.length===1,'整合回执不能连接到当前完整快照。');const g=matches[0],actual=files.changes(files.load(g.target.beforeSnapshot),files.load(cursor));
        check(actual.length===g.changes.length&&actual.length===g.target.changes.length&&actual.every(c=>g.changes.some(x=>hash(x)===hash(c))&&g.target.changes.some(x=>hash(x)===hash(c))),'原协调采用范围之外的文件已变化。');cursor=g.target.beforeSnapshot;groups.splice(groups.indexOf(g),1);
      }
    }
    // Check the *whole* plan against each original failure's observed image.
    // Later failures may already have observed an earlier, proved replacement.
    for(const {b} of receipts.values()){const attempt=this.db.get('attempt',b.sourceAttempt),input=structuredClone(plans);
      check(attempt?.purpose==='checks'&&attempt.basis===roomBasis(d)&&attempt.generation===d.ownershipGeneration&&attempt.snapshots?.[b.originalRepoIndex]?.snapshotId===b.observedCode);
      for(const [ref,{b:other,f}] of receipts){const observed=attempt.snapshots[other.originalRepoIndex],ws=d.workspaces[other.originalRepoIndex];check(observed?.cwd===ws.path);const image=files.load(observed.roomSnapshot);check(image.id===observed.snapshotId);const old=image.files.find(x=>x.path===other.path);check(old?.kind==='file'&&[f.observedVersion,versions.get(ref)].includes(old.hash));for(const cmd of input[other.originalRepoIndex].commands.filter(c=>c.runner===other.path))cmd.runnerHash=old.hash;}
      check(findingAcceptanceRef({...d,acceptancePlans:input})===b.acceptanceRef,'房间原命令、场景、环境或来源依据已变化。');
    }return versions;
  }
  assertHostCheck(d,index,cwd,argv){
    // Run only the fixed host parser on a visible source file of the
    // authorized repository. The original check batch can witness another fault;
    // that never expands the isolated writer's one-file deliveryExecution scope.
    const ws=d.workspaces[index],path=argv[2];check(argv.length===3&&argv[0]===realpathSync(process.execPath)&&argv[1]==='--check'&&typeof path==='string'&&!path.startsWith('-')&&!isSensitiveWorkspacePath(path)&&/\.[cm]js$/.test(path)&&ws.path===cwd,'不能在宿主执行候选脚本。');
    const ref=businessRefs(d).find(ref=>d.businessRepair[ref].repository===ws.root);check(ref);
    const {b,target}=this.authority(d,ref);check((!d.repairRef||path===b.path)&&attributionFileAllowed(this.config,target,ws.root,path,cwd),'语法检查文件不属于本次授权仓库。');
  }
  assertAdoption(d){
    if(d.executionMode==='room/v1')this.roomPlan(d,d.acceptancePlans);
    for(const ref of businessRefs(d)){const {b}=this.authority(d,ref),adopt=this.w.artifacts(d.id).find(a=>a.kind==='business_fix'&&a.valid&&a.repairRef===ref),i=d.repositories.indexOf(b.repository),ws=d.workspaces[i];
      check(ws?.root===b.repository&&adopt&&adopt.snapshotId===d.snapshotId&&this.db.get('attempt',adopt.attemptId)?.adoptedArtifactId===adopt.id,'隔离候选交接或平台健康不等于采用及审查。');
      const file=join(ws.path,b.path);check(realpathSync(file)===file&&hash(readFileSync(file,'utf8'))===adopt.fileDigest);if(d.repairRef)check(workspaceSnapshot(ws.path).id===adopt.codeSnapshot,'独立修复包含未审查的额外修改。');}
  }
  inspectable(row){const d=this.w.executionRow(row.deliveryId);for(const s of row.steps){check(['test','qa'].includes(s.target.environment)&&typeof s.businessAuthority==='string'&&s.businessObservation===hash([businessRefs(d),this.publication(s,row.releaseBinding??null),s.businessAuthority]),'只能核实已绑定到原非生产环境的原操作。');}}
  inspectionStamp(d,step,binding){return hash([businessRefs(d),this.publication(step,binding),step.businessAuthority]);}
  regression(d,row,runnerInputs){
    this.w.releases.businessGuard(row,runnerInputs);check(row.steps.length===1,'受限断言需要唯一准确环境。');const step=row.steps[0],publication=this.publication(step,row.releaseBinding??null),commands=[];
    const required=this.w.acceptance.originalTestPlan(d,row),covered=new Set(),targets=new Set();
    const matches=(g,scenarios)=>g.bindingDigest===publication.bindingDigest&&g.environment===publication.environment&&g.assertionDigest===hash(scenarios);
    const trusted=(rules,scenarios,originals,ref)=>{
      check(rules.length===1,'缺少此环境、原断言和具体数据范围的唯一验证授权。');const g=rules[0],runners=this.w.integrationDefaults.releaseRunners.filter(r=>r.id===g.runnerId);
      check(runners.length===1&&runnerIdentity(runners[0],runnerInputs)===g.runnerDigest&&g.credentialUse==='none'&&g.dataPolicy==='retain'&&Array.isArray(g.fixtureIds)&&g.fixtureIds.length<=100&&g.fixtureIds.every(id=>typeof id==='string'&&id.length>0&&id.length<=128),'未绑定可信断言入口、凭据范围或具体数据。');
      const runner=runners[0];check(runner.command.length<=2&&runner.command.every(arg=>{const path=realpathSync(arg);return ![...Object.values(this.config.projects),this.config.stateDir].some(root=>within(realpathSync(root),path))}));
      check(typeof g.endpoint==='string'&&['http:','https:','grpc:','grpcs:'].includes(new URL(g.endpoint).protocol)&&(!step.target.endpoint||new URL(g.endpoint).href===new URL(step.target.endpoint).href));
      check(originals.every(c=>c.endpoints.some(endpoint=>new URL(endpoint).href===new URL(g.endpoint).href)),'原 test 命令的接口不属于这份具体授权。');
      commands.push({...(ref?{ref}:{}),...(originals.length?{originals:originals.map(c=>c.key)}:{}),runner,runnerDigest:g.runnerDigest,environment:g.environment,endpoint:g.endpoint,fixtureIds:g.fixtureIds,scenarios,credentialUse:g.credentialUse,repoIndex:step.repoIndex});
    };
    const room=d.executionMode==='room/v1'?this.roomPlan(d,d.acceptancePlans):null;
    for(const ref of businessRefs(d)){
      const {b,f,target}=this.authority(d,ref);targets.add(target);if(!d.repairRef&&!room)check(findingAcceptanceRef(d)===b.acceptanceRef,'原单已采用的验收依据发生变化。');
      // Only the original, observed runner and its exact scenario set can share
      // a finding's actual test report. QA and independent children have no such coverage.
      const originals=required.filter(c=>c.repoIndex===b.originalRepoIndex&&c.command.runner===b.path&&c.command.runnerHash===(room?.get(ref)??f.observedVersion));
      if(required.length)check(originals.length&&hash(originals.flatMap(c=>c.command.scenarios))===hash(b.regression),'原缺陷断言不再匹配已批准的命令。');
      trusted((target.regressions??[]).filter(g=>matches(g,b.regression)&&(g.commandDigest===undefined||originals.length===1&&g.commandDigest===originals[0].digest)),b.regression,originals,ref);for(const c of originals)covered.add(c.key);
    }
    for(const c of required.filter(c=>!covered.has(c.key))){const rules=[...targets].flatMap(t=>(t.regressions??[]).filter(g=>matches(g,c.command.scenarios)&&g.commandDigest===c.digest));trusted(rules,c.command.scenarios,[c]);}
    return commands;
  }
  publication(item,binding){const t=item.target;return {environment:t.environment,runnerId:t.provider==='command'?t.providerRef.runnerId:'flux',resourceDigest:hash(resourceKey(t)),bindingDigest:hash([binding??null,t,item.runnerDigest??null])};}
  committed(row){const d=this.w.executionRow(row.deliveryId);if(!d.businessRepair)return;const steps=row.steps;
    if(!steps.every(s=>['committed','pushed'].includes(s.state)&&s.commit))return;
    for(const ref of businessRefs(d)){const f=this.store.deliveryFindings.finding(ref.slice(7)),s=steps.find(s=>s.repository===d.businessRepair[ref].repository);if(s&&f.progress==='claimed')this.store.deliveryFindings.advance(f.id,f.revision,f.owner,{progress:'committed',version:s.commit,proofDigest:hash([row.id,s.repoIndex,s.commit,s.snapshotId])});}}
  deployed(row,index){const d=this.w.executionRow(row.deliveryId),s=row.steps[index];if(!s.receipt||!row.steps.every(step=>step.state==='verified'))return;
    for(const ref of businessRefs(d)){const f=this.store.deliveryFindings.finding(ref.slice(7));if(!['claimed','committed'].includes(f.progress))continue;this.store.deliveryFindings.advance(f.id,f.revision,f.owner,{progress:'deployed',version:s.commit,proofDigest:hash([row.id,s.operationId??null,s.receipt])});}}
  resolved(d,row,attempt){if(attempt.basisError||row.acceptanceAttemptId!==attempt.id)return;
    for(const e of this.w.acceptance.evidence(attempt)){const ref=attempt.commands[e.index]?.ref;if(!ref||!d.businessRepair[ref]||!e.report?.passed||e.report.planDigest!==attempt.planDigest)continue;
      const f=this.store.deliveryFindings.finding(ref.slice(7)),version=row.steps[0].commit;if(f.progress!=='deployed'||f.version!==version)continue;
      const proof={version,proofDigest:hash([row.id,attempt.id,attempt.planDigest,e.artifactId])};const verified=this.store.deliveryFindings.advance(f.id,f.revision,f.owner,{...proof,progress:'verified'});this.store.deliveryFindings.advance(f.id,verified.revision,f.owner,{...proof,progress:'resolved'});}}
  // TestMerge already validates its exact source/promotion refs at writeBoundary.
  // Here, independently tie those refs' remote to the actual publication grant.
  automaticTargets(d,targets,binding){if(!d.businessRepair)return;
    for(const target of targets){const item=this.boundTarget(d,target.repoIndex,target,binding);this.authorityForStep(d,item,binding);}
  }
  boundTarget(d,repoIndex,target,binding){
    if(target.provider==='command'){const runner=binding?.runners.find(r=>r.id===target.providerRef.runnerId);check(runner);return {repoIndex,target:releaseTarget(target),runner,runnerDigest:runnerIdentity(runner)};}
    return {repoIndex,target:target.provider?releaseTarget(target):target};
  }
  gitScope(d,steps,push){if(!d.businessRepair)return;
    this.assertAdoption(d);const refs=businessRefs(d);const scope=steps.map(s=>{
      const ws=d.workspaces[s.repoIndex],branch=d.branchName??`${d.executionProtocol==='task/v1'?'task':'god-delivery'}/${d.id.slice(0,12)}-${s.repoIndex}`;
      check(ws.path===s.cwd&&ws.root===s.repository&&s.branch===branch&&/^(?:task|god-delivery)\/[a-f0-9-]+$/.test(branch)&&workspaceSnapshot(ws.path).id===s.snapshotId);
      if(!push)return [s.repository,s.snapshotId,branch];
      const binding=d.integrationSnapshot?releaseBinding(this.w.releases,d).binding:null,targets=[];
      for(const t of binding?.targets??[]){let target;if(binding.providerId==='command'){if(realpathSync(join(this.config.projects[d.project],t.repoPath))!==ws.root)continue;target=releaseTarget({provider:'command',targetId:t.id,environment:t.environment,gitRemote:t.gitRemote,resource:t.resource,endpoint:t.endpoint,providerRef:{runnerId:t.runnerId,targetName:t.targetName}});}else target=t.target;
        if(!target?.gitRemote||remoteIdentity(target.gitRemote)!==remoteIdentity(s.remote))continue;
        const item=this.boundTarget(d,s.repoIndex,target,binding);try{targets.push(this.authorityForStep(d,item,binding));}catch(error){if(error.code!=='business_repair_blocked')throw error;}
      }check(targets.length===1&&s.remote===git(ws.path,['remote','get-url','origin']),'缺少此次提交的已授权远端与唯一准确发布目标。');return [s.repository,s.snapshotId,'refs/heads/'+branch,s.remote,targets[0]];
    });return hash([refs,push,scope]);
  }
  authorityForStep(d,item,binding,runnerInputs){
    if(!d.businessRepair)return;
    const t=item.target,provider=t.provider??'flux',env=t.environment;check(['test','qa'].includes(env)&&(!t.providerRef?.environment||t.providerRef.environment===env)&&(!t.provider||provider===binding?.providerId),'业务修复只允许明确授权的准确 test / qa 目标。');
    const runnerId=provider==='command'?t.providerRef.runnerId:'flux';
    const publication=this.publication(item,binding);
    const grants=businessRefs(d).map(ref=>{const {f,b}=this.authority(d,ref);check(d.repositories[item.repoIndex]===b.repository && (!item.repository||item.repository===b.repository));if(item.runner)check(item.runner.id===runnerId&&runnerIdentity(item.runner,runnerInputs)===item.runnerDigest);const grant=deliveryTargetGrant(this.config,{...request(f),action:'publish',publication});check(grant,'缺少此环境、入口、仓库和资源的精确发布授权。');return [ref,grant.policyDigest];});
    return hash([publication,grants]);
  }
}
