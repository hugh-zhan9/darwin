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
  input:'your current typed input',history:'recent conversation excerpts',fork:'forked conversation excerpts',
  'file-content':'an excerpt from the specified file', 'project-metadata':'project paths, matching line excerpts, or a file list',
  'verification':'a local verification receipt','peer-metadata':'approved peer states or IDs',
  'peer-message':'the selected peer message',rapport:'the selected active preferences',
  handoff:'the selected handoff',worker:'read-only subagent task or receipt',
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
    throw new Error('Could not verify the data, scope, or model recipient.');
  return 'Recipient: '+quote(description.selection.provider+'/'+description.selection.id)+
    '\nEndpoint: '+quote(description.destination)+
    '\nScope: '+quote(cwd)+
    '\nAction: '+quote(action)+(path===undefined?'':'; file: '+quote(path))+
    '\nOnly this action may send: '+data.map(category=>categories[category]).join(', ');
}
