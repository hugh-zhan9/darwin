import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const dir=mkdtempSync('/tmp/god-decision-test-');
symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
buildSync({entryPoints:['packages/god-ui/decision-questions.jsx','packages/god-ui/delivery.jsx'],outdir:dir,outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',packages:'external'});
const {decisionNote,DecisionQuestions}=await import(pathToFileURL(join(dir,'decision-questions.mjs')));
const {Delivery}=await import(pathToFileURL(join(dir,'delivery.mjs')));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
const questions=[{id:'date',text:'Q1. 日期基线？',options:['保留登记日','切换除息日']},{id:'tax',text:'Q2. 税费如何处理？',options:['确认后走更正']}];

test('each question has its own unselected radio group and a custom answer row',()=>{
 const html=renderToStaticMarkup(React.createElement(DecisionQuestions,{questions,onChange(){}}));
 assert.equal((html.match(/type="radio"/g)??[]).length,5);
 assert.equal((html.match(/自定义输入/g)??[]).length,2);
 assert.equal(new Set([...html.matchAll(/name="([^"]+)"/g)].map(x=>x[1])).size,2);
 assert.doesNotMatch(html,/checked=""|<textarea/);
 const selected=renderToStaticMarkup(React.createElement(DecisionQuestions,{questions,answers:{date:{choice:0},tax:{choice:'custom',text:'<script>仅业务确认后派发</script>'}},onChange(){}}));
 assert.equal((selected.match(/checked=""/g)??[]).length,2);
 assert.equal((selected.match(/<textarea/g)??[]).length,1);
 assert.match(selected,/&lt;script&gt;/);
});

test('decision records pair every selected or custom answer with its question and optional notes',()=>{
 const result=decisionNote(questions,{date:{choice:0,text:'旧自定义内容'},tax:{choice:'custom',text:'  收齐后派发  '}},' 补充依据 ');
 assert.equal(result.error,null);
 assert.equal(result.note,'Q1. 日期基线？\n回答：保留登记日\n\nQ2. 税费如何处理？\n回答：收齐后派发\n\n补充说明：补充依据');
 assert.doesNotMatch(result.note,/旧自定义内容/);
 assert.match(decisionNote(questions,{date:{choice:1},tax:{choice:0}}).note,/回答：切换除息日/);
});

test('incomplete, empty custom, invalid selection and oversized answers cannot be submitted',()=>{
 for(const answers of [{},{date:{choice:0}},{date:{choice:0},tax:{choice:'custom',text:'  '}},{date:{choice:9},tax:{choice:0}},{date:{choice:'0'},tax:{choice:0}}]){
  assert.ok(decisionNote(questions,answers,'补充不代替逐题答案').error);
 }
 assert.ok(decisionNote(questions,{date:{choice:0},tax:{choice:'custom',text:'长'.repeat(20000)}}).error);
 assert.equal(decisionNote([],{},'字'.repeat(20000)).error,null);
 assert.ok(decisionNote([],{},'字'.repeat(20001)).error);
});

test('questions without suggestions allow direct text and approval without questions retains freeform notes',()=>{
 const q=[{id:'owner',text:'谁负责？',options:[]}];
 const html=renderToStaticMarkup(React.createElement(DecisionQuestions,{questions:q,onChange(){}}));
 assert.match(html,/<textarea/);assert.doesNotMatch(html,/type="radio"/);
 assert.equal(decisionNote(q,{owner:{text:'资产服务'}}).note,'谁负责？\n回答：资产服务');
 assert.deepEqual(decisionNote([],{},'确认方案'),{note:'确认方案',error:null});
 assert.ok(decisionNote([],{},' ').error);
});

test('current analysis renders actual answer controls, disabled outside a decision',()=>{
 const d={id:'d',title:'现金分红',project:'p',revision:3,snapshotId:'snapshot',stage:'analyze',phaseLabel:'分析',state:'needs_decision',requirement:{body:''},availableActions:[{id:'decide',label:'补充决定并继续'}],questions,artifacts:[],releases:[],decisions:[]};
 const render=delivery=>renderToStaticMarkup(React.createElement(Delivery,{delivery,perform(){},refresh(){},back(){}}));
 const html=render(d);assert.equal((html.match(/type="radio"/g)??[]).length,5);assert.doesNotMatch(html,/可选方向：|disabled=""/);
 assert.match(render({...d,state:'running',availableActions:[]}),/fieldset class="decision-question" disabled=""/);
});
