import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reviewResult } from './collaborations.mjs';
import { deliveryTargetGrant, attributionFileText, deliveryRepositoryDigest, attributionPolicyCurrent } from './delivery-evolution-policy.mjs';
import { prepareDeliveryExecution, recheckToolDeployments } from './delivery-evolution-executor.mjs';
import { repairCancellationReason, repairFailed } from './runs.mjs';
import { stableFileIdentity } from '../packages/god-core/file-identity.mjs';
import { fingerprint, relativeFile, within } from './evolution-policy.mjs';
import { DeliveryToolRepository } from './evolution-repository.mjs';
import { evolutionBuilds, evolutionWorkspaces } from './evolution-release.mjs';
import { isSensitiveWorkspacePath } from './workspace.mjs';
import { findingAcceptanceRef } from '../packages/god-workflow/finding-routing.mjs';

export function toolPublicationSource(routing,key) {
  const s=routing?.source(key);
  if(!routing?.accepted(s))return null;
  const {d,o,a,artifact,check}=s;
  const i=o.origin.repoIndex;
  return fingerprint([o.eventKey,o.attribution,o.basisDigest,findingAcceptanceRef(d),d.sourceId,d.sourceKey,d.sourceBindingRevision,
    d.authGeneration,d.ownershipGeneration,d.roomEpoch,d.workspaces?.[i],a?.id,a?.revision,artifact?.id,artifact?.revision,check]);
}

const need=(v,message='工具修复依据、授权或版本已变化。')=>{if(!v)throw Error(message);};
const stageFailure=(message='工具修复结果不符合阶段要求。')=>Object.assign(Error(message),{toolBlockReason:'tool_stage_failed'});
const needStageResult=(v,message)=>{if(!v)throw stageFailure(message);};
const options={deliveryFindings:true}, idOf=ref=>'tool-'+ref;
const descriptor=({path,sha256})=>({path,sha256});
const kind=f=>['darwin','skill','plugin'].includes(f?.targetType);
const runStages=['repair','verify','review','clean_verify','build'];
const same=(a,b)=>fingerprint(a)===fingerprint(b);
const byteDigest=(dir,file,executable=false)=>{
  const path=join(dir,file),s=lstatSync(path);need(realpathSync(path)===path && s.isFile() && s.nlink===1 && s.size<=1024*1024);const id=stableFileIdentity(path);need(id.resolved===path && Number(id.stat.size)<=1024*1024 && (!executable || (Number(id.stat.mode)&0o111)));return id.sha256;
};
function artifactBytes(path,size,sha256){
  need(realpathSync(path)===path);
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd,{bigint:true});need(s.isFile() && s.nlink===1n && s.size===BigInt(size));
    const bytes=Buffer.alloc(size);need(readSync(fd,bytes,0,size,0)===size);
    const now=lstatSync(path,{bigint:true});
    need(realpathSync(path)===path && now.nlink===1n && ['dev','ino','ctimeNs','size'].every(key=>s[key]===now[key]) && fingerprint(bytes)===sha256);
    return bytes;
  }finally{closeSync(fd);}
}
const targetDigest=t=>fingerprint([t.sourceProject,t.project,t.type,t.targetId,t.repair,t.repositoryRoot,t.repositoryDigest,t.allowedPaths,t.executor,t.reviewer,t.buildInputs,t.artifactNames]);
function deploymentNeed(ok,role){if(!ok)throw Object.assign(Error('工具修复部署未绑定。'),{toolBlockReason:`tool_${role}_unavailable`});}
function blockReason(error,row){
  const reason=error?.toolBlockReason??error?.cause?.toolBlockReason;
  if(['tool_executor_unavailable','tool_reviewer_unavailable','tool_stage_failed'].includes(reason))return reason;
  if(repairFailed(row) || error?.code==='tool_syntax_not_verified')return 'tool_stage_failed';
  return repairCancellationReason(row)??'tool_preparation_failed';
}
function recipe(target,path,github){
  deploymentNeed(target.executor?.entry,'executor');
  deploymentNeed(target.reviewer?.entry && target.executor.entry!==target.reviewer.entry && target.executor.sha256!==target.reviewer.sha256,'reviewer');
  const inputs=target.buildInputs??(github?[path]:undefined),names=target.artifactNames;
  need(Array.isArray(inputs)&&inputs.length>0&&inputs.length<=128&&inputs.includes(path)&&inputs.every(p=>relativeFile(p) && !isSensitiveWorkspacePath(p))&&new Set(inputs.map(p=>p.toLowerCase())).size===inputs.length);
  if(!github)need(Array.isArray(names)&&names.length>0&&names.length<=16&&names.every(n=>typeof n==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(n))&&new Set(names.map(n=>n.toLowerCase())).size===names.length);
  return {inputs,names};
}
// Evolution owns local repair orchestration. The repair Run is also the durable
// per-repairRef journal: old evolution_records and the installer never see it.
export class DeliveryEvolutionTools {
  constructor(gateway){this.g=gateway;this.s=gateway.store;this.r=gateway.runs;this.f=this.s.deliveryFindings;this.c=gateway.config;}
  job(ref){return this.s.runRecord(idOf(ref))?.toolRepair;}
  target(f){return this.c.deliveryEvolution?.targets?.find(t=>t?.sourceProject===f.claimSourceProject&&t.targetId===f.targetId);}
  live(j){return this.job(j.repairRef)?.rev===j.rev && this.g.workflow.db.ownership.valid(j.resource,'tool-repair',j.repairRef,j.generation);}
  change(j,patch,progress,release=false){
    return this.s.atomic(()=>{
      need(this.live(j));const f=this.f.finding(j.findingId);need(f?.revision===j.findingRevision && f.repairRef===j.repairRef);
      if(progress){
        const next=progress.blockedReason?this.f.blockTool(f.id,f.revision,progress.blockedReason,progress.proofDigest):this.f.advance(f.id,f.revision,f.owner,progress);
        patch={...patch,findingRevision:next.revision};
      }
      const job={...j,...patch,rev:j.rev+1};need(this.s.updateRun(idOf(j.repairRef),{toolRepair:job}));
      if(release)this.g.workflow.db.ownership.release(j.resource,'tool-repair',j.repairRef,j.generation);
      return job;
    },options);
  }
  adopt(f,routing,proof){
    if(!kind(f)||f.progress!=='claimed'||f.owner!=='independent_repair'||this.job(f.repairRef)||!this.c.configPath)return;
    const target=this.target(f);if(!target || !proof?.grant || proof.grant.policyDigest!==f.repairPolicyDigest || !proof.toolCurrent())return;
    const {root,path,workspace}=proof.proof,repo=new DeliveryToolRepository(root);let files,base,names;
    const bindings=this.c.deliveryEvolution?.formalPublications;
    const github=Array.isArray(bindings) && bindings.some(b=>b?.kind==='github' && b.targetId===f.targetId && b.sourceProject===f.claimSourceProject);
    try{
      const rec=recipe(target,path,github);names=rec.names;const grant=this.grant(f,target,rec.inputs);need(grant);
      base=repo.head();const source=routing.source(f.claimEventKey);need(source?.o.findingId===f.id && same(source.o.attribution,proof.attr));
      if(workspace)need(source.a?.findingCheck?.sourceBase===base);
      files=rec.inputs.map(p=>descriptor(repo.blob(base,p)));need(files.find(x=>x.path===path).sha256===f.observedVersion && byteDigest(root,path)===f.observedVersion);
      for(const dir of [evolutionWorkspaces(this.c),evolutionBuilds(this.c)]){
        let parent=dir;while(!lstatSync(parent,{throwIfNoEntry:false}))parent=dirname(parent);
        need(realpathSync(parent)===parent && Object.values(this.c.projects).every(p=>!within(realpathSync(p),dir) && !within(dir,realpathSync(p))));
      }
      repo.assertNoUnboundChecks();need(proof.toolCurrent());
    }catch(error){
      const reason=blockReason(error);
      this.s.atomic(()=>{if(!this.job(f.repairRef) && this.f.finding(f.id)?.revision===f.revision)this.f.blockTool(f.id,f.revision,reason,fingerprint([f.repairRef,f.claimEventKey,reason]));},options);
      if(reason==='tool_preparation_failed')this.g.diagnostic('evolution.tool_preparation_failed',{status:reason});
      else this.g.diagnostic('evolution.tool_binding_unavailable',{});
      return;
    }
    const ref='refs/heads/darwin-delivery-repair/'+f.id,resource=JSON.stringify(['tool-ref',f.repositoryDigest,ref]);
    const publicationSource=toolPublicationSource(routing,f.claimEventKey);
    const config=this.c,initial={schema:'tool-repair/v1',rev:1,stage:'repair',...(github && {github}),publicationSource,repairRef:f.repairRef,findingId:f.id,findingRevision:f.revision,evidenceKey:f.claimEventKey,observedVersion:f.observedVersion,repositoryDigest:f.repositoryDigest,targetId:f.targetId,targetType:f.targetType,policyDigest:f.repairPolicyDigest,bindingDigest:targetDigest(target),resource,ref,root,base,path,files,names,workspace:join(evolutionWorkspaces(config),'delivery-'+f.id),build:join(evolutionBuilds(config),'delivery-'+f.id)};
    const runId=idOf(f.repairRef);let job;
    const run=this.s.atomic(()=>{
      if(this.s.runRecord(runId)||this.f.finding(f.id)?.revision!==f.revision||!proof.toolCurrent())return;
      const lease=this.g.workflow.db.ownership.claim(resource,'tool-repair',f.repairRef);job={...initial,generation:lease.generation,activeRunId:runId};
      return this.r.create({...this.runData(f,'repair',root,[{path,sha256:f.observedVersion}],job),id:runId,toolRepair:job});
    },options);
    if(run){const task=Promise.resolve().then(()=>this.execute(job,run,repo,proof));this.g.workflow.track(this.g.evolution.track(task));}
  }
  grant(f,t,paths){return deliveryTargetGrant(this.c,{sourceProject:f.claimSourceProject,targetId:f.targetId,type:f.targetType,project:f.targetProject,repositoryDigest:f.repositoryDigest,action:'repair',paths})?.policyDigest===f.repairPolicyDigest && attributionPolicyCurrent(this.c,[f.claimSourceProject,t.project]);}
  runData(f,phase,cwd,files,j){return {source:'collaboration',backend:'local',purpose:'delivery-repair',project:f.targetProject,repairRef:f.repairRef,access:'write',cwd,workspacePaths:[cwd],minReader:4,deliveryExecution:{phase,files,findingRevision:j.findingRevision,repositoryRoot:j.root,...(phase==='review'&&{snapshotId:j.snapshotId})}};}
  async execute(initial,first,repo,proof){
    let j=initial,run=first,repairWork;const signal=this.g.evolution.controller.signal, direct=!!proof.proof.entry;
    const filesCurrent=(cwd,files)=>files.every(x=>byteDigest(cwd,x.path,direct&&x.path===j.path)===x.sha256);
    const permit=()=>{
      const f=this.f.finding(j.findingId),target=this.target(f);
      need(!signal.aborted && !this.g.stopped && this.live(j) && f.revision===j.findingRevision && f.repairRef===j.repairRef && target && targetDigest(target)===j.bindingDigest && proof.toolCurrent() && this.grant(f,target,j.files.map(x=>x.path)));
      need(repo.head()===j.base && byteDigest(j.root,j.path,direct)===j.observedVersion);
      if(proof.proof.workspace)need(attributionFileText(this.c,target,j.root,join(proof.proof.workspace,j.path),j.observedVersion,proof.proof.workspace)!==null);
      return f;
    };
    const deploymentsCurrent=()=>{
      const deployments=recheckToolDeployments(repairWork,{store:this.s,config:this.c},permit(),j.root,[j.path]);permit();return deployments;
    };
    const phase=async(name,cwd,files,stage=name)=>{
      const f=permit();
      if(name!=='repair'){
        const data=this.runData(f,name,cwd,files,j),id=randomUUID();
        this.s.atomic(()=>{j=this.change(j,{stage,activeRunId:id});run=this.r.create({...data,id});},options);
      }
      const host={store:this.s,config:this.c,currentTask:(r)=>{
        try{permit();if(r.cwd!==j.root){repo.assertWorkspace(cwd,cwd===j.build?j.commit:j.base);need(files.every(x=>byteDigest(cwd,x.path)===x.sha256));}
          return r.id===j.activeRunId && r.cwd===cwd && r.deliveryExecution.phase===name && j.stage===stage && same(r.deliveryExecution.files,files);
        }catch{return false;}
      },reviewBefore:()=>repo.blob(j.base,j.path).bytes};
      const work=prepareDeliveryExecution(host,run.id,{signal,toolRepairWork:repairWork});
      if(name==='repair')repairWork=work;
      const candidate=await this.r.schedule(run,work).done;
      const completed=this.r.confirmDeliveryResult(run.id,work,candidate);
      permit();need(completed.repairHandoff.candidateDigest===fingerprint(candidate));
      return {candidate,id:run.id,digest:completed.repairHandoff.candidateDigest};
    };
    try{
      const repaired=await phase('repair',j.root,[{path:j.path,sha256:j.observedVersion}]),c=repaired.candidate;
      needStageResult(!c.artifacts.length && c.changes.length===1 && c.changes[0].path===j.path && typeof c.changes[0].text==='string');
      const bytes=Buffer.from(c.changes[0].text),after=fingerprint(bytes);needStageResult(after!==j.observedVersion);
      repo.workspace(j.workspace,j.base,j.files,permit);
      const path=join(j.workspace,j.path),temp=path+'.'+randomUUID();need(byteDigest(j.workspace,j.path)===j.observedVersion);permit();writeFileSync(temp,bytes,{flag:'wx',mode:lstatSync(path).mode&0o777});permit();renameSync(temp,path);
      const files=j.files.map(x=>x.path===j.path?{path:j.path,sha256:after}:x);
      const tree=repo.proposedTree(dirname(j.workspace),j.base,j.path,bytes,permit);
      j=this.change(j,{after,tree});const verified=await phase('verify',j.workspace,files);
      needStageResult(!verified.candidate.changes.length && !verified.candidate.artifacts.length);
      const verify={runId:verified.id,digest:verified.digest},snapshotId=fingerprint([j.repairRef,j.evidenceKey,j.bindingDigest,j.base,tree,files,verify]);
      j=this.change(j,{snapshotId,verify});const inspected=await phase('review',j.workspace,[{path:j.path,sha256:after}]);
      let review;
      try{review=reviewResult(JSON.stringify(inspected.candidate.review),snapshotId);}
      catch{throw stageFailure('独立审查回执无效。');}
      needStageResult(review.verdict==='pass' && Buffer.byteLength(review.summary)<=4096,'独立审查未通过或回执超过预算。');
      const reviewedCurrent=()=>{repo.assertWorkspace(j.workspace,j.base);need(filesCurrent(j.workspace,files));};
      // A zero exit from the deployed worker or a passing independent review is
      // not evidence that the original parser now accepts this exact Git blob.
      const regress=object=>{
        permit();const result=proof.syntaxRegression(repo.blob(object,j.path));
        if(result?.sha256!==after)throw Object.assign(Error('未能证实原始语法断言通过。'),{code:'tool_syntax_not_verified'});
        return result;
      };
      const regression=regress(tree);reviewedCurrent();repo.assertNoUnboundChecks();const commit=repo.commitObject(j.base,tree,j.repairRef,permit);
      j=this.change(j,{stage:'commit_intent',commit,regression,review:{runId:inspected.id,snapshotId,verdict:review.verdict,result:review,resultDigest:inspected.digest,reviewer:this.target(permit()).reviewer.sha256}});
      repo.promote(j.ref,commit,()=>{
        repo.assertNoUnboundChecks();reviewedCurrent();
        deploymentsCurrent();
      });need(repo.matches(j));j=this.committed(j);
      repo.workspace(j.build,commit,files,permit);
      const clean=await phase('verify',j.build,files,'clean_verify');needStageResult(!clean.candidate.changes.length && !clean.candidate.artifacts.length);
      const cleanRegression=regress(commit);need(same(cleanRegression,regression) && filesCurrent(j.build,files));
      j=this.change(j,{cleanVerify:{runId:clean.id,digest:clean.digest,commit,regression:cleanRegression}});
      if(j.github){
        const deployments=deploymentsCurrent();need(repo.matches(j));
        this.change(j,{stage:'ready',deployments},null,true);
        return;
      }
      const built=await phase('build',j.build,files);
      const buildArtifacts=built.candidate.artifacts,buildOrder=buildArtifacts.map(a=>a.name);
      needStageResult(!built.candidate.changes.length && same([...buildOrder].sort(),[...j.names].sort()) && buildArtifacts.every(a=>a.base64.length>0));
      const dest=this.artifactDir(j);permit();mkdirSync(dest,{mode:0o700});need(realpathSync(dest)===dest);
      const outputs=buildArtifacts.map(({name,base64})=>{
        const content=Buffer.from(base64,'base64');permit();writeFileSync(join(dest,name),content,{flag:'wx',mode:0o600});
        return {name,sha256:fingerprint(content),size:content.length};
      });
      const artifacts=j.names.map(name=>outputs.find(a=>a.name===name));
      repo.assertWorkspace(j.build,commit);need(filesCurrent(j.build,files));
      this.manifest(j,buildOrder,artifacts,built.digest);const deployments=deploymentsCurrent();need(repo.matches(j));
      j=this.change(j,{stage:'ready',buildRunId:built.id,buildDigest:built.digest,buildOrder,artifacts,deployments},null,true);
    }catch(error){
      const row=this.s.runRecord(run?.id);if(row && !row.endedAt)this.r.finish(row.id,'unknown',undefined,blockReason(error));
      // An intent might already have moved the ref, including when recording
      // the terminal receipt fails. Never replace it with a retryable error.
      if(j.stage==='commit_intent' && error.code!=='tool_ref_not_submitted'){
        this.s.atomic(()=>{
          if(this.live(j))this.change(j,{senderEnded:true}); // no claim about the Git effect
          else{const current=this.job(j.repairRef);if(this.inspectedByPeer(j,current))this.change(current,{senderEnded:true},null,true);}
        },options);
      }else if(this.live(j)){
        const current=this.s.runRecord(run?.id),uncertain=current?.state==='unknown',stage=uncertain?'unknown':'stopped';
        const reason=blockReason(error,current),progress=uncertain?null:{blockedReason:reason,proofDigest:fingerprint([j.repairRef,j.stage,run?.id,reason])};
        this.change(j,{stage,stoppedAt:j.stage,error:error.code??'tool_repair_stopped'},progress,!uncertain);
      }
    }finally{this.g.workflow.changed();}
  }
  inspectedByPeer(intent,current){
    if(!current || intent.stage!=='commit_intent' || !this.live(current))return false;
    return same(current,{...intent,stage:'committed',inspected:true,rev:intent.rev+1,findingRevision:intent.findingRevision+1});
  }
  committed(j,inspected=false){
    return this.s.atomic(()=>{
      const current=this.job(j.repairRef);
      // An inspector can record a fact, not revoke a live writer's next step.
      // Only the original execute() stack continues, on the exact next revision.
      if(!inspected && this.inspectedByPeer(j,current))return current;
      return this.change(j,{stage:'committed',...(inspected&&{inspected:true})},
        {progress:'committed',version:j.commit,proofDigest:fingerprint([j.ref,j.commit,j.tree,j.review,j.regression])},inspected && j.senderEnded===true);
    },options);
  }
  artifactDir(j){return j.build+'-artifacts';}
  manifest(j,order,expected,digest){
    const dir=this.artifactDir(j),names=[...j.names].sort();
    need(Array.isArray(order) && same([...order].sort(),names) && same(expected.map(a=>a.name),j.names));
    need(realpathSync(dir)===dir && same(readdirSync(dir).sort(),names));
    // The Run digest covers the original order and canonical base64 encoding.
    // Reconstruct it from the same bytes checked against the per-file receipt.
    let remaining=8*1024*1024;
    const artifacts=order.map(name=>{
      const item=expected.find(a=>a.name===name);need(Number.isSafeInteger(item.size) && item.size>0 && item.size<=3*1024*1024);
      remaining-=4*Math.ceil(item.size/3);need(remaining>=0);
      const bytes=artifactBytes(join(dir,name),item.size,item.sha256);
      return {name,base64:bytes.toString('base64')};
    });
    need(fingerprint({changes:[],artifacts})===digest);
  }
  inspect(ref){need(!this.s.db.isTransaction);const j=this.job(ref);if(!j)return;const f=this.f.finding(j.findingId);
    if(j.stage==='commit_intent' && deliveryRepositoryDigest(this.c,f.targetProject,j.root)===j.repositoryDigest && new DeliveryToolRepository(j.root).matches(j)){
      try{return this.committed(j,true);}catch(error){const winner=this.job(ref);if(winner?.rev>j.rev && winner.commit===j.commit && winner.generation===j.generation)return winner;throw error;}
    }
    return j;
  }
  closeTerminalRun(j){
    this.s.atomic(()=>{
      if(!this.live(j))return;
      const r=this.s.runRecord(j.activeRunId),f=this.f.finding(j.findingId);
      const stage=j.stage==='unknown'?j.stoppedAt:j.stage,phase=stage==='clean_verify'?'verify':stage;
      if(!runStages.includes(stage) || !r?.endedAt || r.external || r.backend!=='local' || r.source!=='collaboration' || r.purpose!=='delivery-repair' || !this.s.canExecuteRun(r) ||
         r.repairRef!==j.repairRef || r.deliveryExecution?.phase!==phase || r.deliveryExecution.findingRevision!==j.findingRevision || r.deliveryExecution.repositoryRoot!==j.root || r.repairHandoff)return;
      // Runs owns the terminal transition and the exact process facts. A label
      // or a successful exit without confirmed handoff is not a failure receipt.
      const failed=r.state==='failed' && repairFailed(r);
      const reason=failed?'tool_stage_failed':repairCancellationReason(r);
      if(!reason)return;
      const committed=['clean_verify','build'].includes(stage);
      if(f?.owner!=='independent_repair' || f.repairRef!==j.repairRef || f.revision!==j.findingRevision ||
         (committed?f.progress!=='committed'||f.version!==j.commit:f.progress!=='claimed'))return;
      const progress={blockedReason:reason,proofDigest:fingerprint([j.repairRef,stage,r.id,reason,failed?r.repairExit:r.repairNotSubmitted??null])};
      this.change(j,{stage:'stopped',stoppedAt:stage,error:failed?r.repairExit.problem:reason},progress,true);
    },options);
  }
  recover(routing){
    for(const r of this.s.runRecords()){
      const j=r.toolRepair;
      if(j?.stage==='commit_intent')this.inspect(r.repairRef);
      else if(j && (runStages.includes(j.stage) || j.stage==='unknown') && ['cancelled','failed'].includes(this.s.runRecord(j.activeRunId)?.state))this.closeTerminalRun(j);
    }
    if(!this.c.deliveryEvolution?.enabled)return;
    for(const d of this.g.workflow.db.all('delivery')){let afterSeq=0,page;do{page=this.f.list(d.id,{afterSeq});for(const o of page.items){if(!o.findingId || o.progress!=='claimed')continue;const f=this.f.finding(o.findingId);if(kind(f)&&f.claimEventKey===o.evidenceRef&&!this.job(f.repairRef))routing.adoptClaim(f,o.evidenceRef);}afterSeq=page.nextAfterSeq;}while(afterSeq!==null);}
  }
  // P-007 reads and independently authorizes its own next action. No repair,
  // ref update, build, installation or remote call is performed by this read.
  handoff(ref,{formal=false,github=false}={}){
    need(!this.s.db.isTransaction);const j=this.job(ref);if(j?.stage!=='ready')return null;
    try{const f=this.f.finding(j.findingId),t=this.target(f);
      const merge=formal && f.progress!=='committed' && this.f.latestOperation(ref,github?'push':'merge');
      need(f.repairRef===ref && (f.version===j.commit || merge?.state==='verified' && merge.receipt.externalRef===j.commit && merge.binding.approvedTree===j.tree) && t && targetDigest(t)===j.bindingDigest && attributionPolicyCurrent(this.c,[f.claimSourceProject,f.targetProject]) && deliveryRepositoryDigest(this.c,f.targetProject,j.root)===j.repositoryDigest);
      const repo=new DeliveryToolRepository(j.root);need(repo.matches(j));
      if(formal)need(repo.head()===j.base && byteDigest(j.root,j.path,j.regression.invocation==='direct')===j.observedVersion);
      repo.assertWorkspace(j.build,j.commit);
      if(!github && !j.github)this.manifest(j,j.buildOrder,j.artifacts,j.buildDigest);
      const check=(id,phase,digest)=>{const r=this.s.runRecord(id);return r?.repairRef===ref && r.deliveryExecution.phase===phase && r.state==='completed' && r.repairHandoff?.candidateDigest===digest;};
      need(check(j.verify.runId,'verify',j.verify.digest)&&check(j.review.runId,'review',j.review.resultDigest)&&check(j.cleanVerify.runId,'verify',j.cleanVerify.digest)&&(github || j.github || check(j.buildRunId,'build',j.buildDigest)));
      const files=j.files.map(x=>x.path===j.path?{path:j.path,sha256:j.after}:x);
      const p=j.regression;need(p?.schema==='node-stdin-check/v2');
      need(files.every(x=>{
        const blob=repo.blob(j.commit,x.path);if(blob.sha256!==x.sha256)return false;
        if(x.path!==j.path)return true;
        return blob.mode===p.gitMode && (p.invocation==='node-check' || p.invocation==='direct' && blob.mode==='100755' && blob.bytes.toString('utf8').split('\n',1)[0]===p.entry);
      }));
      need(p.code===0 && p.path===j.path && p.mode===(j.path.endsWith('.cjs')?'commonjs':'module') && typeof p.nodeVersion==='string' && p.nodeVersion && p.evidenceKey===j.evidenceKey && p.faultDigest===f.faultDigest && p.observedVersion===f.observedVersion && p.sha256===j.after && j.cleanVerify.commit===j.commit && same(p,j.cleanVerify.regression));
      need(j.snapshotId===fingerprint([ref,j.evidenceKey,j.bindingDigest,j.base,j.tree,files,j.verify]) && j.review.result.snapshotId===j.snapshotId && j.review.result.verdict==='pass' && j.review.resultDigest===fingerprint({review:j.review.result}));
      return {repairRef:ref,evidenceKey:j.evidenceKey,targetId:j.targetId,targetType:j.targetType,repositoryDigest:j.repositoryDigest,bindingDigest:j.bindingDigest,repairPolicyDigest:j.policyDigest,observedVersion:j.observedVersion,base:j.base,ref:j.ref,tree:j.tree,commit:j.commit,path:j.path,regression:p,verify:j.verify,review:j.review,cleanVerify:j.cleanVerify,...(!github && !j.github && {buildRunId:j.buildRunId,buildDigest:j.buildDigest,manifestDigest:fingerprint(j.artifacts),artifactDir:this.artifactDir(j),artifacts:j.artifacts})};
    }catch{return null;}
  }
}
