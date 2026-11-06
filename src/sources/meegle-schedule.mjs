import {createHash} from 'node:crypto';
import {SourceActionNotSentError} from './contract.ts';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const check=(ok,code)=>{if(!ok)throw Object.assign(new Error(`Meegle 本人排期 ${code}。`),{code});};
export function nodeOwnerKeys(node){
 const roles=node.assignees?.role_assignees??{};
 const people=[...(node.assignees?.owners??[]),...Object.values(roles).flat()];
 return [...new Set(people.map(p=>typeof p==='string'?p:p?.user_key).filter(v=>typeof v==='string'&&v))].sort();
}
function plan(row){
 const s=row?.schedule_info??{};const start=s.estimate_start_time??null,end=s.estimate_finish_time??null,points=s.points??null;
 check((start===null||Number.isSafeInteger(start))&&(end===null||Number.isSafeInteger(end))&&(points===null||typeof points==='number'&&Number.isFinite(points)),'schedule_protocol');
 return{start,end,points};
}
export async function readPersonalSchedule(provider,s,id,type,nodeId){
 check(typeof id==='string'&&/^[1-9][0-9]*$/.test(id)&&s.types.includes(type)&&typeof nodeId==='string'&&/^[\w-]+$/.test(nodeId),'object_scope');
 const detail=await provider.detail(s,id,type);check(detail.work_item_attribute.work_item_mod==='节点流','schedule_unsupported');
 const nodes=await provider.paged(s,'workflow','get-node',{project_key:s.container,work_item_id:id,node_id_list:[nodeId],field_key_list:['_all']},'list');
 const matches=nodes.filter(n=>n.basic?.node_key===nodeId);check(matches.length===1,'node_missing');const node=matches[0],owners=nodeOwnerKeys(node);
 check(owners.includes(s.account),'not_schedule_owner');const rows=node.assignee_schedule_list??[];
 check(Array.isArray(rows)&&rows.every(r=>typeof r.assignee?.user_key==='string')&&new Set(rows.map(r=>r.assignee.user_key)).size===rows.length,'schedule_protocol');
 const mine=rows.find(r=>r.assignee.user_key===s.account),own=plan(mine),others=rows.filter(r=>r.assignee.user_key!==s.account).map(r=>({id:r.assignee.user_key,...plan(r)})).sort((a,b)=>a.id.localeCompare(b.id));
 const member=(detail.work_item_attribute.role_members??[]).flatMap(r=>r.members??[]).find(p=>p.key===s.account);
 await provider.authenticate(s);
 const result={objectId:id,type,nodeId,nodeName:node.basic.name,personId:s.account,personName:mine?.assignee.name||member?.name||'本人',...own,ownersDigest:hash(owners),othersDigest:hash(others)};
 return{...result,version:hash([id,type,nodeId,s.account,own,result.ownersDigest,result.othersDigest,node.basic.status])};
}
export async function writePersonalSchedule(provider,s,before,desired,beforeWrite){
 let entered=false;
 try{
  const current=await readPersonalSchedule(provider,s,before.objectId,before.type,before.nodeId);
  check(current.personId===s.account&&current.version===before.version,'stale_action');
  check(Number.isSafeInteger(desired.start)&&Number.isSafeInteger(desired.end)&&desired.start<=desired.end,'invalid_dates');
  await provider.authenticate(s);check(typeof beforeWrite==='function'&&beforeWrite()===undefined,'lifecycle_guard');
  const schedule={owners:[s.account],estimate_start_date:desired.start,estimate_end_date:desired.end,...(current.points===null?{}:{points:current.points})};
  entered=true;
  await provider.command(s,['workflow','update-node'],{project_key:s.container,work_item_id:before.objectId,node_id:before.nodeId,schedules:[schedule]});
 }catch(error){if(!entered)throw new SourceActionNotSentError(error);throw error;}
}
