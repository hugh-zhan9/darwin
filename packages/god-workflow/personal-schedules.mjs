import {hash} from './store.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {isSourceActionNotSent} from '../../src/sources/contract.ts';
const kind='personal_schedule';
const sourceIdentity=s=>[s.host.toLowerCase(),s.container,s.types[0],s.account];
export function scheduleDates(startDate,endDate){
 const parse=value=>{
  requireValue(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value),'invalid_dates','请填写有效的开始和结束日期。',400);
  const time=Date.parse(value+'T00:00:00+08:00');requireValue(Number.isSafeInteger(time)&&new Date(time+8*3600000).toISOString().slice(0,10)===value,'invalid_dates','日期不存在。',400);return time;
 };
 const start=parse(startDate),end=parse(endDate)+86400000-1;requireValue(start<=end,'invalid_dates','结束日期不能早于开始日期。',400);return{start,end};
}
export class PersonalSchedules {
 constructor(workflow){this.w=workflow;this.db=workflow.db;this.closed=false;this.inflight=new Set();for(const op of this.db.all('operation'))if(op.kind===kind&&op.state==='sending')this.db.update('operation',op.id,op.revision,{state:'unknown',error:'上次排期结果未确认，请只读核实。'});}
 close(){this.closed=true;}
 key(config,id,nodeId){return JSON.stringify(['meegle-personal-schedule',...sourceIdentity(config),id,nodeId]);}
 view(op){return{id:op.id,state:op.state,error:op.error,createdAt:op.createdAt,verifiedAt:op.verifiedAt,desired:op.desired,schedule:op.result??null};}
 async source(selectionId){requireValue(!this.closed,'cancelled','排期操作已停止。');const source=await this.w.catalog.selection(selectionId);return{source,provider:this.w.catalog.provider};}
 async prepare(input){
  const {source,provider}=await this.source(input.selectionId),s=source.config;
  const current=await provider.readPersonalSchedule(s,input.objectId,s.types[0],input.nodeId),owner=this.db.ownership.get(this.key(s,input.objectId,input.nodeId)),op=owner?.active&&this.db.get('operation',owner.owner_id);
  return{...current,timezone:'Asia/Shanghai',operation:op?.kind===kind?this.view(op):null};
 }
 save(input){return this.w.track(this.runSave(input));}
 async runSave(input){
  requireValue(input&&Object.keys(input).every(k=>['selectionId','objectId','nodeId','expectedVersion','startDate','endDate','requestKey'].includes(k)),'invalid_request','排期请求包含无效字段。',400);
  const desired=scheduleDates(input.startDate,input.endDate);requireValue(typeof input.requestKey==='string'&&input.requestKey.length>=8&&input.requestKey.length<=150&&typeof input.expectedVersion==='string','invalid_request','请重新读取本人排期。',400);
  const {source,provider}=await this.source(input.selectionId),s=source.config,key=this.key(s,input.objectId,input.nodeId),id='schedule-'+hash(input.requestKey),inputHash=hash([key,input.expectedVersion,desired]);
  const old=this.db.get('operation',id);if(old){requireValue(old.kind===kind&&old.inputHash===inputHash,'idempotency_conflict','同一保存请求对应不同日期或对象。');return this.view(old);}
  requireValue(!this.db.ownership.get(key)?.active,'resource_busy','本人此节点存在未核实的排期操作，请先核实。');
  const before=await provider.readPersonalSchedule(s,input.objectId,s.types[0],input.nodeId);requireValue(before.version===input.expectedVersion,'stale_action','本人或其他负责人的排期已变化，请重新读取后再保存。');
  const reserved=this.db.atomic(()=>{
   const existing=this.db.get('operation',id);if(existing){requireValue(existing.inputHash===inputHash,'idempotency_conflict','保存请求已变化。');return{op:existing,duplicate:true};}
   requireValue(!this.closed,'cancelled','排期操作已停止。');
   const owner=this.db.ownership.claim(key,'schedule',id);
   const op=this.db.save('operation',{id,kind,inputHash,state:'sending',sourceConfig:s,before,desired,key,ownerGeneration:owner.generation,createdAt:Date.now()});return{op,duplicate:false};
  });
  if(reserved.duplicate)return this.view(reserved.op);
  this.inflight.add(id);
  let op=reserved.op,providerCalled=false;
  try{
   this.w.catalog.invalidateDetail(source,input.objectId);
   if(before.start===desired.start&&before.end===desired.end)return this.settle(op,before);
   providerCalled=true;
   await provider.writePersonalSchedule(s,before,desired,()=>{
    const current=this.db.get('operation',id);requireValue(!this.closed&&current?.state==='sending'&&current.inputHash===inputHash&&this.db.ownership.valid(key,'schedule',id,op.ownerGeneration),'stale_action','排期保存许可已变化，未进入平台写入。');
   });
   const observed=await provider.readPersonalSchedule(s,input.objectId,s.types[0],input.nodeId);
   return this.settle(op,observed);
  }catch(error){
   const state=!providerCalled||isSourceActionNotSent(error)?'failed':'unknown';
   this.w.catalog.invalidateDetail(source,input.objectId);
   return this.db.atomic(()=>{const current=this.db.get('operation',id);if(current.state==='saved')return this.view(current);op=this.db.update('operation',id,current.revision,{state,error:state==='failed'?'写入前检查未通过，请重新核对排期。':'排期结果未确认，请核实原操作，不能重复保存。'});if(state==='failed'&&this.db.ownership.valid(key,'schedule',id,op.ownerGeneration))this.db.ownership.release(key,'schedule',id,op.ownerGeneration);return this.view(op);});
  }finally{this.inflight.delete(id);}
 }
 settle(op,observed,source){
  const matched=observed.objectId===op.before.objectId&&observed.type===op.before.type&&observed.nodeId===op.before.nodeId&&observed.personId===op.sourceConfig.account&&observed.start===op.desired.start&&observed.end===op.desired.end&&observed.ownersDigest===op.before.ownersDigest&&observed.othersDigest===op.before.othersDigest&&(op.before.points===null||observed.points===op.before.points);
  this.w.catalog.invalidateDetail({config:op.sourceConfig},op.before.objectId);
  if(source&&source.config.profile!==op.sourceConfig.profile)this.w.catalog.invalidateDetail(source,op.before.objectId);
  return this.db.atomic(()=>{const current=this.db.get('operation',op.id);if(current.state==='saved')return this.view(current);requireValue(this.db.ownership.valid(op.key,'schedule',op.id,op.ownerGeneration),'stale_action','原排期占用已变化。');const next=this.db.update('operation',op.id,current.revision,matched?{state:'saved',error:null,result:observed,verifiedAt:Date.now()}:{state:'unknown',error:'平台排期未与目标完全吻合，请核实原操作。'});if(matched)this.db.ownership.release(op.key,'schedule',op.id,op.ownerGeneration);return this.view(next);});
 }
 inspect(id,selectionId){return this.w.track(this.runInspect(id,selectionId));}
 async runInspect(id,selectionId){
  const op=this.db.get('operation',id);requireValue(op?.kind===kind,'not_found','排期操作不存在。',404);
  const {source,provider}=await this.source(selectionId);requireValue(JSON.stringify(sourceIdentity(source.config))===JSON.stringify(sourceIdentity(op.sourceConfig)),'identity_changed','请使用原账号与来源核实排期。');
  const current=this.db.get('operation',id);
  if(this.inflight.has(id))return {...this.view(current),error:'原保存仍在执行，请等待结束后核实。'};
  if(current.state==='saved'||current.state==='failed')return this.view(current);
  const observed=await provider.readPersonalSchedule(source.config,op.before.objectId,op.before.type,op.before.nodeId);return this.settle(op,observed,source);
 }
}
