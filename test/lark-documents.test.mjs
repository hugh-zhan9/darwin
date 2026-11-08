import test from 'node:test';
import assert from 'node:assert/strict';
import {LarkDocuments,canonicalDocumentURL} from '../packages/god-integrations/lark-documents.mjs';
const url='https://tenant.feishu.cn/wiki/Abc123';
const context=links=>({documents:[{name:'PRD',links},{name:'立项',links:[url+'?from=project#section']} ]});
const page=(markdown,offset=0,total=Array.from(markdown).length,extra={})=>({ok:true,identity:'user',data:{doc_id:'actual-doc',title:'需求',markdown,offset,total_length:total,length:Buffer.byteLength(markdown),...extra}});

test('wiki links are deduplicated and read only through fixed user CLI arguments',async()=>{
 const calls=[],reader=new LarkDocuments({bin:process.execPath,cli:async(bin,args,options)=>{calls.push({bin,args,options});return page('正文😀');}}),docs=await reader.read(context([url]));assert.equal(calls.length,1);assert.deepEqual(docs[0].labels,['PRD','立项']);assert.equal(docs[0].status,'read');assert.equal(docs[0].markdown,'正文😀');assert.equal(docs[0].readLength,3);assert.deepEqual(calls[0].args.slice(0,8),['docs','+fetch','--doc',url,'--as','user','--format','json']);assert.equal(calls[0].options.maxBytes,1024*1024);
});
test('pagination uses Unicode characters rather than the CLI byte length',async()=>{
 const offsets=[],reader=new LarkDocuments({bin:process.execPath,cli:async(_b,args)=>{const offset=Number(args[args.indexOf('--offset')+1]);offsets.push(offset);return offset===0?page('中文😀',0,5):page('末尾',3,5);}}),docs=await reader.read({documents:[{links:[url]}]});assert.deepEqual(offsets,[0,3]);assert.equal(docs[0].markdown,'中文😀末尾');assert.equal(docs[0].status,'read');
});
test('foreign hosts, credentials, arguments and unsupported paths never invoke a CLI',async()=>{
 for(const bad of ['http://tenant.feishu.cn/wiki/abc','https://tenant.feishu.cn.evil.test/wiki/abc','https://user:secret@tenant.feishu.cn/wiki/a','https://tenant.feishu.cn:8443/wiki/a','https://tenant.feishu.cn/sheets/a','--help','file:///etc/passwd']){assert.equal(canonicalDocumentURL(bad),null);let calls=0;const docs=await new LarkDocuments({bin:process.execPath,cli:async()=>{calls++;}}).read({documents:[{links:[bad]}]});assert.equal(calls,0);assert.equal(docs[0].status,'unsupported');}
});
test('incomplete document budgets and failed pagination are never reported as a complete PRD',async()=>{
 const partial=await new LarkDocuments({bin:process.execPath,cli:async(_b,args)=>{const limit=Number(args[args.indexOf('--limit')+1]),offset=Number(args[args.indexOf('--offset')+1]);return page('中'.repeat(limit),offset,200000);}}).read({documents:[{links:[url]}]});assert.equal(partial[0].status,'partial');assert.equal(partial[0].readLength,120000);
 const wrong=await new LarkDocuments({bin:process.execPath,cli:async()=>page('a',1,2)}).read({documents:[{links:[url]}]});assert.equal(wrong[0].status,'failed');assert.equal(wrong[0].errorCode,'invalid_response');
 let n=0;const changed=await new LarkDocuments({bin:process.execPath,cli:async()=>++n===1?page('a',0,2):page('b',1,3)}).read({documents:[{links:[url]}]});assert.equal(changed[0].status,'failed');assert.equal(changed[0].markdown,undefined);
});
test('CLI errors and unexpected identity expose neither raw stderr nor document text',async()=>{
 const failed=await new LarkDocuments({bin:process.execPath,cli:async()=>{throw Object.assign(Error('Bearer do-not-log-this-secret'),{code:'exit'});}}).read({documents:[{links:[url]}]});assert.equal(failed[0].status,'failed');assert.doesNotMatch(JSON.stringify(failed),/Bearer|do-not-log/);
 const bot=await new LarkDocuments({bin:process.execPath,cli:async()=>({...page('private data'),identity:'bot'})}).read({documents:[{links:[url]}]});assert.equal(bot[0].status,'failed');assert.doesNotMatch(JSON.stringify(bot),/private data/);
 const missing=await new LarkDocuments({env:{PATH:''}}).read({documents:[{links:[url]}]});assert.equal(missing[0].errorCode,'cli_missing');
});
test('cancelled reads do not continue another document',async()=>{
 const controller=new AbortController();let calls=0;const reader=new LarkDocuments({bin:process.execPath,cli:async()=>{calls++;controller.abort();return page('late body');}});await assert.rejects(reader.read(context([url,'https://tenant.feishu.cn/docx/other']),{signal:controller.signal}),{code:'cancelled'});assert.equal(calls,1);
});
