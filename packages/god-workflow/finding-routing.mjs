import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hash } from './store.mjs';
import { canExecute } from '../god-core/runtime-compat.mjs';
import { roomBasis } from './room/protocol.mjs';
import { git, within } from '../god-core/workspaces.mjs';
import { deliveryObservationAllowed, deliveryRepositoryDigest, deliveryTargetGrant, attributionPolicyCurrent, prepareAttributionRepository, attributionFileText, attributionFileAllowed } from '../../src/delivery-evolution-policy.mjs';

// The accepted requirement and its exact reviewed plan, not a stage label.
export const findingAcceptanceRef = d => hash([d.snapshotId,d.materialDigest??null,d.executionMode==='room/v1'?roomBasis(d):d.decisions??null,d.acceptancePlans??null]);
const commit = v => typeof v==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
const writeOptions = {deliveryFindings:true};
// Compare the actual parser location, offending line, caret and exception. Do
// not use the mutable workspace as a new observed version. Only this one file
// enters the host parser via stdin; no project cwd, modules or candidate code
// are executed. The fixed command is not the originally observed executable.
function syntaxLocus(stderr,file) {
  if(typeof stderr!=='string' || !stderr.startsWith(file))return;
  return /^:\d{1,9}\n[^\n]{1,8192}\n[^\n]*\^[^\n]*\n\nSyntaxError: [^\n]{1,512}(?=\n|$)/.exec(stderr.slice(file.length))?.[0];
}
function parseOnly(path,input) {
  if(input==null || !/\.[cm]js$/.test(path) || Buffer.byteLength(input)>1024*1024 || process.versions.electron || basename(realpathSync(process.execPath))!=='node')return;
  const mode=path.endsWith('.cjs')?'commonjs':'module';
  const r=spawnSync(process.execPath,['--input-type='+mode,'--check','-'],{input,cwd:'/',env:{LC_ALL:'C'},encoding:'utf8',timeout:3000,maxBuffer:65536});
  if(!r.error && r.signal===null)return {mode,status:r.status,stderr:r.stderr};
}
function confirmedParserFault(text,file,path,stderr) {
  const original=syntaxLocus(stderr,file);if(!original)return;
  const r=parseOnly(path,text);
  if(r?.status===1 && syntaxLocus(r.stderr,'[stdin]')===original)return hash(['node-syntax-location/v1',path,original]);
}
function nodeEntry(text){
  const line=text.split('\n',1)[0];
  if(line==='#!/usr/bin/env node' || line==='#!'+realpathSync(process.execPath))return line;
}
function syntaxRegression(o,proof,blob) {
  if(blob?.path!==proof.path || !Buffer.isBuffer(blob.bytes))return;
  const {bytes,mode:gitMode}=blob,invocation=proof.entry?'direct':'node-check';
  if(proof.entry && (gitMode!=='100755' || nodeEntry(bytes.toString('utf8'))!==proof.entry))return;
  const r=parseOnly(proof.path,bytes);if(r?.status!==0)return;
  return {schema:'node-stdin-check/v2',path:proof.path,invocation,gitMode,...(proof.entry&&{entry:proof.entry}),mode:r.mode,nodeVersion:process.versions.node,evidenceKey:o.eventKey,
    faultDigest:proof.faultDigest,observedVersion:proof.observedVersion,sha256:createHash('sha256').update(bytes).digest('hex'),code:r.status};
}
// A member's private candidate advances the room row without changing these
// inputs to the original host check. An integrated baseline change does count.
function toolRoomBasis({d,a,o,check}) {
  const {repoIndex,commandIndex}=o.origin,snapshots=a?.snapshots;
  if(!snapshots?.length || snapshots.length!==d.workspaces?.length || snapshots[repoIndex]?.snapshotId!==check?.snapshotId ||
    !d.workspaces.every((ws,i)=>ws && snapshots[i]?.repoIndex===i && snapshots[i].cwd===ws.path && snapshots[i].roomSnapshot===ws.roomSnapshot))return null;
  return hash([d.sourceId,d.sourceKey,d.sourceBindingRevision,d.authGeneration,d.ownershipGeneration,d.roomEpoch,
    d.executionMode,d.repositories,d.workspaces.map(ws=>[ws.root,ws.path,ws.base,ws.roomSnapshot]),d.verificationPlans?.[repoIndex]?.commands?.[commandIndex],check]);
}
const targetsOf = config => {
  const rows=config.deliveryEvolution?.targets;
  return Array.isArray(rows)&&rows.length<=256?rows.filter(t=>t && ['business','darwin','skill','plugin'].includes(t.type) && /^[a-f0-9]{64}$/.test(t.repositoryDigest)):[];
};
export class FindingRouting {
  constructor(workflow) { this.w=workflow; this.db=workflow.db; this.f=this.db.store.deliveryFindings; this.config=workflow.config; }
  source(key) {
    const o=this.f.observation(key); if(!o)return;
    const d=this.db.get('delivery',o.deliveryId), a=this.db.get('attempt',o.attemptId), artifact=this.db.get('artifact',o.artifactId);
    if(d?.project!==o.project || !deliveryObservationAllowed(this.config,o.project) ||
        o.attemptId && a?.deliveryId!==d.id || o.artifactId && (artifact?.deliveryId!==d.id || artifact.attemptId!==a?.id) ||
        o.taskId && this.db.get('roomTask',o.taskId)?.deliveryId!==d.id)return;
    const run=a?.runId && this.db.store.runRecord(a.runId);
    if(a?.runId && (run?.source!=='workflow'||run.external||run.workflowId!==d.id||run.project!==o.project||run.attemptId!==a.id||
      ['backend','sessionId','turnId'].some(k=>a[k]!=null && a[k]!==run[k])))return;
    let check,fileHash;
    if(o.origin.kind==='check'){
      const {repoIndex,executionIndex,commandIndex}=o.origin,locator=a?.findingCheck;
      check=d.checkEvidence?.[repoIndex]?.[commandIndex];
      if(!run || !check || check.origin?.attemptId!==a.id || check.origin.runId!==run.id || ['sessionId','turnId'].some(k=>(check.origin[k]??null)!==(a[k]??null)) ||
        (check.code==null ? !/^SIG[A-Z0-9]+$/.test(check.signal) || o.actual!=='check_failed' : o.actual!=='exit:'+check.code))return;
      if(locator && locator.executionIndex===executionIndex && locator.repoIndex===repoIndex && locator.commandIndex===commandIndex){
        if(hash(check)!==locator.detailDigest)return;
        fileHash=locator.snapshotFileHash;
      }else{
        // Older host receipts have no private digest. Only their original slot,
        // operation and frozen basis qualify, never another attempt's success.
        const argv=(d.executionMode==='room/v1'||d.directoryMode?d.verificationPlans?.[repoIndex]?.commands:d.verificationCommands)?.[commandIndex];
        if(a.checkExecutionCount!==executionIndex+1 || ![check.argv,argv].some(args=>Array.isArray(args) && hash([a.snapshotId,a.materialDigest??d.materialDigest??null,a.basis??null,[check.snapshotId,args]])===o.basisDigest))return;
      }
    }
    const index=artifact?.stage==='acceptance-command'&&a?.stage==='acceptance'?a.evidence?.find(e=>e.artifactId===artifact.id)?.index:undefined;
    const assertionRef=a?.commands?.[index]?.ref;
    return {o,d,a,artifact,run,check,fileHash,repairRef:a?.repairRef??run?.repairRef??d.repairRef??(d.businessRepair?.[assertionRef]?assertionRef:undefined)};
  }
  // A repair failure is context for its own owner, never a second diagnosis.
  attachRepair(key) {
    return this.db.atomic(()=>{
      const source=this.source(key);if(!source?.repairRef || source.o.findingId)return;
      const {repairRef,o,d}=source;
      if(typeof repairRef!=='string' || !repairRef.startsWith('repair_'))return;
      const f=this.f.finding(repairRef.slice(7));
      if(!f || f.repairRef!==repairRef || f.progress==='resolved' || f.targetProject!==d.project ||
        f.owner==='original_delivery' && f.claimDeliveryId!==d.id)return;
      const {targetId,targetProject,targetType,repositoryDigest,faultDigest,observedVersion}=f;
      const result=this.f.attribute(key,{targetId,targetProject,targetType,repositoryDigest,faultDigest,observedVersion,basisDigest:o.basisDigest});
      if(result.finding?.id!==f.id)throw Error('Repair evidence owner changed');
      return result.finding;
    },writeOptions);
  }
  accepted(s) {
    if(!s || s.repairRef)return false;
    const {d,a}=s, snap=this.db.get('snapshot',d.snapshotId), binding=this.db.store.sourceBinding(d.sourceId);
    return canExecute(d) && !!snap && snap.sourceId===d.sourceId && binding?.config?.project===d.project && binding.bindingRevision===d.sourceBindingRevision &&
      binding.authGeneration===d.authGeneration && !d.sourceChanged && !d.roomChange && !d.stopRequested && !['pausing','paused'].includes(d.state) &&
      (!a || a.snapshotId===d.snapshotId && (a.materialDigest??null)===(d.materialDigest??null) &&
      (d.executionMode!=='room/v1'||a.basis===roomBasis(d) && (a.roomEpoch==null || a.roomEpoch===d.roomEpoch)));
  }
  target(sourceProject,root) {
    const matches=targetsOf(this.config).filter(t=>t.sourceProject===sourceProject &&
      (t.type==='business'?t.project===sourceProject:t.repositoryRoot===root) && deliveryRepositoryDigest(this.config,t.project,root)===t.repositoryDigest);
    return matches.length===1?matches[0]:null;
  }
  // Only host-verifiable diagnoses are actionable. Other observations (including
  // generic nonzero exits, model prose and protocol rejections) remain local facts.
  syntax(s) {
    const {o,d,a,run}=s, {repoIndex:i,commandIndex:j}=o.origin;
    if(o.origin.kind!=='check'||o.expected!=='check_passed'||o.actual!=='exit:1'||!run||!a?.commandEnded)return;
    const argv=(d.executionMode==='room/v1'||d.directoryMode?d.verificationPlans?.[i]?.commands:d.verificationCommands)?.[j];
    const {check}=s,ws=d.workspaces?.[i],receipt=check?.executionInputs;
    if(!ws||ws.root!==d.repositories?.[i]||!Array.isArray(argv)||check?.code!==1||check.signal||check.origin?.attemptId!==a.id||
       check.origin.runId!==run.id||!commit(check.snapshotId)||receipt?.schema!=='darwin-command-inputs/v1'||receipt.cwd!==ws.path||
       receipt.argvDigest!==hash(argv)||hash(check.argv)!==hash(argv)||hash([d.snapshotId,d.materialDigest??null,a.basis??null,[check.snapshotId,argv]])!==o.basisDigest)return;
    // A business checkout can invoke a completely separate registered tool. For
    // an executable CJS script the command owner observed its own bytes before
    // AND after execution. Verify those exact bytes cannot compile; never load
    // the module or execute its top level, dependencies, or another command.
    if(typeof argv[0]==='string' && argv[0]===receipt.tool?.path && argv[0].endsWith('.cjs') && check.stderr?.startsWith(argv[0]+':') && /\nSyntaxError: [^\n]+/.test(check.stderr)) {
      const matches=targetsOf(this.config).filter(t=>t?.sourceProject===o.project && ['darwin','skill','plugin'].includes(t.type) &&
        typeof t.repositoryRoot==='string' && within(t.repositoryRoot,argv[0]) && attributionFileAllowed(this.config,t,t.repositoryRoot,relative(t.repositoryRoot,argv[0])));
      if(matches.length!==1)return;
      const root=matches[0].repositoryRoot,path=relative(root,argv[0]),version=receipt.tool.sha256,text=attributionFileText(this.config,matches[0],root,argv[0],version);
      const entry=text&&nodeEntry(text);
      if(!entry || !(Number(receipt.tool.stat?.mode)&0o111))return;
      const faultDigest=confirmedParserFault(text,argv[0],path,check.stderr);
      return faultDigest && {root,path,entry,observedVersion:version,faultDigest};
    }
    if(argv.length!==3||argv[1]!=='--check'||typeof argv[2]!=='string'||!(/\.[cm]js$/.test(argv[2]))||receipt.tool?.path!==realpathSync(process.execPath))return;
    const file=resolve(ws.path,argv[2]);if(!within(ws.path,file) || !check.stderr?.startsWith(file+':') || !/\nSyntaxError: [^\n]+/.test(check.stderr))return;
    const path=relative(ws.path,file),target=this.target(o.project,ws.root),version=s.fileHash;
    if(!target || !version || !Number.isSafeInteger(check.startedAt))return;
    // A check can witness its argument, not every file in the batch snapshot.
    const text=attributionFileText(this.config,target,ws.root,file,version,ws.path,check.startedAt);
    const locus=confirmedParserFault(text,file,path,check.stderr);if(!locus)return;
    const business=target.type==='business',faultDigest=business?hash(['node-syntax/v1',path,version]):locus;
    const blocking=business && d.acceptancePlans?.[i]?.commands?.some(c=>c.runner===path && c.runnerHash===version && c.scenarios?.length);
    return {root:ws.root,workspace:ws.path,path,observedVersion:version,faultDigest,blocking};
  }
  verify(s,suggestion) {
    if(!this.accepted(s)||!['business','tool'].includes(suggestion))return;
    // A validated acceptance report establishes a mismatch, not its cause:
    // the exact same service/commit/response can be correct for missing data.
    const proof=this.syntax(s);if(!proof?.root)return;
    const config=this.config, {d,o}=s, acceptanceRef=findingAcceptanceRef(d);
    const t=this.target(o.project,proof.root);if(!t)return;
    const business=t.type==='business';if((business?'business':'tool')!==suggestion)return;
    if(proof.path && !attributionFileAllowed(config,t,proof.root,proof.path,proof.workspace))return;
    const attr={targetId:t.targetId,targetType:t.type,targetProject:t.project,repositoryDigest:t.repositoryDigest,
      observedVersion:proof.observedVersion,faultDigest:proof.faultDigest,basisDigest:o.basisDigest,acceptanceRef};
    const req={sourceProject:o.project,targetId:t.targetId,type:t.type,project:t.project,repositoryDigest:t.repositoryDigest,action:'repair'};
    // Non-membership in a plan alone is NOT evidence of unrelatedness. Require
    // the owner's explicit exclusion for this exact fault and adopted scope.
    const separate=t.separateFindings?.some(x=>x?.acceptanceRef===acceptanceRef && x.faultDigest===proof.faultDigest);
    const owner=!business?'independent_repair':proof.blocking?'original_delivery':separate?'independent_repair':null;
    const grant=owner && deliveryTargetGrant(config,{...req,...(!business&&proof.path?{paths:[proof.path]}:{})});
    if(grant&&business&&owner==='independent_repair'&&config.configPath&&t.executor){
      // The parent's host-created worktree names the revision at the finding,
      // not the project's default branch when the child happens to start.
      const ws=d.workspaces[o.origin.repoIndex],base=s.a.findingCheck.sourceBase;
      if(commit(base))try{
        const text=attributionFileText(config,t,proof.root,resolve(ws.path,proof.path),proof.observedVersion,ws.path);
        if(typeof text==='string'&&ws.root===proof.root){
          const blob=createHash(base.length===40?'sha1':'sha256').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
          const entry=git(proof.root,['ls-tree','--format=%(objectmode) %(objecttype) %(objectname)',base,'--',proof.path]);if(entry===`100644 blob ${blob}`||entry===`100755 blob ${blob}`)proof.base=base;
        }
      }catch{/* No witnessed independent baseline: retain the finding without a writer. */}
    }
    if(!business && !proof.path)return; // no way to verify the tool scope
    const targetDigest=hash(t), bound=prepareAttributionRepository(config,t,proof.root);if(!bound)return;
    const current=(who,roomEvidence)=>bound() && this.localCurrent(s,t,targetDigest,who,acceptanceRef,roomEvidence);
    const roomEvidence=!business&&d.executionMode==='room/v1'?toolRoomBasis(s):undefined;
    return {attr,owner,grant,proof,check:(claim=false)=>current(claim?owner:null),dispatchBusiness:business&&!!config.configPath&&!!t.executor,
      ...(!business&&{toolCurrent:()=>roomEvidence!==null && current(owner,roomEvidence),syntaxRegression:blob=>syntaxRegression(o,proof,blob)})};
  }
  localCurrent(source,target,targetDigest,owner,acceptanceRef,roomEvidence) {
    const now=this.source(source.o.eventKey);
    if(!this.accepted(now)||(roomEvidence===undefined?now.d.revision!==source.d.revision:toolRoomBasis(now)!==roomEvidence)||now.a?.revision!==source.a?.revision||now.artifact?.revision!==source.artifact?.revision ||
        findingAcceptanceRef(now.d)!==acceptanceRef || !attributionPolicyCurrent(this.config,[now.o.project,target.project]))return false;
    const targets=this.config.deliveryEvolution.targets?.filter(t=>t?.sourceProject===now.o.project&&t.repositoryDigest===target.repositoryDigest);
    if(targets?.length!==1 || hash(targets[0])!==targetDigest)return false;
    if(owner!=='original_delivery')return true;
    const {d,a}=now,room=d.executionMode==='room/v1';
    return d.active && !['paused','completed','cancelled','abandoned'].includes(d.state) && a?.generation===d.ownershipGeneration &&
      d.decisions?.some(x=>x.implementationAuthorized===true && x.snapshotId===d.snapshotId && (!room || x.designDigest)) &&
      (!room || d.implementationApproval?.basis===roomBasis(d)) && this.db.ownership.valid(d.sourceKey,'workflow',d.id,d.ownershipGeneration);
  }
  adoptClaim(f,key){
    if(f.progress!=='claimed'||key!==f.claimEventKey)return;
    if(f.targetType!=='business'){
      if(this.db.store.db.isTransaction)throw Error('Tool adoption must start outside a transaction');
      const tools=this.w.g?.evolution?.tools;
      if(tools && this.config.configPath && !tools.job(f.repairRef))tools.adopt(f,this,this.verify(this.source(key),'tool'));
      return;
    }
    if(this.db.store.businessOwner(f.repairRef))return;
    const source=this.source(key),p=this.verify(source,'business');if(!p?.dispatchBusiness||!p.grant||p.owner!==f.owner||p.grant.policyDigest!==f.repairPolicyDigest||hash(p.attr)!==hash(source.o.attribution))return;
    const link=this.db.atomic(()=>{if(!p.check(true)||this.db.store.businessOwner(f.repairRef)||this.f.finding(f.id)?.revision!==f.revision)return;return this.w.business.claim(f,source,p.proof);},writeOptions);if(link)this.w.business.after(link);
  }
  route(key,suggestion,valid=()=>true) {
    if(this.db.store.db.isTransaction)throw Error('Attribution must start outside a transaction');
    const source=this.source(key), proof=this.verify(source,suggestion);if(!proof)return;
    const {attr,owner,grant}=proof;
    // Linking produces the stable finding ID needed for a tool grant. This
    // transaction can commit even if the gateway stops before the claim.
    const linked=this.db.atomic(()=>{
      if(!valid()||!proof.check())return;
      const original=this.f.observation(key);if(original.findingId && hash(original.attribution)!==hash(attr))return;
      return this.f.attribute(key,attr);
    },writeOptions);
    if(linked?.status!=='linked')return;
    const f=linked.finding;if(f.owner!=='pending'){if(f.claimEventKey===key)this.adoptClaim(f,key);return f;}if(!owner||!grant)return f;
    const op={kind:'claim',findingId:f.id,revision:f.revision,owner,evidenceKey:key};
    let link;const claimed=this.db.atomic(()=>{
      // Re-read only AFTER the outer BEGIN IMMEDIATE. No Git/provider calls
      // here; Store consumes the prepared proof only for this exact CAS.
      if(!valid()||!proof.check(true))return this.f.finding(f.id);
      const o=this.f.observation(key),current=this.f.finding(f.id);
      if(o?.findingId!==f.id||current.owner!=='pending'||current.revision!==f.revision)return current;
      const outcome=this.f.claim(f.id,f.revision,owner,key);
      if(outcome.claimed&&proof.dispatchBusiness)link=this.w.business.claim(outcome.finding,{...source,o},proof.proof);
      return outcome.finding;
    },{deliveryFindings:true,prepareFindingWrite:op});
    if(link)this.w.business.after(link);
    if(claimed?.targetType!=='business' && claimed?.claimEventKey===key)this.w.g?.evolution?.tools?.adopt(claimed,this,proof);
    return claimed;
  }
}
