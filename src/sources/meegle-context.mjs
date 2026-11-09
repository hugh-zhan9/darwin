import {nodeOwnerKeys} from './meegle-schedule.mjs';
/** Read-only requirement material; it never supplies actor trust or write authority. */
const check=(condition,code)=>{if(!condition)throw Object.assign(new Error(`Meegle 需求材料 ${code}。`),{code});};
const text=value=>{
 if(value==null)return '';
 if(typeof value==='string'){try{const parsed=JSON.parse(value);if(typeof parsed?.doc_text==='string')return parsed.doc_text;}catch{}return value;}
 return JSON.stringify(value);
};
const trimLink=value=>{while(value.endsWith(')')&&(value.match(/\)/g)?.length??0)>(value.match(/\(/g)?.length??0))value=value.slice(0,-1);return value;};
const links=value=>[...new Set((text(value).match(/https?:\/\/[^\s<>"\\]+/g)??[]).map(trimLink).filter(v=>{try{const u=new URL(v);return !u.username&&!u.password&&['http:','https:'].includes(u.protocol);}catch{return false;}}))];
const dates=value=>{
 if(Array.isArray(value))return{start:value[0]??null,end:value[1]??null};
 if(typeof value==='string'){try{return dates(JSON.parse(value));}catch{return{start:null,end:null};}}
 return{start:value?.estimate_start_time??value?.start_time??null,end:value?.estimate_finish_time??value?.end_time??null};
};
export async function readRequirementContext(provider,s,id,type,expected,{contentOnly=false}={}) {
 check(s.types.includes(type)&&typeof id==='string'&&/^[1-9][0-9]*$/.test(id),'object_scope');
 const params={project_key:s.container,work_item_type:type};
 const fields=await provider.paged(s,'workitem','meta-fields',params,'list');
 check(fields.every(f=>typeof f.field_key==='string'&&typeof f.field_name==='string')&&new Set(fields.map(f=>f.field_key)).size===fields.length,'field_metadata');
 const relevant=fields.filter(f=>f.field_key==='description'||/文档|PRD|排期|计划.*时间|bug.*(描述|原因)|缺陷.*描述|问题.*描述|复现|预期|期望|实际结果|图片详情|打开原因|修复原因/i.test(f.field_name)||['schedule','precise_date'].includes(f.field_type));
 check(relevant.length<=100,'field_budget');
 const response=await provider.business(s,'workitem','get',{project_key:s.container,work_item_id:id,fields:[...new Set(['description',...relevant.map(f=>f.field_key)])]}),a=response?.work_item_attribute;
 check(a?.owned_project?.key===s.container&&a.work_item_type?.key===type&&String(a.work_item_id)===id,'object_scope');
 check(Array.isArray(response.work_item_fields??[])&&!response.next_page_token,'fields_incomplete');
 const values=response.work_item_fields??[];check(new Set(values.map(f=>f.key)).size===values.length,'field_metadata');
 const body=values.find(f=>f.key==='description')?.value??'';
 check(a.work_item_name===expected.title&&(contentOnly||a.work_item_status?.key===expected.state)&&body===expected.body,'revision_changed');
 const documents=[],descriptions=[],schedules=[],people=new Map();
 for(const role of a.role_members??[])for(const member of role.members??[])people.set(member.key,member.name??member.key);
 for(const f of relevant){
  const value=values.find(v=>v.key===f.field_key)?.value??null,row={key:f.field_key,name:f.field_name,text:text(value)};
  if(['schedule','precise_date'].includes(f.field_type)){schedules.push({key:f.field_key,name:f.field_name,...dates(value),people:[]});}
  else if(/文档|PRD/i.test(f.field_name)){documents.push({...row,links:links(value)});}
  else descriptions.push(row);
 }
 if(a.work_item_mod==='节点流'){
  const nodes=await provider.paged(s,'workflow','get-node',{project_key:s.container,work_item_id:id,node_id_list:['_all'],field_key_list:['_all']},'list');
  check(new Set(nodes.map(n=>n.basic?.node_key)).size===nodes.length,'node_protocol');
  for(const n of nodes){
   check(typeof n.basic?.node_key==='string'&&typeof n.basic.name==='string','node_protocol');
   const owners=nodeOwnerKeys(n);
   if(!/开发|研发|联调|测试|设计/.test(n.basic.name)&&n.schedule?.estimate_start_time==null&&n.schedule?.estimate_finish_time==null&&!owners.includes(s.account))continue;
   const owner=p=>({id:p.user_key,name:p.name||people.get(p.user_key)||p.user_key});
   schedules.push({key:'node:'+n.basic.node_key,name:n.basic.name,...dates(n.schedule),actualStart:n.schedule?.actual_begin_time??null,actualEnd:n.schedule?.actual_finish_time??null,state:n.basic.status,people:(n.assignees?.owners??[]).map(owner).sort((a,b)=>a.id.localeCompare(b.id))});
   const rows=n.assignee_schedule_list??[];
   for(const row of rows)if(row.schedule_info?.estimate_start_time!=null||row.schedule_info?.estimate_finish_time!=null||row.assignee.user_key===s.account&&owners.includes(s.account))schedules.push({key:'person:'+n.basic.node_key+':'+row.assignee.user_key,name:n.basic.name+' · 个人排期',...dates(row.schedule_info),people:[owner(row.assignee)],nodeId:n.basic.node_key,personId:row.assignee.user_key,editable:row.assignee.user_key===s.account&&owners.includes(s.account)});
   if(owners.includes(s.account)&&!rows.some(r=>r.assignee.user_key===s.account))schedules.push({key:'person:'+n.basic.node_key+':'+s.account,name:n.basic.name+' · 我的排期',start:null,end:null,people:[{id:s.account,name:people.get(s.account)||'我'}],nodeId:n.basic.node_key,personId:s.account,editable:true});
  }
 }else check(a.work_item_mod==='状态流','detail_protocol');
 for(const rows of [documents,descriptions,schedules])rows.sort((a,b)=>a.key.localeCompare(b.key));
 await provider.authenticate(s);
 return {documents,descriptions,schedules};
}
