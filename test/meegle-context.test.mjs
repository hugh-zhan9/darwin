import test from 'node:test';
import assert from 'node:assert/strict';
import {readRequirementContext} from '../src/sources/meegle-context.mjs';
const config={container:'space',types:['story'],maxPages:3};
function fixture(){
 const fact={title:'需求',body:'',state:'doing'};let detail={work_item_attribute:{owned_project:{key:'space'},work_item_type:{key:'story'},work_item_id:'42',work_item_name:'需求',work_item_status:{key:'doing'},work_item_mod:'节点流',role_members:[{members:[{key:'me',name:'本人'}]}]},work_item_fields:[{key:'prd',value:'https://example.test/prd'},{key:'bug',value:JSON.stringify({doc_text:'复现步骤'})}]};
 const provider={authenticate:async()=>{},paged:async(_s,r)=>r==='workitem'?[{field_key:'description',field_name:'描述',field_type:'multi-text'},{field_key:'prd',field_name:'需求文档',field_type:'link'},{field_key:'bug',field_name:'Bug描述',field_type:'multi-text'}]:[{basic:{node_key:'dev',name:'服务端研发',status:'doing'},schedule:{estimate_start_time:1000,estimate_finish_time:2000,is_delayed:true},assignees:{owners:[{user_key:'me',name:''}]},assignee_schedule_list:[{assignee:{user_key:'me'},schedule_info:{estimate_start_time:1100,estimate_finish_time:1900}}]}],business:async()=>detail};
 return{provider,fact,setDetail:v=>{detail=v;},detail};
}
test('real field keys provide PRD, rich bug description and per-person development schedules without dynamic delay data',async()=>{
 const f=fixture(),context=await readRequirementContext(f.provider,config,'42','story',f.fact);
 assert.deepEqual(context.documents[0].links,['https://example.test/prd']);assert.equal(context.descriptions.find(d=>d.key==='bug').text,'复现步骤');assert.equal(context.schedules.find(s=>s.key==='node:dev').people[0].name,'本人');assert.equal(context.schedules.find(s=>s.key==='person:dev:me').start,1100);assert.doesNotMatch(JSON.stringify(context),/is_delayed/);
});
test('material reads reject cross-source objects, changed text and incomplete fields; unsafe document links remain plain text',async()=>{
 const f=fixture();f.detail.work_item_attribute.owned_project.key='other';await assert.rejects(readRequirementContext(f.provider,config,'42','story',f.fact),{code:'object_scope'});
 f.detail.work_item_attribute.owned_project.key='space';f.detail.work_item_fields.push({key:'description',value:'changed'});await assert.rejects(readRequirementContext(f.provider,config,'42','story',f.fact),{code:'revision_changed'});f.detail.work_item_fields.pop();
 f.detail.next_page_token='more';await assert.rejects(readRequirementContext(f.provider,config,'42','story',f.fact),{code:'fields_incomplete'});delete f.detail.next_page_token;
 f.detail.work_item_fields[0].value='javascript:alert(1) https://user:password@example.test/private';assert.deepEqual((await readRequirementContext(f.provider,config,'42','story',f.fact)).documents[0].links,[]);
});

test('Markdown document links preserve balanced URL parentheses and drop the link wrapper',async()=>{
 const f=fixture();f.detail.work_item_fields[0].value='[PRD](https://example.test/prd) and [design](https://example.test/path_(v2))';const context=await readRequirementContext(f.provider,config,'42','story',f.fact);assert.deepEqual(context.documents[0].links,['https://example.test/prd','https://example.test/path_(v2)']);
});

test('the final Meegle writer rejects PRD changes observed after WorkItems preflight',async()=>{
 const {MeegleSource}=await import('../src/sources/meegle.mjs');const {createHash}=await import('node:crypto');
 const provider=new MeegleSource(),s={...config,manualOnly:true};let document='old',writes=0;
 const detail={work_item_attribute:{owned_project:{key:'space'},work_item_type:{key:'story'},work_item_id:'42',work_item_name:'需求',work_item_status:{key:'doing'},work_item_mod:'状态流'},work_item_fields:[]};
 provider.detail=async()=>detail;provider.requirementContext=async()=>({documents:[{key:'prd',name:'PRD',text:document,links:[]}],descriptions:[],schedules:[]});provider.read=async()=>provider.withRequirementContext(s,'42','story',{id:'42',type:'story',state:'doing',title:'需求',body:'',facts:[],actionEvidence:provider.evidence(detail)});
 provider.business=async()=>({state_key:'doing',transition:[]});provider.command=async()=>{writes++;throw Error('writer called');};
 const item=await provider.read(),option=(await provider.availableActions(s,item))[0],body='result [god-action:a]';const action={id:'a',kind:'comment',objectId:'42',objectType:'story',expectedRemoteState:'doing',providerData:option,payload:{body},payloadHash:createHash('sha256').update(JSON.stringify({body})).digest('hex')};
 document='new';await assert.rejects(provider.performAction(s,action,{beforeWrite(){}}),e=>e.nonExecutionProof==='provider_preflight_before_writer');assert.equal(writes,0);provider.close();
});

test('an assigned owner gets an editable personal row even before any dates exist; other people remain read-only',async()=>{
 const f=fixture();f.provider.paged=async(_s,r)=>r==='workitem'?[{field_key:'description',field_name:'描述',field_type:'multi-text'}]:[{basic:{node_key:'accept',name:'验收',status:'not_started'},assignees:{owners:[{user_key:'me'},{user_key:'other'}]},assignee_schedule_list:[{assignee:{user_key:'other'},schedule_info:{estimate_start_time:1000,estimate_finish_time:2000}}]}];
 const c=await readRequirementContext(f.provider,{...config,account:'me'},'42','story',f.fact),own=c.schedules.find(s=>s.personId==='me'),other=c.schedules.find(s=>s.personId==='other');assert.equal(own.editable,true);assert.equal(own.nodeId,'accept');assert.equal(own.start,null);assert.equal(other.editable,false);
});

test('development context tolerates status changes while still checking content and object identity',async()=>{
 const f=fixture();f.detail.work_item_attribute.work_item_status.key='other';
 await assert.rejects(readRequirementContext(f.provider,config,'42','story',f.fact),{code:'revision_changed'});
 assert.equal((await readRequirementContext(f.provider,config,'42','story',f.fact,{contentOnly:true})).documents.length,1);
 f.detail.work_item_attribute.work_item_name='new';await assert.rejects(readRequirementContext(f.provider,config,'42','story',f.fact,{contentOnly:true}),{code:'revision_changed'});
 f.detail.work_item_attribute.work_item_name=f.fact.title;f.detail.work_item_attribute.owned_project.key='other';await assert.rejects(readRequirementContext(f.provider,config,'42','story',f.fact,{contentOnly:true}),{code:'object_scope'});
});
