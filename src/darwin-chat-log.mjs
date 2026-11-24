import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const V=1, DAYS7=7*86_400_000, SCAN_LIMIT=2048, READ_FILES=128;
const FILE_BYTES=128*1024, MAX_RUNS=32;
const UUID=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const NAME=/^(\d{13})-(\d{1,10})-([a-f0-9-]{36})-(\d{6})\.(open|done)\.jsonl$/;
const WORDS=value=>new Set(value.split(' '));
const events=WORDS('cli-start cli-ready cli-exit cli-error session-start session-end turn-start turn-end command model-start model-retry model-end tool-start tool-end recovery log-read');
const phases=WORDS('config consent transport session turn model tool input output shutdown read write startup cleanup rapport peer worker');
const outcomes=WORDS('ok error denied cancelled waiting answered incomplete unknown ready running blocked verified discarded accepted unsupported stopped observed rejected proposed pass fail returned writing');
const codes=WORDS('invalid_input config_error transport_error provider_error provider_auth provider_rate_limit provider_status timeout cancelled session_error tool_error policy_denied receipt_unknown not_found io_error unexpected unsupported stale_revision interrupt eof turn_timeout model_timeout model_incomplete model_format provider_unclassified');
const actions=WORDS('list search read edit check finish ask objection worker_create worker_status worker_follow_up worker_stop worker_collect peer_send peer_reply peer_status peer_list peer_read peer_inbox peer_accept peer_refuse worker_list peer_propose_send peer_propose_reply');
const commands=WORDS('/help /status /model /models /diff /logs /exit /quit /clear /reset /new /resume /compact /cancel /stop /yes /no /fork /effort /context /agents /mcp /skills');
const warning='Darwin：无法写入本地诊断日志；本次命令仍会继续。';
const flags=fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
const uid=()=>process.getuid();

export function defaultChatDiagnosticDirectory() {
  const home=homedir();
  let base=home;
  // Canonicalize only the OS-selected home. The directory validator still
  // rejects symlinks below that base and all unsafe explicit paths.
  try {base=fs.realpathSync(home);}catch{/* normal log validation will handle missing or inaccessible HOME */}
  return join(base,'.darwin','chat-diagnostics-v1');
}
function safeDirectory(directory,create=false) {
  if(typeof directory!=='string'||!isAbsolute(directory))throw new Error('无效的 Darwin 诊断日志目录。');
  const absolute=resolve(directory);
  if(create) {
    // Create one missing parent securely, rather than recursively following untrusted components.
    const parent=dirname(absolute);
    if(!fs.existsSync(parent)) {
      if(fs.realpathSync(dirname(parent))!==dirname(parent))throw new Error('诊断日志路径不能经过符号链接。');
      try {fs.mkdirSync(parent,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
    }
    if(fs.realpathSync(parent)!==parent)throw new Error('诊断日志路径不能经过符号链接。');
    try {fs.mkdirSync(absolute,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
  }
  const st=fs.lstatSync(absolute);
  if(!st.isDirectory()||st.uid!==uid()||(st.mode&0o077)||fs.realpathSync(absolute)!==absolute)
    throw new Error('诊断日志必须使用当前用户的私有目录。');
  return {path:absolute,dev:st.dev,ino:st.ino};
}
function checkDir(expected) {
  const actual=safeDirectory(expected.path);
  if(actual.dev!==expected.dev||actual.ino!==expected.ino)throw new Error('诊断日志目录已变化。');
}
function syncDir(dir) {
  checkDir(dir);
  const fd=fs.openSync(dir.path,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|flags);
  try {
    const st=fs.fstatSync(fd);
    if(st.dev!==dir.dev||st.ino!==dir.ino)throw new Error('诊断日志目录已变化。');
    fs.fsyncSync(fd);
  } finally {fs.closeSync(fd);}
}
function regular(st) {return st.isFile()&&st.uid===uid()&&st.nlink===1&&(st.mode&0o077)===0;}
function formatName(start,runId,part,state) {
  return String(start).padStart(13,'0')+'-'+process.pid+'-'+runId+'-'+String(part).padStart(6,'0')+'.'+state+'.jsonl';
}
function scan(dir) {
  checkDir(dir);
  const entries=[], handle=fs.opendirSync(dir.path);
  try {
    for(let i=0;i<SCAN_LIMIT;i++){
      const ent=handle.readSync();if(!ent)break;
      const m=NAME.exec(ent.name);
      if(!m||!UUID.test(m[3])||!ent.isFile())continue;
      entries.push({name:ent.name,start:Number(m[1]),pid:Number(m[2]),runId:m[3],part:Number(m[4]),done:m[5]==='done'});
    }
  } finally {handle.closeSync();}
  return entries.sort((a,b)=>b.start-a.start||b.runId.localeCompare(a.runId)||b.part-a.part);
}
function alive(pid) {
  // PID 0/negative would signal a process group; never send any actual signal.
  if(!Number.isSafeInteger(pid)||pid<=0||pid>2**31-1)return false;
  try {process.kill(pid,0);return true;}catch(e){return e.code!=='ESRCH';}
}
function remove(dir,name) {
  checkDir(dir);
  const path=join(dir.path,name);
  try {if(regular(fs.lstatSync(path)))fs.unlinkSync(path);}
  catch(e){if(e.code!=='ENOENT')throw e;}
}
function prune(dir, now, maxRuns, current) {
  const groups=new Map();
  for(const row of scan(dir)){
    if(!groups.has(row.runId))groups.set(row.runId,[]);
    groups.get(row.runId).push(row);
  }
  let kept=0;
  for(const [id,rows] of groups) {
    if(id===current||rows.some(r=>!r.done&&alive(r.pid)))continue;
    if(now-rows[0].start>=DAYS7||kept>=maxRuns) {
      for(const r of rows)remove(dir,r.name);
    } else kept++;
  }
}
function normalize(event,extra) {
  if(!events.has(event))return null;
  if(!extra||typeof extra!=='object')extra={};
  const row={event};
  for(const [key,vocab] of [['phase',phases],['outcome',outcomes],['errorCode',codes],['action',actions],['command',commands]])
    if(vocab.has(extra[key]))row[key]=extra[key];
  for(const key of ['sessionId','turnId'])
    if(typeof extra[key]==='string'&&UUID.test(extra[key]))row[key]=extra[key];
  if(typeof extra.durationMs==='number'&&Number.isFinite(extra.durationMs)&&extra.durationMs>=0)
    row.durationMs=Math.min(Math.round(extra.durationMs),86_400_000);
  return row;
}
function nowFrom(clock) {
  const n=clock();
  if(!Number.isSafeInteger(n)||n<0||n>9_999_999_999_999)throw new Error('诊断时钟无效。');
  return n;
}

export function createChatDiagnosticLog({
  directory=defaultChatDiagnosticDirectory(),onWarning=message=>console.error(message),
  clock=Date.now,maxBytes=FILE_BYTES,maxRuns=MAX_RUNS,
}={}) {
  const runId=randomUUID();
  let path,dir,fd,fstat,start,part=0,used=0,closed=false,disabled=false,warned=false;
  const parts=[];
  function report() {
    if(warned)return;warned=true;
    try {onWarning(warning);}catch{/* diagnostic failure cannot break CLI */}
  }
  function closeFd(){if(fd!==undefined){try{fs.closeSync(fd);}finally{fd=undefined;}}}
  function open() {
    checkDir(dir);
    if(part>999999)throw new Error('诊断日志段已达上限。');
    path=formatName(start,runId,part++,'open');
    fd=fs.openSync(join(dir.path,path),fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_EXCL|flags,0o600);
    fstat=fs.fstatSync(fd);
    if(!regular(fstat))throw new Error('诊断日志文件不安全。');
    parts.push(path);used=0;syncDir(dir);
    if(parts.length>2)remove(dir,parts.shift());
  }
  function disable(){disabled=true;try{closeFd();}catch{/* best effort */}report();}
  try {
    if(!Number.isSafeInteger(maxBytes)||maxBytes<512||maxBytes>FILE_BYTES||
       !Number.isSafeInteger(maxRuns)||maxRuns<1||maxRuns>MAX_RUNS)throw new Error('诊断日志容量无效。');
    start=nowFrom(clock);
    dir=safeDirectory(directory,true);open();
    prune(dir,start,maxRuns-1,runId);
  } catch {disable();}
  return {
    runId,
    event(event,extra) {
      if(closed||disabled)return false;
      try {
        const safe=normalize(event,extra);
        if(!safe)return false;
        const line=Buffer.from(JSON.stringify({v:V,ts:new Date(nowFrom(clock)).toISOString(),runId,...safe})+'\n');
        if(used+line.length>maxBytes){closeFd();open();}
        checkDir(dir);
        const current=fs.fstatSync(fd), selected=fs.lstatSync(join(dir.path,path));
        if(!regular(current)||!regular(selected)||current.dev!==fstat.dev||current.ino!==fstat.ino||
           selected.dev!==current.dev||selected.ino!==current.ino||current.size!==used)
          throw new Error('诊断日志文件已变化。');
        if(fs.writeSync(fd,line)!==line.length)throw new Error('诊断日志未完整写入。');
        fs.fsyncSync(fd);used+=line.length;
        return true;
      } catch {disable();return false;}
    },
    close() {
      if(closed)return;
      closed=true;
      if(disabled)return;
      try {
        closeFd();
        const finished=nowFrom(clock);
        for(const name of parts) {
          checkDir(dir);
          const source=join(dir.path,name), target=join(dir.path,formatName(finished,runId,Number(NAME.exec(name)[4]),'done'));
          if(!regular(fs.lstatSync(source)))throw new Error('诊断日志文件已变化。');
          fs.renameSync(source,target);
        }
        syncDir(dir);prune(dir,finished,maxRuns);
      } catch {disable();}
    },
  };
}

export function readChatDiagnosticLogs({directory=defaultChatDiagnosticDirectory(),sessionId,runId,limit=50}={}) {
  if(!Number.isSafeInteger(limit)||limit<1||limit>200||
     (sessionId!==undefined&&(typeof sessionId!=='string'||!UUID.test(sessionId)))||
     (runId!==undefined&&(typeof runId!=='string'||!UUID.test(runId))))
    throw new Error('诊断日志查询参数无效。');
  let dir;
  try{dir=safeDirectory(directory);}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const records=[];
  for(const file of scan(dir).filter(x=>!runId||x.runId===runId).slice(0,READ_FILES)) {
    checkDir(dir);
    let fd;
    try {
      const path=join(dir.path,basename(file.name));
      if(!regular(fs.lstatSync(path)))continue;
      fd=fs.openSync(path,fs.constants.O_RDONLY|flags);
      const st=fs.fstatSync(fd);
      if(!regular(st)||st.size>FILE_BYTES)continue;
      const bytes=Buffer.alloc(st.size), count=fs.readSync(fd,bytes,0,bytes.length,0);
      const lines=bytes.subarray(0,count).toString('utf8').split('\n');
      // A crash can leave a partial final line; return complete records only.
      lines.pop();
      for(let i=lines.length-1,accepted=0;i>=0&&accepted<limit;i--){
        try {
          const row=JSON.parse(lines[i]);
          if(row.v!==V||row.runId!==file.runId||typeof row.ts!=='string'||
             !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.ts)||
             (sessionId&&row.sessionId!==sessionId))continue;
          const normalized=normalize(row.event,row);
          if(normalized) {
            records.push({row:{v:V,ts:row.ts,runId:file.runId,...normalized},part:file.part,line:i});
            accepted++;
          }
        } catch {/* skipped malformed record */}
      }
    } catch(e){if(!['ENOENT','ELOOP'].includes(e.code))throw e;}
    finally{if(fd!==undefined)fs.closeSync(fd);}
  }
  records.sort((a,b)=>a.row.ts.localeCompare(b.row.ts)||a.row.runId.localeCompare(b.row.runId)||a.part-b.part||a.line-b.line);
  return records.slice(-limit).map(record=>record.row);
}

// This cursor is a position in one retained diagnostic stream, not a task token.
// Offsets survive close's atomic rename, and ordering never depends on wall time.
const runCursor=/^([a-f0-9-]{36}):(0|[1-9]\d{0,5}):(0|[1-9]\d{0,5})$/;
export function readChatRunEvents({directory=defaultChatDiagnosticDirectory(),runId,after,limit=50}={}) {
  const cursor=typeof after==='string'?runCursor.exec(after):null;
  if(typeof runId!=='string'||!UUID.test(runId)||!Number.isSafeInteger(limit)||limit<1||limit>200||
     (after!==undefined&&(!cursor||cursor[1]!==runId||Number(cursor[3])>FILE_BYTES)))
    throw new Error('Invalid Darwin run ID, cursor, or page size.');
  const result={runId,state:'unavailable',cursor:after??null,gap:false,events:[]};
  let dir;
  try{dir=safeDirectory(directory);}catch(e){if(e.code==='ENOENT')return result;throw e;}
  const files=scan(dir).filter(x=>x.runId===runId).sort((a,b)=>a.part-b.part);
  if(!files.length)return result;
  // During segment pruning/close, a captured name can disappear. Retry the
  // same cursor on the next poll rather than returning any partial page.
  if(files.length>3||files.some((f,i)=>i>0&&f.part!==files[i-1].part+1))return result;
  const part=cursor?Number(cursor[2]):files[0].part, offset=cursor?Number(cursor[3]):0;
  if(part>files.at(-1).part)throw new Error('Cursor is ahead of the retained Darwin run.');
  if(part<files[0].part){result.gap=true;result.state='cursor-expired';return result;}
  result.gap=!cursor&&part>0;
  const rows=[];
  let terminal=false,closed=true,checkpoint=null;
  for(const file of files){
    checkDir(dir);
    let fd;
    try {
      const path=join(dir.path,file.name), selected=fs.lstatSync(path);
      if(!regular(selected))return {...result,state:'unavailable'};
      fd=fs.openSync(path,fs.constants.O_RDONLY|flags);
      const st=fs.fstatSync(fd);
      if(!regular(st)||st.size>FILE_BYTES||st.ino!==selected.ino||st.dev!==selected.dev)return result;
      const bytes=Buffer.alloc(st.size);
      if(fs.readSync(fd,bytes,0,bytes.length,0)!==bytes.length)return result;
      checkDir(dir);
      closed&&=file.done;
      const from=file.part===part?offset:0;
      if(file.part===part&&(from>bytes.length||(from>0&&bytes[from-1]!==10)))
        throw new Error('Cursor is not at a complete retained event boundary.');
      for(let start=0;start<bytes.length;){
        const end=bytes.indexOf(10,start);
        if(end<0)break;
        if(end-start<=1024){
          let row;
          try{row=JSON.parse(bytes.subarray(start,end).toString('utf8'));}catch{/* incomplete or malformed event */}
          if(row?.v===V&&row.runId===runId&&typeof row.ts==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.ts)){
            const safe=normalize(row.event,row);
            if(safe){
              terminal||=safe.event==='cli-exit';
              if(file.part>=part&&start>=from&&rows.length<=limit)rows.push({position:end+1,part:file.part,event:{v:V,ts:row.ts,runId,...safe}});
              if(file.part===part&&end+1===offset)checkpoint=safe;
            }
          }
        }
        start=end+1;
      }
    }catch(e){if(['ENOENT','ELOOP'].includes(e.code))return result;throw e;}
    finally{if(fd!==undefined)fs.closeSync(fd);}
  }
  if(cursor&&offset>0&&!checkpoint)throw new Error('Cursor does not identify a retained Darwin event.');
  const page=rows.slice(0,limit), last=page.at(-1);
  return {
    ...result,state:terminal?'exited':closed?'closed-without-exit':'recorded',
    cursor:last?runId+':'+last.part+':'+last.position:after??(runId+':'+part+':0'),
    more:rows.length>limit,events:page.map(x=>x.event),
  };
}

export async function runChatObserveCli(args,{directory,write=console.log,signal}={}){
  let runId,after,limit=50,follow=false;
  const seen=new Set();
  while(args.length){
    const [flag,value]=args;
    if(seen.has(flag))throw new Error('Duplicate Darwin run observation option.');
    seen.add(flag);
    if(flag==='--follow'){follow=true;args=args.slice(1);continue;}
    if(flag==='--run')runId=value;
    else if(flag==='--after')after=value;
    else if(flag==='--lines'&&/^[1-9]\d{0,2}$/.test(value??''))limit=Number(value);
    else throw new Error('Usage: darwin agent logs --run UUID [--after CURSOR] [--lines 1-200] [--follow]');
    if(value===undefined||value.startsWith('--'))throw new Error('Missing Darwin run observation option value.');
    args=args.slice(2);
  }
  const {setTimeout:delay}=await import('node:timers/promises');
  const stop=AbortSignal.any([AbortSignal.timeout(30_000),...(signal?[signal]:[])]);
  let lastState;
  while(!stop.aborted){
    const page=readChatRunEvents({directory,runId,after,limit});
    if(!follow||page.events.length||page.state!==lastState||page.gap)write(JSON.stringify(page));
    lastState=page.state;
    if(!follow||page.state==='cursor-expired'||(!page.more&&(page.state==='exited'||page.state==='closed-without-exit')))return;
    after=page.cursor??after;
    if(!page.more){try{await delay(500,undefined,{signal:stop});}catch(e){if(!stop.aborted)throw e;}}
  }
}
