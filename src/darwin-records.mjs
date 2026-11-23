import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';

const VERSION = 1;
const MAX_BYTES = 384 * 1024;
const MAX_ROWS = 96;
const MAX_UPDATES = 16;
const KINDS = Object.freeze(['history','rapport','handoff','objection']);
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const TEXT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const STATES = Object.freeze({
  history:['shelved','reopened'], rapport:['provisional','approved','retired'],
  handoff:['recorded'], objection:['pending','proceed','decline'],
});

function fail(message, code = 'invalid_record') {
  throw Object.assign(new Error(message), { code });
}
function shape(row, names) {
  if (!row || Object.getPrototypeOf(row) !== Object.prototype ||
    Object.keys(row).length !== names.length || !names.every(key => Object.hasOwn(row, key))) {
    fail('记录字段与合同不符。');
  }
}
function text(value, limit = 1800) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit || TEXT_CONTROLS.test(value)) {
    fail('记录文字为空、超过上限或包含不受支持的控制字符。');
  }
  return value.trim();
}
function identity(root) {
  const stat = fs.lstatSync(root, { bigint:true });
  if (!stat.isDirectory() || root !== fs.realpathSync(root)) fail('项目目录身份已变化。','project_changed');
  return `${root}\0${stat.dev}:${stat.ino}`;
}
function inside(root, path) {
  const rel = relative(root, path);
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'));
}
function ensurePrivate(path, create = false) {
  if (create) {
    try { fs.mkdirSync(path,{ mode:0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const st = fs.lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077 || fs.realpathSync(path) !== path) {
    fail('记录目录必须是当前用户的私有目录，不能是链接。','unsafe_store');
  }
  return path;
}
function rejectDuplicate(rows, kind, prop, value) {
  if (rows.some(row => row.kind === kind && row.data[prop] === value)) {
    fail('此标识已存在，请使用现有记录。','duplicate_record');
  }
}
function evidence(item) {
  shape(item, ['source','finding']);
  return { source:text(item.source,360), finding:text(item.finding,1000) };
}
function normalize(kind, data) {
  switch(kind) {
    case 'history': {
      shape(data,['title','alternative','rationale','premise','reopenWhen','baseline']);
      return { title:text(data.title,240), alternative:text(data.alternative), rationale:text(data.rationale),
        premise:text(data.premise,600), reopenWhen:text(data.reopenWhen,600), baseline:evidence(data.baseline) };
    }
    case 'rapport': {
      shape(data,['topic','preference','appliesWhen','doesNotApplyWhen','source']);
      return { topic:text(data.topic,240), preference:text(data.preference,800), appliesWhen:text(data.appliesWhen,600),
        doesNotApplyWhen:text(data.doesNotApplyWhen,600), source:text(data.source,360) };
    }
    case 'handoff': {
      shape(data,['goal','observed','unknown','next']);
      if (!Array.isArray(data.observed) || data.observed.length > 8 ||
        !Array.isArray(data.unknown) || data.unknown.length > 8 ||
        (!data.observed.length && !data.unknown.length)) fail('交接须明确已观察事实或仍未知的问题。');
      return { goal:text(data.goal,600), observed:data.observed.map(evidence),
        unknown:data.unknown.map(value=>text(value,600)), next:text(data.next,600) };
    }
    case 'objection': {
      shape(data,['decisionId','proposedAction','risk','whatWouldChange','evidence']);
      if (!UUID.test(data.decisionId ?? '')) fail('待决事项 ID 无效。');
      return { decisionId:data.decisionId, proposedAction:text(data.proposedAction,600), risk:text(data.risk,1000),
        whatWouldChange:text(data.whatWouldChange,600), evidence:evidence(data.evidence) };
    }
    default: fail('未知记录类型。');
  }
}
function readState(dir, scope) {
  let fd;
  try { fd=fs.openSync(join(dir,'records.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return {version:VERSION,scope,rows:[]}; throw error; }
  try {
    const st=fs.fstatSync(fd);
    if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || st.mode&0o077 || st.size>MAX_BYTES) {
      fail('记录文件不安全或过大。','unsafe_store');
    }
    const buffer=Buffer.alloc(MAX_BYTES+1); let size=0, bytes;
    while (size<buffer.length && (bytes=fs.readSync(fd,buffer,size,buffer.length-size,null))>0) size+=bytes;
    if (size>MAX_BYTES) fail('记录文件过大。','unsafe_store');
    let state;
    try { state=JSON.parse(buffer.subarray(0,size)); } catch { fail('记录无法读取。','unsafe_store'); }
    if (state?.version!==VERSION || state.scope!==scope || !Array.isArray(state.rows) || state.rows.length>MAX_ROWS ||
      state.rows.some(r=>!r || !UUID.test(r.id) || !KINDS.includes(r.kind) ||
        !STATES[r.kind].includes(r.status) || !Number.isSafeInteger(r.revision) || r.revision<1 ||
        !Array.isArray(r.updates) || r.updates.length>MAX_UPDATES)) {
      fail('记录版本、身份或结构不匹配。','unsafe_store');
    }
    try {
      for (const row of state.rows) {
        shape(row,['id','kind','status','revision','createdAt','data','updates']);
        normalize(row.kind,row.data);
        if (!Number.isFinite(Date.parse(row.createdAt)) || row.updates.length!==row.revision-1 ||
          row.updates.some((event,i)=>!event || event.revision!==i+2 || !Number.isFinite(Date.parse(event.at)))) {
          fail('记录版本历史不匹配。');
        }
      }
    } catch { fail('记录内容不符合保存合同。','unsafe_store'); }
    if (new Set(state.rows.map(row=>row.id)).size !== state.rows.length) fail('记录 ID 不唯一。','unsafe_store');
    return state;
  } finally { fs.closeSync(fd); }
}
function writeState(dir, state) {
  const bytes=Buffer.from(JSON.stringify(state));
  if (bytes.length>MAX_BYTES) fail('记录达到保存上限。','record_capacity');
  const tmp=join(dir,`next-${randomUUID()}`);
  const fd=fs.openSync(tmp,'wx',0o600);
  try {
    try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp,join(dir,'records.json'));
  } finally {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code!=='ENOENT') throw error; }
  }
}
function find(state,id) {
  if (!UUID.test(id ?? '')) fail('记录 ID 无效。');
  const row=state.rows.find(row=>row.id===id);
  if (!row) fail('当前项目中未找到记录。','record_not_found');
  return row;
}
function revise(state,id,revision,kind,states) {
  const row=find(state,id);
  if (row.revision!==revision) fail('记录已变化，请重新查看。','stale_revision');
  if (row.kind!==kind || !states.includes(row.status)) fail('记录类型或状态不允许此操作。','invalid_transition');
  if (row.updates.length >= MAX_UPDATES) fail('此记录达到修改上限。','record_capacity');
  return row;
}

/** Local operator/UI interface only. Never register this object as model tools. */
export function openDarwinRecords({ stateDir,root,project }) {
  project=text(project,160);
  if (!isAbsolute(root) || !isAbsolute(stateDir) || stateDir!==fs.realpathSync(stateDir) || inside(root,stateDir)) {
    fail('记录须存放在项目外的本机状态目录中。','unsafe_store');
  }
  if (!fs.statSync(stateDir).isDirectory() || fs.statSync(stateDir).uid!==process.getuid()) {
    fail('状态目录不属于当前用户。','unsafe_store');
  }
  const rootIdentity=identity(root);
  const scope=createHash('sha256').update(JSON.stringify([process.getuid(),project,rootIdentity])).digest('hex');
  const base=join(stateDir,'agent-records-v1'), dir=join(base,scope);
  function scoped(create=false) {
    if (identity(root)!==rootIdentity) fail('项目目录身份已变化。','project_changed');
    try { ensurePrivate(base,create); return ensurePrivate(dir,create); }
    catch (error) { if (!create && error.code==='ENOENT') return null; throw error; }
  }
  function read() {
    const path=scoped();
    return path ? readState(path,scope) : { version:VERSION, scope, rows:[] };
  }
  function mutate(fn) {
    const path=scoped(true), lock=join(path,'writer.lock');
    try { fs.mkdirSync(lock,{mode:0o700}); }
    catch (error) { if (error.code==='EEXIST') fail('记录已有写入者，未重试。','record_busy'); throw error; }
    try {
      const state=readState(path,scope), result=fn(state);
      writeState(path,state);
      return structuredClone(result);
    } finally { fs.rmdirSync(lock); }
  }
  function change(row, status, event) {
    row.status=status;
    row.revision++;
    row.updates.push({ at:new Date().toISOString(), revision:row.revision, ...event });
    return row;
  }
  return Object.freeze({
    list(kind) {
      if (kind!==undefined && !KINDS.includes(kind)) fail('未知记录类型。');
      return read().rows.filter(row=>kind===undefined || row.kind===kind);
    },
    get(id) { return find(read(),id); },
    add(kind,input) {
      const data=normalize(kind,input);
      return mutate(state=>{
        if (state.rows.length>=MAX_ROWS) fail('记录达到数量上限。','record_capacity');
        if (kind==='objection') rejectDuplicate(state.rows,kind,'decisionId',data.decisionId);
        const row={ id:randomUUID(), kind, status:STATES[kind][0], revision:1,
          createdAt:new Date().toISOString(), data, updates:[] };
        state.rows.push(row);
        return row;
      });
    },
    reopenHistory(id,revision,input) {
      shape(input,['changedPremise','whyCriterionMet','evidence']);
      const changeEvidence=evidence(input.evidence);
      const changedPremise=text(input.changedPremise,600), whyCriterionMet=text(input.whyCriterionMet,900);
      return mutate(state=>{
        const row=revise(state,id,revision,'history',['shelved']);
        if (changedPremise===row.data.premise || changeEvidence.source===row.data.baseline.source ||
            changeEvidence.finding===row.data.baseline.finding) fail('重开须记录改变了的前提和不同于原判断的新证据。');
        return change(row,'reopened',{ type:'reopen', changedPremise, whyCriterionMet, evidence:changeEvidence });
      });
    },
    reviewRapport(id,revision,input) {
      shape(input,['decision','reason']);
      const decision=input.decision, reason=text(input.reason,600);
      if (decision!=='approve' && decision!=='retire') fail('偏好决定无效。');
      return mutate(state=>{
        const row=revise(state,id,revision,'rapport',decision==='approve'?['provisional']:['provisional','approved']);
        return change(row,decision==='approve'?'approved':'retired',{type:'review',reason});
      });
    },
    editRapport(id,revision,input) {
      const proposed=normalize('rapport',input);
      return mutate(state=>{
        const row=revise(state,id,revision,'rapport',['provisional','approved']);
        const prior=row.data;
        row.data=proposed;
        return change(row,'provisional',{type:'edit',prior});
      });
    },
    exportHandoff(id) {
      const row=find(read(),id);
      if (row.kind!=='handoff') fail('只能导出离席记录。');
      return { format:'darwin-handoff/v1', goal:row.data.goal, observed:row.data.observed,
        unknown:row.data.unknown, next:row.data.next };
    },
    resolveObjection(id,revision,input) {
      shape(input,['decisionId','disposition','reason']);
      const { decisionId,disposition }=input, reason=text(input.reason,900);
      if (!UUID.test(decisionId ?? '') || !['proceed','decline'].includes(disposition)) fail('异议处理决定无效。');
      return mutate(state=>{
        const row=revise(state,id,revision,'objection',['pending']);
        if (row.data.decisionId!==decisionId) fail('回复不属于这项待决事项。','decision_mismatch');
        return change(row,disposition,{type:'resolve',decisionId,reason});
      });
    },
  });
}
