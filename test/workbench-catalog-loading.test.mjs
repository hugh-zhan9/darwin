import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';

test('mounted catalog serves local DB cache without unsolicited remote refresh, supports manual sync and enforces identity changes',async t=>{
 const dir=mkdtempSync('/tmp/god-catalog-ui-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirements.jsx'],outfile:join(dir,'ui.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Requirements}=await import(pathToFileURL(join(dir,'ui.mjs'))),dom=new JSDOM('<div id="root"></div>');
 const saved={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT};
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const response=value=>({ok:true,json:async()=>value});let spaces,refreshSpaces,refreshTypes,refresh,detail,identityChanged=false;const calls=[];
 globalThis.fetch=async(path,options)=>{
  const input=options?.body?JSON.parse(options.body):null;calls.push({path,input});
  if(path.endsWith('/preferences'))return response({profile:'default',space:'660d9988',spaceName:'QS项目空间',types:['story'],revision:0});
  if(path.endsWith('/spaces')){if(identityChanged)return{ok:false,json:async()=>({error:{code:'identity_changed',message:'登录身份已变化'}})};return new Promise(r=>{if(input.refresh)refreshSpaces=r;else if(spaces)r(response({spaces:[{id:'660d9988',name:'QS项目空间'}],host:'h',account:'a'}));else spaces=r;});}
  if(path.endsWith('/types'))return input.refresh?new Promise(r=>{refreshTypes=r;}):response([{id:'story',name:'需求'}]);
  if(path.endsWith('/requirements'))return input.refresh?new Promise(r=>{refresh=r;}):response({items:[{id:'42',title:'缓存需求',sourceKey:'42',ignored:false}],selectionId:'s',total:1,cache:{hit:true,syncedAt:1}});
  if(path.endsWith('/requirement'))return new Promise(r=>{detail=r;});
  throw Error(path);
 };
 const root=createRoot(document.querySelector('#root'));
 t.after(async()=>{await act(()=>root.unmount());Object.assign(globalThis,saved);dom.window.close();rmSync(dir,{recursive:true,force:true});});
 await act(async()=>root.render(React.createElement(Requirements,{projects:[],open(){},perform(){},goSettings(){}})));
 assert.match(document.body.textContent,/正在读取飞书空间和工作项类型/);assert.doesNotMatch(document.body.textContent,/从实际需求开始/);
 assert.match(document.body.textContent,/QS项目空间/);assert.doesNotMatch(document.body.textContent,/660d9988/);
 await act(async()=>spaces(response({spaces:[{id:'660d9988',name:'QS项目空间'}],host:'h',account:'a'})));
 await act(async()=>new Promise(r=>setTimeout(r,10)));
 assert.match(document.body.textContent,/缓存需求/);
 assert.equal(calls.filter(c=>c.path.endsWith('/requirements')).length,1);
 assert.equal(calls.filter(c=>c.path.endsWith('/requirements'))[0].input.refresh,false);

 // Switching away and back does not wipe cached rows or trigger another requirements read.
 const props={projects:[],open(){},perform(){},goSettings(){}};
 await act(async()=>root.render(React.createElement(Requirements,{...props,active:false})));
 await act(async()=>root.render(React.createElement(Requirements,{...props,active:true})));
 await act(async()=>new Promise(r=>setTimeout(r,10)));
 assert.match(document.body.textContent,/缓存需求/);
 assert.equal(calls.filter(c=>c.path.endsWith('/requirements')).length,1);

 // Manual sync refreshes spaces, types and requirements explicitly.
 const button=[...document.querySelectorAll('button')].find(b=>b.textContent==='同步最新');assert.equal(button.disabled,false);
 const fieldset=document.querySelector('.requirement-types');
 await act(async()=>button.click());
 assert.equal(calls.filter(c=>c.path.endsWith('/spaces')).at(-1).input.refresh,true);
 assert.equal(calls.filter(c=>c.path.endsWith('/types')).at(-1).input.refresh,true);
 assert.equal(document.querySelector('.requirement-types'),fieldset);
 assert.match(fieldset.textContent,/需求/);assert.equal(fieldset.disabled,false);
 await act(async()=>refreshTypes(response([{id:'story',name:'需求'}])));
 assert.equal(document.querySelector('.requirement-types'),fieldset);
 await act(async()=>refreshSpaces(response({spaces:[{id:'660d9988',name:'QS项目空间'}],host:'h',account:'a'})));
 await act(async()=>new Promise(r=>setTimeout(r,10)));
 for(const suffix of ['/spaces','/types','/requirements'])assert.equal(calls.filter(c=>c.path.endsWith(suffix)).at(-1).input.refresh,true);
 const fresh=title=>response({items:[{id:'43',title,sourceKey:'43',ignored:false}],selectionId:'new',total:1,cache:{hit:false,syncedAt:Date.now()}});
 await act(async()=>refresh(fresh('手动更新需求')));assert.match(document.body.textContent,/手动更新需求/);assert.doesNotMatch(document.body.textContent,/缓存需求/);

 // Identity change on tab return still closes open detail dialog and clears stale rows.
 await act(async()=>[...document.querySelectorAll('button')].find(b=>b.textContent==='查看需求').click());
 assert.ok(document.querySelector('[role="dialog"]'));identityChanged=true;
 await act(async()=>root.render(React.createElement(Requirements,{...props,active:false})));
 await act(async()=>root.render(React.createElement(Requirements,{...props,active:true})));
 assert.match(document.body.textContent,/登录身份已变化/);assert.equal(document.querySelector('[role="dialog"]'),null);
 await act(async()=>detail(response({objectId:'43',selectionId:'s',requirement:{title:'旧账号详情',body:'敏感旧正文'}})));
 assert.equal(document.querySelector('[role="dialog"]'),null);assert.doesNotMatch(document.body.textContent,/敏感旧正文/);
});

test('mounted catalog paginates rows, loads remote next page seamlessly, and ignores/restores items without reloading',async t=>{
 const dir=mkdtempSync('/tmp/god-catalog-page-ignore-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirements.jsx'],outfile:join(dir,'ui.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Requirements}=await import(pathToFileURL(join(dir,'ui.mjs'))),dom=new JSDOM('<div id="root"></div>');
 const saved={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT};
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const response=value=>({ok:true,json:async()=>value});
 const firstBatch=Array.from({length:12},(_,i)=>({id:String(100+i),type:'story',title:`需求条目 ${i+1}`,platformState:'测试中',sourceKey:`sk-${i+1}`,ignored:false}));
 const secondBatch=[{id:'200',type:'story',title:'远端第13条',platformState:'待联调',sourceKey:'sk-13',ignored:false}];
 const calls=[];
 globalThis.fetch=async(path,options)=>{
  const input=options?.body?JSON.parse(options.body):null;calls.push({path,input});
  if(path.endsWith('/preferences'))return response({profile:'default',space:'s',types:['story'],revision:0});
  if(path.endsWith('/spaces'))return response({spaces:[{id:'s',name:'QS项目空间'}],host:'h',account:'a'});
  if(path.endsWith('/types'))return response([{id:'story',name:'需求'}]);
  if(path.endsWith('/requirements')){
   if(input.cursor==='c2')return response({items:secondBatch,selectionId:'sel1',nextCursor:null,total:13});
   return response({items:firstBatch,selectionId:'sel1',nextCursor:'c2',total:13,cache:{hit:true,syncedAt:1700000000000}});
  }
  if(path.endsWith('/ignore'))return response({sourceKey:input.sourceKey,ignored:true,ignoredAt:1700000001000});
  if(path.endsWith('/unignore'))return response({sourceKey:input.sourceKey,ignored:false});
  throw Error(path);
 };
 const root=createRoot(document.querySelector('#root'));
 t.after(async()=>{await act(()=>root.unmount());Object.assign(globalThis,saved);dom.window.close();rmSync(dir,{recursive:true,force:true});});
 await act(async()=>root.render(React.createElement(Requirements,{projects:[],open(){},perform(){},goSettings(){}})));
 await act(async()=>new Promise(r=>setTimeout(r,20)));

 const rowTitles=()=>[...document.querySelectorAll('.item-row h3')].map(el=>el.textContent);

 // Page 1 shows 10 items out of 12 loaded.
 assert.equal(rowTitles().length,10);
 assert.match(document.body.textContent,/第 1 \/ 2 页/);
 assert.equal(rowTitles()[0],'需求条目 1');
 assert.ok(!rowTitles().includes('需求条目 11'));

 // Ignore item 1: shifts item 11 onto page 1, updates ignored count, no requirements reload.
 const reqCallsBefore=calls.filter(c=>c.path.endsWith('/requirements')).length;
 const ignoreBtn=[...document.querySelectorAll('.item-row button')].find(b=>b.textContent==='忽略');
 await act(async()=>ignoreBtn.click());
 assert.equal(calls.filter(c=>c.path.endsWith('/ignore')).length,1);
 assert.equal(calls.filter(c=>c.path.endsWith('/ignore'))[0].input.sourceKey,'sk-1');
 assert.equal(calls.filter(c=>c.path.endsWith('/requirements')).length,reqCallsBefore);
 assert.ok(!rowTitles().includes('需求条目 1'));
 assert.ok(rowTitles().includes('需求条目 11'));
 assert.match(document.body.textContent,/待处理 \(11\)/);
 assert.match(document.body.textContent,/已忽略 \(1\)/);

 // Navigate to page 2 -> shows item 12 + remote load button.
 const nextBtn=[...document.querySelectorAll('.pagination-controls button')].find(b=>b.textContent==='下一页');
 await act(async()=>nextBtn.click());
 assert.deepEqual(rowTitles(),['需求条目 12']);
 const loadMoreBtn=[...document.querySelectorAll('.pagination-controls button')].find(b=>b.textContent==='加载下一页');
 assert.ok(loadMoreBtn);
 await act(async()=>loadMoreBtn.click());
 assert.ok(rowTitles().includes('远端第13条'));

 // Switch to ignored tab and restore item 1.
 const ignoredTab=[...document.querySelectorAll('button')].find(b=>b.textContent==='已忽略 (1)');
 await act(async()=>ignoredTab.click());
 assert.deepEqual(rowTitles(),['需求条目 1']);
 const restoreBtn=[...document.querySelectorAll('.item-row button')].find(b=>b.textContent==='恢复');
 await act(async()=>restoreBtn.click());
 assert.equal(calls.filter(c=>c.path.endsWith('/unignore'))[0].input.sourceKey,'sk-1');
 assert.match(document.body.textContent,/已忽略 \(0\)/);
 assert.match(document.body.textContent,/待处理 \(13\)/);
});

test('post-development states hide inline 转开发 button while keeping 继续开发 and dev-only status filter',async t=>{
 const dir=mkdtempSync('/tmp/god-catalog-postdev-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirements.jsx'],outfile:join(dir,'ui.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Requirements}=await import(pathToFileURL(join(dir,'ui.mjs'))),dom=new JSDOM('<div id="root"></div>');
 const saved={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT};
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const response=value=>({ok:true,json:async()=>value});
 const items=[
  {id:'1',type:'story',title:'已提测需求',platformState:'已提测',sourceKey:'sk-1',ignored:false,deliveryId:null},
  {id:'2',type:'story',title:'待发布需求',platformState:'待生产发布',sourceKey:'sk-2',ignored:false,deliveryId:null},
  {id:'3',type:'story',title:'开发中需求',platformState:'需求设计中',sourceKey:'sk-3',ignored:false,deliveryId:null},
  {id:'4',type:'story',title:'已提测但有交付',platformState:'已提测',sourceKey:'sk-4',ignored:false,deliveryId:'del-4'}
 ];
 globalThis.fetch=async path=>{
  if(path.endsWith('/preferences'))return response({profile:'default',space:'s',types:['story'],revision:0});
  if(path.endsWith('/spaces'))return response({spaces:[{id:'s',name:'QS项目空间'}],host:'h',account:'a'});
  if(path.endsWith('/types'))return response([{id:'story',name:'需求'}]);
  if(path.endsWith('/requirements'))return response({items,selectionId:'sel1',total:4,cache:{hit:true,syncedAt:1700000000000}});
  throw Error(path);
 };
 const root=createRoot(document.querySelector('#root'));
 t.after(async()=>{await act(()=>root.unmount());Object.assign(globalThis,saved);dom.window.close();rmSync(dir,{recursive:true,force:true});});
 await act(async()=>root.render(React.createElement(Requirements,{projects:[],open(){},perform(){},goSettings(){}})));
 await act(async()=>new Promise(r=>setTimeout(r,20)));

 const buttonsByTitle=Object.fromEntries([...document.querySelectorAll('.item-row')].map(row=>[
  row.querySelector('h3').textContent,
  [...row.querySelectorAll('button')].map(b=>b.textContent)
 ]));
 assert.deepEqual(buttonsByTitle['已提测需求'],['忽略','查看需求']);
 assert.deepEqual(buttonsByTitle['待发布需求'],['忽略','查看需求']);
 assert.deepEqual(buttonsByTitle['开发中需求'],['忽略','查看需求','转开发']);
 assert.deepEqual(buttonsByTitle['已提测但有交付'],['忽略','查看需求','继续开发']);

 // Verify inline source settings block is moved out to Settings and link triggers goSettings(null, 'sources').
 assert.doesNotMatch(document.body.textContent,/多账号配置/);
 assert.doesNotMatch(document.body.textContent,/本机 Meegle 配置/);
 const sourceLink=[...document.querySelectorAll('button')].find(b=>b.textContent==='来源设置');
 assert.ok(sourceLink);

 // Filter to dev_only hides post-dev items.
 const filter=document.querySelector('.catalog-state-filter');
 assert.ok(filter);
 await act(async()=>{
  Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype,'value').set.call(filter,'dev_only');
  filter.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
 });
 assert.deepEqual([...document.querySelectorAll('.item-row h3')].map(el=>el.textContent),['开发中需求']);
});

test('meegle type selector only exposes story and issue when space has extra work item types',async t=>{
 const dir=mkdtempSync('/tmp/god-catalog-types-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirements.jsx'],outfile:join(dir,'ui.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Requirements}=await import(pathToFileURL(join(dir,'ui.mjs'))),dom=new JSDOM('<div id="root"></div>');
 const saved={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT};
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const response=value=>({ok:true,json:async()=>value});
 const savedPrefs=[];let resolveTypes;
 globalThis.fetch=async(path,options)=>{
  const input=options?.body?JSON.parse(options.body):null;
  if(path.endsWith('/preferences')){
   if(input){savedPrefs.push(input);return response({...input,revision:(input.revision??0)+1});}
   return response({profile:'default',space:'s',types:['story','issue','sub_task'],revision:0});
  }
  if(path.endsWith('/spaces'))return response({spaces:[{id:'s',name:'Space'}],host:'h',account:'a'});
  if(path.endsWith('/types'))return new Promise(r=>{resolveTypes=r;});
  if(path.endsWith('/requirements'))return response({items:[],selectionId:'sel',cache:{hit:false,syncedAt:1}});
  throw Error(path);
 };
 const root=createRoot(document.querySelector('#root'));
 t.after(async()=>{await act(()=>root.unmount());Object.assign(globalThis,saved);dom.window.close();rmSync(dir,{recursive:true,force:true});});
 await act(async()=>root.render(React.createElement(Requirements,{projects:[],open(){},perform(){},goSettings(){}})));
 const fieldset=document.querySelector('.requirement-types');
 assert.ok(fieldset);assert.equal(fieldset.disabled,true);
 assert.deepEqual([...fieldset.querySelectorAll('label')].map(el=>el.textContent),['需求','缺陷']);
 assert.ok([...fieldset.querySelectorAll('input')].every(input=>input.checked&&input.matches(':disabled')));
 await act(async()=>resolveTypes(response([{id:'story',name:'需求'},{id:'issue',name:'缺陷'},{id:'version',name:'版本'},{id:'sub_task',name:'任务'}])));
 await act(async()=>new Promise(r=>setTimeout(r,20)));
 const labels=[...document.querySelectorAll('.requirement-types label.check')].map(el=>el.textContent);
 assert.deepEqual(labels,['需求','缺陷']);
 assert.equal(document.querySelector('.requirement-types'),fieldset);assert.equal(fieldset.disabled,false);
 assert.deepEqual(savedPrefs.at(-1)?.types,['story','issue']);
});
