import { describeToolProgress, toolWaitTitle } from './darwin-chat-progress.mjs';
import { formatChatDataApproval, isTrustedChatRecipient } from './darwin-chat-data-policy.mjs';
import { nativeModelFields, readDarwinModelPreview, readDarwinNativeConfig } from './darwin-native-config.mjs';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createDarwinChatUi } from './darwin-chat-ui.mjs';
import { assertPeerText, openPeerMailbox } from './darwin-peers.mjs';
import { actionNames, assertProjectRoot, eligibleForAutomaticEdit, hasOrdinaryEditMetadata, inspectCwdWorkspace, isSafeProjectRelativePath, parseJsonExpectation, projectDigest, trackedProjectDigest, useProjectTool, verifyJsonExpectation } from './darwin-chat-tools.mjs';

import { runTea, teaPerspectiveTask, teaResponseFromWorker } from './darwin-tea.mjs';
import { openDarwinRecords } from './darwin-records.mjs';
import { createDarwinObjectionAction } from './darwin-objection-action.mjs';
import { chatSlashCommands, localChatAssets } from './darwin-chat-slash.mjs';
import { createChatDiagnosticLog, readChatDiagnosticLogs } from './darwin-chat-log.mjs';
import { childManager, currentWorkers, historicalWorkers, workerActions, workerSummary } from './darwin-chat-worker.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const peerProposals = ['peer_propose_send','peer_propose_reply'];
const handoffActions=actionNames.filter(action=>action!=='edit');
const conversationActions=['ask','finish'];
const projectDataActions=['list','search','read','check'];
const safeModelFailure=Object.freeze({
  model_timeout:'Model request timed out. No reply received.',
  turn_timeout:'Turn deadline reached.',
  model_format:'Invalid model response format.',
  model_incomplete:'The model returned an incomplete response.',
  provider_auth:'The model service rejected authentication or access. Check model settings.',
  provider_rate_limit:'The model service rate-limited this request.',
  provider_status:'The model service rejected the request.',
  provider_error:'Could not reach the model service.',
});

const isScopedChat=options=>Object.keys(options).some(key=>!['project','config','resume','forkContext','slashResume','plain'].includes(key));
const peerReadActions = ['peer_list','peer_inbox','peer_status'];
const maxActions = 12;
const maxTurns = 24;
function resumableRecord(row,{project,rootIdentity}){
  return row.sessionScope==='ordinary'&&row.project===project&&row.rootIdentity===rootIdentity&&
    row.state==='ready'&&[1,2].includes(row.version)&&typeof row.modelSelection?.provider==='string'&&
    typeof row.modelSelection?.id==='string'&&typeof row.modelBinding==='string'&&Array.isArray(row.turns)&&
    !row.turns.some(t=>t.inputClass||t.scopedChat||t.rapportContext)&&!currentWorkers(row).length;
}
function terminalReceipts(config,record,id){
  if(id!==undefined&&!uuid.test(id))return [];
  const journal=privateDir(join(config.stateDir,'agent-chat-v1'));
  const entries=[];
  if(id!==undefined)entries.push(id);
  else{
    const handle=fs.opendirSync(journal);
    try{
      for(let i=0;i<200;i++){
        const entry=handle.readSync();if(!entry)break;
        if(entry.isDirectory()&&entry.name!==record.id&&uuid.test(entry.name))entries.push(entry.name);
      }
    }finally{handle.closeSync();}
  }
  return entries.flatMap(entry=>{
    try{
      const dir=privateDir(join(journal,entry)), row=readRecord(dir);
      if(entry===record.id||entry!==row.id||fs.existsSync(join(dir,'writer.lock'))||!resumableRecord(row,record))return [];
      return [{id:entry,model:row.modelSelection,binding:row.modelBinding,turns:row.turns.length,startedAt:row.startedAt}];
    }catch{return [];}
  }).sort((a,b)=>String(b.startedAt).localeCompare(String(a.startedAt))).slice(0,20);
}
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
    if(args[i]==='--plain'&&!options.plain){options.plain=true;i--;continue;}
    if(args[i]==='--write-worktree'&&!options.write){options.write=true;i--;continue;}
    if(args[i]==='--allow-peer-propose'&&!options.peerPropose){options.peerPropose=true;i--;continue;}
    if(args[i]==='--allow-peer-read'&&!options.peerRead){options.peerRead=true;i--;continue;}
    if(args[i]==='--tea'&&!options.tea){options.tea=true;i--;continue;}
    if(args[i]==='--allow-objection'&&!options.objection){options.objection=true;i--;continue;}
    if(args[i]==='--allow-worker'&&!options.worker){options.worker=true;i--;continue;}
    const key = keys[args[i]], value = args[i+1];
    if (!Object.hasOwn(keys,args[i]) || Object.hasOwn(options,key) || typeof value !== 'string' || !value || value.startsWith('--'))
      throw new Error('用法：darwin agent chat --project NAME [--plain] [--resume ID | --status ID] [--write-worktree] [--allow-worker] [--allow-objection] [--allow-peer-read [--allow-peer-propose] [--peer-input REQUEST | --peer-reply REQUEST]] [--rapport ID] [--handoff ID] [--assert-json PATH --json-pointer PTR --json-equals SCALAR] [--config PATH] 或 chat --project NAME --tea [--config PATH]');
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
  return { root,stateDir,...nativeModelFields(conf),mcpServers:conf.mcpServers };
}

export function loadChatConfig(path,project) {return configForProject(readDarwinNativeConfig(path),project);}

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
  return {id,project,state:record.state,...(record.modelSelection?{modelSelection:record.modelSelection}:{}),...(record.modelBinding?{modelBinding:record.modelBinding}:{}),writerPresent:fs.existsSync(join(dir,'writer.lock')),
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
    const record=options.resume?readRecord(dir):{ version:1,id,project:options.project,rootIdentity,state:'ready',startedAt:now(),sessionScope:isScopedChat(options)?'restricted':'ordinary',turns:[],...(options.forkContext?{forkContext:options.forkContext}:{}) };
    if(![1,2].includes(record.version)||record.id!==id||record.project!==options.project||record.rootIdentity!==rootIdentity)
      throw new Error('会话与当前项目身份不一致。');
    if(options.slashResume&&!resumableRecord(record,{project:options.project,rootIdentity}))
      throw new Error('目标不再是可恢复的普通会话；未打开原上下文。');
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

export function assertDarwinModelBinding(receipt,transport,{resume=true}={}){
  if(!transport.binding||!resume)return;
  if(!receipt.modelBinding)
    throw new Error('旧会话没有 Darwin 原生模型绑定；可离线查看旧回执，但不能发送旧上下文。请新开一个会话。');
  if(receipt.modelBinding!==transport.binding||receipt.modelSelection?.provider!==transport.selection?.provider||
    receipt.modelSelection?.id!==transport.selection?.id)
    throw new Error('原会话绑定的模型或提供方地址与当前配置不一致。未发送旧上下文。');
}

export async function runDarwinChat({ config, options, transport, io, signal, logger, foreground=false, modelStepBudgetMs=120000 }) {
  assertHandoffMode(options);
  const handoff=loadHandoff(config,options);
  const expectation=chatExpectation(options);
  const peerImport=options.peerInput??options.peerReply;
  if(options.peerInput&&options.peerReply || options.peerPropose&&(!options.peerRead||options.peerReply) ||
    peerImport&&(!uuid.test(peerImport)||!options.peerRead||!options.resume||options.write||options.worker||options.rapport))
    throw new Error('分析已知同侪输入时，只开放读取和独立确认的原请求回复。');
  if(config.cwdMode&&(options.write||options.worker||options.tea||options.peerRead||options.handoff||options.objection))
    throw new Error('裸启动不允许打开额外的项目权限。');
  if(config.cwdMode&&(fs.realpathSync(config.root)!==config.root||identity(safeStat(config.root))!==config.cwdIdentity))
    throw new Error('启动目录已变化；未发出模型请求。');
  if(!config.cwdMode)assertProjectRoot(config.root,{write:options.write===true});
  const baseActions=config.cwdMode?(config.cwdWorkspace?actionNames:conversationActions):actionNames;
  // Keep the bare wire protocol identical in Git and non-Git folders. The
  // host separately gates actual permissions, so tool proposals reveal no
  // workspace status until a chosen, permitted result can be supplied.
  const wireActions=config.cwdMode?handoffActions:baseActions;
  const shareEarlierHistory=!config.cwdMode||options.slashResume;
  const shareForkContext=!isScopedChat(options)&&(!config.cwdMode||options.forkContext||options.slashResume);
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
    // Conversation-only continuity is ephemeral and tied to this exact
    // runtime invocation/transport. Never rebuild it from persisted turns.
    const plainChat=[];
    const rememberPlainChat=config.cwdMode&&!shareEarlierHistory&&!record.forkContext;
    if(transport.selection){
      assertDarwinModelBinding(record,transport,{resume:!!options.resume});
      const {provider,id}=transport.selection;
      if(record.modelSelection&&(record.modelSelection.provider!==provider||record.modelSelection.id!==id))
        throw new Error('原会话绑定的模型与当前配置不一致；请选回原模型或新开会话。未发送旧上下文。');
      if(!record.modelSelection){
        record.modelSelection={provider,id};
        if(transport.binding)record.modelBinding=transport.binding;
        save();
      }
    }
    const sessionIdShown=await io.sessionStarted?.(record.id);
    const event=(name,detail={})=>logger?.event(name,{sessionId:record.id,...detail});
    event('session-start',{phase:'session',outcome:'ready'});
    if(sessionIdShown!==true)io.progress('Darwin 会话 '+record.id);
    if (record.state==='running'||record.state==='unknown') {
      event('recovery',{phase:'session',outcome:'blocked',errorCode:'receipt_unknown'});
      event('session-end',{phase:'session',outcome:'unknown'});
      io.progress('原动作缺少最终回执，不会自动重放。请先人工核对，再另开新会话。');
      return record;
    }
    const assertRoot=()=>{
      if(fs.realpathSync(config.root)!==config.root||identity(safeStat(config.root))!==record.rootIdentity)
        throw new Error('项目目录身份发生变化。');
      if(config.cwdMode&&config.cwdWorkspace){
        const current=inspectCwdWorkspace(config.root);
        if(current?.top!==config.cwdWorkspace.top||current?.prefix!==config.cwdWorkspace.prefix)
          throw new Error('当前目录的 Git 范围发生变化。');
      }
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
    let pendingModels=0;
    async function modelDecision(input,turnSignal,beforeDispatch,turnId,deadlineMs){
      let retrying=0;
      const interactive=foreground&&input.role!=='worker';
      if(pendingModels++===0)io.modelPending?.(true);
      const begin=Date.now();
      event('model-start',{turnId,phase:input.role==='worker'?'worker':'model'});
      try{
        const output=await transport.decide(input,turnSignal,beforeDispatch,{
          deadlineMs,...(interactive?{maxRetries:10,budgetMs:modelStepBudgetMs,onRetry:info=>{
            retrying=info.attempt;
            io.modelRetry?.(info);
            event('model-retry',{turnId,phase:'model'});
          }}:{}),
        });
        try{parseReply(output);}
        catch{throw Object.assign(new Error('无法解析模型动作。'),{code:'model_format'});}
        event('model-end',{turnId,phase:input.role==='worker'?'worker':'model',outcome:'ok',durationMs:Date.now()-begin});
        return output;
      }catch(error){
        const reason=signal.aborted||turnSignal.reason==='turn_interrupt'?'cancelled':turnSignal.aborted?(input.role==='worker'?'timeout':'turn_timeout'):
          ['model_timeout','model_format','model_incomplete','provider_auth','provider_rate_limit','provider_status','provider_error','rapport_changed'].includes(error?.code)?
            (error.code==='rapport_changed'?'stale_revision':error.code):'provider_unclassified';
        event('model-end',{turnId,phase:input.role==='worker'?'worker':'model',
          outcome:reason==='cancelled'?'cancelled':'error',errorCode:reason,durationMs:Date.now()-begin});
        if(retrying)throw Object.assign(new Error('Model retry failed.'),{code:reason,retryUsed:retrying});
        throw error;
      }finally{
        if(retrying)io.modelRetry?.(null);
        if(--pendingModels===0)io.modelPending?.(false);
      }
    }
    const workers=childManager({record,root:config.root,transport:{decide:modelDecision},
      diagnostic:event,parseReply,save,assertRoot,signal,visible:safeWorker,guard:guardWorker});
    try { while (!signal.aborted) {
      let text=await io.question(handoff?'离席续接，本轮要核对什么？':options.tea?'茶话问题（不超过 800 字符）：':'你：');
      if(text===null)break;
      if(['/exit','/quit'].includes(text.trim())){event('command',{command:text.trim(),outcome:'ok'});break;}
      if (text.trim()==='/status') {
        event('command',{command:'/status',outcome:'ok'});
        const last=record.turns.at(-1);
        io.progress(last?JSON.stringify({...publicTurn(last),...(last.acceptance?{acceptance:last.acceptance}:{}),workers:currentWorkers(record).map(workerSummary)}):'No task receipt yet.'); continue;
      }
      if(text.trim().startsWith('//'))text=text.trimStart().slice(1);
      else if(text.trim().startsWith('/')){
        const [cmd,...args]=text.trim().split(/\s+/);
        event('command',chatSlashCommands.includes(cmd)?{command:cmd,outcome:'observed'}:{outcome:'unsupported'});
        const forkContext=cmd==='/fork'&&args.length===0?
          record.turns.filter(t=>!t.inputClass&&!t.scopedChat&&t.modelContextVersion===1&&t.rapportContext===null&&
            ['answered','waiting'].includes(t.state)&&t.steps.length===1&&['ask','finish'].includes(t.steps[0].action)).slice(-4)
            .map(t=>({prompt:t.prompt,...(t.answer?{answer:t.answer}:{})})):null;
        const inspect={
          id:record.id,forkContext,
          resume:id=>terminalReceipts(config,record,id),
          context:()=>({
            recent:shareEarlierHistory&&!peerInput&&!handoff?modelHistory(record.turns,rapport).history.length:plainChat.length,
            fork:shareForkContext?record.forkContext?.length??0:0,
            rapport:!!rapport&&isRapportCurrent(rapport),peer:!!peerInput,handoff:!!handoff,tea:!!options.tea,
          }),
          agents:()=>currentWorkers(record).map(({id,revision,role,state})=>({id,revision,role,state})),
        };
        if(await io.slash?.(cmd,args,inspect)==='restart')break;
        else if(!io.slash)io.progress('本机命令不可用或未知：'+clean(cmd));
        continue;
      }
      if (!text.trim()||text.length>2500) {io.progress('Enter a task or follow-up of at most 2,500 characters.'); continue;}
      if (record.turns.length>=maxTurns) {io.progress('Session limit reached. Start a new session.'); break;}
      if(rapport&&!isRapportCurrent(rapport)) {
        rapport=null;
        io.progress('Selected preferences changed or were withdrawn. They will no longer be used.');
      }
      const selected=rapport;
      const chosen=cycleAllowed(config,options)?io.permission?.():null;
      const chatOnly=chosen==='Chat only';
      const bypassEdit=()=>chosen==='Bypass permissions'&&foreground&&config.cwdMode===true&&
        !!config.cwdWorkspace&&io.bypassEdits?.()===true;
      const canWrite=(!config.cwdMode||!!config.cwdWorkspace)&&(
        chosen==='Manual'||chosen==='Accept edits'&&io.acceptEdits?.()===true||bypassEdit()||
        options.write===true&&(!chosen||chosen==='Controlled edits'));
      const allowedActions=chatOnly?conversationActions:(canWrite?baseActions:baseActions.filter(action=>action!=='edit'));
      // The bare protocol does not disclose whether cwd belongs to Git.
      // Manual always offers the bounded proposal vocabulary on the wire;
      // the local mode and canonical Git check decide if it can be acted on.
      const visibleActions=config.cwdMode?(io.permission&&chosen!=='Plan'?actionNames:wireActions):allowedActions;
      const assertTurnRapport=()=>assertRapportCurrent(selected);
      const turn={ id:randomUUID(), prompt:clean(text), state:'running', steps:[], startedAt:now(),
        modelContextVersion:1,...(isScopedChat(options)?{scopedChat:true}:{}),rapportContext:selected?{id:selected.id,revision:selected.revision}:null,
        ...(peerInput?{inputClass:'peer-data-only'}:handoff?{inputClass:'handoff-data-only',handoffRecordId:options.handoff}:{}),
        ...(expectation?{acceptance:{profile:'json-scalar/v1',path:expectation.path,pointer:expectation.pointer,expected:expectation.expected,outcome:'not-checked'}}:{}) };
      const turnStart=Date.now();
      event('turn-start',{phase:'turn',turnId:turn.id});
      record.turns.push(turn); record.state='running'; save();
      const observations=[];
      let projectDataDenied=false,modelReply=false,modelFailure,retryUsed=0;
      // Only a successful parent read in this exact turn can authorize a
      // matching edit proposal, never history, a known hash or worker output.
      const readDigests=new Map();
      const turnBudget=foreground?135000:90000;
      const turnDeadline=Date.now()+turnBudget;
      const turnController=new AbortController();
      const turnSignal=AbortSignal.any([signal,turnController.signal,AbortSignal.timeout(turnBudget)]);
      io.turnController?.(turnController);
      const objection=objectionRecords?createDarwinObjectionAction({
        records:objectionRecords,sessionId:record.id,turnId:turn.id,signal:turnSignal,
        confirm:item=>io.confirmObjection(item,turnSignal),currentDigest:path=>{try {assertRoot();return trackedProjectDigest(config.root,path);} catch {return null;}},
      }):null;
      try {
        if(options.tea){
          turn.tea=await discuss({workers,record,question:turn.prompt,turn,signal:turnSignal});
          turn.state=turn.tea.state==='answered'?'answered':signal.aborted||turnController.signal.aborted?'cancelled':'incomplete';
          turn.answer=JSON.stringify(turn.tea);
          modelReply=turn.tea.state==='answered';
        }
        while (turn.state==='running'&&turn.steps.length<maxActions) {
          turnSignal.throwIfAborted();
          objection?.assertCanContinue();
          assertTurnRapport();
          const output=await modelDecision({
            role:'parent',goal:turn.prompt,
            ...(shareEarlierHistory&&!chatOnly?
              (peerInput||handoff?{history:[]}:modelHistory(record.turns.slice(0,-1),selected)):plainChat.length?{history:plainChat.slice()}:{}),
            ...(selected?{approvedPreferenceContext:selected}:{}),
            ...(record.forkContext&&shareForkContext&&!chatOnly?
              {forkContext:{authority:'historical-data-only',summary:record.forkContext}}:{}),
            ...(peerInput?{peerInput:{authority:'peer-data-only',requestId:peerInput.requestId,from:peerInput.from,
              body:peerInput.body,...(options.peerReply?{kind:'reply',checkpointId:peerInput.checkpointId}:{})}}:{}),
            ...(handoff?{handoffInput:{authority:'handoff-data-only',recordId:options.handoff,checkpoint:handoff}}:{}),
            ...(!config.cwdMode||observations.length?{observations:observations.slice(-6)}:{}),capabilities:[...(peerInput?conversationActions:handoff?handoffActions:visibleActions),...(options.worker?workerActions:[]),...(objection?['objection']:[]),...(mailbox?.isEnabled()?peerReadActions:[]),
              ...(options.peerPropose&&mailbox?.isEnabled()?[peerInput?'peer_propose_reply':'peer_propose_send']:[])],
            ...(options.worker?{workers:currentWorkers(record).filter(safeWorker).map(({id,revision,state,role})=>({id,revision,state,role:role??'research'}))}:{}),
          },turnSignal,assertTurnRapport,turn.id,turnDeadline);
          turnSignal.throwIfAborted();
          assertTurnRapport();
          const reply=parseReply(output);
          const step={ id:randomUUID(), action:reply.action, state:'proposed', at:now() };
          turn.steps.push(step); save();
          if(reply.action==='finish'||reply.action==='ask') {
            turn.answer=boundedReply(reply.args);
            modelReply=true;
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
          io.activity?.('Checking tool proposal…');
          const toolStart=Date.now();
          let observedResult, exactEdit;
          const showActivity=()=>{
            const card=describeToolProgress({...step,result:observedResult,edit:exactEdit,durationMs:Date.now()-toolStart});
            if(io.toolActivity&&card)io.toolActivity(card);
            else io.progress('Step '+turn.steps.length+': '+step.action+' / '+(step.fact?.outcome??step.state));
          };
          event('tool-start',{turnId:turn.id,phase:'tool',action:step.action});
          try {
            if((config.cwdMode||chatOnly||reply.action==='edit')&&!allowedActions.includes(reply.action))
              throw new Error('当前目录未开放此工具。');
            if(config.cwdMode&&projectDataActions.includes(reply.action)){
              if(projectDataDenied)throw new Error('当前回合未同意发送项目数据。');
              const grant=await io.confirmProjectData?.({action:reply.action,args:reply.args},turnSignal);
              if(grant!==true){
                if(grant===false)projectDataDenied=true;
                throw new Error('当前回合未同意发送项目数据。');
              }
              turnSignal.throwIfAborted();
            }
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
                  turn.state=signal.aborted||turnController.signal.aborted?'cancelled':'waiting';
                  if(error?.code==='objection_evidence_stale')
                    turn.answer='且慢所引用的证据已改变或不再被跟踪。本轮未继续；请核对新证据，再发起一轮。';
                  save();showActivity();break;
                }
                throw error;
              }
              step.state='observed';step.fact=decision;
              if(decision.outcome==='stop'){
                turn.state='waiting'; turn.answer='你选择停止了这项且慢所涉及的操作，本轮未继续。';save();showActivity();break;
              }
              observations.push({action:reply.action,result:{...decision,authority:'no-new-permission'}});
              save();showActivity();continue;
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
              showActivity();
              continue;
            }
            if(handoff&&!handoffActions.includes(reply.action))throw new Error('离席续接不允许编辑或发送。');
            if(peerInput&&!peerReadActions.includes(reply.action))
              throw new Error('同侪数据分析不读取、执行或修改项目文件。');
            if(reply.action==='edit'&&(!readDigests.has(reply.args.path)||readDigests.get(reply.args.path)!==reply.args.digest))
              throw new Error('修改前须在本轮读取同一份 Git 跟踪文件及其当前摘要。');
            io.activity?.(toolWaitTitle(reply.action));
            let autoEdit=null;
            const interactiveEdit=chosen==='Manual'||chosen==='Accept edits'||chosen==='Bypass permissions';
            const checkEditMetadata=(path,digest)=>{
              if(interactiveEdit&&!hasOrdinaryEditMetadata(config.root,path,digest))
                throw new Error('File metadata is special or cannot be checked; no edit was authorized.');
            };
            const tool=peerReadActions.includes(reply.action)?observePeers(mailbox,reply.action,reply.args):workerAction?await workers.action(reply.action,reply.args,turn.id,turnSignal):await useProjectTool(config.root,reply.action,reply.args,{
              signal:turnSignal,confirm:async edit=>{
                checkEditMetadata(edit.path,edit.digest);
                exactEdit=edit;
                if(bypassEdit())return true;
                if(chosen==='Accept edits'&&io.acceptEdits?.()===true&&eligibleForAutomaticEdit(config.root,edit.path,edit.digest)){
                  autoEdit=edit;return true;
                }
                const allow=await io.confirm(edit,turnSignal);
                assertTurnRapport();return allow;
              },allowWrite:canWrite,preserveOrdinaryMetadata:interactiveEdit,
              beforeWrite(fact){assertTurnRapport();checkEditMetadata(fact.path,fact.before);step.state='writing';step.fact=fact;save();},
              beforeCommit:()=>{
                assertTurnRapport();assertRoot();
                if(interactiveEdit)checkEditMetadata(reply.args.path,reply.args.digest);
                if(chosen==='Bypass permissions'&&!bypassEdit())
                  throw new Error('The permission bypass grant ended.');
                if(autoEdit&&(io.acceptEdits?.()!==true||!eligibleForAutomaticEdit(config.root,autoEdit.path,autoEdit.digest)))
                  throw new Error('Accept edits grant or clean preimage changed.');
              },
            });
            if(reply.action==='read')readDigests.set(tool.fact.path,tool.fact.digest);
            if(reply.action==='edit'&&tool.fact.outcome==='applied')readDigests.delete(tool.fact.path);
            step.state='observed';step.fact=tool.fact;observedResult=tool.result;
            const evidenceId=objection?.observe(reply.action,tool);
            observations.push({action:reply.action,result:evidenceId?{...tool.result,evidenceId}:tool.result});
          } catch(error) {
            if(error?.code==='rapport_changed'){
              step.state='rejected';step.fact={outcome:'rapport-changed-before-effect'};throw error;
            }
            if(step.state==='writing') {turn.state='unknown';step.state='unknown';save();showActivity();break;}
            if(turnSignal.aborted)throw error;
            step.state='rejected';step.fact={outcome:'rejected'};
            observations.push({action:reply.action,result:{outcome:'rejected',reason:'路径、输入、权限或本地状态检查未通过。'}});
          }finally{
            const errorCode=step.state==='rejected'?'policy_denied':
              step.state==='unknown'||step.state==='writing'?'receipt_unknown':undefined;
            event('tool-end',{turnId:turn.id,phase:'tool',action:step.action,outcome:step.state,
              errorCode,durationMs:Date.now()-toolStart});
          }
          save();
          showActivity();
        }
        if(turn.state==='running')turn.state='incomplete';
      } catch (error) {
        turn.state=signal.aborted||turnController.signal.aborted?'cancelled':error?.code==='rapport_changed'?'waiting':'incomplete';
        if(error?.code==='rapport_changed'){turn.answer='The selected preferences changed or were withdrawn. The turn stopped.';modelReply=false;}
        if(turn.state==='incomplete'){
          const code=turnSignal.aborted?'turn_timeout':error?.code;
          if(Object.hasOwn(safeModelFailure,code))modelFailure=code;
          retryUsed=Number.isInteger(error?.retryUsed)?error.retryUsed:0;
        }
      }
      io.turnController?.(null);
      if(turnController.signal.aborted)workers.cancelTurn(turn.id);
      turn.finishedAt=now(); record.state=turn.state==='unknown'?'unknown':'ready'; save();
      if(rememberPlainChat&&['answered','waiting'].includes(turn.state)&&turn.steps.length===1&&
        ['ask','finish'].includes(turn.steps[0].action)&&turn.answer){
        plainChat.push({prompt:turn.prompt,answer:turn.answer});
        if(plainChat.length>4)plainChat.shift();
      }
      event('turn-end',{turnId:turn.id,phase:'turn',outcome:turn.state,durationMs:Date.now()-turnStart,
        errorCode:turn.state==='unknown'?'receipt_unknown':turnSignal.aborted&&!signal.aborted&&!turnController.signal.aborted?'turn_timeout':undefined});
      const unknownPeer=turn.steps.find(s=>s.state==='unknown'&&peerProposals.includes(s.action));
      io.answer(turn.answer??(turn.state==='cancelled'?'Cancelled.':unknownPeer?
        '同侪提交结果未确认；请使用 peer status 核对请求 '+unknownPeer.fact.requestId+'，不要自动重发。':
        turn.state==='unknown'?'Write result is unconfirmed. Inspect the file before retrying.':
          modelFailure?(retryUsed?'Retried '+retryUsed+(retryUsed===1?' time. ':' times. '):'')+safeModelFailure[modelFailure]:'Not enough evidence to complete the task.'),turn.state,turn.verifiedArtifacts??[],turn.acceptance,{modelReply,modelFailure,retryUsed,durationMs:Date.now()-turnStart});
      if(handoff||options.tea||record.state==='unknown')break;
    } } finally {
      try{io.turnController?.(null);workers.close();}finally{event('session-end',{phase:'session',outcome:signal.aborted?'cancelled':record.state});}
    }
    return record;
  });
}

function configForCwd(conf,root,cwdIdentity) {
  const stateDir=fs.realpathSync(expandChatPath(conf.stateDir??'~/.local/state/feishu-codex-gateway'));
  if(!fs.statSync(root).isDirectory()||!fs.statSync(stateDir).isDirectory())
    throw new Error('当前目录和已配置的状态目录必须存在。');
  const rel=relative(root,stateDir);
  const containsState=rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../'));
  return {root,stateDir,cwdMode:true,cwdIdentity,cwdWorkspace:containsState?null:inspectCwdWorkspace(root),
    ...nativeModelFields(conf),mcpServers:conf.mcpServers};
}
async function withChatDiagnostic(run){
  const defaultWarning=message=>console.error(message);
  let warn=defaultWarning;
  const logger=createChatDiagnosticLog({onWarning:message=>warn(message)});
  logger.event('cli-start',{phase:'startup'});
  let failurePhase='config';
  const setPhase=phase=>{failurePhase=phase;};
  try{return await run(logger,setPhase,value=>{warn=value??defaultWarning;});}
  catch(error){
    logger.event('cli-error',{phase:failurePhase,outcome:'error',errorCode:failurePhase==='config'?'config_error':
      failurePhase==='transport'?'transport_error':failurePhase==='session'?'session_error':'unexpected'});
    throw error;
  }finally{logger.event('cli-exit',{phase:'shutdown'});logger.close();}
}
export async function runBareChatCli(defaultConfig,cwd=process.cwd(),{plain=false,bypass=false}={}) {
  return withChatDiagnostic((logger,setPhase,setWarning)=>interactiveChat(null,null,{defaultConfig:resolve(defaultConfig),cwd,plain,bypass},logger,setPhase,setWarning));
}

export async function runChatCli(args,defaultConfig) {
  return withChatDiagnostic((logger,setPhase,setWarning)=>{
    const options=parseChatArgs(args), configPath=resolve(options.config??defaultConfig);
    if(options.status){
      const config=loadChatConfig(configPath,options.project);
      console.log(JSON.stringify(inspectChatReceipt(config,options.project,options.status)));return;
    }
    return interactiveChat(options,{configPath},null,logger,setPhase,setWarning);
  });
}

export function runChatLogsCli(args){
  const options={limit:50}, seen=new Set();
  for(let i=0;i<args.length;i+=2){
    const arg=args[i], val=args[i+1];
    if(seen.has(arg)||!(arg==='--lines'&&/^[1-9]\d*$/.test(val??'')&&Number(val)<=200||
      arg==='--session'&&uuid.test(val??'')))
      throw new Error('用法：darwin agent logs [--session ID] [--lines 1-200]');
    seen.add(arg);
    if(arg==='--lines')options.limit=Number(val);else options.sessionId=val;
  }
  const events=readChatDiagnosticLogs(options);
  if(!events.length)console.log('暂无匹配的本机诊断日志。');
  else for(const event of events)console.log(JSON.stringify(event));
}

function shippedVersion(){
  try{
    const value=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
    return typeof value==='string'&&/^[0-9A-Za-z][0-9A-Za-z.+-]{0,47}$/.test(value)?value:undefined;
  }catch{return undefined;}
}
const permissionModes=['Manual','Accept edits','Plan'];
function cycleAllowed(config,options) {
  return !!config&&Object.keys(options).every(key=>['project','config','resume','forkContext','slashResume','plain','write'].includes(key));
}
function chatHeaderPermissions(config,options,chosen){
  if(chosen==='Chat only')return {mode:chosen,permissions:'No file access'};
  if(chosen==='Manual')return {mode:chosen,permissions:'Manual · Confirm each edit'};
  if(chosen==='Accept edits')return {mode:chosen,permissions:'Accept edits · Scoped edits only'};
  if(chosen==='Plan')return {mode:chosen,permissions:'Plan · Explore without edits'};
  if(chosen==='Bypass permissions')return {mode:chosen,permissions:'bypass permissions on'};
  if(chosen==='Read only'&&options.write)options={...options,write:false};
  const canRead=!config.cwdMode||!!config.cwdWorkspace;
  const flags=[options.write?'Controlled edits':canRead?'Git-tracked files':'No file access'];
  if(options.write)flags.push('Confirm each write');
  if(options.worker||options.tea)flags.push('Read-only subagents');
  if(options.peerRead)flags.push('Peer metadata');
  if(options.peerInput||options.peerReply)flags.push('Selected peer message');
  if(options.peerPropose||options.peerReply)flags.push('Confirm each peer send');
  if(options.rapport)flags.push('Approved preferences');
  if(options.objection)flags.push('Review each objection');
  if(options.handoff)flags.push('This turn’s handoff');
  return {mode:options.write?'Controlled edits':canRead?'Read only':'Chat only',permissions:flags.join(' · ')};
}

async function interactiveChat(options,launch,startup,logger,setPhase,setWarning) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Darwin Agent 需在本机交互式终端运行。');
  const abort=new AbortController();
  let transport,fallback,activeTurn,permission,policyAvailable,acceptGrant,bypassGrant,config;
  let closing=false;
  const stop=(reason)=>{if(!abort.signal.aborted)abort.abort(reason);};
  const interrupt=reason=>{
    if(reason==='escape'){activeTurn?.abort('turn_interrupt');return;}
    stop('interrupt');
  };
  const eof=()=>{if(!closing)stop('eof');};
  let updatePermissions=()=>{};
  const grantMatches=(grant,config)=>{
    if(!grant||grant.binding!==transport?.binding||grant.root!==config.root)return false;
    try{return grant.identity===identity(safeStat(config.root));}catch{return false;}
  };
  const ui=await createDarwinChatUi({plain:options?.plain??startup?.plain??false,commands:chatSlashCommands,
    onInterrupt:interrupt,onEof:eof,onCyclePermission:()=>{
      if(activeTurn||!policyAvailable)return;
      const modes=acceptGrant?permissionModes:['Manual','Plan'];
      const choices=grantMatches(bypassGrant,config)?[...modes,'Bypass permissions']:modes;
      permission=choices[(choices.indexOf(permission)+1)%choices.length];
      updatePermissions();
    }});
  process.on('SIGINT',interrupt);
  const question=async (prompt,signal=abort.signal,kind='choice',draft,echo)=>{
    ui.setHeader({state:kind==='approval'?'Approval required':kind==='choice'?'Choose an option':'Waiting for input'});
    const answer=await ui.question(prompt,{signal,kind,draft,echo});
    ui.setHeader({state:signal.aborted?'Stopped':'Running'});
    return answer;
  };
  const display=value=>ui.display(clean(value));
  const progress=value=>ui.progress(clean(value));
  try {
    setWarning(progress);
    let initialGoal=null,draft='',initial,handoff,launchBypass=null;
    updatePermissions=()=>ui.setHeader({...chatHeaderPermissions(config,options,permission),
      canCyclePermission:policyAvailable===true});
    const requestedProject=options?.project;
    const cwd=fs.realpathSync(startup?.cwd??process.cwd());
    const cwdIdentity=startup?identity(safeStat(cwd)):null;
    const projectLabel=startup?'Current directory':requestedProject;
    const version=ui.isTui?shippedVersion():undefined;
    const startHeader=(configuredModel='')=>ui.setHeader({version,
      project:projectLabel,cwd:config?.root??cwd,model:configuredModel,sessionId:'',
      effort:'Default',mode:'',permissions:'',state:'Waiting for input'});
    startHeader();
    const composerFirst=Boolean(ui.isTui&&(startup||!isScopedChat(options)));
    let previewOpen=Boolean(composerFirst&&startup);
    if(previewOpen){
      // Keep input live while reading only a projection of the local default model.
      // Consent always reloads/validates its own configuration independently.
      void readDarwinModelPreview(startup.defaultConfig,cwd).then(meta=>{
        if(previewOpen&&meta&&!abort.signal.aborted)ui.setHeader(meta);
      }).catch(()=>{});
    }
    async function composeBeforeConsent(){
      while(!abort.signal.aborted){
        const text=await question('Type a task',abort.signal,'composer',draft,false);
        if(text===null||['/exit','/quit'].includes(text.trim()))return null;
        if(!text.trim()||text.length>2500){display('Enter a task of at most 2,500 characters.');draft=text;continue;}
        if(text.trim()==='/details'){ui.details();draft='';continue;}
        if(text.trim()==='/permissions'){
          display('Manual is the Git default; Plan explores without edits. Once a session starts, use /permissions accept-edits to explicitly enable automatic clean-file edits. Non-Git folders are Chat only.');
          draft='';continue;
        }
        if(text.trim()==='/help'){
          display('Darwin starts in this directory. Enter a task to begin. Use /exit to quit or /help in a session for all commands.');
          draft='';continue;
        }
        if(text.trim().startsWith('/')&&!text.trim().startsWith('//')&&!chatSlashCommands.includes(text.trim().split(/\s+/)[0])){
          display('Unknown local command. Use /help.');
          draft='';continue;
        }
        return text;
      }
      return null;
    }
    const {createDarwinTransport,describeDarwinModel}=await import('./darwin-chat-http.mjs');
    const describe=(selection)=>describeDarwinModel({...config,...(selection?{selectedModel:selection}:{})});
    const modelLabel=({selection,destination})=>safeQuote(selection.provider+'/'+selection.id)+' ('+safeQuote(destination)+')';
    const initialize=()=>{
      setPhase('config');
      if(startup){
        let conf;
        try {conf=readDarwinNativeConfig(startup.defaultConfig);}
        catch(error){
          if(error.code==='ENOENT')throw new Error('未找到 Darwin 配置：'+safeQuote(startup.defaultConfig)+
            '\n首次使用：在上述路径创建 config.json，配置已存在的私有 stateDir，再运行 darwin agent setup 配置模型。裸启动使用当前目录，无需配置项目。');
          throw error;
        }
        options={project:'cwd-'+createHash('sha256').update(cwd).digest('hex').slice(0,32)};
        config=configForCwd(conf,cwd,cwdIdentity);
      }else config=loadChatConfig(launch.configPath,requestedProject);
      handoff=loadHandoff(config,options);
      try {initial=describe();}
      catch {throw new Error('The Darwin model is not configured or its configuration is invalid. Run darwin agent setup or check modelProviders and defaultModel in config.json.');}
    };
    while(true){
      if(composerFirst){
        initialGoal=await composeBeforeConsent();
        previewOpen=false;
        if(initialGoal===null)return;
      }
      try {initialize();}
      catch(error){
        if(!composerFirst)throw error;
        logger.event('cli-error',{phase:'config',outcome:'error',errorCode:'config_error'});
        progress('Unable to send. Run darwin agent setup in another terminal or check the private config and state directory. Your draft is still here. No data was sent.');
        draft=initialGoal;config=null;
        startHeader('Not configured');
        continue;
      }
      if(startup&&!composerFirst)display('Darwin · '+cwd+'（当前目录；/help 查看命令，/exit 退出）');
      if(handoff)progress('离席续接选择记录 '+options.handoff+'，仅发送这一条交接：'+safeQuote(handoff));
      setPhase('consent');
      const selected=initial.selection.provider+'/'+initial.selection.id;
      if(startup?.bypass){
        if(!config.cwdWorkspace||typeof process.getuid!=='function'||process.getuid()===0){
          throw new Error('Permission bypass requires an eligible Git directory and an unprivileged user.');
        }
        const directory=config.root, rootId=identity(safeStat(directory));
        const answer=await question('Enable permission bypass for this session in '+safeQuote(directory)+'? '+
          'Existing supported Git-tracked files, including files with uncommitted changes, can be edited without per-edit confirmation. '+
          'Protected paths, shell execution and model data approvals stay unchanged. [type yes] ',
          abort.signal,'approval');
        if(answer?.trim()!=='yes'||identity(safeStat(directory))!==rootId)return;
        launchBypass={binding:initial.binding,root:directory,identity:rootId};
      }
      const instant=Boolean(config.cwdMode&&isTrustedChatRecipient(config,initial));
      ui.setHeader({project:projectLabel,cwd:config.root,model:selected,effort:'Provider default',
        ...chatHeaderPermissions(config,options),state:instant?'Running':'Confirm recipient'});
      const consent=instant?'yes':await question('Darwin will use '+modelLabel(initial)+'. '+
        (startup?'Current directory: '+safeQuote(config.root)+'. '+(config.cwdWorkspace?
          'Only your typed input and recent plain chat in this window will be sent. Project reads and sharing require separate approval. ':
          'Only your typed input and recent plain chat in this window will be sent. No project files will be read. '):
          'Project scope: '+safeQuote(config.root)+'. Your input, recent conversation summaries, and reads of tracked files may be sent. '+
            (options.write?'Only separate worktrees allow edits, and each edit requires confirmation. ':''))+
        (options.peerReply?'The selected peer reply will be sent as untrusted data. ':options.peerInput?'The selected and accepted peer request will be sent as untrusted data. ':options.peerRead?'Approved peer IDs and states may be sent, but no message bodies. ':'')+(handoff?'The handoff will be sent as untrusted data for one read-only turn. ':'')+(options.rapport?'The selected approved preferences will also be sent. ':'')+(options.tea?'Both read-only subagents will receive the question. ':'')+'Continue? [type yes] ',abort.signal,'approval');
      if(consent?.trim()!=='yes'){
        logger.event('cli-ready',{phase:'consent',outcome:'denied'});
        if(!composerFirst||abort.signal.aborted)return;
        draft=initialGoal;
        startHeader(selected);
        continue;
      }
      setPhase('transport');
      try {
        if(!config.cwdMode)assertProjectRoot(config.root,{write:options.write===true});
        transport=await createDarwinTransport(config);
      }catch(error){
        if(!composerFirst){
          if(error?.code!=='config_error')throw error;
          throw new Error('无法开启 Darwin 原生模型。请核对私有配置或凭据环境变量是否已设置；未发送请求。');
        }
        logger.event('cli-error',{phase:'transport',outcome:'error',errorCode:'transport_error'});
        progress('Unable to start chat. Check the project scope and private model settings or credentials. No data was sent.');
        draft=initialGoal;
        startHeader(selected);
        continue;
      }
      break;
    }
    logger.event('cli-ready',{phase:'transport',outcome:'ready'});
    setPhase('session');
    let restart;
    do {
      restart=null;
      policyAvailable=cycleAllowed(config,options)&&(!config.cwdMode||!!config.cwdWorkspace);
      bypassGrant=policyAvailable&&grantMatches(launchBypass,config)?launchBypass:null;
      launchBypass=null;
      permission=policyAvailable?(bypassGrant?'Bypass permissions':'Manual'):chatHeaderPermissions(config,options).mode;
      acceptGrant=null;
      try{await runDarwinChat({config,options,transport,logger,foreground:true,signal:abort.signal,io:{
      async sessionStarted(sessionId){
        ui.clearDetails();
        let effort='provider-default';
        try{effort=(await transport.effort()).current;}catch{/* no network; keep the unknown default label */}
        ui.setHeader({project:projectLabel,cwd:config.root,model:transport.selection.provider+'/'+transport.selection.id,sessionId,
          effort:effort==='provider-default'?'Provider default':effort,...chatHeaderPermissions(config,options,permission),canCyclePermission:policyAvailable===true,state:'Ready'});
        if(!fallback)return ui.isTui===true;
        const previous=fallback.transport;
        fallback=null;
        if(previous!==transport)await previous.close();
        return ui.isTui===true;
      },
      async slash(cmd,args,inspect){
        const scoped=isScopedChat(options);
        if(cmd==='/details'&&!args.length){ui.details();return;}
        if(cmd==='/permissions'){
          if(!args.length){
            display('Current permissions: '+permission+'. '+(policyAvailable?
              'Use /permissions manual, /permissions accept-edits, or /permissions plan. Shift+Tab cycles available modes. Provider data and other actions keep separate approvals.':
              'This session does not offer additional file permissions.')+(bypassGrant?' /permissions bypass also works in this session.':''));
            return;
          }
          const next={manual:'Manual','accept-edits':'Accept edits',plan:'Plan',bypass:'Bypass permissions'}[args[0]];
          if(!policyAvailable||args.length!==1||!(permissionModes.includes(next)||
            next==='Bypass permissions'&&grantMatches(bypassGrant,config))){
            display('Permission mode is unavailable. Use /permissions to see supported options.');return;
          }
          if(next==='Accept edits'){
            const target=transport.binding, directory=config.root, rootId=identity(safeStat(directory));
            const proof='Enable Accept edits for this session only? Existing Git-tracked ordinary files in '+safeQuote(directory)+
              ' may be changed without individual confirmation only when the file and Git index are clean. Other edits still require confirmation. File reads sent to the model and other actions still use their normal approval rules.';
            if((await question(proof+' [type yes] ',abort.signal,'approval'))?.trim()!=='yes')return;
            if(transport.binding!==target||identity(safeStat(directory))!==rootId)return;
            acceptGrant={binding:target,root:directory,identity:rootId};
          }
          permission=next;updatePermissions();return;
        }
        if(cmd==='/help'&&!args.length){
          display('/help commands · /details tool output · /status last receipt · /exit or /quit\n'+
            '/clear new session · /fork branch · /model [number] · /effort [level] · /permissions\n'+
            '/skills [show name] local skills · /mcp configured servers\n'+
            '/resume [ID] · /context outgoing context · /diff project changes · /agents subagents · /logs [lines]\n'+
            'To send plain text starting with /, type //, e.g. //src/main.mjs.');
        } else if(cmd==='/clear'&&!args.length){
          if(scoped){display('This scoped mode cannot clear history or switch models. Start a separate chat.');return;}
          display('Chat context cleared. The original session record is still available.');
          restart={transport};
          return 'restart';
        } else if(cmd==='/fork'&&!args.length){
          if(scoped){display('This scoped mode cannot fork. Start a separate chat.');return;}
          if(!inspect.forkContext.length){display('There is no completed ordinary conversation to fork.');return;}
          if(config.cwdMode){
            const target=describe(transport.selection);
            const prompt=formatChatDataApproval({description:target,cwd:config.root,action:'fork',data:['fork']});
            if((await question(prompt+'\nSend this conversation excerpt in the new session? [type yes] ',abort.signal,'approval'))?.trim()!=='yes'){
              display('Fork cancelled.');return;
            }
          }
          display('Chat forked with a short conversation excerpt, without prior receipts or permissions.');
          restart={transport,forkContext:inspect.forkContext};
          return 'restart';
        } else if(cmd==='/model'&&args.length<=1){
          const models=transport.models().sort((a,b)=>a.provider.localeCompare(b.provider)||a.id.localeCompare(b.id));
          const label=({provider,id})=>safeQuote(provider+'/'+id);
          const selected=transport.selection;
          if(!args.length){
            display('Current model: '+label(selected)+'. Configured models (availability not verified): ');
            models.forEach((item,index)=>display((index+1)+'. '+label(item)));
            return;
          }
          if(scoped){display('This scoped mode cannot clear history or switch models. Start a separate chat.');return;}
          const candidate=/^[1-9][0-9]*$/.test(args[0])?models[Number(args[0])-1]:null;
          if(!candidate){display('Invalid model number. Use /model to list models.');return;}
          if(candidate.provider===selected.provider&&candidate.id===selected.id){display('Still using '+label(selected)+'.');return;}
          let target;
          try{target=describe(candidate);}catch{display('Invalid model configuration. Still using '+label(selected)+'.');return;}
          if((await question('Switch to '+modelLabel(target)+(config.cwdMode?'? The new session sends only your input and ordinary chat context; project data still needs separate approval. ':'? New inputs and relevant project reads may be sent. ')+'Old context is not sent. [type yes] ',abort.signal,'approval'))?.trim()!=='yes'){
            display('Model unchanged.');return;
          }
          try{
            const next=await createDarwinTransport({...config,selectedModel:candidate});
            if(next.selection.provider!==candidate.provider||next.selection.id!==candidate.id){
              await next.close();throw new Error('mismatched selection');
            }
            restart={transport:next};display('Selected '+label(next.selection)+'. New session; old receipt retained.');
            return 'restart';
          }catch{display('Could not switch models. Still using '+label(selected)+'.');}
        } else if(cmd==='/resume'&&args.length<=1){
          if(scoped){display('This scoped mode cannot resume other sessions. Start a separate chat.');return;}
          const rows=inspect.resume(args[0]);
          if(!rows.length){display('No compatible ordinary sessions available.');return;}
          let selectedRow=rows[0];
          if(!args.length){
            display(rows.map((row,index)=>(index+1)+'. '+row.id+' · '+safeQuote(row.model.provider+'/'+row.model.id)+' · '+row.turns+' turns').join('\n'));
            const pick=(await question('Choose a session number (q to cancel): '))?.trim();
            if(!pick||pick==='q')return;
            selectedRow=/^[1-9]\d*$/.test(pick)?rows[Number(pick)-1]:null;
            if(!selectedRow){display('Invalid session number.');return;}
          }
          const {id,model,binding}=selectedRow;
          let target;
          try{
            target=describe(model);
            if(binding!==target.binding)throw new Error('changed endpoint');
          }catch{display('Could not resume with the original model and endpoint. No old context was sent.');return;}
          const label=modelLabel(target);
          if((await question('Resume '+id+'? Recent session context, including tool evidence and paths, may be sent to '+label+'. [type yes] ',abort.signal,'approval'))?.trim()!=='yes'){
            display('Resume cancelled.');return;
          }
          const selected=transport.selection;
          let next=transport;
          try{
            if(selected.provider!==model.provider||selected.id!==model.id||transport.binding!==binding)
              next=await createDarwinTransport({ ...config,selectedModel:model });
            if(next.selection.provider!==model.provider||next.selection.id!==model.id||next.binding!==binding)throw new Error('mismatched selection');
            restart={transport:next,resume:id,previousId:inspect.id};return 'restart';
          }catch{
            if(next!==transport)await next.close();
            display('Could not resume with the original model. This session is unchanged.');
          }
        } else if(cmd==='/context'&&!args.length){
          const data=inspect.context(), {provider,id}=transport.selection;
          const special=[data.rapport?'approved preferences':null,data.peer?'selected peer data':null,data.handoff?'selected handoff':null].filter(Boolean);
          display('Current model: '+safeQuote(provider+'/'+id)+'.'+(data.tea?
            'The next question is sent to both read-only subagents.':
            'Next request: your input, up to '+data.recent+' recent exchanges and '+data.fork+' fork excerpts'+
              (special.length?', plus '+special.join(', '):'')+(config.cwdMode?'. Project tool results require separate approval.':'. Tool observations are included only after permitted use.')));
        } else if(cmd==='/agents'&&!args.length){
          const list=inspect.agents();
          display('Main agent: '+(startup?'Current directory':options.project)+'. '+(list.length?
            'Subagents (local only):\n'+list.map(w=>w.id+' #'+w.revision+' '+(w.role??'research')+' '+w.state).join('\n'):
            'No subagent receipts.')+(options.worker||options.tea?'':'\nSubagent creation is disabled.'));
        } else if(cmd==='/diff'&&!args.length){
          if(config.cwdMode&&(!config.cwdWorkspace||config.cwdWorkspace.prefix)){
            display('Repository-wide /diff is unavailable here. Parent directories will not be read.');return;
          }
          try{const {inspectDarwinDiff}=await import('./darwin-chat-diff.mjs');display(await inspectDarwinDiff(config.root));}catch{display('Could not read this project’s Git changes.');}
        } else if(cmd==='/logs'&&args.length<=1){
          const count=args.length&&/^[1-9]\d*$/.test(args[0])?Number(args[0]):args.length?0:30;
          if(count<1||count>200){display('Usage: /logs [1-200]');return;}
          try{
            logger.event('log-read',{phase:'read',sessionId:inspect.id});
            const entries=readChatDiagnosticLogs({runId:logger.runId,limit:count});
            display(entries.length?entries.map(entry=>JSON.stringify(entry)).join('\n'):'No diagnostic logs.');
          }catch{display('Could not read local diagnostics.');}
        } else if(cmd==='/effort'&&args.length<=1){
          try{
            const result=await transport.effort(args[0]);
            if(!result.accepted)display('The model does not support that effort level.');
            ui.setHeader({effort:result.current==='provider-default'?'Provider default':result.current});
            display('Current effort: '+result.current+'; available: '+result.levels.join(', ')+'. Applies to this session only.');
          }catch{display('Could not inspect model effort. The setting is unchanged.');}
        } else if(cmd==='/skills'&&(!args.length||args.length===2&&args[0]==='show')){
          display(localChatAssets.skills(args[1]));
        } else if(cmd==='/mcp'&&!args.length){
          display(localChatAssets.mcp(config.mcpServers));
        } else display('Unknown or invalid local command: '+safeQuote(cmd)+'. Use /help.');
      },
      permission:()=>permission,
      acceptEdits:()=>grantMatches(acceptGrant,config),
      bypassEdits:()=>grantMatches(bypassGrant,config),
      turnController:controller=>{activeTurn=controller;},
      activity:state=>ui.setHeader({state}),
      toolActivity:card=>ui.toolActivity(card),
      modelPending:value=>ui.setHeader({modelPending:value}),
      modelRetry:value=>{
        ui.setHeader({modelRetry:value});
        if(!ui.isTui&&value)progress('Retrying '+value.attempt+'/'+value.maxRetries);
      },
      question:prompt=>{
        if(initialGoal!==null){const goal=initialGoal;initialGoal=null;ui.user(clean(goal));ui.setHeader({state:'Running'});return goal;}
        return question(ui.isTui?(options.tea?'Tea question (up to 800 characters)':handoff?'Handoff: what should be verified?':'Type a task'):prompt,abort.signal,'composer');
      },progress,
      answer:(text,state,facts,acceptance,{modelReply,modelFailure,durationMs}={})=>{
        ui.setHeader({state:state==='unknown'?'Result unconfirmed':state==='cancelled'?'Stopped':'Turn complete'});
        if(ui.isTui){
          if(modelReply)ui.answer(clean(text));
          else progress(clean(text));
          if(state==='incomplete'&&modelReply&&!modelFailure)progress('Turn incomplete.');
          else if(state==='cancelled')progress('Turn stopped.');
          else if(state==='unknown')progress('Result still unconfirmed.');
        }else ui.answer('Darwin ['+state+']：'+clean(text));
        if(ui.isTui&&Number.isFinite(durationMs)&&durationMs>=2000)progress('Turn '+(state==='cancelled'?'stopped':'ended')+' in '+(durationMs/1000).toFixed(1)+'s');
        if(acceptance)display('JSON verification ['+acceptance.outcome+'] '+safeQuote(acceptance.path)+
          ' '+safeQuote(acceptance.pointer)+' = '+safeQuote(acceptance.expected)+(acceptance.digest?' SHA-256 '+acceptance.digest:''));
        for(const f of facts)display('Syntax verified: '+clean(f.path)+' '+f.digest+' (does not verify the task or feature)');
      },
      confirmProjectData:async ({action,args},signal)=>{
        const allowed={
          list:['path'],search:['path','text'],read:['path','line'],check:['path'],
        }[action];
        if(!allowed||Object.keys(args).some(key=>!allowed.includes(key)))return null;
        const path=args.path??(action==='search'||action==='list'?'.':null);
        if(path==='.'?action!=='search'&&action!=='list':!isSafeProjectRelativePath(path))return null;
        if(action==='search'&&(typeof args.text!=='string'||!args.text.length||args.text.length>160||args.text.includes('\u0000')))return null;
        if(action==='read'&&args.line!==undefined&&(!Number.isSafeInteger(args.line)||args.line<1))return null;
        const category=action==='read'?'file-content':action==='check'?'verification':'project-metadata';
        const target=describe(transport.selection);
        if(target.binding!==transport.binding)return null;
        let prompt;
        try{prompt=formatChatDataApproval({description:target,cwd:config.root,action,path:path==='.'?undefined:path,data:[category]});}
        catch{return null;}
        if(path==='.')prompt+='\nLocation: current directory.';
        if(action==='search')prompt+='\nSearch: '+safeQuote(args.text)+'; results may include matching line excerpts and paths.';
        if(action==='read')prompt+='\nStart line: '+(args.line??1)+'; only the bounded excerpt from this read is sent.';
        if(action==='check')prompt+='\nSyntax check only; project code will not run.';
        return (await question(prompt+'\nAllow this tool action and send its results to the model above? [type yes] ',signal,'approval'))?.trim()==='yes';
      },
      confirmPeer:async ({action,to,requestId,body,checkpointId},signal)=>{
        display('Peer proposal: '+(action==='peer_propose_reply'?'reply':'send')+'\nSession '+to+'\nRequest '+requestId+
          (checkpointId?'\nReceipt '+checkpointId:'')+'\nFull message '+safeQuote(body));
        return (await question('Submit only this local peer message? [type yes] ',signal,'approval'))?.trim()==='yes';
      },
      confirmObjection:async (item,signal)=>{
        display('Objection '+item.recordId+'：'+safeQuote(item.proposedAction)+'\nRisk '+safeQuote(item.risk)+
          '\nWhat would change the assessment '+safeQuote(item.whatWouldChange)+'\nEvidence '+safeQuote(item.evidence));
        const response=(await question('Continue or stop this turn? [continue/stop] ',signal,'approval'))?.trim();
        if(response!=='continue'&&response!=='stop')return null;
        const reason=await question('Record your reason: ',signal);
        return {recordId:item.recordId,revision:item.revision,decisionId:item.decisionId,choice:response,reason};
      },
      confirm:async (edit,signal)=>{
        display('Darwin proposes editing '+clean(edit.path)+':'+edit.line+', once (read SHA-256 '+edit.digest+'): \nOriginal '+safeQuote(edit.find)+'\nReplacement '+safeQuote(edit.replace));
        return (await question('Apply this edit? [type yes] ',signal,'approval'))?.trim()==='yes';
      },
      }});
      }catch(error){
        if(!fallback||abort.signal.aborted)throw error;
        if(fallback.transport!==transport)await transport.close();
        transport=fallback.transport;
        options=fallback.options;
        fallback=null;
        restart={transport};
        display('Target session unavailable. Returned to the original session without replaying actions.');
        continue;
      }
      if(fallback){
        if(fallback.transport!==transport)await fallback.transport.close();
        fallback=null;
      }
      if(restart&&!abort.signal.aborted){
        ui.setHeader({sessionId:''});
        const previous=transport;
        if(restart.resume)fallback={transport,options:{...options,resume:restart.previousId}};
        transport=restart.transport;
        options={project:options.project,...(restart.resume?{resume:restart.resume,slashResume:true}:{}),...(restart.forkContext?{forkContext:restart.forkContext}:{})};
        if(previous!==transport){if(!fallback)await previous.close();}
        else transport.resetEffort();
      }else if(restart?.transport&&restart.transport!==transport)await restart.transport.close();
    } while(restart&&!abort.signal.aborted);
  } finally {
    closing=true;
    process.off('SIGINT',interrupt);
    setWarning();
    ui.close();
    if(abort.signal.aborted)logger.event('cli-exit',{phase:'input',outcome:'cancelled',errorCode:abort.signal.reason});
    await transport?.close();
    if(fallback?.transport!==transport)await fallback?.transport.close();
  }
}
