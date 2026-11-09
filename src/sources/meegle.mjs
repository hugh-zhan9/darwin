import {requirementLink} from './meegle-link.mjs';
import {readPersonalSchedule,writePersonalSchedule} from './meegle-schedule.mjs';
import {readRequirementContext} from './meegle-context.mjs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { sourceCli } from './cli.mjs';
import { SourceActionNotSentError } from './contract.ts';
const fail=code=>Object.assign(new Error(`Meegle 来源 ${code}。`),{code});
const check=(condition,code)=>{if(!condition)throw fail(code);};
/** The CLI can emit bare int64 identifiers. Preserve their source spelling before rounding. */
export function parseMeegleJson(text) {
  try { return JSON.parse(text,(_key,value,context)=>{
    if(typeof value!=='number')return value;
    check(Number.isFinite(value),'json_precision');
    if(Number.isSafeInteger(value)||(!Number.isInteger(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER))return value;
    check(context&&/^-?(?:0|[1-9][0-9]*)$/.test(context.source),'json_precision');
    return context.source;
  }); } catch(error) { if(error.code==='json_precision')throw error;throw fail('json'); }
}
function host(value) {
  check(typeof value==='string'&&/^[a-z0-9.-]+(?::[0-9]+)?$/i.test(value),'identity_unverified');
  const parts=value.toLowerCase().split(':');parts[0]=parts[0].replace(/\.$/,'');
  check(parts[0]&&!parts[0].includes('..'),'identity_unverified');return parts.join(':');
}
/** Meegle CLI boundary. Dynamic metadata, readback and workflow evidence stay within this binding. */
export class MeegleSource {
  constructor({cli=sourceCli,env=process.env}={}) {this.cli=cli;this.env=env;this.abort=new AbortController();}
  close() {this.abort.abort();}
  validate(s) {
    check(isAbsolute(s.cliPath)&&typeof s.profile==='string'&&!!s.profile&&!s.profile.includes('\0'),'arguments');
    host(s.host);check(typeof s.container==='string'&&/^[\w-]+$/.test(s.container),'project');
    check(Array.isArray(s.types)&&s.types.length>0&&s.types.every(t=>typeof t==='string'&&/^[\w-]+$/.test(t)),'type');
  }
  async command(s,args,params) {
    check(!this.abort.signal.aborted,'cancelled');this.validate(s);
    const argv=['--profile',s.profile,...args,...(params?['--params',JSON.stringify(params)]:[]),'--format','json'];
    let raw;try{raw=await this.cli(s.cliPath,argv,{signal:this.abort.signal,json:false,env:this.env,maxBytes:1048576,timeoutMs:15000});}catch(error){
      const operation=args.slice(0,2).every(a=>/^[a-z-]+$/.test(a))?args.slice(0,2).join(' '):'来源读取';
      if(error.code==='exit')error.message=`Meegle ${operation} 执行失败（退出码 ${Number.isInteger(error.exitCode)?error.exitCode:'未报告'}）。请核对本机登录或网络后重新读取；原任务已保留。`;
      else if(error.code==='timeout')error.message=`Meegle ${operation} 等待超过 15 秒，读取结果未确认；原任务已保留。`;
      throw error;
    }
    check(!this.abort.signal.aborted,'cancelled');check(typeof raw==='string','protocol');return parseMeegleJson(raw);
  }
  async authenticate(s) {
    const status=await this.command(s,['auth','status']);
    check(status&&typeof status.authenticated==='boolean','identity_unverified');
    // Only a verified host or subject conflict invalidates the persisted generation.
    if(status.host!=null)check(host(status.host)===host(s.host),'identity_changed');
    check(status.authenticated&&status.host!=null,'identity_unverified');
    const user=await this.command(s,['user','me']);
    check(user&&typeof user.user_key==='string'&&!!user.user_key.trim(),'identity_unverified');
    check(user.user_key===s.account,'identity_changed');
    return {host:s.host,account:user.user_key};
  }
  async business(s,resource,method,params) {await this.authenticate(s);return this.command(s,[resource,method],params);}
  async paged(s,resource,method,params,key,budget) {
    const out=[],seen=new Set();let total;
    for(let page=1;page<=s.maxPages;page++) {
      const r=await this.business(s,resource,method,{...params,page_num:page});
      check(Array.isArray(r?.[key])&&r.pagination&&typeof r.pagination.has_more==='boolean','pagination');
      check(integer(r.pagination.page_num)===page,'pagination');
      const count=integer(r.pagination.total);check(count>=0&&(total===undefined||count===total),'pagination');total=count;
      for(const node of r[key]) {budget?.add(node);const fingerprint=hash(node);check(!seen.has(fingerprint),'unstable_pagination');seen.add(fingerprint);out.push(node);}
      check(out.length<=total,'pagination');
      if(!r.pagination.has_more){check(out.length===total,'pagination');return out;}
      check(r[key].length>0,'pagination');
    }throw fail('page_budget');
  }
  async metadata(s,type) {
    check(s.types.includes(type),'type');
    check(!s.filters?.labels?.length&&!s.filters?.assignees?.length,'filter_metadata_unverified');
    const types=await this.business(s,'workitem','meta-types',{project_key:s.container});
    check(Array.isArray(types?.list)&&types.list.filter(t=>t.type_key===type).length===1,'type_metadata');
    const fields=await this.paged(s,'workitem','meta-fields',{project_key:s.container,work_item_type:type,field_keys:['description','name','work_item_status']},'list',budget());
    check(new Set(fields.map(f=>f.field_key)).size===fields.length,'ambiguous_metadata');
    check(fields.some(f=>f.field_key==='description'&&f.field_type==='multi-text')&&fields.some(f=>f.field_key==='name'&&f.field_type==='_name'),'field_metadata');
    return fields;
  }
  async detail(s,id,type) {
    const value=await this.business(s,'workitem','get',{project_key:s.container,work_item_id:id,fields:['description']});
    const a=value?.work_item_attribute;
    check(a&&a.owned_project?.key===s.container&&a.work_item_type?.key===type&&identity(a.work_item_id)===id,'object_scope');
    check(['节点流','状态流'].includes(a.work_item_mod)&&typeof a.work_item_name==='string'&&typeof a.work_item_status?.key==='string','detail_protocol');
    check(value.work_item_fields===undefined||Array.isArray(value.work_item_fields),'detail_protocol');
    check(value.next_page_token==null||value.next_page_token==='','detail_incomplete');
    return value;
  }
  async fieldProof(s,id,type,values,b,attribute) {
    let cursor;const seen=new Set(),candidates=[],creates=[];
    for(let page=0;page<s.maxPages;page++) {
      const r=await this.business(s,'workitem','list-op-records',{project_key:s.container,work_item_id:id,op_record_module:['field_mod','work_item_mod'],...(cursor?{start_from:cursor}:{})});b.add(r);
      check(Array.isArray(r?.op_records)&&typeof r.has_more==='boolean','operation_protocol');
      for(const op of r.op_records) {
        check(op.project_key===s.container&&identity(op.work_item_id)===id&&op.work_item_type_key===type&&['field_mod','work_item_mod'].includes(op.op_record_module),'operation_scope');
        check(Array.isArray(op.record_contents)&&Number.isSafeInteger(op.operation_time),'operation_protocol');
        if(op.op_record_module==='work_item_mod') {
          if(op.operation_type==='create')creates.push(op);
          continue;
        }
        for(const change of op.record_contents) {
          check(change.object?.object_type==='field'&&typeof change.object.object_value==='string','operation_protocol');
          if(Object.hasOwn(values,change.object.object_value))candidates.push({op,change});
        }
      }
      if(!r.has_more) {
        const result={};
        for(const [field,text] of Object.entries(values)) {
          const matches=candidates.filter(c=>c.change.object.object_value===field);result[field]={actor:'meegle:unattributed'};
          if(!matches.length) {
            const op=creates.length===1?creates[0]:undefined;
            if(op&&op.operator_type==='user'&&typeof op.operator==='string'&&op.operator&&op.operator===attribute?.create_by?.key&&creationTimeMatches(attribute?.create_time,op.operation_time)&&op.record_contents.length===1&&op.record_contents[0].object?.object_type==='work_item'&&identity(op.record_contents[0].object.object_value)===id)result[field]={actor:op.operator,version:op.operation_time,proof:hash(op)};
            continue;
          }
          const newest=Math.max(...matches.map(c=>c.op.operation_time)),latest=matches.filter(c=>c.op.operation_time===newest);
          if(latest.length!==1)continue;
          const {op,change}=latest[0];
          if(op.operation_type!=='modify'||op.operator_type!=='user'||typeof op.operator!=='string'||!op.operator||change.object_property!==null||!Array.isArray(change.new)||change.new.length!==1||change.new[0]!==text||!Array.isArray(change.old)||change.old.length>1||change.old.some(value=>typeof value!=='string'))continue;
          result[field]={actor:op.operator,version:newest,proof:hash({op,change})};
        }
        return result;
      }
      check(typeof r.start_from==='string'&&r.start_from&&!seen.has(r.start_from)&&r.op_records.length>0,'pagination');seen.add(r.start_from);cursor=r.start_from;
    }throw fail('page_budget');
  }
  projection(detail) {const a=detail.work_item_attribute;return {project:a.owned_project.key,type:a.work_item_type.key,id:identity(a.work_item_id),mode:a.work_item_mod,title:a.work_item_name,state:a.work_item_status.key,body:(detail.work_item_fields??[]).filter(f=>f.key==='description'),nodes:detail.work_item_current_node??[]};}
  evidence(detail) {const digest=hash(this.projection(detail));return {version:digest,digest};}
  async read(s,id,type,{contentOnly=false}={}) {
    this.validate(s);check(typeof id==='string'&&/^[1-9][0-9]*$/.test(id)&&s.types.includes(type),'object_id');
    const fields=await this.metadata(s,type),before=await this.detail(s,id,type),b=budget();b.add(before);
    const a=before.work_item_attribute,state=a.work_item_status.key;
    if(a.work_item_mod==='状态流') {
      const statuses=fields.filter(f=>f.field_type==='_work_item_status');
      check(statuses.length===1&&Array.isArray(statuses[0].option),'state_metadata');
      const options=statuses[0].option;check(options.some(o=>o.option_id===state),'state_metadata');
      check((s.filters?.states??[]).every(v=>options.filter(o=>o.option_id===v).length===1),'state_metadata');
    }
    const descriptions=(before.work_item_fields??[]).filter(f=>f.key==='description');check(descriptions.length<=1,'ambiguous_field');
    const body=descriptions[0]?.value??'';check(typeof body==='string','body_protocol');
    const version=hash(this.projection(before));
    // Field-scoped operation evidence only; overall updated_by and creator never prove edits.
    const values={name:a.work_item_name,description:body},proofs=await this.fieldProof(s,id,type,values,b,a),proof=proofs.name;
    const fact={id:'description',kind:'body',actor:proofs.description.actor,version:proofs.description.version??hash(body),businessKey:hash(body),text:body};b.add(fact,1);
    const titleFact={id:'body:name',kind:'body',actor:proof.actor,version:proof.version??hash(a.work_item_name),businessKey:hash(a.work_item_name),text:a.work_item_name};b.add(titleFact,1);
    const facts=[fact,titleFact];
    if(a.work_item_mod==='节点流') {const text=JSON.stringify(before.work_item_current_node??[]),nodeFact={id:'context:nodes',kind:'body',actor:'meegle:unattributed',version:hash(text),businessKey:hash(text),text};b.add(nodeFact,1);facts.push(nodeFact);}
    const projection=detail=>{const value=this.projection(detail);if(contentOnly){delete value.state;delete value.nodes;}return value;};
    const after=await this.detail(s,id,type);check(hash(projection(before))===hash(projection(after)),'revision_changed');
    if(!contentOnly)check(hash(proofs)===hash(await this.fieldProof(s,id,type,values,b,a)),'revision_changed');
    return this.withRequirementContext(s,id,type,{id,type,version,state,title:a.work_item_name,body,facts,actionEvidence:this.evidence(before)},{contentOnly});
  }
  async withRequirementContext(s,id,type,fact,options={}) {
    if(!s.manualOnly)return fact;
    const requirementContext=await this.requirementContext(s,id,type,fact,options),text=JSON.stringify(requirementContext),digest=hash(text);
    return {...fact,requirementContext,facts:[...fact.facts,{id:'context:requirement-material',kind:'body',actor:'meegle:unattributed',text,version:digest,businessKey:digest}]};
  }
  async requirementLink(s,id,type){return requirementLink(this,s,id,type);}
  async readPersonalSchedule(s,id,type,nodeId){return readPersonalSchedule(this,s,id,type,nodeId);}
  async writePersonalSchedule(s,before,desired,beforeWrite){return writePersonalSchedule(this,s,before,desired,beforeWrite);}
  async requirementContext(s,id,type,expected,options={}) {return readRequirementContext(this,s,id,type,expected,options);}
  async scan(s) {
    await this.authenticate(s);const items=[],seen=new Set();
    for(const type of s.types) {
      const fields=await this.metadata(s,type),statuses=fields.filter(f=>f.field_type==='_work_item_status');
      check(Array.isArray(s.filters?.states)&&s.filters.states.length>0,'state_metadata');
      if(statuses.length)check(statuses.length===1&&Array.isArray(statuses[0].option)&&s.filters.states.every(v=>statuses[0].option.filter(o=>o.option_id===v).length===1),'state_metadata');
      const predicate=s.filters.states.map(v=>{check(typeof v==='string'&&v&&!/[\u0000-\u001f<>]/.test(v),'state_metadata');return `\`work_item_status\` = '<id:${v.replaceAll("'","''")}>'`;}).join(' OR ');
      let r=await this.business(s,'workitem','query',{project_key:s.container,mql:`SELECT \`work_item_id\` FROM \`${s.container}\`.\`${type}\` WHERE (${predicate})`});
      if(r?.list===null) {
        check(r.data&&typeof r.data==='object'&&!Array.isArray(r.data)&&Object.keys(r.data).length===0&&r.extra_info===null&&r.search_status_info===null&&typeof r.session_id==='string'&&r.session_id.trim().length>0&&r.session_id.length<=4096&&!/[\u0000-\u001f]/.test(r.session_id)&&Object.keys(r).length===5,'query_protocol');
        continue;
      }
      check(Array.isArray(r.list)&&r.list.length===1&&Array.isArray(r.list[0].group_infos)&&r.list[0].group_infos.length===1,'query_protocol');
      const total=integer(r.list[0].count),group=r.list[0].group_infos[0].group_id,session=r.session_id;
      check(typeof group==='string'&&total>=0&&total<=s.maxItems-items.length,'item_budget');
      const pages=Math.max(1,Math.ceil(total/50));check(pages<=s.maxPages,'page_budget');let received=0;
      for(let page=1;page<=pages;page++) {
        if(page>1){check(typeof session==='string'&&session,'pagination');r=await this.business(s,'workitem','query',{project_key:s.container,session_id:session,group_pagination_list:[{group_id:group,page_num:page}]});check(r.list===null&&r.session_id===null,'query_protocol');}
        const rows=r.data?.[group];check(Array.isArray(rows)&&rows.length===Math.min(50,total-received),'query_incomplete');
        for(const row of rows) {
          check(Array.isArray(row.moql_field_list),'query_protocol');const ids=row.moql_field_list.filter(f=>f.key==='work_item_id');check(ids.length===1&&ids[0].value_type==='long_value','query_protocol');
          const id=identity(ids[0].value?.long_value),key=type+':'+id;check(!seen.has(key),'unstable_pagination');seen.add(key);received++;
          check(items.length<s.maxItems,'item_budget');items.push(await this.read(s,id,type));
        }
      }check(received===total,'query_incomplete');
    }
    return {complete:true,items,checkpoint:{kind:'full-scan-v1'}};
  }
  async required(s,item,stateKey,b) {
    const r=await this.business(s,'workflow','list-state-required',{project_key:s.container,work_item_id:item.id,state_key:stateKey});b.add(r);
    check(Array.isArray(r?.form_items)&&(r.node_fields===undefined||Array.isArray(r.node_fields)),'required_protocol');
    const fields=[...r.form_items,...(r.node_fields??[])];
    check(fields.every(f=>typeof f.finished==='boolean'&&typeof (f.key??f.field_key)==='string'),'required_protocol');
    return fields.filter(f=>!f.finished);
  }
  async availableActions(s,item) {
    const before=await this.detail(s,item.id,item.type),b=budget();b.add(before);
    check(item.actionEvidence&&hash(item.actionEvidence)===hash(this.evidence(before)),'revision_changed');
    const a=before.work_item_attribute,out=[{kind:'comment',optionId:'comment',expectedRemoteState:item.state,available:true}];
    if(a.work_item_mod==='状态流') {
      const r=await this.business(s,'workflow','list-state-transitions',{project_key:s.container,work_item_id:item.id,work_item_type:item.type,user_key:s.account});b.add(r);
      check(r?.state_key===item.state&&Array.isArray(r.transition),'transition_protocol');const seen=new Set();
      for(const t of r.transition) {
        const transitionId=identity(t.id);check(!seen.has(transitionId)&&typeof t.state_key==='string','transition_protocol');seen.add(transitionId);
        const missing=await this.required(s,item,t.state_key,b);
        out.push({optionId:`state:${transitionId}`,kind:'state-transition',expectedRemoteState:item.state,transitionId,stateKey:t.state_key,stateName:t.state_name??t.state_key,missingRequired:missing,available:missing.length===0});
      }
    } else {
      const nodes=await this.paged(s,'workflow','get-node',{project_key:s.container,work_item_id:item.id,node_id_list:['_all'],field_key_list:['_all']},'list',b),seen=new Set();
      for(const n of nodes) {
        check(n.basic&&typeof n.basic.node_key==='string'&&['doing','finished','not_started'].includes(n.basic.status),'node_protocol');
        check(!seen.has(n.basic.node_key),'node_protocol');seen.add(n.basic.node_key);
        if(n.basic.status!=='doing')continue;
        check(Array.isArray(before.work_item_current_node)&&before.work_item_current_node.some(c=>c.id===n.basic.node_key),'node_scope');
        const missing=await this.required(s,item,n.basic.node_key,b);
        out.push({optionId:`node:${n.basic.node_key}:confirm`,kind:'node-transition',expectedRemoteState:item.state,nodeId:n.basic.node_key,nodeName:n.basic.name??n.basic.node_key,action:'confirm',missingRequired:missing,available:missing.length===0});
      }
    }
    check(hash(this.projection(before))===hash(this.projection(await this.detail(s,item.id,item.type))),'revision_changed');return out.map(option=>({...option,remoteVersion:item.actionEvidence.version,detailDigest:item.actionEvidence.digest,...(s.manualOnly?{materialDigest:hash(item.requirementContext)}:{})}));
  }
  async performAction(s,action,context) {
    let writerStarted=false;
    try {
      check(['comment','state-transition','node-transition'].includes(action.kind),'unsupported_action');
      const item=await this.read(s,action.objectId,action.objectType);
      check(item.state===action.expectedRemoteState&&action.providerData?.remoteVersion===item.actionEvidence.version&&action.providerData.detailDigest===item.actionEvidence.digest,'revision_changed');
      const options=await this.availableActions(s,item),matches=options.filter(o=>o.kind===action.kind&&o.optionId===action.providerData.optionId);
      check(matches.length===1&&matches[0].available===true&&hash(matches[0])===hash(action.providerData),'action_changed');
      const option=matches[0];
      if(action.kind==='comment')check(typeof action.payload?.body==='string'&&action.payload.body.includes(`[god-action:${action.id}]`)&&hash({body:action.payload.body})===action.payloadHash,'comment_payload');
      check(typeof context?.beforeWrite==='function'&&context.beforeWrite()===undefined,'lifecycle_guard');
      writerStarted=true;
      if(action.kind==='comment') {
        const response=await this.command(s,['comment','add'],{project_key:s.container,work_item_id:action.objectId,action:'create',content:action.payload.body});
        check(response?.action==='create'&&response.success===true,'write_response');
        const found=await this.findActionComment(s,action);check(found,'write_unverified');return {remoteId:found.id};
      }
      await this.command(s,['workflow',action.kind==='state-transition'?'transition-state':'transition'],{project_key:s.container,work_item_id:action.objectId,...(action.kind==='state-transition'?{transition_id:option.transitionId}:{node_id:option.nodeId,action:option.action})});
      return {};
    }catch(error){if(!writerStarted)throw new SourceActionNotSentError(error);throw error;}
  }
  async findActionComment(s,action) {
    await this.detail(s,action.objectId,action.objectType);
    const b=budget(),ids=new Set(),matches=[];let total,pageSize,pages,received=0;
    for(let page=1;page<=s.maxPages;page++) {
      const r=await this.business(s,'comment','list',{project_key:s.container,work_item_id:action.objectId,page_num:page});b.add(r);
      check(Array.isArray(r?.comments)&&r.pagination,'comment_protocol');const p=r.pagination;
      const n=integer(p.total),size=integer(p.page_size),last=integer(p.total_pages);
      check(integer(p.page_num)===page&&n>=0&&size>0&&last===Math.ceil(n/size)&&(total===undefined||total===n&&pageSize===size&&pages===last),'pagination');
      total=n;pageSize=size;pages=last;check(pages<=s.maxPages,'page_budget');
      check(r.comments.length===Math.min(pageSize,total-received),'comment_incomplete');
      for(const comment of r.comments) {
        const id=identity(comment.comment_id);check(!ids.has(id),'unstable_pagination');ids.add(id);received++;
        check(typeof comment.creator==='string'&&typeof comment.content==='string'&&typeof comment.created_at==='string'&&typeof comment.file_url==='string','comment_protocol');
        const bodies=[comment.content,...(comment.content.endsWith('\n')?[comment.content.slice(0,-1)]:[])];
        const exact=bodies.some(body=>body.includes(`[god-action:${action.id}]`)&&hash({body})===action.payloadHash);
        const expectedId=action.remoteId??action.observedRemoteId;
        if(expectedId===id&&comment.creator!==s.account)throw fail('response_author');
        if((!expectedId||expectedId===id)&&comment.creator===s.account&&exact)matches.push({id,author:comment.creator});
      }
      if(page>=Math.max(1,pages)){check(received===total,'comment_incomplete');await this.detail(s,action.objectId,action.objectType);return matches.length===1?matches[0]:undefined;}
    }throw fail('page_budget');
  }
  async reconcileAction(s,action) {
    await this.authenticate(s);if(action.kind==='comment'){const found=await this.findActionComment(s,action);return found?{state:'delivered',verified:true,remoteId:found.id,author:found.author,payloadHash:action.payloadHash,correlatedActionId:action.id}:{state:'unknown'};}const detail=await this.detail(s,action.objectId,action.objectType);
    if(action.kind==='state-transition'&&detail.work_item_attribute.work_item_mod==='状态流'&&detail.work_item_attribute.work_item_status.key===action.providerData.stateKey)return {state:'state_satisfied',verified:true,goal:{kind:action.kind,stateKey:action.providerData.stateKey}};
    if(action.kind==='node-transition'&&detail.work_item_attribute.work_item_mod==='节点流'&&action.providerData.action==='confirm') {
      const nodes=await this.paged(s,'workflow','get-node',{project_key:s.container,work_item_id:action.objectId,node_id_list:['_all'],field_key_list:['_all']},'list',budget());
      const matches=nodes.filter(n=>n.basic?.node_key===action.providerData.nodeId);
      if(matches.length===1&&matches[0].basic.status==='finished')return {state:'state_satisfied',verified:true,goal:{kind:action.kind,nodeId:action.providerData.nodeId,action:'confirm'}};
    }
    return {state:'unknown'};
  }
}
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const integer=value=>{const n=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;check(Number.isSafeInteger(n),'integer');return n;};
const identity=value=>{check(typeof value==='string'&&/^[1-9][0-9]*$/.test(value)||Number.isSafeInteger(value)&&value>0,'object_id');return String(value);};
function budget() {let bytes=0,facts=0;return {add(value,count=0){bytes+=Buffer.byteLength(JSON.stringify(value));facts+=count;check(bytes<=262144,'item_budget');check(facts<=1000,'fact_budget');}};}

function creationTimeMatches(text,milliseconds) {
  if(typeof text!=='string'||!Number.isSafeInteger(milliseconds))return false;
  const match=text.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,3}))?(?:Z|[+-]\d{2}:\d{2})$/);
  if(!match)return false;
  const time=Date.parse(text);if(!Number.isSafeInteger(time))return false;
  const precision=match[1]?10**(3-match[1].length):1000;
  return Math.floor(time/precision)===Math.floor(milliseconds/precision);
}
