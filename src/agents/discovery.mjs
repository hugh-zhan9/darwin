import {canonicalInstancePath,bundledAgentRoot} from './identity.mjs';
import {accessSync,constants,lstatSync,realpathSync,existsSync,readFileSync,openSync,readSync,closeSync,fstatSync,readdirSync} from 'node:fs';
import {join,resolve,relative,isAbsolute,delimiter,dirname} from 'node:path';
import {homedir} from 'node:os';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {requireValue} from '../../packages/god-core/errors.mjs';
import {historyMetadata} from './history-metadata.mjs';
import {inspectAgyPresenceLocks} from './agy-history.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const inside=(root,p)=>{const r=relative(root,p);return r===''||!isAbsolute(r)&&r!=='..'&&!r.startsWith('../');};
const capability=(status,reason)=>({status,reason});
const unknown=()=>Object.fromEntries(['discovery','history','execution','context'].map(k=>[k,capability(k==='discovery'?'supported':'unverified',k==='discovery'?'local_metadata':'not_probed')]));
const execute=promisify(execFile);
export class AgentDiscovery {
 constructor({config,agents,env=process.env,probe=execute,presenceProbe}){this.config=config;this.agents=agents;this.env=Object.fromEntries(['HOME','PATH','CODEX_HOME','CLAUDE_CONFIG_DIR','PI_CODING_AGENT_DIR','ANTIGRAVITY_APP_DATA_DIR','JETSKI_APP_DATA_DIR'].filter(k=>env[k]!==undefined).map(k=>[k,env[k]]));this.probe=probe;this.presenceProbe=presenceProbe;this.instances=new Map();this.secret=randomBytes(32);this.refs=new Map();}
 profile(backend){const home=this.env.HOME??homedir();return resolve(backend==='codex'?(this.env.CODEX_HOME??join(home,'.codex')):backend==='claude'?(this.env.CLAUDE_CONFIG_DIR??join(home,'.claude')):backend==='agy'?(this.env.ANTIGRAVITY_APP_DATA_DIR??this.env.JETSKI_APP_DATA_DIR??join(home,'.gemini/antigravity-cli')):(this.env.PI_CODING_AGENT_DIR??join(home,'.pi/agent')));}
 profiles(backend){const home=this.env.HOME??homedir(),standard=resolve(home,backend==='codex'?'.codex':backend==='claude'?'.claude':backend==='agy'?'.gemini/antigravity-cli':'.pi/agent');return [...new Set([this.profile(backend),standard,this.actual(backend)?.profileRoot].filter(Boolean).map(canonicalInstancePath))];}
 actual(backend){const a=this.agents?.get(backend)?.discoveryIdentity?.();return a&&['cli','sdk','connection'].includes(a.kind)?a:null;}
 async refresh(){
  const rows=[],home=this.env.HOME??homedir(),roots=Object.values(this.config.projects??{}).map(p=>{try{return realpathSync(p);}catch{return resolve(p);}});
  for(const backend of ['codex','claude','pi','agy'])for(const profileRoot of this.profiles(backend)){const selectedProfile=profileRoot===canonicalInstancePath(this.profile(backend));
   const configured=backend==='claude'?this.config.claudeBin:backend==='agy'?this.config.agyBin:undefined;
   const dirs=[join(home,'.local/bin'),'/opt/homebrew/bin','/usr/local/bin',...String(this.env.PATH??'').split(delimiter).slice(0,64)].filter(p=>isAbsolute(p)&&!roots.some(r=>inside(r,resolve(p))));
   const candidates=[...(configured?[configured]:[]),...(this.actual(backend)?.kind==='cli'?[this.actual(backend).executable]:[]),...dirs.map(p=>join(p,backend))],seen=new Set();
   for(const executable of candidates){if(!isAbsolute(executable)||(!configured&&roots.some(r=>inside(r,executable))))continue;let canonical,installed='missing',version=null,reason='not_found',wrapper=false;
    try{canonical=realpathSync(executable);if(roots.some(r=>inside(r,canonical))&&executable!==configured)continue;accessSync(canonical,constants.X_OK);requireValue(lstatSync(canonical).isFile(),'invalid_agent','不是程序文件。',400);installed='installed';const fd=openSync(canonical,constants.O_RDONLY|constants.O_NOFOLLOW);try{const bytes=Buffer.alloc(2);readSync(fd,bytes,0,2,0);wrapper=bytes.toString()==='#!';}finally{closeSync(fd);}reason=wrapper?'wrapper_profile_unverified':'version_unverified';}catch{let present=false;try{lstatSync(executable);present=true;}catch{}if(!present&&executable!==configured)continue;installed=present?'unavailable':'missing';reason=present?'entry_unavailable':'configured_entry_unavailable';}
    const identity=canonical??resolve(executable),key=hash([backend,'cli',identity,profileRoot]);if(seen.has(key))continue;seen.add(key);
    if(installed==='installed'&&!wrapper){try{const result=await this.probe(canonical,['--version'],{timeout:2000,maxBuffer:16384,encoding:'utf8',env:{PATH:this.env.PATH??'/usr/bin:/bin',HOME:home},shell:false});version=String(result.stdout).trim().match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0]??null;reason=version?'version_reported':'version_unverified';}catch{reason='version_unavailable';}}
    rows.push({id:key,backend,kind:'cli',source:executable===configured?'configured':'installed',selected:false,installed,version,reason,profileStatus:wrapper?'effective_profile_unverified':'candidate_profile',connection:'unverified',authentication:'unverified',capabilities:unknown(),executable:identity,profileRoot:profileRoot,profileVerified:true});
   }
   if(['claude','pi'].includes(backend)){const pkg=backend==='claude'?'@anthropic-ai/claude-agent-sdk':'@earendil-works/pi-coding-agent';try{let p=dirname(fileURLToPath(import.meta.resolve(pkg)));while(!existsSync(join(p,'package.json'))&&dirname(p)!==p)p=dirname(p);const data=JSON.parse(readFileSync(join(p,'package.json'),'utf8'));p=canonicalInstancePath(p);const id=hash([backend,'sdk',p,profileRoot]);rows.push({id,backend,kind:'sdk',source:'bundled',selected:false,installed:'installed',version:data.version,executable:p,reason:'sdk_installed',connection:'unverified',authentication:'unverified',capabilities:unknown(),profileRoot:profileRoot,profileVerified:true});}catch{rows.push({id:hash([backend,'sdk']),backend,kind:'sdk',source:'bundled',selected:false,installed:'missing',version:null,reason:'sdk_unavailable',connection:'unverified',authentication:'unverified',capabilities:unknown()});}}
   else if(backend==='codex'&&selectedProfile){const socketPath=this.actual(backend)?.socketPath??(this.config.socketPath?canonicalInstancePath(this.config.socketPath):null);rows.push({id:hash(['codex','connection',socketPath]),backend,kind:'connection',socketPath,source:'configured',selected:false,installed:'unverified',version:null,reason:'connection_executable_unverified',connection:'unverified',authentication:'unverified',capabilities:unknown()});}
  }
  for(const r of rows){if(r.profileVerified)r.capabilities.history=capability('supported','metadata_only_reader');const actual=this.actual(r.backend);r.selected=!!actual&&actual.kind===r.kind&&(r.kind==='connection'?actual.socketPath===r.socketPath:actual.executable===r.executable&&actual.profileRoot===r.profileRoot);if(r.selected&&this.agents?.get(r.backend)?.available&&(r.kind==='connection'||r.installed==='installed')){r.connection='ready';if(r.profileStatus!=='effective_profile_unverified')r.capabilities.execution=capability('supported','managed_adapter');}}this.instances=new Map(rows.map(r=>[r.id,Object.freeze(r)]));return rows.map(({executable,profileRoot,profileVerified,socketPath,...r})=>r);
 }
 list(){return [...this.instances.values()].map(({executable,profileRoot,profileVerified,socketPath,...r})=>r);}
 async discover({projectId,instanceId,cursor,limit=50},allowed=()=>true,ownerScope=''){
  requireValue(Object.hasOwn(this.config.projects,projectId),'project_missing','项目不在允许范围。',403);requireValue(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_request','分页大小无效。',400);
  const instance=this.instances.get(instanceId);requireValue(instance,'instance_missing','请先刷新实例。',404);const project=realpathSync(this.config.projects[projectId]);
  const result=historyMetadata(instance,project),scope=hash([projectId,instanceId]);const rows=result.rows.filter(r=>allowed(instance.backend,r.nativeId));
  const issues=[...result.issues];
  const version=hash([result.version,rows.map(r=>r.nativeId)]);let offset=0;
  if(cursor){try{const [payload,sig]=cursor.split('.');requireValue(this.sign(payload)===sig,'stale_action','目录游标无效。');const c=JSON.parse(Buffer.from(payload,'base64url'));requireValue(c.scope===scope&&c.version===version,'stale_action','目录已变化，请重新读取。');offset=c.offset;requireValue(Number.isSafeInteger(offset)&&offset>=0&&offset<=rows.length,'stale_action','目录游标无效。');}catch{requireValue(false,'stale_action','目录或筛选已变化，请重新读取。');}}
  const slice=rows.slice(offset,offset+limit);
  let activityById=null;
  if(instance.backend==='agy'&&slice.length>0){
   const presenceOpts=typeof this.presenceProbe==='function'?{runCmd:this.presenceProbe}:this.presenceProbe;
   const presence=await inspectAgyPresenceLocks(slice[0].root,slice,presenceOpts);
   activityById=presence.byId;
   for(const code of presence.issues)if(!issues.includes(code))issues.push(code);
  }
  const data=slice.map(r=>{const sessionRef=this.sign(JSON.stringify([scope,ownerScope,r.nativeId,r.fileVersion]));this.refs.set(sessionRef,{projectId,instanceId,nativeId:r.nativeId,fileVersion:r.fileVersion,ownerScope,expiresAt:Date.now()+1800000});const activity=activityById?.get(r.nativeId)?.activity??'unknown';const reason=activity==='active'?'presence_lock_active':'external_state_unverified';return {sessionRef,title:r.title??'未命名',source:instance.kind,updatedAt:r.updatedAt,activity,readable:true,resumable:false,reason};});
  for(const [key,r]of this.refs)if(r.expiresAt<Date.now())this.refs.delete(key);while(this.refs.size>2000)this.refs.delete(this.refs.keys().next().value);
  const next=offset+data.length<rows.length?Buffer.from(JSON.stringify({scope,version,offset:offset+data.length})).toString('base64url'):null;
  return {instanceId,projectId,data,issues,complete:issues.length===0,nextCursor:next?next+'.'+this.sign(next):null};
 }
 resolveRef(ref,ownerScope,allowed=()=>true){
  const saved=this.refs.get(ref);requireValue(saved&&saved.expiresAt>Date.now()&&saved.ownerScope===ownerScope,'history_reference','历史选择已失效或不属于当前入口。');
  requireValue(Object.hasOwn(this.config.projects,saved.projectId),'project_missing','项目不在允许范围。',403);
  const instance=this.instances.get(saved.instanceId);requireValue(instance,'history_reference','原实例已变化。');
  const project=realpathSync(this.config.projects[saved.projectId]),meta=historyMetadata(instance,project),matches=meta.rows.filter(r=>r.nativeId===saved.nativeId);
  requireValue(matches.length===1&&matches[0].fileVersion===saved.fileVersion&&!meta.issues.includes('duplicate_identity'),'history_changed','历史来源已变化，请重新选择。');
  requireValue(allowed(instance.backend,saved.nativeId),'forbidden','历史不属于当前入口。',403);
  return {...matches[0],projectId:saved.projectId,project,instance,sessionRef:ref};
 }
 sign(value){return createHmac('sha256',this.secret).update(value).digest('base64url');}
}
