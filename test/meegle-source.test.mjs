import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { sourceConfig } from '../src/config.mjs';
import { MeegleSource, parseMeegleJson } from '../src/sources/meegle.mjs';
const source={cliPath:'/opt/meegle',profile:'bound',host:'project.feishu.cn',account:'user-key',container:'space',types:['custom-defect'],maxPages:3,maxItems:100};
function fixture(responses){const calls=[];const provider=new MeegleSource({cli:async(path,args,options)=>{calls.push({path,args,options});const r=responses.shift();if(r instanceof Error)throw r;return typeof r==='string'?r:JSON.stringify(r);}});return {provider,calls};}
test('Meegle JSON retains exact int64 identities without changing ordinary numeric pagination',()=>{
  const r=parseMeegleJson('{"id":1234567890123456789,"count":50,"estimate":1.5,"text":"1234567890123456789","nested":[-1234567890123456789]}');
  assert.equal(r.id,'1234567890123456789');assert.equal(r.count,50);assert.equal(r.estimate,1.5);assert.equal(r.text,'1234567890123456789');assert.equal(r.nested[0],'-1234567890123456789');
  assert.throws(()=>parseMeegleJson('{"id":1.234567890123456789e18}'),{code:'json_precision'});
  assert.throws(()=>parseMeegleJson('{broken'),{code:'json'});
});
test('auth status and user me use the same explicit profile and bounded argv transport',async()=>{
  const {provider,calls}=fixture([{authenticated:true,host:'PROJECT.FEISHU.CN.'},{user_key:'user-key',open_id:'wrong-im-id'}]);
  assert.deepEqual(await provider.authenticate(source),{host:source.host,account:'user-key'});
  assert.deepEqual(calls.map(c=>c.args),[['--profile','bound','auth','status','--format','json'],['--profile','bound','user','me','--format','json']]);
  assert.ok(calls.every(c=>c.path===source.cliPath&&c.options.json===false&&c.options.maxBytes<=1048576&&c.options.timeoutMs<=15000));
});
test('confirmed host or stable subject changes are identity conflicts, not profile identity',async()=>{
  for(const responses of [[{authenticated:true,host:'meegle.com'}],[{authenticated:true,host:source.host},{user_key:'other'}]]){
    const {provider}=fixture(responses);await assert.rejects(provider.authenticate(source),{code:'identity_changed'});
  }
});
test('unverified identity and transport errors never impersonate identity conflicts',async()=>{
  for(const responses of [[{authenticated:false,host:source.host}],[{authenticated:true,host:source.host},{open_id:'im-user'}],[{authenticated:true,host:source.host},{user_key:42}],[Object.assign(new Error('transport'),{code:'timeout'})]]){
    const {provider}=fixture(responses);await assert.rejects(provider.authenticate(source),e=>e.code!=='identity_changed');
  }
});
test('invalid argv scope rejects before running a process',async()=>{
  for(const patch of [{profile:'bad\0profile'},{cliPath:'meegle'},{host:'https://project.feishu.cn'},{container:'space` WHERE true'},{types:['bad`type']}]){
    const {provider,calls}=fixture([]);await assert.rejects(provider.authenticate({...source,...patch}));assert.equal(calls.length,0);
  }
});

// Synthetic values, using only the structures captured in the sanitized CLI samples.
const bound={...source,filters:{states:['active']}};
const fields={list:[{field_key:'description',field_type:'multi-text'},{field_key:'name',field_type:'_name'},{field_key:'work_item_status',field_type:'_work_item_status',option:[{option_id:'active'},{option_id:'done'}]}],pagination:{page_num:1,total:3,has_more:false}};
function detail(id='123',type='custom-defect',mod='状态流') {return {work_item_attribute:{owned_project:{key:'space'},work_item_type:{key:type},work_item_id:id,work_item_mod:mod,work_item_name:'Synthetic requirement',update_time:'2026-01-01T00:00:00Z',work_item_status:{key:'active'},updated_by:{key:'trusted'},create_by:{key:'trusted'}},work_item_fields:[{key:'description',value:'Synthetic body'}],work_item_current_node:[{id:'node-a'}]};}
const emptyComments={comments:[],pagination:{page_num:1,page_size:20,total:0,total_pages:0}};
function runtime(overrides={}) {const calls=[];const provider=new MeegleSource({cli:async(path,args,options)=>{
  assert.equal(path,bound.cliPath);assert.equal(options.json,false);assert.equal(args[1],'bound');calls.push(args);
  const key=args.slice(2,4).join(' '),idx=args.indexOf('--params'),params=idx<0?{}:JSON.parse(args[idx+1]);
  let response;
  if(overrides[key])response=await overrides[key](params,calls);
  else if(key==='auth status')response={authenticated:true,host:bound.host};
  else if(key==='user me')response={user_key:bound.account};
  else if(key==='workitem meta-types')response={list:[{type_key:'custom-defect'}]};
  else if(key==='workitem meta-fields')response=fields;
  else if(key==='workitem get')response=detail(params.work_item_id);
  else if(key==='workitem list-op-records')response={op_records:[],has_more:false,start_from:'',total:0};
  else if(key==='comment list')response=emptyComments;
  else throw new Error('Unexpected command '+key);
  return JSON.stringify(response);
}});return {provider,calls};}
test('direct read validates actual project/type and carries unattributed body with stable business key',async()=>{
  const {provider,calls}=runtime();const item=await provider.read(bound,'123','custom-defect');
  assert.equal(item.facts[0].actor,'meegle:unattributed');assert.equal(item.body,'Synthetic body');assert.equal(typeof item.version,'string');
  assert.ok(calls.some(a=>a.includes('meta-fields')&&JSON.parse(a[a.indexOf('--params')+1]).work_item_type==='custom-defect'));
  for(const patch of [d=>d.work_item_attribute.owned_project.key='other',d=>d.work_item_attribute.work_item_type.key='other']){
    const r=runtime({'workitem get':()=>{const d=detail();patch(d);return d;}});await assert.rejects(r.provider.read(bound,'123','custom-defect'),{code:'object_scope'});
  }
});
test('node flow needs no state field; absent description is empty and wiki is never fetched',async()=>{
  const {provider}=runtime({'workitem meta-fields':()=>({...fields,list:fields.list.slice(0,2),pagination:{page_num:1,total:2,has_more:false}}),'workitem get':()=>{const d=detail('123','custom-defect','节点流');delete d.work_item_fields;return d;}});
  const item=await provider.read(bound,'123','custom-defect');assert.equal(item.body,'');
});
test('missing states and ambiguous fields reject',async()=>{
  for(const [key,response,code] of [['workitem meta-fields',{...fields,list:[...fields.list,{...fields.list[0],field_type:'different'}],pagination:{page_num:1,total:4,has_more:false}},'ambiguous_metadata'],['workitem meta-fields',{...fields,list:fields.list.slice(0,2),pagination:{page_num:1,total:2,has_more:false}},'state_metadata']]){
    const {provider}=runtime({[key]:()=>response});await assert.rejects(provider.read(bound,'123','custom-defect'),{code});
  }
});
function query(ids,{first=true,total=ids.length}={}) {return {data:{'1':ids.map(id=>({moql_field_list:[{key:'work_item_id',value_type:'long_value',value:{long_value:id}}]}))},list:first?[{count:total,group_infos:[{group_id:'1'}]}]:null,session_id:first?'session-token':null};}
test('scan uses full FROM and explicit SELECT, session-only followup; preserves int64 and all 51 details',async()=>{
  const ids=Array.from({length:51},(_,i)=>String(9000000000000000000n+BigInt(i)));
  const {provider,calls}=runtime({'workitem query':p=>{if(p.mql){assert.equal(p.mql,"SELECT `work_item_id` FROM `space`.`custom-defect` WHERE (`work_item_status` = '<id:active>')");return query(ids.slice(0,50),{total:51});}assert.deepEqual(p,{project_key:'space',session_id:'session-token',group_pagination_list:[{group_id:'1',page_num:2}]});return query(ids.slice(50),{first:false});}});
  const r=await provider.scan(bound);assert.equal(r.complete,true);assert.equal(r.items.length,51);assert.equal(r.items[50].id,ids[50]);assert.equal(calls.filter(a=>a[3]==='query').length,2);
});
test('empty scan succeeds; budget, repeated IDs, partial details and short pages cannot commit a batch',async()=>{
  let r=runtime({'workitem query':()=>query([])});assert.equal((await r.provider.scan(bound)).items.length,0);
  for(const overrides of [{'workitem query':()=>query(['1','1'])},{'workitem query':()=>query(['1'],{total:51})},{'workitem query':()=>query(['1']),'workitem get':()=>({})}]){
    r=runtime(overrides);await assert.rejects(r.provider.scan(bound));
  }
  r=runtime({'workitem query':()=>query([],{total:101})});await assert.rejects(r.provider.scan(bound),{code:'item_budget'});
});
test('read detects detail changes, total-byte overflow and identity change during collection',async()=>{
  let count=0;
  let r=runtime({'workitem get':()=>{const d=detail();d.work_item_attribute.work_item_name=String(count++);return d;}});await assert.rejects(r.provider.read(bound,'123','custom-defect'),{code:'revision_changed'});
  r=runtime({'workitem get':()=>{const d=detail();d.work_item_fields[0].value='x'.repeat(262144);return d;}});await assert.rejects(r.provider.read(bound,'123','custom-defect'),{code:'item_budget'});
  count=0;r=runtime({'user me':()=>({user_key:count++>1?'other':bound.account})});await assert.rejects(r.provider.read(bound,'123','custom-defect'),{code:'identity_changed'});
});
test('state capabilities preserve exact transition IDs and explicitly mark unfinished required fields',async()=>{
  const {provider}=runtime({'workflow list-state-transitions':()=>({state_key:'active',transition:[{id:'9000000000000000001',state_key:'done'},{id:'9000000000000000002',state_key:'waiting'}]}),'workflow list-state-required':p=>({form_items:[{class:'field',key:'resolution',finished:p.state_key==='done'}]})});
  const item=await provider.read(bound,'123','custom-defect'),actions=await provider.availableActions(bound,item);
  assert.equal(actions.filter(o=>o.kind==='state-transition').length,2);const transitions=actions.filter(o=>o.kind==='state-transition');assert.equal(transitions[0].transitionId,'9000000000000000001');assert.equal(transitions[0].available,true);assert.equal(transitions[1].available,false);assert.notEqual(transitions[0].optionId,transitions[1].optionId);assert.equal(typeof provider.performAction,'function');
});
test('node capabilities use current doing node_key, not node_uuid; unknown required protocol refuses',async()=>{
  const routes={'workitem get':()=>detail('123','custom-defect','节点流'),'workflow get-node':()=>({list:[{basic:{node_key:'node-a',node_uuid:'uuid-a',status:'doing'}},{basic:{node_key:'node-b',status:'not_started'}}],pagination:{page_num:1,total:2,has_more:false}}),'workflow list-state-required':()=>({form_items:[],node_fields:[{field_key:'owner',finished:true}]})};
  let {provider}=runtime(routes);let item=await provider.read(bound,'123','custom-defect');const actions=(await provider.availableActions(bound,item)).filter(o=>o.kind==='node-transition');assert.equal(actions.length,1);assert.equal(actions[0].nodeId,'node-a');assert.equal(actions[0].action,'confirm');
  ({provider}=runtime({...routes,'workflow list-state-required':()=>({form_items:[{key:'missing-flag'}]})}));item=await provider.read(bound,'123','custom-defect');await assert.rejects(provider.availableActions(bound,item),{code:'required_protocol'});
});
test('close cancels the owned transport and prevents future subprocesses',async()=>{const {provider,calls}=runtime();provider.close();await assert.rejects(provider.scan(bound),{code:'cancelled'});assert.equal(calls.length,0);});

test('only exact latest title operation proves title actor; description never inherits it',async()=>{
  const op=(time,name='Synthetic requirement',actor='trusted')=>({op_record_module:'field_mod',operation_type:'modify',operation_time:time,operator_type:'user',operator:actor,project_key:'space',work_item_id:'123',work_item_type_key:'custom-defect',record_contents:[{object:{object_type:'field',object_value:'name'},object_property:null,new:[name],old:['old title']}]});
  for(const [rows,actor] of [[[op(10)],'trusted'],[[op(10),op(11,'different','stranger')],'meegle:unattributed'],[[op(10),op(10)],'meegle:unattributed'],[[],'meegle:unattributed']]){
    const {provider}=runtime({'workitem list-op-records':()=>({op_records:rows,has_more:false,total:rows.length})});
    const item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[1].actor,actor);assert.equal(item.facts[0].actor,'meegle:unattributed');
  }
});

test('configuration cannot elevate unattributed Meegle content to trusted input',()=>{
  const s={...bound,id:'test-meegle',provider:'meegle',enabled:true,project:'local',agent:'codex',mode:'write',initialSync:'baseline',pollIntervalSeconds:60,trustedActors:['meegle:unattributed']};
  assert.throws(()=>sourceConfig(s,{local:'/tmp'}),/信任主体/);
});

test('Meegle ignores comments and their overall timestamp/editor changes without invalidating evidence',async()=>{
  let count=0;const {provider,calls}=runtime({'comment list':()=>{throw new Error('comments are outside scope');},'workitem get':()=>{const d=detail();d.work_item_attribute.update_time=count++?'2026-01-01T00:00:01Z':'2026-01-01T00:00:00Z';d.work_item_attribute.updated_by={key:String(count)};return d;}});
  const first=await provider.read(bound,'123','custom-defect'),second=await provider.read(bound,'123','custom-defect');assert.deepEqual(first.actionEvidence,second.actionEvidence);assert.deepEqual(first.facts,second.facts);assert.equal(first.version,second.version);assert.equal(calls.some(a=>a[2]==='comment'),false);
});

test('node context changes remain visible business facts',async()=>{
  let current='node-a';const {provider}=runtime({'workitem get':()=>{const d=detail('123','custom-defect','节点流');d.work_item_current_node=[{id:current}];return d;}});
  const first=await provider.read(bound,'123','custom-defect');current='node-b';const second=await provider.read(bound,'123','custom-defect');assert.notEqual(first.facts[2].businessKey,second.facts[2].businessKey);assert.notDeepEqual(first.actionEvidence,second.actionEvidence);
});

test('the same field-scoped protocol attributes description only on exact string equality',async()=>{
  const op={op_record_module:'field_mod',operation_type:'modify',operation_time:123,operator_type:'user',operator:'description-editor',project_key:'space',work_item_id:'123',work_item_type_key:'custom-defect',record_contents:[{object:{object_type:'field',object_value:'description'},object_property:null,new:['Synthetic body'],old:['previous body']}]};
  const {provider}=runtime({'workitem list-op-records':()=>({op_records:[op],has_more:false,total:1})});
  const item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'description-editor');assert.equal(item.facts[1].actor,'meegle:unattributed');
  op.record_contents[0].new=['<p>Synthetic body</p>'];assert.equal((await provider.read(bound,'123','custom-defect')).facts[0].actor,'meegle:unattributed');
});

const actualEmptyQuery=JSON.parse(readFileSync(new URL('./fixtures/meegle/empty-query.json',import.meta.url),'utf8'));
test('sampled empty MQL response completes without fetching a detail or another page',async()=>{
  const {provider,calls}=runtime({'workitem query':()=>actualEmptyQuery});
  assert.deepEqual(await provider.scan(bound),{complete:true,items:[],checkpoint:{kind:'full-scan-v1'}});
  assert.equal(calls.filter(a=>a[2]==='workitem'&&a[3]==='query').length,1);
  assert.equal(calls.some(a=>a[2]==='workitem'&&a[3]==='get'),false);
});
test('null-list MQL response only proves empty for the exact complete empty protocol',async()=>{
  for(const patch of [{data:{'1':[]}},{data:{'1':[{}]}},{data:[]},{data:null},{session_id:null},{session_id:''},{session_id:'  '},{session_id:'bad\0token'},{session_id:42},{extra_info:{}},{search_status_info:{}},{error:'denied'},{message:'partial'}]){
    const {provider}=runtime({'workitem query':()=>({...actualEmptyQuery,...patch})});
    await assert.rejects(provider.scan(bound),{code:'query_protocol'});
  }
  for(const key of ['data','session_id','extra_info','search_status_info']){
    const response={...actualEmptyQuery};delete response[key];
    const {provider}=runtime({'workitem query':()=>response});await assert.rejects(provider.scan(bound),{code:'query_protocol'});
  }
});

test('empty result for one type does not truncate remaining configured types',async()=>{
  const {provider}=runtime({'workitem meta-types':()=>({list:[{type_key:'custom-defect'},{type_key:'custom-feature'}]}),'workitem query':p=>p.mql.includes('custom-defect')?actualEmptyQuery:query(['123']),'workitem get':p=>detail(p.work_item_id,'custom-feature')});
  const result=await provider.scan({...bound,types:['custom-defect','custom-feature']});assert.equal(result.items.length,1);assert.equal(result.items[0].type,'custom-feature');
});

test('new items use scoped complete creation evidence only when no later field mutation exists',async()=>{
  const createTime=Date.parse('2026-01-01T00:00:00Z');
  const create={op_record_module:'work_item_mod',operation_type:'create',operator_type:'user',operator:'creator',operation_time:createTime+352,project_key:'space',work_item_id:'123',work_item_type_key:'custom-defect',record_contents:[{object:{object_type:'work_item',object_value:'123'},new:[],old:[]}]};
  const edited={op_record_module:'field_mod',operation_type:'modify',operator_type:'user',operator:'other',operation_time:createTime+353,project_key:'space',work_item_id:'123',work_item_type_key:'custom-defect',record_contents:[{object:{object_type:'field',object_value:'description'},object_property:null,new:['different body'],old:['initial body']}]};
  let rows=[create],createdText='2026-01-01T00:00:00Z';const {provider}=runtime({'workitem get':()=>{const d=detail();d.work_item_attribute.create_by={key:'creator'};d.work_item_attribute.create_time=createdText;return d;},'workitem list-op-records':()=>({op_records:rows,has_more:false,total:rows.length})});
  let item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'creator');assert.equal(item.facts[1].actor,'creator');
  rows=[create,edited];item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'meegle:unattributed');assert.equal(item.facts[1].actor,'creator');
  for(const patch of [{operator:'different'},{operation_time:createTime-1},{record_contents:[{object:{object_type:'work_item',object_value:'999'}}]}]) {rows=[{...create,...patch}];item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'meegle:unattributed');}
  rows=[create,create];item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'meegle:unattributed');
  rows=[create];for(const text of ['2026-01-01T00:00:00','2026-01-01T00:00:00.000Z']){createdText=text;item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'meegle:unattributed');}
});

test('state scan compiles only the configured matching states including node flow without status metadata',async()=>{
 const {provider}=runtime({'workitem meta-fields':()=>({...fields,list:fields.list.slice(0,2),pagination:{page_num:1,total:2,has_more:false}}),'workitem query':p=>{assert.equal(p.mql,"SELECT `work_item_id` FROM `space`.`custom-defect` WHERE (`work_item_status` = '<id:active>' OR `work_item_status` = '<id:owner''s-state>')");assert.equal(p.mql.includes('LIMIT'),false);return actualEmptyQuery;}});
 assert.equal((await provider.scan({...bound,filters:{states:['active',"owner's-state"]},maxItems:1})).items.length,0);
});

test('first filling an empty field has exact latest actor proof with an empty old-value array',async()=>{
  const change={object:{object_type:'field',object_value:'description'},object_property:null,new:['Synthetic body'],old:[]};
  const operation={op_record_module:'field_mod',operation_type:'modify',operation_time:123,operator_type:'user',operator:'first-editor',project_key:'space',work_item_id:'123',work_item_type_key:'custom-defect',record_contents:[change]};
  const {provider}=runtime({'workitem list-op-records':()=>({op_records:[operation],has_more:false,total:1})});
  const item=await provider.read(bound,'123','custom-defect');assert.equal(item.facts[0].actor,'first-editor');assert.equal(item.facts[0].version,123);
  for(const [old,expected] of [[['previous'],'first-editor'],[[],'first-editor'],[['one','two'],'meegle:unattributed'],[[42],'meegle:unattributed'],[[null],'meegle:unattributed'],[null,'meegle:unattributed'],[undefined,'meegle:unattributed'],['previous','meegle:unattributed']]){
    change.old=old;const observed=await provider.read(bound,'123','custom-defect');assert.equal(observed.facts[0].actor,expected);
  }
  change.old=[];change.new=['different text'];assert.equal((await provider.read(bound,'123','custom-defect')).facts[0].actor,'meegle:unattributed');
});

async function stateActionRuntime(overrides={}) {
  let state='active',writes=0;
  const routes={'workitem get':p=>{const d=detail(p.work_item_id);d.work_item_attribute.work_item_status.key=state;return d;},'workflow list-state-transitions':()=>({state_key:state,transition:[{id:'9000000000000000001',state_key:'done',state_name:'Completed'}]}),'workflow list-state-required':()=>({form_items:[]}), 'workflow transition-state':p=>{assert.equal(p.transition_id,'9000000000000000001');writes++;state='done';return {};},...overrides};
  const {provider,calls}=runtime(routes),item=await provider.read(bound,'123','custom-defect'),option=(await provider.availableActions(bound,item)).find(o=>o.kind==='state-transition');
  const action={id:'action',kind:'state-transition',objectId:'123',objectType:'custom-defect',expectedRemoteState:'active',providerData:option,payload:{},payloadHash:'payload-hash'};
  return {provider,calls,action,writes:()=>writes,setState:s=>{state=s;}};
}
test('Meegle state writer calls final owner guard then exact transition and only proves target satisfaction',async()=>{
  const f=await stateActionRuntime();let guarded=0;
  assert.deepEqual(await f.provider.performAction(bound,f.action,{beforeWrite:()=>{assert.equal(f.writes(),0);guarded++;}}),{});assert.equal(guarded,1);assert.equal(f.writes(),1);
  assert.deepEqual(await f.provider.reconcileAction(bound,f.action),{state:'state_satisfied',verified:true,goal:{kind:'state-transition',stateKey:'done'}});
});
test('Meegle invalid option, missing owner guard, changed source and required field stop before writer',async()=>{
  for(const problem of ['option','guard','source','required']){
    let unfinished=false;const f=await stateActionRuntime({'workflow list-state-required':()=>({form_items:unfinished?[{key:'resolution',finished:false}]:[]})});
    if(problem==='option')f.action.providerData.optionId='state:wrong';if(problem==='source')f.setState('done');if(problem==='required')unfinished=true;
    await assert.rejects(f.provider.performAction(bound,f.action,problem==='guard'?{}:{beforeWrite:()=>{}}),e=>e.nonExecutionProof==='provider_preflight_before_writer');assert.equal(f.writes(),0);
  }
});
test('Meegle writer timeout remains unbranded and failed target readback remains unknown',async()=>{
  const f=await stateActionRuntime({'workflow transition-state':()=>{throw Object.assign(new Error('timeout'),{code:'timeout'});}});
  await assert.rejects(f.provider.performAction(bound,f.action,{beforeWrite:()=>{}}),e=>e.code==='timeout'&&!e.nonExecutionProof);
  assert.deepEqual(await f.provider.reconcileAction(bound,f.action),{state:'unknown'});
});
test('Meegle node writer uses node_key and confirm; readback proves only that exact node finished',async()=>{
  let status='doing',writes=0;
  const {provider}=runtime({'workitem get':()=>detail('123','custom-defect','节点流'),'workflow get-node':()=>({list:[{basic:{node_key:'node-a',node_uuid:'uuid-a',status}}],pagination:{page_num:1,total:1,has_more:false}}),'workflow list-state-required':()=>({form_items:[]}),'workflow transition':p=>{assert.deepEqual(p,{project_key:'space',work_item_id:'123',node_id:'node-a',action:'confirm'});writes++;status='finished';return {};}});
  const item=await provider.read(bound,'123','custom-defect'),option=(await provider.availableActions(bound,item)).find(o=>o.kind==='node-transition'),action={kind:'node-transition',objectId:'123',objectType:'custom-defect',expectedRemoteState:item.state,providerData:option};
  await provider.performAction(bound,action,{beforeWrite:()=>{}});assert.equal(writes,1);assert.deepEqual(await provider.reconcileAction(bound,action),{state:'state_satisfied',verified:true,goal:{kind:'node-transition',nodeId:'node-a',action:'confirm'}});
  assert.deepEqual(await provider.reconcileAction(bound,{...action,providerData:{...option,nodeId:'another'}}),{state:'unknown'});
});

const commentSuccess=JSON.parse(readFileSync(new URL('./fixtures/meegle/comment-add-success.json',import.meta.url),'utf8'));
const nonemptyComment=JSON.parse(readFileSync(new URL('./fixtures/meegle/comment-list-nonempty.json',import.meta.url),'utf8'));
async function commentRuntime(variants={}) {
  const {createHash}=await import('node:crypto');let writes=0;const id='nonce-test',body=`Synthetic exact comment\n\n[god-action:${id}]`,payloadHash=createHash('sha256').update(JSON.stringify({body})).digest('hex');
  const response=structuredClone(nonemptyComment);response.comments[0].content=body+'\n';response.comments[0].creator=bound.account;
  const {provider,calls}=runtime({'workflow list-state-transitions':()=>({state_key:'active',transition:[]}), 'comment add':p=>{writes++;assert.deepEqual(p,{project_key:'space',work_item_id:'123',action:'create',content:body});return commentSuccess;},'comment list':()=>response,...variants});
  const item=await provider.read(bound,'123','custom-defect'),option=(await provider.availableActions(bound,item)).find(o=>o.kind==='comment');
  return {provider,calls,response,writes:()=>writes,action:{id,kind:'comment',objectId:'123',objectType:'custom-defect',expectedRemoteState:'active',providerData:option,payload:{body},payloadHash}};
}
test('Meegle comment add success without ID requires unique full readback; one transport LF is accepted',async()=>{
  const f=await commentRuntime();assert.equal(f.calls.some(a=>a[2]==='comment'),false);let guards=0;
  const result=await f.provider.performAction(bound,f.action,{beforeWrite:()=>{guards++;assert.equal(f.writes(),0);}});
  assert.deepEqual(result,{remoteId:'8000000000000000101'});assert.equal(f.writes(),1);assert.equal(guards,1);
  const observed=await f.provider.reconcileAction(bound,{...f.action,remoteId:result.remoteId});assert.equal(observed.state,'delivered');assert.equal(observed.author,bound.account);assert.equal(observed.correlatedActionId,f.action.id);
  delete f.action.payload;assert.equal((await f.provider.reconcileAction(bound,f.action)).state,'delivered');
});
test('comment exact proof rejects forged authors, duplicate matches, arbitrary whitespace and changed body',async()=>{
  for(const problem of ['author','duplicate','twoLF','space','body','nonce','rawProof']){
    const f=await commentRuntime(),c=f.response.comments[0];
    if(problem==='author')c.creator='foreign';if(problem==='rawProof'){c.creator='foreign';c.correlatedActionId=f.action.id;c.verified=true;c.payloadHash=f.action.payloadHash;}if(problem==='duplicate')f.response.comments.push({...c,comment_id:'8000000000000000102'});
    if(problem==='duplicate'){f.response.pagination.total=2;}
    if(problem==='twoLF')c.content+='\n';if(problem==='space')c.content+=' ';if(problem==='body')c.content=c.content.replace('exact','different');if(problem==='nonce')c.content=c.content.replace('nonce-test','foreign-action');
    assert.equal((await f.provider.reconcileAction(bound,f.action)).state,'unknown');
    await assert.rejects(f.provider.performAction(bound,f.action,{beforeWrite:()=>{}}),e=>e.code==='write_unverified'&&!e.nonExecutionProof);assert.equal(f.writes(),1);
  }
});
test('comment readback completes strict pagination before accepting a unique matching ID',async()=>{
  let f;f=await commentRuntime({'comment list':p=>{const response=structuredClone(f.response);response.pagination={page_num:p.page_num,page_size:1,total:2,total_pages:2};if(p.page_num===1){response.comments[0].content='unrelated';response.comments[0].comment_id='8000000000000000102';}return response;}});
  const result=await f.provider.performAction(bound,f.action,{beforeWrite:()=>{}});assert.equal(result.remoteId,'8000000000000000101');
  const bad=await commentRuntime({'comment list':()=>({comments:[],pagination:{page_num:1,page_size:20,total:1,total_pages:1}})});
  await assert.rejects(bad.provider.performAction(bound,bad.action,{beforeWrite:()=>{}}),e=>e.code==='comment_incomplete'&&!e.nonExecutionProof);assert.equal(bad.writes(),1);
});

test('comment full-read proof stops at page, duplicate-page and cumulative byte budgets',async()=>{
 for(const failure of ['page','duplicate','bytes']){
  let f;f=await commentRuntime({'comment list':p=>{
    const response=structuredClone(f.response);
    if(failure==='page'){response.pagination={page_num:1,page_size:1,total:4,total_pages:4};}
    if(failure==='duplicate'){response.pagination={page_num:p.page_num,page_size:1,total:2,total_pages:2};}
    if(failure==='bytes')response.comments[0].content='x'.repeat(262144);
    return response;
  }});
  await assert.rejects(f.provider.performAction(bound,f.action,{beforeWrite:()=>{}}),e=>e.code===(failure==='page'?'page_budget':failure==='duplicate'?'unstable_pagination':'item_budget')&&!e.nonExecutionProof);assert.equal(f.writes(),1);
 }
});

test('content-only reads ignore status and node churn but strict reads and real text changes still reject',async()=>{
 let count=0;
 const routes={'workitem get':()=>{const d=detail('123','custom-defect','节点流');d.work_item_attribute.work_item_status.key=++count%2?'open':'closed';d.work_item_current_node=[{node_key:'dev',owner:'person-'+count,status:count%2?'doing':'done'}];return d;}};
 const {provider}=runtime(routes);
 await assert.rejects(provider.read(bound,'123','custom-defect'),{code:'revision_changed'});
 assert.equal((await provider.read(bound,'123','custom-defect',{contentOnly:true})).id,'123');
 const changed=runtime({'workitem get':()=>{const d=detail();d.work_item_attribute.work_item_name='需求'+(++count);return d;}});
 await assert.rejects(changed.provider.read(bound,'123','custom-defect',{contentOnly:true}),{code:'revision_changed'});
});

test('CLI failures report only the fixed operation and exit code, never raw diagnostic data',async()=>{
 const secret='private-token-not-to-log';const provider=new MeegleSource({cli:async()=>{throw Object.assign(Error(secret),{code:'exit',exitCode:7});}});await assert.rejects(provider.command(source,['workitem','get'],{token:secret}),error=>error.code==='exit'&&error.exitCode===7&&/workitem get/.test(error.message)&&/退出码 7/.test(error.message)&&!error.message.includes(secret));provider.close();
});
