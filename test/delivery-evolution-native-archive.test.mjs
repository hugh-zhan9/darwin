import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const archiveModule='../src/delivery-evolution-native-build.mjs';
const code='Contents/Resources/app';
const lock=`${code}/package-lock.json`, assertion=`${code}/bin/darwin.mjs`, build=`${code}/build.json`;
const dependency=`${code}/node_modules/fixture/index.js`, runtime='Contents/Resources/runtime/node';
const launchers='Contents/Resources/launchers'; // Inert resources, not Mach-O code.
const launcher=`${launchers}/darwin`, resources='Contents/_CodeSignature/CodeResources';
const manifest=JSON.stringify({builtAt:'2026-11-22T00:00:00.000Z',revision:'a'.repeat(40)})+'\n';
const source='export const challenge = 42;\n', lockBytes='{"fixture":true}\n';
const alias=`${code}/node_modules/fixture/entry.js`;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const expected={assertion:{path:assertion,sha256:sha(source)},inputs:[{path:lock,sha256:sha(lockBytes)},{path:build,sha256:sha(manifest)}]};

function scratch(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'native-archive-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function fixture(root,label) {
  const app=join(root,label,'Darwin.app');
  for(const [path,bytes,mode] of [
    ['Contents/Info.plist','<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.fixture.archive</string></dict></plist>\n'],
    [launcher,'inert launcher bytes\n',0o755],[`${launchers}/darwin-desktop`,'inert desktop bytes\n',0o755],
    [build,manifest],[lock,lockBytes],[assertion,source],[`${code}/bin/worker.mjs`,'inert worker bytes\n'],
    [`${code}/ui/app.js`,'inert UI bytes\n'],[dependency,'inert dependency bytes\n'],
    [`${code}/node_modules/fixture/other.js`,'inert dependency bytes\n'],[runtime,'inert runtime bytes\n',0o755],
  ]){
    const file=join(app,path);
    mkdirSync(dirname(file),{recursive:true,mode:0o755});
    writeFileSync(file,bytes,{mode:mode??0o644});
  }
  symlinkSync('index.js',join(app,alias));
  return app;
}
function fixedTool(tool,args) {
  const result=spawnSync(tool,args,{cwd:'/',env:{LC_ALL:'C',COPYFILE_DISABLE:'1'},encoding:'utf8',timeout:10000,maxBuffer:65536});
  assert.equal(result.status,0,result.error?.message??result.stderr);
}
function pack(app,archive) {
  fixedTool('/usr/bin/ditto',['-c','-k','--norsrc','--noextattr','--noqtn','--keepParent',app,archive]);
}

// Known freshly written static data, not evidence of independent recipe execution.
test('compares the complete actual unsigned outputs against separately supplied input and assertion identities',async t=>{
  const {compareNativeDarwinUnsignedApps}=await import(archiveModule);
  const root=scratch(t), reference=fixture(root,'reference'), candidate=fixture(root,'matched');
  const result=compareNativeDarwinUnsignedApps(candidate,reference,expected);
  assert.equal(result.assertionDigest,sha(source));
  assert.match(result.membersDigest,/^[a-f0-9]{64}$/);
  assert.throws(()=>compareNativeDarwinUnsignedApps(candidate,candidate,expected),{code:'formal_native_app_not_distinct'});
  assert.throws(()=>compareNativeDarwinUnsignedApps(candidate,reference,{...expected,inputs:[]}),{code:'formal_native_input_changed'});
  for(const [path,bytes,code] of [
    [lock,'stale lock bytes\n','formal_native_input_changed'],[build,'stale input manifest\n','formal_native_input_changed'],
    [assertion,'export const challenge = 21;\n','formal_native_assertion_changed'],
    [dependency,'stale dependency bytes\n','formal_archive_contents_changed'],[runtime,'stale runtime bytes\n','formal_archive_contents_changed'],
  ])await t.test(path,()=>{
    const bad=fixture(root,code+sha(path));
    writeFileSync(join(bad,path),bytes);
    assert.throws(()=>compareNativeDarwinUnsignedApps(bad,reference,expected),{code});
    assert.throws(()=>compareNativeDarwinUnsignedApps(reference,bad,expected),{code});
  });
  const wrong=structuredClone(expected);
  wrong.assertion.sha256=sha('unrelated assertion');
  assert.throws(()=>compareNativeDarwinUnsignedApps(candidate,reference,wrong),{code:'formal_native_assertion_changed'});
  for(const app of [candidate,reference])writeFileSync(join(app,lock),'same stale lock bytes\n');
  assert.throws(()=>compareNativeDarwinUnsignedApps(candidate,reference,expected),{code:'formal_native_input_changed'});
});

test('takes member identity from an actual app and rejects unsupported snapshot entries',async t=>{
  const {captureNativeDarwinMembers,assertNativeDarwinMembers}=await import(archiveModule);
  const root=scratch(t), app=fixture(root,'snapshot'), captured=captureNativeDarwinMembers(app);
  const members=new Map(captured.members.map(([path,...facts])=>[path,facts]));
  assert.deepEqual(members.get(`Darwin.app/${build}`),[0o100000,0o644,Buffer.byteLength(manifest),sha(manifest)]);
  assert.deepEqual(members.get(`Darwin.app/${alias}`),[0o120000,lstatSync(join(app,alias)).mode&0o777,8,'index.js']);
  assert.deepEqual(members.get(`Darwin.app/${launchers}`),[0o040000,lstatSync(join(app,launchers)).mode&0o777,0,null]);
  assert.equal(assertNativeDarwinMembers(app,captured.membersDigest).membersDigest,captured.membersDigest);
  writeFileSync(join(app,`${code}/._build.json`),'sidecar');
  assert.throws(()=>captureNativeDarwinMembers(app),{code:'formal_archive_invalid'});
  rmSync(join(app,`${code}/._build.json`));
  linkSync(join(app,build),join(app,`${code}/hardlink`));
  assert.throws(()=>captureNativeDarwinMembers(app),{code:'formal_native_app_invalid'});
});

const recipeDigest=sha('fixed fixture recipe input identity');
const sealCode=['Contents/MacOS/darwin','Contents/MacOS/darwin-desktop',runtime];
function format3Fixture(root,label){
  const app=fixture(root,label), bytes=JSON.stringify({...JSON.parse(manifest),buildFormat:3,build:recipeDigest})+'\n';
  writeFileSync(join(app,build),bytes);
  mkdirSync(join(app,'Contents/MacOS'));
  for(const path of sealCode)writeFileSync(join(app,path),'inert code fixture\n',{mode:0o755});
  return {app,bytes};
}

test('native sealing refuses stale comparisons, wrong recipe, pre-existing slots and unpinned tools before signing',async t=>{
  const {captureNativeDarwinMembers,compareNativeDarwinUnsignedApps,sealNativeDarwinArchive}=await import(archiveModule);
  const root=scratch(t), {app,bytes}=format3Fixture(root,'signer'), {app:reference}=format3Fixture(root,'reference');
  const directory=dirname(app), staging=join(directory,'sealed');chmodSync(directory,0o700);
  const {membersDigest}=compareNativeDarwinUnsignedApps(app,reference,{...expected,inputs:[expected.inputs[0],{path:build,sha256:sha(bytes)}]});
  // These fake digests are never authorized, so no actual tool can be run.
  const context={unsignedMembersDigest:membersDigest,recipeDigest,toolPins:{codesign:sha('not codesign'),ditto:sha('not ditto')}};
  writeFileSync(join(app,assertion),'changed assertion after comparison\n');
  await assert.rejects(sealNativeDarwinArchive(directory,context),{code:'formal_archive_contents_changed'});
  writeFileSync(join(app,assertion),source);
  await assert.rejects(sealNativeDarwinArchive(directory,{...context,recipeDigest:sha('different recipe')}),{code:'formal_native_seal_manifest_invalid'});
  writeFileSync(join(app,build),manifest);
  await assert.rejects(sealNativeDarwinArchive(directory,{...context,unsignedMembersDigest:captureNativeDarwinMembers(app).membersDigest}),{code:'formal_native_seal_manifest_invalid'});
  writeFileSync(join(app,build),bytes);
  mkdirSync(dirname(join(app,resources)));writeFileSync(join(app,resources),'pre-existing resource seal');
  await assert.rejects(sealNativeDarwinArchive(directory,{...context,unsignedMembersDigest:captureNativeDarwinMembers(app).membersDigest}),{code:'formal_native_seal_snapshot_invalid'});
  rmSync(dirname(join(app,resources)),{recursive:true});
  writeFileSync(staging,'protected inert data');
  await assert.rejects(sealNativeDarwinArchive(directory,context),{code:'formal_native_seal_slot_invalid'});
  assert.equal(readFileSync(staging,'utf8'),'protected inert data');rmSync(staging);
  chmodSync(directory,0o755);
  await assert.rejects(sealNativeDarwinArchive(directory,context),{code:'formal_native_seal_slot_invalid'});
  chmodSync(directory,0o700);
  await assert.rejects(sealNativeDarwinArchive(directory,context),{code:'formal_native_seal_tool_unverified'});
  assert.equal(lstatSync(staging,{throwIfNoEntry:false}),undefined);
  assert.equal(captureNativeDarwinMembers(app).membersDigest,membersDigest);
});

test('native seal transition accepts only signature members and bytes of the fixed code paths',async t=>{
  const {captureNativeDarwinMembers,assertNativeDarwinSigningChanges}=await import(archiveModule);
  const root=scratch(t), {app,bytes}=format3Fixture(root,'unsigned'), {app:after}=format3Fixture(root,'after');
  const before=captureNativeDarwinMembers(app), observe=()=>captureNativeDarwinMembers(after);
  // This is an inert transition fixture, not an actual signed App.
  for(const path of sealCode.slice(0,2))writeFileSync(join(after,path),'inert longer payload standing in for a signature\n');
  mkdirSync(dirname(join(after,resources)));writeFileSync(join(after,resources),'inert seal bytes');
  const requirements='Contents/_CodeSignature/CodeRequirements';writeFileSync(join(after,requirements),'inert signature record');
  assert.doesNotThrow(()=>assertNativeDarwinSigningChanges(before,observe()));
  writeFileSync(join(after,build),bytes.trimEnd());
  assert.throws(()=>assertNativeDarwinSigningChanges(before,observe()),{code:'formal_native_seal_contents_changed'});
  writeFileSync(join(after,build),bytes);
  chmodSync(join(after,sealCode[1]),0o644);
  assert.throws(()=>assertNativeDarwinSigningChanges(before,observe()),{code:'formal_native_seal_contents_changed'});
  chmodSync(join(after,sealCode[1]),0o755);
  writeFileSync(join(after,`${code}/unexpected`),'extra');
  assert.throws(()=>assertNativeDarwinSigningChanges(before,observe()),{code:'formal_native_seal_contents_changed'});
  rmSync(join(after,`${code}/unexpected`));
  writeFileSync(join(after,runtime),'modified runtime');
  assert.throws(()=>assertNativeDarwinSigningChanges(before,observe()),{code:'formal_native_seal_contents_changed'});
  writeFileSync(join(after,runtime),'inert code fixture\n');
  const unexpectedSeal=join(dirname(join(after,resources)),'unexpected');
  writeFileSync(unexpectedSeal,'not a signature record');
  assert.throws(()=>assertNativeDarwinSigningChanges(before,observe()),{code:'formal_native_seal_contents_changed'});
  rmSync(unexpectedSeal);
  rmSync(join(after,resources));
  assert.throws(()=>assertNativeDarwinSigningChanges(before,observe()),{code:'formal_native_seal_contents_changed'});
});

test('reads a real ZIP of a static signed snapshot, verifies exact members and optionally extracts it', {skip:process.platform!=='darwin'}, async t=>{
  const {captureNativeDarwinMembers,assertNativeDarwinMembers,inspectNativeDarwinArchive}=await import(archiveModule);
  const root=scratch(t), app=fixture(root,'signed'), archive=join(root,'package');
  fixedTool('/usr/bin/codesign',['--force','--deep','--sign','-',app]);
  fixedTool('/usr/bin/codesign',['--verify','--deep','--strict',app]);
  const snapshot=captureNativeDarwinMembers(app), signature=snapshot.members.filter(([name,type])=>name.includes('/_CodeSignature/')&&type===0o100000);
  assert.ok(signature.some(([path])=>path===`Darwin.app/${resources}`));
  assert.ok(signature.length>1);
  pack(app,archive);
  const artifactDigest=sha(readFileSync(archive)); // This is a tiny fixture, not the production reader.
  const {membersDigest}=snapshot;
  assert.deepEqual(await inspectNativeDarwinArchive(archive,{membersDigest}),{artifactDigest,membersDigest});
  const directory=join(root,'activation');mkdirSync(directory,{mode:0o700});
  const extracted=await inspectNativeDarwinArchive(archive,{artifactDigest,membersDigest,directory});
  assert.equal(extracted.bundle,join(directory,'Darwin.app'));
  assert.deepEqual(assertNativeDarwinMembers(extracted.bundle,membersDigest),snapshot);
  await assert.rejects(inspectNativeDarwinArchive(archive,{artifactDigest:'0'.repeat(64),membersDigest}));

  const change=(path,bytes)=>[()=>writeFileSync(join(app,path),bytes),()=>writeFileSync(join(app,path),readFileSync(join(extracted.bundle,path)))];
  const mode=path=>[()=>chmodSync(join(app,path),0o700),()=>chmodSync(join(app,path),lstatSync(join(extracted.bundle,path)).mode&0o777)];
  const corrupt=path=>{
    const bytes=readFileSync(join(app,path));
    assert.ok(bytes.length>0);
    bytes[0]^=1;
    return change(path,bytes);
  };
  for(const [name,[alter,restore],errorCode='formal_archive_contents_changed'] of [
    ['a changed resource seal',corrupt(resources)],
    ...signature.filter(([name])=>name!==`Darwin.app/${resources}`).map(([name])=>[name,change(name.slice('Darwin.app/'.length),'different signature record')]),
    ['builtAt raw bytes',change(build,manifest.replace('00:00:00','00:00:01'))],
    ['revision raw bytes',change(build,manifest.replace('a'.repeat(40),'b'.repeat(40)))],
    ['JSON formatting only',change(build,manifest.trimEnd())],
    ['directory mode',mode(launchers)],['executable mode',[()=>chmodSync(join(app,launcher),0o644),()=>chmodSync(join(app,launcher),0o755)]],
    ['symlink target with same length and target contents',[()=>{rmSync(join(app,alias));symlinkSync('other.js',join(app,alias));},()=>{rmSync(join(app,alias));symlinkSync('index.js',join(app,alias));}]],
    ['missing worker',[()=>rmSync(join(app,`${code}/bin/worker.mjs`)),()=>writeFileSync(join(app,`${code}/bin/worker.mjs`),'inert worker bytes\n')]],
    ['extra dependency',[()=>writeFileSync(join(app,`${code}/extra.js`),'stale'),()=>rmSync(join(app,`${code}/extra.js`))]],
    ['AppleDouble',[()=>writeFileSync(join(app,`${code}/._build.json`),'sidecar'),()=>rmSync(join(app,`${code}/._build.json`))],'formal_archive_invalid'],
  ])await t.test(name,async()=>{
    const other=join(root,`rejected-${sha(name)}`);
    alter();
    try {
      pack(app,other);
      await assert.rejects(inspectNativeDarwinArchive(other,{membersDigest}),{code:errorCode});
      assert.throws(()=>assertNativeDarwinMembers(app,membersDigest),{code:errorCode});
    } finally {restore();}
  });
});
