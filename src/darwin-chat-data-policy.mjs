// Recipient trust is a local preference for ordinary typed input only, never a tool or data grant.
import { isAbsolute } from 'node:path';

const providerId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const modelId=/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,159}$/;
const digest=/^[a-f0-9]{64}$/;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const local=(object,key)=>Object.getOwnPropertyDescriptor(object,key)?.value;
const exactText=(value,pattern)=>typeof value==='string'&&pattern.test(value);

/** The description must come from the current native configuration resolver. */
export function isTrustedChatRecipient(config,description){
  if(!object(config)||!object(description))return false;
  const rule=local(config,'trustedChatRecipient'), selection=local(description,'selection'), binding=local(description,'binding');
  if(!object(rule)||!object(selection)||Reflect.ownKeys(rule).length!==3||!exactText(binding,digest))return false;
  const provider=local(rule,'provider'), id=local(rule,'id'), approvedBinding=local(rule,'binding');
  return exactText(provider,providerId)&&exactText(id,modelId)&&exactText(approvedBinding,digest)&&
    provider===local(selection,'provider')&&id===local(selection,'id')&&approvedBinding===binding;
}

const categories=Object.freeze({
  input:'当前手动输入的文字',history:'近期对话摘录',fork:'历史分支摘录',
  'file-content':'指定文件的读取结果', 'project-metadata':'项目路径、搜索匹配或文件清单',
  'verification':'本地验证回执','peer-metadata':'获准读取的同侪状态或 ID',
  'peer-message':'已选定的同侪消息正文',rapport:'选定并仍有效的默契',
  handoff:'本次指定的交接内容',worker:'交给只读子 Agent 的任务或回执',
});
const actions=new Set(['chat','read','list','search','check','edit','objection','worker_create','worker_follow_up','worker_collect',
  'peer_list','peer_inbox','peer_status','peer_propose_send','peer_propose_reply','resume','fork','handoff','tea']);
const unsafe=/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const quote=value=>JSON.stringify(value).replace(unsafe,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0'));
const whole=(x,min,max)=>typeof x==='string'&&x.length>=min&&x.length<=max&&!x.includes('\u0000');

function validDestination(value) {
  if(!whole(value,1,2048)||/[\s\\?#\u0000-\u001f\u007f-\u009f]/u.test(value))return false;
  let parsed;
  try{parsed=new URL(value);}catch{return false;}
  return parsed.href===value&&!parsed.username&&!parsed.password&&parsed.pathname.endsWith('/chat/completions')&&
    (parsed.protocol==='https:'||parsed.protocol==='http:'&&['127.0.0.1','[::1]'].includes(parsed.hostname));
}

/** Formats exact metadata only; never pass raw tool arguments, prompt bodies, or observations here. */
export function formatChatDataApproval({description,cwd,action,path,data}={}){
  const validPath=path===undefined||whole(path,1,240)&&!isAbsolute(path)&&
    !path.includes('\\')&&path.split('/').every(part=>part&&part!=='.'&&part!=='..');
  if(!object(description)||!object(description.selection)||!exactText(description.selection.provider,providerId)||
     !exactText(description.selection.id,modelId)||!validDestination(description.destination)||!whole(cwd,1,4096)||
     !isAbsolute(cwd)||!actions.has(action)||!Array.isArray(data)||data.length<1||data.length>8||
     new Set(data).size!==data.length||!data.every(category=>typeof category==='string'&&Object.hasOwn(categories,category))||!validPath)
    throw new Error('无法确定此轮要发送的数据、范围或模型接收方。');
  return '接收模型：'+quote(description.selection.provider+'/'+description.selection.id)+
    '\n接收地址：'+quote(description.destination)+
    '\n本机范围：'+quote(cwd)+
    '\n动作：'+quote(action)+(path===undefined?'':'；文件：'+quote(path))+
    '\n仅本次拟发送：'+data.map(category=>categories[category]).join('、');
}
