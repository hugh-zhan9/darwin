import {randomUUID} from 'node:crypto';
import {WorkbenchError,requireValue} from '../packages/god-core/errors.mjs';
import {keyOf,isPrivateTarget,sameAccount,sameTarget} from './target.mjs';

const pick=(row,keys)=>Object.fromEntries(keys.filter(k=>row?.[k]!==undefined).map(k=>[k,row[k]]));
const code=value=>typeof value==='string'&&/^[a-z][a-z0-9_/-]{0,100}$/.test(value)?value:null;
const actions=['configure','prepare','continue','inspect','cancel'];
export function fields(input,allowed){requireValue(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).every(k=>allowed.includes(k)),'invalid_request','请求含未知字段。',400);}
function token(value){requireValue(typeof value==='string'&&value.length>0&&value.length<=4096,'invalid_request','版本或引用无效。',400);return value;}
function admission(input){token(input.expectedRevision);requireValue(typeof input.requestKey==='string'&&input.requestKey.length>=8&&input.requestKey.length<=150,'invalid_request','请求键无效。',400);}
export function continuityPolicy(input){fields(input,['schema','mode','thresholdPercent']);requireValue((input.schema===undefined||input.schema==='darwin-continuity/v1')&&['auto','notify','off'].includes(input.mode)&&Number.isFinite(input.thresholdPercent)&&input.thresholdPercent>=50&&input.thresholdPercent<=95,'invalid_request','续接策略无效。',400);return {schema:'darwin-continuity/v1',mode:input.mode,thresholdPercent:input.thresholdPercent};}
const health=row=>row?pick(row,['model','usedTokens','limitTokens','ratio','quality','source','observedAt','sequence','compactionGeneration']):null;
export function continuityView(row,{detail=false}={}){
 requireValue(row&&typeof row==='object','continuity_unavailable','连续性状态不可用。',503);
 return {...pick(row,['logicalId','ownerKind','revision','intentId','deferred','state']),owner:pick(row.owner,['kind','project','backend','model','mode','deliveryId','stage','memberId','purpose','axis','reviewRoundId']),policy:row.policy?pick(row.policy,['schema','mode','thresholdPercent']):null,contextHealth:health(row.contextHealth),allowedActions:(row.allowedActions??[]).filter(a=>[...actions,'enable'].includes(a)),reason:code(row.reason),operation:row.operation?{...pick(row.operation,['id','state','sourceEpoch','targetEpoch']),reason:code(row.operation.reason)}:null,...(detail?{segments:(row.segments??[]).map(s=>pick(s,['epoch','state','nativeSessionId','previousEpoch','mode','model','materialState']))}:{})};
}
const capability=row=>({status:['supported','unsupported','unverified'].includes(row?.status)?row.status:'unverified',reason:code(row?.reason)});
export const discoveryView=rows=>rows.map(row=>({...pick(row,['id','backend','kind','source','selected','installed','version','connection','authentication','profileStatus']),reason:code(row.reason),capabilities:Object.fromEntries(['discovery','history','execution','context','resume','yield'].map(k=>[k,capability(row.capabilities?.[k])]))}));
const coverage=row=>pick(row,['state','status','complete','start','end','totalBytes','reason','fragment','recordStart','recordEnd']);
const historyPage=row=>({...pick(row,['bodyVersion','nextCursor']),coverage:coverage(row.coverage),messages:(row.messages??[]).map(m=>pick(m,['role','type','text','sourceRef','toolName','toolCallId']))});
const analysisView=row=>({...pick(row,['runId','state','bodyVersion','error']),coverage:coverage(row.coverage),result:row.result?Object.fromEntries(['goals','decisions','progress','changes','checks','openQuestions','nextSteps'].map(k=>[k,(row.result[k]??[]).map(x=>pick(x,['text','kind','sourceRefs']))]).concat([['sourceRefs',row.result.sourceRefs],['coverage',coverage(row.result.coverage)]])):null});

// This boundary owns only expiring selection references and wire projections.
// Durable admissions, CAS, permissions and execution remain with the original owners.
export class ContinuityManagement {
 constructor(management){this.m=management;this.g=management.g;this.refs=new Map();this.observedAt=null;}
 localScope(){const target=this.g.store.target(this.g.config.ownerOpenId);return {type:'private',chatId:target.chatId,target};}
 scope(scope,{privateOnly=false}={}){const target=this.g.store.target(scope?.target??scope?.chatId,scope?.type);requireValue(this.m.validScope(scope)&&sameAccount(target,this.localScope().target)&&(scope.actorId===undefined||scope.actorId===this.g.config.ownerOpenId)&&scope.type===target.scope&&(!privateOnly||isPrivateTarget(target)),'forbidden','此入口无权管理所选内容。',403);return keyOf(target);}
 async boundary(fn){try{return await fn();}catch(error){if(error instanceof WorkbenchError){const status=error.code==='agent_unavailable'?503:error.status;throw new WorkbenchError(code(error.code)??'operation_failed',({400:'请求参数无效。',403:'此入口无权管理所选内容。',404:'所选对象不存在。',409:'原版本、绑定或状态未获确认；请查询原记录，不会自动重试。',502:'后端返回的身份或结果不匹配。',503:'管理依赖暂不可用；未自动重试。'})[status]??'操作未完成，请查询原记录。',status);}throw new WorkbenchError('management_unavailable','管理依赖暂不可用；未自动重试。',503);}}
 facade(){requireValue(this.g.continuityOwners&&['entries','describe','enableHistorical','action'].every(k=>typeof this.g.continuityOwners[k]==='function'),'continuity_unavailable','连续性管理尚未接通。',503);return this.g.continuityOwners;}
 reference(scope,row){const owner=this.scope(scope),ref=randomUUID();while(this.refs.size>=2000)this.refs.delete(this.refs.keys().next().value);this.refs.set(ref,{owner,selector:row.selector,expiresAt:this.m.now()+1800000});return ref;}
 async entries(scope,filter={}){this.scope(scope);fields(filter,['deliveryId','sessionId']);requireValue(!(filter.deliveryId&&filter.sessionId),'invalid_request','只能选择一个所有者。',400);
  if(filter.deliveryId){token(filter.deliveryId);const d=this.g.workflow.view(filter.deliveryId);requireValue(scope.type==='private'&&Object.hasOwn(this.g.config.projects,d.project),'forbidden','交付不属于此管理入口。',403);}
  if(filter.sessionId){token(filter.sessionId);await this.m.sessions.get(scope,filter.sessionId,false);}
  return this.boundary(async()=>{const rows=await this.facade().entries(scope,filter);return rows.map(row=>({...continuityView(row),...(row.logicalId===null?{ownerRef:this.reference(scope,row)}:{})}));});
 }
 async describe(scope,id){this.scope(scope);token(id);return this.boundary(async()=>continuityView(await this.facade().describe(scope,id),{detail:true}));}
 async enable(scope,input){this.scope(scope);fields(input,['ownerRef','policy','expectedRevision','requestKey']);token(input.ownerRef);admission(input);const policy=continuityPolicy(input.policy),ref=this.refs.get(input.ownerRef);
  requireValue(!ref||ref.owner===this.scope(scope),'forbidden','启用引用不属于当前入口。',403);
  // Expired/missing references still reach the owner's durable request lookup.
  // Only a fresh, scoped server reference can authorize a NEW admission.
  const selector=ref&&ref.expiresAt>this.m.now()?ref.selector:undefined;
  return this.boundary(async()=>{const row=await this.facade().enableHistorical(scope,{selector,ownerRef:input.ownerRef,policy,expectedRevision:input.expectedRevision,requestKey:input.requestKey});return {...continuityView(row,{detail:true}),...(row.logicalId===null?{ownerRef:input.ownerRef}:{})};});
 }
 async action(scope,logicalId,input){this.scope(scope);token(logicalId);fields(input,['action','expectedRevision','requestKey','policy']);admission(input);requireValue(actions.includes(input.action)&&(input.action==='configure'||input.policy===undefined),'invalid_request','续接操作无效。',400);const policy=input.action==='configure'?continuityPolicy(input.policy):undefined;return this.boundary(async()=>continuityView(await this.facade().action(scope,{logicalId,action:input.action,expectedRevision:input.expectedRevision,requestKey:input.requestKey,...(policy?{policy}:{})}),{detail:true}));}
 async discovery(scope,refresh=false){this.scope(scope,{privateOnly:true});return this.boundary(async()=>{const rows=refresh?await this.m.sessions.discovery.refresh():this.m.sessions.discovery.list();if(refresh)this.observedAt=this.m.now();return {instances:discoveryView(rows),observedAt:this.observedAt};});}
 async discover(scope,input){this.scope(scope,{privateOnly:true});fields(input,['projectId','instanceId','cursor','limit']);token(input.projectId);token(input.instanceId);return this.boundary(async()=>{const row=await this.m.sessions.discover(scope,input);return {...pick(row,['projectId','instanceId','complete','nextCursor']),issues:(row.issues??[]).map(code).filter(Boolean),data:(row.data??[]).map(x=>({...pick(x,['sessionRef','title','source','updatedAt','activity','readable','resumable']),reason:code(x.reason)}))};});}
 read(scope,input){this.scope(scope,{privateOnly:true});fields(input,['sessionRef','expectedVersion','cursor','range']);token(input.sessionRef);if(input.expectedVersion!==undefined)token(input.expectedVersion);if(input.cursor!==undefined)token(input.cursor);if(input.range!==undefined)fields(input.range,['start','end','fragment']);return this.boundary(()=>historyPage(this.m.history.read(scope,{sessionRef:input.sessionRef,bodyVersion:input.expectedVersion,cursor:input.cursor,range:input.range})));}
 analyze(scope,input){this.scope(scope,{privateOnly:true});fields(input,['sessionRef','bodyVersion','range','requestKey']);return this.boundary(()=>analysisView(this.m.history.analyze(scope,input)));}
 analysis(scope,id){this.scope(scope,{privateOnly:true});token(id);return this.boundary(()=>{requireValue(this.g.store.runRecord(id),'not_found','分析运行不存在。',404);return analysisView(this.m.history.view(scope,id));});}
 entry(scope){this.scope(scope,{privateOnly:true});return this.boundary(()=>{const source=this.g.store.target(scope.target??scope.chatId,scope.type),targets=new Map();for(const row of this.g.store.bindings()){const target=row.target;if(isPrivateTarget(target)&&!target.topicId&&sameAccount(target,source)&&(sameTarget(source,this.localScope().target)||sameTarget(source,target))&&this.g.store.binding(target)===row.thread_id&&this.m.sessions.allowed(scope,row.thread_id))targets.set(keyOf(target),target);}return {entries:[...targets.values()].map((target,index)=>({...this.m.history.entry(scope,target),label:'本人私聊 '+(index+1)+' · '+this.g.store.selected(target)}))};});}
 resume(scope,input){this.scope(scope,{privateOnly:true});fields(input,['sessionRef','bodyVersion','entryRef','expectedBindingRevision','requestKey']);return this.boundary(async()=>pick(await this.m.history.resume(scope,input),['nativeId','sessionId','state','expectedBindingRevision']));}
}
