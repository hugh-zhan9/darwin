import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPiTransport } from '../../src/darwin-chat-pi.mjs';
import { runDarwinChat } from '../../src/darwin-chat.mjs';
import { createChatDiagnosticLog, readChatDiagnosticLogs } from '../../src/darwin-chat-log.mjs';

async function fixture(t,respond,{reasoning=false}={}) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'darwin-pi-synthetic-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const profileDir=join(home,'pi'), root=join(home,'project'),stateDir=join(home,'state');
  for(const dir of [profileDir,root,stateDir])mkdirSync(dir);
  writeFileSync(join(profileDir,'AGENTS.md'),'DO_NOT_SEND_AGENT_CONTEXT_FIXTURE');
  writeFileSync(join(profileDir,'settings.json'),JSON.stringify({defaultProvider:'fixture',defaultModel:'local'}));
  writeFileSync(join(root,'source.mjs'),'export const testedValue = 42;\n');
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args],{stdio:'ignore'});
  git('init','-q');git('add','source.mjs');
  const requests=[];
  const server=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    requests.push(body);
    const number=requests.length;
    const result=await respond(body,number);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=event=>res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    emit({type:'message_start',message:{id:'fixture-'+number,type:'message',role:'assistant',model:'local',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    emit({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
    emit({type:'content_block_delta',index:0,delta:{type:'text_delta',text:JSON.stringify(result)}});
    emit({type:'content_block_stop',index:0});
    emit({type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:10}});
    emit({type:'message_stop'});res.end();
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  writeFileSync(join(profileDir,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:'http://127.0.0.1:'+server.address().port,api:'anthropic-messages',apiKey:'fixture-key',
    models:[{id:'local',input:['text'],reasoning,contextWindow:64000,maxTokens:1024}]}}}));
  const model=await createPiTransport({profileDir});
  t.after(()=>model.close());
  return {root,stateDir,model,requests};
}
const proposal=(action,args)=>({action,args});
test('pinned pi SDK supplies real model requests and observes Darwin tool results without native tools or context files', { timeout:30000 }, async t=>{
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
  const rows=readChatDiagnosticLogs({directory,sessionId:record.id});
  assert.deepEqual(rows.map(row=>row.event),[
    'session-start','turn-start','model-start','model-end','tool-start','tool-end',
    'model-start','model-end','turn-end','command','session-end',
  ]);
  assert.ok(rows.some(row=>row.event==='tool-end'&&row.action==='read'&&Number.isFinite(row.durationMs)));
  assert.doesNotMatch(JSON.stringify(rows),/testedValue|Observed 42|source\.mjs|fixture-key/);
});

test('pinned pi SDK sends concurrent isolated child contexts and returns their exact dispatch replies', {timeout:15000},async t=>{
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

test('session-local effort is applied by the pinned Pi SDK on actual synthetic requests without global mutation', {timeout:12000},async t=>{
  const {model,requests}=await fixture(t,()=>proposal('finish',{text:'fixture'}),{reasoning:true});
  const effort=await model.effort('high');
  assert.equal(effort.accepted,true);
  const denied=await model.effort('not-a-level');
  assert.equal(denied.accepted,false);
  assert.equal(denied.current,'high');
  await model.decide({goal:'fixture'},AbortSignal.timeout(5000));
  assert.ok(requests[0].thinking,'provider wire request includes reasoning');
  model.resetEffort();
  assert.notEqual((await model.effort()).current,'high');
});
