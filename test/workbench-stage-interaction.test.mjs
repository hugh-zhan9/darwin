import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost'});
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.DOMParser=dom.window.DOMParser;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const {createRoot}=await import('react-dom/client');
const dir=mkdtempSync('/tmp/god-stage-dom-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/delivery.jsx','packages/god-ui/mermaid-diagram.jsx'],outdir:dir,outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',packages:'external'});
const {Delivery}=await import(pathToFileURL(join(dir,'delivery.mjs')));const {diagramImage,renderDiagram}=await import(pathToFileURL(join(dir,'mermaid-diagram.mjs')));
test.after(()=>{rmSync(dir,{recursive:true,force:true});dom.window.close();});
const base=()=>({id:'d',title:'需求',project:'p',revision:4,snapshotId:'snapshot',stage:'design',phaseLabel:'设计',state:'needs_decision',approvalReady:true,requirement:{body:'需求原文'},availableActions:[{id:'decide',label:'确认范围并开始开发'}],sessions:[],questions:[],releases:[],decisions:[],artifacts:[{id:'a',stage:'analyze',repoIndex:0,valid:true,text:'分析正文'},{id:'d',stage:'design',repoIndex:0,valid:true,text:'设计正文'},{id:'old',stage:'design',repoIndex:0,valid:false,text:'历史设计正文'}]});
const button=(name,scope=document)=>{const node=[...scope.querySelectorAll('button')].find(b=>b.textContent===name);assert.ok(node,'button: '+name);return node;};
const click=async node=>act(async()=>{node.click();});
async function mount(t,d=base()){
 const calls=[];globalThis.fetch=async(url,options)=>{if(options?.body)calls.push(JSON.parse(options.body));return{ok:true,json:async()=>url.endsWith('/continuity')?{entries:[]}:{sessions:[]}};};
 const root=createRoot(document.getElementById('root'));await act(async()=>root.render(React.createElement(Delivery,{delivery:d,perform:fn=>fn(),refresh(){},back(){}})));t.after(async()=>{await act(async()=>root.unmount());});return{calls,root};
}
test('stage clicks change only the viewed content and keep the running-stage marker truthful',async t=>{
 const {calls}=await mount(t);await click(button('分析'));assert.match(document.querySelector('.tabs').textContent,/需求原文.*分析结果/);assert.doesNotMatch(document.querySelector('.tabs').textContent,/设计方案|发布与验收/);assert.equal(document.querySelector('[aria-current="step"]').textContent,'设计当前阶段');
 await click(button('分析结果'));assert.match(document.querySelector('.artifact-document').textContent,/分析正文/);assert.doesNotMatch(document.querySelector('.artifact-document').textContent,/设计正文/);
 await click(button('设计当前阶段'));await click(button('设计方案'));assert.doesNotMatch(document.querySelector('.artifact-document[open]').textContent,/分析正文/);assert.match(document.querySelector('.artifact-document[open]').textContent,/设计正文/);
 const active=document.querySelector('.artifact-document[open]');await act(async()=>{active.open=false;active.dispatchEvent(new dom.window.Event('toggle'));});assert.equal(active.open,false);assert.equal(active.querySelector('.markdown'),null);
 await click(button('开发'));assert.match(document.querySelector('.tabs').textContent,/设计依据.*开发结果.*代码变更/);assert.match(document.querySelector('main')?.textContent??document.body.textContent,/本阶段尚未生成产物/);assert.equal(calls.length,0);
});
test('design revision is reachable beside the document and sends revise rather than implementation approval',async t=>{
 const {calls}=await mount(t);await click(button('设计方案'));const panel=document.querySelector('[aria-label="设计决定"]');assert.ok(panel);assert.equal(button('提交修改意见',panel).disabled,true);
 const textarea=panel.querySelector('textarea');await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(textarea,'请补充失败处理');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
 assert.equal(button('提交修改意见',panel).disabled,false);await click(button('提交修改意见',panel));const dialog=document.querySelector('[role="dialog"]');assert.equal(dialog.querySelector('textarea').value,'请补充失败处理');await click(button('保存意见并调整方案',dialog));
 assert.equal(calls.length,1);assert.equal(calls[0].action,'decide');assert.equal(calls[0].reviseDesign,true);assert.equal(calls[0].approveImplementation,false);assert.equal(calls[0].expectedRevision,4);assert.equal(calls[0].note,'请补充失败处理');
});
test('design approval retains explicit confirmation and unresolved questions cannot start implementation',async t=>{
 const {calls,root}=await mount(t);await click(button('确认设计并开始开发'));assert.equal(calls.length,0);await click(button('确认并开始开发',document.querySelector('[role="dialog"]')));assert.equal(calls[0].approveImplementation,true);assert.equal(calls[0].reviseDesign,false);
 const d={...base(),approvalReady:false,questions:[{id:'q',text:'待确认业务问题',options:['选择 A']}]};await act(async()=>root.render(React.createElement(Delivery,{delivery:d,perform:fn=>fn(),refresh(){},back(){}})));
 assert.ok(![...document.querySelectorAll('button')].some(b=>b.textContent==='确认设计并开始开发'));await click(button('回答设计问题'));assert.match(document.querySelector('[role="dialog"]').textContent,/待确认业务问题/);assert.equal(calls.length,1);
});
test('SVG images reject executable markup and invalid results, and failed renders clean their measurement container',async()=>{
 const image=diagramImage('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><foreignObject><div>bad</div></foreignObject><image href="https://evil.test/a"/><a href="javascript:alert(1)"><text>link</text></a><rect onclick="alert(1)" width="10"/></svg>');const decoded=decodeURIComponent(image.split(',').slice(1).join(','));assert.doesNotMatch(decoded,/<script|foreignObject|<image|href=|onclick=/);assert.match(decoded,/<rect/);assert.throws(()=>diagramImage('<p>not svg</p>'));
 await assert.rejects(renderDiagram('x'.repeat(50001)),/50,000/);await assert.rejects(renderDiagram('not a diagram'));assert.equal(document.querySelectorAll('.mermaid-measure').length,0);
});

test('blocked and unknown actions remain visible while reading stage documents and retain the server action',async t=>{
 const d={...base(),stage:'develop',phaseLabel:'开发',state:'blocked',approvalReady:false,error:'快照失败',availableActions:[{id:'continue',label:'继续原任务'}],artifacts:[...base().artifacts,{id:'dev',stage:'develop',repoIndex:0,valid:true,text:'开发记录'}]};const {calls,root}=await mount(t,d);await click(button('开发结果'));assert.ok(document.querySelector('[aria-label="任务恢复"]'));await click(button('继续原任务'));assert.equal(calls[0].action,'continue');assert.equal(calls[0].expectedRevision,d.revision);
 await act(async()=>root.render(React.createElement(Delivery,{delivery:{...d,state:'unknown',availableActions:[{id:'inspect',label:'核实原运行'}]},perform:fn=>fn(),refresh(){},back(){}})));assert.ok(button('核实原运行'));assert.ok(![...document.querySelectorAll('button')].some(b=>b.textContent==='继续原任务'));
});

test('a pending decision keeps write controls disabled but the dialog can close without submitting another request',async t=>{
 const {root,calls}=await mount(t);await click(button('确认设计并开始开发'));
 await act(async()=>root.render(React.createElement(Delivery,{delivery:base(),busy:'正在核对来源',perform:fn=>fn(),refresh(){},back(){}})));
 const dialog=document.querySelector('[role="dialog"]');assert.ok(dialog);assert.equal(dialog.querySelector('fieldset').disabled,true);assert.equal(button('关闭',dialog).disabled,false);await click(button('关闭',dialog));assert.equal(document.querySelector('[role="dialog"]'),null);assert.equal(calls.length,0);
});

test('blocked stage overview presents the complete current reason and preserves environment-test incompletion',async t=>{
 const text='资金回传接口未装配。已核查 registry；影响逐户失败场景。下一步：Agent 核对 test fixture，尚未执行真实 test 验收。';
 const d={...base(),stage:'develop',phaseLabel:'开发',state:'blocked',error:'逐户回传场景未具备可控测试入口',approvalReady:false,availableActions:[{id:'continue',label:'继续原任务'}],artifacts:[{id:'old',stage:'develop',valid:false,verdict:'blocked',text:'过期原因'},{id:'current',stage:'develop',valid:true,verdict:'blocked',text}]};
 await mount(t,d);const report=document.querySelector('[aria-label="具体阻塞原因"]');assert.ok(report);assert.match(report.textContent,/资金回传接口未装配/);assert.match(report.textContent,/下一步/);assert.match(report.textContent,/尚未执行真实 test 验收/);assert.doesNotMatch(report.textContent,/过期原因/);assert.ok(button('继续原任务'));
});
