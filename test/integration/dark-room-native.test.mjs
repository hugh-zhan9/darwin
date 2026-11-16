import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ClaudeAgent,claudeEnvironment} from '../../src/agents/claude.ts';
import {Store} from '../../src/store.mjs';

async function until(check) {for(let i=0;i<300;i++){const result=await check();if(result)return result;await delay(30);}throw new Error('managed execution fixture timed out');}
function killFixturePid(file, marker) {
 if (!existsSync(file)) return;
 const pid=Number(readFileSync(file,'utf8'));
 if (!Number.isSafeInteger(pid) || pid <= 1) return;
 try { if(execFileSync('ps',['-p',String(pid),'-o','command='],{encoding:'utf8'}).includes(marker)) process.kill(pid,'SIGKILL'); } catch { /* Already exited, or identity no longer matches. */ }
}
async function fixture(t,{queryFn}={}) {
 const root=realpathSync(mkdtempSync('/tmp/darwin-native-')),project=join(root,'project'),home=join(root,'home');mkdirSync(project);mkdirSync(home);
 const events=[],bodies=[],records=new Map(),recordPath=join(root,'groups.json');let scenario='text',sent=false;
 const server=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  if(!req.url.startsWith('/v1/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({input_tokens:10}));}
  const body=JSON.parse(raw);bodies.push(body);
  let block={type:'text',text:JSON.stringify({protocol:'room-plan/v1',summary:'fixture',commands:[]})};
  if(!sent&&scenario==='attack'){sent=true;block={type:'tool_use',id:'attack',name:'Bash',input:{command:'touch prohibited'}};}
  if(!sent&&['background','foreground','foreground-complete'].includes(scenario)){
   sent=true;const script=`require('node:fs').writeFileSync(${JSON.stringify(join(root,'tool.pid'))},String(process.pid));${scenario==='foreground-complete'?'':'setInterval(()=>{},1000)'}`;
   const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
   block={type:'tool_use',id:'shell',name:'Bash',input:{command:`${quote(process.execPath)} -e ${quote(script)}`,description:'fixture process',...(scenario==='background'?{run_in_background:true}:{})}};
  }
  if(!body.stream){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({id:'msg',type:'message',role:'assistant',model:body.model,content:[block],stop_reason:block.type==='text'?'end_turn':'tool_use',usage:{input_tokens:10,output_tokens:10}}));}
  res.writeHead(200,{'content-type':'text/event-stream'});const emit=data=>res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  emit({type:'message_start',message:{id:'msg',type:'message',role:'assistant',model:body.model,content:[],usage:{input_tokens:10,output_tokens:0}}});
  emit({type:'content_block_start',index:0,content_block:block.type==='text'?{type:'text',text:''}:{...block,input:{}}});
  emit({type:'content_block_delta',index:0,delta:block.type==='text'?{type:'text_delta',text:block.text}:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}});
  emit({type:'content_block_stop',index:0});emit({type:'message_delta',delta:{stop_reason:block.type==='text'?'end_turn':'tool_use'},usage:{output_tokens:10}});emit({type:'message_stop'});res.end();
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const config={projects:{test:project}},store=new Store(join(root,'state'),config);
 const env=claudeEnvironment({PATH:process.env.PATH,HOME:home,TMPDIR:root,CLAUDE_CONFIG_DIR:join(home,'.claude'),ANTHROPIC_API_KEY:'fixture',ANTHROPIC_BASE_URL:`http://127.0.0.1:${server.address().port}`,CLAUDE_CODE_MAX_RETRIES:'0'});
 let failAt=0,persists=0;
 const context=id=>({active:true,mode:store.threadMode(id),managedExecution:{evidence:records.get(id)??null,persist:e=>{if(++persists===failAt)throw new Error('fixture storage failed');records.set(id,structuredClone(e));writeFileSync(recordPath,JSON.stringify([...records]));}}});
 const agents=[];const make=()=>{const a=new ClaudeAgent({config,store,env,...(queryFn?{queryFn}:{})});a.context=context;a.eventHandler=async e=>events.push(e);agents.push(a);return a;};
 const agent=make();
 t.after(async()=>{for(const a of agents)await a.close();killFixturePid(join(root,'tool.pid'),root);store.close();server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});});
 return{root,project,agent,events,bodies,records,make,context,setFailure:n=>{failAt=n;persists=0;},setScenario:s=>{scenario=s;sent=false;},ended:(id,turn)=>until(()=>events.find(e=>e.type==='completed'&&e.sessionId===id&&e.runId===turn))};
}

test('real Claude SDK managed inspect returns bound structured output, rejects write tools and resumes same session', {timeout:30000}, async t=>{
 const f=await fixture(t);const session=await f.agent.create(f.project,'inspect');
 for(const scenario of ['attack','text']){
  f.setScenario(scenario);const turn=await f.agent.start(session.id,[{type:'text',text:scenario}]);const end=await f.ended(session.id,turn.id);assert.equal(end.status,'completed',end.error?.message);
  await f.agent.assertExecutionEnded(session.id,turn.id);
  assert.equal(JSON.parse(f.events.filter(e=>e.type==='message'&&e.runId===turn.id).at(-1).text).protocol,'room-plan/v1');
  await assert.rejects(f.agent.assertExecutionEnded(session.id,'old-turn'),{code:'execution_children_unknown'});
 }
 assert.equal(existsSync(join(f.project,'prohibited')),false);
 assert(f.bodies.every(b=>(b.tools??[]).every(tool=>tool.name==='mcp__inspection__project_query')));
 await f.agent.close();const recovered=f.make();await recovered.assertExecutionEnded(session.id,f.records.get(session.id).turnId);assert.equal((await recovered.resume(session.id)).id,session.id);
});

test('real Claude SDK managed foreground cancellation without terminal hook evidence retains ownership', {timeout:30000},async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project);f.setScenario('foreground');
 const turn=await f.agent.start(s.id,[{type:'text',text:'foreground fixture'}]);await until(()=>existsSync(join(f.root,'tool.pid')));
 await assert.rejects(f.agent.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
 const toolPid=Number(readFileSync(join(f.root,'tool.pid'),'utf8')),cliPid=f.records.get(s.id).processGroupId;assert(toolPid>1&&cliPid>1);
 const details=pid=>execFileSync('ps',['-p',String(pid),'-o','pid=,ppid=,pgid='],{encoding:'utf8'}).trim().split(/\s+/).map(Number);
 const before={cli:details(cliPid),tool:details(toolPid)};
 await f.agent.interruptAndWait(s.id,turn.id);const end=await f.ended(s.id,turn.id);
 let toolAlive=false;try{toolAlive=execFileSync('ps',['-p',String(toolPid),'-o','command='],{encoding:'utf8'}).includes(f.root);}catch{}
 t.diagnostic(JSON.stringify({ending:'interruptAndWait',before,toolAlive,status:end.status,evidence:f.records.get(s.id)}));
 assert.equal(end.status,'unknown');assert.deepEqual(f.records.get(s.id).pendingToolUseIds,['shell']);await assert.rejects(f.agent.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
});

for (const ending of ['close','cli-crash']) test(`real Claude SDK managed foreground ${ending} cannot release a surviving command`, {timeout:30000},async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project);f.setScenario('foreground');
 const turn=await f.agent.start(s.id,[{type:'text',text:'foreground termination fixture'}]);await until(()=>existsSync(join(f.root,'tool.pid')));
 const toolPid=Number(readFileSync(join(f.root,'tool.pid'),'utf8')),cli=f.agent.runs.get(s.id).child;
 assert(Number.isSafeInteger(toolPid)&&toolPid>1);assert(cli?.pid>1);
 const details=pid=>execFileSync('ps',['-p',String(pid),'-o','pid=,ppid=,pgid='],{encoding:'utf8'}).trim().split(/\s+/).map(Number);
 const before={cli:details(cli.pid),tool:details(toolPid)};assert.equal(before.cli[1],process.pid);assert.equal(before.cli[2],f.records.get(s.id).processGroupId);
 assert(execFileSync('ps',['-p',String(toolPid),'-o','command='],{encoding:'utf8'}).includes(f.root));
 if(ending==='close')await f.agent.close();else cli.kill('SIGKILL');
 const end=await f.ended(s.id,turn.id);
 let toolAlive=false;try{toolAlive=execFileSync('ps',['-p',String(toolPid),'-o','command='],{encoding:'utf8'}).includes(f.root);}catch{}
 t.diagnostic(JSON.stringify({ending,before,toolAlive,status:end.status,evidence:f.records.get(s.id)}));
 const observer=ending==='close'?f.make():f.agent;
 if(toolAlive){assert.equal(end.status,'unknown','a surviving foreground command must retain ownership');await assert.rejects(observer.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});}
 else if(end.status!=='unknown')await observer.assertExecutionEnded(s.id,turn.id);
});

test('real Claude SDK completed foreground hook clears known tool evidence', {timeout:30000},async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project);f.setScenario('foreground-complete');
 const turn=await f.agent.start(s.id,[{type:'text',text:'complete foreground fixture'}]);const end=await f.ended(s.id,turn.id);
 assert.equal(end.status,'completed',end.error?.message);assert.deepEqual(f.records.get(s.id).pendingToolUseIds,[]);await f.agent.assertExecutionEnded(s.id,turn.id);
});

for(const phase of ['before','after'])test(`real Claude SDK foreground ${phase}-tool persistence failure preserves unknown`,{timeout:30000},async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project);f.setScenario('foreground-complete');f.setFailure(phase==='before'?3:4);
 const turn=await f.agent.start(s.id,[{type:'text',text:'failed tool evidence fixture'}]);const end=await f.ended(s.id,turn.id);
 assert.equal(end.status,'unknown');assert.equal(f.records.get(s.id).settledStatus,undefined);await assert.rejects(f.agent.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
 if(phase==='before')assert.equal(existsSync(join(f.root,'tool.pid')),false,'PreToolUse storage failure must deny execution even in bypassPermissions mode');
 else assert.deepEqual(f.records.get(s.id).pendingToolUseIds,['shell']);
});

test('backgrounded foreground completion records its task before a later SDK snapshot',async t=>{
 const queryFn=({options})=>{let child;const it=(async function*(){child=options.spawnClaudeCodeProcess({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],cwd:options.cwd,env:options.env});const session_id=options.sessionId??options.resume;
 yield {type:'system',subtype:'init',model:'fixture',session_id};
 const hook={session_id,tool_use_id:'shell',tool_name:'Bash',tool_input:{command:'fixture'}};
 const pre=await options.hooks.PreToolUse[0].hooks[0]({...hook,hook_event_name:'PreToolUse'});assert.equal(pre.hookSpecificOutput.permissionDecision,'allow');
 await options.hooks.PostToolUse[0].hooks[0]({...hook,hook_event_name:'PostToolUse',tool_response:{backgroundTaskId:'known-background'}});
 yield {type:'result',subtype:'success',session_id};})();it.close=()=>{if(child?.pid>1)child.kill('SIGTERM');};return it;};
 const f=await fixture(t,{queryFn});const s=await f.agent.create(f.project);const turn=await f.agent.start(s.id,[{type:'text',text:'background handoff'}]);const end=await f.ended(s.id,turn.id);
 assert.equal(end.status,'unknown');assert.deepEqual(f.records.get(s.id).pendingToolUseIds,[]);assert.deepEqual(f.records.get(s.id).pendingTaskIds,['known-background']);
});

test('real Claude SDK background task cannot be reported completed merely because query returned', {timeout:30000},async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project);f.setScenario('background');
 const turn=await f.agent.start(s.id,[{type:'text',text:'background fixture'}]);await until(()=>existsSync(join(f.root,'tool.pid')));const end=await f.ended(s.id,turn.id);
 assert.equal(end.status,'unknown');assert(f.records.get(s.id).pendingTaskIds.length>0);await assert.rejects(f.agent.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
 await f.agent.close();const recovered=f.make();assert.equal((await recovered.read(s.id)).status.type,'unknown');
});

test('managed evidence failure before creation sends no query; lost group recording after spawn remains unknown',async t=>{
 let calls=0;
 const queryFn=({options})=>{calls++;let child;const it=(async function*(){child=options.spawnClaudeCodeProcess({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],cwd:options.cwd,env:options.env});yield {type:'system',subtype:'init',model:'fixture',session_id:options.sessionId??options.resume};yield {type:'result',subtype:'success',session_id:options.sessionId??options.resume};})();it.close=()=>{if(child?.pid>1)child.kill('SIGTERM');};it.interrupt=async()=>it.close();return it;};
 const f=await fixture(t,{queryFn});const s=await f.agent.create(f.project);
 f.setFailure(1);await assert.rejects(f.agent.start(s.id,[{type:'text',text:'first'}]),/storage failed/);assert.equal(calls,0);
 f.setFailure(2);await assert.rejects(f.agent.start(s.id,[{type:'text',text:'second'}]));await until(()=>f.events.some(e=>e.type==='completed'));assert.equal(f.events.at(-1).status,'unknown');
 assert.equal(f.records.get(s.id).processGroupId,null);assert.equal((await f.agent.read(s.id)).status.type,'unknown');
});


test('missing or incomplete persisted closure never becomes ended after restart',async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project,'inspect');const turn=await f.agent.start(s.id,[{type:'text',text:'closed'}]);await f.ended(s.id,turn.id);
 await f.agent.close();const evidence=structuredClone(f.records.get(s.id));const recovered=f.make();
 f.records.set(s.id,{...evidence,settledStatus:undefined});await assert.rejects(recovered.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
 f.records.set(s.id,null);await assert.rejects(recovered.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
 f.records.set(s.id,evidence);await recovered.assertExecutionEnded(s.id,turn.id);
});

test('failed final persistence cannot release the run using an older empty task snapshot',async t=>{
 const f=await fixture(t);const s=await f.agent.create(f.project,'inspect');f.setFailure(3);
 const turn=await f.agent.start(s.id,[{type:'text',text:'failed settlement'}]);const end=await f.ended(s.id,turn.id);assert.equal(end.status,'unknown');assert.equal(f.records.get(s.id).settledStatus,undefined);
 await f.agent.close();const recovered=f.make();assert.equal((await recovered.read(s.id)).status.type,'unknown');await assert.rejects(recovered.assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
});


test('spawn error combined with group persistence failure stays unknown without an uncaught child error',async t=>{
 const queryFn=({options})=>{const it=(async function*(){options.spawnClaudeCodeProcess({command:'/darwin-fixture-missing-executable',args:[],cwd:options.cwd,env:options.env});})();it.close=()=>{};return it;};
 const f=await fixture(t,{queryFn});const s=await f.agent.create(f.project);f.setFailure(2);
 await assert.rejects(f.agent.start(s.id,[{type:'text',text:'spawn failure'}]));await until(()=>f.events.some(e=>e.type==='completed'));
 assert.equal(f.events.at(-1).status,'unknown');assert.equal((await f.agent.read(s.id)).status.type,'unknown');
});


test('a late task start after an empty snapshot still blocks completion and restart',async t=>{
 const queryFn=({options})=>{let child;const it=(async function*(){child=options.spawnClaudeCodeProcess({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],cwd:options.cwd,env:options.env});const session_id=options.sessionId??options.resume;
 yield {type:'system',subtype:'init',model:'fixture',session_id};yield {type:'system',subtype:'background_tasks_changed',tasks:[],session_id};yield {type:'system',subtype:'task_started',task_id:'late',session_id};yield {type:'result',subtype:'success',session_id};})();it.close=()=>{if(child?.pid>1)child.kill('SIGTERM');};return it;};
 const f=await fixture(t,{queryFn});const s=await f.agent.create(f.project);const turn=await f.agent.start(s.id,[{type:'text',text:'late background start'}]);const end=await f.ended(s.id,turn.id);
 assert.equal(end.status,'unknown');assert.deepEqual(f.records.get(s.id).pendingTaskIds,['late']);await f.agent.close();await assert.rejects(f.make().assertExecutionEnded(s.id,turn.id),{code:'execution_children_unknown'});
});

test('an asynchronous persistence callback is rejected before native creation',async t=>{
 let calls=0;const f=await fixture(t,{queryFn:()=>{calls++;throw new Error('must not start');}});const s=await f.agent.create(f.project);
 const original=f.agent.context;f.agent.context=id=>{const c=original(id);return {...c,managedExecution:{evidence:c.managedExecution.evidence,persist:async()=>{}}};};
 await assert.rejects(f.agent.start(s.id,[{type:'text',text:'async persistence'}]),/同步持久化/);assert.equal(calls,0);
});
