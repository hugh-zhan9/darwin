import * as fs from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {homedir,release} from 'node:os';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const SOURCE=fileURLToPath(import.meta.url);
const flags=fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
const ENV=Object.freeze({PATH:'/usr/bin:/bin',LANG:'C'});
const profiles=new Set(['module','commonjs']);
const hash=value=>createHash('sha256').update(value).digest('hex');
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
const fingerprints=new Map();
function fileFingerprint(unresolved,budget){
  const path=fs.realpathSync(unresolved), selected=fs.lstatSync(path,{bigint:true});
  if(!selected.isFile()||selected.size>256n*1024n*1024n)throw new Error('Unsupported parser runtime file.');
  const memo=fingerprints.get(path), key=stamp(selected);
  if(memo?.stamp===key)return memo;
  budget.remaining-=Number(selected.size);
  if(budget.remaining<0)throw new Error('Parser runtime read budget exhausted.');
  const fd=fs.openSync(path,fs.constants.O_RDONLY|flags);
  try{
    if(stamp(fs.fstatSync(fd,{bigint:true}))!==key)throw new Error('Parser runtime changed.');
    const digest=createHash('sha256'), buf=Buffer.alloc(128*1024);
    let offset=0;
    while(offset<Number(selected.size)){
      const n=fs.readSync(fd,buf,0,Math.min(buf.length,Number(selected.size)-offset),offset);
      if(n<1)throw new Error('Parser runtime changed.');
      offset+=n;digest.update(buf.subarray(0,n));
    }
    if(stamp(fs.fstatSync(fd,{bigint:true}))!==key||stamp(fs.lstatSync(path,{bigint:true}))!==key)
      throw new Error('Parser runtime changed.');
    const result={path,stamp:key,digest:digest.digest('hex')};
    if(fingerprints.size<128||fingerprints.has(path))fingerprints.set(path,result);
    return result;
  }finally{fs.closeSync(fd);}
}
function parserIdentity(argv){
  try{
    const objects=process.report.getReport().sharedObjects;
    if(!Array.isArray(objects)||objects.length>64)return null;
    // Linux vDSO is kernel-owned, not a file. Unknown runtime objects fail
    // closed, including systems whose shared cache is not fingerprintable.
    if(objects.some(p=>!isAbsolute(p)&&!(process.platform==='linux'&&/^linux-(?:vdso|gate)\.so\.1$/.test(p))))return null;
    const budget={remaining:256*1024*1024};
    return hash(JSON.stringify(['darwin-node-syntax/v1',argv,ENV,'/',process.arch,process.platform,release(),
      Object.entries(process.versions).sort(),[SOURCE,process.execPath,...objects.filter(p=>isAbsolute(p)).sort()].map(path=>fileFingerprint(path,budget))]));
  }catch{return null;}
}
function privateDirectory(path,create=false){
  if(!isAbsolute(path)||resolve(path)!==path)throw new Error('Invalid verification cache directory.');
  const parent=dirname(path);
  if(create){
    if(!fs.existsSync(parent)&&fs.realpathSync(dirname(parent))===dirname(parent))fs.mkdirSync(parent,{mode:0o700});
    check(parent);
    try{fs.mkdirSync(path,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
  }else check(parent);
  return check(path);
  function check(value){
    const st=fs.lstatSync(value,{bigint:true});
    if(!st.isDirectory()||st.uid!==BigInt(process.getuid())||(st.mode&0o077n)!==0n||fs.realpathSync(value)!==value)
      throw new Error('Verification cache requires private directories.');
    return st.dev+':'+st.ino;
  }
}
function location(directory,key){
  // Fixed number of slots, so arbitrary source changes cannot grow storage.
  return join(directory,'pass-'+key.slice(0,2)+'.json');
}
const safeEntry=st=>st.isFile()&&st.nlink===1n&&st.uid===BigInt(process.getuid())&&(st.mode&0o077n)===0n&&st.size<=256n;
function lookup(directory,key){
  try{
    const identity=privateDirectory(directory), path=location(directory,key);
    const st=fs.lstatSync(path,{bigint:true});
    if(!safeEntry(st))return false;
    const fd=fs.openSync(path,fs.constants.O_RDONLY|flags);
    try{
      const pre=fs.fstatSync(fd,{bigint:true});
      if(!safeEntry(pre)||stamp(pre)!==stamp(st))return false;
      const bytes=Buffer.alloc(Number(pre.size)+1);
      const n=fs.readSync(fd,bytes,0,bytes.length,0);
      return n===Number(pre.size)&&stamp(fs.fstatSync(fd,{bigint:true}))===stamp(pre)&&
        stamp(fs.lstatSync(path,{bigint:true}))===stamp(pre)&&privateDirectory(directory)===identity&&
        bytes.subarray(0,n).toString('utf8')===JSON.stringify({v:1,key,outcome:'pass'});
    }finally{fs.closeSync(fd);}
  }catch{return false;}
}
function remember(directory,key){
  let temp,owned=false;
  try{
    const identity=privateDirectory(directory,true);
    temp=location(directory,key)+'.pending';
    const fd=fs.openSync(temp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|flags,0o600);
    owned=true;
    try{fs.writeFileSync(fd,JSON.stringify({v:1,key,outcome:'pass'}));fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    if(privateDirectory(directory)!==identity)return;
    fs.renameSync(temp,location(directory,key));owned=false;
  }catch{/* cache is optional; never affects verification */}
  finally{if(owned)try{fs.unlinkSync(temp);}catch{/* best effort */}}
}
function defaultDirectory(){
  try{return join(fs.realpathSync(homedir()),'.darwin','verification-cache-v1');}catch{return null;}
}

/** Only an explicit offline syntax preview may opt into this cache. */
export function checkDarwinNodeSyntax(text,{dialect,cacheDirectory,offlinePreview=false,validateSnapshot}={}){
  if(typeof text!=='string'||Buffer.byteLength(text)>64*1024||text.includes('\u0000')||!profiles.has(dialect))
    throw new Error('Expected up to 64 KiB of JavaScript source with an explicit dialect.');
  const argv=['--check','--input-type='+dialect];
  const directory=offlinePreview?(cacheDirectory??defaultDirectory()):null;
  const parser=directory?parserIdentity(argv):null;
  const key=parser?hash(JSON.stringify([parser,hash(text)])):null;
  if(key&&lookup(directory,key)&&parserIdentity(argv)===parser){
    if(validateSnapshot?.()===false)return {outcome:'unknown',evidence:'source-changed'};
    return {outcome:'pass',evidence:'cached-preview'};
  }
  const result=spawnSync(process.execPath,argv,{cwd:'/',env:ENV,shell:false,input:text,encoding:'utf8',timeout:3000,maxBuffer:16*1024});
  const outcome=result.error?'unknown':result.status===0?'pass':result.status===1&&/^SyntaxError:/m.test(result.stderr)?'fail':'unknown';
  const line=/^\[stdin\]:(\d+)(?:\r)?$/m.exec(result.stderr??'')?.[1];
  if(validateSnapshot?.()===false)return {outcome:'unknown',evidence:'source-changed'};
  if(key&&outcome==='pass'&&!result.stdout&&!result.stderr&&parserIdentity(argv)===parser)remember(directory,key);
  return {outcome,evidence:'fresh-parse',...(outcome==='fail'&&line?{line:Number(line)}:{})};
}

export async function runCachedSyntaxCli(args,{cwd=process.cwd(),cacheDirectory,write=console.log}={}){
  if(args.length!==1)throw new Error('Usage: darwin agent syntax-preview PATH');
  const {assertProjectRoot,useProjectTool}=await import('./darwin-chat-tools.mjs');
  const root=fs.realpathSync(cwd);
  assertProjectRoot(root);
  const {result}=await useProjectTool(root,'check',{path:args[0]},{signal:new AbortController().signal,syntaxPreview:{cacheDirectory}});
  write(JSON.stringify(result));
  return result;
}
