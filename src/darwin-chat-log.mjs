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
