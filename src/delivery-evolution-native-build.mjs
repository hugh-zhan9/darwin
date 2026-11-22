import { chmodSync, closeSync, constants, createWriteStream, fstatSync, lchmodSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join, posix } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import { fingerprint, within } from './evolution-policy.mjs';
import { assertFormalPackageFile, readFormalPackage } from './delivery-evolution-executor.mjs';
import { formalHash, readFormalBytes, requirePublication as require } from './delivery-evolution-channel.mjs';
import { stableFileIdentity } from '../packages/god-core/file-identity.mjs';

const appName='Darwin.app', dirType=0o040000, fileType=0o100000, linkType=0o120000;
const invalidArchive='formal_archive_invalid', changedContents='formal_archive_contents_changed';
const invalidApp='formal_native_app_invalid', changedApp='formal_native_app_changed';
const invalidLink='formal_archive_link_invalid';
const fileFlags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
const sameStat=(a,b)=>['dev','ino','mode','nlink','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
const isSidecar=entry=>posix.basename(entry).startsWith('._');

function archiveName(entry) {
  const segments=entry.split('/');
  require(segments[0]===appName && Buffer.byteLength(entry)<=1024 && segments.length<=32 &&
    segments.every(p=>p && Buffer.byteLength(p)<=255 && p!=='.' && p!=='..' && !/[\\\u0000-\u001f�]/.test(p)),invalidArchive);
  return entry.normalize('NFC').toLowerCase();
}
function memberBudget() {
  let count=0,total=0;
  return length=>require(++count<=100000 && Number.isSafeInteger(length) && length>=0 && length<=512*1024*1024 &&
    (total+=length)<=4*1024*1024*1024,invalidArchive);
}
function linkTarget(entry,bytes,strict) {
  const target=bytes.toString('utf8'), resolved=posix.normalize(posix.join(posix.dirname(entry),target));
  require(target && !posix.isAbsolute(target) && (resolved===appName||resolved.startsWith(appName+'/')) &&
    !/[\\\u0000-\u001f�]/.test(target) && (!strict || Buffer.from(target).equals(bytes)),invalidLink);
  return target;
}
function checkInstalledLink(bundle,file,target) {
  require(readlinkSync(file)===target && within(bundle,realpathSync(file)),invalidLink);
}
function memberIdentity(members) {
  members.sort(([a],[b])=>a<b?-1:a>b?1:0);
  const hash=createHash('sha256').update('darwin-native-members/v1\n');
  for(const member of members)hash.update(JSON.stringify(member)).update('\n');
  return {members,membersDigest:hash.digest('hex')};
}

// Shared bounded reader. The v1 projection and AppleDouble treatment are kept
// only for existing packages; native identity includes lengths and raw links.
async function readZip(output,{parent,onMember,strict=false}) {
  assertFormalPackageFile(output);
  const fd=openSync(output.file,fileFlags);
  let zip;
  try {
    require(sameStat(output.identity,fstatSync(fd,{bigint:true})),invalidArchive);
    zip=await yauzl.fromFdPromise(fd,{strictFileNames:true,validateEntrySizes:true});
    const seen=new Map(), dirs=[], links=[], budget=memberBudget(), bundle=parent&&join(parent,appName);
    for await(const item of zip.eachEntry()){
      const entry=item.fileName.replace(/\/$/,''), key=archiveName(entry);
      const attrs=item.externalFileAttributes>>>16,type=attrs&0o170000,mode=attrs&0o777;
      const length=item.uncompressedSize, directory=type===dirType;
      budget(length);
      require(!(item.generalPurposeBitFlag&1) && !seen.has(key) && [dirType,fileType,linkType].includes(type) &&
        (directory?length===0&&item.fileName.endsWith('/'):!item.fileName.endsWith('/')) &&
        (entry===appName?directory:seen.get(archiveName(posix.dirname(entry)))===posix.dirname(entry)) &&
        (!strict || !(attrs&0o7000)),invalidArchive);
      seen.set(key,directory?entry:null);
      if(isSidecar(entry)){
        require(!strict && type===fileType && length<=1024*1024,invalidArchive);
        continue;
      }
      const target=parent&&join(parent,entry);
      if(directory){
        if(strict){
          // Directory records have no payload. Still verify the decoded size and CRC.
          const stream=await zip.openReadStreamPromise(item);
          for await(const part of stream)require(part.length===0,invalidArchive);
          require(item.crc32===0,invalidArchive);
        }
        if(target){mkdirSync(target,{mode:0o700});dirs.push([target,mode]);}
        onMember?.([entry,type,mode,0,null]);continue;
      }
      if(type===linkType)require(length>0 && length<=4096,invalidLink);
      const stream=await zip.openReadStreamPromise(item);
      if(type===linkType){
        const data=[];for await(const part of stream)data.push(part);
        const bytes=Buffer.concat(data);require(crc32(bytes)===item.crc32,invalidArchive);
        const link=linkTarget(entry,bytes,strict);
        if(target)links.push([target,link,mode]);
        onMember?.([entry,type,mode,length,strict?link:fingerprint(bytes)]);continue;
      }
      let crc=0;
      const content=onMember && createHash('sha256');
      function digest(chunk){crc=crc32(chunk,crc);content?.update(chunk);}
      if(target){
        const hash=new Transform({transform(chunk,_encoding,done){digest(chunk);done(null,chunk);}});
        await pipeline(stream,hash,createWriteStream(target,{mode,flags:'wx'}));
        chmodSync(target,mode);
      }else{
        await pipeline(stream,new Writable({write(chunk,_encoding,done){digest(chunk);done();}}));
      }
      require(crc===item.crc32,invalidArchive);
      if(content)onMember([entry,type,mode,length,content.digest('hex')]);
    }
    require(seen.get('darwin.app')===appName,'formal_archive_incomplete');
    for(const [file,target,mode] of links){
      symlinkSync(target,file);
      if(strict && (lstatSync(file).mode&0o777)!==mode)lchmodSync(file,mode);
    }
    for(const [file,target] of links)checkInstalledLink(bundle,file,target);
    for(const [dir,mode] of dirs.reverse())chmodSync(dir,mode);
    require(sameStat(output.identity,fstatSync(fd,{bigint:true})),invalidArchive);
    assertFormalPackageFile(output);
    return bundle;
  }finally{
    if(zip)zip.close(); // yauzl owns the descriptor after a successful open.
    else closeSync(fd);
  }
}

export function materializeLegacyDarwinZip(output,parent,members) {
  return readZip(output,{parent,onMember:members && (([name,type,mode,,digest])=>members.push([name,type,mode,digest]))});
}

function appRoot(app) {
  require(typeof app==='string' && isAbsolute(app) && realpathSync.native(app)===app,invalidApp);
  const stat=lstatSync(app,{bigint:true});
  require(stat.isDirectory(),invalidApp);
  return stat;
}
function memberFile(file,expected,buffer) {
  require(expected.nlink===1n,invalidApp);
  const fd=openSync(file,fileFlags);
  try {
    require(sameStat(expected,fstatSync(fd,{bigint:true})),changedApp);
    const hash=createHash('sha256'), size=Number(expected.size);
    for(let offset=0;offset<size;){
      const count=readSync(fd,buffer,0,Math.min(buffer.length,size-offset),offset);
      require(count>0,changedApp);
      hash.update(buffer.subarray(0,count));offset+=count;
    }
    require(sameStat(expected,fstatSync(fd,{bigint:true})),changedApp);
    return hash.digest('hex');
  }finally{closeSync(fd);}
}

// Caller must supply the actual frozen, exclusively held read-only view, not a
// candidate path or receipt. This is a filesystem identity, not a signature,
// proof of OS isolation, or proof that a recipe produced the App.
export function captureNativeDarwinMembers(app) {
  const root=appRoot(app), members=[], names=new Set(), buffer=Buffer.allocUnsafe(1024*1024), budget=memberBudget();
  function visit(file,entry,before) {
    const key=archiveName(entry), type=Number(before.mode&0o170000n),mode=Number(before.mode&0o777n);
    const length=type===dirType?0:Number(before.size);
    budget(length);
    require(!isSidecar(entry) && !names.has(key) && [dirType,fileType,linkType].includes(type) && !(before.mode&0o7000n),invalidArchive);
    names.add(key);
    let payload=null;
    if(type===dirType){
      const dir=opendirSync(file);
      try {
        for(let item;(item=dir.readSync());)visit(join(file,item.name),entry+'/'+item.name,lstatSync(join(file,item.name),{bigint:true}));
      }finally{dir.closeSync();}
    }else if(type===linkType){
      require(length>0 && length<=4096,invalidLink);
      const bytes=readlinkSync(file,{encoding:'buffer'});
      require(bytes.length===length,changedApp);
      payload=linkTarget(entry,bytes,true);
      checkInstalledLink(app,file,payload);
    }else payload=memberFile(file,before,buffer);
    require(sameStat(before,lstatSync(file,{bigint:true})),changedApp);
    members.push([entry,type,mode,length,payload]);
  }
  visit(app,appName,root);
  return memberIdentity(members);
}

// expected is provided by the trusted verifier: `inputs` identify actual
// packaged copies/metadata (e.g. lock file and exact prepared build manifest),
// and `assertion` identifies the compiled output of the reviewed input graph.
// Every path is App-relative. The full, independently produced reference tree
// supplies the remaining expectations, including the runtime and dependencies.
export function compareNativeDarwinUnsignedApps(candidate,reference,{inputs,assertion}) {
  const a=appRoot(candidate), b=appRoot(reference);
  require((a.dev!==b.dev || a.ino!==b.ino) && !within(candidate,reference) && !within(reference,candidate),'formal_native_app_not_distinct');
  require(Array.isArray(inputs) && inputs.length>0 && inputs.length<=512,'formal_native_input_changed');
  const actual=captureNativeDarwinMembers(candidate), independent=captureNativeDarwinMembers(reference);
  for(const {members} of [actual,independent]){
    const files=new Map(members.filter(([,type])=>type===fileType).map(([name,,,,sha256])=>[name,sha256]));
    const matches=record=>typeof record?.path==='string' && formalHash(record.sha256) && files.get(`${appName}/${record.path}`)===record.sha256;
    require(inputs.every(matches),'formal_native_input_changed');
    require(matches(assertion),'formal_native_assertion_changed');
  }
  require(actual.membersDigest===independent.membersDigest,changedContents);
  return {...actual,assertionDigest:assertion.sha256};
}

// At initial receipt, use the signed snapshot's digest from capture above, and
// at install use both digests from trusted storage. The caller selects the fixed
// package path; readFormalPackage measures the actual raw bytes at that path.
// For install, directory is a private staging parent. A failed call never
// returns an installable bundle; the caller must discard its staging directory.
export async function inspectNativeDarwinArchive(file,{artifactDigest,membersDigest,directory}) {
  require(formalHash(membersDigest),'formal_archive_reference_unverified');
  if(directory!==undefined)appRoot(directory);
  const output=readFormalPackage(file,{expected:artifactDigest}), members=[];
  const bundle=await readZip(output,{parent:directory,strict:true,onMember:member=>members.push(member)});
  require(memberIdentity(members).membersDigest===membersDigest,changedContents);
  return {artifactDigest:output.digest,membersDigest,...(bundle&&{bundle})};
}

const nativeManifest='Contents/Resources/app/build.json';
const nativeLaunchers=['Contents/MacOS/darwin','Contents/MacOS/darwin-desktop'];
const nativeRuntime='Contents/Resources/runtime/node';
const signatureRoot=`${appName}/Contents/_CodeSignature`;
const resourceSeal=`${signatureRoot}/CodeResources`;
const signatureRecords=new Set(['CodeResources','CodeDirectory','CodeSignature','CodeRequirements','CodeRequirements-1','CodeEntitlements','CodeEntitlementsDER']);
const signatureMember=name=>name===signatureRoot || name.startsWith(signatureRoot+'/');
const sealTools=Object.freeze({codesign:'/usr/bin/codesign',ditto:'/usr/bin/ditto'});
const sealToolUnverified='formal_native_seal_tool_unverified';
const sealChanged='formal_native_seal_contents_changed';

function checkedTool(role,digest) {
  require(process.platform==='darwin' && formalHash(digest),sealToolUnverified);
  const file=sealTools[role];
  const observed=stableFileIdentity(file);
  require(observed.resolved===file && observed.sha256===digest,sealToolUnverified);
  return file;
}
function runSealTool(role,pin,stage,cwd,args) {
  const file=checkedTool(role,pin);
  const result=spawnSync(file,args,{cwd,env:{HOME:cwd,TMPDIR:cwd,PATH:'/usr/bin:/bin',LC_ALL:'C',COPYFILE_DISABLE:'1'},
    stdio:'ignore',timeout:300000,killSignal:'SIGKILL'});
  require(!result.error && result.status===0 && result.signal===null,stage);
  checkedTool(role,pin);
}
function unsignedSealSnapshot(app,actual,recipeDigest) {
  const members=new Map(actual.members.map(row=>[row[0],row]));
  require(!actual.members.some(([name])=>signatureMember(name)) && [...nativeLaunchers,nativeRuntime].every(path=>{
    const member=members.get(`${appName}/${path}`);
    return member?.[1]===fileType && !!(member[2]&0o111) && member[3]>0;
  }),'formal_native_seal_snapshot_invalid');
  const record=members.get(`${appName}/${nativeManifest}`);
  const badManifest='formal_native_seal_manifest_invalid';
  require(record?.[1]===fileType && record[3]>0 && record[3]<=8*1024*1024,badManifest);
  const bytes=readFormalBytes(join(app,nativeManifest),8*1024*1024);
  let manifest;
  try{manifest=JSON.parse(bytes);}catch{require(false,badManifest);}
  require(fingerprint(bytes)===record[4] && manifest?.buildFormat===3 && manifest.build===recipeDigest,badManifest);
}

// Guard the membership transition observed around the pinned codesign steps.
// Embedded Mach-O signatures change the bytes/length of the two built
// launchers; the pinned signer is the trust boundary for those byte changes.
// Keep the admitted official Node binary byte-identical, including its existing
// signature. This structural guard never substitutes for strict verification.
export function assertNativeDarwinSigningChanges(before,after) {
  const appCode=new Set(nativeLaunchers.map(path=>`${appName}/${path}`));
  const remaining=new Map(after.members.map(row=>[row[0],row]));
  for(const row of before.members){
    const [name,type,mode,length,payload]=row, current=remaining.get(name);
    require(!signatureMember(name) && current?.[1]===type && current[2]===mode &&
      (appCode.has(name) ? type===fileType && current[3]>0 : current[3]===length && current[4]===payload),sealChanged);
    remaining.delete(name);
  }
  require(remaining.get(signatureRoot)?.[1]===dirType && remaining.get(resourceSeal)?.[1]===fileType &&
    remaining.get(resourceSeal)[3]>0,sealChanged);
  remaining.delete(signatureRoot);
  for(const [name,[,type]] of remaining){
    require(posix.dirname(name)===signatureRoot && signatureRecords.has(posix.basename(name)) && type===fileType,sealChanged);
  }
}

// Only the authorized offline signer calls this after the two actual unsigned
// trees matched and the builder and all writable descendants have exited.
// Directory is a fixed deployment-owned slot, held exclusively throughout;
// neither the slot nor expected digests/pins may come from a candidate request.
// On failure the slot is consumed: never publish its on-disk partial output.
export async function sealNativeDarwinArchive(directory,{unsignedMembersDigest,recipeDigest,toolPins}) {
  require(formalHash(unsignedMembersDigest) && formalHash(recipeDigest),'formal_archive_reference_unverified');
  const dir=appRoot(directory), slot=join(directory,'sealed'), app=join(directory,appName);
  require(dir.uid===BigInt(process.getuid()) && !(dir.mode&0o077n) && !lstatSync(slot,{throwIfNoEntry:false}),
    'formal_native_seal_slot_invalid');
  const before=assertNativeDarwinMembers(app,unsignedMembersDigest);
  unsignedSealSnapshot(app,before,recipeDigest);
  const pins={codesign:toolPins?.codesign,ditto:toolPins?.ditto};
  checkedTool('codesign',pins.codesign);
  checkedTool('ditto',pins.ditto);
  mkdirSync(slot,{mode:0o700}); // Exclusive; no previous attempt can be overwritten.
  const [launcher,desktop]=nativeLaunchers.map(path=>join(app,path)), runtime=join(app,nativeRuntime);
  for(const target of [desktop,app]){
    runSealTool('codesign',pins.codesign,'formal_native_sign_failed',slot,['--force','--sign','-','--timestamp=none',target]);
  }
  for(const target of [runtime,desktop,launcher]){
    runSealTool('codesign',pins.codesign,'formal_native_signature_invalid',slot,['--verify','--strict',target]);
  }
  runSealTool('codesign',pins.codesign,'formal_native_signature_invalid',slot,['--verify','--deep','--strict',app]);
  const signed=captureNativeDarwinMembers(app);
  assertNativeDarwinSigningChanges(before,signed);
  const file=join(slot,'package');
  require(!lstatSync(file,{throwIfNoEntry:false}),'formal_native_seal_slot_invalid');
  runSealTool('ditto',pins.ditto,'formal_native_archive_failed',slot,['-c','-k','--norsrc','--noextattr','--noqtn','--keepParent',app,file]);
  const {artifactDigest}=await inspectNativeDarwinArchive(file,{membersDigest:signed.membersDigest});
  assertNativeDarwinMembers(app,signed.membersDigest);
  return {schema:'darwin-native-seal/v1',unsignedMembersDigest,recipeDigest,signing:{recipe:'darwin-native-adhoc/v1',toolPins:pins},
    signed,file,artifactDigest};
}

// Instance readback uses the same full signed member identity, including the
// manifest's original bytes, from the actual loaded App rather than the ZIP.
export function assertNativeDarwinMembers(app,membersDigest) {
  require(formalHash(membersDigest),'formal_archive_reference_unverified');
  const actual=captureNativeDarwinMembers(app);
  require(actual.membersDigest===membersDigest,changedContents);
  return actual;
}
