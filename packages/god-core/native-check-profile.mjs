import {quote as argvQuote} from 'shell-quote';
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,realpathSync,readlinkSync,readdirSync,openSync,readSync,closeSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve,relative,basename} from 'node:path';
import {release,version} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {stableFileIdentity} from './file-identity.mjs';
import {requireValue} from './errors.mjs';
export const nativeSyntaxProfile='node-mjs-syntax/v1';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
const command=(file,args)=>execFileSync(file,args,{encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:['ignore','pipe','pipe']});
function ancestry(path,boundary){
 const rows=[];let current=path;
 while(true){const stat=lstatSync(current,{bigint:true});rows.push({path:current,real:realpathSync(current),dev:String(stat.dev),ino:String(stat.ino),mode:String(stat.mode),...(stat.isSymbolicLink()||boundary&&(current===boundary||current.startsWith(boundary+'/'))?{ctime:String(stat.ctimeNs)}:{}),link:stat.isSymbolicLink()?readlinkSync(current):null});const parent=dirname(current);if(parent===current)break;current=parent;}
 return rows;
}
function rpaths(path){if(!existsSync(path))return [];const output=command('/usr/bin/otool',['-l',path]);return [...output.matchAll(/cmd LC_RPATH\s+cmdsize \d+\s+path (.+?) \(offset \d+\)/g)].map(x=>x[1]);}
function expand(path,loader,main){return path.replace(/^@loader_path(?=\/|$)/,dirname(loader)).replace(/^@executable_path(?=\/|$)/,dirname(main));}
// Resolve every dependency edge, including shared-cache images, rather than
// treating an otool list as an attested runtime. Unsupported edges reject reuse.
export function syntaxRuntimeIdentity(node){
 requireValue(process.platform==='darwin'&&process.arch==='arm64'&&process.version==='v26.8.2'&&basename(realpathSync(node))==='node'&&realpathSync(node)===realpathSync(process.execPath),'check_profile_unverified','此语法profile尚未核实当前Node/runtime。');
 const mappedCache=JSON.parse(command('/usr/bin/python3',['-I','-S','-c',"import ctypes,json,platform; p=ctypes.CDLL(None); f=p._dyld_get_shared_cache_uuid; f.argtypes=[ctypes.c_void_p]; f.restype=ctypes.c_bool; b=(ctypes.c_ubyte*16)(); ok=f(b); print(json.dumps({'ok':ok,'arch':platform.machine(),'uuid':bytes(b).hex()}))"]));
 requireValue(mappedCache.ok&&mappedCache.arch==='arm64'&&/^[0-9a-f]{32}$/.test(mappedCache.uuid),'check_profile_unverified','实际映射runtime cache UUID不可核实。');
 const cacheRoot='/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld';
 const cacheFiles=readdirSync(cacheRoot).filter(name=>/^dyld_shared_cache_arm64e(?:\.|$)/.test(name)).sort().map(name=>{const path=join(cacheRoot,name),stat=lstatSync(path,{bigint:true});requireValue(stat.isFile(),'check_profile_unverified','cache族对象不是普通文件。');return {path,real:realpathSync(path),...Object.fromEntries(['dev','ino','mode','size','mtimeNs','ctimeNs'].map(key=>[key,String(stat[key])]))};});
 const primary=join(cacheRoot,'dyld_shared_cache_arm64e'),fd=openSync(primary,'r'),header=Buffer.alloc(128);try{requireValue(readSync(fd,header,0,128,0)===128,'check_profile_unverified','cache头不完整。');}finally{closeSync(fd);}
 requireValue(header.subarray(0,16).toString().startsWith('dyld_v1')&&header.indexOf(Buffer.from(mappedCache.uuid,'hex'))>=16,'check_profile_unverified','磁盘cache族不属于当前映射runtime。');
 requireValue(cacheFiles.length>0&&cacheFiles.length<=256,'check_profile_unverified','系统runtime cache族身份不可核实。');
 const roots=['/bin/sh','/usr/bin/env','/usr/bin/printf',realpathSync(node)],images=new Map(),edges=[];
 for(const main of roots){
  const queue=[{path:main,inherited:[]}],seen=new Set();
  while(queue.length){const entry=queue.shift(),path=existsSync(entry.path)?realpathSync(entry.path):entry.path,key=main+'\0'+path;if(seen.has(key))continue;seen.add(key);requireValue(seen.size<=512,'check_profile_unverified','动态库闭包超过核实预算。');
   const local=rpaths(path).map(p=>expand(p,path,main)),search=[...local,...entry.inherited];
   let uuids;try{uuids=command('/usr/bin/dyld_info',['-uuid',path]);}catch(error){if(entry.weak&&!existsSync(path)&&String(error.stderr).includes('file not found')){images.set(path,{weakAbsent:path});continue;}throw error;}requireValue(/\b[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}\b/.test(uuids),'check_profile_unverified','缺少实际动态库映像身份。');
   if(!images.has(path))images.set(path,existsSync(path)?{file:stableFileIdentity(path),paths:ancestry(entry.path),uuids}:{sharedCachePath:path,uuids});
   // The trusted host/kernel premise is unchanged. Shared-cache images are
   // identified by their actual UUID plus the bounded cache-family metadata
   // and OS runtime identity; this is not cryptographic OS attestation.
   if(!existsSync(path))continue;
   const output=command('/usr/bin/dyld_info',['-dependents',path]);
   let inLibraries=false;const dependencies=[];
   for(const line of output.split('\n')){if(/^    -/.test(line)){inLibraries=line.trim()==='-linked_dylibs:';continue;}if(!inLibraries)continue;const match=line.trim().match(/^(.*?)\s*([/@][^\s]+)$/);if(match)dependencies.push({path:match[2],weak:match[1].includes('weak-link')});}
   for(const {path:dependency,weak} of dependencies){let target=expand(dependency,path,main);
    if(target.startsWith('@rpath/')){target=search.map(root=>join(root,target.slice(7))).find(existsSync);requireValue(target,'check_profile_unverified','动态库rpath无法解析到实际文件。');}
    requireValue(typeof target==='string'&&isAbsolute(target)&&!target.startsWith('@'),'check_profile_unverified','动态库加载路径未核实。');
    requireValue(!existsSync(target)||lstatSync(realpathSync(target)).isFile(),'check_profile_unverified',JSON.stringify({from:path,dependency,target}));
    edges.push({main,from:path,dependency,...(existsSync(target)?{paths:ancestry(target)}:{}),resolved:existsSync(target)?realpathSync(target):target});queue.push({path:target,inherited:search,weak});
   }
  }
 }
 return {mappedCache,bootSession:command('/usr/sbin/sysctl',['-n','kern.bootsessionuuid']).trim(),platform:process.platform,arch:process.arch,osRelease:release(),osVersion:version(),osBuild:command('/usr/bin/sw_vers',['-buildVersion']).trim(),cacheRoot:realpathSync(cacheRoot),cacheFiles,images:[...images].sort(([a],[b])=>a.localeCompare(b)),edges:edges.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))};
}
export function captureSyntaxCheck(check,cwd,{marker='syntax-'+randomUUID(),runtime}={}){
 requireValue(check.reuseProfile===nativeSyntaxProfile&&Array.isArray(check.argv)&&check.argv.length===3&&isAbsolute(check.argv[0])&&check.argv[1]==='--check'&&isAbsolute(check.argv[2])&&check.argv[2].endsWith('.mjs'),'invalid_check_profile','语法profile只接受绝对Node --check 绝对.mjs。');
 const target=resolve(check.argv[2]),node=realpathSync(check.argv[0]),rel=relative(realpathSync(cwd),target);requireValue(rel&&!rel.startsWith('../')&&!isAbsolute(rel),'invalid_check_profile','语法目标必须属于当前声明工作区。');requireValue(check.argv[2]===target&&lstatSync(target).isFile()&&!lstatSync(target).isSymbolicLink()&&realpathSync(target)===target,'check_profile_unverified','语法目标必须是无符号链接的准确普通文件。');
 requireValue(node===realpathSync(process.execPath),'check_profile_unverified','此profile仅核实固定的宿主Node二进制。');
 const observedRuntime=runtime??syntaxRuntimeIdentity(node);
 // Store a complete fingerprint, not repeated hundreds of library/cache rows
 // for every check. Every row participates in this digest; none is truncated.
 const runtimeIdentity={fingerprint:hash(observedRuntime),osBuild:observedRuntime.osBuild,bootSession:observedRuntime.bootSession,mappedCache:observedRuntime.mappedCache,imageCount:observedRuntime.images.length,cacheFileCount:observedRuntime.cacheFiles.length,nodeIdentity:observedRuntime.images.find(([path])=>path===node)?.[1]?.file};
 requireValue(runtimeIdentity.nodeIdentity,'check_profile_unverified','固定Node未包含在已核实runtime闭包。');
 const input={profile:nativeSyntaxProfile,cwd:realpathSync(cwd),target:stableFileIdentity(target),targetPaths:ancestry(target,realpathSync(cwd)),runtime:runtimeIdentity,environment:{LC_ALL:'C'},node};
 const shellCommand=`/usr/bin/env -i LC_ALL=C ${quote(node)} --check ${quote(target)} && /usr/bin/printf '%s' ${quote(marker)}`;
 return {profile:nativeSyntaxProfile,marker,input,inputDigest:hash(input),shell:'/bin/sh',login:false,command:shellCommand,nativeCommand:argvQuote(['/bin/sh','-c',shellCommand])};
}
export function syntaxCheckUnchanged(proof,check,cwd){try{return captureSyntaxCheck(check,cwd,{marker:proof.marker}).inputDigest===proof.inputDigest;}catch{return false;}}
export function syntaxReceiptMatches(proof,item){return item?.type==='commandExecution'&&item.command===proof.nativeCommand&&item.cwd===proof.input.cwd&&item.status==='completed'&&item.exitCode===0&&item.aggregatedOutput===proof.marker&&item.truncated!==true&&item.outputTruncated!==true;}

export function hostSyntaxCheck(argv){
 return Array.isArray(argv)&&argv.length===6&&argv[0]==='/usr/bin/env'&&argv[1]==='-i'&&argv[2]==='LC_ALL=C'&&argv[3]===realpathSync(process.execPath)&&argv[4]==='--check'?{id:'host-syntax',repoIndex:0,argv:[argv[3],argv[4],argv[5]],reuseProfile:nativeSyntaxProfile}:null;
}
