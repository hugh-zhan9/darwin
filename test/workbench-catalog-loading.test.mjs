import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';

test('mounted catalog shows startup, cached rows while refreshing, and fresh rows after manual synchronization',async t=>{
 const dir=mkdtempSync('/tmp/god-catalog-ui-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirements.jsx'],outfile:join(dir,'ui.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Requirements}=await import(pathToFileURL(join(dir,'ui.mjs'))),dom=new JSDOM('<div id="root"></div>');
 const saved={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT};
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const response=value=>({ok:true,json:async()=>value});let spaces,refreshSpaces,refreshTypes,refresh,detail,identityChanged=false;const calls=[];
 globalThis.fetch=async(path,options)=>{
  const input=options?.body?JSON.parse(options.body):null;calls.push({path,input});
  if(path.endsWith('/preferences'))return response({profile:'default',space:'s',types:['story'],revision:0});
  if(path.endsWith('/spaces')){if(identityChanged)return{ok:false,json:async()=>({error:{code:'identity_changed',message:'登录身份已变化'}})};return new Promise(r=>{if(input.refresh)refreshSpaces=r;else spaces=r;});}
  if(path.endsWith('/types'))return input.refresh?new Promise(r=>{refreshTypes=r;}):response([{id:'story',name:'需求'}]);
  if(path.endsWith('/requirements'))return input.refresh?new Promise(r=>{refresh=r;}):response({items:[{id:'42',title:'缓存需求',sourceKey:'42'}],selectionId:'s',cache:{hit:true,syncedAt:1}});
  if(path.endsWith('/requirement'))return new Promise(r=>{detail=r;});
  throw Error(path);
 };
 const root=createRoot(document.querySelector('#root'));
 t.after(async()=>{await act(()=>root.unmount());Object.assign(globalThis,saved);dom.window.close();rmSync(dir,{recursive:true,force:true});});
 await act(async()=>root.render(React.createElement(Requirements,{projects:[],open(){},perform(){},goSettings(){}})));
 assert.match(document.body.textContent,/正在读取飞书空间和工作项类型/);assert.doesNotMatch(document.body.textContent,/从实际需求开始/);
 await act(async()=>spaces(response({spaces:[{id:'s',name:'Space'}],host:'h',account:'a'})));
 await act(async()=>new Promise(r=>setTimeout(r,10)));
 assert.match(document.body.textContent,/缓存需求/);assert.match(document.body.textContent,/正在后台更新/);
 const fresh=title=>response({items:[{id:'43',title,sourceKey:'43'}],selectionId:'new',cache:{hit:false,syncedAt:Date.now()}});
 await act(async()=>refresh(fresh('最新需求')));assert.match(document.body.textContent,/最新需求/);assert.doesNotMatch(document.body.textContent,/缓存需求/);
 const button=[...document.querySelectorAll('button')].find(b=>b.textContent==='刷新');assert.equal(button.disabled,false);
 const fieldset=document.querySelector('.requirement-types');
 await act(async()=>button.click());
 assert.equal(calls.filter(c=>c.path.endsWith('/spaces')).at(-1).input.refresh,true);
 assert.equal(calls.filter(c=>c.path.endsWith('/types')).at(-1).input.refresh,true);
 assert.equal(document.querySelector('.requirement-types'),fieldset);
 assert.match(fieldset.textContent,/需求/);assert.equal(fieldset.disabled,false);
 await act(async()=>refreshTypes(response([{id:'story',name:'需求'}])));
 assert.equal(document.querySelector('.requirement-types'),fieldset);
 await act(async()=>refreshSpaces(response({spaces:[{id:'s',name:'Space'}],host:'h',account:'a'})));
 await act(async()=>new Promise(r=>setTimeout(r,10)));
 for(const suffix of ['/spaces','/types','/requirements'])assert.equal(calls.filter(c=>c.path.endsWith(suffix)).at(-1).input.refresh,true);
 await act(async()=>refresh(fresh('手动更新需求')));assert.match(document.body.textContent,/手动更新需求/);
 await act(async()=>[...document.querySelectorAll('button')].find(b=>b.textContent==='查看需求').click());
 assert.ok(document.querySelector('[role="dialog"]'));identityChanged=true;
 const props={projects:[],open(){},perform(){},goSettings(){}};
 await act(async()=>root.render(React.createElement(Requirements,{...props,active:false})));
 await act(async()=>root.render(React.createElement(Requirements,{...props,active:true})));
 assert.match(document.body.textContent,/登录身份已变化/);assert.equal(document.querySelector('[role="dialog"]'),null);
 await act(async()=>detail(response({objectId:'43',selectionId:'s',requirement:{title:'旧账号详情',body:'敏感旧正文'}})));
 assert.equal(document.querySelector('[role="dialog"]'),null);assert.doesNotMatch(document.body.textContent,/敏感旧正文/);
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
