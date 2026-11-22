import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fingerprint, within } from './evolution-policy.mjs';
import { loadConfig } from './config.mjs';
import { Store } from './store.mjs';
import { ExecutionOwnership, installationKeys } from '../packages/god-core/ownership.mjs';
import { WorkflowStore } from '../packages/god-workflow/store.mjs';
import { FindingRouting } from '../packages/god-workflow/finding-routing.mjs';
import { DeliveryEvolutionTools, toolPublicationSource } from './delivery-evolution-tools.mjs';
import { assertInstallationCompatible, packageCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { stableFileIdentity } from '../packages/god-core/file-identity.mjs';
import { releaseObservation, releasePaths, readReleaseJson, writeReleaseJson, verifyGodBuild } from './evolution-release.mjs';
import { readFormalPackage } from './delivery-evolution-executor.mjs';
import { materializeLegacyDarwinZip } from './delivery-evolution-native-build.mjs';
import { assertFormalPublicationGrant, formalInstallationPackage, formalCall, formalHash, publicationTransport, readFormalBytes, requirePublication as require } from './delivery-evolution-channel.mjs';

function localFile(root, declared) {
  const file=join(root,declared);
  require(within(root,file) && realpathSync(file)===file && lstatSync(file).isFile(),'formal_instance_file_invalid');
  return file;
}

export async function inspectFormalPackage(config, binding, kind, commit, output, regression, {directory,assertionDigest:reference,contentsDigest,inputs}={}) {
  const artifactDigest=output.digest;
  if(kind!=='darwin'){
    require(output.size<=1024*1024 && artifactDigest===regression.sha256,'formal_package_assertion_changed');
    return {artifactDigest,manifestDigest:fingerprint(['cli/v1',output.size,artifactDigest])};
  }
  const parent=directory??publicationTransport(config);
  try {
    const members=inputs && [];
    const bundle=await materializeLegacyDarwinZip(output,parent,members);
    const {codeRoot,assertionPath}=binding.instance;
    const buildPath=join(codeRoot,'build.json'), buildFile=localFile(bundle,buildPath);
    require(lstatSync(buildFile).size<=8*1024*1024,'formal_package_manifest_invalid');
    const launcher=localFile(bundle,binding.instance.launcher), assertion=localFile(bundle,assertionPath);
    const verified=verifyGodBuild(buildFile,commit);
    require(verified.version===binding.version.replace(/^v/,''),'formal_package_version_changed');
    const runtime=localFile(bundle,binding.instance.runtime), assertionDigest=stableFileIdentity(assertion).sha256;
    const {sourceFiles,sourceDigest}=verified;
    require(verified.buildFormat===2 && sourceFiles && Object.hasOwn(sourceFiles,regression.path) && sourceFiles[regression.path]===regression.sha256 &&
      fingerprint(JSON.stringify(sourceFiles))===sourceDigest && assertionPath.startsWith(codeRoot+'/bin/') &&
      /\.(?:mjs|cjs)$/.test(assertionPath),'formal_package_assertion_changed');
    if(reference!==undefined)require(formalHash(reference) && assertionDigest===reference,'formal_package_assertion_changed');
    if(inputs){
      const staged=new Map(inputs.map(input=>[input.path,input.sha256]));
      require(formalHash(reference) && Object.entries(sourceFiles).every(([path,digest])=>formalHash(digest) && staged.get(path)===digest),
        'formal_package_assertion_changed');
      require(formalHash(contentsDigest),'formal_archive_reference_unverified');
      // Only materialized entries contribute. The assertion bytes and revision
      // have already been compared independently, and builtAt is packaging time.
      const {builtAt,revision,...metadata}=JSON.parse(readFormalBytes(buildFile,8*1024*1024));
      const metadataDigest=fingerprint(metadata), contents=createHash('sha256');
      members.sort(([a],[b])=>a<b?-1:a>b?1:0);
      for(const [name,type,mode,digest] of members){
        const payload=name==='Darwin.app/'+assertionPath?null:name==='Darwin.app/'+buildPath?metadataDigest:digest;
        contents.update(JSON.stringify([name,type,mode,payload])).update('\n');
      }
      require(contents.digest('hex')===contentsDigest,'formal_archive_contents_changed');
    }
    const manifest={artifactDigest,manifestDigest:verified.treeHash,launcherDigest:stableFileIdentity(launcher).sha256,
      runtimeDigest:stableFileIdentity(runtime).sha256,assertionDigest,source:{path:regression.path,digest:regression.sha256},
      ...(inputs&&{verifiedInputs:fingerprint(inputs),verifiedArchive:contentsDigest})};
    return directory ? {...manifest,bundle} : manifest;
  } finally {if(!directory)rmSync(parent,{recursive:true,force:true});}
}

export function assertFormalDestination(context) {
  const destination=context.binding.instance.destination;
  if(context.kind==='darwin')return;
  const current=lstatSync(destination,{throwIfNoEntry:false});
  require(!current || current.isFile() && fingerprint(readFormalBytes(destination,1024*1024))===context.regression.observedVersion,
    'formal_install_destination_changed');
}

function instanceFacts(install, manifest, binding) {
  return {installationId:install.operationId, instanceId:install.binding.instanceId, targetId:install.binding.targetId, version:install.expectedVersion,
    mergeCommit:install.binding.mergeCommit, artifactDigest:install.binding.artifactDigest, manifestDigest:manifest.manifestDigest,
    ...(binding.instance.serviceId&&{serviceId:binding.instance.serviceId})};
}

function runningFile(receipt, file, digest) {
  const actual=stableFileIdentity(file);
  require(receipt?.path===actual.resolved && receipt.dev===actual.stat.dev && receipt.ino===actual.stat.ino &&
    receipt.sha256===actual.sha256 && actual.sha256===digest,'formal_instance_wrong_runtime');
}

function priorInstance(context) {
  const {kind,binding}=context, instance=binding.instance, root=instance.destination;
  if(kind!=='darwin'){
    if(!lstatSync(root,{throwIfNoEntry:false}))return;
    const digest=fingerprint(readFormalBytes(localFile(dirname(root),posix.basename(root))));
    return {version:digest,launcherDigest:digest};
  }
  // Some old installs have no verifiable manifest. They can still be upgraded,
  // but a terminal failure cannot cite them as a proven restored version.
  try {
    require(realpathSync(root)===root,'formal_instance_wrong_runtime');
    const file=localFile(root,join(instance.codeRoot,'build.json'));
    const identity=JSON.parse(readFormalBytes(file,8*1024*1024));
    require(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(identity.revision) && typeof identity.version==='string','formal_instance_wrong_runtime');
    const build=verifyGodBuild(file,identity.revision);
    return {version:build.version,commit:build.revision,manifestDigest:build.treeHash,
      launcherDigest:stableFileIdentity(localFile(root,instance.launcher)).sha256,
      runtimeDigest:stableFileIdentity(localFile(root,instance.runtime)).sha256};
  } catch { return; }
}

function installationFailureRequest(config, observed, facts, leases, manifest, launcherMatches) {
  const {paths,receipt:worker}=observed;
  const request=JSON.parse(readFormalBytes(paths.request,65536)), requestDigest=fingerprint(request);
  const admission=readFormalBytes(paths.admission,32).toString('ascii');
  // An exited worker with exclusive admission can prove its request before the
  // parent persists a launcher. Older receipts still need the matching parent.
  require(request?.formal===true && request.id===facts.installationId && request.workspace===paths.dir && request.configPath===config.configPath &&
    request.bindingDigest===facts.bindingDigest && request.manifestDigest===facts.manifestDigest && request.assertionDigest===manifest.assertionDigest &&
    (Object.hasOwn(worker,'requestDigest')?worker.requestDigest===requestDigest:launcherMatches) &&
    admission===String(worker.pid) && leases.length>0 && fingerprint(request.leases)===facts.leaseDigest &&
    worker.generation===facts.generation && worker.leaseDigest===facts.leaseDigest,'formal_install_failure_unconfirmed');
  return requestDigest;
}

function terminalInstallationFailure(context, finished, receipt, facts, leases, requestDigest) {
  const {binding,kind}=context, instance=binding.instance, root=instance.destination;
  const prior=finished.prior, restored=receipt.restored;
  require(fingerprint(leases.map(([key])=>key))===fingerprint(installationKeys([root])) &&
    Object.entries(facts).every(([key,value])=>receipt[key]===value) &&
    receipt.terminal===true && receipt.noPendingActivation===true && formalHash(receipt.failureProof) &&
    prior && restored?.version===prior.version && restored.runningRoot===root &&
    (kind==='darwin' ? prior.version!==facts.version.replace(/^v/,'') && prior.manifestDigest!==facts.manifestDigest : prior.launcherDigest!==facts.artifactDigest) &&
    Number.isSafeInteger(receipt.completedAt) && receipt.completedAt>=finished.startedAt &&
    Number.isSafeInteger(restored.healthyAt) && restored.healthyAt>=receipt.completedAt &&
    restored.healthyAt<=Date.now() && Date.now()-restored.healthyAt<=30000 && formalHash(restored.healthProof),
    'formal_install_failure_unconfirmed');
  const current=priorInstance(context);
  require(current && fingerprint(current)===fingerprint(prior),'formal_install_failure_unconfirmed');
  if(kind==='darwin'){
    require(restored.commit===prior.commit && restored.manifestDigest===prior.manifestDigest &&
      restored.loadedCodeRoot===join(root,instance.codeRoot) && realpathSync(restored.loadedCodeRoot)===restored.loadedCodeRoot,
      'formal_install_failure_unconfirmed');
    runningFile(restored.launcher,localFile(root,instance.launcher),prior.launcherDigest);
    runningFile(restored.runtime,localFile(root,instance.runtime),prior.runtimeDigest);
  }else runningFile(restored.launcher,localFile(dirname(root),posix.basename(root)),prior.launcherDigest);
  return {failed:true,leases,evidence:{facts,requestDigest,restored:prior,completedAt:receipt.completedAt,
    failureProof:receipt.failureProof,healthProof:restored.healthProof,healthyAt:restored.healthyAt}};
}

export async function inspectFormalInstance(config, context, install, manifest, leases) {
  const {binding,pins,kind}=context;
  const observed=releaseObservation(config,install.operationId), finished=observed.receipt;
  const launcherExists=lstatSync(observed.paths.launcher,{throwIfNoEntry:false});
  const launcherMatches=observed.launcher?.id===install.operationId && observed.launcher.pid===finished?.pid;
  require(observed.alive===false && finished?.id===install.operationId && finished.commit===install.binding.mergeCommit &&
    finished.bindingDigest===install.bindingDigest && Number.isSafeInteger(finished.startedAt) &&
    (!launcherExists || launcherMatches),'formal_installation_unconfirmed');
  const facts=instanceFacts(install,manifest,binding);
  const original=leases && {...facts,bindingDigest:install.bindingDigest,generation:install.generation,leaseDigest:fingerprint(leases)};
  if(original && finished.state==='failed' && finished.nonSubmission==='before_activation'){
    // Target drift may be the reason for refusal. Only the frozen request and
    // the original owner's still-held generations govern a no-activation release.
    const requestDigest=installationFailureRequest(config,observed,original,leases,manifest,launcherMatches);
    require(Number.isSafeInteger(finished.finishedAt) && finished.finishedAt>=finished.startedAt && finished.finishedAt<=Date.now() &&
      typeof finished.reason==='string' && /^\w{1,80}$/.test(finished.reason),'formal_install_failure_unconfirmed');
    return {failed:true,leases,evidence:{facts:original,requestDigest,nonSubmission:finished.nonSubmission,reason:finished.reason,completedAt:finished.finishedAt}};
  }
  require(['installing','installed'].includes(finished.state),'formal_installation_unconfirmed');
  // This fixed staging directory cannot be in use after the original group ends.
  rmSync(join(observed.paths.dir,'activation'),{recursive:true,force:true});
  const {receipt}=await formalCall(config,binding,pins,'instance','inspect',original??facts);
  if(original && receipt.outcome==='failed'){
    const requestDigest=installationFailureRequest(config,observed,original,leases,manifest,launcherMatches);
    return terminalInstallationFailure(context,finished,receipt,original,leases,requestDigest);
  }
  const destination=binding.instance.destination;
  require(Object.entries(facts).every(([key,value])=>receipt[key]===value) && (receipt.runningRoot===destination) &&
    typeof receipt.activationId==='string' && /^[\w.-]{1,160}$/.test(receipt.activationId) &&
    Number.isSafeInteger(receipt.activatedAt) && receipt.activatedAt>=finished.startedAt && (finished.finishedAt===undefined || receipt.activatedAt<=finished.finishedAt) &&
    Number.isSafeInteger(receipt.healthyAt) && receipt.healthyAt>=Math.max(finished.finishedAt??0,receipt.activatedAt) && receipt.healthyAt<=Date.now() && Date.now()-receipt.healthyAt<=30000 &&
    formalHash(receipt.healthProof),'formal_instance_unverified');
  if(kind==='darwin'){
    require(realpathSync(destination)===destination && receipt.loadedCodeRoot===join(destination,binding.instance.codeRoot) &&
      realpathSync(receipt.loadedCodeRoot)===receipt.loadedCodeRoot,'formal_instance_wrong_runtime');
    runningFile(receipt.launcher,localFile(destination,binding.instance.launcher),manifest.launcherDigest);
    runningFile(receipt.runtime,localFile(destination,binding.instance.runtime),manifest.runtimeDigest);
    require(manifest.source?.path===context.regression.path && manifest.source.digest===context.regression.sha256,'formal_package_assertion_changed');
    runningFile(receipt.assertion,localFile(destination,binding.instance.assertionPath),manifest.assertionDigest);
    const build=verifyGodBuild(localFile(destination,join(binding.instance.codeRoot,'build.json')),install.binding.mergeCommit);
    require(build.treeHash===manifest.manifestDigest,'formal_instance_wrong_bytes');
  }else require(receipt.loadedLauncher===destination && fingerprint(readFormalBytes(destination))===manifest.artifactDigest,'formal_instance_wrong_bytes');
  return {facts,activationId:receipt.activationId,activatedAt:receipt.activatedAt,healthProof:receipt.healthProof,healthyAt:receipt.healthyAt,
    ...(kind==='darwin'&&{running:{launcher:receipt.launcher.path,runtime:receipt.runtime.path,codeRoot:receipt.loadedCodeRoot,
      filesDigest:fingerprint([receipt.launcher,receipt.runtime,receipt.assertion])}})};
}

export async function verifyFormalFault(config, context, verification, installation, observed, manifest, authorize) {
  const {binding,pins,kind,regression}=context, destination=binding.instance.destination;
  const darwin=kind==='darwin', file=darwin?localFile(destination,binding.instance.assertionPath):destination;
  const bytes=readFormalBytes(file,darwin?8*1024*1024:1024*1024), digest=fingerprint(bytes);
  require(digest===(darwin?manifest.assertionDigest:manifest.artifactDigest),'formal_assertion_wrong_bytes');
  require(regression.schema==='node-stdin-check/v2' && (darwin || regression.invocation==='node-check' || regression.invocation==='direct' &&
    !!(lstatSync(file).mode & 0o111) && bytes.toString('utf8').split('\n',1)[0]===regression.entry),'formal_assertion_unavailable');
  const facts={...observed.facts,operationId:verification.operationId,activationId:observed.activationId,activationTime:observed.activatedAt,assertionFile:file,
    assertionDigest:fingerprint(regression),faultDigest:regression.faultDigest,assertionBytes:digest,...(darwin&&{reviewedSource:manifest.source.path,reviewedBytes:manifest.source.digest})};
  // For a bundled app the reviewed source digest and the actually loaded
  // bundle are separate. The authorized instance must also attest the original
  // bounded assertion on this activation; a parser pass alone cannot close it.
  const {receipt}=await formalCall(config,binding,pins,'instance','assert',facts,{authorize});
  const mode=darwin?(file.endsWith('.cjs')?'commonjs':'module'):regression.mode;
  const parsed=spawnSync(process.execPath,['--input-type='+mode,'--check','-'],{input:bytes,cwd:'/',env:{LC_ALL:'C'},timeout:3000,maxBuffer:65536});
  require(Object.entries(facts).every(([key,value])=>receipt[key]===value) && typeof receipt.passed==='boolean' &&
    Number.isSafeInteger(receipt.checkedAt) && receipt.checkedAt>=observed.healthyAt && receipt.checkedAt<=Date.now() && formalHash(receipt.assertionProof) &&
    !parsed.error && [0,1].includes(parsed.status) && parsed.signal===null,'formal_assertion_unconfirmed');
  const after=await inspectFormalInstance(config,context,installation,manifest);
  require(after.activationId===observed.activationId && after.activatedAt===observed.activatedAt &&
    after.running?.filesDigest===observed.running?.filesDigest,'formal_assertion_activation_changed');
  return {facts,passed:receipt.passed && parsed.status===0,assertionProof:receipt.assertionProof,checkedAt:receipt.checkedAt,
    healthProof:observed.healthProof,healthyAt:observed.healthyAt,...(observed.running&&{running:observed.running})};
}

export async function executeFormalInstallation(requestPath) {
  const request=readReleaseJson(requestPath);
  const config=loadConfig(request.configPath,{},false), paths=releasePaths(config,request.id);
  require(realpathSync(requestPath)===paths.request,'formal_install_request_changed');
  const store=new Store(config.stateDir,config), ownership=new ExecutionOwnership(store);
  const tools=new DeliveryEvolutionTools({store,config}), routing=new FindingRouting({db:new WorkflowStore(store),config});
  const startedAt=Date.now();
  try {
    const owned=()=>{
      const operation=store.deliveryFindings.operation(request.id), finding=operation && store.deliveryFindings.finding(operation.repairRef.slice(7));
      const job=finding && store.runRecord('tool-'+finding.repairRef)?.toolRepair;
      const context=job?.installationPublication??job?.publication;
      const leases=ownership.installations().filter(row=>row.owner_kind==='tool-installation' && row.owner_id===request.id);
      require(request.formal===true && context?.ref===operation?.repairRef && operation?.step==='install' &&
        ['intent','unknown'].includes(operation.state) && operation.bindingDigest===request.bindingDigest && leases.length>0 &&
        fingerprint(leases.map(row=>[row.resource_key,row.generation]).sort())===fingerprint(request.leases),'formal_install_request_changed');
      return {operation,context,finding,leases};
    };
    const {operation,context}=owned();
    const current=()=>{
      const live=owned();
      require(fingerprint(live.context)===fingerprint(context) && readReleaseJson(join(dirname(paths.dir),'control.json'))?.paused!==true &&
        toolPublicationSource(routing,context.evidenceKey)===context.source && tools.handoff(operation.repairRef,{formal:true,github:context.binding.kind==='github'})?.commit===context.commit &&
        fingerprint(live.leases.map(row=>row.resource_key).sort())===fingerprint(installationKeys([context.binding.instance.destination])),
        'formal_install_authority_changed');
      assertFormalPublicationGrant(config,live.finding,context,live.operation);
      if(context.kind==='darwin' || context.binding.kind==='github'){
        const publish=store.deliveryFindings.latestOperation(context.ref,context.binding.kind==='github'?'push':'publish');
        const manifest=formalInstallationPackage(store,context,publish,live.operation.binding.artifactDigest);
        require(manifest.manifestDigest===request.manifestDigest && manifest.assertionDigest===request.assertionDigest,'formal_install_request_changed');
      }
    };
    const leaseDigest=fingerprint(request.leases), generation=operation.generation;
    const base={id:request.id,pid:process.pid,commit:operation.binding.mergeCommit,bindingDigest:operation.bindingDigest,
      requestDigest:fingerprint(request),startedAt,generation,leaseDigest};
    // Reserve the original worker before writing any receipt, even a refusal.
    // This marker is not permission to activate or evidence of an activation.
    writeFileSync(paths.admission,String(process.pid),{flag:'wx',mode:0o600});
    let attempted=false;
    try {
      current();
      writeReleaseJson(paths.receipt,{...base,state:'installing'});
      const output=readFormalPackage(join(paths.dir,'channel.package'),{expected:operation.binding.artifactDigest});
      require(context.kind!=='darwin' || formalHash(request.assertionDigest),'formal_package_assertion_changed');
      const directory=join(paths.dir,'activation');
      mkdirSync(directory,{mode:0o700});
      const manifest=await inspectFormalPackage(config,context.binding,context.kind,operation.binding.mergeCommit,output,context.regression,
        {directory,assertionDigest:request.assertionDigest});
      require(manifest.manifestDigest===request.manifestDigest,'formal_install_manifest_changed');
      if(context.kind==='darwin'){
        const instance=context.binding.instance;
        const prior=lstatSync(instance.destination,{throwIfNoEntry:false});
        require(!prior || prior.isDirectory() && realpathSync(instance.destination)===instance.destination,'formal_install_destination_changed');
        const candidate=packageCompatibility(join(manifest.bundle,instance.codeRoot));
        const previous=prior ? packageCompatibility(join(instance.destination,instance.codeRoot)) : undefined;
        assertInstallationCompatible(config.stateDir,candidate,previous);
      }
      let prior;
      await formalCall(config,context.binding,context.pins,'instance','activate',{
        ...instanceFacts(operation,manifest,context.binding),bindingDigest:operation.bindingDigest,generation,leaseDigest,
        destination:context.binding.instance.destination,...(manifest.bundle&&{bundle:manifest.bundle}),
      },{inputPackage:output,directory,grouped:true,authorize:()=>{
        prior=priorInstance(context);
        current();assertFormalDestination(context);
        if(prior)writeReleaseJson(paths.receipt,{...base,state:'installing',prior});
        attempted=true;
      }});
      writeReleaseJson(paths.receipt,{...base,state:'installed',prior,finishedAt:Date.now()});
    } catch(error) {
      if(!attempted)writeReleaseJson(paths.receipt,{...base,state:'failed',nonSubmission:'before_activation',finishedAt:Date.now(),
        reason:typeof error.code==='string' && /^\w{1,80}$/.test(error.code)?error.code:'formal_install_preparation_failed'});
      throw error;
    }
  } finally {store.close();}
}
