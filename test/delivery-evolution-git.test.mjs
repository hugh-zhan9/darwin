import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { DeliveryGitPublication } from '../src/delivery-evolution-git.mjs';
import { join } from 'node:path';
import fs, { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';
import { deliveryTargetGrant } from '../src/delivery-evolution-policy.mjs';
import { evolutionReleases, releaseObservation, releasePaths } from '../src/evolution-release.mjs';
import { publicationFixture } from './fixtures/delivery-evolution-publication.mjs';
import { fixtureGit, git } from './fixtures/delivery-evolution-git.mjs';

async function githubFixture(t, {kind='plugin',...options}={}) {
  const f = await publicationFixture(t, kind, 'ok', {github:true, ...options});
  const bare = join(f.dir, 'approved.git');
  git(f.dir, 'init', '--quiet', '--bare', bare);
  f.git(['push', bare, `${f.base}:${f.releaseRef}`]);
  const requests=[];
  const execute=fixtureGit(f.binding.remote,bare,requests);
  f.gateway.evolution.publication.git=new DeliveryGitPublication(f.config,execute);
  return {...f, bare, requests, execute, intercept:fn=>{f.gateway.evolution.publication.git.execute=fn;},
    view:(store=f.store)=>{
      const {claimDeliveryId,claimEventKey}=f.finding();
      return store.deliveryFindings.list(claimDeliveryId).items.find(row=>row.evidenceRef===claimEventKey);
    }, sends:()=>requests.filter(args=>args.includes('push')).length, head:()=>git(bare, 'rev-parse', f.releaseRef)};
}

test('the scheduler publishes the reviewed Git commit without an instance or package', async t => {
  const f = await githubFixture(t,{kind:'darwin'});
  const handoff = f.gateway.evolution.tools.handoff(f.ref);
  assert.ok(handoff);
  assert.equal(f.finding().progress, 'committed');
  const unrelated=f.git(['commit-tree',`${f.base}^{tree}`,'-p',f.base,'-m','local only']);
  f.git(['update-ref','refs/heads/local-only',unrelated]);
  f.git(['tag','-a','local-only',unrelated,'-m','local only']);
  f.git(['config','push.followTags','true']);
  f.git(['config','remote.origin.mirror','true']);
  writeFileSync(join(f.repo,'.git','hooks','pre-push'),'#!/bin/sh\nexit 1\n',{mode:0o700});
  await f.tick();
  assert.equal(f.finding().progress, 'published');
  assert.equal(f.head(), handoff.commit);
  assert.equal(git(f.bare, 'show-ref'), `${handoff.commit} ${f.releaseRef}`);
  assert.throws(()=>git(f.bare,'cat-file','-e',unrelated));
  assert.deepEqual(f.callsLog(), []);
  assert.equal(f.store.runRecords().filter(row=>row.repairRef===f.ref && row.deliveryExecution?.phase==='build').length,0);
  assert.deepEqual(f.ops().map(row=>[row.step,row.state]), [['push','verified']]);
  const {claimDeliveryId, claimEventKey} = f.finding();
  const finding = f.store.deliveryFindings.list(claimDeliveryId).items.find(row=>row.evidenceRef===claimEventKey);
  assert.equal(finding.githubPush, handoff.commit);
  assert.equal(finding.installationStatus, 'unverified');
});


for(const change of ['diverged','rewound','deleted','server-refused','before-preflight'])test(`Git push preserves the frozen ref on ${change}`,async t=>{
  const f=await githubFixture(t), old=f.base, other=f.git(['commit-tree',`${old}^{tree}`,'-p',old,'-m','concurrent update']);
  if(change==='server-refused')writeFileSync(join(f.bare,'hooks','pre-receive'),'#!/bin/sh\nexit 1\n',{mode:0o700});
  if(change==='before-preflight')f.git(['push',f.bare,`${other}:${f.releaseRef}`]);
  f.intercept(async(args,cwd,options)=>{
    if(args.includes('push')){
      assert.equal(f.ops()[0].state,'intent');
      const {operationId,bindingDigest}=f.ops()[0];
      assert.deepEqual(f.gateway.evolution.tools.job(f.ref).pushReservation,{operationId,bindingDigest,senderPid:process.pid});
      if(change==='diverged')f.git(['push',f.bare,`${other}:${f.releaseRef}`]);
      if(change==='rewound')git(f.bare,'update-ref',f.releaseRef,git(f.bare,'rev-parse',old+'^'),old);
      if(change==='deleted')git(f.bare,'update-ref','-d',f.releaseRef,old);
    }
    return f.execute(args,cwd,options);
  });
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,'committed');assert.equal(f.view().githubPush,undefined);
  assert.equal(f.sends(),change==='before-preflight'?0:1);
  if(change==='deleted')assert.throws(f.head);
  else assert.equal(f.head(),change==='server-refused'?old:change==='rewound'?git(f.bare,'rev-parse',old+'^'):other);
  assert.deepEqual(f.ops().map(op=>op.state),change==='before-preflight'?[]:['failed']);
  assert.equal(f.view().githubPushStatus,change==='before-preflight'?undefined:'rejected');
});

for(const field of ['remote','releaseRef'])test(`a configured GitHub ${field} without the exact owner grant is not contacted`,async t=>{
  const f=await githubFixture(t);
  f.binding[field]=field==='remote'?'https://github.com/fixture/other.git':'refs/heads/elsewhere';
  f.saveConfig();
  await f.tick();
  assert.deepEqual(f.requests,[]);assert.deepEqual(f.ops(),[]);assert.equal(f.head(),f.base);
});

test('a revocation after intent and immediately before launch sends nothing',async t=>{
  const f=await githubFixture(t);
  f.intercept(async(args,cwd,options)=>{
    const result=await f.execute(args,cwd,options);
    if(args.includes('rev-parse')){
      assert.equal(f.ops()[0].state,'intent');
      const changed=structuredClone(f.config);changed.deliveryEvolution.targets[0].publications=[];
      f.saveConfig(changed); // Disk authority changed without mutating the loaded config.
    }
    return result;
  });
  await f.tick();
  assert.equal(f.sends(),0);assert.equal(f.head(),f.base);assert.equal(f.finding().progress,'committed');
  assert.equal(f.ops()[0].state,'failed');assert.equal(f.view().githubPush,undefined);
});

for(const change of ['pause','revoke','reservation changed','allowed','revoke after send'])test(`launch gate: ${change}`,async t=>{
  const f=await githubFixture(t), reviewed=f.gateway.evolution.tools.handoff(f.ref);
  const opId=fingerprint([f.ref,'push',1]), paths=releasePaths(f.config,opId);
  const config=structuredClone(f.config);config.deliveryEvolution.targets[0].publications=[];
  const receiveLog=join(f.bare,'received');
  writeFileSync(join(f.bare,'hooks','pre-receive'),'#!/bin/sh\nprintf "received\\n" >> received\n',{mode:0o700});
  const actualExecFile=childProcess.execFile, actualRename=fs.renameSync;
  let launchRecorded=false, disconnected=false;
  const rename=t.mock.method(fs,'renameSync',(from,to)=>{
    actualRename(from,to);
    if(to!==paths.launcher)return;
    launchRecorded=true;
    if(change==='pause')writeFileSync(join(evolutionReleases(f.config),'control.json'),JSON.stringify({paused:true}));
    if(change==='revoke')f.saveConfig(config);
    if(change==='reservation changed'){
      const run=f.store.runRecord('tool-'+f.ref), job=run.toolRepair;
      f.store.updateRun(run.id,{toolRepair:{...job,rev:job.rev+1,pushReservation:{...job.pushReservation,senderPid:1}}});
    }
  });
  // Exercise the real waiting shell and pipe, replacing only its external Git
  // transport with this test's local bare repository.
  const localGit=t.mock.method(childProcess,'execFile',(file,args,options,callback)=>{
    if(options?.env?.GIT_ALLOW_PROTOCOL!=='https:ssh')return actualExecFile(file,args,options,callback);
    const pushing=args.includes('push'), reading=args.includes('ls-remote');
    if(pushing || reading)assert.ok(args.includes(f.binding.remote));
    const argv=args.map(arg=>arg===f.binding.remote?f.bare:arg);
    return actualExecFile(file,argv,{...options,env:{...options.env,GIT_ALLOW_PROTOCOL:'file'}},(error,stdout,stderr)=>{
      if(change==='revoke after send' && pushing && !error){f.saveConfig(config);disconnected=true;}
      if(disconnected && reading)callback(Object.assign(Error('fixture lost readback'),{code:1}),'','');
      else callback(error,stdout,stderr);
    });
  });
  syncBuiltinESMExports();
  f.gateway.evolution.publication.git=new DeliveryGitPublication(f.config);
  try{await f.tick();}
  finally{rename.mock.restore();localGit.mock.restore();syncBuiltinESMExports();}
  assert.ok(launchRecorded,'the control changed after the launcher receipt was persisted');
  if(['pause','revoke','reservation changed'].includes(change)){
    assert.equal(f.head(),f.base);
    assert.equal(existsSync(receiveLog),false);
    assert.equal(existsSync(join(paths.dir,'push-admission')),false);
    assert.equal(f.ops()[0].state,'failed');
    assert.equal(f.view().githubPushStatus,{pause:'paused',revoke:'authorization_changed'}[change]);
    assert.equal(f.view().githubPush,undefined);
    assert.equal(JSON.parse(readFileSync(paths.receipt,'utf8')).outcome,
      {pause:'formal_git_paused',revoke:'formal_git_authorization_changed','reservation changed':'formal_git_not_sent'}[change]);
    const resumed=peer(t,f);await resumed.tick();
    assert.equal(f.sends(),0);assert.equal(f.ops()[0].state,'failed');
    return;
  }
  assert.equal(f.head(),reviewed.commit);
  assert.equal(readFileSync(receiveLog,'utf8'),'received\n');
  if(change==='revoke after send'){
    assert.equal(f.ops()[0].state,'unknown');
    const resumed=peer(t,f,config);await resumed.tick();
    assert.ok(f.requests.some(args=>args.includes('ls-remote') && args.includes(f.binding.remote)));
    assert.equal(f.sends(),0);
  }
  assert.equal(f.ops()[0].state,'verified');assert.equal(f.view().githubPush,reviewed.commit);
});

for(const change of ['revoked','rebound'])test(`lost Git reply and ${change} recover against the frozen target without replay`,async t=>{
  const f=await githubFixture(t,{instance:true}), reviewed=f.gateway.evolution.tools.handoff(f.ref);
  f.intercept(async(args,cwd,options)=>{
    if(args.includes('ls-remote') && f.sends())return {status:1,stdout:''};
    const result=await f.execute(args,cwd,options);
    if(args.includes('push'))throw Error('fixture lost push reply');
    return result;
  });
  await f.tick();await f.tick();
  assert.equal(f.head(),reviewed.commit);assert.equal(f.sends(),1);
  assert.equal(f.ops()[0].state,'unknown');assert.equal(f.finding().progress,'committed');assert.equal(f.view().githubPush,undefined);
  assert.equal(f.view().githubPushStatus,'unknown');
  const config=structuredClone(f.config), target=config.deliveryEvolution.targets[0], binding=config.deliveryEvolution.formalPublications[0];
  if(change==='revoked')target.publications=[];
  else {binding.remote='https://github.com/fixture/other.git';target.publications=[{kind:'github',remote:binding.remote,releaseRef:binding.releaseRef,bindingDigest:fingerprint(binding)}];}
  f.saveConfig(config);
  const store=new Store(config.stateDir,config), gateway=new Gateway({config,store,agents:[],messenger:{},log(){}});
  gateway.evolution.publication.git=new DeliveryGitPublication(config,f.execute);
  try {
    await gateway.evolution.tick();await gateway.evolution.tick();
    assert.equal(f.sends(),1);assert.deepEqual(f.callsLog(),[]);
    assert.equal(f.ops()[0].state,'verified');assert.equal(f.finding().progress,'published');
    assert.equal(f.view(store).githubPush,reviewed.commit);assert.equal(f.view(store).installationStatus,'unverified');
    assert.equal(existsSync(f.destination),false);
  } finally {gateway.runs.close();await gateway.close();await gateway.idle();store.close();}
});

for(const [kind,mode] of [['darwin','ok'],['plugin','wrong-instance'],['plugin','wrong-commit'],['plugin','original-fault']])test(`Git release keeps deployment and original fault distinct (${kind}, ${mode})`,async t=>{
  const f=await githubFixture(t,{kind,instance:true}), reviewed=f.gateway.evolution.tools.handoff(f.ref);
  await f.tick();
  assert.equal(f.view().githubPush,reviewed.commit);assert.equal(f.view().installationStatus,'unverified');
  assert.equal(existsSync(f.destination),false);
  f.mode(mode);
  const next=peer(t,f,authorizeInstance(f));
  await next.tick();
  const install=f.ops().find(op=>op.step==='install');assert.ok(install);
  const lease=JSON.stringify(['evolution-installation',f.destination]);
  assert.equal(f.gateway.evolution.ownership.get(lease)?.owner_id,install.operationId);
  for(let n=0;n<160 && releaseObservation(f.config,install.operationId).alive!==false;n++)await wait(25);
  assert.equal(releaseObservation(f.config,install.operationId).receipt?.state,'installed');
  await next.tick();
  const status=mode==='ok'?'verified':mode==='original-fault'?'fault_failed':'unknown';
  assert.equal(f.view().githubPush,reviewed.commit);assert.equal(f.view().installationStatus,status);
  assert.equal(f.finding().progress,mode==='ok'?'resolved':mode==='original-fault'?'installed':'published');
  const verify=f.ops().find(op=>op.step==='verify');
  if(mode==='ok' || mode==='original-fault'){
    assert.deepEqual(f.callsLog(),['install','verify']);
    const proof=f.store.formalEvidence(verify.operationId);
    assert.equal(proof.facts.installationId,install.operationId);
    assert.equal(proof.facts.mergeCommit,reviewed.commit);
    assert.equal(proof.facts.faultDigest,reviewed.regression.faultDigest);
  }else{
    assert.equal(verify,undefined);assert.deepEqual(f.callsLog(),['install']);
  }
});

test('a valid legacy channel receipt never becomes a GitHub push or grants a Git installation',async t=>{
  const f=await publicationFixture(t);
  await f.tick();await f.tick();
  const {id,claimDeliveryId,claimEventKey}=f.finding();
  const {version}=f.finding(), published=f.ops().find(op=>op.step==='publish');
  assert.equal(f.finding().progress,'published');assert.ok(published.receipt.receiptDigest);
  const gitBinding={...f.binding,kind:'github',remote:'https://github.com/fixture/approved.git'};
  f.config.deliveryEvolution.formalPublications=[gitBinding];
  f.target.publications=[{kind:'github',remote:gitBinding.remote,releaseRef:gitBinding.releaseRef,bindingDigest:fingerprint(gitBinding)}];
  f.saveConfig();
  f.gateway.evolution.publication.git.execute=async()=>assert.fail('legacy recovery must not send or read a new Git operation');
  await f.tick();
  const row=f.store.deliveryFindings.list(claimDeliveryId).items.find(row=>row.evidenceRef===claimEventKey);
  const {repositoryDigest,targetId}=f.finding();
  const publication={kind:'github',remote:gitBinding.remote,releaseRef:gitBinding.releaseRef,bindingDigest:fingerprint(gitBinding)};
  const policyDigest=deliveryTargetGrant(f.config,{sourceProject:'p',project:'p',type:'plugin',targetId,repositoryDigest,action:'publish',publication}).policyDigest;
  const gitInstall={repairRef:f.ref,step:'install',generation:1,expectedVersion:version,binding:{kind:'github',targetId,repositoryDigest,
    remote:gitBinding.remote,releaseRef:gitBinding.releaseRef,expectedOldHead:f.base,approvedTree:published.binding.approvedTree,
    githubBindingDigest:publication.bindingDigest,policyDigest,instanceId:gitBinding.instanceId,mergeCommit:published.binding.mergeCommit,
    artifactDigest:published.binding.artifactDigest}};
  assert.throws(()=>f.store.intendToolPublication(gitInstall,f.finding().revision,()=>assert.fail('legacy predecessor cannot reserve'),{reader:7}),{code:'operation_predecessor'});
  assert.equal(row.findingId,id);assert.equal(row.version,version);assert.equal(row.githubPush,undefined);
  assert.deepEqual(f.callsLog(),['merge','publish']);assert.equal(f.ops().some(op=>op.step==='install' || op.step==='push'),false);
});

test('the frozen reader 5 gate refuses Git operations in a mixed database',async t=>{
  const f=await githubFixture(t);
  const folder=join(f.dir,'frozen-reader'), module=join(folder,'runtime-compat.mjs');mkdirSync(folder);
  copyFileSync(new URL('./fixtures/delivery-evolution-reader5-runtime.mjs',import.meta.url),module);
  copyFileSync(new URL('../packages/god-core/errors.mjs',import.meta.url),join(folder,'errors.mjs'));
  const run=(script,file,...args)=>spawnSync(process.execPath,['--input-type=module','-e',script,pathToFileURL(file).href,f.config.stateDir,...args],{encoding:'utf8',cwd:folder});
  const old=()=>run('const m=await import(process.argv[1]);if(m.runtimeCompatibility.readerVersion!==5)throw Error("wrong fixture");m.assertStateReadable(process.argv[2]);',module);
  const root=process.env.P007_READER5_ROOT;
  let oldStore;
  if(root){
    const file=join(root,'src/store.mjs');
    assert.equal(fingerprint(readFileSync(file)),'e2f322d5d97cb461d6e3ff283647d7929a424a3c6dcc09bc808c2cfc60c8f103');
    assert.equal(fingerprint(readFileSync(join(root,'packages/god-core/runtime-compat.mjs'))),'05ec2b1e0902d3dcecac27b919219293a3fe3183ad05f470c25acb2dce664b81');
    oldStore=()=>run('const {Store}=await import(process.argv[1]);new Store(process.argv[2],JSON.parse(process.argv[3])).close();',file,JSON.stringify(f.config));
  }
  const find=f.finding();
  const history='repair_historical', historicalId='historical-owner', put=f.store.db.prepare(`INSERT INTO delivery_evo_operations
    (id,repair_ref,step,generation,intent,state,receipt,min_reader) VALUES (?,?,?,?,?,?,?,?)`);
  f.store.db.prepare(`INSERT INTO delivery_evo_findings(id,target_id,target_project,target_type,repository_digest,fault_digest,observed_version,
    source_delivery,source_project,repair_ref,progress) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(historicalId,find.targetId,find.targetProject,find.targetType,
    find.repositoryDigest,fingerprint('historical fault'),find.observedVersion,find.sourceDeliveryId,find.sourceProject,history,'resolved');
  put.run(historicalId,history,'publish',1,JSON.stringify({repairRef:history,step:'publish',generation:1,binding:{},expectedVersion:'v1.2.3'}),'verified','{}',5);
  assert.equal(old().status,0);
  if(oldStore)assert.equal(oldStore().status,0);
  await f.tick();
  assert.deepEqual(f.store.toolPublicationIntents().map(op=>op.minReader),[5,7]);
  const refused=old();assert.equal(refused.status,1);assert.match(refused.stderr,/minReader=7，目标 reader=5/);
  f.store.db.prepare("UPDATE metadata SET value='5' WHERE key='minReader'").run();
  if(oldStore)assert.match(oldStore().stderr,/minReader=7，目标 reader=5/);
  assert.equal(old().status,1); // The journal itself, not only the metadata, fences an older owner.
});


test('an uncertain send still pointing to the old head never becomes a retry, success or terminal failure',async t=>{
  const f=await githubFixture(t);
  writeFileSync(join(f.bare,'hooks','pre-receive'),'#!/bin/sh\nexit 1\n',{mode:0o700});
  f.intercept(async(args,cwd,options)=>{
    const result=await f.execute(args,cwd,options);
    if(args.includes('push'))throw Error('fixture lost the Git response');
    return result;
  });
  await f.tick();await f.tick();
  assert.equal(f.head(),f.base);assert.equal(f.sends(),1);assert.equal(f.ops()[0].state,'unknown');
  assert.equal(f.finding().progress,'committed');assert.equal(f.view().githubPush,undefined);
  const store=new Store(f.config.stateDir,f.config), gateway=new Gateway({config:f.config,store,agents:[],messenger:{},log(){}});
  gateway.evolution.publication.git=new DeliveryGitPublication(f.config,f.execute);
  try{
    await gateway.evolution.tick();await gateway.evolution.tick();
    assert.equal(f.sends(),1);assert.equal(f.ops()[0].state,'unknown');assert.equal(f.view(store).githubPush,undefined);
  }finally{gateway.runs.close();await gateway.close();await gateway.idle();store.close();}
});


function peer(t,f,config=structuredClone(f.config)){
  const store=new Store(config.stateDir,config), gateway=new Gateway({config,store,agents:[],messenger:{},log(){}});
  gateway.evolution.publication.git=new DeliveryGitPublication(config,f.execute);
  t.after(async()=>{gateway.runs.close();await gateway.close();await gateway.idle();store.close();});
  return {store,gateway,tick:()=>gateway.evolution.tick()};
}

for(const action of ['revoke','pause'])test(`review: ${action} during the submission writer wait sends zero pushes`,async t=>{
  const f=await githubFixture(t);
  const signal=join(f.dir,'writer-ready'), db=join(f.config.stateDir,'gateway.sqlite');
  const childCode=`
    const {DatabaseSync}=require('node:sqlite'),{writeFileSync}=require('node:fs');
    const [db,signal,path,data]=process.argv.slice(1),sql=new DatabaseSync(db);
    sql.exec('BEGIN IMMEDIATE');writeFileSync(signal,'ready');
    setTimeout(()=>{writeFileSync(path,data);sql.exec('COMMIT');sql.close();},800);
  `;
  const file=action==='pause'?join(evolutionReleases(f.config),'control.json'):f.config.configPath;
  const config=structuredClone(f.config);config.deliveryEvolution.targets[0].publications=[];
  let writer;
  f.intercept(async(args,cwd,options)=>{
    const result=await f.execute(args,cwd,options);
    if(args.includes('rev-parse') && !writer){
      writer=spawn(process.execPath,['-e',childCode,db,signal,file,JSON.stringify(action==='pause'?{paused:true}:config)],{stdio:'inherit'});
      await t.waitFor(()=>assert.ok(existsSync(signal)),{interval:10,timeout:1000});
    }
    return result;
  });
  await f.tick();
  assert.equal(f.sends(),0);
  assert.equal(f.head(),f.base);
  assert.equal(f.ops()[0].state,'failed');
  assert.equal(f.view().githubPush,undefined);
  assert.equal(f.view().githubPushStatus,action==='pause'?'paused':'authorization_changed');
});

test('review: pre-submission recovery records unknown without cancelling the original sender',async t=>{
  const f=await githubFixture(t), reviewed=f.gateway.evolution.tools.handoff(f.ref), other=peer(t,f);
  let unhold,entered;
  const hold=new Promise(resolve=>{unhold=resolve;}), available=new Promise(resolve=>{entered=resolve;});
  f.intercept(async(args,cwd,options)=>{
    const result=await f.execute(args,cwd,options);
    if(args.includes('rev-parse')){entered();await hold;}
    return result;
  });
  const first=f.tick();
  try{
    await available;
    const intent=f.ops()[0];assert.equal(intent.state,'intent');
    const count=f.requests.length;await other.tick();
    assert.ok(f.requests.slice(count).some(args=>args.includes('ls-remote')));
    assert.equal(f.ops()[0].state,'unknown');assert.equal(f.view(other.store).githubPushStatus,'unknown');
    for(const [key,generation] of f.gateway.evolution.tools.job(f.ref).publication.gitLeases)
      assert.equal(other.gateway.evolution.ownership.valid(key,'tool-publication',intent.operationId,generation),true);
    assert.equal(f.sends(),0);assert.equal(f.view(other.store).githubPush,undefined);
  }finally{unhold();await first;}
  assert.equal(f.sends(),1);assert.equal(f.head(),reviewed.commit);assert.equal(f.ops()[0].state,'verified');
});

function authorizeInstance(f, setup={}) {
  const push=f.ops()[0], config=structuredClone(f.config), target=config.deliveryEvolution.targets[0], binding=config.deliveryEvolution.formalPublications[0];
  const parts=setup.parts??Object.fromEntries(['instanceId','instance','version','buildInputs'].map(key=>[key,binding[key]]));
  const deployment={...parts,builder:setup.builder??f.target.executor,pushOperationId:push.operationId,commit:push.expectedVersion,
    receiptDigest:push.receipt.receiptDigest,...setup.change};
  Object.assign(binding,setup.targetChange,{deployment});
  target.publications=[{kind:'github-instance',remote:binding.remote,releaseRef:binding.releaseRef,pushOperationId:deployment.pushOperationId,
    commit:deployment.commit,instanceId:deployment.instanceId,bindingDigest:fingerprint(deployment),...setup.grantChange}];
  f.saveConfig(config);
  return config;
}

test('review: after an independently confirmed push a separately granted instance can verify the exact commit',async t=>{
  const f=await githubFixture(t,{kind:'darwin',instance:true}), reviewed=f.gateway.evolution.tools.handoff(f.ref);
  const parts=Object.fromEntries(['instanceId','instance','version','buildInputs'].map(key=>[key,f.binding[key]]));
  for(const key of Object.keys(parts))delete f.binding[key];
  f.target.publications[0].bindingDigest=fingerprint(f.binding);f.saveConfig();
  // No role for the future build is frozen or needed by repair and push.
  const run=f.store.runRecord('tool-'+f.ref), {deployments:_old,...toolRepair}=run.toolRepair;
  f.store.updateRun(run.id,{toolRepair});
  await f.tick();await f.tick();
  assert.equal(f.view().githubPush,reviewed.commit);assert.deepEqual(f.callsLog(),[]);
  const push=f.ops()[0], entry=join(f.dir,'later-build-role');
  const script=readFileSync(f.target.executor.entry,'utf8')+'# independently bound after the push\n';
  writeFileSync(entry,script,{mode:0o500});
  const builder={...f.target.executor,entry,sha256:fingerprint(script)};
  for(const incorrect of [{targetChange:{remote:'https://github.com/fixture/other.git'}},
    {change:{commit:f.base}}, {change:{receiptDigest:fingerprint('other evidence')}}, {grantChange:{instanceId:'other-instance'}}]){
    const invalid=peer(t,f,authorizeInstance(f,{parts,builder,...incorrect}));await invalid.tick();
    assert.deepEqual(f.ops(),[push]);assert.deepEqual(f.callsLog(),[]);
    assert.equal(f.view(invalid.store).githubPush,reviewed.commit);
  }
  const config=authorizeInstance(f,{parts,builder}), next=peer(t,f,config);
  await next.tick();
  const install=f.ops().find(op=>op.step==='install');assert.ok(install,'an installation grant must not require retaining the previous push grant');
  for(let n=0;n<160 && releaseObservation(config,install.operationId).alive!==false;n++)await wait(25);
  await next.tick();
  assert.equal(f.finding().progress,'resolved');assert.deepEqual(f.ops()[0],push);
  assert.equal(f.sends(),1);assert.equal(f.view(next.store).githubPush,reviewed.commit);
});


test('review: restart after intent but before submission never treats another writer’s exact head as its push',async t=>{
  const f=await githubFixture(t), reviewed=f.gateway.evolution.tools.handoff(f.ref), reserve=f.store.intendToolPublication.bind(f.store);
  f.store.intendToolPublication=(...args)=>{reserve(...args);throw Error('fixture stopped after durable intent and before reservation');};
  await f.tick();
  const [intent]=f.ops();assert.equal(intent.state,'intent');assert.equal(f.gateway.evolution.tools.job(f.ref).pushReservation,undefined);
  const previous=f.requests.length;
  f.git(['push',f.bare,`${reviewed.commit}:${f.releaseRef}`]);
  const restarted=peer(t,f);await restarted.tick();await restarted.tick();
  assert.ok(f.requests.slice(previous).every(args=>args.includes('ls-remote')));
  assert.equal(f.sends(),0);assert.equal(f.ops()[0].state,'unknown');assert.equal(f.finding().progress,'committed');
  assert.equal(f.view(restarted.store).githubPushStatus,'unknown');assert.equal(f.view(restarted.store).githubPush,undefined);
  assert.equal(f.store.formalEvidence(intent.operationId),'formal_git_readback_unconfirmed');
  for(const [key,generation] of f.gateway.evolution.tools.job(f.ref).publication.gitLeases)
    assert.equal(restarted.gateway.evolution.ownership.valid(key,'tool-publication',intent.operationId,generation),true);
});


for(const form of ['intent','unknown','unknown missing reason','unknown wrong digest'])test(`recovery: only the original attempted receipt is accepted (${form})`,async t=>{
  const f=await githubFixture(t), reviewed=f.gateway.evolution.tools.handoff(f.ref), reserve=f.store.intendToolPublication.bind(f.store);
  f.store.intendToolPublication=(...args)=>{reserve(...args);throw Error('fixture restored old journal without running the sender');};
  await f.tick();
  const [intent]=f.ops(), {operationId,bindingDigest,expectedVersion}=intent;
  const oldState=form==='intent'?'intent':'unknown', valid=form===oldState;
  const original={submission:'attempted',...(oldState==='unknown' && form!=='unknown missing reason' && {reason:'formal_git_readback_unconfirmed'})};
  f.store.atomic(()=>{
    if(oldState==='unknown')f.store.deliveryFindings.settle(operationId,intent.revision,{operationId,bindingDigest,expectedVersion,
      state:oldState,receiptDigest:fingerprint([operationId,bindingDigest,expectedVersion,form==='unknown wrong digest'?null:original])});
    f.store.saveFormalEvidence(operationId,original,{reader:7});
  },{deliveryFindings:true});
  const restarted=peer(t,f);
  await restarted.tick();
  assert.deepEqual(f.store.formalEvidence(operationId),original);
  assert.equal(f.ops()[0].state,oldState);
  f.git(['push',f.bare,`${reviewed.commit}:${f.releaseRef}`]);
  await restarted.tick();
  assert.equal(f.sends(),0);
  assert.equal(f.view(restarted.store).githubPush,valid?reviewed.commit:undefined);
  if(valid)assert.deepEqual(f.store.formalEvidence(operationId).legacySubmission,original);
  else assert.equal(f.ops()[0].state,'unknown');
});

test('recovery: a peer cannot confirm ahead of the original receive-pack rejection',async t=>{
  const f=await githubFixture(t), reviewed=f.gateway.evolution.tools.handoff(f.ref), restarted=peer(t,f);
  const gate=join(f.bare,'receiver-ready'), proceed=join(f.bare,'receiver-proceed');
  writeFileSync(join(f.bare,'hooks','pre-receive'),`#!/bin/sh
    printf ready > receiver-ready
    while [ ! -e receiver-proceed ]; do /bin/sleep 0.05; done
    exit 1
  `,{mode:0o700});
  const reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  const sender=f.tick();
  try{
    await t.waitFor(()=>assert.ok(existsSync(gate),reports.at(-1)?.stack),{interval:10,timeout:5000});
    // The other owner arrives with the exact same reviewed commit while the
    // server is still handling the original request. It is not our receipt.
    git(f.bare,'fetch',f.repo,reviewed.ref);
    git(f.bare,'update-ref',f.releaseRef,reviewed.commit,f.base);
    await restarted.tick();
    assert.notEqual(f.ops()[0].state,'verified');assert.equal(f.view(restarted.store).githubPush,undefined);
  }finally{writeFileSync(proceed,'release');await sender;}
  assert.equal(f.head(),reviewed.commit);
  assert.equal(f.ops()[0].state,'failed');assert.equal(f.view().githubPushStatus,'rejected');
  assert.equal(f.view().githubPush,undefined);
});

test('recovery: an exited sender can confirm its accepted Git update without replay',async t=>{
  const f=await githubFixture(t), reviewed=f.gateway.evolution.tools.handoff(f.ref);
  const script=`
    import assert from 'node:assert/strict';
    import {execFile, spawnSync} from 'node:child_process';
    import {readFileSync, writeSync} from 'node:fs';
    import {Gateway} from ${JSON.stringify(new URL('../src/gateway.mjs',import.meta.url).href)};
    import {Store} from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};
    import {DeliveryGitPublication} from ${JSON.stringify(new URL('../src/delivery-evolution-git.mjs',import.meta.url).href)};
    ${fixtureGit.toString()}
    const [path,remote,bare]=process.argv.slice(1), config=JSON.parse(readFileSync(path,'utf8'));
    const store=new Store(config.stateDir,config), gateway=new Gateway({config,store,agents:[],messenger:{},log(){}});
    const requests=[], execute=fixtureGit(remote,bare,requests);
    gateway.evolution.publication.git=new DeliveryGitPublication(config,async(args,cwd,options)=>{
      const result=await execute(args,cwd,options);
      if(args.includes('push')){
        assert.equal(result.status,0);
        writeSync(1,JSON.stringify({pid:process.pid,sends:requests.filter(args=>args.includes('push')).length}));
        process.exit(0); // Accepted, before the sender writes its outcome.
      }
      return result;
    });
    await gateway.evolution.tick();
    throw Error('fixture sender never reached Git');
  `;
  const sender=spawnSync(process.execPath,['--input-type=module','-e',script,f.config.configPath,f.binding.remote,f.bare],{encoding:'utf8',timeout:15000});
  assert.ifError(sender.error);
  assert.equal(sender.status,0,sender.stderr);
  const {pid,sends}=JSON.parse(sender.stdout), [op]=f.ops();
  assert.equal(sends,1);assert.equal(op.state,'intent');assert.equal(f.head(),reviewed.commit);
  assert.equal(f.gateway.evolution.tools.job(f.ref).pushReservation.senderPid,pid);
  assert.equal(existsSync(releasePaths(f.config,op.operationId).receipt),false);
  const restarted=peer(t,f);
  await restarted.tick();
  assert.equal(f.ops()[0].state,'verified');assert.equal(f.view(restarted.store).githubPush,reviewed.commit);
  assert.equal(f.sends(),0);
});
