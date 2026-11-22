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

test('setup can add custom members and freezes exact prepared team before a single start',async t=>{
 const calls=[],opened=[];let chosen;globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);calls.push({url,body});if(url==='/api/room-templates')return response({items:[{id:'default',revision:0,name:'默认团队',memberCount:3}],nextCursor:null});if(url==='/api/room-templates/default')return response({id:'default',revision:0,name:'默认团队',members:defaultMembers()});if(url==='/api/rooms/prepare'){chosen=body;return response({requirement:{title:'test requirement'},members:body.members.map(m=>({...m,model:'fixed-model'})),missing:[],canStart:true,prepareHash:'prepared-hash'});}if(url==='/api/rooms/start')return response({deliveryId:'delivery'});throw Error(url);};
 await render(t,RoomSetup,{projectId:'p',directory:'/repo',requirement:{objectId:'42',type:'story',selectionId:'selection'},notifyFeishu:false,autoRelease:{enabled:false},open:id=>opened.push(id)});
 await click(button('添加自定义成员'));assert.equal(document.querySelectorAll('.room-member-editor').length,4);assert.equal(document.querySelector('option[value="pi"]'),null);
 await click(button('核对需求与团队'));assert.equal(chosen.members.length,4);assert.match(document.body.textContent,/fixed-model/);
 await act(async()=>{button('冻结团队并开始分析').click();button('冻结团队并开始分析').click();});
 assert.equal(calls.filter(c=>c.url==='/api/rooms/start').length,1);assert.deepEqual(opened,['delivery']);const sent=calls.find(c=>c.url==='/api/rooms/start').body;assert.equal(sent.prepareHash,'prepared-hash');assert.deepEqual(sent.members,chosen.members);assert.equal(sent.notifyFeishu,false);
});

test('setup displays missing model and never offers effective start',async t=>{
 globalThis.fetch=async(url,options)=>response(url==='/api/room-templates'?{items:[{id:'default',name:'默认团队',memberCount:3}],nextCursor:null}:url==='/api/room-templates/default'?{id:'default',revision:0,name:'默认团队',members:defaultMembers()}:{requirement:{title:'test'},members:defaultMembers(),missing:[{memberId:'developer',message:'指定模型'}],canStart:false,prepareHash:'hash'});
 await render(t,RoomSetup,{projectId:'p',directory:'/repo',requirement:{objectId:'42',type:'story'},open(){}});await click(button('核对需求与团队'));assert.match(document.body.textContent,/指定模型/);assert.ok(button('冻结团队并开始分析').disabled);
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

test('a late room inspection cannot display files or continue on a different revision or delivery',async t=>{
 const actions=[{id:'inspect',label:'核对原整合文件'},{id:'continue',label:'继续原整合'}];
 const base={id:'first',revision:8,executionMode:'room/v1',stage:'develop',state:'paused',title:'First',project:'p',requirement:{},artifacts:[],releases:[],sessions:[],questions:[],availableActions:actions};
 const writes=[];let read;
 globalThis.fetch=async(url,options)=>{if(url.endsWith('/actions')){const {action}=JSON.parse(options.body);assert.equal(action,'inspect');writes.push(url);read=Promise.withResolvers();return response(await read.promise);}return response(url.endsWith('/room')?{members:members(),frozen:true}:url.includes('/tasks')?{tasks:[]}:url.endsWith('/continuity')?{entries:[]}:url.endsWith('/sessions')?{sessions:[]}:url.includes('/findings')?{items:[]}:{messages:[]});};
 const props={delivery:base,refresh(){},perform:fn=>fn(),back(){}},root=await render(t,Delivery,props);
 const change=d=>act(async()=>root.render(React.createElement(Delivery,{...props,delivery:d})));
 const inspect=()=>act(async()=>{button('核对原整合文件').click();});
 const complete=revision=>act(async()=>read.resolve({...base,revision,roomIntegrationObservation:{files:[{repoIndex:1,path:'first-only.mjs',image:'before'}]}}));
 const visible=()=>document.querySelector('[aria-label="原整合文件核对结果"]');
 await inspect();await complete(8);assert.match(visible()?.textContent??'',/first-only\.mjs/);
 await change({...base,revision:9});assert.ok(!visible(),'a new revision invalidates the old file observation');
 await inspect();await change({...base,id:'second',title:'Second',revision:9});await complete(9);
 assert.equal(visible(),null);assert.doesNotMatch(document.body.textContent,/first-only\.mjs|继续原整合/);assert.deepEqual(writes,['/api/deliveries/first/actions','/api/deliveries/first/actions']);
});

test('lost message response is reconciled by exact persisted request identity without replay',async t=>{
 let sent,writes=0;globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);if(body){sent=body;writes++;throw Error('lost response');}if(url.endsWith('/room'))return response({revision:sent?9:8,members:members(),frozen:true});if(url.includes('/tasks'))return response({tasks:[],nextCursor:null});return response({messages:sent?[{id:'persisted',seq:1,senderId:'user',recipientId:sent.recipientId,kind:'input',text:sent.text,state:'saved',requestKey:sent.requestKey}]:[],nextCursor:null});};
 const props={delivery:{id:'d',revision:8,artifacts:[]},refresh(){}},root=await render(t,RoomPanel,props);const textarea=document.querySelector('textarea');await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(textarea,'original message');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});await act(async()=>document.querySelector('form').dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));assert.match(document.body.textContent,/原消息提交结果尚未确认/);assert.equal(writes,1);
 await act(async()=>root.render(React.createElement(RoomPanel,{...props,delivery:{...props.delivery,revision:9}})));assert.match(document.body.textContent,/消息已保存/);assert.doesNotMatch(document.body.textContent,/原消息提交结果尚未确认/);assert.equal(writes,1);
});
