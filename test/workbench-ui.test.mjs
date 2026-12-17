import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,symlinkSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('actual delivery UI escapes source HTML and shows exact unknown operation recovery without a blind retry',async t=>{
 const dir=mkdtempSync('/tmp/god-ui-render-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Delivery}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const d={id:'d',title:'<script>unsafe()</script>',project:'p',revision:3,stage:'develop',phaseLabel:'开发',state:'unknown',error:'原运行待核实',requirement:{body:'<img src=x onerror=alert(1)>',version:1},availableActions:[{id:'inspect',label:'核实原运行'}],questions:[],artifacts:[],releases:[],decisions:[],permissionNote:'write权限'};
 const html=renderToStaticMarkup(React.createElement(Delivery,{delivery:d,project:{},perform:()=>{},refresh:()=>{},back:()=>{}}));assert.ok(html.includes('&lt;script&gt;'));assert.ok(!html.includes('<script>unsafe'));assert.ok(html.includes('核实原运行'));assert.ok(!html.includes('重新执行'));assert.ok(!html.includes('示例数据'));
});

test('requirements UI can start reading local Meegle with no engineering projects',async t=>{
 const dir=mkdtempSync('/tmp/god-requirements-render-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirements.jsx'],outfile:join(dir,'requirements.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Requirements}=await import(pathToFileURL(join(dir,'requirements.mjs')));
 const html=renderToStaticMarkup(React.createElement(Requirements,{projects:[],open(){},perform(){},goSettings(){}}));
 assert.match(html,/本地数据库/);assert.doesNotMatch(html,/<label>工程项目/);assert.doesNotMatch(html,/先关联飞书空间与仓库/);
 assert.match(html,/正在读取飞书空间和工作项类型/);assert.doesNotMatch(html,/从实际需求开始/);
});

test('actual material view shows safe document links, bug descriptions and individual schedules',async t=>{
 const dir=mkdtempSync('/tmp/god-material-render-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirement-material.jsx'],outfile:join(dir,'material.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {RequirementMaterial}=await import(pathToFileURL(join(dir,'material.mjs')));
 const html=renderToStaticMarkup(React.createElement(RequirementMaterial,{context:{documents:[{key:'prd',name:'PRD',text:'link',links:['https://example.test/prd','javascript:alert(1)']}],descriptions:[{key:'bug',name:'复现步骤',text:'<script>unsafe</script>'}],schedules:[{key:'dev',name:'服务端研发',start:1791561600000,end:null,people:[{id:'me',name:'本人'}],state:'doing'}]}}));
 assert.match(html,/href="https:\/\/example.test\/prd"/);assert.doesNotMatch(html,/href="javascript:/);assert.match(html,/复现步骤/);assert.match(html,/&lt;script&gt;/);assert.match(html,/服务端研发/);assert.match(html,/本人/);assert.match(html,/进行中/);assert.match(html,/—/);
});

test('empty materials have one explanation, and unplanned nodes stay in a closed expandable section',async t=>{
 const dir=mkdtempSync('/tmp/god-empty-material-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirement-material.jsx'],outfile:join(dir,'material.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {RequirementMaterial}=await import(pathToFileURL(join(dir,'material.mjs')));
 const html=renderToStaticMarkup(React.createElement(RequirementMaterial,{context:{documents:[],descriptions:[],schedules:[{key:'dev',name:'服务端研发',start:null,end:null,people:[],state:'not_started'}]}}));
 assert.equal((html.match(/此工作项尚未填写文档或描述/g)??[]).length,1);assert.doesNotMatch(html,/相关描述字段为空|平台尚未填写需求文档链接/);assert.match(html,/<details class="unscheduled">/);assert.match(html,/查看未排期节点（1）/);assert.match(html,/未开始/);
 const single=renderToStaticMarkup(React.createElement(RequirementMaterial,{body:'仅此描述',context:{documents:[],descriptions:[{key:'description',name:'描述',text:'仅此描述'}],schedules:[]}}));assert.equal((single.match(/仅此描述/g)??[]).length,1);
});

test('personal schedule rows with dates display scheduled even without a workflow state',async t=>{
 const dir=mkdtempSync('/tmp/god-schedule-status-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/requirement-material.jsx'],outfile:join(dir,'material.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {RequirementMaterial}=await import(pathToFileURL(join(dir,'material.mjs')));
 const html=renderToStaticMarkup(React.createElement(RequirementMaterial,{context:{documents:[],descriptions:[],schedules:[{key:'person:dev:me',name:'研发 · 个人排期',start:1792944000000,end:1793116799999,people:[{id:'me',name:'本人'}]}]}}));assert.match(html,/>已排期<\/span>/);assert.doesNotMatch(html,/>未排期<\/span>/);
});

test('only an editable personal row exposes a schedule action',async t=>{
 const dir=mkdtempSync('/tmp/god-schedule-action-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/requirement-material.jsx'],outfile:join(dir,'material.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {RequirementMaterial}=await import(pathToFileURL(join(dir,'material.mjs')));
 const html=renderToStaticMarkup(React.createElement(RequirementMaterial,{context:{documents:[],descriptions:[],schedules:[{key:'mine',name:'我的排期',start:null,end:null,people:[{id:'me',name:'本人'}],nodeId:'dev',personId:'me',editable:true},{key:'other',name:'他人排期',start:1000,end:2000,people:[{id:'other',name:'他人'}],nodeId:'dev',personId:'other',editable:false}]},onEditSchedule(){}}));assert.equal((html.match(/class="text-button"/g)??[]).length,1);assert.match(html,/>排期<\/button>/);
});

test('project settings use a non-Git parent directory and Agent without preset checks or release targets',async t=>{
 const dir=mkdtempSync('/tmp/god-project-render-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/projects.jsx'],outfile:join(dir,'projects.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {ProjectSettings}=await import(pathToFileURL(join(dir,'projects.mjs')));
 const html=renderToStaticMarkup(React.createElement(ProjectSettings,{projects:[{id:'p',root:'/repo',revision:-1,repositories:[],executor:'codex',analyst:'codex',reviewer:'claude',environments:[]}],sources:[],perform(){},reload(){}}));
 assert.match(html,/支持包含多个 Git 仓库的父目录/);assert.match(html,/<label>Agent<select/);assert.doesNotMatch(html,/项目检查命令|JSON 参数数组/);assert.match(html,/命令发布目标/);assert.doesNotMatch(html,/已选仓库（每行|可填授权目录|查找目录中的 Git/);
});

test('session UI exposes exact native identity, retains older phases and distinguishes queueing',async t=>{
 const dir=mkdtempSync('/tmp/god-session-render-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {SessionIdentity}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const sessions=[{id:'1',backend:'codex',stage:'analyze',repoIndex:0,sessionId:'native-1'},{id:'2',backend:'claude',stage:'develop',repoIndex:0,sessionId:'claude:native-2'}];
 const html=renderToStaticMarkup(React.createElement(SessionIdentity,{attempt:sessions[1],sessions}));assert.match(html,/claude:native-2/);assert.match(html,/native-1/);assert.match(html,/复制会话 ID/);assert.match(html,/所有阶段的会话（2）/);
 const queued=renderToStaticMarkup(React.createElement(SessionIdentity,{attempt:{state:'queued',backend:'codex'},sessions:[]}));assert.match(queued,/正在排队/);assert.doesNotMatch(queued,/复制会话 ID/);
 const preparing=renderToStaticMarkup(React.createElement(SessionIdentity,{attempt:{state:'preparing',backend:'codex',progress:'正在核对需求'},sessions:[]}));assert.match(preparing,/正在核对需求/);assert.doesNotMatch(preparing,/正在排队/);
});

test('delivery shows automatic publication progress while waiting for the original external operation',async t=>{
 const dir=mkdtempSync('/tmp/god-auto-progress-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {Delivery}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const d={id:'d',title:'需求',project:'p',stage:'release',phaseLabel:'发布',state:'verified',requirement:{body:''},availableActions:[],artifacts:[],releases:[],autoRelease:{enabled:true,environments:['qa'],status:'release_running'}};
 const html=renderToStaticMarkup(React.createElement(Delivery,{delivery:d,perform(){},refresh(){},back(){}}));assert.match(html,/自动发布 · qa/);assert.match(html,/自动发布进行中/);assert.doesNotMatch(html,/平台发布完成/);
});

test('prepared automatic operation exposes recovery even without an error message',async t=>{
 const dir=mkdtempSync('/tmp/god-auto-recovery-ui-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {Delivery}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const d={id:'d',title:'需求',project:'p',stage:'release',phaseLabel:'发布',state:'verified',requirement:{body:''},availableActions:[],artifacts:[],releases:[],autoRelease:{enabled:true,environments:['qa'],status:'git_prepared',gitId:'original-git-id',error:null}};
 const html=renderToStaticMarkup(React.createElement(Delivery,{delivery:d,perform(){},refresh(){},back(){}}));assert.match(html,/核实并继续原自动发布/);
});

test('reference documents show adopted text safely and distinguish missing or partial material',async t=>{
 const dir=mkdtempSync('/tmp/god-reference-material-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));buildSync({entryPoints:['packages/god-ui/requirement-material.jsx'],outfile:join(dir,'material.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {ReferenceDocuments}=await import(pathToFileURL(join(dir,'material.mjs')));
 const html=renderToStaticMarkup(React.createElement(ReferenceDocuments,{documents:[{url:'https://tenant.feishu.cn/docx/a',labels:['PRD'],status:'read',markdown:'<script>unsafe</script>',observedAt:1,readLength:24,hasMediaReferences:true},{url:'https://tenant.feishu.cn/wiki/b',labels:['说明'],status:'partial',markdown:'片段',error:'尚未完整'}],onRetry(){}}));assert.match(html,/正文已完整读取/);assert.match(html,/仅部分正文/);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>unsafe/);assert.match(html,/尚未读取其视觉内容/);assert.match(html,/重新读取文档并分析/);
});

test('session models and reasoning effort are shown separately for current and historical sessions',async t=>{
 const dir=mkdtempSync('/tmp/god-settings-ui-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {SessionIdentity}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const sessions=[{id:'old',sessionId:'old-session',stage:'analyze',repoIndex:0,backend:'codex',model:'gpt-old',reasoningEffort:'low'},{id:'new',sessionId:'new-session',stage:'design',repoIndex:0,backend:'codex',model:'gpt-new',reasoningEffort:'high'}];
 const html=renderToStaticMarkup(React.createElement(SessionIdentity,{attempt:sessions[1],sessions}));
 assert.match(html,/模型：gpt-new · 思考等级：high/);assert.match(html,/模型：gpt-old · 思考等级：low/);
 const unknown=renderToStaticMarkup(React.createElement(SessionIdentity,{attempt:{backend:'codex',sessionId:'id'}}));assert.match(unknown,/模型：未报告 · 思考等级：未报告/);assert.doesNotMatch(unknown,/gpt-|high/);
});

test('running status names its actual phase and stage strip marks the current step',async t=>{
 const dir=mkdtempSync('/tmp/god-phase-ui-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {Delivery}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 for(const [stage,label] of [['analyze','分析'],['design','设计'],['develop','开发'],['verify','代码审查'],['release','发布'],['acceptance','业务验证']]){
  const d={id:'d',title:'需求',project:'p',stage,phaseLabel:label,state:'running',requirement:{body:''},availableActions:[],artifacts:[],releases:[]};
  const html=renderToStaticMarkup(React.createElement(Delivery,{delivery:d,perform(){},refresh(){},back(){}}));
  assert.ok(html.includes('>'+label+'中</span>'));assert.ok(html.includes('aria-current="step">'+label+'<small>当前阶段</small>'));assert.doesNotMatch(html,/>执行中</);
 }
});

test('obsolete analysis is collapsed and valid analysis stays visible',async t=>{
 const dir=mkdtempSync('/tmp/god-history-ui-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {StageArtifacts}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const html=renderToStaticMarkup(React.createElement(StageArtifacts,{artifacts:[{id:'old',stage:'analyze',repoIndex:0,valid:false,text:'旧依据'},{id:'new',stage:'design',repoIndex:0,valid:true,text:'新方案'}]}));
 assert.match(html,/<details class="panel artifact-document historical-artifact"><summary>/);assert.doesNotMatch(html,/<details class="panel artifact-document historical-artifact" open/);assert.match(html,/历史版本，已失效/);assert.match(html,/<details class="panel artifact-document" open="">.*新方案/s);
});

test('source warnings distinguish unstable reads, changed content and an accepted pinned basis',async t=>{
 const dir=mkdtempSync('/tmp/god-source-status-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {SourceStatus}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const render=d=>renderToStaticMarkup(React.createElement(SourceStatus,{delivery:d,refreshSource(){},adopt(){},keep(){}}));
 assert.equal(render({}), '');const unstable=render({sourceIssue:{kind:'unstable'},canKeepSource:true});assert.match(unstable,/需求读取前后不一致/);assert.match(unstable,/沿用当前版本（强制继续）/);assert.doesNotMatch(unstable,/核对并采用新版/);
 const changed=render({sourceIssue:{kind:'changed'},newSnapshotId:'new',attempt:{},canKeepSource:false});assert.match(changed,/当前运行会正常收拢结果/);assert.match(changed,/disabled=""/);
 const pinned=render({sourcePinned:true,sourceIssue:{kind:'changed'},newSnapshotId:'new'});assert.match(pinned,/正在沿用已确认的需求版本/);assert.match(pinned,/原已授权的提交、发布/);assert.doesNotMatch(pinned,/强制继续/);assert.match(pinned,/核对并采用新版/);
});

test('version decisions compare titles and document/bug fields even when both bodies are empty',async t=>{
 const dir=mkdtempSync('/tmp/god-source-compare-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});const {RequirementComparison}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const version=(title,url,bug)=>({title,body:'',requirementContext:{documents:[{key:'prd',name:'PRD',text:url,links:[url]}],descriptions:[{key:'bug',name:'缺陷描述',text:bug}],schedules:[{key:'dev',name:'不属于内容差异的排期'}]}});
 const previous=version('原需求标题','https://example.test/old','原缺陷描述'),incoming=version('新需求标题','https://example.test/new','新缺陷描述');
 const html=renderToStaticMarkup(React.createElement(RequirementComparison,{previous,incoming}));for(const text of ['原需求标题','新需求标题','https://example.test/old','https://example.test/new','原缺陷描述','新缺陷描述'])assert.ok(html.includes(text));assert.doesNotMatch(html,/不属于内容差异的排期/);assert.match(html,/>https:\/\/example.test\/old<\/a>/);assert.match(html,/>https:\/\/example.test\/new<\/a>/);
 previous.requirementContext.documents[0].text='原文档字段说明';incoming.requirementContext.documents[0].text='新文档字段说明';const notes=renderToStaticMarkup(React.createElement(RequirementComparison,{previous,incoming}));assert.match(notes,/>原文档字段说明<\/pre>/);assert.match(notes,/>新文档字段说明<\/pre>/);
 const unstable=renderToStaticMarkup(React.createElement(RequirementComparison,{previous}));assert.match(unstable,/尚无可靠的新版本/);assert.match(unstable,/原需求标题/);
});

test('review and business acceptance are separate in the existing delivery layout',async t=>{
 const dir=mkdtempSync('/tmp/god-review-ui-');t.after(()=>rmSync(dir,{recursive:true,force:true}));symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
 buildSync({entryPoints:['packages/god-ui/delivery.jsx'],outfile:join(dir,'delivery.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
 const {Delivery,StageArtifacts,StageNavigation}=await import(pathToFileURL(join(dir,'delivery.mjs')));
 const d={id:'d',title:'需求',project:'p',revision:1,stage:'acceptance',phaseLabel:'业务验证',state:'completed',requirement:{body:'需求',version:1},availableActions:[],questions:[],artifacts:[],releases:[],decisions:[]};
 const html=renderToStaticMarkup(React.createElement(Delivery,{delivery:d,project:{},perform:()=>{},refresh:()=>{},back:()=>{}}));
 for(const label of ['代码审查','业务验证','验收报告'])assert.ok(html.includes(label));
 const reviewNavigation=renderToStaticMarkup(React.createElement(StageNavigation,{stage:'verify',currentStage:'acceptance',tab:'current',onStage:()=>{},onTab:()=>{}}));assert.ok(reviewNavigation.includes('检查结果'));assert.ok(!reviewNavigation.includes('接口与业务结果'));assert.ok(html.includes('接口与业务结果'));
 const artifacts=[{id:'r',stage:'verify',repoIndex:0,valid:true,text:'Standards 与 Spec 结果'},{id:'a',stage:'acceptance',valid:true,text:'真实接口业务断言'}];
 const review=renderToStaticMarkup(React.createElement(StageArtifacts,{artifacts,stage:'verify'}));assert.ok(review.includes('Standards'));assert.ok(!review.includes('真实接口'));
 const business=renderToStaticMarkup(React.createElement(StageArtifacts,{artifacts,stage:'acceptance'}));assert.ok(business.includes('真实接口'));assert.ok(!business.includes('NaN'));
});
