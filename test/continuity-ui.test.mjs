import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const {createRoot}=await import('react-dom/client');
const folder=mkdtempSync('/tmp/darwin-continuity-ui-');symlinkSync(resolve('node_modules'),join(folder,'node_modules'));
buildSync({entryPoints:['packages/god-ui/sessions.jsx','packages/god-ui/continuity.jsx','packages/god-ui/projects.jsx'],outdir:folder,outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',packages:'external'});
const {SessionsPage}=await import(pathToFileURL(join(folder,'sessions.mjs'))),{ContinuityDetail,ContinuityPanel}=await import(pathToFileURL(join(folder,'continuity.mjs'))),{ProjectSettings}=await import(pathToFileURL(join(folder,'projects.mjs')));
test.after(()=>{rmSync(folder,{recursive:true,force:true});dom.window.close();});
const response=value=>({ok:true,json:async()=>value});
const button=name=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent===name);assert.ok(b,name);return b;};
const click=b=>act(async()=>b.click());
async function render(t,Component,props){const root=createRoot(document.getElementById('root'));await act(async()=>root.render(React.createElement(Component,props)));t.after(()=>act(async()=>root.unmount()));return root;}
async function change(selector,value){const input=document.querySelector(selector);assert.ok(input,selector);await act(async()=>{const prototype=input.tagName==='SELECT'?dom.window.HTMLSelectElement.prototype:dom.window.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(input,value);input.dispatchEvent(new dom.window.Event(input.tagName==='SELECT'?'change':'input',{bubbles:true}));});}
const row=()=>({logicalId:'logical',revision:'opaque-revision',ownerKind:'room',owner:{kind:'room',project:'p',backend:'codex',model:'fixed-model',mode:'read',memberId:'reviewer'},policy:{mode:'auto',thresholdPercent:80},contextHealth:{quality:'unknown',usedTokens:null,limitTokens:null,ratio:null},segments:[{epoch:0,nativeSessionId:'original-native',state:'ended'},{epoch:1,previousEpoch:0,nativeSessionId:'next-native',state:'active',materialState:'unknown'}],operation:{id:'op',state:'unknown',reason:'creation_unknown'},allowedActions:['inspect']});

test('rendered history discovery reads only explicit selection; page analysis keeps exact range/version and source',async t=>{
 const calls=[],instances=[{id:'instance',backend:'pi',kind:'sdk',source:'bundled',selected:true,installed:'installed',version:null,connection:'ready',authentication:'unverified',capabilities:{history:{status:'supported',reason:'metadata_only_reader'},resume:{status:'unverified'}}}],history={sessionRef:'ref',title:'External title',source:'sdk',activity:'unknown',readable:true,resumable:false,reason:'external_state_unverified'},page={bodyVersion:'version',coverage:{state:'partial',start:0,end:100,totalBytes:200,reason:'paged'},messages:[{role:'user',type:'message',text:'<script>UNTRUSTED</script>',sourceRef:'byte:0'}],nextCursor:'body-page-2'};
 globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);calls.push({url,body});if(url==='/api/agents/discovery')return response({instances,observedAt:1});if(url==='/api/sessions/entries')return response({entries:[]});if(url==='/api/sessions/continuity')return response({entries:[]});if(url==='/api/sessions/discover')return response({data:[history],complete:false,issues:['metadata_unreadable'],nextCursor:'catalog-next'});if(url==='/api/sessions/read')return response(body.cursor?{...page,coverage:{state:'complete',start:100,end:200,totalBytes:200},messages:[{role:'assistant',type:'tool_result',text:'selected second page',sourceRef:'byte:100'}],nextCursor:null}:page);if(url==='/api/sessions/analyze')return response({runId:'run',state:'unknown',bodyVersion:'version',coverage:{start:100,end:200,totalBytes:200},result:null});throw Error(url);};
 await render(t,SessionsPage,{projects:[{id:'p'}]});
 assert.equal(button('外部历史会话').getAttribute('aria-pressed'),'true');
 assert.match(document.querySelector('[aria-label="历史实例"] option:checked').textContent,/Pi · 内置 SDK（当前默认）/);
 assert.equal(calls.some(c=>c.url==='/api/sessions/read'||c.url==='/api/sessions/continuity'),false);
 await click(button('本机 Agent 状态'));
 assert.equal(button('本机 Agent 状态').getAttribute('aria-pressed'),'true');
 const diagnostics=document.querySelector('details');
 assert.equal(diagnostics.open,false);
 await click(diagnostics.querySelector('summary'));
 assert.equal(diagnostics.open,true);
 assert.match(diagnostics.textContent,/版本：未知/);
 assert.match(diagnostics.querySelector('dl').textContent,/原生恢复\s*未核实/);
 await click(button('上下文续接'));
 assert.equal(button('上下文续接').getAttribute('aria-pressed'),'true');
 assert.equal(calls.at(-1).url,'/api/sessions/continuity');
 assert.match(document.querySelector('.continuity-panel').textContent,/暂无可管理的会话/);
 await click(button('外部历史会话'));
 await click(button('读取历史目录'));assert.match(document.body.textContent,/部分历史目录可用/);assert.equal(calls.some(c=>c.url==='/api/sessions/read'),false);
 await click(button('读取正文'));
 assert.deepEqual(calls.at(-1),{url:'/api/sessions/read',body:{sessionRef:'ref'}});
 assert.match(document.body.textContent,/UNTRUSTED/);assert.equal(document.querySelector('script'),null);assert.equal(calls.some(c=>c.url==='/api/sessions/analyze'),false);
 const bodyDetails=document.querySelector('[aria-label="选中历史正文"] details');
 assert.equal(bodyDetails.open,false);
 await click(bodyDetails.querySelector('summary'));
 assert.equal(bodyDetails.open,true);
 assert.match(bodyDetails.textContent,/正文版本：version.*byte:0/s);
 await click(button('下一页正文'));assert.deepEqual(calls.filter(c=>c.url==='/api/sessions/read').at(-1).body,{sessionRef:'ref',expectedVersion:'version',cursor:'body-page-2'});
 await act(async()=>{button('分析选中内容').click();button('分析选中内容').click();});const analyze=calls.filter(c=>c.url==='/api/sessions/analyze');assert.equal(analyze.length,1);assert.deepEqual(analyze[0].body.range,{start:100,end:200});assert.equal(analyze[0].body.bodyVersion,'version');assert.ok(analyze[0].body.requestKey);
 const analysis=document.querySelector('[aria-label="历史分析结果"]');
 assert.equal(analysis.querySelector('.status').textContent,'结果待确认');
 assert.match(analysis.textContent,/分析尚未完成或暂无结果/);
 assert.equal([...document.querySelectorAll('button')].some(b=>b.textContent==='恢复到所选私聊'),false);
});
test('lost history response keeps original idempotency request instead of new analysis',async t=>{
 const calls=[];let lose=true;globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);if(url==='/api/agents/discovery')return response({instances:[{id:'i',backend:'codex',kind:'cli',capabilities:{}}]});if(url.endsWith('/entries')||url.endsWith('/continuity'))return response({entries:[]});if(url.endsWith('/discover'))return response({data:[{sessionRef:'ref',title:'record',readable:true}],issues:[],complete:true});if(url.endsWith('/read'))return response({bodyVersion:'v',messages:[{role:'user',type:'message',text:'body',sourceRef:'byte:0'}],coverage:{state:'complete',start:0,end:30,totalBytes:30}});if(url.endsWith('/analyze')){calls.push(body);if(lose)throw Error('lost');return response({runId:'original-run',state:'running',coverage:body.range});}throw Error(url);};
 await render(t,SessionsPage,{projects:[{id:'p'}]});await click(button('读取历史目录'));await click(button('读取正文'));await click(button('分析选中内容'));assert.match(document.body.textContent,/原分析请求结果未确认/);
 assert.equal(button('分析选中内容').matches(':disabled'),true);
 await click(button('分析选中内容'));assert.equal(calls.length,1);
 lose=false;await click(button('核实同一历史请求'));
 assert.equal(calls.length,2);assert.ok(calls[0].requestKey);assert.deepEqual(calls[0],calls[1]);
 assert.match(document.querySelector('[aria-label="历史分析结果"] details').textContent,/original-run/);
});
test('unknown continuity renders source quality, both native segments and only owner-allowed controls',async t=>{
 const calls=[];globalThis.fetch=async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return response(row());};
 await render(t,ContinuityDetail,{entry:row()});
 assert.match(document.body.textContent,/当前上下文占用：未知/);assert.doesNotMatch(document.body.textContent,/当前上下文占用：0/);
 assert.match(document.body.textContent,/权限 只读.*接棒状态：待核实 · 创建结果尚未确认/s);
 const details=document.querySelector('.continuity-detail details');
 assert.equal(details.open,false);
 await click(details.querySelector('summary'));
 assert.equal(details.open,true);
 assert.match(details.textContent,/上下文统计：未知.*来源 未报告.*creation_unknown/s);
 assert.deepEqual([...details.querySelectorAll('.session-record code')].map(code=>code.textContent),['original-native','next-native']);
 assert.deepEqual([...document.querySelectorAll('.continuity-detail fieldset button')].map(b=>b.textContent),['核实原操作','刷新状态']);
 await act(async()=>{button('核实原操作').click();button('核实原操作').click();});assert.equal(calls.length,1);assert.equal(calls[0].url,'/api/continuity/logical/actions');assert.equal(calls[0].body.expectedRevision,'opaque-revision');assert.equal(calls[0].body.action,'inspect');assert.ok(calls[0].body.requestKey);
});
test('historical enable and lost action replay keep opaque ownerRef, revision and exact request key',async t=>{
 const calls=[];let lose=true;globalThis.fetch=async(url,options)=>{const body=JSON.parse(options.body);calls.push({url,body});if(lose)throw Error('lost');return response({...row(),logicalId:null,state:'deferred',deferred:true,operation:null,segments:[],allowedActions:[]});};
 await render(t,ContinuityDetail,{entry:{...row(),logicalId:null,ownerRef:'opaque-owner',allowedActions:['enable']}});await change('select[aria-label="续接策略"]','notify');await click(button('显式启用此历史任务'));assert.match(document.body.textContent,/上次请求结果未确认/);
 assert.equal(button('显式启用此历史任务').matches(':disabled'),true);
 await click(button('显式启用此历史任务'));assert.equal(calls.length,1);
 lose=false;await click(button('核实同一请求'));
 assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0].body.ownerRef,'opaque-owner');assert.equal(calls[0].body.expectedRevision,'opaque-revision');assert.ok(calls[0].body.requestKey);assert.equal(calls[0].body.policy.mode,'notify');assert.doesNotMatch(JSON.stringify(calls[0]),/nativeSessionId|selector/);assert.match(document.body.textContent,/接棒状态：等待安全边界/);
});
for(const ownerKind of ['workflow','room'])test(ownerKind+' delivery panel queries original authorized owner entries and selected detail',async t=>{
 const calls=[];globalThis.fetch=async url=>{calls.push(url);return response(url.endsWith('/continuity')?{entries:[{...row(),owner:{...row().owner,kind:ownerKind},segments:undefined}]}:{...row(),owner:{...row().owner,kind:ownerKind}});};
 await render(t,ContinuityPanel,{deliveryId:ownerKind+'-delivery',revision:2});assert.equal(calls[0],'/api/deliveries/'+ownerKind+'-delivery/continuity');assert.doesNotMatch(document.body.textContent,/original-native/);await click(button('查看策略与分段'));assert.equal(calls.at(-1),'/api/continuity/logical');assert.match(document.body.textContent,/original-native/);
});
test('project policy edits save through existing project revision contract',async t=>{
 let sent;globalThis.fetch=async(url,options)=>{if(options?.body){sent=JSON.parse(options.body);return response({...sent,id:'p',revision:4});}return response({});};
 await render(t,ProjectSettings,{projects:[{id:'p',root:'/fixture',directory:'/fixture',revision:3,executor:'codex',sessionContinuity:{schema:'darwin-continuity/v1',mode:'notify',thresholdPercent:75}}],perform:fn=>fn(),reload(){}});await change('select[aria-label="续接策略"]','off');await click(button('保存项目设置'));assert.equal(sent.expectedRevision,3);assert.deepEqual(sent.sessionContinuity,{schema:'darwin-continuity/v1',mode:'off',thresholdPercent:75});
});
