import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {CodexAgent} from '../src/agents/codex.mjs';
import {ClaudeAgent} from '../src/agents/claude.ts';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {workbenchFixture} from './fixtures/workbench.mjs';

function roots(f){const second=join(f.dir,'second');mkdirSync(second);writeFileSync(join(f.repo,'same.txt'),'original');writeFileSync(join(second,'same.txt'),'current');return second;}
test('Codex phase query uses current root and denies traversal and a delayed old turn',async t=>{
 const f=workbenchFixture(t),second=roots(f),rpc=new EventEmitter(),responses=[];
 rpc.respond=async(id,value)=>responses.push({id,...value});rpc.reject=async(id,message)=>responses.push({id,rejected:message});
 const agent=new CodexAgent({rpc,config:f.config,flux:{close(){}},log(){}});
 let run='one',waiting;agent.context=()=>({active:true,mode:'inspect',runId:run,queryCwd:second,acceptsRun:async id=>id===run});
 agent.read=async()=>{if(waiting)await waiting;return{id:'phase',cwd:f.repo};};
 const request=(id,path,turnId=run)=>agent.handleRequest({id,method:'item/tool/call',params:{threadId:'phase',turnId,tool:'project_query',arguments:{operation:'read',path}}});
 await request(1,'same.txt');assert.equal(JSON.parse(responses.at(-1).contentItems[0].text).text,'current');
 await request(2,'../repo/same.txt');assert.equal(responses.at(-1).success,false);
 let release;waiting=new Promise(resolve=>{release=resolve;});const pending=request(3,'same.txt');await new Promise(r=>setImmediate(r));run='two';release();await pending;assert.ok(responses.find(row=>row.id===3)?.rejected);
});

test('Claude inspection MCP reads current phase repository and refuses original repository traversal',async t=>{
 const f=workbenchFixture(t),second=roots(f);f.config.projects.other=second;
 let options,finish;const done=new Promise(r=>{finish=r;});
 const queryFn=input=>{options=input.options;return Object.assign((async function*(){yield{type:'system',subtype:'init'};await done;yield{type:'result',subtype:'success',is_error:false};})(),{close(){},interrupt:async()=>{finish();}});};
 const agent=new ClaudeAgent({config:f.config,store:f.store,queryFn});agent.context=()=>({active:true,mode:'inspect',queryCwd:second});
 const session=await agent.create(f.repo,'inspect');await agent.start(session.id,[{type:'text',text:'review'}]);
 const client=new Client({name:'test',version:'1.0.0'}),[left,right]=InMemoryTransport.createLinkedPair();
 await options.mcpServers.inspection.instance.connect(right);await client.connect(left);
 const result=await client.callTool({name:'project_query',arguments:{operation:'read',path:'same.txt'}});assert.equal(JSON.parse(result.content[0].text).text,'current');
 const denied=await client.callTool({name:'project_query',arguments:{operation:'read',path:'../repo/same.txt'}});assert.equal(denied.isError,true);
 await client.close();finish();await agent.runs.get(session.id)?.done;await agent.close();
});

function delayedCodexQueries(f) {
 const rpc=new EventEmitter(),responses=[],validations=[];let state={active:true,mode:'inspect',runId:'same-turn',queryCwd:f.dir,queryRoots:[f.dir],accepted:true,generation:0},gate=null,entered=0;
 rpc.respond=async(id,value)=>responses.push({id,...value});rpc.reject=async(id,message)=>responses.push({id,rejected:message});
 rpc.request=async(method,params)=>{assert.equal(method,'thread/read');assert.equal(params.threadId,'scope-session');entered++;if(gate)await gate;return{thread:{id:'scope-session',cwd:f.dir,source:'appServer',status:{type:'active'}}};};
 const agent=new CodexAgent({rpc,config:{...f.config,projects:{p:f.dir}},flux:{close(){}},log(){}});
 agent.context=()=>{const snapshot=state;return{...snapshot,acceptsRun:async turnId=>snapshot.accepted&&turnId===snapshot.runId,validate:thread=>{assert.equal(thread.id,'scope-session');validations.push(snapshot.generation);}};};
 const request=(id,path)=>agent.handleRequest({id,method:'item/tool/call',params:{threadId:'scope-session',turnId:'same-turn',tool:'project_query',arguments:{operation:'read',path}}});
 return{agent,responses,validations,request,setState:patch=>{state={...state,...patch};},hold:()=>{let release;gate=new Promise(resolve=>{release=resolve;});return release;},entered:()=>entered};
}

test('Codex uses adopted child scope at the actual query point after a delayed native read',async t=>{
 const f=workbenchFixture(t),q=delayedCodexQueries(f);writeFileSync(join(f.dir,'parent-only.txt'),'unselected parent data');writeFileSync(join(f.repo,'selected-only.txt'),'selected repository data');
 await q.request(1,'parent-only.txt');assert.equal(q.responses.at(-1).success,true);
 const release=q.hold(),parent=q.request(2,'parent-only.txt'),child=q.request(3,'selected-only.txt');await new Promise(r=>setImmediate(r));assert.equal(q.entered(),3);
 q.validations.length=0;q.setState({queryCwd:f.repo,queryRoots:[f.repo],generation:1});release();await Promise.all([parent,child]);
 const denied=q.responses.find(r=>r.id===2),allowed=q.responses.find(r=>r.id===3);assert.equal(denied.success,false);assert.ok(!denied.contentItems[0].text.includes('unselected parent data'));assert.equal(allowed.success,true);assert.equal(JSON.parse(allowed.contentItems[0].text).text,'selected repository data');assert.ok(q.validations.length>0&&q.validations.every(v=>v===1));
});

test('Codex revalidates acceptsRun after delayed native read even if active mode and run ID remain unchanged',async t=>{
 const f=workbenchFixture(t),q=delayedCodexQueries(f);writeFileSync(join(f.dir,'allowed-before.txt'),'revoked turn data');const release=q.hold(),pending=q.request(1,'allowed-before.txt');await new Promise(r=>setImmediate(r));assert.equal(q.entered(),1);
 q.setState({accepted:false});release();await pending;assert.match(q.responses.at(-1).rejected,/轮次已失效/);assert.equal(q.responses.some(r=>r.contentItems?.some(item=>item.text.includes('revoked turn data'))),false);
});
