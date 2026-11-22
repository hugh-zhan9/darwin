// Standalone local fixtures for the owner-registered branch, channel and instance.
// The branch is a ref in a private repository. No Git remotes or live service exist.
import { appendFileSync, cpSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const digest = value => createHash('sha256').update(Buffer.isBuffer(value)?value:JSON.stringify(value,(_key,obj)=>obj && typeof obj==='object' && !Array.isArray(obj)
  ? Object.fromEntries(Object.keys(obj).sort().map(key=>[key,obj[key]])) : obj)).digest('hex');
const read = path => JSON.parse(readFileSync(path,'utf8'));
const save = (path,value) => writeFileSync(path,JSON.stringify(value),{flag:'wx',mode:0o600});
const loaded=path=>{const stat=lstatSync(path,{bigint:true});return {path,dev:String(stat.dev),ino:String(stat.ino),sha256:digest(readFileSync(path))};};

export async function provider(root, action, requestPath) {
  const request=read(requestPath), cwd=dirname(requestPath), {schema,role,...facts}=request;
  delete facts.action;
  const policy=read(join(root,'provider.json'));
  const mode=readFileSync(join(root,'mode'),'utf8');
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',policy.repo,...args],{encoding:'utf8'}).trim();
  const out=extra=>save(join(cwd,'receipt.json'),{schema:'delivery-formal-receipt/v1',requestDigest:digest(request),...facts,...extra});
  const proof=digest([role,'fixture-approval',facts.operationId??facts.installationId]);
  const assertIntent=(id,step)=>{
    const db=new DatabaseSync(join(policy.stateDir,'gateway.sqlite'),{readOnly:true});
    try {
      const row=db.prepare('SELECT state,min_reader FROM delivery_evo_operations WHERE id=? AND step=?').get(id,step);
      const reader=Number(db.prepare("SELECT value FROM metadata WHERE key='minReader'").get()?.value);
      if(!row || !['intent','unknown'].includes(row.state) || ![5,7].includes(row.min_reader) || reader<row.min_reader)throw Error('external step before durable intent');
    } finally {db.close();}
  };
  if(schema!=='delivery-formal-request/v1' || action!==request.action)throw Error('request identity');
  if(role==='branch'){
    const path=join(root,'merge.json');
    const head=git('rev-parse',facts.releaseRef);
    if(action==='inspect'){
      const applied=existsSync(path)?read(path):null;
      out({head,tree:git('rev-parse',head+'^{tree}'),approved:mode!=='approval',approvalProof:proof,
        ...(applied && {previousHead:applied.expectedOldHead,appliedOperation:applied.operationId})});return;
    }
    assertIntent(facts.operationId,'merge');
    if(action!=='merge' || facts.force!==false || facts.repository!==policy.repo || mode==='approval' || facts.approvalProof!==proof ||
       head!==facts.expectedOldHead || git('rev-parse',facts.commit+'^{tree}')!==facts.approvedTree || git('rev-parse',facts.commit+'^')!==head)throw Error('CAS refused');
    appendFileSync(join(root,'calls'),'merge\n');
    git('update-ref',facts.releaseRef,facts.commit,facts.expectedOldHead);save(path,facts);return;
  }
  if(role==='channel'){
    const path=join(root,'published.json'), pkg=join(root,'official.package');
    if(action==='inspect'){
      if(!existsSync(path)){out({available:false});return;}
      const published=read(path);
      if(mode==='hold-readback')process.exit(1);
      if(mode==='different-package')writeFileSync(join(cwd,'output.package'),'same version rebuilt with different bytes\n',{flag:'wx'});
      else cpSync(pkg,join(cwd,'output.package'),{errorOnExist:true,force:false});
      out({available:true,immutable:true,publishedOperation:published.operationId,originProof:proof});return;
    }
    assertIntent(facts.operationId,'publish');
    if(action!=='publish'||facts.immutable!==true||existsSync(path)||digest(readFileSync(join(cwd,'input.package')))!==facts.artifactDigest)throw Error('immutable version refused');
    appendFileSync(join(root,'calls'),'publish\n');
    cpSync(join(cwd,'input.package'),pkg,{errorOnExist:true,force:false});save(path,facts);
    if(mode==='hold-readback')process.exit(1);
    return;
  }
  if(role==='instance'){
    const installed=join(root,'activation.json');
    const runtime=async action=>{
      const response=await fetch(new URL('/'+action,policy.runtimeOrigin),{
        method:'POST',body:JSON.stringify(facts),redirect:'error',signal:AbortSignal.timeout(5000),
      });
      if(!response.ok)throw Error(await response.text());
      return response.json();
    };
    if(action==='activate'){
      assertIntent(facts.installationId,'install');
      if(facts.destination!==policy.destination || digest(readFileSync(join(cwd,'input.package')))!==facts.artifactDigest)throw Error('wrong channel package');
      appendFileSync(join(root,'calls'),'install\n');
      if(mode.startsWith('activation-failure')){
        const previous=join(root,'prior-activation');
        renameSync(policy.destination,previous);
        cpSync(facts.bundle??join(cwd,'input.package'),policy.destination,{recursive:true});
        rmSync(policy.destination,{recursive:true});renameSync(previous,policy.destination);
        save(join(root,'terminal.json'),{facts,completedAt:Date.now()});
        if(mode==='activation-failure-hold')Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000);
        process.exit(1);
      }
      cpSync(facts.bundle??join(cwd,'input.package'),policy.destination,{recursive:true,errorOnExist:!policy.runtimeOrigin,force:!!policy.runtimeOrigin,preserveTimestamps:false});
      if(!facts.bundle)execFileSync('/bin/chmod',['755',policy.destination]);
      const service=policy.runtimeOrigin && await runtime('activate');
      save(installed,{...facts,activationId:`fixture-runtime-${service?.pid??1}`,activatedAt:Date.now()});
      if(mode==='lost-install-receipt')process.exit(1);
      return;
    }
    if(action==='inspect' && existsSync(join(root,'terminal.json'))){
      const terminal=read(join(root,'terminal.json')), launcher=loaded(policy.launcher);
      const {destination,bundle,...original}=terminal.facts;
      const old=policy.codeRoot && read(join(policy.codeRoot,'build.json'));
      const version=old?old.version:launcher.sha256;
      const restored=old?{commit:old.revision,manifestDigest:policy.priorManifestDigest,loadedCodeRoot:policy.codeRoot,runtime:loaded(policy.runtime)}:{};
      if(restored.runtime && mode==='activation-failure-runtime')restored.runtime.ino='0';
      out({...original,outcome:'failed',terminal:true,noPendingActivation:mode!=='activation-failure-late',
        installationId:mode==='activation-failure-other'?'other-operation':original.installationId,
        ...(mode==='activation-failure-generation'&&{generation:0}),
        ...(mode==='activation-failure-lease'&&{leaseDigest:digest('previous lease')}),
        ...(mode==='activation-failure-target'&&{targetId:'another-target'}),
        ...(mode==='activation-failure-bare'?{}:{completedAt:terminal.completedAt,failureProof:proof}),
        restored:{...restored,version:mode==='activation-failure-version'?'different-runtime':version,
          runningRoot:policy.destination,launcher,healthyAt:Date.now(),healthProof:proof}});return;
    }
    const active=read(installed);
    if(action==='inspect'){
      if(mode==='hold-inspection'){
        save(join(root,'inspect-open'),true);
        const pause=new Int32Array(new SharedArrayBuffer(4));
        for(let n=0;!existsSync(join(root,'inspect-continue'));n++){
          if(n===160)throw Error('fixture inspection was not released');
          Atomics.wait(pause,0,0,25);
        }
      }
      const running=policy.runtime&&{launcher:loaded(policy.launcher),runtime:loaded(policy.runtime),
        ...(policy.assertion && mode!=='missing-bundled-assertion' && {assertion:loaded(policy.assertion)})};
      if(running && mode==='old-runtime')running.runtime.ino='0';
      const service=policy.runtimeOrigin && await runtime('inspect');
      if(service && active.activationId!==`fixture-runtime-${service.pid}`)throw Error('instance changed');
      out({instanceId:mode==='wrong-instance'?'other-instance':active.instanceId,artifactDigest:active.artifactDigest,manifestDigest:active.manifestDigest,
        installationId:active.installationId,version:active.version,mergeCommit:mode==='wrong-commit'?'0'.repeat(40):active.mergeCommit,activationId:active.activationId,activatedAt:active.activatedAt,
        runningRoot:policy.destination,loadedLauncher:policy.launcher,loadedCodeRoot:policy.codeRoot,serviceId:active.serviceId,...running,
        ...(mode!=='missing-health'&&{healthyAt:Date.now(),healthProof:proof})});return;
    }
    assertIntent(facts.operationId,'verify');
    appendFileSync(join(root,'calls'),'verify\n');
    const service=policy.runtimeOrigin && await runtime('assert');
    const activationId=service?`fixture-runtime-${service.pid}`:mode==='changed-activation'?'fixture-runtime-2':active.activationId;
    out({activationId,passed:service?service.passed:mode!=='original-fault',checkedAt:Date.now(),assertionProof:proof});return;
  }
  throw Error('unknown fixture role');
}
