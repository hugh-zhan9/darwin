import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { assertPeerText, openPeerMailbox } from './darwin-peers.mjs';
import { actionNames, assertProjectRoot, parseJsonExpectation, projectDigest, trackedProjectDigest, useProjectTool, verifyJsonExpectation } from './darwin-chat-tools.mjs';

import { runTea, teaPerspectiveTask, teaResponseFromWorker } from './darwin-tea.mjs';
import { openDarwinRecords } from './darwin-records.mjs';
import { createDarwinObjectionAction } from './darwin-objection-action.mjs';
import { childManager, currentWorkers, historicalWorkers, workerActions, workerSummary } from './darwin-chat-worker.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const peerProposals = ['peer_propose_send','peer_propose_reply'];
const handoffActions=actionNames.filter(action=>action!=='edit');
const peerReadActions = ['peer_list','peer_inbox','peer_status'];
const maxActions = 12;
const maxTurns = 24;
const maxStateBytes = 256 * 1024;
const clean = value => String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,'�');
const safeQuote = value => JSON.stringify(value).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
const now = () => new Date().toISOString();
const safeStat = path => fs.lstatSync(path, { bigint: true });
const identity = stat => [stat.dev,stat.ino].join(':');

export function parseChatArgs(args) {
  const options = {};
  const keys = { '--project':'project', '--resume':'resume', '--status':'status', '--config':'config', '--peer-input':'peerInput', '--peer-reply':'peerReply', '--rapport':'rapport', '--handoff':'handoff', '--assert-json':'assertJson', '--json-pointer':'jsonPointer', '--json-equals':'jsonEquals' };
  for (let i=0;i<args.length;i+=2) {
    if(args[i]==='--write-worktree'&&!options.write){options.write=true;i--;continue;}
    if(args[i]==='--allow-peer-propose'&&!options.peerPropose){options.peerPropose=true;i--;continue;}
    if(args[i]==='--allow-peer-read'&&!options.peerRead){options.peerRead=true;i--;continue;}
    if(args[i]==='--tea'&&!options.tea){options.tea=true;i--;continue;}
    if(args[i]==='--allow-objection'&&!options.objection){options.objection=true;i--;continue;}
    if(args[i]==='--allow-worker'&&!options.worker){options.worker=true;i--;continue;}
    const key = keys[args[i]], value = args[i+1];
    if (!Object.hasOwn(keys,args[i]) || Object.hasOwn(options,key) || typeof value !== 'string' || !value || value.startsWith('--'))
      throw new Error('用法：darwin agent chat --project NAME [--resume ID | --status ID] [--write-worktree] [--allow-worker] [--allow-objection] [--allow-peer-read [--allow-peer-propose] [--peer-input REQUEST | --peer-reply REQUEST]] [--rapport ID] [--handoff ID] [--assert-json PATH --json-pointer PTR --json-equals SCALAR] [--config PATH] 或 chat --project NAME --tea [--config PATH]');
    options[key]=value;
  }
  assertHandoffMode(options);
  const peerImport=options.peerInput??options.peerReply;
  if (!/^[\w-]{1,128}$/.test(options.project??'') || options.resume && !uuid.test(options.resume) ||
    options.rapport && !uuid.test(options.rapport) ||
    options.objection&&peerImport ||
    options.tea && (options.objection||options.resume||options.write||options.worker||options.rapport||options.peerRead) ||
    options.status && (options.objection||!uuid.test(options.status)||options.resume||options.write||options.worker||options.tea||options.rapport||options.peerRead) ||
    options.peerInput&&options.peerReply || options.peerPropose&&(!options.peerRead||options.peerReply) || peerImport&&(!uuid.test(peerImport)||!options.peerRead||!options.resume||options.write||options.worker||options.rapport)) throw new Error('项目或会话 ID 无效。');
  chatExpectation(options);
  return options;
}

function assertHandoffMode(options) {
  if(options.handoff&&(!uuid.test(options.handoff)||['status','resume','write','tea','worker','objection',
    'peerRead','peerPropose','peerInput','peerReply','rapport','assertJson','jsonPointer','jsonEquals'].some(key=>options[key]!==undefined&&options[key]!==false)))
    throw new Error('离席续接只接受准确记录 ID，并在新的独立只读会话运行一轮。');
}
function loadHandoff(config,options) {
  return options.handoff?openDarwinRecords({...config,project:options.project}).exportHandoff(options.handoff):null;
}
function chatExpectation(options) {
  if(!['assertJson','jsonPointer','jsonEquals'].some(key=>Object.hasOwn(options,key))) return null;
  if(options.status||options.tea||options.peerInput||options.peerReply)
    throw new Error('JSON 验收只可用于一般 Agent 对话。');
  return parseJsonExpectation(options.assertJson,options.jsonPointer,options.jsonEquals);
}

function readChatConfig(path) {
  const item=fs.readFileSync(path,'utf8');
  if(Buffer.byteLength(item)>64*1024)throw new Error('配置过大。');
  let conf;
  try { conf=JSON.parse(item); } catch { throw new Error('Darwin 本机配置无效。'); }
  if (!conf || typeof conf!=='object' || Array.isArray(conf))throw new Error('Darwin 本机配置无效。');
  return conf;
}
function expandChatPath(value) {
  if(typeof value!=='string')throw new Error('配置中的路径无效。');
  if(value.startsWith('~/'))return join(homedir(),value.slice(2));
  if(!isAbsolute(value))throw new Error('配置需使用绝对路径。');
  return value;
}
function configForProject(conf,project) {
  if (!conf.projects || !Object.hasOwn(conf.projects,project)) throw new Error('未配置该项目。');
  const root = fs.realpathSync(expandChatPath(conf.projects[project]));
  const stateDir = fs.realpathSync(expandChatPath(conf.stateDir ?? '~/.local/state/feishu-codex-gateway'));
  if(!fs.statSync(root).isDirectory() || !fs.statSync(stateDir).isDirectory())throw new Error('配置中的项目和状态目录必须存在。');
  const rel=relative(root,stateDir);
  if(rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../')))throw new Error('状态目录不能位于所选项目内。');
  return { root,stateDir,provider:conf.piProvider,model:conf.piModel };
}

export function loadChatConfig(path,project) {return configForProject(readChatConfig(path),project);}

function privateDir(path,create=false) {
  if(create)try { fs.mkdirSync(path,{mode:0o700}); } catch(e) { if(e.code!=='EEXIST')throw e; }
  const stat=fs.lstatSync(path);
  if(!stat.isDirectory() || stat.uid!==process.getuid() || (stat.mode&0o077)) throw new Error('会话必须存放在当前用户的私有目录。');
  return path;
}
function persist(dir, record) {
  const bytes=JSON.stringify(record);
  if(Buffer.byteLength(bytes)>maxStateBytes)throw new Error('会话达到保存上限。');
  const tmp=join(dir, 'next-'+randomUUID());
  const fd=fs.openSync(tmp,'wx',0o600);
  try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp,join(dir,'session.json'));
  // The file contents and rename must both reach stable storage before a peer
  // mailbox may report that this session checkpointed a receipt.
  const directory=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}
function readRecord(dir) {
  const fd=fs.openSync(join(dir,'session.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.mode&0o077||st.size>maxStateBytes)
      throw new Error('会话记录无效。');
    return JSON.parse(fs.readFileSync(fd,'utf8'));
  } finally { fs.closeSync(fd); }
}
export function inspectChatReceipt(config,project,id) {
  if(!uuid.test(id??''))throw new Error('会话 ID 无效。');
  const dir=privateDir(join(privateDir(join(config.stateDir,'agent-chat-v1')),id));
  const record=readRecord(dir);
  if(![1,2].includes(record.version)||record.id!==id||record.project!==project||record.rootIdentity!==identity(safeStat(config.root)))
    throw new Error('会话与当前项目身份不一致。');
  const latest=record.turns.at(-1);
  return {id,project,state:record.state,writerPresent:fs.existsSync(join(dir,'writer.lock')),
    ...(latest?{lastTurn:{id:latest.id,...publicTurn(latest),...(latest.acceptance?{acceptance:latest.acceptance}:{})}}:{}),
    ...(currentWorkers(record).length?{workers:currentWorkers(record).map(workerSummary),worker:workerSummary(currentWorkers(record)[0]),previousWorkerDispatches:historicalWorkers(record)}:{})};
}

export function withSession(config, options, run) {
  const journal=privateDir(join(config.stateDir,'agent-chat-v1'),true);
  const id=options.resume??randomUUID();
  const dir=join(journal,id);
  if(!options.resume)fs.mkdirSync(dir,{mode:0o700});
  privateDir(dir);
  const lock=join(dir,'writer.lock');
  let fd;
  try { fd=fs.openSync(lock,'wx',0o600); }
  catch(e) {
    if(e.code==='EEXIST')throw new Error('原会话仍被占用或上次执行未正常退出；不会接管或重放。请保留原会话并另开新会话。');
    throw e;
  }
  try {
    const rootIdentity=identity(safeStat(config.root));
    const record=options.resume?readRecord(dir):{ version:1,id,project:options.project,rootIdentity,state:'ready',startedAt:now(),turns:[] };
    if(![1,2].includes(record.version)||record.id!==id||record.project!==options.project||record.rootIdentity!==rootIdentity)
      throw new Error('会话与当前项目身份不一致。');
    if(!options.resume)persist(dir,record);
    return Promise.resolve(run(record,()=>persist(dir,record))).finally(()=>{fs.closeSync(fd);fs.unlinkSync(lock);});
  } catch(error) { fs.closeSync(fd); fs.unlinkSync(lock); throw error; }
}
function parseReply(output) {
  if (typeof output!=='string'||output.length>9000)throw new Error('模型答复超出约定格式。');
  let suggestion;
  try { suggestion=JSON.parse(output); } catch { throw new Error('模型未给出可核实的结构化动作。'); }
  if(!suggestion||Array.isArray(suggestion)||Object.keys(suggestion).length!==2||![...actionNames,...workerActions,...peerReadActions,...peerProposals,'objection'].includes(suggestion.action)||
    !suggestion.args||typeof suggestion.args!=='object'||Array.isArray(suggestion.args))
    throw new Error('模型请求的动作不在允许范围。');
  return suggestion;
}
function boundedReply(args) {
  if(Object.keys(args).length!==1||typeof args.text!=='string'||!args.text.trim()||args.text.length>3000)
    throw new Error('模型没有给出有效的报告或问题。');
  return clean(args.text);
}
const publicTurn = t=>({ prompt:t.prompt, state:t.state, ...(t.answer?{ answer:t.answer }:{}), ...(t.verifiedArtifacts?{verifiedArtifacts:t.verifiedArtifacts}:{}),
  evidence:t.steps.map(s=>({ action:s.action, state:s.state, fact:s.fact })).slice(-8) });

const rapportMatches = (tag, selected) => !!tag && !!selected &&
  tag.id===selected.id && tag.revision===selected.revision;
function modelHistory(turns, selected) {
  let omitted=false;
  const history=turns.filter(t=>t.inputClass!=='peer-data-only').slice(-4).map(t=>{
    if(t.inputClass!=='handoff-data-only' && t.modelContextVersion===1 && (t.rapportContext===null || rapportMatches(t.rapportContext,selected)))
      return publicTurn(t);
    omitted=true;
    // Only the human-authored prompt is safe here. Do not re-read the local audit into a model payload.
    return {prompt:t.prompt, context:'user-prompt-only'};
  });
  return {history,...(omitted?{historyBoundary:'Some earlier model context was withheld. Use the current explicit user intent; if it depends on withheld content, ask the user to restate it before proposing an action.'}:{})};
}

function observePeers(mailbox, action, args) {
  if (!mailbox?.isEnabled()) throw new Error('当前主会话未显式开启同侪读取。');
  const keys=Object.keys(args);
  let metadata;
  if(action==='peer_status'&&keys.length===1&&keys[0]==='requestId'&&uuid.test(args.requestId??'')) {
    const {requestId,from,to,phase,delivery}=mailbox.inspect(args.requestId);
    metadata={requestId,from,to,phase,delivery};
  } else if(action==='peer_list'&&!keys.length) metadata=mailbox.peers().slice(0,16);
  else if(action==='peer_inbox'&&!keys.length) metadata=mailbox.pending().slice(0,16)
    .map(({requestId,from,to,phase,delivery})=>({requestId,from,to,phase,delivery}));
  else throw new Error('同侪读取参数不符。');
  return {fact:{outcome:'observed-metadata'},result:{outcome:'observed-metadata',metadata}};
}

async function discuss({workers,record,question,turn,signal}) {
  const dispatched=new Map();
  return runTea({id:turn.id,projectId:record.project,question,crossQuestion:true,signal,
    async runPerspective(request,{signal:phaseSignal}){
      const role='tea-'+request.perspective;
      const task=teaPerspectiveTask(request);
      const prior=dispatched.get(role);
      const child=(await workers.action(request.phase==='independent'?'worker_create':'worker_follow_up',
        request.phase==='independent'?{role,task}:{id:prior.id,revision:prior.revision,task},turn.id,phaseSignal)).result;
      dispatched.set(role,child);
      try {
        const collected=await workers.action('worker_collect',{id:child.id,revision:child.revision},turn.id,phaseSignal);
        return teaResponseFromWorker(request,{childId:child.id,revision:child.revision,receipt:collected.result});
      } finally {
        if(phaseSignal.aborted)await workers.action('worker_stop',{id:child.id,revision:child.revision},turn.id,new AbortController().signal);
      }
    },
  });
}

function proposePeer(mailbox, action, args, peerInput) {
  if (!mailbox?.isEnabled() || !args || Object.keys(args).length!==2 || typeof args.body!=='string')
    throw new Error('同侪提案未授权或参数不符。');
  assertPeerText(args.body);
  if (action==='peer_propose_send' && !peerInput && typeof args.to==='string' &&
      uuid.test(args.to) && mailbox.peers().some(peer=>peer.sessionId===args.to))
    return {action,to:args.to,requestId:randomUUID(),body:args.body};
  if (action==='peer_propose_reply' && peerInput && args.requestId===peerInput.requestId &&
      mailbox.inspect(args.requestId).phase==='received')
    return {action,to:peerInput.from,requestId:args.requestId,body:args.body,checkpointId:peerInput.checkpointId};
  throw new Error('同侪提案与当前收件人、请求或回执不符。');
}

export async function runDarwinChat({ config, options, transport, io, signal }) {
  assertHandoffMode(options);
  const handoff=loadHandoff(config,options);
  const expectation=chatExpectation(options);
  const peerImport=options.peerInput??options.peerReply;
  if(options.peerInput&&options.peerReply || options.peerPropose&&(!options.peerRead||options.peerReply) ||
    peerImport&&(!uuid.test(peerImport)||!options.peerRead||!options.resume||options.write||options.worker||options.rapport))
    throw new Error('分析已知同侪输入时，只开放读取和独立确认的原请求回复。');
  assertProjectRoot(config.root,{write:options.write===true});
  if(options.tea&&(options.resume||options.write||options.worker||options.rapport||options.peerRead))throw new Error('茶话只在新的独立只读会话开始。');
  if(options.objection&&(peerImport||options.tea))throw new Error('且慢不接入同侪隔离输入或茶话子代理。');
  const objectionRecords=options.objection&&typeof io.confirmObjection==='function'?openDarwinRecords({...config,project:options.project}):null;
  let rapport;
  const rapportRecords=options.rapport?openDarwinRecords({...config,project:options.project}):null;
  if(rapportRecords){
    const row=rapportRecords.get(options.rapport);
    if(row.kind!=='rapport'||row.status!=='approved')throw new Error('仅可选用本项目已人工批准的默契。');
    const {topic,preference,appliesWhen,doesNotApplyWhen}=row.data;
    rapport={id:row.id,revision:row.revision,topic,preference,appliesWhen,doesNotApplyWhen};
  }
  function isRapportCurrent(selected) {
    if (!selected) return true;
    const row=rapportRecords.get(selected.id);
    return row.kind==='rapport' && row.status==='approved' && row.revision===selected.revision;
  }
  function assertRapportCurrent(selected) {
    if (!isRapportCurrent(selected)) {
      rapport=null;
      throw Object.assign(new Error('默契已变更或撤回，请重新明确本轮目标。'),{code:'rapport_changed'});
    }
  }
  return withSession(config,options,async (record,save)=>{
    io.progress('Darwin 会话 '+record.id);
    if (record.state==='running'||record.state==='unknown') {
      io.progress('原动作缺少最终回执，不会自动重放。请先人工核对，再另开新会话。');
      return record;
    }
    const assertRoot=()=>{
      if(fs.realpathSync(config.root)!==config.root||identity(safeStat(config.root))!==record.rootIdentity)
        throw new Error('项目目录身份发生变化。');
    };
    const mailbox=options.peerRead?openPeerMailbox({stateDir:config.stateDir,projectRoot:config.root,project:options.project,sessionId:record.id}):null;
    const peerInput=options.peerInput?mailbox.readReceived(options.peerInput):
      options.peerReply?mailbox.readReply(options.peerReply):null;
    if(peerInput&&!mailbox.isEnabled())throw new Error('当前主会话未登记同侪邮箱。');
    const workerContext=worker=>record.turns.find(turn=>turn.id===worker.parentTurnId);
    const safeWorker=worker=>{
      const origin=workerContext(worker);
      return origin?.modelContextVersion===1 &&
        (origin.rapportContext===null || rapportMatches(origin.rapportContext,rapport));
    };
    const guardWorker=worker=>{
      if(!safeWorker(worker))throw new Error('子代理上下文不属于当前默契版本。');
      if(!isRapportCurrent(workerContext(worker).rapportContext))throw new Error('子代理的默契上下文已撤回。');
    };
    const workers=childManager({record,root:config.root,transport,parseReply,save,assertRoot,signal,visible:safeWorker,guard:guardWorker});
    try { while (!signal.aborted) {
      const text=await io.question(handoff?'离席续接，本轮要核对什么？':options.tea?'茶话问题（不超过 800 字符）：':'你：');
      if (text===null||text.trim()==='/quit')break;
      if (text.trim()==='/status') {
        const last=record.turns.at(-1);
        io.progress(last?JSON.stringify({...publicTurn(last),...(last.acceptance?{acceptance:last.acceptance}:{}),workers:currentWorkers(record).map(workerSummary)}):'暂无目标回执。'); continue;
      }
      if (!text.trim()||text.length>2500) {io.progress('请输入不超过 2500 字符的目标或补充。'); continue;}
      if (record.turns.length>=maxTurns) {io.progress('达到会话上限，请新开一个会话。'); break;}
      if(rapport&&!isRapportCurrent(rapport)) {
        rapport=null;
        io.progress('选定的默契已变更或撤回；后续不再使用。');
      }
      const selected=rapport;
      const assertTurnRapport=()=>assertRapportCurrent(selected);
      const turn={ id:randomUUID(), prompt:clean(text), state:'running', steps:[], startedAt:now(),
        modelContextVersion:1,rapportContext:selected?{id:selected.id,revision:selected.revision}:null,
        ...(peerInput?{inputClass:'peer-data-only'}:handoff?{inputClass:'handoff-data-only',handoffRecordId:options.handoff}:{}),
        ...(expectation?{acceptance:{profile:'json-scalar/v1',path:expectation.path,pointer:expectation.pointer,expected:expectation.expected,outcome:'not-checked'}}:{}) };
      record.turns.push(turn); record.state='running'; save();
      const observations=[];
      // Only a successful parent read in this exact turn can authorize a
      // matching edit proposal, never history, a known hash or worker output.
      const readDigests=new Map();
      const turnSignal=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
      const objection=objectionRecords?createDarwinObjectionAction({
        records:objectionRecords,sessionId:record.id,turnId:turn.id,signal:turnSignal,
        confirm:item=>io.confirmObjection(item,turnSignal),currentDigest:path=>{try {assertRoot();return trackedProjectDigest(config.root,path);} catch {return null;}},
      }):null;
      try {
        if(options.tea){
          turn.tea=await discuss({workers,record,question:turn.prompt,turn,signal:turnSignal});
          turn.state=turn.tea.state==='answered'?'answered':signal.aborted?'cancelled':'incomplete';
          turn.answer=JSON.stringify(turn.tea);
        }
        while (turn.state==='running'&&turn.steps.length<maxActions) {
          turnSignal.throwIfAborted();
          objection?.assertCanContinue();
          assertTurnRapport();
          const output=await transport.decide({
            role:'parent',...(selected?{approvedPreferenceContext:selected}:{}),...(peerInput||handoff?{history:[]}:modelHistory(record.turns.slice(0,-1),selected)),goal:turn.prompt,
            ...(peerInput?{peerInput:{authority:'peer-data-only',requestId:peerInput.requestId,from:peerInput.from,
              body:peerInput.body,...(options.peerReply?{kind:'reply',checkpointId:peerInput.checkpointId}:{})}}:{}),
            ...(handoff?{handoffInput:{authority:'handoff-data-only',recordId:options.handoff,checkpoint:handoff}}:{}),
            observations:observations.slice(-6),capabilities:[...(peerInput?['ask','finish']:handoff?handoffActions:actionNames),...(options.worker?workerActions:[]),...(objection?['objection']:[]),...(mailbox?.isEnabled()?peerReadActions:[]),
              ...(options.peerPropose&&mailbox?.isEnabled()?[peerInput?'peer_propose_reply':'peer_propose_send']:[])],
            ...(options.worker?{workers:currentWorkers(record).filter(safeWorker).map(({id,revision,state,role})=>({id,revision,state,role:role??'research'}))}:{}),
          },turnSignal,assertTurnRapport);
          turnSignal.throwIfAborted();
          assertTurnRapport();
          const reply=parseReply(output);
          const step={ id:randomUUID(), action:reply.action, state:'proposed', at:now() };
          turn.steps.push(step); save();
          if(reply.action==='finish'||reply.action==='ask') {
            turn.answer=boundedReply(reply.args);
            step.state='returned';
            if(reply.action==='ask')turn.state='waiting';
            else {
              if(expectation) {
                assertRoot();
                turn.acceptance=verifyJsonExpectation(config.root,expectation);
              }
              const latest=new Map();
              for(const entry of turn.steps)if(entry.action==='edit'&&entry.fact?.outcome==='applied')latest.set(entry.fact.path,entry.fact.after);
              const verified=[...latest].every(([path,digest])=>projectDigest(config.root,path)===digest&&
                (turn.steps.some(s=>s.action==='check'&&s.fact?.path===path&&s.fact?.digest===digest&&s.fact.outcome==='pass')||
                  turn.acceptance?.outcome==='pass'&&turn.acceptance.path===path&&turn.acceptance.digest===digest));
              const failed=turn.steps.some(s=>s.state==='rejected'||s.fact?.outcome==='denied'||s.action==='check'&&s.fact?.outcome==='unknown');
              const checks=turn.steps.filter(s=>s.action==='check');
              const finalChecks=new Map(checks.map(s=>[s.fact?.path,s.fact]));
              turn.verifiedArtifacts=[...finalChecks.values()].filter(f=>f?.outcome==='pass'&&projectDigest(config.root,f.path)===f.digest)
                .map(({path,digest,profile})=>({path,digest,profile}));
              turn.state=!verified||failed||expectation&&turn.acceptance.outcome!=='pass'||[...finalChecks.values()].some(f=>f?.outcome!=='pass'||projectDigest(config.root,f.path)!==f.digest)?'incomplete':'answered';
            }
            break;
          }
          try {
            assertRoot();
            const workerAction=workerActions.includes(reply.action);
            if(workerAction&&!options.worker)throw new Error('当前会话未启用子代理。');
            if(reply.action==='objection') {
              if(!objection)throw new Error('本轮未启用且慢。');
              let decision;
              try {decision=await objection.propose(reply.args);assertTurnRapport();}
              catch(error) {
                try {objection.assertCanContinue();} catch {
                  step.state='rejected';step.fact={outcome:'objection-unresolved'};
                  turn.state=signal.aborted?'cancelled':'waiting';
                  if(error?.code==='objection_evidence_stale')
                    turn.answer='且慢所引用的证据已改变或不再被跟踪。本轮未继续；请核对新证据，再发起一轮。';
                  save();break;
                }
                throw error;
              }
              step.state='observed';step.fact=decision;
              if(decision.outcome==='stop'){
                turn.state='waiting'; turn.answer='你选择停止了这项且慢所涉及的操作，本轮未继续。';save();break;
              }
              observations.push({action:reply.action,result:{...decision,authority:'no-new-permission'}});
              save();continue;
            }
            if(peerProposals.includes(reply.action)) {
              if(!options.peerPropose||typeof io.confirmPeer!=='function')
                throw new Error('未启用同侪提案审批。');
              const proposal=proposePeer(mailbox,reply.action,reply.args,peerInput);
              const {action,to,requestId,body,checkpointId}=proposal;
              const fact={to,requestId,...(checkpointId?{checkpointId}:{}),
                bodyDigest:createHash('sha256').update(body).digest('hex')};
              step.fact={...fact,outcome:'pending-local-consent'};
              save(); // Reserve the host request ID and exact bytes digest before prompting.
              if(!await io.confirmPeer(Object.freeze(proposal),turnSignal)) {
                step.state='rejected';step.fact={...fact,outcome:'denied'};
              } else {
                turnSignal.throwIfAborted();
                assertRoot();
                assertTurnRapport();
                step.state='writing';step.fact={...fact,outcome:'submission-unconfirmed'};save();
                assertTurnRapport();
                const receipt=action==='peer_propose_send'?mailbox.send({requestId,to,body}):
                  mailbox.respondAsOwner({requestId,body,expectedSender:to,expectedCheckpoint:checkpointId});
                step.state='observed';step.fact={...fact,outcome:receipt.phase};
                try {save();} catch(error) {
                  step.state='writing';step.fact={...fact,outcome:'submission-unconfirmed'};
                  throw error;
                }
              }
              observations.push({action:reply.action,result:step.fact});
              if(step.state==='rejected')save();
              io.progress('步骤 '+turn.steps.length+'：'+step.action+' / '+step.fact.outcome+' / '+requestId);
              continue;
            }
            if(handoff&&!handoffActions.includes(reply.action))throw new Error('离席续接不允许编辑或发送。');
            if(peerInput&&!peerReadActions.includes(reply.action))
              throw new Error('同侪数据分析不读取、执行或修改项目文件。');
            if(reply.action==='edit'&&(!readDigests.has(reply.args.path)||readDigests.get(reply.args.path)!==reply.args.digest))
              throw new Error('修改前须在本轮读取同一份 Git 跟踪文件及其当前摘要。');
            const tool=peerReadActions.includes(reply.action)?observePeers(mailbox,reply.action,reply.args):workerAction?await workers.action(reply.action,reply.args,turn.id,turnSignal):await useProjectTool(config.root,reply.action,reply.args,{
              signal:turnSignal,confirm:async edit=>{const allow=await io.confirm(edit);assertTurnRapport();return allow;},allowWrite:options.write===true,
              beforeWrite(fact){assertTurnRapport();step.state='writing';step.fact=fact;save();},
              beforeCommit:assertTurnRapport,
            });
            if(reply.action==='read')readDigests.set(tool.fact.path,tool.fact.digest);
            if(reply.action==='edit'&&tool.fact.outcome==='applied')readDigests.delete(tool.fact.path);
            step.state='observed';step.fact=tool.fact;
            const evidenceId=objection?.observe(reply.action,tool);
            observations.push({action:reply.action,result:evidenceId?{...tool.result,evidenceId}:tool.result});
          } catch(error) {
            if(error?.code==='rapport_changed'){
              step.state='rejected';step.fact={outcome:'rapport-changed-before-effect'};throw error;
            }
            if(step.state==='writing') {turn.state='unknown';step.state='unknown';save();break;}
            if(turnSignal.aborted)throw error;
            step.state='rejected';step.fact={outcome:'rejected'};
            observations.push({action:reply.action,result:{outcome:'rejected',reason:'路径、输入、权限或本地状态检查未通过。'}});
          }
          save();
          io.progress('步骤 '+turn.steps.length+'：'+step.action+' / '+(step.fact?.outcome??step.state));
        }
        if(turn.state==='running')turn.state='incomplete';
      } catch (error) {
        turn.state=signal.aborted?'cancelled':error?.code==='rapport_changed'?'waiting':'incomplete';
        if(error?.code==='rapport_changed')turn.answer='默契已变更或撤回，本轮已停止；请重新明确目标。';
      }
      turn.finishedAt=now(); record.state=turn.state==='unknown'?'unknown':'ready'; save();
      const unknownPeer=turn.steps.find(s=>s.state==='unknown'&&peerProposals.includes(s.action));
      io.answer(turn.answer??(turn.state==='cancelled'?'已取消。':unknownPeer?
        '同侪提交结果未确认；请使用 peer status 核对请求 '+unknownPeer.fact.requestId+'，不要自动重发。':
        turn.state==='unknown'?'写入结果未确认；请人工核对文件。':'没有足够证据完成目标。'),turn.state,turn.verifiedArtifacts??[],turn.acceptance);
      if(handoff||options.tea||record.state==='unknown')break;
    } } finally {workers.close();}
    return record;
  });
}

async function chooseStartupProject(conf,question,cwd) {
  const projects=conf.projects;
  if(!projects||typeof projects!=='object'||Array.isArray(projects))
    throw new Error('未配置项目；请在 config.json 的 projects 中添加项目名称和绝对路径。');
  const names=Object.keys(projects).filter(name=>/^[\w-]{1,128}$/.test(name)).sort();
  const entries=[];
  for(const name of names) {
    try {
      const root=fs.realpathSync(expandChatPath(projects[name]));
      if(fs.statSync(root).isDirectory())entries.push({name,root});
    } catch { /* Let the explicit command surface errors for an individual project. */ }
  }
  if(!entries.length)throw new Error('没有可用项目；请检查 config.json 的 projects 是否指向现有目录。');
  if(entries.length===1)return entries[0].name;
  const current=fs.realpathSync(cwd);
  const matches=entries.filter(({root})=>{
    const rel=relative(root,current);
    return rel===''||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../');
  }).sort((a,b)=>b.root.length-a.root.length);
  if(matches.length&&(matches.length===1||matches[0].root!==matches[1].root))return matches[0].name;
  const choices=matches.length?matches.filter(e=>e.root===matches[0].root):entries;
  console.log('选择 Darwin 项目：\n'+choices.map(({name},index)=>`  ${index+1}. ${name}`).join('\n'));
  for(;;) {
    const selection=(await question('请输入项目编号（q 退出）：'))?.trim();
    if(!selection||selection==='q'||selection==='/quit')return null;
    if(/^[1-9]\d*$/.test(selection)&&Number(selection)<=choices.length)return choices[Number(selection)-1].name;
    console.error('项目编号无效。');
  }
}

export async function runBareChatCli(defaultConfig,cwd=process.cwd()) {
  return interactiveChat(null,null,{defaultConfig:resolve(defaultConfig),cwd});
}

export async function runChatCli(args,defaultConfig) {
  const options=parseChatArgs(args);
  const config=loadChatConfig(resolve(options.config??defaultConfig),options.project);
  if(options.status){console.log(JSON.stringify(inspectChatReceipt(config,options.project,options.status)));return;}
  return interactiveChat(options,config);
}

async function interactiveChat(options,config,startup) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Darwin Agent 需在本机交互式终端运行。');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const abort=new AbortController();
  let transport;
  const stop=()=>abort.abort();
  rl.on('SIGINT',stop);rl.once('close',stop);process.on('SIGINT',stop);
  const question=async (prompt,signal=abort.signal)=>{try{return await rl.question(prompt,{signal});}catch(e){if(signal.aborted||e.code==='ERR_USE_AFTER_CLOSE')return null;throw e;}};
  try {
    if(startup) {
      let conf;
      try {conf=readChatConfig(startup.defaultConfig);}
      catch(error) {
        if(error.code==='ENOENT')throw new Error('未找到 Darwin 配置：'+safeQuote(startup.defaultConfig)+
          '\n首次使用：在上述路径创建 config.json，设置 projects（名称 → Git 项目绝对路径）和已存在且在项目外的私有 stateDir。模型使用 pi 默认模型，或设置 piProvider / piModel。');
        throw error;
      }
      const project=await chooseStartupProject(conf,question,startup.cwd);
      if(!project)return;
      options={project};
      config=configForProject(conf,project);
      console.log('Darwin · '+project+'（只读；/quit 退出）');
    }
    const handoff=loadHandoff(config,options);
    if(handoff)console.error('离席续接选择记录 '+options.handoff+'，仅发送这一条交接：'+safeQuote(handoff));
    const consent=await rl.question((startup?'继续前会检查 Darwin 配置或 pi 默认模型；':'使用已配置的 pi 模型；')+
      '当前输入、最近会话摘要与项目内读取结果会发给该模型服务。'+
      (options.peerReply?'仅指定且已回复的同侪答复正文会作为不可信数据发给模型。':options.peerInput?'仅指定且已确认接收的同侪请求正文会作为不可信数据发给模型。':options.peerRead?'显式允许的同侪 ID 和状态也可能发给模型；不会发送同侪正文或回复。':'')+(handoff?'以上交接将作为不可信资料发送，续接只读一轮。':'')+(options.rapport?'选定的已批准默契也会发送。':'')+(options.tea?'茶话的两名只读子 Agent 会分别收到问题。':'')+'继续？[输入 yes] ',{signal:abort.signal})
      .catch(error=>{if(abort.signal.aborted)return '';throw error;});
    if(consent.trim()!=='yes')return;
    assertProjectRoot(config.root,{write:options.write===true});
    const {createPiTransport}=await import('./darwin-chat-pi.mjs');
    transport=await createPiTransport(config);
    await runDarwinChat({config,options,transport,signal:abort.signal,io:{
      question,progress:text=>console.error(clean(text)),
      answer:(text,state,facts,acceptance)=>{
        console.log('Darwin ['+state+']：'+clean(text));
        if(acceptance)console.log('JSON 验收 ['+acceptance.outcome+'] '+safeQuote(acceptance.path)+
          ' '+safeQuote(acceptance.pointer)+' = '+safeQuote(acceptance.expected)+(acceptance.digest?' SHA-256 '+acceptance.digest:''));
        for(const f of facts)console.log('已核实语法：'+clean(f.path)+' '+f.digest+'（不代表目标或功能已验证）');
      },
      confirmPeer:async ({action,to,requestId,body,checkpointId},signal)=>{
        console.log('同侪提案 '+(action==='peer_propose_reply'?'回复':'发送')+'：\n会话 '+to+'\n请求 '+requestId+
          (checkpointId?'\n回执 '+checkpointId:'')+'\n完整正文 '+safeQuote(body));
        return (await question('仅提交这条本机同侪消息？[输入 yes] ',signal))?.trim()==='yes';
      },
      confirmObjection:async (item,signal)=>{
        console.log('且慢 '+item.recordId+'：'+safeQuote(item.proposedAction)+'\n风险 '+safeQuote(item.risk)+
          '\n可改变判断的条件 '+safeQuote(item.whatWouldChange)+'\n证据 '+safeQuote(item.evidence));
        const response=(await question('本轮继续或停止？[continue/stop] ',signal))?.trim();
        if(response!=='continue'&&response!=='stop')return null;
        const reason=await question('记录你的判断依据：',signal);
        return {recordId:item.recordId,revision:item.revision,decisionId:item.decisionId,choice:response,reason};
      },
      confirm:async edit=>{
        console.log('Darwin 要修改 '+clean(edit.path)+':'+edit.line+'，仅一次（读到的 SHA-256 '+edit.digest+'）：\n原文 '+safeQuote(edit.find)+'\n替换 '+safeQuote(edit.replace));
        return (await question('应用此修改？[输入 yes] '))?.trim()==='yes';
      },
    }});
  } finally {process.off('SIGINT',stop);rl.close();await transport?.close();}
}
