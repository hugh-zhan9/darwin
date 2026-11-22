import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { githubPublicationReader } from '../packages/god-core/runtime-compat.mjs';
import { stableFileIdentity } from '../packages/god-core/file-identity.mjs';
import { fingerprint, relativeFile, within } from './evolution-policy.mjs';
import { evolutionReleases } from './evolution-release.mjs';
import { runEvolutionCommand } from './evolution-command.mjs';
import { readFormalPackage } from './delivery-evolution-executor.mjs';
import { attributionPolicyCurrent, deliveryTargetGrant, prepareAttributionPolicy, prepareDeliveryGrant, githubRepository, githubReleaseRef, githubInstanceScope, toolPublicationScope } from './delivery-evolution-policy.mjs';
import { isSensitiveWorkspacePath } from './workspace.mjs';

export const formalHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const name = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value);
const object = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const version = value => typeof value === 'string' && /^v?\d{1,10}\.\d{1,10}\.\d{1,10}(?:-(?:alpha|beta|rc)\.\d{1,8})?$/.test(value);
export function requirePublication(ok, code) {
  if (!ok) throw Object.assign(Error(code), { code });
}
const required = requirePublication;
const path = value => typeof value === 'string' && isAbsolute(value) && resolve(value) === value;
const ordinary = value => typeof value === 'string' && relativeFile(value) === value &&
  value.length <= 512 && value.split('/').every(part => /^[\w.-]+$/.test(part) && part.toLowerCase() !== '.git') && !isSensitiveWorkspacePath(value);
const provider = value => value && path(value.entry) && formalHash(value.sha256);

const buildInputs = inputs => Array.isArray(inputs) && inputs.length > 0 && inputs.length <= 512 && inputs.every(ordinary) &&
  inputs.every(p => p !== 'package' && !p.startsWith('package/')) && new Set(inputs.map(p => p.toLowerCase())).size === inputs.length;
const instance = (b, kind) => name(b.instanceId) && version(b.version) && provider(b.instance) && path(b.instance.destination) &&
  ordinary(b.instance.assertionPath) && (kind !== 'darwin' || name(b.instance.serviceId) && ordinary(b.instance.launcher) &&
    ordinary(b.instance.codeRoot) && ordinary(b.instance.runtime)) && buildInputs(b.buildInputs);

// Owner configuration supplies the actual branch, channel and instance adapters.
// The target's publication grant separately authorizes a digest of this binding.
export function formalBinding(config, finding) {
  if (!finding || !['darwin','skill','plugin'].includes(finding.targetType)) return;
  const bindings = config.deliveryEvolution?.formalPublications;
  if (!Array.isArray(bindings) || bindings.length > 256) return;
  const matches = bindings.filter(row => row?.targetId === finding.targetId && row.sourceProject === finding.claimSourceProject);
  if (!matches.length) return;
  required(matches.length === 1, 'formal_binding_ambiguous');
  const b = matches[0];
  if (b.kind === 'github') {
    required([b.targetId,b.sourceProject].every(name) && githubRepository(b.remote) && githubReleaseRef(b.releaseRef) &&
      object(b.expectedOldHead),
    'formal_binding_invalid');
    return b;
  }
  required([b.targetId,b.sourceProject,b.remoteId,b.channelId,b.instanceId].every(name) &&
    typeof b.releaseRef === 'string' && /^refs\/heads\/[\w./-]{1,160}$/.test(b.releaseRef) && !b.releaseRef.includes('..') && !b.releaseRef.includes('//') &&
    object(b.expectedOldHead) && [b.branch,b.channel].every(provider) && instance(b,finding.targetType),
    'formal_binding_invalid');
  return b;
}

// Adding a deployment must never rewrite the already verified push envelope.
export const githubPushBinding = ({deployment,...binding}) => binding;
function githubInstallationRequest(finding,scope) {
  return {sourceProject:finding.claimSourceProject,project:finding.targetProject,type:finding.targetType,
    targetId:finding.targetId,repositoryDigest:finding.repositoryDigest,action:'install',publication:scope};
}
export function githubInstanceBinding(config,finding,context,push) {
  const binding=formalBinding(config,finding), deployment=binding?.deployment;
  if(!deployment)return;
  const keys=['instanceId','instance','version','buildInputs','builder','pushOperationId','commit','receiptDigest'];
  required(binding.kind==='github' && fingerprint(githubPushBinding(binding))===context.common.githubBindingDigest &&
    Object.keys(deployment).length===keys.length && keys.every(key=>Object.hasOwn(deployment,key)) && instance(deployment,context.kind) &&
    provider(deployment.builder) && deployment.builder.entry!==deployment.instance.entry &&
    deployment.pushOperationId===push.operationId && deployment.commit===context.commit && deployment.receiptDigest===push.receipt.receiptDigest,
    'formal_instance_binding_invalid');
  const scope=githubInstanceScope(binding,deployment,fingerprint(deployment));
  const grant=deliveryTargetGrant(config,githubInstallationRequest(finding,scope));
  required(grant,'formal_instance_grant_changed');
  return {binding:{...context.binding,...deployment}, deployment:{scope,policyDigest:grant.policyDigest,receiptDigest:deployment.receiptDigest}};
}
export const githubInstanceOperation = ({deployment}) => deployment && ({instanceBindingDigest:deployment.scope.bindingDigest,
  instancePolicyDigest:deployment.policyDigest,pushReceiptDigest:deployment.receiptDigest});

function publicationGrantRequest(finding,binding) {
  return {sourceProject:finding.claimSourceProject,project:finding.targetProject,type:finding.targetType,
    targetId:finding.targetId,repositoryDigest:finding.repositoryDigest,action:'publish',publication:{
      ...toolPublicationScope(binding),bindingDigest:fingerprint(binding),
    }};
}
export function formalPublicationGrant(config,finding,binding) {
  return deliveryTargetGrant(config,publicationGrantRequest(finding,binding.kind==='github'?githubPushBinding(binding):binding));
}

function publicationGrantBinding(config,finding,context,operation) {
  const configured=formalBinding(config,finding), common=context.common;
  const binding=configured?.kind==='github'?githubPushBinding(configured):configured;
  const {deployment}=context;
  const live=deployment && configured?.deployment;
  const instanceBinding=githubInstanceOperation(context);
  const expected={...common,...instanceBinding};
  required(binding && config.deliveryEvolution?.enabled===true && finding.owner==='independent_repair' &&
    finding.repairRef===context.ref && finding.claimEventKey===context.evidenceKey && finding.targetType===context.kind &&
    finding.targetId===common.targetId && finding.repositoryDigest===common.repositoryDigest &&
    fingerprint(binding)===(common.githubBindingDigest??common.channelBindingDigest) &&
    (deployment ? live && fingerprint(live)===deployment.scope.bindingDigest &&
      fingerprint(githubInstanceScope(binding,live,deployment.scope.bindingDigest))===fingerprint(deployment.scope) &&
      fingerprint({...binding,...live})===fingerprint(context.binding) : fingerprint(context.binding)===fingerprint(binding)) &&
    (!operation || operation.repairRef===context.ref && operation.expectedVersion===(operation.step==='push'?context.commit:context.binding.version) &&
      Object.entries(expected).every(([key,value])=>operation.binding[key]===value) &&
      (!deployment || operation.binding.instanceId===deployment.scope.instanceId && operation.binding.mergeCommit===context.commit)), 'formal_publication_grant_changed');
  return {request:deployment?githubInstallationRequest(finding,deployment.scope):publicationGrantRequest(finding,binding),
    digest:deployment?.policyDigest??common.policyDigest};
}

// New writes need both the current owner grant and the frozen operation's
// authority. Inspecting an existing operation intentionally does not call this.
export function assertFormalPublicationGrant(config,finding,context,operation) {
  const {request,digest}=publicationGrantBinding(config,finding,context,operation);
  const grant=deliveryTargetGrant(config,request);
  required(grant?.policyDigest===digest && formalHash(digest) &&
    attributionPolicyCurrent(config,[finding.claimSourceProject,finding.targetProject]),'formal_publication_grant_changed');
}

// Prepare the same grant for a local conclusion, including the scope and
// index checked by ordinary authorization. Git runs only during preparation.
export function prepareFormalPublicationConclusion(config,finding,context,operation) {
  const {request,digest}=publicationGrantBinding(config,finding,context,operation), grant=prepareDeliveryGrant(config,request,{recheckPaths:true});
  const owner=prepareAttributionPolicy(config,[finding.claimSourceProject,finding.targetProject]);
  required(grant && owner && formalHash(digest),'formal_publication_grant_changed');
  return ()=>grant(request)?.policyDigest===digest && owner();
}

export const formalArchiveBuildBinding=(context,built)=>fingerprint(['delivery-formal-archive/v1',context.commit,context.tree,context.binding.version,
  context.deployments,built.merge,built.proof,built.manifest,...(context.deployment?[context.deployment.scope.bindingDigest]:[])]);

export function assertFormalArchiveBuild(context,built,mergeId,digest){
  if(context.kind!=='darwin')return;
  required(formalHash(mergeId) && built?.merge===mergeId && built.digest===digest && built.manifest?.artifactDigest===digest &&
    built.manifest.manifestDigest===built.manifestDigest && formalHash(built.proof) && formalHash(built.manifest.verifiedArchive) &&
    formalHash(built.manifest.verifiedInputs) && built.archiveBinding===formalArchiveBuildBinding(context,built),'formal_archive_reference_unverified');
}

export function formalPublishedManifest(store,op){
  required(op?.state==='verified','formal_publish_unconfirmed');
  const evidence=store.formalEvidence(op.operationId), manifest=evidence?.manifest;
  required(manifest && manifest.artifactDigest===op.binding.artifactDigest && manifest.manifestDigest===evidence.manifestDigest &&
    fingerprint([op.operationId,op.bindingDigest,op.expectedVersion,evidence])===op.receipt.receiptDigest,'formal_channel_manifest_changed');
  return manifest;
}

export function assertFormalPublishedArchive(store,context,publish,artifactDigest){
  const manifest=formalPublishedManifest(store,publish);
  if(context.kind==='darwin'){
    const merge=store.deliveryFindings.operations(context.ref).find(op=>op.step==='merge');
    const built=store.runRecord('tool-'+context.ref)?.toolRepair?.publicationBuild;
    required(publish.repairRef===context.ref && publish.expectedVersion===context.binding.version && publish.binding.mergeCommit===context.commit &&
      merge?.state==='verified' && merge.receipt.externalRef===context.commit && manifest.artifactDigest===artifactDigest,'formal_archive_reference_unverified');
    assertFormalArchiveBuild(context,built,merge.operationId,artifactDigest);
    required(fingerprint(manifest)===fingerprint(built.manifest),'formal_archive_reference_unverified');
  }
  return manifest;
}

export function assertGithubPush(store,context,push) {
  const evidence=push && store.formalEvidence(push.operationId), {remote,releaseRef,expectedOldHead}=context.binding;
  required(push?.step==='push' && push.minReader===githubPublicationReader && push.state==='verified' && push.repairRef===context.ref &&
    push.expectedVersion===context.commit && push.receipt.externalRef===context.commit && fingerprint(push.binding)===fingerprint(context.common) &&
    evidence?.head===context.commit && evidence.remote===remote && evidence.releaseRef===releaseRef && evidence.expectedOldHead===expectedOldHead &&
    evidence.approvedTree===context.tree && fingerprint([push.operationId,push.bindingDigest,push.expectedVersion,evidence])===push.receipt.receiptDigest &&
    (!context.deployment || context.deployment.scope.pushOperationId===push.operationId && context.deployment.receiptDigest===push.receipt.receiptDigest),
    'formal_git_push_unconfirmed');
  return push;
}

export function formalInstallationPackage(store,context,publication,artifactDigest) {
  if(context.binding.kind!=='github')return assertFormalPublishedArchive(store,context,publication,artifactDigest);
  const push=assertGithubPush(store,context,publication);
  const built=store.runRecord('tool-'+context.ref)?.toolRepair?.publicationBuild, manifest=built?.manifest;
  required(formalHash(artifactDigest) && built?.instanceBindingDigest===context.deployment?.scope.bindingDigest && built?.merge===push.operationId && built.digest===artifactDigest && manifest?.artifactDigest===artifactDigest &&
    manifest.manifestDigest===built.manifestDigest && formalHash(built.proof),'formal_build_manifest_changed');
  assertFormalArchiveBuild(context,built,push.operationId,artifactDigest);
  return manifest;
}

export function readFormalBytes(file, limit = 1024*1024) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, {bigint:true});
    required(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= BigInt(limit), 'formal_file_invalid');
    const bytes = Buffer.alloc(Number(stat.size)+1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd,bytes,offset,bytes.length-offset,offset);
      if (!n) break;
      offset += n;
    }
    const current = lstatSync(file, {bigint:true});
    required(offset === Number(stat.size) && realpathSync(file) === file && current.nlink === 1n &&
      ['dev','ino','size','ctimeNs'].every(key => stat[key] === current[key]), 'formal_file_changed');
    return bytes.subarray(0,offset);
  } finally { closeSync(fd); }
}

function checkedEntry(config, binding) {
  const {entry,sha256} = binding;
  const uid = process.getuid();
  required(provider(binding) && realpathSync(entry) === entry && Object.values(config.projects).every(root => !within(realpathSync(root),entry)), 'formal_provider_invalid');
  for (let path=entry;;path=dirname(path)) {
    const stat=lstatSync(path);
    required((stat.uid === 0 || stat.uid === uid) && (!(stat.mode & 0o022) || path !== entry && stat.uid === 0 && stat.mode & 0o1000), 'formal_provider_invalid');
    if (path === entry) required(stat.isFile() && stat.nlink === 1 && stat.size <= 1024*1024 && !!(stat.mode & 0o111), 'formal_provider_invalid');
    else required(stat.isDirectory() && !lstatSync(join(path,'.git'),{throwIfNoEntry:false}), 'formal_provider_invalid');
    if (dirname(path) === path) break;
  }
  const identity = stableFileIdentity(entry), stat=lstatSync(entry,{bigint:true});
  required(identity.resolved === entry && identity.sha256 === sha256 && identity.stat.ctimeNs===String(stat.ctimeNs), 'formal_provider_changed');
  return {identity,pin:fingerprint([binding,identity.stat.dev,identity.stat.ino,String(stat.birthtimeNs)])};
}

export function githubInstancePins(config, binding, kind, executor) {
  required(instance(binding,kind),'formal_instance_binding_invalid');
  required(executor && binding.instance.entry!==executor,'formal_provider_is_builder');
  return publicationProviders(config,binding);
}

export function publicationProviders(config,binding) {
  const roles=binding.kind==='github'?['instance']:['branch','channel','instance'];
  return Object.fromEntries(roles.map(role => [role,checkedEntry(config,binding[role]).pin]));
}

export function publicationTransport(config) {
  const root = join(evolutionReleases(config),'formal-transport');
  mkdirSync(root,{recursive:true,mode:0o700});
  const stat = lstatSync(root);
  required(realpathSync(root) === root && stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077), 'formal_transport_invalid');
  return mkdtempSync(join(root,'call-'));
}

// Effects are never inferred from exit code or stdout. Only the separately
// invoked inspector is allowed to supply an observation. The paths are fixed
// slots in a fresh host-owned working directory, independent of response data.
export async function formalCall(config, binding, pins, role, action, facts, options = {}) {
  const {inputPackage, readPackage, authorize, directory, grouped = false} = options;
  const cwd = directory ?? publicationTransport(config), request = join(cwd,'request.json');
  required(realpathSync(cwd)===cwd,'formal_transport_invalid');
  let safeToClean = !grouped;
  try {
    const data = {schema:'delivery-formal-request/v1',role,action,...facts}, requestDigest = fingerprint(data);
    writeFileSync(request,JSON.stringify(data),{flag:'wx',mode:0o600});
    if (inputPackage) readFormalPackage(inputPackage.file,{destination:join(cwd,'input.package'),expected:inputPackage.digest});
    requirePublication(checkedEntry(config,binding[role]).pin === pins[role], 'formal_provider_changed');
    authorize?.();
    const result = await runEvolutionCommand([binding[role].entry,action,request],{
      cwd,interpolate:false,grouped,timeoutMs:120000,maxBytes:16384,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},
    });
    required(result.executionInputs?.tool.sha256 === binding[role].sha256 && checkedEntry(config,binding[role]).pin === pins[role], 'formal_provider_changed');
    if (['merge','publish','activate'].includes(action)) return;
    const receipt = JSON.parse(readFormalBytes(join(cwd,'receipt.json'),65536));
    required(receipt?.schema === 'delivery-formal-receipt/v1' && receipt.requestDigest === requestDigest, 'formal_receipt_invalid');
    const outputPackage=readPackage && receipt.available===true ? await readPackage(join(cwd,'output.package'),receipt) : undefined;
    return {receipt,outputPackage};
  } catch (error) {
    if(error.uncertain || grouped) safeToClean=false;
    throw error;
  } finally {
    if(safeToClean)rmSync(cwd,{recursive:true,force:true});
  }
}
