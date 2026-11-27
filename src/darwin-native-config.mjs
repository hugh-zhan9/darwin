import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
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
export function readDarwinNativeConfig(input,{requireOwner=false,requirePrivate=false}={}) {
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
    const hasTrust=own(config,'trustedChatRecipient');
    let trustedFile=false;
    if(inline||requirePrivate||hasTrust){
      try{inlineAllowed(path,config,stat);trustedFile=true;}
      catch(error){if(inline||requirePrivate)throw error;}
    }
    if(hasTrust&&!trustedFile)delete config.trustedChatRecipient;
    if(offset!==Number(stat.size)||stamp(stat)!==stamp(fs.fstatSync(fd,{bigint:true}))||stamp(stat)!==stamp(fs.lstatSync(path,{bigint:true})))
      throw new Error('Darwin 本机配置在读取期间已变化；未使用该配置。');
    if(inline)Object.defineProperty(config,PRIVATE_INLINE_AUTH,{value:true});
    return config;
  } finally{fs.closeSync(fd);}
}
const PROVIDER=/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const MODEL=/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,159}$/;
const KEY=/^[\x21-\x7e]{1,8192}$/;
const ENV=/^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const EFFORT=/^[a-z][a-z0-9_-]{0,23}$/;
const reject=()=>{throw new Error('Darwin 模型配置无效或未授权凭据环境变量。');};
function endpoint(raw,allowLocal) {
  if(typeof raw!=='string'||raw.length>2048||/[\s\\?#\u0000-\u001f\u007f]/.test(raw))reject();
  let url;
  try{url=new URL(raw);}catch{reject();}
  const literalLocal=/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/|$)/.test(raw);
  if(!url.hostname||url.username||url.password||
     !(raw.startsWith('https://')&&url.protocol==='https:'||literalLocal&&url.protocol==='http:'&&allowLocal===true))
    reject();
  url.pathname=url.pathname.replace(/\/+$/,'');
  if(!url.pathname.endsWith('/chat/completions'))url.pathname=url.pathname.replace(/\/$/,'')+'/chat/completions';
  return url;
}
function catalog(providers){
  if(!record(providers)||Object.keys(providers).length<1||Object.keys(providers).length>32)reject();
  const models=[];
  for(const [id,p] of Object.entries(providers)){
    if(!PROVIDER.test(id)||!record(p)||!Array.isArray(p.models)||!p.models.length||p.models.length>64)reject();
    const seen=new Set();
    for(const item of p.models){
      if(!record(item)||typeof item.id!=='string'||!MODEL.test(item.id)||seen.has(item.id))reject();
      seen.add(item.id);
      const levels=item.efforts??item.effort??[];
      if(!Array.isArray(levels)||levels.length>16||new Set(levels).size!==levels.length||levels.some(x=>typeof x!=='string'||!EFFORT.test(x)))
        reject();
      models.push({provider:id,id:item.id,levels:[...levels]});
    }
  }
  return models;
}
function resolveModel(config){
  if(!record(config))reject();
  const providers=config.modelProviders, models=catalog(providers), selected=config.selectedModel??config.defaultModel;
  if(!record(selected)||typeof selected.provider!=='string'||typeof selected.id!=='string')reject();
  const chosen=models.find(x=>x.provider===selected.provider&&x.id===selected.id);
  if(!chosen)reject();
  const provider=providers[chosen.provider], target=endpoint(provider.baseUrl,provider.allowLocal);
  const remote=target.protocol==='https:';
  const inline=own(provider,'apiKey'), envRef=own(provider,'apiKeyEnv');
  if(inline&&(envRef||config[PRIVATE_INLINE_AUTH]!==true||typeof provider.apiKey!=='string'||!KEY.test(provider.apiKey)||
    target.href.includes(provider.apiKey)||(chosen.provider.includes(provider.apiKey)||chosen.id.includes(provider.apiKey)))||
    !inline&&(remote||envRef)&&(typeof provider.apiKeyEnv!=='string'||!ENV.test(provider.apiKeyEnv)))
    reject();
  const selection=Object.freeze({provider:chosen.provider,id:chosen.id});
  const binding=createHash('sha256').update(JSON.stringify(['darwin-direct/v1',target.href,selection.provider,selection.id])).digest('hex');
  return {target,selection,binding};
}
export function describeDarwinModel(config){
  const {target,selection,binding}=resolveModel(config);
  return {selection,destination:target.href,binding};
}

export function nativeModelFields(config){
  return {modelProviders:config.modelProviders,defaultModel:config.defaultModel,trustedChatRecipient:config.trustedChatRecipient,[PRIVATE_INLINE_AUTH]:config[PRIVATE_INLINE_AUTH]===true};
}

// Optional first-paint metadata. It never grants credentials, opens a model,
// traverses workspaces, invokes Git, or returns a URL or the original config.
export async function readDarwinModelPreview(input,cwd){
  const path=resolve(input),dir=dirname(path), uid=BigInt(process.getuid());
  if(contains(cwd,path))return null;
  let fd;
  try{
    const parent=await fs.promises.lstat(dir,{bigint:true});
    if(!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o077n)!==0n||await fs.promises.realpath(dir)!==dir)return null;
    fd=await fs.promises.open(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const stat=await fd.stat({bigint:true});
    if(!stat.isFile()||stat.uid!==uid||stat.nlink!==1n||(stat.mode&0o177n)!==0n||stat.size>BigInt(maxBytes))return null;
    const buf=Buffer.alloc(Number(stat.size)+1);
    let offset=0;
    while(offset<buf.length){
      const {bytesRead}=await fd.read(buf,offset,buf.length-offset,offset);
      if(!bytesRead)break;
      offset+=bytesRead;
    }
    if(offset!==Number(stat.size)||stamp(stat)!==stamp(await fd.stat({bigint:true}))||
      stamp(stat)!==stamp(await fs.promises.lstat(path,{bigint:true}))||
      stamp(parent)!==stamp(await fs.promises.lstat(dir,{bigint:true})))return null;
    const config=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,offset)));
    const model=config?.defaultModel, providers=config?.modelProviders;
    if(!record(model)||!record(providers)||typeof model.provider!=='string'||typeof model.id!=='string'||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(model.provider)||
      !/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,159}$/.test(model.id)||model.id.includes('://')||
      !own(providers,model.provider)||!Array.isArray(providers[model.provider]?.models)||
      !providers[model.provider].models.some(row=>row?.id===model.id))return null;
    const label=model.provider+'/'+model.id;
    if(Object.values(providers).some(row=>typeof row?.apiKey==='string'&&row.apiKey&&label.includes(row.apiKey)))return null;
    return {model:label,effort:'Provider default'};
  }catch{return null;}
  finally{await fd?.close().catch(()=>{});}
}
