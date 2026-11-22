import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { publicationFixture } from './fixtures/delivery-evolution-publication.mjs';
import { evolutionReleases, releaseObservation, releasePaths, writeReleaseJson } from '../src/evolution-release.mjs';
import { Gateway } from '../src/gateway.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { stateCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { Store } from '../src/store.mjs';
import { Evolution } from '../src/evolution.mjs';
import { ExecutionOwnership } from '../packages/god-core/ownership.mjs';
import { fingerprint, policyDigest } from '../src/evolution-policy.mjs';

function installationFixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'formal-install-')));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const root = join(dir,'source'), installed = join(dir,'installed.mjs'); mkdirSync(root);
  const config = { appId:'fixture', ownerOpenId:'owner', botOpenId:'bot', projects:{ tool:root }, stateDir:join(dir,'state'), configPath:join(dir,'owner.json'),
    evolution:{ enabled:true, targets:{ loopx:{ project:'tool', files:[{from:'cli.mjs',to:installed}], verify:[['/usr/bin/true']], install:[['god:copy']], health:[['/usr/bin/true']] } } } };
  writeFileSync(config.configPath,JSON.stringify(config),{mode:0o600});
  const open = launchInstaller => {
    const store = new Store(config.stateDir,config), runs = { queue:[], drain(){} };
    const g = {config,store,runs,stopped:false,safeError:e=>e.message};
    const evolution = new Evolution({gateway:g,launchInstaller});
    g.evolution=evolution;
    return {store,runs,evolution,ownership:new ExecutionOwnership(store),close(){evolution.close();store.close();}};
  };
  return {dir,config,installed,open};
}

const legacyPending = (f,store,id) => store.saveEvolution({id:fingerprint(id),kind:'loopx',type:'candidate',state:'install_pending',digest:policyDigest(f.config)});
const instanceKey = path => JSON.stringify(['evolution-installation',path]);

test('a formal installation fences the legacy installer and maintenance follows the shared owner', async t => {
  const f=installationFixture(t); let launched=0;
  const newOwner=f.open(),oldEntry=f.open(async()=>{launched++;});
  try {
    const key=instanceKey(f.installed), lease=newOwner.ownership.claim(key,'tool-installation','formal-operation');
    const candidate=legacyPending(f,oldEntry.store,'candidate');
    oldEntry.evolution.syncMaintenance();
    await oldEntry.evolution.install(candidate);
    assert.equal(launched,0);
    assert.equal(oldEntry.store.evolution(candidate.id).state,'install_pending');
    assert.equal(oldEntry.runs.maintenance,true);
    assert.equal(newOwner.ownership.valid(key,'tool-installation','formal-operation',lease.generation),true);
  } finally { oldEntry.close();newOwner.close(); }
});

test('an uncertain legacy installation claims the very same instance and survives reopening', async t => {
  const f=installationFixture(t); let launched=0;
  const oldEntry=f.open(async()=>{launched++;throw Error('fixture lost launch receipt');});
  const candidate=legacyPending(f,oldEntry.store,'candidate');
  try {
    await oldEntry.evolution.install(candidate);
    assert.equal(launched,1);assert.equal(oldEntry.store.evolution(candidate.id).state,'unknown');
  } finally {oldEntry.close();}
  const restarted=f.open(async()=>{launched++;});
  try {
    restarted.evolution.recover();
    assert.throws(()=>restarted.ownership.claim(instanceKey(f.installed),'tool-installation','formal-operation'),{code:'resource_busy'});
    await restarted.evolution.install(candidate);
    assert.equal(launched,1);
  } finally {restarted.close();}
});

function previousReader(f) {
  const previous=join(f.dir,'v5'), module=join(previous,'runtime-compat.mjs');
  mkdirSync(previous);
  // Run the exact v5 startup reader (blob 322671333ed11d0257891caa75fc56061538731e).
  // The preserved module can run even in a checkout without the v5 Git tree.
  copyFileSync(new URL('./fixtures/delivery-evolution-v5-runtime-compat.mjs',import.meta.url),module);
  copyFileSync(new URL('../packages/god-core/errors.mjs',import.meta.url),join(previous,'errors.mjs'));
  return ()=>spawnSync(process.execPath,['--input-type=module','-e',
    `const {assertStateReadable}=await import(process.argv[1]);assertStateReadable(process.argv[2]);`,
    pathToFileURL(module).href,f.config.stateDir],{cwd:previous,encoding:'utf8'});
}

function legacyPeer(t,f,launchInstaller) {
  const config=structuredClone(f.config);
  config.evolution={enabled:true,targets:{loopx:{project:'p',files:[{from:'helper.cjs',to:f.destination}],
    verify:[['/usr/bin/true']],install:[['god:copy']],health:[['/usr/bin/true']]}}};
  f.saveConfig(config);
  const store=new Store(config.stateDir,config), runs={queue:[],drain(){}};
  const evolution=new Evolution({gateway:{config,store,runs,stopped:false,safeError:e=>e.message},launchInstaller});
  t.after(()=>{evolution.close();store.close();});
  return {store,evolution,pending:legacyPending({config},store,'shared-publication-instance')};
}

async function workerExited(f) {
  const op=f.ops().find(op=>op.step==='install');
  assert.ok(op);
  for(let attempt=0;attempt<160;attempt++){
    const observed=releaseObservation(f.config,op.operationId);
    if(observed.alive===false)return observed;
    await wait(25);
  }
  assert.fail('fixture installer did not exit');
}

function publicationView(f, store=f.store) {
  const {id,claimDeliveryId,claimEventKey}=f.finding();
  const row=store.deliveryFindings.list(claimDeliveryId).items.find(item=>item.evidenceRef===claimEventKey);
  assert.equal(row?.findingId,id);
  return {progress:row.progress,version:row.version,installationStatus:row.installationStatus};
}

for(const kind of ['plugin','darwin'])test('formal lifecycle verifies one designated '+kind+' activation',async t=>{
  const f=await publicationFixture(t,kind);
  const h=f.gateway.evolution.tools.handoff(f.ref);
  assert.ok(h);
  assert.equal(f.finding().progress,'committed');
  await f.tick();assert.equal(f.finding().progress,'merged');
  assert.equal(f.git(['rev-parse',f.releaseRef]),h.commit);
  await f.tick();assert.equal(f.finding().progress,'published');
  assert.equal(f.finding().version,'v1.2.3');
  if(kind==='darwin'){
    const official=readFileSync(join(f.dir,'official.package'));
    assert.equal(official.readUInt32LE(0),0x04034b50);
    assert.equal(fingerprint(official),f.ops().find(op=>op.step==='publish').binding.artifactDigest);
  }
  const legacy=kind==='plugin'?legacyPeer(t,f,async()=>assert.fail('legacy installer ran during a formal operation')):null;
  await f.tick();assert.equal(f.gateway.runs.maintenance,true);
  if(legacy){
    await legacy.evolution.install(legacy.pending);
    assert.equal(legacy.store.evolution(legacy.pending.id).state,'install_pending');
  }
  const installer=await workerExited(f);
  assert.equal(installer.receipt?.state,'installed');
  await f.tick();assert.equal(f.finding().progress,'resolved');
  assert.equal(f.gateway.runs.maintenance,false);
  const [merge,publish,install,verify]=f.ops();
  assert.deepEqual(f.ops().map(op=>[op.step,op.state]),['merge','publish','install','verify'].map(step=>[step,'verified']));
  assert.equal(merge.receipt.externalRef,h.commit);
  assert.equal(install.binding.artifactDigest,publish.binding.artifactDigest);
  const proof=f.store.formalEvidence(verify.operationId);
  assert.equal(proof.facts.activationId,f.store.formalEvidence(install.operationId).activationId);
  assert.equal(proof.facts.faultDigest,h.regression.faultDigest);
  if(kind==='darwin'){
    assert.equal(proof.facts.reviewedSource,h.regression.path);
    assert.equal(proof.facts.reviewedBytes,h.regression.sha256);
    const bundle=readFileSync(join(f.destination,f.binding.instance.assertionPath),'utf8');
    assert.match(bundle,/const value = 1;/);
    assert.equal(proof.facts.assertionBytes,fingerprint(bundle));
    assert.notEqual(proof.facts.assertionBytes,h.regression.sha256);
  }
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
});

test('a bundled Darwin ZIP with a source digest outside the reviewed repair cannot publish',async t=>{
  const f=await publicationFixture(t,'darwin','wrong-reviewed-source'), reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,'merged');
  assert.equal(reports.at(-1)?.code,'formal_package_assertion_changed',reports.at(-1)?.stack??'No authority diagnostic was emitted');
  assert.deepEqual(f.callsLog(),['merge']);
  assert.deepEqual(f.ops().map(op=>op.step),['merge']);
});

test('the formal builder receives committed Darwin inputs including the real icon and executable mode',async t=>{
  const f=await publicationFixture(t,'darwin','large-git-input'), reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,'published',reports.at(-1)?.stack);
  assert.deepEqual(f.callsLog(),['merge','publish']);
});

test('a Darwin ZIP assembled with a cached runtime cannot publish',async t=>{
  const f=await publicationFixture(t,'darwin','cached-bundle'), reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,'merged');
  assert.equal(reports.at(-1)?.code,'formal_package_assertion_changed');
  assert.deepEqual(f.callsLog(),['merge']);
});

for(const mode of ['cached-worker','cached-ui','missing-member','extra-member'])test(`independent Darwin archive verification rejects ${mode}`,async t=>{
  const f=await publicationFixture(t,'darwin',mode), reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,'merged');
  assert.deepEqual(f.ops().map(op=>op.step),['merge']);
  assert.deepEqual(f.callsLog(),['merge']);
  assert.equal(reports.at(-1)?.code,'formal_archive_contents_changed',reports.at(-1)?.stack);
});

test('a Darwin assertion without a complete archive reference cannot publish',async t=>{
  const f=await publicationFixture(t,'darwin','single-file-reference'), reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,'merged');
  assert.deepEqual(f.ops().map(op=>op.step),['merge']);
  assert.deepEqual(f.callsLog(),['merge']);
  assert.equal(reports.at(-1)?.code,'formal_archive_reference_unverified');
  await f.tick();
  assert.equal(reports.at(-1)?.code,'formal_archive_reference_unverified');
});

test('a replacement owner cannot publish a saved Darwin package with only single-file evidence',async t=>{
  const f=await publicationFixture(t,'darwin');
  await f.tick();
  const before=t.mock.method(f.gateway.evolution.publication,'channelInspection',()=>{throw Error('fixture stops before channel preflight');});
  await f.tick();
  before.mock.restore();
  assert.equal(f.finding().progress,'merged');
  assert.deepEqual(f.ops().map(op=>op.step),['merge']);
  const id='tool-'+f.ref, job=f.store.runRecord(id).toolRepair;
  const {merge,digest,manifestDigest,manifest,proof}=job.publicationBuild;
  assert.ok(manifest.verifiedInputs);
  const {artifactDigest,launcherDigest,runtimeDigest,assertionDigest,source,verifiedInputs}=manifest;
  f.store.updateRun(id,{toolRepair:{...job,publicationBuild:{merge,digest,manifestDigest,proof,
    manifest:{artifactDigest,manifestDigest,launcherDigest,runtimeDigest,assertionDigest,source,verifiedInputs}}}});
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const store=new Store(f.config.stateDir,f.config), restarted=new Gateway({config:f.config,store,agents:[],messenger:{},log(){}}), reports=[];
  restarted.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  try {
    await restarted.evolution.tick();
    assert.equal(publicationView(f,store).progress,'merged');
    assert.deepEqual(store.deliveryFindings.operations(f.ref).map(op=>op.step),['merge']);
    assert.deepEqual(f.callsLog(),['merge']);
    assert.equal(reports.at(-1)?.code,'formal_archive_reference_unverified');
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();store.close();}
});

for(const kind of ['plugin','darwin'])test(`a terminal ${kind} activation failure releases just the original install and retains the publication`,async t=>{
  const f=await publicationFixture(t,kind,'activation-failure');
  await f.tick();await f.tick();await f.tick();
  const original=f.ops().find(op=>op.step==='install');
  assert.equal(original.state,'intent');
  const worker=await workerExited(f);
  assert.equal(worker.receipt?.state,'installing','the failure followed an activation attempt');
  assert.deepEqual(f.callsLog(),['merge','publish','install']);
  const ownership=new ExecutionOwnership(f.store), key=instanceKey(f.destination);
  const lease=ownership.get(key), otherKey=instanceKey(join(f.dir,'other-instance'));
  const other=ownership.claim(otherKey,'tool-installation','other-operation');
  const invalid=['late','other','generation','lease','target','bare','version',...(kind==='darwin'?['runtime']:[])];
  for(const reason of invalid){
    f.mode('activation-failure-'+reason);
    await f.tick();
    assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:'unknown'},reason);
    assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),true);
  }
  const config=structuredClone(f.config);config.deliveryEvolution.enabled=false;f.saveConfig(config);
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const s=new Store(config.stateDir,config), restarted=new Gateway({config,store:s,agents:[],messenger:{},log(){}});
  try {
    f.mode('activation-failure');await restarted.evolution.tick();
    assert.deepEqual(publicationView(f,s),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
    const settled=s.deliveryFindings.operation(original.operationId);
    assert.equal(settled.state,'failed');assert.equal(settled.generation,original.generation);
    assert.equal(s.formalEvidence(settled.operationId).restored.version,kind==='darwin'?'1.2.2':fingerprint('const value = ;\n'));
    assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),false);
    assert.equal(ownership.valid(otherKey,other.owner_kind,other.owner_id,other.generation),true);
    assert.deepEqual(f.callsLog(),['merge','publish','install']);
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();s.close();}
});

test('a lost parent launch receipt can be recovered from the original detached worker',async t=>{
  const f=await publicationFixture(t,'plugin','activation-failure-hold');
  await f.tick();await f.tick();await f.tick();
  const op=f.ops().find(op=>op.step==='install');
  const terminal=join(f.dir,'terminal.json');
  for(let n=0;n<100 && !existsSync(terminal);n++)await wait(25);
  assert.ok(existsSync(terminal));
  assert.equal(releaseObservation(f.config,op.operationId).alive,true);
  await f.tick();
  assert.equal(f.store.deliveryFindings.operation(op.operationId).state,'intent');
  const {paths,receipt,launcher}=await workerExited(f);
  assert.equal(receipt?.state,'installing');
  assert.equal(launcher?.pid,receipt.pid);
  const ownership=new ExecutionOwnership(f.store), key=instanceKey(f.destination), lease=ownership.get(key);
  const request=readFileSync(paths.request), admission=readFileSync(paths.admission);
  f.config.deliveryEvolution.enabled=false;
  writeFileSync(paths.launcher,JSON.stringify({...launcher,id:'other-installation'}));
  await f.tick();
  assert.equal(publicationView(f).installationStatus,'unknown');
  rmSync(paths.launcher);
  for(const [file,contents,invalid] of [[paths.admission,admission,'0'],[paths.request,request,JSON.stringify({...JSON.parse(request),bindingDigest:'wrong'})]]){
    rmSync(file);await f.tick();assert.equal(publicationView(f).installationStatus,'unknown');
    writeFileSync(file,invalid,{mode:0o600});await f.tick();assert.equal(publicationView(f).installationStatus,'unknown');
    assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),true);
    writeFileSync(file,contents,{mode:0o600});
  }
  f.saveConfig();f.gateway.evolution.close();await f.gateway.evolution.idle();
  const store=new Store(f.config.stateDir,f.config), restarted=new Gateway({config:f.config,store,agents:[],messenger:{},log(){}});
  try {
    await restarted.evolution.tick();
    assert.deepEqual(publicationView(f,store),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
    assert.equal(store.deliveryFindings.operation(op.operationId).state,'failed');
    assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),false);
    assert.deepEqual(f.callsLog(),['merge','publish','install']);
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();store.close();}
});

test('a replacement owner requires matching worker admission and leases to settle no activation',async t=>{
  const f=await publicationFixture(t), evolution=f.gateway.evolution;
  await f.tick();await f.tick();
  const launch=evolution.launchInstaller;
  evolution.launchInstaller=(config,request)=>{
    writeFileSync(f.destination,'const localSetting = 42;\n');
    return launch(config,request);
  };
  await f.tick();
  const op=f.ops().find(op=>op.step==='install'), {paths,receipt,launcher}=await workerExited(f);
  assert.equal(receipt.nonSubmission,'before_activation');
  const ownership=new ExecutionOwnership(f.store), key=instanceKey(f.destination), lease=ownership.get(key);
  const otherKey=instanceKey(join(f.dir,'other-instance')), other=ownership.claim(otherKey,'tool-installation','other-operation');
  const admission=readFileSync(paths.admission), request=readFileSync(paths.request);
  f.config.deliveryEvolution.enabled=false;f.saveConfig();
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const store=new Store(f.config.stateDir,f.config), restarted=new Gateway({config:f.config,store,agents:[],messenger:{},log(){}});
  try {
    const uncertain=async()=>{
      await restarted.evolution.tick();
      assert.deepEqual(publicationView(f,store),{progress:'published',version:'v1.2.3',installationStatus:'unknown'});
      assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),true);
      assert.deepEqual(f.callsLog(),['merge','publish']);
    };
    writeFileSync(paths.launcher,JSON.stringify({...launcher,id:'another-installation'}));await uncertain();
    rmSync(paths.launcher);rmSync(paths.admission);await uncertain();
    writeFileSync(paths.admission,admission,{mode:0o600});
    writeFileSync(paths.request,JSON.stringify({...JSON.parse(request),manifestDigest:'different'}));await uncertain();
    writeFileSync(paths.request,request);
    writeFileSync(paths.receipt,JSON.stringify({...receipt,generation:op.generation+1}));await uncertain();
    writeFileSync(paths.receipt,JSON.stringify(receipt));
    await restarted.evolution.tick();await restarted.evolution.tick();
    assert.deepEqual(publicationView(f,store),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
    assert.equal(store.deliveryFindings.operation(op.operationId).generation,op.generation);
    assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),false);
    assert.equal(ownership.valid(otherKey,other.owner_kind,other.owner_id,other.generation),true);
    assert.deepEqual(f.callsLog(),['merge','publish']);
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();store.close();}
});

test('a confirmed refusal on a changed destination releases only its original installation leases',async t=>{
  const f=await publicationFixture(t), evolution=f.gateway.evolution, ownership=evolution.ownership;
  await f.tick();await f.tick();
  const alias=join(f.dir,'other.cjs'), otherKey=instanceKey(alias), key=instanceKey(f.destination);
  const other=ownership.claim(otherKey,'legacy-installation','other-operation');
  const launch=evolution.launchInstaller;
  evolution.launchInstaller=(config,request)=>{
    writeFileSync(alias,'const localSetting = 42;\n');
    symlinkSync(alias,f.destination);
    return launch(config,request);
  };
  await f.tick();
  const op=f.ops().find(op=>op.step==='install'), lease=ownership.get(key);
  assert.equal(f.gateway.runs.maintenance,true);
  const {receipt}=await workerExited(f);
  assert.equal(receipt.state,'failed');
  assert.equal(receipt.nonSubmission,'before_activation');
  assert.equal(receipt.reason,'formal_install_authority_changed');
  await f.tick();await f.tick();
  assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
  assert.equal(f.store.deliveryFindings.operation(op.operationId).generation,op.generation);
  assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),false);
  assert.equal(ownership.valid(otherKey,other.owner_kind,other.owner_id,other.generation),true);
  assert.equal(f.gateway.runs.maintenance,false);
  assert.equal(readFileSync(alias,'utf8'),'const localSetting = 42;\n');
  assert.deepEqual(f.callsLog(),['merge','publish']);
  assert.deepEqual(f.ops().map(op=>op.step),['merge','publish','install']);
});

test('a matching parent and worker can settle a restored activation recorded without a request digest',async t=>{
  const f=await publicationFixture(t,'plugin','activation-failure');
  await f.tick();await f.tick();await f.tick();
  const op=f.ops().find(op=>op.step==='install'), {paths,receipt,launcher}=await workerExited(f);
  assert.ok(receipt.requestDigest);
  const {requestDigest,...originalReceipt}=receipt;
  const ownership=new ExecutionOwnership(f.store), key=instanceKey(f.destination), lease=ownership.get(key);
  const otherKey=instanceKey(join(f.dir,'other-instance')), other=ownership.claim(otherKey,'tool-installation','other-operation');
  f.config.deliveryEvolution.enabled=false;f.saveConfig();
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const store=new Store(f.config.stateDir,f.config), restarted=new Gateway({config:f.config,store,agents:[],messenger:{},log(){}});
  try {
    const uncertain=async()=>{
      await restarted.evolution.tick();
      assert.deepEqual(publicationView(f,store),{progress:'published',version:'v1.2.3',installationStatus:'unknown'});
      assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),true);
    };
    writeFileSync(paths.receipt,JSON.stringify({...originalReceipt,requestDigest:'0'.repeat(64)}));await uncertain();
    writeFileSync(paths.receipt,JSON.stringify(originalReceipt));
    rmSync(paths.launcher);await uncertain();
    writeFileSync(paths.launcher,JSON.stringify(launcher),{mode:0o600});
    await restarted.evolution.tick();await restarted.evolution.tick();
    assert.deepEqual(publicationView(f,store),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
    assert.equal(store.formalEvidence(op.operationId).restored.version,fingerprint('const value = ;\n'));
    assert.equal(ownership.valid(key,lease.owner_kind,lease.owner_id,lease.generation),false);
    assert.equal(ownership.valid(otherKey,other.owner_kind,other.owner_id,other.generation),true);
    assert.deepEqual(f.callsLog(),['merge','publish','install']);
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();store.close();}
});

function keepLegacyDarwinBuild(f){
  const id='tool-'+f.ref, job=f.store.runRecord(id).toolRepair;
  const {archiveBinding,manifest,...build}=job.publicationBuild;
  const {verifiedArchive,...legacyManifest}=manifest;
  assert.ok(archiveBinding && verifiedArchive && legacyManifest.verifiedInputs);
  f.store.updateRun(id,{toolRepair:{...job,publicationBuild:{...build,manifest:legacyManifest}}});
}

test('a replacement owner preserves a known Darwin publication but starts no installation with only single-file evidence',async t=>{
  const f=await publicationFixture(t,'darwin','hold-readback');
  await f.tick();await f.tick();
  const publication=f.ops().find(op=>op.step==='publish');
  assert.equal(publication.state,'unknown');
  const packagePath=join(f.dir,'official.package'), bytes=readFileSync(packagePath);
  keepLegacyDarwinBuild(f);
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const store=new Store(f.config.stateDir,f.config), restarted=new Gateway({config:f.config,store,agents:[],messenger:{},log(){}}), reports=[];
  restarted.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  try {
    f.mode('ok');await restarted.evolution.tick();await restarted.evolution.tick();
    assert.equal(store.deliveryFindings.operation(publication.operationId).state,'verified');
    assert.deepEqual(publicationView(f,store),{progress:'published',version:'v1.2.3',installationStatus:undefined});
    assert.deepEqual(f.ops().map(op=>op.step),['merge','publish']);
    assert.deepEqual(f.callsLog(),['merge','publish']);
    assert.deepEqual(readFileSync(packagePath),bytes);
    assert.equal(existsSync(f.destination),false);
    assert.equal(reports.at(-1)?.code,'formal_archive_reference_unverified');
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();store.close();}
});

test('an admitted Darwin worker cannot activate after the complete archive evidence is lost',async t=>{
  const f=await publicationFixture(t,'darwin'), evolution=f.gateway.evolution;
  await f.tick();await f.tick();
  const launch=evolution.launchInstaller;
  evolution.launchInstaller=(config,request)=>{
    keepLegacyDarwinBuild(f);
    return launch(config,request);
  };
  await f.tick();
  const {receipt}=await workerExited(f);
  assert.equal(receipt.state,'failed');
  assert.equal(receipt.nonSubmission,'before_activation');
  assert.equal(receipt.reason,'formal_archive_reference_unverified');
  await f.tick();await f.tick();
  assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
  assert.deepEqual(f.callsLog(),['merge','publish']);
  assert.equal(existsSync(f.destination),false);
  assert.equal(evolution.ownership.get(instanceKey(f.destination)).active,0);
});

test('an already activated Darwin instance may be observed but cannot run the formal assertion without full archive evidence',async t=>{
  const f=await publicationFixture(t,'darwin'), reports=[];
  f.gateway.evolution.publication.report=(_ref,_step,error)=>reports.push(error);
  await f.tick();await f.tick();await f.tick();
  const {receipt}=await workerExited(f);
  assert.equal(receipt.state,'installed');
  keepLegacyDarwinBuild(f);
  await f.tick();await f.tick();
  assert.deepEqual(publicationView(f),{progress:'installed',version:'v1.2.3',installationStatus:undefined});
  assert.deepEqual(f.ops().map(op=>op.step),['merge','publish','install']);
  assert.deepEqual(f.callsLog(),['merge','publish','install']);
  assert.equal(reports.at(-1)?.code,'formal_archive_reference_unverified');
});

test('a saved Darwin assertion cannot close an installation after its complete archive evidence is lost',async t=>{
  const f=await publicationFixture(t,'darwin'), publication=f.gateway.evolution.publication;
  await f.tick();await f.tick();await f.tick();
  assert.equal((await workerExited(f)).receipt.state,'installed');
  const inspect=publication.inspect.bind(publication);
  const before=t.mock.method(publication,'inspect',(context,op)=>op.step==='verify'?undefined:inspect(context,op));
  await f.tick();
  before.mock.restore();
  const verify=f.ops().find(op=>op.step==='verify');
  assert.equal(verify.state,'intent');
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
  keepLegacyDarwinBuild(f);
  await f.tick();await f.tick();
  assert.equal(f.store.deliveryFindings.operation(verify.operationId).state,'unknown');
  assert.deepEqual(publicationView(f),{progress:'installed',version:'v1.2.3',installationStatus:undefined});
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
});

test('Darwin closure rechecks persisted archive evidence after asynchronous instance inspection',async t=>{
  const f=await publicationFixture(t,'darwin'), publication=f.gateway.evolution.publication;
  await f.tick();await f.tick();await f.tick();
  assert.equal((await workerExited(f)).receipt.state,'installed');
  const inspect=publication.inspect.bind(publication);
  const before=t.mock.method(publication,'inspect',(context,op)=>op.step==='verify'?undefined:inspect(context,op));
  await f.tick();
  before.mock.restore();
  const verify=f.ops().find(op=>op.step==='verify'), publish=f.ops().find(op=>op.step==='publish');
  assert.equal(verify.state,'intent');
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
  const opened=join(f.dir,'inspect-open'), proceed=join(f.dir,'inspect-continue');
  const peer=new Store(f.config.stateDir,f.config);
  try {
    const evidence=peer.formalEvidence(publish.operationId);
    const writeEvidence=value=>peer.atomic(()=>peer.saveFormalEvidence(publish.operationId,value),{deliveryFindings:true});
    f.mode('hold-inspection');
    const checking=f.tick();
    try {
      for(let n=0;n<100 && !existsSync(opened);n++)await wait(25);
      assert.ok(existsSync(opened),'the original verification is already inspecting the instance');
      writeEvidence(null);
    } finally {writeFileSync(proceed,'');await checking;}
    assert.equal(f.store.deliveryFindings.operation(verify.operationId).state,'unknown');
    assert.deepEqual(publicationView(f),{progress:'installed',version:'v1.2.3',installationStatus:undefined});
    assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
    writeEvidence(evidence);f.mode('ok');
    await f.tick();
    assert.equal(f.store.deliveryFindings.operation(verify.operationId).state,'verified');
    assert.equal(f.finding().progress,'resolved');
    assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
  }finally{peer.close();}
});

for(const change of ['owner pause','in-flight grant revocation'])test(`a saved Darwin assertion waits through ${change} and resumes without replay`,async t=>{
  const f=await publicationFixture(t,'darwin'), evolution=f.gateway.evolution, publication=evolution.publication;
  await f.tick();await f.tick();await f.tick();
  assert.equal((await workerExited(f)).receipt.state,'installed');
  const inspect=publication.inspect.bind(publication);
  const defer=t.mock.method(publication,'inspect',(context,op)=>op.step==='verify'?undefined:inspect(context,op));
  await f.tick();
  defer.mock.restore();
  const [merge,publish,install,verify]=f.ops();
  assert.equal(verify.state,'intent');
  assert.equal(f.finding().progress,'installed');
  const assertionPath=join(releasePaths(f.config,verify.operationId).dir,'assertion.json');
  const assertion=readFileSync(assertionPath,'utf8'), proof=JSON.parse(assertion);
  assert.equal(proof.operationId,verify.operationId);
  assert.equal(proof.bindingDigest,verify.bindingDigest);
  assert.equal(proof.evidence.passed,true);
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);

  if(change==='owner pause'){
    const command=action=>evolution.command(f.store.target('dm','private'),[action],{senderId:f.config.ownerOpenId});
    await command('pause');
    assert.equal(evolution.paused(),true);
    await f.tick();
  }else{
    const peer=new Store(f.config.stateDir,f.config);
    try{
      const opened=join(f.dir,'inspect-open'), proceed=join(f.dir,'inspect-continue');
      f.mode('hold-inspection');
      const checking=f.tick();
      try{
        for(let n=0;n<100 && !existsSync(opened);n++)await wait(25);
        assert.ok(existsSync(opened),'the original operation is already reading back the instance');
        assert.equal(peer.deliveryFindings.operation(verify.operationId).state,'intent');
        const revoked=structuredClone(f.config);
        revoked.deliveryEvolution.targets[0].publications=[];
        f.saveConfig(revoked);
      }finally{writeFileSync(proceed,'');await checking;}
      assert.equal(peer.deliveryFindings.finding(f.finding().id).progress,'installed');
    }finally{peer.close();}
  }
  const held=f.store.deliveryFindings.operation(verify.operationId);
  assert.ok(['intent','unknown'].includes(held.state),`verification should remain open, got ${held.state}`);
  assert.equal(f.finding().progress,'installed');
  assert.deepEqual(f.ops().slice(0,3),[merge,publish,install]);
  assert.equal(readFileSync(assertionPath,'utf8'),assertion);
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);

  if(change==='owner pause'){
    await evolution.command(f.store.target('dm','private'),['resume'],{senderId:f.config.ownerOpenId});
    await evolution.idle();
  }else{
    f.saveConfig();f.mode('ok');
  }
  await f.tick();
  assert.equal(f.finding().progress,'resolved');
  const settled=f.store.deliveryFindings.operation(verify.operationId);
  assert.equal(settled.state,'verified');
  assert.equal(settled.generation,verify.generation);
  assert.equal(settled.bindingDigest,verify.bindingDigest);
  assert.deepEqual(f.store.formalEvidence(verify.operationId),proof.evidence);
  assert.deepEqual(f.ops().map(op=>op.operationId),[merge,publish,install,verify].map(op=>op.operationId));
  assert.equal(readFileSync(assertionPath,'utf8'),assertion);
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
});

for(const change of ['in-place grant edit','grant replacement','first owner pause','project alias change','scope path change','Git worktree root change','source authorization change','source delivery pause'])test(`Darwin closure fences ${change} at write ownership`,async t=>{
  const f=await publicationFixture(t,'darwin'), publication=f.gateway.evolution.publication;
  await f.tick();await f.tick();await f.tick();
  assert.equal((await workerExited(f)).receipt.state,'installed');
  const inspect=publication.inspect.bind(publication);
  const defer=t.mock.method(publication,'inspect',(context,op)=>op.step==='verify'?undefined:inspect(context,op));
  await f.tick();
  defer.mock.restore();
  const before=f.ops(), verify=before.at(-1);
  assert.equal(verify.step,'verify');
  assert.equal(verify.state,'intent');
  const path=join(releasePaths(f.config,verify.operationId).dir,'assertion.json');
  const proof=readFileSync(path,'utf8');
  assert.equal(JSON.parse(proof).evidence.passed,true);
  const calls=['merge','publish','install','verify'];
  assert.deepEqual(f.callsLog(),calls);

  const control=join(evolutionReleases(f.config),'control.json');
  assert.equal(existsSync(control),false);
  const revoked=structuredClone(f.config);
  revoked.deliveryEvolution.targets[0].publications=[];
  const alias=join(f.dir,'project-alias'), other=join(f.dir,'other-project');
  if(change==='project alias change'){
    mkdirSync(other);symlinkSync(f.repo,alias);
    f.saveConfig({...f.config,projects:{p:alias}});
  }
  const scope=join(f.repo,'src'), savedScope=join(f.dir,'saved-src');
  const gitConfig=join(f.repo,'.git','config'), worktreeChange=change==='Git worktree root change';
  const originalConfig=worktreeChange && readFileSync(gitConfig);
  if(worktreeChange)mkdirSync(other);
  const source=f.gateway.deliveryAttribution.routing.source(f.finding().claimEventKey).d;
  const auth=f.store.sourceBinding(source.sourceId);
  const deliveryChange=change==='source authorization change' || change==='source delivery pause';
  const setSourceState=restore=>{
    if(change==='source authorization change'){
      const current=f.store.sourceBinding(auth.id);
      f.store.saveSource({...current,authGeneration:auth.authGeneration+(restore?0:1)},current.revision);
    }else {
      const current=f.w.db.get('delivery',source.id);
      f.w.db.update('delivery',source.id,current.revision,{state:restore?source.state:'paused'});
    }
  };
  const settle=publication.settle.bind(publication), atomic=f.store.atomic.bind(f.store);
  let boundary=false, changed=false;
  const observe=t.mock.method(publication,'settle',(op,state,...rest)=>{
    boundary=op.operationId===verify.operationId && state==='verified';
    try{return settle(op,state,...rest);}finally{boundary=false;}
  });
  const intercept=t.mock.method(f.store,'atomic',(work,options)=>{
    if(!boundary || changed)return atomic(work,options);
    if(deliveryChange){
      // Model the preceding writer's committed change before this callback takes write ownership.
      changed=true;
      atomic(()=>setSourceState(false),options);
      return atomic(work,options);
    }
    return atomic(()=>{
      assert.equal(f.store.db.isTransaction,true);
      changed=true;
      if(change==='first owner pause')writeReleaseJson(control,{paused:true});
      else if(change==='in-place grant edit')f.saveConfig(revoked);
      else if(change==='grant replacement'){
        const next=f.config.configPath+'.next';
        writeFileSync(next,JSON.stringify(revoked),{mode:0o600});renameSync(next,f.config.configPath);
      }else if(change==='scope path change'){
        renameSync(scope,savedScope);writeFileSync(scope,'fixture');
      }else if(worktreeChange){
        writeFileSync(gitConfig,`${originalConfig}\n[core]\n\tworktree = ${JSON.stringify(other)}\n`);
      }else{
        rmSync(alias);symlinkSync(other,alias);
      }
      return work();
    },options);
  });
  await f.tick();
  intercept.mock.restore();observe.mock.restore();
  assert.equal(changed,true,'the fixture must change authority at the write boundary');
  assert.equal(f.finding().progress,'installed');
  assert.ok(['intent','unknown'].includes(f.store.deliveryFindings.operation(verify.operationId).state));
  assert.deepEqual(f.ops().slice(0,3),before.slice(0,3));
  assert.equal(readFileSync(path,'utf8'),proof);
  assert.deepEqual(f.callsLog(),calls);

  await f.tick();
  assert.equal(f.finding().progress,'installed');
  if(change==='first owner pause')writeReleaseJson(control,{paused:false});
  else if(change==='scope path change'){
    rmSync(scope);renameSync(savedScope,scope);
  }else if(worktreeChange)writeFileSync(gitConfig,originalConfig);
  else if(deliveryChange)setSourceState(true);
  else f.saveConfig();
  await f.tick();
  assert.equal(f.finding().progress,'resolved');
  const resolved=f.store.deliveryFindings.operation(verify.operationId);
  assert.equal(resolved.state,'verified');
  assert.equal(resolved.generation,verify.generation);
  assert.equal(resolved.bindingDigest,verify.bindingDigest);
  assert.deepEqual(f.store.formalEvidence(verify.operationId),JSON.parse(proof).evidence);
  assert.deepEqual(f.ops().map(op=>op.operationId),before.map(op=>op.operationId));
  assert.equal(readFileSync(path,'utf8'),proof);
  assert.deepEqual(f.callsLog(),calls);
});

test('Darwin closure accepts an unchanged ordinary owner configuration with two hard links',async t=>{
  const f=await publicationFixture(t,'darwin'), publication=f.gateway.evolution.publication;
  await f.tick();await f.tick();await f.tick();
  assert.equal((await workerExited(f)).receipt.state,'installed');
  const inspect=publication.inspect.bind(publication);
  const defer=t.mock.method(publication,'inspect',(context,op)=>op.step==='verify'?undefined:inspect(context,op));
  await f.tick();
  defer.mock.restore();
  const [,,,verify]=f.ops();
  assert.equal(verify.state,'intent');
  assert.equal(f.finding().progress,'installed');
  const path=join(releasePaths(f.config,verify.operationId).dir,'assertion.json');
  const proof=readFileSync(path,'utf8');
  assert.equal(JSON.parse(proof).evidence.passed,true);
  linkSync(f.config.configPath,join(f.dir,'owner.link'));
  assert.equal(lstatSync(f.config.configPath).nlink,2);

  await f.tick();

  assert.equal(f.finding().progress,'resolved');
  assert.equal(f.store.deliveryFindings.operation(verify.operationId).state,'verified');
  assert.equal(readFileSync(path,'utf8'),proof);
  assert.deepEqual(f.callsLog(),['merge','publish','install','verify']);
});

test('a published operation without its persisted package evidence cannot start installation',async t=>{
  const f=await publicationFixture(t);
  await f.tick();await f.tick();
  const publish=f.ops().find(op=>op.step==='publish');
  assert.equal(publish.state,'verified');
  f.store.db.prepare('UPDATE delivery_evo_operations SET formal_evidence=NULL WHERE id=?').run(publish.operationId);
  await f.tick();
  assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:undefined});
  assert.deepEqual(f.ops().map(op=>op.step),['merge','publish']);
  assert.deepEqual(f.callsLog(),['merge','publish']);
});

test('a customized skill stays intact and the channel version remains published',async t=>{
  const f=await publicationFixture(t,'skill');
  const custom='const personalSetting = 42;\n';
  writeFileSync(f.destination,custom);
  await f.tick();await f.tick();await f.tick();
  assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:undefined});
  assert.equal(readFileSync(f.destination,'utf8'),custom);
  assert.deepEqual(f.ops().map(op=>op.step),['merge','publish']);
  assert.deepEqual(f.callsLog(),['merge','publish']);
});

test('the detached plugin installer preserves a new customization and confirms the installation failure',async t=>{
  const f=await publicationFixture(t), evolution=f.gateway.evolution;
  await f.tick();await f.tick();
  const custom='const personalSetting = 42;\n', launch=evolution.launchInstaller;
  evolution.launchInstaller=(config,request)=>{
    writeFileSync(f.destination,custom);
    return launch(config,request);
  };
  await f.tick();
  const {receipt}=await workerExited(f);
  assert.equal(receipt?.state,'failed');
  assert.equal(receipt.nonSubmission,'before_activation');
  assert.equal(receipt.reason,'formal_install_destination_changed');
  await f.tick();
  assert.equal(f.ops().find(op=>op.step==='install').state,'failed');
  assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
  assert.equal(readFileSync(f.destination,'utf8'),custom);
  assert.deepEqual(f.callsLog(),['merge','publish']);
  assert.equal(f.gateway.runs.maintenance,false);
});

for(const mode of ['approval','changed-head','source-drift','revoked'])test('formal merge preserves reviewed progress when '+mode,async t=>{
  const f=await publicationFixture(t,'plugin',mode);
  const h=f.gateway.evolution.tools.handoff(f.ref);
  assert.ok(h);
  if(mode==='changed-head')f.git(['update-ref',f.releaseRef,h.commit,f.base]);
  if(mode==='source-drift')f.w.update(f.finding().claimDeliveryId,{sourceChanged:true});
  if(mode==='revoked'){
    const config=structuredClone(f.config);config.deliveryEvolution.enabled=false;f.saveConfig(config);
  }
  await f.tick();assert.equal(f.finding().progress,'committed');
  assert.deepEqual(f.ops(),[]);assert.deepEqual(f.callsLog(),[]);
});

test('an uncertain legacy operation keeps a published version out of the shared instance',async t=>{
  const f=await publicationFixture(t);
  const legacy=legacyPeer(t,f,async()=>{throw Error('fixture lost the legacy launch response');});
  await f.tick();await f.tick();
  await legacy.evolution.install(legacy.pending);
  assert.equal(legacy.store.evolution(legacy.pending.id).state,'unknown');
  await f.tick();
  assert.equal(f.finding().progress,'published');
  assert.deepEqual(f.callsLog(),['merge','publish']);
  assert.deepEqual(f.ops().map(op=>op.step),['merge','publish']);
});

test('a replacement owner can recover the original publish but cannot send an installation without its grant',async t=>{
  const f=await publicationFixture(t,'plugin','hold-readback');
  await f.tick();await f.tick();
  const published=f.ops().find(op=>op.step==='publish');
  assert.equal(published.state,'unknown');
  const config=structuredClone(f.config);
  config.deliveryEvolution.targets[0].publications=[];
  f.saveConfig(config);
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const s=new Store(config.stateDir,config), restarted=new Gateway({config,store:s,agents:[],messenger:{},log(){}});
  try {
    f.mode('ok');await restarted.evolution.tick();
    assert.equal(s.deliveryFindings.operation(published.operationId).state,'verified');
    assert.equal(f.finding().progress,'published');
    assert.deepEqual(f.ops().map(op=>op.step),['merge','publish']);
    assert.deepEqual(f.callsLog(),['merge','publish']);
  } finally {restarted.runs.close();await restarted.close();await restarted.idle();s.close();}
});

test('a replacement owner without the original grant does not start a formal build',async t=>{
  const f=await publicationFixture(t);
  await f.tick();assert.equal(f.finding().progress,'merged');
  const config=structuredClone(f.config);
  config.deliveryEvolution.targets[0].publications=[];
  f.saveConfig(config);
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const s=new Store(config.stateDir,config), restarted=new Gateway({config,store:s,agents:[],messenger:{},log(){}});
  try {
    await restarted.evolution.tick();
    assert.equal(restarted.evolution.tools.job(f.ref).publicationBuild,undefined);
    assert.equal(f.finding().progress,'merged');
    assert.deepEqual(f.callsLog(),['merge']);
  } finally {restarted.runs.close();await restarted.close();await restarted.idle();s.close();}
});

for(const change of ['removed','rebound'])test('the detached worker records no activation when the publication grant is '+change,async t=>{
  const f=await publicationFixture(t), evolution=f.gateway.evolution;
  await f.tick();await f.tick();
  const launch=evolution.launchInstaller;
  evolution.launchInstaller=(config,request)=>{
    const changed=structuredClone(config), target=changed.deliveryEvolution.targets[0];
    if(change==='removed')target.publications=[];
    else target.publications[0].instanceId='different-instance';
    f.saveConfig(changed);
    return launch(config,request);
  };
  await f.tick();
  const {receipt}=await workerExited(f);
  assert.equal(receipt?.state,'failed');
  assert.equal(receipt.nonSubmission,'before_activation');
  assert.equal(receipt.reason,'formal_publication_grant_changed');
  await f.tick();await f.tick();
  assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:'failed'});
  assert.deepEqual(f.callsLog(),['merge','publish']);
  assert.equal(f.gateway.runs.maintenance,false);
});

test('legacy ready evidence missing either deployment identity cannot promote',async t=>{
  const f=await publicationFixture(t), e=f.gateway.evolution;
  const job=e.tools.job(f.ref), run='tool-'+f.ref;
  assert.ok(e.tools.handoff(f.ref));
  for(const lost of ['executor','reviewer']){
    const deployments={...job.deployments};delete deployments[lost];
    f.store.updateRun(run,{toolRepair:{...job,deployments}});
    await f.tick();
    assert.equal(f.finding().progress,'committed');
    assert.deepEqual(f.ops(),[]);
    assert.deepEqual(f.callsLog(),[]);
  }
  f.store.updateRun(run,{toolRepair:job});
  await f.tick();assert.equal(f.finding().progress,'merged');
  assert.deepEqual(f.callsLog(),['merge']);
});

test('a divergent formal head cannot inherit the reviewed build',async t=>{
  const f=await publicationFixture(t);
  await f.tick();
  const divergent=f.git(['commit-tree',f.base+'^{tree}','-p',f.base,'-m','independent formal head']);
  f.git(['update-ref',f.releaseRef,divergent,f.gateway.evolution.tools.job(f.ref).commit]);
  await f.tick();
  assert.equal(f.finding().progress,'merged');
  assert.deepEqual(f.ops().map(op=>op.step),['merge']);
  assert.deepEqual(f.callsLog(),['merge']);
});

test('channel readback after a lost publish response uses the old intent and never sends twice',async t=>{
  const f=await publicationFixture(t,'plugin','hold-readback');
  const inspect=previousReader(f), compatible=inspect();
  assert.equal(compatible.status,0,compatible.stderr);
  await f.tick();await f.tick();
  const prior=f.ops().find(op=>op.step==='publish');
  assert.equal(prior.state,'unknown');assert.equal(f.finding().progress,'merged');
  assert.equal(stateCompatibility(f.config.stateDir).minReader,5);
  const refused=inspect();
  assert.equal(refused.status,1);assert.match(refused.stderr,/minReader=5，目标 reader=4/);
  assert.deepEqual(f.callsLog(),['merge','publish']);
  const config=structuredClone(f.config);config.deliveryEvolution.enabled=false;f.saveConfig(config);
  f.gateway.evolution.close();await f.gateway.evolution.idle();
  const s=new Store(config.stateDir,config), restarted=new Gateway({config,store:s,agents:[],messenger:{},log(){}});
  try {
    f.mode('different-package');await restarted.evolution.tick();
    assert.equal(s.deliveryFindings.operation(prior.operationId).state,'unknown');
    f.mode('ok');await restarted.evolution.tick();
    assert.equal(s.deliveryFindings.operation(prior.operationId).state,'verified');
    assert.equal(f.finding().progress,'published');
    assert.deepEqual(f.callsLog(),['merge','publish']);
    assert.equal(f.ops().length,2);
  }finally{restarted.runs.close();await restarted.close();await restarted.idle();s.close();}
});

for(const [mode,progress] of [['wrong-instance','published'],['missing-health','published'],['original-fault','installed'],['changed-activation','installed'],['lost-install-receipt','resolved'],['old-runtime','published'],['missing-bundled-assertion','published']])test('instance evidence keeps formal progress exact for '+mode,async t=>{
  const f=await publicationFixture(t,['old-runtime','missing-health','original-fault','missing-bundled-assertion'].includes(mode)?'darwin':'plugin',mode);
  await f.tick();await f.tick();await f.tick();const ended=await workerExited(f);
  assert.equal(ended.receipt?.state,mode==='lost-install-receipt'?'installing':'installed',JSON.stringify(ended.receipt));
  await f.tick();await f.tick();
  assert.equal(f.finding().progress,progress,JSON.stringify(f.ops().map(op=>[op.step,f.store.formalEvidence(op.operationId)])));
  assert.equal(f.callsLog().filter(a=>a==='install').length,1);
  assert.equal(f.callsLog().filter(a=>a==='verify').length,progress==='published'?0:1);
  if(mode==='original-fault')assert.equal(f.ops().find(op=>op.step==='verify').state,'failed');
  if(progress==='published'){
    assert.equal(f.ops().find(op=>op.step==='install').state,'unknown');
    assert.deepEqual(publicationView(f),{progress:'published',version:'v1.2.3',installationStatus:'unknown'});
  }
  if(mode==='wrong-instance'){
    const legacy=legacyPeer(t,f,async()=>assert.fail('legacy installer ran during uncertain formal activation'));
    f.gateway.evolution.close();await f.gateway.evolution.idle();
    const s=new Store(f.config.stateDir,f.config), restarted=new Gateway({config:f.config,store:s,agents:[],messenger:{},log(){}});
    try {
      restarted.evolution.recover();
      assert.equal(restarted.runs.maintenance,true);
      const install=f.ops().find(op=>op.step==='install');
      await restarted.evolution.tick();
      await legacy.evolution.install(legacy.pending);
      assert.equal(legacy.store.evolution(legacy.pending.id).state,'install_pending');
      assert.equal(s.deliveryFindings.operation(install.operationId).state,'unknown');
      assert.deepEqual(publicationView(f,s),{progress:'published',version:'v1.2.3',installationStatus:'unknown'});
      assert.deepEqual(f.callsLog(),['merge','publish','install']);
      assert.equal(restarted.runs.maintenance,true);
    } finally {restarted.runs.close();await restarted.close();await restarted.idle();s.close();}
  }
});
