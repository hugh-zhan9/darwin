// Darwin owns task identity and acceptance. No timer or model is started by opening this store.
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertProjectRoot, projectDigest, useProjectTool } from './darwin-chat-tools.mjs';

const VERSION = 1;
const LIMIT = 1024 * 1024;
const STALE_DRAFT_MS = 15 * 60_000;
const MAX_CHECKS = 32;
const MAX_REPEAT = 30;
const TARGET_PROFILE = 'node-syntax/v1';
const notifications = new Set(['changed','problem','always','never']);
const own = (x,key) => Object.hasOwn(x,key);
const clone = value => structuredClone(value);
const idPattern = /^[a-f0-9-]{36}$|^[a-f0-9]{64}$/;
const terminal = new Set(['verified','cancelled']);
const evidenceOutcomes = new Set(['pass','fail','unknown']);
const text = (v,n) => typeof v === 'string' && !!v.trim() && v.length <= n &&
  !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(v);
const isPath = v => text(v,500) && !v.startsWith('/') && !v.includes('\\') &&
  /\.(?:mjs|cjs)$/.test(v) && v.split('/').every(p => p && p!=='.' && p!=='..' && p.toLowerCase()!=='.git');
const fail = message => { throw new Error(message); };
const hash = value => createHash('sha256').update(value).digest('hex');

function absoluteTime(value) {
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!m) fail('绝对时间需要显式时区，如 2026-12-01T19:00+08:00。');
  const [,y,mo,d,h,mi,z] = m;
  const utc = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:00Z`);
  const zone = z==='Z' ? 0 : (z[0]==='+' ? 1 : -1) * (Number(z.slice(1,3))*60+Number(z.slice(4)));
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0,16)!==`${y}-${mo}-${d}T${h}:${mi}` ||
      Math.abs(zone)>14*60 || (z!=='Z' && Number(z.slice(4))>59)) fail('日期或时区无效。');
  return utc-zone*60_000;
}

export function parseDarwinSchedule(phrase, nowMs = Date.now()) {
  if (!text(phrase,160) || !Number.isSafeInteger(nowMs)) fail('时间表达式无效。');
  const p = phrase.trim();
  const once = /^(?:(?:in\s+(\d{1,5})\s+(minutes?|hours?|days?))|(?:(\d{1,5})\s*(分钟|小时|天)后))$/i.exec(p);
  const repeat = /^(?:(?:every\s+(\d{1,5})\s+(minutes?|hours?|days?)\s+for\s+(\d{1,2})\s+times?)|(?:每(?:隔)?\s*(\d{1,5})\s*(分钟|小时|天)\s*[，,]?\s*共\s*(\d{1,2})\s*次))$/i.exec(p);
  const duration = (raw,unit) => {
    const n = Number(raw);
    const ms = n*(/小时|hour/i.test(unit) ? 3600_000 : /天|day/i.test(unit) ? 86400_000 : 60_000);
    if (!Number.isSafeInteger(ms) || ms < 60_000 || ms > 30*86400_000) fail('间隔应在 1 分钟至 30 天内。');
    return ms;
  };
  if (repeat) {
    const everyMs = duration(repeat[1]??repeat[4],repeat[2]??repeat[5]);
    const count = Number(repeat[3]??repeat[6]);
    if (count<2 || count>MAX_REPEAT || everyMs*count>90*86400_000) fail('重复次数为 2–30 次，且最末一次需在 90 天内。');
    return { firstAt:nowMs+everyMs,everyMs,count,endAt:nowMs+everyMs*count,semantics:'elapsed-time' };
  }
  const literal = p.replace(/^(?:at\s+|在\s*)/i,'');
  const firstAt = once ? nowMs+duration(once[1]??once[3],once[2]??once[4]) : absoluteTime(literal);
  if (firstAt<=nowMs || firstAt-nowMs>90*86400_000) fail('一次性时间须在未来 90 天内。');
  return { firstAt,everyMs:null,count:1,endAt:firstAt,semantics:'once' };
}

function privateDirectory(path, create) {
  if (create) try { fs.mkdirSync(path,{mode:0o700}); } catch(e) { if (e.code!=='EEXIST') throw e; }
  const info = fs.lstatSync(path);
  if (!info.isDirectory() || info.uid!==process.getuid() || info.mode&0o077)
    fail('计划记录目录必须是当前用户的私有目录。');
  return path;
}
function empty() { return { version:VERSION, goals:{}, schedules:{}, notices:{} }; }
function readState(folder) {
  let fd;
  try { fd=fs.openSync(join(folder,'state.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
  catch (e) { if(e.code==='ENOENT')return empty(); throw e; }
  try {
    const st=fs.fstatSync(fd);
    if (!st.isFile() || st.uid!==process.getuid() || st.nlink!==1 || st.mode&0o077 || st.size>LIMIT)
      fail('计划记录文件无效；未采取任何动作。');
    const s=JSON.parse(fs.readFileSync(fd,'utf8'));
    if(s?.version!==VERSION || !['goals','schedules','notices'].every(k=>s[k] && Object.getPrototypeOf(s[k])===Object.prototype))
      fail('计划记录格式未知；未采取任何动作。');
    return s;
  } finally { fs.closeSync(fd); }
}
function persist(folder, state) {
  const bytes=JSON.stringify(state);
  if(Buffer.byteLength(bytes)>LIMIT) fail('计划记录达上限；未创建新动作。');
  const tmp=join(folder,'next-'+randomUUID());
  try {
    const fd=fs.openSync(tmp,'wx',0o600);
    try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(tmp,join(folder,'state.json'));
    const dir=fs.openSync(folder,'r');
    try { try { fs.fsyncSync(dir); } catch(e) { if (!['EINVAL','ENOTSUP'].includes(e.code))throw e; } }
    finally { fs.closeSync(dir); }
  } finally { try { fs.unlinkSync(tmp); } catch(e) { if (e.code!=='ENOENT') throw e; } }
}
function identity(path) {
  const st=fs.lstatSync(path,{bigint:true});
  if(!st.isDirectory()) fail('工作区不是目录。');
  return `${st.dev}:${st.ino}`;
}
function target(goal,path) {
  if(!text(goal,2500)||!isPath(path)) fail('须提供明确目标和受支持的项目内 Node 文件。');
  // The supplied description is a label, never an executable instruction or completion criterion.
  return { label:goal, acceptance:{profile:TARGET_PROFILE,path,outcome:'pass'}, allowed:[TARGET_PROFILE] };
}
function entry(table,id,scope) {
  if(typeof id!=='string'||!idPattern.test(id) || !own(table,id) ||
     table[id].id!==id || table[id].scope.project!==scope.project || table[id].scope.root!==scope.root)
    fail('该记录不属于当前项目。');
  return table[id];
}
function makeGoal(id,scope,spec,now,schedule) {
  return {id,scope,spec,state:'ready',revision:1,createdAt:now,updatedAt:now,attempts:[],...(schedule?{schedule}:{})};
}
function bump(row,now) { row.revision++;row.updatedAt=now; }
function expect(row,revision) {
  if(!Number.isSafeInteger(revision)||revision!==row.revision)fail('记录版本已变化；请刷新后重新确认。');
}
function scheduleGrace(schedule) {
  const bound=schedule.timing.everyMs??3600_000;
  const grace=schedule.graceMs??bound;
  if(!Number.isSafeInteger(grace)||grace<60_000||grace>bound)fail('已保存计划补跑期限无效。');
  return grace;
}
function scheduleAllowsClaim(schedule,goal,now) {
  return !!schedule && ['active','ended'].includes(schedule.state) &&
    now>=goal.schedule.scheduledAt && now<goal.schedule.scheduledAt+scheduleGrace(schedule);
}
function publicTask(row) {
  return clone({...row, ...(row.state==='running'?{lastActionUnconfirmed:true}:{})});
}

export class ContinuityStore {
  constructor({stateDir, project, root, clock=Date.now}) {
    if (!/^[\w-]{1,128}$/.test(project??'') || !isAbsolute(stateDir??'') || !isAbsolute(root??''))
      fail('须选择已配置项目和绝对目录。');
    this.root=fs.realpathSync(root);
    const stateRoot=fs.realpathSync(stateDir);
    const rel=relative(this.root,stateRoot);
    if (!rel || (!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../'))) fail('状态目录不得位于项目内。');
    this.stateDir=stateRoot;
    this.folder=join(stateRoot,'darwin-continuity-v1');
    this.scope={project,root:identity(this.root)};
    this.clock=clock;
  }
  now() {
    const n=this.clock();
    if(!Number.isSafeInteger(n)||n<0)fail('无法确认当前时间。');
    return n;
  }
  assertScope() {
    if(fs.realpathSync(this.root)!==this.root||identity(this.root)!==this.scope.root)
      fail('原项目目录身份发生变化；未采取任何动作。');
  }
  read() {
    this.assertScope();
    try { return readState(privateDirectory(this.folder,false)); }
    catch(e) { if(e.code==='ENOENT')return empty(); throw e; }
  }
  write(fn) {
    this.assertScope();
    const folder=privateDirectory(this.folder,true);
    const lock=join(folder,'writer.lock');
    let fd;
    try {fd=fs.openSync(lock,'wx',0o600);}
    catch(e) { if(e.code==='EEXIST') fail('计划记录被其他进程占用，或上次写入未确认；不自动接管。'); throw e; }
    try {
      const s=readState(folder);
      const result=fn(s,this.now());
      persist(folder,s);
      return clone(result);
    } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
  }
  createGoal({goal,path}) {
    const spec=target(goal,path);
    return this.write((s,t)=>{
      const id=randomUUID();
      return s.goals[id]=makeGoal(id,this.scope,spec,t);
    });
  }
  goal(id) { return publicTask(entry(this.read().goals,id,this.scope)); }
  goals() {
    return Object.values(this.read().goals).filter(x=>x.scope.project===this.scope.project&&x.scope.root===this.scope.root).map(publicTask);
  }
  pause(id,revision) {
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      if(!['ready','blocked'].includes(g.state))fail('当前状态不可暂停；不得覆盖待确认动作。');
      g.pausedFrom=g.state;g.state='paused';bump(g,t);return g;
    });
  }
  resume(id,revision) {
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      if(g.state!=='paused')fail('只有已暂停的目标可接续。');
      g.state=g.pausedFrom;delete g.pausedFrom;bump(g,t);return g;
    });
  }
  block(id,revision,dependency) {
    if(!text(dependency,500))fail('请说明具体前置条件。');
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      if(!['ready','blocked'].includes(g.state))fail('当前状态不可登记等待条件。');
      g.state='blocked';g.dependency={id:randomUUID(),reason:dependency,at:t};bump(g,t);return g;
    });
  }
  resolveDependency(id,revision,dependencyId,evidence) {
    if(!text(evidence,500))fail('需要明确记录前置条件已经改变的证据。');
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      if(g.state!=='blocked'||g.dependency?.id!==dependencyId)fail('前置条件或状态已变化。');
      g.lastUnblock={...g.dependency,evidence,resolvedAt:t};delete g.dependency;
      g.state='ready';bump(g,t);return g;
    });
  }
  cancel(id,revision) {
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      if(terminal.has(g.state)||['running','unknown'].includes(g.state))fail('当前状态不可取消；不能把结局未知的动作标为已停。');
      g.state='cancelled';bump(g,t);return g;
    });
  }
  claim(id,revision) {
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      if(g.state!=='ready'||g.attempts.length>=MAX_CHECKS)fail('目标未就绪或已达次数上限；不会重放。');
      if(g.schedule&&!scheduleAllowsClaim(entry(s.schedules,g.schedule.id,this.scope),g,t))
        fail('原计划已取消或本次触发已过期；未启动检查。');
      if(g.spec?.acceptance?.profile!==TARGET_PROFILE || g.spec.acceptance.outcome!=='pass' ||
         !isPath(g.spec.acceptance.path) || g.spec.allowed?.length!==1 || g.spec.allowed[0]!==TARGET_PROFILE)
        fail('目标的验证范围无效。');
      const a={id:randomUUID(),path:g.spec.acceptance.path,profile:g.spec.acceptance.profile,state:'pending',at:t};
      g.attempts.push(a);g.state='running';bump(g,t);return {id:g.id,revision:g.revision,attempt:a};
    });
  }
  settle(claim,fact) {
    return this.write((s,t)=>{
      const g=entry(s.goals,claim?.id,this.scope);expect(g,claim.revision);
      const a=g.attempts.at(-1);
      if(g.state!=='running'||a?.id!==claim.attempt?.id||a.state!=='pending')fail('不是待确认的原动作。');
      if(fact?.path!==a.path||fact?.profile!==a.profile||!evidenceOutcomes.has(fact?.outcome)||
         typeof fact.digest!=='string'||!/^[a-f0-9]{64}$/.test(fact.digest))fail('回执未绑定验收对象、检查或内容。');
      a.state='observed';a.fact={path:fact.path,profile:fact.profile,digest:fact.digest,outcome:fact.outcome};
      if(Number.isSafeInteger(fact.line)&&fact.line>0)a.fact.line=fact.line;
      a.finishedAt=t;g.state=fact.outcome==='pass'?'verified':fact.outcome==='fail'?'blocked':'unknown';
      if(g.state==='verified')g.verifiedAcceptance={...g.spec.acceptance,digest:fact.digest,attemptId:a.id};
      if(g.state==='blocked') g.dependency={id:randomUUID(),reason:'目标文件语法未通过；待人工修复并确认后再验。',at:t};
      bump(g,t);this.notice(s,g,t);return g;
    });
  }
  markUnknown(id,revision,attemptId) {
    return this.write((s,t)=>{
      const g=entry(s.goals,id,this.scope);expect(g,revision);
      const a=g.attempts.at(-1);
      if(g.state!=='running'||a?.id!==attemptId||a.state!=='pending')fail('没有对应的待确认动作。');
      a.state='unknown';a.finishedAt=t;g.state='unknown';bump(g,t);this.notice(s,g,t);return g;
    });
  }
  async runCheck(id,revision,{signal=new AbortController().signal}={}) {
    signal?.throwIfAborted();
    assertProjectRoot(this.root);
    const c=this.claim(id,revision);
    try {
      signal?.throwIfAborted();
      const observation=await useProjectTool(this.root,'check',{path:c.attempt.path},{signal});
      signal?.throwIfAborted();
      const fact=observation.fact;
      if(projectDigest(this.root,fact.path)!==fact.digest) return this.markUnknown(c.id,c.revision,c.attempt.id);
      return this.settle(c,fact);
    } catch {
      return this.markUnknown(c.id,c.revision,c.attempt.id);
    }
  }
  previewSchedule({phrase,goal,path,notify='changed',graceMinutes}) {
    const spec=target(goal,path);
    if(!notifications.has(notify))fail('通知规则须为 changed、problem、always 或 never。');
    return this.write((s,t)=>{
      const timing=parseDarwinSchedule(phrase,t), id=randomUUID();
      if(graceMinutes!==undefined&&(!Number.isSafeInteger(graceMinutes)||graceMinutes<1||
         graceMinutes*60_000>(timing.everyMs??3600_000)))fail('补跑期限须为正整数分钟，不能超过周期或一次性默认的 60 分钟。');
      const graceMs=graceMinutes===undefined?(timing.everyMs??3600_000):graceMinutes*60_000;
      return s.schedules[id]={ id,scope:this.scope,revision:1,state:'draft',createdAt:t,updatedAt:t,
        confirmBefore:Math.min(t+STALE_DRAFT_MS,timing.firstAt),timing,
        preview:{firstAt:new Date(timing.firstAt).toISOString(),endAt:new Date(timing.endAt).toISOString(),graceMinutes:graceMs/60_000,notify},
        spec,next:0,policy:'latest-only',graceMs,notify };
    });
  }
  confirmSchedule(id,revision) {
    return this.write((s,t)=>{
      const row=entry(s.schedules,id,this.scope);expect(row,revision);
      if(row.state!=='draft'||t>=row.confirmBefore)fail('计划预览已失效；请重新预览。');
      row.state='active';bump(row,t);return row;
    });
  }
  cancelSchedule(id,revision) {
    return this.write((s,t)=>{
      const row=entry(s.schedules,id,this.scope);expect(row,revision);
      if(row.state==='ended'){
        // 'ended' means no more occurrences to materialize, not that the last
        // occurrence ran. Check its durable receipt inside the same writer lock as claim.
        const g=entry(s.goals,hash(row.id+':'+row.timing.endAt),this.scope);
        if(g.schedule?.id!==row.id||g.schedule.scheduledAt!==row.timing.endAt)fail('最后一次触发记录无效。');
        if(g.state==='running')fail('最后一次触发已领取；不会停止或重放原检查。');
        if(g.state!=='ready'||g.attempts.length)fail('最后一次触发已处理；不会覆盖原回执。');
        if(t>=g.schedule.scheduledAt+scheduleGrace(row))fail('最后一次触发已过期；没有待取消的检查。');
        g.state='cancelled';bump(g,t);
      } else if(!['draft','active'].includes(row.state))fail('计划不是可取消状态。');
      row.state='cancelled';bump(row,t);return row;
    });
  }
  schedules() {
    return clone(Object.values(this.read().schedules).filter(row=>row.scope.project===this.scope.project&&row.scope.root===this.scope.root));
  }
  tick() {
    return this.write((s,t)=>{
      const receipts=[];
      for(const row of Object.values(s.schedules)) {
        if(row.state!=='active'||row.scope.project!==this.scope.project||row.scope.root!==this.scope.root)continue;
        const {firstAt,everyMs,count,endAt}=row.timing;
        if(!Number.isSafeInteger(firstAt)||!Number.isSafeInteger(endAt)||!Number.isSafeInteger(count)||
          count<1||count>MAX_REPEAT||!Number.isSafeInteger(row.next)||row.next<0||row.next>=count||
          (everyMs===null?count!==1:!Number.isSafeInteger(everyMs)||everyMs<60_000) ||
          firstAt+(count-1)*(everyMs??0)!==endAt)fail('已保存计划格式无效。');
        if(t<firstAt)continue;
        const grace=scheduleGrace(row);
        if(t>=endAt+grace) {row.state='expired';bump(row,t);continue;}
        const slot=everyMs===null?0:Math.min(count-1,Math.floor((t-firstAt)/everyMs));
        if(slot<row.next)continue;
        const scheduledAt=firstAt+slot*(everyMs??0);
        const id=hash(row.id+':'+scheduledAt);
        if(t>=scheduledAt+grace) {
          row.missedOutsideGrace=(row.missedOutsideGrace??0)+slot-row.next+1;
          row.next=slot+1;bump(row,t);continue;
        }
        // Coalesce a backlog to the most recent scheduled instant; do not fabricate new occurrences.
        if(!own(s.goals,id)) {
          const schedule={id:row.id,scheduledAt,slot,skipped:slot-row.next};
          s.goals[id]=makeGoal(id,this.scope,row.spec,t,schedule);
          receipts.push({id,scheduleId:row.id,scheduledAt,slot,skipped:slot-row.next});
        }
        row.next=slot+1;
        if(row.next===count)row.state='ended';
        bump(row,t);
      }
      return receipts;
    });
  }
  pendingScheduled() {
    const state=this.read(), now=this.now();
    return Object.values(state.goals).filter(g=>{
      if(g.state!=='ready' || !g.schedule || g.scope.project!==this.scope.project || g.scope.root!==this.scope.root) return false;
      const schedule=state.schedules[g.schedule.id];
      return scheduleAllowsClaim(schedule,g,now);
    }).sort((a,b)=>a.schedule.scheduledAt-b.schedule.scheduledAt);
  }
  nextWakeDelay() {
    if(this.pendingScheduled().length)return 250;
    const next=this.schedules().filter(row=>row.state==='active').map(row=>row.timing.firstAt+row.next*(row.timing.everyMs??0));
    return Math.max(250,Math.min(60_000,...next.map(at=>at-this.now())));
  }
  async runDueChecks({signal=new AbortController().signal}={}) {
    signal.throwIfAborted();
    const due=this.tick(), checks=[];
    for (const item of this.pendingScheduled().slice(0,8)) {
      signal.throwIfAborted();
      try {checks.push(await this.runCheck(item.id,item.revision,{signal}));}
      catch(error) {
        // Another foreground watcher may win the durable claim. Never resubmit it.
        if(signal.aborted)throw error;
        if(this.goal(item.id).revision===item.revision && this.pendingScheduled().some(g=>g.id===item.id))throw error;
      }
    }
    const ownNotices=new Set(checks.map(g=>hash(g.id+':'+g.revision)));
    return {due,checks,notices:this.notices().filter(n=>ownNotices.has(n.id))};
  }
  notice(s,g,t) {
    if(!g.schedule)return;
    const row=entry(s.schedules,g.schedule.id,this.scope);
    const signature=g.state+':'+(g.attempts.at(-1)?.fact?.outcome??'unknown');
    const notify=row.notify??'changed';
    if(!notifications.has(notify))fail('已保存计划通知规则无效。');
    if(notify==='never'||(notify==='problem'&&g.state==='verified'))return;
    if(notify==='changed') {
      if(g.schedule.scheduledAt<(row.noticeScheduledAt??0))return;
      row.noticeScheduledAt=g.schedule.scheduledAt;
      if(row.noticeSignature===signature)return;
      row.noticeSignature=signature;
    }
    const id=hash(g.id+':'+g.revision);
    s.notices[id]={id,scope:this.scope,scheduleId:row.id,goalId:g.id,state:g.state,at:t,read:false};
  }
  notices() {
    return clone(Object.values(this.read().notices).filter(n=>!n.read&&n.scope.project===this.scope.project&&n.scope.root===this.scope.root));
  }
  acknowledgeNotice(id) {
    return this.write((s)=>{
      const n=entry(s.notices,id,this.scope);n.read=true;return n;
    });
  }
}


// An explicit foreground watcher for the local CLI; nothing is installed or started on import.
// A stored ready check can be taken on restart, but a claimed/unknown action is never re-run.
export async function watchContinuity(store,{
  signal, emit=()=>{}, wait=(delay,abort)=>sleep(delay,undefined,{signal:abort}),
}={}) {
  if (!signal)fail('前台监听必须可取消。');
  try {
    while(!signal.aborted) {
      const batch=await store.runDueChecks({signal});
      for(const record of batch.notices)emit(record);
      if(!signal.aborted)await wait(store.nextWakeDelay(),signal);
    }
  } catch(error) {
    if(!signal.aborted)throw error;
  }
}
