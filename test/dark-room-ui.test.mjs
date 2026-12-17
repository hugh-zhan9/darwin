import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import {defaultMembers} from '../packages/god-workflow/room/team.mjs';
const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.DOMParser=dom.window.DOMParser;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const {createRoot}=await import('react-dom/client');
const folder=mkdtempSync('/tmp/darwin-room-ui-');symlinkSync(resolve('node_modules'),join(folder,'node_modules'));
buildSync({entryPoints:['packages/god-ui/room-setup.jsx','packages/god-ui/room.jsx','packages/god-ui/delivery.jsx'],outdir:folder,outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',packages:'external'});
const {RoomSetup}=await import(pathToFileURL(join(folder,'room-setup.mjs'))),{RoomPanel}=await import(pathToFileURL(join(folder,'room.mjs'))),{Delivery}=await import(pathToFileURL(join(folder,'delivery.mjs')));
test.after(()=>{rmSync(folder,{recursive:true,force:true});dom.window.close();});
const response=data=>({ok:true,json:async()=>data}),button=name=>{const found=[...document.querySelectorAll('button')].find(b=>b.textContent===name);assert.ok(found,name);return found;};
const click=b=>act(async()=>b.click());
async function render(t,component,props){const root=createRoot(document.getElementById('root'));await act(async()=>root.render(React.createElement(component,props)));t.after(()=>act(async()=>root.unmount()));return root;}
const members=()=>defaultMembers().map(m=>({...m,model:'fixed-model',execution:[],questions:[]}));

test('setup selects a Swarm coordinator and submits once while startup is pending',async t=>{
 const calls=[],opened=[],pending=Promise.withResolvers();
 globalThis.fetch=async(url,options)=>{calls.push([url,options.method,JSON.parse(options.body)]);return pending.promise;};
 await render(t,RoomSetup,{projectId:'p',directory:'/repo',requirement:{title:'Test requirement',body:'Implement it'},notifyFeishu:false,open:id=>opened.push(id)});
 assert.match(document.querySelector('.room-setup').textContent,/单协调员/);
 const agent=document.querySelector('.room-setup select');
 assert.equal(agent.value,'codex');
 assert.equal(agent.querySelector('option[value="agy"]').textContent,'AGY');
 await act(async()=>{agent.value='agy';agent.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
 const model=document.querySelector('.room-setup input');
 await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set.call(model,'agy-model');model.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
 const start=button('一键启动小黑屋');
 await click(start);
 assert.equal(start.disabled,true);
 await click(start);
 assert.equal(calls.length,1);
 const {requestKey,...payload}=calls[0][2];
 assert.match(requestKey,/^[0-9a-f-]{36}$/);
 assert.deepEqual([calls[0][0],calls[0][1],payload],['/api/rooms/v2/start','POST',{
   projectId:'p',directory:'/repo',title:'Test requirement',goal:'Implement it',coordinatorBackend:'agy',coordinatorModel:'agy-model',notifyFeishu:false
 }]);
 assert.deepEqual(opened,[]);
 await act(async()=>pending.resolve(response({deliveryId:'delivery'})));
 assert.deepEqual(opened,['delivery']);
});

test('setup displays a startup error and lets the user submit again',async t=>{
 const calls=[],opened=[];
 globalThis.fetch=async(url,options)=>{
   calls.push([url,options.method,JSON.parse(options.body)]);
   if(calls.length===1)return {ok:false,status:400,json:async()=>({error:{code:'invalid_request',message:'协调员模型不可用'}})};
   return response({deliveryId:'recovered'});
 };
 await render(t,RoomSetup,{projectId:'p',directory:'/repo',requirement:{title:'Test requirement'},open:id=>opened.push(id)});
 await click(button('一键启动小黑屋'));
 assert.equal(document.querySelector('[role="alert"]').textContent,'协调员模型不可用');
 assert.deepEqual(opened,[]);
 assert.equal(button('一键启动小黑屋').disabled,false);
 await click(button('一键启动小黑屋'));
 assert.equal(document.querySelector('[role="alert"]'),null);
 assert.deepEqual(calls.map(([url,method])=>[url,method]),Array(2).fill(['/api/rooms/v2/start','POST']));
 assert.deepEqual(opened,['recovered']);
});

test('setup prefixes the goal with GitHub requirement identity without preparing',async t=>{
 const calls=[],opened=[];
 globalThis.fetch=async(url,options)=>{calls.push([url,options.method,JSON.parse(options.body)]);return response({deliveryId:'github-room'});};
 await render(t,RoomSetup,{projectId:'p',directory:'/repo',requirement:{objectId:'42',type:'issue',sourceId:'github-source',requirement:{title:'GitHub issue',body:'Fix the issue'}},open:id=>opened.push(id)});
 await click(button('一键启动小黑屋'));
 assert.equal(calls.length,1);
 const [url,method,{requestKey,...payload}]=calls[0];
 assert.match(requestKey,/^[0-9a-f-]{36}$/);
 assert.deepEqual([url,method,payload],['/api/rooms/v2/start','POST',{
   projectId:'p',directory:'/repo',title:'GitHub issue',goal:'【来源：github-source · 类型：issue · ID：42】\n\nFix the issue',coordinatorBackend:'codex',notifyFeishu:true,
   requirementRef:{sourceId:'github-source',type:'issue',objectId:'42',title:'GitHub issue'}
 }]);
 assert.deepEqual(opened,['github-room']);
});

test('frozen collaboration view sends named read-only message and distinguishes save from execution',async t=>{
 const calls=[];globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);calls.push({url,body});if(url.endsWith('/room'))return response({revision:8,members:members(),frozen:true});if(url.includes('/tasks'))return response({tasks:[{id:'task',objective:'Implement scoped change',memberId:'developer',kind:'implementation',state:'unknown',dependencies:[],artifactIds:[]}],nextCursor:null});if(body)return response({messageId:'message',seq:1,state:'saved'});return response({messages:[],nextCursor:null});};
 await render(t,RoomPanel,{delivery:{id:'d',revision:8,artifacts:[]},refresh(){}});assert.match(document.body.textContent,/团队已冻结/);assert.match(document.body.textContent,/待核实/);assert.equal([...document.querySelectorAll('button')].some(b=>b.textContent.includes('移除成员')),false);
 await click(button('向开发员提问'));const textarea=document.querySelector('textarea');await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(textarea,'进度如何');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
 await act(async()=>document.querySelector('form').dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));
 const sent=calls.find(c=>c.body);assert.equal(sent.body.recipientId,'developer');assert.equal(sent.body.expectedRevision,8);assert.match(document.body.textContent,/消息已保存/);assert.match(document.body.textContent,/执行情况以讨论记录为准/);
});

test('explicit collaboration refresh retries failed reads without a delivery revision change',async t=>{
 let offline=true,calls=0;globalThis.fetch=async url=>{calls++;if(offline)throw Error('offline');return response(url.endsWith('/room')?{revision:8,members:members(),frozen:true}:url.includes('/tasks')?{tasks:[],nextCursor:null}:{messages:[],nextCursor:null});};
 await render(t,RoomPanel,{delivery:{id:'d',revision:8,artifacts:[]},refresh(){}});assert.equal(calls,3);offline=false;await click(button('刷新协作记录'));assert.ok(calls>=6);assert.ok(button('向开发员提问'));
});

for(const lost of [false,true])test('normal delivery stage updates preserve '+(lost?'unconfirmed submission identity':'unsent draft and recipient'),async t=>{
 let saved,showSaved=false;globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);if(body){saved=body;throw Error('lost');}return response(url.endsWith('/continuity')?{entries:[]}:url.endsWith('/sessions')?{sessions:[]}:url.endsWith('/room')?{revision:8,members:members(),frozen:true}:url.includes('/tasks')?{tasks:[],nextCursor:null}:{messages:showSaved?[{id:'saved',seq:1,senderId:'user',recipientId:saved.recipientId,kind:'input',text:saved.text,state:'saved',requestKey:saved.requestKey}]:[],nextCursor:null});};
 const d={id:'d',revision:8,executionMode:'room/v1',stage:'analyze',state:'running',title:'Requirement',project:'p',requirement:{body:''},artifacts:[],releases:[],sessions:[],questions:[],availableActions:[]},props={delivery:d,refresh(){},perform:fn=>fn(),back(){}};
 const root=await render(t,Delivery,props);await click(button('向开发员提问'));const textarea=document.querySelector('.room-panel textarea');await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(textarea,'preserve this draft');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});if(lost)await act(async()=>document.querySelector('.room-panel form').dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));
 await act(async()=>root.render(React.createElement(Delivery,{...props,delivery:{...d,revision:9,stage:'design',questions:[{id:'new',text:'new question'}]}})));assert.equal(document.querySelector('.room-panel textarea').value,'preserve this draft');assert.equal(document.querySelector('.room-panel select').value,'developer');
 if(lost){assert.match(document.body.textContent,/原消息提交结果尚未确认/);showSaved=true;await click(button('刷新协作记录'));assert.match(document.body.textContent,/消息已保存/);assert.doesNotMatch(document.body.textContent,/原消息提交结果尚未确认/);}
});

test('lost message response is reconciled by exact persisted request identity without replay',async t=>{
 let sent,writes=0;globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);if(body){sent=body;writes++;throw Error('lost response');}if(url.endsWith('/room'))return response({revision:sent?9:8,members:members(),frozen:true});if(url.includes('/tasks'))return response({tasks:[],nextCursor:null});return response({messages:sent?[{id:'persisted',seq:1,senderId:'user',recipientId:sent.recipientId,kind:'input',text:sent.text,state:'saved',requestKey:sent.requestKey}]:[],nextCursor:null});};
 const props={delivery:{id:'d',revision:8,artifacts:[]},refresh(){}},root=await render(t,RoomPanel,props);const textarea=document.querySelector('textarea');await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(textarea,'original message');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});await act(async()=>document.querySelector('form').dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));assert.match(document.body.textContent,/原消息提交结果尚未确认/);assert.equal(writes,1);
 await act(async()=>root.render(React.createElement(RoomPanel,{...props,delivery:{...props.delivery,revision:9}})));assert.match(document.body.textContent,/消息已保存/);assert.doesNotMatch(document.body.textContent,/原消息提交结果尚未确认/);assert.equal(writes,1);
});
