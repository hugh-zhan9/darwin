import {lstatSync,realpathSync,readdirSync,opendirSync,openSync,readSync,closeSync,fstatSync,readFileSync,constants} from 'node:fs';
import {join,resolve,relative,isAbsolute,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {discoverAgyMetadata} from './agy-history.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const within=(r,p)=>{const x=relative(r,p);return x===''||!isAbsolute(x)&&x!=='..'&&!x.startsWith('../');};
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs];
const same=(a,b)=>JSON.stringify(stamp(a))===JSON.stringify(stamp(b));
function binding(root,p){
 const lexical=realpathSync(p);if(!within(root,lexical)||lstatSync(p).isSymbolicLink())throw Error('unsafe');
 const ancestors=[];for(let dir=dirname(lexical);;dir=dirname(dir)){const stat=lstatSync(dir);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('unsafe');ancestors.push([dir,stat.dev,stat.ino]);if(dir===root)break;if(dirname(dir)===dir||!within(root,dir))throw Error('unsafe');}
 const actual=realpathSync(lexical),stat=lstatSync(lexical);if(actual!==lexical||!stat.isFile()||stat.isSymbolicLink())throw Error('unsafe');
 return {actual,stat,ancestors};
}
export function unchanged(root,p,b){const now=binding(root,p);if(now.actual!==b.actual||!same(now.stat,b.stat)||JSON.stringify(now.ancestors)!==JSON.stringify(b.ancestors))throw Error('changed');}
function regular(root,p){return binding(root,p).actual;}
export function openMetadata(root,p){const b=binding(root,p),fd=openSync(b.actual,constants.O_RDONLY|constants.O_NOFOLLOW);try{if(!same(b.stat,fstatSync(fd)))throw Error('changed');unchanged(root,p,b);return {fd,before:b.stat,binding:b};}catch(e){closeSync(fd);throw e;}}
// Only recognized first-record metadata is read. Never read ahead into message rows.
function header(root,p,kind){const opened=openMetadata(root,p),{fd,before}=opened;try{const byte=Buffer.alloc(1);let line='',recognized=false;const bytes=[];for(let i=0;i<65536;i++){if(!readSync(fd,byte,0,1,i))break;const c=String.fromCharCode(byte[0]);if(c==='\n')break;bytes.push(byte[0]);if(!recognized)line+=c;if(!recognized&&c===','){recognized=new RegExp('^\\{\\s*(?:"timestamp"\\s*:\\s*"[^"]+"\\s*,\\s*)?(?:"ordinal"\\s*:\\s*\\d+\\s*,\\s*)?"type"\\s*:\\s*"'+kind+'"\\s*,$').test(line);if(!recognized&&!/^\{\s*"timestamp"\s*:\s*"[^"]+"\s*,(?:\s*"ordinal"\s*:\s*\d+\s*,)?$/.test(line))throw Error('unknown_header');}if(!recognized&&i>=256)throw Error('unknown_header');}if(!recognized||!same(before,fstatSync(fd))||!same(before,lstatSync(p)))throw Error('changed');unchanged(root,p,opened.binding);return {value:JSON.parse(Buffer.from(bytes).toString('utf8')),stat:before};}finally{closeSync(fd);}}
export function historyMetadata(instance,project){
 const rows=[],issues=[],versions=[];const issue=code=>{if(!issues.includes(code))issues.push(code);};
 if(!instance.profileRoot||instance.profileVerified!==true)return {rows,issues:['profile_unverified'],version:'unknown'};
 let root;try{root=realpathSync(instance.profileRoot);}catch{return {rows,issues:['profile_unavailable'],version:'missing'};}
 if(instance.backend==='agy')return discoverAgyMetadata(root,project);
 let count=0;
 function walk(dir,depth,fn){if(count>=2000){issue('scan_limit');return;}let entries=[];try{const actual=realpathSync(dir);if(!within(root,actual)||lstatSync(dir).isSymbolicLink())throw Error('unsafe');const directory=opendirSync(dir);try{let e;while((e=directory.readSync())){if(entries.length>=2000-count){issue('scan_limit');break;}entries.push(e);}}finally{directory.closeSync();}entries.sort((a,b)=>a.name.localeCompare(b.name));}catch(e){if(e.code!=='ENOENT')issue('metadata_unreadable');return;}for(const e of entries){if(++count>2000){issue('scan_limit');return;}const p=join(dir,e.name);if(e.isSymbolicLink()){issue('unsafe_path');continue;}if(e.isDirectory()&&depth>0)walk(p,depth-1,fn);else if(e.isFile())fn(p,e.name);}}
 function add(nativeId,cwd,title,stat,p){if(typeof nativeId!=='string'||!nativeId||nativeId.length>200||typeof cwd!=='string'){issue('ownership_unverified');return;}let canonical;try{canonical=realpathSync(cwd);}catch{issue('ownership_unverified');return;}if(canonical!==project)return;versions.push([nativeId,p,stamp(stat)]);rows.push({nativeId,path:p,root, title:typeof title==='string'&&title.length<=200?title:undefined,updatedAt:stat.mtimeMs,fileVersion:hash(stamp(stat))});}
 if(instance.backend==='claude'){
  let indexes=0,transcripts=0;walk(join(root,'projects'),1,(p,name)=>{if(name.endsWith('.jsonl'))transcripts++;if(name!=='sessions-index.json')return;indexes++;try{const opened=openMetadata(root,p),{fd,before}=opened;let data;try{if(before.size>2*1024*1024)throw Error('large');const st=fstatSync(fd);if(!same(before,st))throw Error('changed');const bytes=Buffer.alloc(before.size+1),n=readSync(fd,bytes,0,bytes.length,0);if(n!==before.size||!same(before,fstatSync(fd)))throw Error('changed');unchanged(root,p,opened.binding);data=JSON.parse(bytes.subarray(0,n).toString('utf8'));}finally{closeSync(fd);}if(!same(before,lstatSync(p))||data.version!==1||!Array.isArray(data.entries))throw Error('invalid');versions.push([p,stamp(before)]);for(const e of data.entries){if(typeof e.fullPath!=='string'||typeof e.projectPath!=='string'){issue('ownership_unverified');continue;}const file=regular(root,e.fullPath);add(e.sessionId,e.projectPath,undefined,lstatSync(file),file);}}catch{issue('metadata_unverified');}});if(!indexes&&transcripts)issue('metadata_unavailable');
 }else walk(join(root,'sessions'),instance.backend==='codex'?3:1,(p,name)=>{if(!name.endsWith('.jsonl'))return;try{const {value,stat}=header(root,p,instance.backend==='codex'?'session_meta':'session');const meta=instance.backend==='codex'?value.payload:value;add(meta?.session_id??meta?.id,meta?.cwd,undefined,stat,p);}catch{issue('metadata_unverified');}});
 const ids=new Set();const unique=[];for(const r of rows){if(ids.has(r.nativeId)){issue('duplicate_identity');continue;}ids.add(r.nativeId);unique.push(r);}unique.sort((a,b)=>b.updatedAt-a.updatedAt||a.nativeId.localeCompare(b.nativeId));return {rows:unique,issues,version:hash([versions.sort(),issues])};
}
