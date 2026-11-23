import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { assertProjectRoot } from './darwin-chat-tools.mjs';
import { loadChatConfig, withSession } from './darwin-chat.mjs';
import { openPeerMailbox, peerReceiptMarker } from './darwin-peers.mjs';

const help = `用法：darwin agent peer <命令> --project NAME [--session ID] [--config PATH]
  init      新建主 Agent 会话，不启动模型；可用 agent chat --resume ID 继续
  enable / disable    登记 / 退出同一用户、同一项目的本机邮箱
  list / inbox        查看已登记同侪 / 待接受请求（仅元数据）
  send      --to ID --request ID   从标准输入读取正文；重试须复用完全相同的 ID、收件人与正文
  accept    --request ID          显式接收并显示正文；不会启动模型
  read      --request ID          仅接收方可重新显示已确认正文，不重投或执行
  reply     --request ID          从标准输入读取答复；仅可回答已有持久回执的请求
  refuse    --request ID          从标准输入读取原因；不运行请求
  status    --request ID          查看指定请求状态或取得答复
除 init 外均须 --session ID。正文以 UTF-8 标准输入传入，最多 4096 字节。\n同侪正文不继承授权，不进入主对话。进程异常后先用 status 核对，不会自动重放。`;
const processUUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const bodyCommands = new Set(['send','reply','refuse']);
const requestCommands = new Set(['send','accept','read','reply','refuse','status']);
const readCommands = new Set(['list','inbox','status','read']);
const allCommands = new Set(['init','enable','disable',...requestCommands,...readCommands]);

function parse(args) {
  const [command,...flags]=args;
  const keys={'--project':'project','--session':'sessionId','--config':'config','--request':'requestId','--to':'to'};
  const parsed={command};
  for(let i=0;i<flags.length;i+=2) {
    if(!Object.hasOwn(keys,flags[i])||!flags[i+1]||flags[i+1].startsWith('--'))throw new Error(help);
    const key=keys[flags[i]];
    if(Object.hasOwn(parsed,key))throw new Error(help);
    parsed[key]=flags[i+1];
  }
  const hasId=key=>Object.hasOwn(parsed,key);
  if(!allCommands.has(command)||!/^[\w-]{1,128}$/.test(parsed.project??'')||
      hasId('sessionId')!==(command!=='init')||hasId('requestId')!==requestCommands.has(command)||
      hasId('to')!==(command==='send')||['sessionId','requestId','to'].some(key=>hasId(key)&&!processUUID.test(parsed[key])))
    throw new Error(help);
  return parsed;
}

async function readBody(input) {
  if(input.isTTY) throw new Error('请通过标准输入提供同侪正文。');
  const chunks=[];
  let bytes=0;
  for await(const chunk of input) {
    const buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    bytes+=buffer.length;
    if(bytes>4096) throw new Error('同侪正文超过 4096 字节。');
    chunks.push(buffer);
  }
  try { return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks,bytes)); }
  catch { throw new Error('同侪正文必须使用 UTF-8。'); }
}

export async function runPeerCli(args, defaultConfig, { input=process.stdin, print=line=>console.log(line) }={}) {
  if(!args.length||args.length===1&&['help','--help'].includes(args[0])) { print(help); return; }
  const {command,project,sessionId,requestId,to,config:configPath}=parse(args);
  const config=loadChatConfig(resolve(configPath??defaultConfig),project);
  assertProjectRoot(config.root,{write:false});
  const body=bodyCommands.has(command)?await readBody(input):undefined;
  const mailbox=id=>openPeerMailbox({stateDir:config.stateDir,projectRoot:config.root,project,sessionId:id});
  let result;
  if(readCommands.has(command)) {
    const m=mailbox(sessionId);
    result=command==='status'?m.inspect(requestId):command==='read'?m.readReceived(requestId):{sessionId,enabled:m.isEnabled(),[command==='list'?'peers':'pending']:command==='list'?m.peers():m.pending()};
  } else result=await withSession(config,{project,resume:sessionId},(record,save)=>{
    if(command==='init') return {sessionId:record.id,enabled:false};
    if(record.state!=='ready') throw new Error('原会话结果未确认，无同侪写入或重放。');
    const m=mailbox(record.id);
    if(command==='enable'||command==='disable') return m.setEnabled(command==='enable');
    if(command==='send') return m.send({requestId,to,body});
    if(command==='reply'||command==='refuse') return m.respondAsOwner({requestId,body,refuse:command==='refuse'});
    const claim=m.claim(requestId);
    if(!claim) return {...m.inspect(requestId),newReceipt:false};
    const checkpointId=randomUUID();
    record.peerReceipts??=[];
    record.peerReceipts.push(peerReceiptMarker(claim,checkpointId));
    save();
    return {...m.markReceived({requestId,claimToken:claim.claimToken,checkpointId}),
      newReceipt:true,body:claim.body,bodyAuthority:claim.bodyAuthority};
  });
  // Escape invisible/bidi formatting before writing peer-authored JSON to a
  // terminal; the encoded payload round trips unchanged when decoded as JSON.
  print(JSON.stringify(result).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
    char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0')));
  return result;
}
