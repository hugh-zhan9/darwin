import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPiTransport } from '../../src/darwin-chat-pi.mjs';
import { runDarwinChat } from '../../src/darwin-chat.mjs';

test('pinned pi SDK supplies real model requests and observes Darwin tool results without native tools or context files', { timeout:30000 }, async t=>{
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
    const result=requests.length===1?{action:'read',args:{path:'source.mjs'}}:{action:'finish',args:{text:'Observed 42.'}};
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=event=>res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    emit({type:'message_start',message:{id:'fixture-'+requests.length,type:'message',role:'assistant',model:'local',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    emit({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
    emit({type:'content_block_delta',index:0,delta:{type:'text_delta',text:JSON.stringify(result)}});
    emit({type:'content_block_stop',index:0});
    emit({type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:10}});
    emit({type:'message_stop'});res.end();
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  writeFileSync(join(profileDir,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:'http://127.0.0.1:'+server.address().port,api:'anthropic-messages',apiKey:'fixture-key',
    models:[{id:'local',input:['text'],reasoning:false,contextWindow:64000,maxTokens:1024}]}}}));
  const model=await createPiTransport({profileDir});
  t.after(()=>model.close());
  const inputs=['What is testedValue?','/quit'];
  const record=await runDarwinChat({config:{root,stateDir},options:{project:'demo'},transport:model,signal:new AbortController().signal,
    io:{question:async()=>inputs.shift(),progress:()=>{},answer:()=>{},confirm:async()=>false}});
  assert.equal(record.turns[0].state,'answered');
  assert.equal(requests.length,2);
  assert.match(JSON.stringify(requests[1].messages),/testedValue = 42/);
  assert.doesNotMatch(JSON.stringify(requests),/DO_NOT_SEND_AGENT_CONTEXT_FIXTURE/);
  assert.deepEqual(requests.flatMap(req=>req.tools??[]),[]);
});
