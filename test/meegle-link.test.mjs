import test from 'node:test';
import assert from 'node:assert/strict';
import {requirementLink} from '../src/sources/meegle-link.mjs';
const source={host:'project.feishu.cn',container:'space',types:['story']};
test('source links use the authoritative simple name and reverse-check the entire target',async()=>{
 const provider={business:async()=>({projects:[{project_key:'space',simple_name:'simple'}],pagination:{has_more:false}}),command:async(_s,args)=>{assert.deepEqual(args,['url','decode','--url','https://project.feishu.cn/simple/story/detail/42']);return{url_kind:'workitem_detail',host:'project.feishu.cn',simple_name:'simple',work_item_type:'story',work_item_id:'42'};}};
 assert.equal(await requirementLink(provider,source,'42','story'),'https://project.feishu.cn/simple/story/detail/42');provider.command=async()=>({url_kind:'chart_detail'});await assert.rejects(requirementLink(provider,source,'42','story'),{code:'source_link_unverified'});
 provider.business=async()=>({projects:[{project_key:'space',simple_name:'bad/path'}],pagination:{has_more:false}});await assert.rejects(requirementLink(provider,source,'42','story'),{code:'source_link_unverified'});
});

test('the real CLI transport passes offline decoder --url rather than unsupported JSON params',async()=>{
 const {MeegleSource}=await import('../src/sources/meegle.mjs');let decoded=false;
 const provider=new MeegleSource({cli:async(_path,args)=>{
  if(args.includes('auth'))return JSON.stringify({authenticated:true,host:'project.feishu.cn'});
  if(args.includes('user'))return JSON.stringify({user_key:'me'});
  if(args.includes('project'))return JSON.stringify({projects:[{project_key:'space',simple_name:'simple'}],pagination:{has_more:false}});
  assert.ok(args.includes('--url'));assert.ok(!args.includes('--params'));decoded=true;return JSON.stringify({url_kind:'workitem_detail',host:'project.feishu.cn',simple_name:'simple',work_item_type:'story',work_item_id:'42'});
 }});
 const url=await provider.requirementLink({...source,cliPath:'/opt/meegle',profile:'bound',account:'me'},'42','story');assert.equal(url,'https://project.feishu.cn/simple/story/detail/42');assert.equal(decoded,true);provider.close();
});
