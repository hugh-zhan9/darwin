import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const PRIVATE_INLINE_AUTH=Symbol('validated private Darwin config');
const maxBytes=64*1024;
const own=(x,k)=>Object.hasOwn(x,k);
const record=x=>x&&typeof x==='object'&&!Array.isArray(x);
const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.uid,s.nlink,s.mtimeNs,s.ctimeNs].join(':');
const unsafe=()=>new Error('内联模型密钥只允许放在 Git 和项目工作树之外、自有私有目录中的独立私有配置文件。');
const contains=(parent,child)=>{
  const rel=relative(parent,child);
  return !rel||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);
};
function inlineAllowed(path,config,stat) {
  const dir=dirname(path), parent=fs.lstatSync(dir,{bigint:true}), uid=BigInt(process.getuid());
  if(fs.realpathSync(dir)!==dir||!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o077n)!==0n||
    stat.uid!==uid||stat.nlink!==1n||(stat.mode&0o177n)!==0n)throw unsafe();
  for(const value of Object.values(record(config.projects)?config.projects:{})){
    if(typeof value!=='string')continue;
    const project=value.startsWith('~/')?join(homedir(),value.slice(2)):value;
    if(!isAbsolute(project))continue;
    let canonical=resolve(project);
    try{canonical=fs.realpathSync(project);}catch(e){if(e.code!=='ENOENT')throw unsafe();}
    if(contains(canonical,path))throw unsafe();
  }
  const git=spawnSync('/usr/bin/git',['--no-optional-locks','-C',dir,'rev-parse','--git-dir'],{
    env:{PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'},encoding:'utf8',timeout:2000,maxBuffer:8192,
  });
  if(git.error||git.status!==128||!git.stderr.startsWith('fatal: not a git repository'))throw unsafe();
  if(stamp(parent)!==stamp(fs.lstatSync(dir,{bigint:true})))throw unsafe();
}
export function readDarwinNativeConfig(input,{requireOwner=false}={}) {
  const path=resolve(input);
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const stat=fs.fstatSync(fd,{bigint:true});
    if(!stat.isFile()||stat.size>BigInt(maxBytes)||requireOwner&&stat.uid!==BigInt(process.getuid()))
      throw new Error('Darwin 本机配置必须是当前用户可读的普通文件，且不超过 64 KiB。');
    const buf=Buffer.alloc(Number(stat.size)+1);
    let offset=0;
    while(offset<buf.length){const n=fs.readSync(fd,buf,offset,buf.length-offset,offset);if(!n)break;offset+=n;}
    let config;
    try{config=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,offset)));}
    catch{throw new Error('Darwin 本机配置无效。');}
    if(!record(config))throw new Error('Darwin 本机配置无效。');
    const inline=record(config.modelProviders)&&Object.values(config.modelProviders).some(provider=>record(provider)&&own(provider,'apiKey'));
    if(inline)inlineAllowed(path,config,stat);
    if(offset!==Number(stat.size)||stamp(stat)!==stamp(fs.fstatSync(fd,{bigint:true}))||stamp(stat)!==stamp(fs.lstatSync(path,{bigint:true})))
      throw new Error('Darwin 本机配置在读取期间已变化；未使用该配置。');
    if(inline)Object.defineProperty(config,PRIVATE_INLINE_AUTH,{value:true});
    return config;
  } finally{fs.closeSync(fd);}
}
export function nativeModelFields(config){
  return {modelProviders:config.modelProviders,defaultModel:config.defaultModel,[PRIVATE_INLINE_AUTH]:config[PRIVATE_INLINE_AUTH]===true};
}
