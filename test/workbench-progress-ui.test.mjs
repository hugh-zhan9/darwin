import test from 'node:test';import assert from 'node:assert/strict';import{mkdtempSync,rmSync,symlinkSync}from'node:fs';import{join,resolve}from'node:path';import{pathToFileURL}from'node:url';import{buildSync}from'esbuild';import{JSDOM}from'jsdom';import React,{act}from'react';import{renderToStaticMarkup}from'react-dom/server';
const dir=mkdtempSync('/tmp/god-progress-ui-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/delivery.jsx','packages/god-ui/test-delivery.jsx','packages/god-ui/delivery-progress.jsx'],outdir:dir,outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',packages:'external'});
const{Delivery,SourceStatus}=await import(pathToFileURL(join(dir,'delivery.mjs')));const{TestDelivery}=await import(pathToFileURL(join(dir,'test-delivery.mjs')));const{progressView}=await import(pathToFileURL(join(dir,'delivery-progress.mjs')));test.after(()=>rmSync(dir,{recursive:true,force:true}));
const base=()=>({id:'d',revision:4,title:'需求',project:'p',stage:'release',state:'verified',requirement:{body:''},availableActions:[],questions:[],artifacts:[],releases:[],sessions:[]});
test('progress separates passed review from deployment and never derives completion from shell commands',()=>{const d={...base(),autoRelease:{enabled:true,mode:'test_pipeline',status:'needs_inspection',sourceGitId:'source',authorization:{testPipeline:{}},error:'已授权分支 refs/heads/release/test 不存在'},canChangeTestBranch:true,releases:[{id:'source',kind:'git',state:'completed',push:true}]};const p=progressView(d);assert.match(p.current,/发布前检查需要处理/);assert.deepEqual(p.completed,['代码检查与审查','需求代码已推送']);assert.doesNotMatch(p.completed.join(' '),/环境已发布|真实业务验证/);assert.match(p.upcoming,/先核实原操作/);const running=progressView({...base(),stage:'verify',state:'running',attempt:{progress:'commandExecution /bin/zsh -lc secret'}});assert.doesNotMatch(JSON.stringify(running),/commandExecution|secret/);assert.equal(running.completed.length,0);assert.doesNotMatch(progressView({...base(),stage:'develop',state:'running',releases:[{id:'historical',kind:'git',state:'completed',push:true}]}).completed.join(' '),/代码已推送/);});
test('session IDs and raw commands are under closed execution details; pinned version is neutral',()=>{const d={...base(),stage:'verify',state:'running',sourcePinned:true,newSnapshotId:'new',attempt:{id:'a',sessionId:'native-id',backend:'codex',state:'running',progress:'commandExecution /bin/zsh -lc READ'},sessions:[]};const doc=new JSDOM(renderToStaticMarkup(React.createElement(Delivery,{delivery:d,perform:f=>f(),refresh(){},back(){}}))).window.document;const details=doc.querySelector('.execution-details');assert.ok(details);assert.equal(details.hasAttribute('open'),false);assert.match(details.textContent,/native-id/);assert.match(details.textContent,/commandExecution/);details.remove();assert.doesNotMatch(doc.body.textContent,/commandExecution|native-id/);const version=doc.querySelector('.source-version-note');assert.ok(version);assert.equal(version.classList.contains('alert'),false);assert.match(version.textContent,/版本设置/);assert.equal(version.querySelector('details').hasAttribute('open'),false);});
test('source changes still expose their actionable warning',()=>{const html=renderToStaticMarkup(React.createElement(SourceStatus,{delivery:{sourceChanged:true,newSnapshotId:'new'},refreshSource(){},adopt(){},keep(){}}));assert.match(html,/class="alert"/);assert.match(html,/核对并采用新版/);});
test('target branch change uses separate preview/confirm and displays old to new without repeating source push',async t=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root'));t.after(async()=>{await act(async()=>root.unmount());dom.window.close();});
 const d={...base(),canChangeTestBranch:true,autoRelease:{enabled:true,mode:'test_pipeline',status:'needs_inspection',authorization:{testPipeline:{}}}};const calls=[];
 const preview={id:'preview',revision:1,deliveryRevision:4,payloadHash:'hash',title:'需求',changeContent:'继续本次交付',state:'prepared',sourceAlreadyPushed:true,sourceCommits:[{repoIndex:0,commit:'a'.repeat(40)}],previousTargetBranches:[{repoIndex:0,targetBranch:'release/test'}],needsAcceptance:false,repositories:[{repoIndex:0,repository:'/repo',sourceBranch:'god-delivery/task',targetBranch:'test',remote:'git@example/repo',testHead:'abc'}],targets:[{repoIndex:0,host:'host',tenant:'tenant',environment:'qa-test-only',job:'job',serviceId:'svc'}]};preview.targets[0].environment='tx-test-sg';
 globalThis.fetch=async(url,options)=>{const body=options?.body&&JSON.parse(options.body);if(body)calls.push(body);return{ok:true,json:async()=>body?.action==='test_branch_preview'?preview:d};};
 await act(async()=>root.render(React.createElement(TestDelivery,{delivery:d,perform:f=>f(),refresh(){}})));
 const button=text=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent===text);assert.ok(b,text);return b;};
 await act(async()=>button('核对发布分支').click());assert.equal(calls[0].action,'test_branch_preview');const dialog=document.querySelector('[role="dialog"]');assert.match(dialog.textContent,/refs\/heads\/release\/test/);assert.match(dialog.textContent,/refs\/heads\/test/);assert.match(dialog.textContent,/不重复提交或推送/);assert.ok(dialog.textContent.includes('a'.repeat(40)));assert.doesNotMatch(document.body.textContent,/原自动交付操作/);
 await act(async()=>button('确认分支变更并继续').click());assert.equal(calls[1].action,'test_branch_confirm');assert.equal(calls[1].previewId,'preview');assert.equal(calls[1].payloadHash,'hash');assert.ok(calls[1].requestKey);
});


test('branch-change eligibility does not diagnose authentication or network failure as a missing branch',()=>{
 for(const reason of ['平台认证已过期，请重新登录','查询平台目标超时']){
  const d={...base(),canChangeTestBranch:true,autoRelease:{enabled:true,mode:'test_pipeline',status:'needs_inspection',authorization:{testPipeline:{}},error:reason}};
  const p=progressView(d);assert.equal(p.current,'发布前检查需要处理');assert.equal(p.reason,reason);assert.match(p.upcoming,/先核实原操作/);assert.doesNotMatch(p.current+' '+p.upcoming,/分支.*重新确认|确认.*分支/);
 }
 const eligible=progressView({...base(),canChangeTestBranch:true,autoRelease:{enabled:true,mode:'test_pipeline',status:'idle',authorization:{testPipeline:{}}}});assert.equal(eligible.attention,false);assert.doesNotMatch(eligible.current,/需要处理|分支/);
});


test('integrated blocked delivery shows its current error once while retaining recovery controls',()=>{
 const reason='原生会话连接已关闭，结果尚未确认';const d={...base(),stage:'develop',phaseLabel:'开发',state:'blocked',error:reason,availableActions:[{id:'continue',label:'继续原任务'}]};
 const doc=new JSDOM(renderToStaticMarkup(React.createElement(Delivery,{delivery:d,perform:f=>f(),refresh(){},back(){}}))).window.document;
 assert.equal(doc.body.textContent.split(reason).length-1,1);assert.ok([...doc.querySelectorAll('[aria-label="任务恢复"] button')].some(b=>b.textContent==='继续原任务'));
 const verified=new JSDOM(renderToStaticMarkup(React.createElement(Delivery,{delivery:{...d,stage:'release',state:'verified',availableActions:[]},perform:f=>f(),refresh(){},back(){}}))).window.document;assert.equal(verified.body.textContent.split(reason).length-1,1);
});

test('blocked integration names recovery rather than claiming review is the next normal step',()=>{const p=progressView({...base(),stage:'develop',state:'blocked',error:'审查目录不符',autoRelease:{enabled:true,mode:'test_pipeline',status:'integration_review',authorization:{testPipeline:{}}}});assert.match(p.upcoming,/阻塞.*已有成果/);assert.doesNotMatch(p.upcoming,/进入独立审查/);});


test('test integration remains in release navigation and explains a rejected request without claiming deployment',()=>{
 const d={...base(),stage:'develop',displayStage:'release',phaseLabel:'test 整合检查',testDeliveryPurpose:'integration',state:'blocked',error:'{"detail":"Bad Request"}',availableActions:[{id:'continue',label:'继续原任务'}],autoRelease:{enabled:true,mode:'test_pipeline',status:'integration_review',authorization:{testPipeline:{}}}};
 const doc=new JSDOM(renderToStaticMarkup(React.createElement(Delivery,{delivery:d,perform:f=>f(),refresh(){},back(){}}))).window.document;
 assert.match(doc.querySelector('.stages [aria-current="step"]').textContent,/发布/);
 const panel=doc.querySelector('.delivery-progress');assert.match(panel.textContent,/test 整合检查受阻/);assert.match(panel.textContent,/执行请求被拒绝/);assert.doesNotMatch(panel.querySelector('.progress-summary').textContent,/代码检查与审查|目标环境已发布/);
 const detail=panel.querySelector('details');assert.ok(detail);assert.equal(detail.open,false);assert.match(detail.textContent,/"detail"/);detail.remove();assert.doesNotMatch(panel.textContent,/\{"detail"/);
 assert.ok([...doc.querySelectorAll('[aria-label="任务恢复"] button')].some(b=>b.textContent==='继续原任务'));
 assert.match(doc.body.textContent,/test 整合检查/);
});
