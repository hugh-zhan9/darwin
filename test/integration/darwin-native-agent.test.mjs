import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDarwinTransport } from '../../src/darwin-chat-http.mjs';
import { runDarwinChat } from '../../src/darwin-chat.mjs';
import { runContinuityCli } from '../../src/darwin-continuity-cli.mjs';
import { ChatGoalBridge } from '../../src/darwin-continuity-chat.mjs';
import { ContinuityStore } from '../../src/darwin-continuity.mjs';
import { createChatDiagnosticLog, readChatDiagnosticLogs } from '../../src/darwin-chat-log.mjs';

async function fixture(t,respond,{reasoning=false,timeoutMs}={}) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'darwin-native-synthetic-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'project'),stateDir=join(home,'state');
  for(const dir of [root,stateDir])mkdirSync(dir);
  writeFileSync(join(root,'AGENTS.md'),'DO_NOT_SEND_AGENT_CONTEXT_FIXTURE');
  writeFileSync(join(root,'source.mjs'),'export const testedValue = 42;\n');
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args],{stdio:'ignore'});
  git('init','-q');git('add','source.mjs');
  const requests=[],requestAuth=[];
  const server=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    requests.push(body);
    requestAuth.push(req.headers.authorization);
    const number=requests.length;
    const result=await respond(body,number);
    if(result?.fixtureStatus){
      res.writeHead(result.fixtureStatus,result.headers??{});
      res.end('synthetic provider status');return;
    }
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(result)}}]}));
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const config={
    modelProviders:{fixture:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',allowLocal:true,
      models:[{id:'local',...(reasoning?{efforts:['low','medium','high']}:{})}]}},
    defaultModel:{provider:'fixture',id:'local'},
  };
  const model=await createDarwinTransport(config,{timeoutMs});
  t.after(()=>model.close());
  return {root,stateDir,model,requests,requestAuth,config,home};
}
const proposal=(action,args)=>({action,args});
test('Darwin native transport sends real model requests and observes Darwin tool results without native tools or context files', { timeout:30000 }, async t=>{
  const {root,stateDir,model,requests}=await fixture(t,(_,i)=>i===1?proposal('read',{path:'source.mjs'}):proposal('finish',{text:'Observed 42.'}));
  const inputs=['What is testedValue?','/quit'];
  const directory=join(stateDir,'diagnostic');
  const logger=createChatDiagnosticLog({directory});
  t.after(()=>logger.close());
  const record=await runDarwinChat({config:{root,stateDir},options:{project:'demo'},transport:model,logger,signal:new AbortController().signal,
    io:{question:async()=>inputs.shift(),progress:()=>{},answer:()=>{},confirm:async()=>false}});
  assert.equal(record.turns[0].state,'answered');
  assert.equal(requests.length,2);
  assert.match(JSON.stringify(requests[1].messages),/testedValue = 42/);
  assert.doesNotMatch(JSON.stringify(requests),/DO_NOT_SEND_AGENT_CONTEXT_FIXTURE/);
  assert.deepEqual(requests.flatMap(req=>req.tools??[]),[]);
  logger.close();
  const rows=readChatDiagnosticLogs({directory,sessionId:record.id});
  assert.deepEqual(rows.map(row=>row.event),[
    'session-start','turn-start','model-start','model-end','tool-start','tool-end',
    'model-start','model-end','turn-end','command','session-end',
  ]);
  assert.ok(rows.some(row=>row.event==='tool-end'&&row.action==='read'&&Number.isFinite(row.durationMs)));
  assert.doesNotMatch(JSON.stringify(rows),/testedValue|Observed 42|source\.mjs|fixture-key/);
});

test('Darwin native transport sends concurrent isolated child contexts and returns their exact dispatch replies', {timeout:15000},async t=>{
  const requestsByRole=new Map(),waiters=[];
  let rootCalls=0,first,second,firstAnswer;
  const {root,stateDir,model}=await fixture(t,body=>{
    const blocks=body.messages.at(-1).content;
    const input=JSON.parse(typeof blocks==='string'?blocks:blocks[0].text);
    if(input.role==='worker'){
      requestsByRole.set(input.workerRole,input);
      return new Promise(resolve=>{
        waiters.push(()=>resolve(proposal('finish',{text:'Exact reply from '+input.workerRole})));
        if(waiters.length===2)for(const release of waiters)release();
      });
    }
    const last=input.observations.at(-1)?.result;
    switch(rootCalls++){
      case 0:return proposal('worker_create',{role:'alpha',task:'Check first sample'});
      case 1:first=last;return proposal('worker_create',{role:'beta',task:'Check second sample'});
      case 2:second=last;return proposal('worker_collect',{id:first.id,revision:1});
      case 3:firstAnswer=last?.answer;return proposal('worker_collect',{id:second.id,revision:1});
      default:return proposal('finish',{text:firstAnswer+' | '+last?.answer});
    }
  });
  const inputs=['Private parent-only sample','/quit'];
  const record=await runDarwinChat({config:{root,stateDir},options:{project:'demo',worker:true},transport:model,signal:AbortSignal.timeout(12000),
    io:{question:async()=>inputs.shift(),progress:()=>{},answer:()=>{},confirm:async()=>false}});
  assert.equal(record.turns[0].answer,'Exact reply from alpha | Exact reply from beta');
  assert.equal(waiters.length,2);
  assert.deepEqual([...requestsByRole.values()].map(value=>value.goal).sort(),['Check first sample','Check second sample']);
  assert.doesNotMatch(JSON.stringify([...requestsByRole.values()]),/Private parent-only sample/);
});

test('session-local effort is applied by Darwin on actual synthetic requests without global mutation', {timeout:12000},async t=>{
  const {model,requests}=await fixture(t,()=>proposal('finish',{text:'fixture'}),{reasoning:true});
  const effort=await model.effort('high');
  assert.equal(effort.accepted,true);
  const denied=await model.effort('not-a-level');
  assert.equal(denied.accepted,false);
  assert.equal(denied.current,'high');
  await model.decide({goal:'fixture'},AbortSignal.timeout(5000));
  assert.equal(requests[0].reasoning_effort,'high');
  model.resetEffort();
  assert.notEqual((await model.effort()).current,'high');
});

test('native read-only goal continuation uses its bound endpoint and refuses rerouted or legacy history',async t=>{
  const {root,stateDir,model,requests,requestAuth,config,home}=await fixture(t,()=>proposal('finish',{text:'Done for review.'}));
  async function start(transport){
    const input=['Original fixture prompt','/exit'];
    return runDarwinChat({config:{root,stateDir},options:{project:'demo'},transport,signal:AbortSignal.timeout(5000),
      io:{question:async()=>input.shift(),progress(){},answer(){}}});
  }
  const session=await start(model);
  const old=await start({selection:model.selection,decide:async()=>JSON.stringify(proposal('finish',{text:'Legacy answer.'}))});
  const bridge=new ChatGoalBridge(new ContinuityStore({root,stateDir,project:'demo'}));
  const goal=bridge.bind({session:session.id,goal:'Review artifact',acceptance:'Owner reviews exact evidence'});
  const legacy=bridge.bind({session:old.id,goal:'Legacy artifact',acceptance:'Owner reviews exact evidence'});
  const path=join(home,'config.json'),base={projects:{demo:root},stateDir,...config};
  const args=goal=>['chat-run-read-only','--project','demo','--id',goal.id,'--revision','1','--note','Inspect current revision','--allow-provider'];
  const announced=[],opts={emit(){},announce:text=>announced.push(text)};
  const secret='synthetic-continuity-inline-5e7b';
  const withSecret={...base,modelProviders:{fixture:{...config.modelProviders.fixture,apiKey:secret}}};
  writeFileSync(path,JSON.stringify({...base,modelProviders:{fixture:{...config.modelProviders.fixture,baseUrl:'http://127.0.0.1:1/v1'}}}),{mode:0o600});
  await assert.rejects(runContinuityCli(args(goal),path,opts),/提供方地址与当前配置不一致/);
  assert.equal(bridge.get(goal.id).revision,1);
  writeFileSync(path,JSON.stringify(withSecret));
  await assert.rejects(runContinuityCli(args(legacy),path,opts),/旧会话没有 Darwin 原生模型绑定/);
  assert.equal(bridge.get(legacy.id).revision,1);
  assert.equal(requests.length,1);
  const result=await runContinuityCli(args(goal),path,opts);
  assert.equal(result.goal.state,'awaiting_review');
  assert.equal(requests.length,2);
  assert.equal(requestAuth[1],'Bearer '+secret);
  assert.ok(!JSON.stringify([requests,announced,result]).includes(secret));
  assert.match(announced.at(-1),/fixture\/local.*chat\/completions/);
  const payload=JSON.parse(requests[1].messages.at(-1).content);
  assert.equal(payload.history.at(-1).prompt,'Original fixture prompt');
  assert.ok(!payload.capabilities.includes('edit'));
});

test('native late model response has true pending lifecycle and renders a specific safe timeout',async t=>{
  const marker='LATE_RESPONSE_MUST_NOT_RENDER';
  const {root,stateDir,model,requests}=await fixture(t,async()=>{
    await delay(360);
    return proposal('finish',{text:marker});
  },{timeoutMs:180});
  const prompts=['fixture question','/quit'],pending=[],answers=[];
  const record=await runDarwinChat({config:{root,stateDir},options:{project:'demo'},transport:model,signal:AbortSignal.timeout(3500),
    io:{question:async()=>prompts.shift(),progress(){},modelPending:value=>pending.push(value),answer:(...args)=>answers.push(args)}});
  assert.equal(requests.length,1);
  assert.deepEqual(pending,[true,false]);
  assert.equal(record.turns[0].state,'incomplete');
  assert.match(answers[0][0],/Model request timed out/);
  assert.equal(answers[0][4].modelFailure,'model_timeout');
  assert.equal(answers[0][4].modelReply,false);
  assert.equal(answers[0][4].retryUsed,0);
  assert.doesNotMatch(JSON.stringify(answers),new RegExp(marker));
});

test('retry reuses one model request and its approved observation without replaying the tool or turn',async t=>{
  const {root,stateDir,model,requests}=await fixture(t,(_body,n)=>{
    if(n===1)return proposal('read',{path:'source.mjs'});
    if(n===2)return {fixtureStatus:503};
    return proposal('finish',{text:'Observed 42 after retry.'});
  },{timeoutMs:3500});
  const prompts=['Read the tracked fixture','/quit'],retry=[],answers=[],progress=[];
  const logger=createChatDiagnosticLog({directory:join(stateDir,'diagnostic')});
  try{
    const record=await runDarwinChat({config:{root,stateDir},options:{project:'demo'},transport:model,logger,foreground:true,modelStepBudgetMs:3500,signal:AbortSignal.timeout(6000),
      io:{question:async()=>prompts.shift(),progress:value=>progress.push(value),modelRetry:value=>retry.push(value),answer:(...args)=>answers.push(args)}});
    assert.deepEqual(retry,[{attempt:1,maxRetries:10},null]);
    assert.equal(requests.length,3);
    assert.deepEqual(requests[1],requests[2]);
    assert.match(JSON.stringify(requests[2]),/testedValue = 42/);
    assert.deepEqual(record.turns[0].steps.map(step=>step.action),['read','finish']);
    assert.equal(record.turns.length,1);
    assert.equal(progress.filter(line=>line.includes('read')).length,1);
    assert.equal(answers[0][0],'Observed 42 after retry.');
    logger.close();
    assert.equal(readChatDiagnosticLogs({directory:join(stateDir,'diagnostic'),sessionId:record.id})
      .filter(row=>row.event==='model-retry').length,1);
  }finally{logger.close();}
});

test('an exhausted retry reports it once without representing a provider response as a model answer',async t=>{
  const {root,stateDir,model,requests}=await fixture(t,()=>({fixtureStatus:503}),{timeoutMs:3500});
  const prompts=['Hello','/quit'],retry=[],answers=[];
  await runDarwinChat({config:{root,stateDir},options:{project:'demo'},transport:model,foreground:true,modelStepBudgetMs:5000,signal:AbortSignal.timeout(8000),
    io:{question:async()=>prompts.shift(),progress(){},modelRetry:value=>retry.push(value),answer:(...args)=>answers.push(args)}});
  assert.deepEqual(retry,[...Array.from({length:10},(_,i)=>({attempt:i+1,maxRetries:10})),null]);
  assert.equal(requests.length,11);
  for(const request of requests.slice(1))assert.deepEqual(request,requests[0]);
  assert.match(answers[0][0],/Retried 10 times/);
  assert.equal(answers[0][1],'incomplete');
  assert.equal(answers[0][4].retryUsed,10);
  assert.equal(answers[0][4].modelReply,false);
});
