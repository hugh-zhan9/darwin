import { mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint } from './evolution-policy.mjs';
import { DeliveryToolRepository } from './evolution-repository.mjs';
import { evolutionReleases, installerAlive, releaseObservation, releasePaths, readReleaseJson, writeReleaseJson } from './evolution-release.mjs';
import { toolPublicationSource } from './delivery-evolution-tools.mjs';
import { buildFormalToolPackage, formalInstallationDeployments, hasFormalBuildDeployments, readFormalPackage } from './delivery-evolution-executor.mjs';
import { githubPublicationReader } from '../packages/god-core/runtime-compat.mjs';
import { DeliveryGitPublication } from './delivery-evolution-git.mjs';
import { gitRefResources, installationKeys } from '../packages/god-core/ownership.mjs';
import { assertFormalArchiveBuild, assertFormalPublicationGrant, assertGithubPush, formalInstallationPackage, formalArchiveBuildBinding, formalBinding, formalCall, formalHash, formalPublicationGrant, formalPublishedManifest, githubInstanceBinding, githubInstanceOperation, githubInstancePins, githubPushBinding, publicationProviders, publicationTransport, prepareFormalPublicationConclusion, readFormalBytes, requirePublication as require } from './delivery-evolution-channel.mjs';
import { authorityFileStamp, toolPublicationScope } from './delivery-evolution-policy.mjs';
import { assertFormalDestination, inspectFormalInstance, inspectFormalPackage, verifyFormalFault } from './delivery-evolution-instance.mjs';

const progressed={push:'published',merge:'merged',publish:'published',install:'installed',verify:'verified'};
const stages={committed:'merge',merged:'publish',published:'install',installed:'verify'};
const localWrite={deliveryFindings:true};
const pending=op=>op && ['intent','unknown'].includes(op.state);
const same=(a,b)=>a===undefined || b===undefined ? a===b : fingerprint(a)===fingerprint(b);
const github=context=>context.binding.kind==='github';
const stage=(progress,context)=>github(context) && progress==='committed'?'push':stages[progress];
const pushUnknown='formal_git_readback_unconfirmed';
const failedPushOutcomes=new Set(['formal_git_rejected','formal_git_not_sent','formal_git_paused','formal_git_authorization_changed']);
const legacyPushReasons=new Set([pushUnknown,'formal_git_transport_unknown','formal_git_target_invalid',
  'formal_git_intent_changed','formal_receipt_unconfirmed']);
function legacyPushEvidence(op,evidence) {
  if(op.minReader!==githubPublicationReader || evidence?.submission!=='attempted')return;
  if(op.state==='intent' && !op.receipt && Object.keys(evidence).length===1)return evidence;
  const {receipt}=op;
  if(op.state==='unknown' && Object.keys(evidence).length===2 && legacyPushReasons.has(evidence.reason) &&
    receipt?.state===op.state && receipt.operationId===op.operationId && receipt.bindingDigest===op.bindingDigest &&
    receipt.expectedVersion===op.expectedVersion && receipt.receiptDigest===fingerprint([op.operationId,op.bindingDigest,op.expectedVersion,evidence]))return evidence;
}
const pushResources=({remote,releaseRef})=>gitRefResources('remote:'+remote,releaseRef);
const resource=op=>op.step==='merge'?JSON.stringify(['tool-formal-ref',op.binding.remoteId,op.binding.releaseRef]):
  op.step==='publish'?JSON.stringify(['tool-formal-version',op.binding.channelId,op.expectedVersion]):null;
const take=(obj,keys)=>Object.fromEntries(keys.map(key=>[key,obj[key]]));
const exactFacts=(value,facts)=>Object.entries(facts).every(([key,expected])=>value[key]===expected);
const sameActivation=(a,b)=>a?.activationId===b.activationId && a.activatedAt===b.activatedAt && same(a.running,b.running);
const archiveBlockReasons=new Set(['formal_archive_reference_unverified','formal_archive_contents_changed']);

export class DeliveryEvolutionPublication {
  constructor(evolution) {
    this.e=evolution;this.g=evolution.g;this.s=evolution.store;this.f=this.s.deliveryFindings;
    this.c=this.g.config;this.tools=evolution.tools;this.ownership=evolution.ownership;
    this.git=new DeliveryGitPublication(this.c);
  }
  finding(ref) { return this.f.finding(ref.slice(7)); }
  job(ref) { return this.tools.job(ref); }
  saveJob(job,patch) {
    require(this.s.db.isTransaction && this.job(job.repairRef)?.rev===job.rev,'formal_publication_changed');
    return this.s.updateRun('tool-'+job.repairRef,{toolRepair:{...job,...patch,rev:job.rev+1}}).toolRepair;
  }
  context(finding) {
    const configured=formalBinding(this.c,finding);
    if(!configured)return;
    const isGithub=configured.kind==='github', binding=isGithub?githubPushBinding(configured):configured;
    const job=this.job(finding.repairRef), handoff=this.tools.handoff(finding.repairRef,{formal:true,github:isGithub});
    require(handoff && (isGithub || !job.github),'formal_handoff_unverified');
    if(!isGithub)require(hasFormalBuildDeployments(job.deployments),'formal_build_deployments_unverified');
    const ref=job.repairRef, routing=this.g.deliveryAttribution?.routing, source=toolPublicationSource(routing,job.evidenceKey);
    require(source && (!job.publicationSource || source===job.publicationSource),'formal_source_changed');
    if(!job.publicationSource){
      const original=routing.source(job.evidenceKey), verified=routing.verify(original,'tool');
      require(verified?.toolCurrent() && same(verified.attr,original.o.attribution) && verified.grant?.policyDigest===job.policyDigest,'formal_source_changed');
    }
    const bindingDigest=fingerprint(binding);
    const grant=formalPublicationGrant(this.c,finding,binding);
    require(grant && binding.expectedOldHead===handoff.base,'formal_merge_not_reviewed');
    const pins=isGithub?{}:publicationProviders(this.c,binding);
    if(!isGithub){
      const hostBuild=this.tools.target(finding)?.executor?.entry;
      require(hostBuild && [binding.branch,binding.channel,binding.instance].filter(Boolean).every(p=>p.entry!==hostBuild),'formal_provider_is_builder');
    }
    return {ref,binding,pins,source,kind:finding.targetType,commit:handoff.commit,tree:handoff.tree,root:job.root,refName:handoff.ref,
      evidenceKey:handoff.evidenceKey,regression:handoff.regression,deployments:job.deployments??null,
      common:{...take(finding,['targetId','repositoryDigest']),...toolPublicationScope(binding),expectedOldHead:binding.expectedOldHead,
        approvedTree:handoff.tree,...(isGithub?{githubBindingDigest:bindingDigest}:{channelBindingDigest:bindingDigest}),policyDigest:grant.policyDigest}};
  }
  installationContext(finding,publication){
    const job=this.job(publication.ref);
    if(job.installationPublication)return job.installationPublication;
    // Previously admitted flat Git installation intent keeps its frozen worker
    // binding. No new activation can inherit the original push grant.
    if(this.f.latestOperation(publication.ref,'install'))return publication;
    const push=assertGithubPush(this.s,publication,this.f.latestOperation(publication.ref,'push'));
    const basis=githubInstanceBinding(this.c,finding,publication,push);
    if(!basis)return;
    const context={...publication,...basis};
    this.permit(context);
    const pins=githubInstancePins(this.c,context.binding,context.kind,context.binding.builder.entry);
    const deployments=formalInstallationDeployments({config:this.c,store:this.s},finding,context.root,[context.regression.path],context.binding.builder);
    return {...context,pins,deployments};
  }
  permit(context,op) {
    const finding=this.finding(context.ref), job=this.job(context.ref), routing=this.g.deliveryAttribution?.routing;
    require(!this.e.closed && !this.g.stopped && !this.e.paused() && job?.stage==='ready' && job.commit===context.commit &&
      (github(context) || hasFormalBuildDeployments(context.deployments) && same(context.deployments,job.deployments)) &&
      (context.deployment ? job.installationPublication ? same(job.installationPublication,context) : same(job.publication?.common,context.common) :
        !job.publication || same(job.publication,context)) && toolPublicationSource(routing,context.evidenceKey)===context.source &&
      this.tools.handoff(context.ref,{formal:true,github:github(context)})?.commit===context.commit,'formal_authority_changed');
    assertFormalPublicationGrant(this.c,finding,context,op);
    if(context.deployment)assertGithubPush(this.s,context,this.f.latestOperation(context.ref,'push'));
    return finding;
  }
  authorize(context,op) {
    this.permit(context,op);
    const live=this.f.operation(op.operationId), key=resource(op), lease=key && this.ownership.get(key);
    require(pending(live) && live.bindingDigest===op.bindingDigest && live.generation===op.generation &&
      (!key || lease?.active && lease.owner_kind==='tool-publication' && lease.owner_id===op.operationId) &&
      (op.step!=='push' || this.ownsPush(context,op)) && (op.step!=='install' || this.installationLeases(op).length>0),'formal_intent_changed');
  }
  ownsPush(context,op){
    const keys=pushResources(op.binding), leases=context.gitLeases;
    return leases?.length===keys.length && keys.every((key,i)=>leases[i][0]===key &&
      this.ownership.valid(key,'tool-publication',op.operationId,leases[i][1]));
  }
  pushAdmission(op){
    const paths=releasePaths(this.c,op.operationId);
    return {file:join(paths.dir,'push-admission'),launcher:paths.launcher,
      token:fingerprint(['delivery-git-send/v1',op.operationId,op.bindingDigest,op.expectedVersion])};
  }
  async pushReviewed(context) {
    const finding=this.permit(context), job=this.job(context.ref);
    if(this.f.latestOperation(context.ref,'push'))return;
    const intent={repairRef:context.ref,step:'push',generation:1,binding:context.common,expectedVersion:context.commit};
    require(await this.git.head(intent.binding)===intent.binding.expectedOldHead,'formal_git_head_changed');
    const ready=this.permit(context);
    require(ready.revision===finding.revision,'formal_publication_changed');
    let frozen;
    const {created,operation:op}=this.s.intendToolPublication(intent,ready.revision,row=>{
      const gitLeases=pushResources(row.binding).map(key=>[key,this.ownership.claim(key,'tool-publication',row.operationId).generation]);
      frozen={...context,gitLeases};
      this.saveJob(job,{publication:frozen});
    },{reader:githubPublicationReader});
    if(!created)return;
    let mayHaveStarted=false, reserved=false;
    const paths=releasePaths(this.c,op.operationId), owner={operationId:op.operationId,bindingDigest:op.bindingDigest,senderPid:process.pid};
    let outcome;
    try {
      const admission=this.pushAdmission(op), {dir}=paths;
      mkdirSync(dir,{recursive:true,mode:0o700});require(realpathSync(dir)===dir,'formal_git_storage_invalid');
      const result=await this.git.push(context,()=>{
        this.s.atomic(()=>{
          const job=this.job(op.repairRef), live=this.f.operation(op.operationId);
          require(this.ownsPush(frozen,op) && pending(live) && live.bindingDigest===op.bindingDigest &&
            same(job.publication,frozen) && !job.pushReservation,'formal_intent_changed');
          this.saveJob(job,{pushReservation:owner});
        },localWrite);
        reserved=true;
      },admission,{
        launched:pid=>{
          writeReleaseJson(paths.launcher,{...owner,pid});
          // Check after both the writer wait and launcher write, with neither a
          // further write nor an await before the waiting Git is released.
          require(!this.e.paused(),'formal_git_paused');
          require(same(this.job(op.repairRef)?.pushReservation,owner),'formal_intent_changed');
          this.authorize(frozen,op);
          require(!this.e.paused(),'formal_git_paused');
          require(!this.e.closed && !this.g.stopped,'formal_authority_changed');
        },
        released:()=>{mayHaveStarted=true;},
      });
      outcome=result==='rejected'?'formal_git_rejected':'sent';
    }catch(error){
      this.report(context.ref,op.step,error);
      const code=error.code;
      if(mayHaveStarted)outcome='indeterminate';
      else if(code==='formal_git_paused' || code==='formal_authority_changed' && this.e.paused())outcome='formal_git_paused';
      else if(['formal_authority_changed','formal_publication_grant_changed'].includes(code))outcome='formal_git_authorization_changed';
      else if(reserved)outcome='formal_git_not_sent';
      else {
        this.settle(op,'failed',code??'formal_git_not_sent');
        return;
      }
    }
    try{
      if(reserved)writeReleaseJson(paths.receipt,{...owner,outcome});
    }finally{
      // A failed receipt write must not discard a known rejection or denial.
      if(failedPushOutcomes.has(outcome))this.settle(op,'failed',outcome);
    }
    if(!failedPushOutcomes.has(outcome))await this.inspect(frozen,op);
  }
  async inspectPush(context,op){
    const {remote,releaseRef,expectedOldHead,approvedTree}=op.binding;
    require(github(context) && op.expectedVersion===context.commit && same(context.common,op.binding),'formal_git_intent_changed');
    const {launcher,receipt}=releasePaths(this.c,op.operationId), owner=this.job(op.repairRef)?.pushReservation;
    const legacy=!owner && legacyPushEvidence(op,this.s.formalEvidence(op.operationId));
    let launch;
    if(owner?.operationId===op.operationId && owner.bindingDigest===op.bindingDigest){
      const matches=fact=>fact && exactFacts(fact,owner);
      let result=readReleaseJson(receipt);
      if(!result){
        if(installerAlive(owner.senderPid,{group:false})!==false)return;
        // The sender can persist a rejection just before exiting.
        result=readReleaseJson(receipt);
      }
      if(result){
        require(matches(result),'formal_git_receipt_invalid');
        if(failedPushOutcomes.has(result.outcome)){this.settle(op,'failed',result.outcome);return;}
        require(['sent','indeterminate'].includes(result.outcome),'formal_git_receipt_invalid');
      }
      const started=readReleaseJson(launcher);
      if(matches(started)){
        if(installerAlive(started.pid,{group:false})!==false)return;
        launch=started;
      }
    }
    const head=await this.git.head(op.binding);
    const {file,token}=this.pushAdmission(op);
    require(head===op.expectedVersion && (legacy || launch && readFormalBytes(file,128).toString('utf8')===token+'\n'),pushUnknown);
    this.settle(op,'verified',{remote,releaseRef,expectedOldHead,approvedTree,head,...(legacy && {legacySubmission:legacy})});
  }
  mergeFacts(context,op) {
    const {remoteId,releaseRef,expectedOldHead,approvedTree}=op.binding;
    return {operationId:op.operationId,remoteId,releaseRef,expectedOldHead,approvedTree,commit:context.commit};
  }
  async mergeInspection(context,op,before=false) {
    const facts=this.mergeFacts(context,op);
    const {receipt}=await formalCall(this.c,context.binding,context.pins,'branch','inspect',facts);
    require(exactFacts(receipt,facts),'formal_branch_receipt_invalid');
    if(before){
      require(receipt.head===op.binding.expectedOldHead,'formal_branch_head_changed');
      require(formalHash(receipt.approvalProof) && receipt.approved===true,'formal_branch_approval_missing');
    }else {
      const approval=this.job(context.ref)?.publicationApproval;
      require(receipt.head===context.commit && receipt.tree===context.tree && receipt.appliedOperation===op.operationId &&
        receipt.previousHead===op.binding.expectedOldHead && receipt.approved===true && formalHash(approval) && receipt.approvalProof===approval,
        'formal_merge_unconfirmed');
    }
    return take(receipt,['head','tree','approved','previousHead','appliedOperation','approvalProof']);
  }
  channelFacts(op) {
    const {targetId,channelId,mergeCommit,artifactDigest}=op.binding;
    return {operationId:op.operationId,targetId,channelId,version:op.expectedVersion,mergeCommit,artifactDigest};
  }
  async channelInspection(context,op,before=false,destination) {
    const facts=this.channelFacts(op);
    const inspection=await formalCall(this.c,context.binding,context.pins,'channel','inspect',facts,{readPackage:!before && ((file,receipt)=>{
      require(exactFacts(receipt,facts) && receipt.immutable===true && receipt.publishedOperation===op.operationId &&
        formalHash(receipt.originProof),'formal_channel_receipt_invalid');
      return this.channelPackage(context,op,file,destination);
    })});
    const {receipt,outputPackage}=inspection;
    require(exactFacts(receipt,facts),'formal_channel_receipt_invalid');
    if(before){require(receipt.available===false,'formal_version_already_exists');return;}
    require(outputPackage,'formal_channel_bytes_unverified');
    return {...outputPackage,originProof:receipt.originProof};
  }
  channelPackage(context,op,file,destination) {
    const built=this.job(context.ref)?.publicationBuild, manifest=built?.manifest;
    // The trusted build already inspected this exact archive. Receipt readback
    // still hashes actual channel bytes; it need not extract an identical app.
    require(manifest && formalHash(built.proof) && built.digest===op.binding.artifactDigest && manifest.artifactDigest===built.digest &&
      manifest.manifestDigest===built.manifestDigest,'formal_build_manifest_changed');
    const output=readFormalPackage(file,{destination,expected:manifest.artifactDigest});
    return {output,manifest};
  }
  async build(context,merge) {
    const job=this.job(context.ref), dir=releasePaths(this.c,merge.operationId).dir, path=join(dir,'formal.package');
    if(job.publicationBuild?.digest){
      const built=job.publicationBuild;
      assertFormalArchiveBuild(context,built,merge.operationId,built.digest);
      require(formalHash(built.proof) && built.manifest?.artifactDigest===built.digest && built.manifest.manifestDigest===built.manifestDigest,
        'formal_build_manifest_changed');
      return readFormalPackage(path,{expected:built.digest});
    }
    require(!job.publicationBuild,archiveBlockReasons.has(job.publicationBuild?.archiveBlockReason)?job.publicationBuild.archiveBlockReason:'formal_build_outcome_unknown');
    const repo=new DeliveryToolRepository(context.root), commit=merge.receipt.externalRef;
    require(commit===context.commit && repo.matches({ref:context.refName,commit,tree:context.tree,base:context.common.expectedOldHead}), 'formal_merge_tree_changed');
    const inputs=repo.formalBuildInputs({commit,tree:context.tree,paths:context.binding.buildInputs});
    require(inputs.some(file=>file.path===context.regression.path && file.sha256===context.regression.sha256),'formal_build_inputs_invalid');
    const f=this.permit(context);
    const instanceBinding=context.deployment && {instanceBindingDigest:context.deployment.scope.bindingDigest};
    const claimed=this.s.atomic(()=>this.saveJob(job,{...(instanceBinding && {installationPublication:context}),
      publicationBuild:{merge:merge.operationId,...instanceBinding}}),localWrite);
    mkdirSync(dir,{recursive:true,mode:0o700});require(realpathSync(dir)===dir,'formal_build_storage_invalid');
    let built,manifest;
    try {
      built=await buildFormalToolPackage({config:this.c,store:this.s},{finding:f,root:context.root,path:context.regression.path,
        commit,tree:context.tree,version:context.binding.version,assertion:context.kind==='darwin'?context.binding.instance.assertionPath:undefined,
        inputs,deployments:context.deployments,formalBuilder:context.deployment?context.binding.builder:undefined,permit:()=>this.permit(context),signal:this.e.controller.signal,destination:path});
      manifest=await inspectFormalPackage(this.c,context.binding,context.kind,commit,built.output,context.regression,
        {assertionDigest:built.assertionDigest,contentsDigest:built.contentsDigest,inputs:built.files});
    } catch(error){
      if(archiveBlockReasons.has(error.code))this.s.atomic(()=>this.saveJob(claimed,
        {publicationBuild:{merge:merge.operationId,...instanceBinding,archiveBlockReason:error.code}}),localWrite);
      throw error;
    }
    this.permit(context);
    const publicationBuild={merge:merge.operationId,...instanceBinding,digest:manifest.artifactDigest,manifestDigest:manifest.manifestDigest,manifest,proof:built.proof};
    if(context.kind==='darwin')publicationBuild.archiveBinding=formalArchiveBuildBinding(context,publicationBuild);
    this.s.atomic(()=>this.saveJob(claimed,{publicationBuild}),localWrite);
    return built.output;
  }
  settle(op, state, evidence, {leases,check}={}) {
    if(op.state===state)return;
    const receiptDigest=fingerprint([op.operationId,op.bindingDigest,op.expectedVersion,evidence]);
    const updated=this.s.atomic(()=>{
      const live=this.f.operation(op.operationId), finding=this.finding(op.repairRef);
      const push=op.step==='push' && this.job(op.repairRef)?.publication;
      if(!pending(live) || op.step==='push' && (!push || !this.ownsPush(push,op)) || live.generation!==op.generation || live.bindingDigest!==op.bindingDigest || (op.step==='push'?finding?.progress!=='committed':stages[finding?.progress]!==op.step) ||
        leases && !same(this.leaseGenerations(op),leases))return;
      // Preserve an original attempted record as written, even if another
      // gateway recorded it while this readback was in flight.
      if(push && state==='unknown' && !this.job(op.repairRef)?.pushReservation &&
        legacyPushEvidence(live,this.s.formalEvidence(op.operationId)))return;
      const verified=state==='verified';
      if(verified)check?.(finding);
      this.f.settle(op.operationId,live.revision,{operationId:op.operationId,bindingDigest:op.bindingDigest,expectedVersion:op.expectedVersion,state,receiptDigest,
        ...(verified && ['merge','push'].includes(op.step) && {externalRef:evidence.head})});
      this.s.saveFormalEvidence(op.operationId,evidence,{reader:op.minReader});
      if(verified){
        const next=this.f.advance(finding.id,finding.revision,finding.owner,{progress:progressed[op.step],proofDigest:receiptDigest,version:op.expectedVersion});
        if(op.step==='verify')this.f.advance(finding.id,next.revision,next.owner,{progress:'resolved',proofDigest:receiptDigest,version:op.expectedVersion});
      }
      if(state==='failed' || verified){
        const key=resource(op), row=key && this.ownership.get(key);
        if(row?.owner_kind==='tool-publication' && row.owner_id===op.operationId && row.active)this.ownership.release(key,row.owner_kind,row.owner_id,row.generation);
        if(push)for(const [key,generation] of push.gitLeases)this.ownership.release(key,'tool-publication',op.operationId,generation);
        if(op.step==='install')for(const lease of this.installationLeases(op))this.ownership.release(lease.resource_key,lease.owner_kind,lease.owner_id,lease.generation);
      }
      return true;
    },localWrite);
    if(updated){this.e.syncMaintenance();this.g.runs.drain();this.g.workflow?.changed();}
  }
  installationLeases(op){return this.ownership.installations().filter(row=>row.owner_kind==='tool-installation' && row.owner_id===op.operationId);}
  leaseGenerations(op){return this.installationLeases(op).map(row=>[row.resource_key,row.generation]).sort();}
  async inspect(context,op) {
    if(!pending(op))return;
    try {
      if(op.step==='install' && releaseObservation(this.c,op.operationId).alive===true)return;
      if(op.step==='push'){await this.inspectPush(context,op);return;}
      if(op.step==='merge')this.settle(op,'verified',await this.mergeInspection(context,op));
      else {
        const publish=this.f.latestOperation(op.repairRef,github(context)?'push':'publish');
        if(context.deployment)require(op.expectedVersion===context.binding.version && op.binding.instanceId===context.binding.instanceId &&
          op.binding.mergeCommit===context.commit && exactFacts(op.binding,{...context.common,...githubInstanceOperation(context)}),'formal_instance_binding_invalid');
        if(op.step==='publish'){
          const {manifest,originProof}=await this.channelInspection(context,publish);
          this.settle(op,'verified',{originProof,manifestDigest:manifest.manifestDigest,manifest});
          return;
        }
        if(op.step==='install'){
          const manifest=github(context)?formalInstallationPackage(this.s,context,publish,op.binding.artifactDigest):formalPublishedManifest(this.s,publish);
          const result=await inspectFormalInstance(this.c,context,op,manifest,this.leaseGenerations(op));
          if(result.failed)this.settle(op,'failed',result.evidence,{leases:result.leases});
          else this.settle(op,'verified',result);
        }else {
          const manifest=formalInstallationPackage(this.s,context,publish,op.binding.artifactDigest);
          const proof=readReleaseJson(join(releasePaths(this.c,op.operationId).dir,'assertion.json'));
          require(proof?.operationId===op.operationId && proof.bindingDigest===op.bindingDigest,'formal_assertion_unconfirmed');
          const installed=this.f.operations(op.repairRef).find(row=>row.step==='install');
          require(installed?.state==='verified','formal_installation_unconfirmed');
          const original=this.s.formalEvidence(installed.operationId);
          require(original && fingerprint([installed.operationId,installed.bindingDigest,installed.expectedVersion,original])===installed.receipt.receiptDigest,
            'formal_installation_unconfirmed');
          const buildBinding=this.job(context.ref)?.publicationBuild?.archiveBinding;
          const now=await inspectFormalInstance(this.c,context,installed,manifest);
          require(toolPublicationSource(this.g.deliveryAttribution?.routing,context.evidenceKey)===context.source &&
            proof.evidence.facts.installationId===installed.operationId && proof.evidence.facts.activationId===now.activationId &&
            proof.evidence.facts.activationTime===now.activatedAt && sameActivation(original,now) && same(proof.evidence.running,now.running),
            'formal_assertion_activation_changed');
          require(typeof proof.evidence.passed==='boolean','formal_assertion_unconfirmed');
          // Only a successful Darwin assertion needs new authority to close.
          // Prepare after readback and before SQLite takes its writer lock.
          let closing, authorityCurrent;
          if(proof.evidence.passed && (context.kind==='darwin' || github(context))){
            closing=this.finding(context.ref);
            const grantCurrent=prepareFormalPublicationConclusion(this.c,closing,context,op);
            const control=join(evolutionReleases(this.c),'control.json'), stamp=authorityFileStamp(control);
            require(!this.e.closed && !this.g.stopped && !this.e.paused(),'formal_authority_changed');
            authorityCurrent=()=>grantCurrent() && authorityFileStamp(control)===stamp;
          }
          this.settle(op,proof.evidence.passed?'verified':'failed',proof.evidence,{check:finding=>{
            const channel=this.f.operation(publish.operationId);
            const persisted=formalInstallationPackage(this.s,context,channel,op.binding.artifactDigest);
            require(same(channel,publish) && same(persisted,manifest) && this.job(context.ref)?.publicationBuild?.archiveBinding===buildBinding &&
              same(this.f.operation(installed.operationId),installed) && same(this.s.formalEvidence(installed.operationId),original),
              'formal_assertion_evidence_changed');
            if(closing){
              // The writer sees the latest local delivery records and rechecks
              // only the prepared filesystem authority outside those records.
              require(toolPublicationSource(this.g.deliveryAttribution?.routing,context.evidenceKey)===context.source,'formal_source_changed');
              require(same(finding,closing) && authorityCurrent(),'formal_authority_changed');
            }
          }});
        }
      }
    }catch(error){
      const reason=error.code??'formal_receipt_unconfirmed';
      this.settle(op,'unknown',op.step==='push'?pushUnknown:reason);
      if(op.state!=='unknown')this.report(context.ref,op.step,error);
    }
  }
  async next(context,ref) {
    let dir;
    try { await this.advance(context,ref,()=>join(dir??=publicationTransport(this.c),'channel.package')); }
    finally {if(dir)rmSync(dir,{recursive:true,force:true});}
  }
  async advance(context,ref,stagePackage) {
    const finding=this.permit(context), job=this.job(ref), step=stage(finding.progress,context);
    if(step==='push')return this.pushReviewed(context);
    if(!step || github(context) && (!context.binding.instance || step==='publish'))return;
    const previous=this.f.operations(ref);
    if(previous.some(op=>op.step===step))return;
    const isGithub=github(context);
    const merge=previous.find(op=>op.step===(isGithub?'push':'merge'));
    const publish=isGithub?merge:previous.find(op=>op.step==='publish');
    const intent={repairRef:ref,step,generation:1,binding:{...context.common},expectedVersion:context.binding.version};
    const id=fingerprint([ref,step,1]);
    let output,manifest,approval,installed,observed,keys,basis;
    if(step==='merge')approval=(await this.mergeInspection(context,{...intent,operationId:id},true)).approvalProof;
    else {
      if(isGithub){
        assertGithubPush(this.s,context,merge);
        Object.assign(intent.binding,{instanceId:context.binding.instanceId,...githubInstanceOperation(context)});
      }else require(merge?.state==='verified' && (await this.mergeInspection(context,merge)).head===context.commit,'formal_merge_unconfirmed');
      intent.binding.mergeCommit=merge.receipt.externalRef;
      if(step==='publish'){
        output=await this.build(context,merge);intent.binding.artifactDigest=output.digest;
        await this.channelInspection(context,{...intent,operationId:id},true);
      }else{
        if(isGithub && step==='install'){
          require(context.deployment && hasFormalBuildDeployments(context.deployments),'formal_build_deployments_unverified');
          const built=await this.build(context,merge);
          output=readFormalPackage(built.file,{destination:stagePackage(),expected:built.digest});
        }
        intent.binding.artifactDigest=isGithub?this.job(ref)?.publicationBuild?.digest:publish?.binding.artifactDigest;
        manifest=formalInstallationPackage(this.s,context,publish,intent.binding.artifactDigest);
        if(step==='install'){
          assertFormalDestination(context);
          if(!isGithub){
            const approved=await this.channelInspection(context,publish,false,stagePackage());
            require(same(approved.manifest,manifest),'formal_channel_manifest_changed');
            output=approved.output;
          }
          keys=installationKeys([context.binding.instance.destination]);basis=this.e.legacyInstallationBasis();
        }else{
          installed=previous.find(op=>op.step==='install');
          require(installed?.state==='verified','formal_installation_unconfirmed');
          observed=await inspectFormalInstance(this.c,context,installed,manifest);
          const original=this.s.formalEvidence(installed.operationId);
          require(sameActivation(original,observed),'formal_assertion_activation_changed');
        }
      }
    }
    const ready=this.permit(context);
    require(ready.revision===finding.revision,'formal_publication_changed');
    const verifyArchive=op=>{
      if(context.kind!=='darwin' && !isGithub)return;
      if(step==='publish')assertFormalArchiveBuild(context,this.job(ref)?.publicationBuild,merge.operationId,op.binding.artifactDigest);
      else if(step==='install' || step==='verify')formalInstallationPackage(this.s,context,publish,op.binding.artifactDigest);
    };
    const reserved=this.s.intendToolPublication(intent,ready.revision,op=>{
      const live=this.job(ref);
      if(step==='merge')this.saveJob(job,{publication:context,publicationApproval:approval});
      else require(same(context.deployment?live.installationPublication:live.publication,context),'formal_publication_changed');
      verifyArchive(op);
      const key=resource(op);
      if(key)this.ownership.claim(key,'tool-publication',op.operationId);
      if(step==='install'){
        require(this.e.legacyInstallationClear(keys,basis) && this.e.installationIdle(),'formal_instance_busy');
        for(const item of keys)this.ownership.claim(item,'tool-installation',op.operationId);
      }
    },isGithub?{reader:githubPublicationReader}:undefined);
    if(!reserved.created)return;
    const op=reserved.operation, authorize=()=>{
      this.authorize(context,op);
      verifyArchive(op);
    };
    this.e.syncMaintenance();
    try {
      if(step==='merge')await formalCall(this.c,context.binding,context.pins,'branch','merge',{
        ...this.mergeFacts(context,op),approvalProof:approval,repository:context.root,force:false,
      },{authorize});
      else if(step==='publish')await formalCall(this.c,context.binding,context.pins,'channel','publish',{
        ...this.channelFacts(op),immutable:true,
      },{inputPackage:output,authorize});
      else if(step==='install'){
        const paths=releasePaths(this.c,id);
        mkdirSync(paths.dir,{mode:0o700});require(realpathSync(paths.dir)===paths.dir,'formal_install_storage_invalid');
        renameSync(output.file,join(paths.dir,'channel.package'));
        authorize();
        await this.e.launchInstaller(this.c,{id,formal:true,workspace:paths.dir,bindingDigest:op.bindingDigest,manifestDigest:manifest.manifestDigest,
          assertionDigest:manifest.assertionDigest,leases:this.leaseGenerations(op)});
        return; // The detached worker owns the result. A later tick inspects it.
      }else{
        const evidence=await verifyFormalFault(this.c,context,op,installed,observed,manifest,authorize);
        writeReleaseJson(join(releasePaths(this.c,id).dir,'assertion.json'),{operationId:id,bindingDigest:op.bindingDigest,evidence});
      }
    }catch(error){
      if(step==='install' && error.submitted===false && !releaseObservation(this.c,id).launcher){
        this.settle(op,'failed','formal_install_not_launched');
      }else this.report(ref,step,error);
    }
    await this.inspect(context,op);
  }
  report(ref,step,error) { this.g.diagnostic?.('evolution.formal_publication_blocked',{repairRef:ref,step,reason:error.code??'formal_operation_unconfirmed'}); }
  async tick() {
    const ops=this.s.toolPublicationIntents();
    for(const op of ops.filter(pending)){
      const job=this.job(op.repairRef), context=op.step==='push'?job?.publication:job?.installationPublication??job?.publication;
      if(context)await this.inspect(context,op);
    }
    if(!this.c.deliveryEvolution?.enabled || this.e.paused())return;
    for(const run of this.s.runRecords()){
      const job=run.toolRepair;
      if(job?.stage!=='ready')continue;
      const finding=this.finding(job.repairRef);
      if(!finding || !stages[finding.progress])continue;
      try{
        let context=job.publication ?? this.context(finding);
        if(context && github(context) && ['published','installed'].includes(finding.progress))context=this.installationContext(finding,context);
        if(context)await this.next(context,job.repairRef);
      }catch(error){this.report(job.repairRef,stages[finding.progress],error);}
    }
  }
}
