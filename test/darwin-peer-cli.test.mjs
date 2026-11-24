import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openPeerMailbox } from '../src/darwin-peers.mjs';
import { parseChatArgs, runDarwinChat } from '../src/darwin-chat.mjs';

const bin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
function fixture(t) {
  const temp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'darwin-peer-cli-')));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const stateDir=join(temp,'state'), root=join(temp,'repo'), config=join(temp,'config.json');
  fs.mkdirSync(stateDir,{mode:0o700}); fs.mkdirSync(root,{mode:0o700});
  assert.equal(spawnSync('/usr/bin/git',['init','-q',root]).status,0);
  fs.writeFileSync(config,JSON.stringify({stateDir,projects:{main:root,alias:root}}),{mode:0o600});
  const raw=(command,args=[],input,project='main')=>spawnSync(process.execPath,
    [bin,'agent','peer',command,'--project',project,'--config',config,...args],{input,encoding:'utf8',timeout:4000});
  const call=(command,sessionId,flags=[],input)=>{
    const r=raw(command,[...(sessionId?['--session',sessionId]:[]),...flags],input);
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const a=call('init').sessionId,b=call('init').sessionId,c=call('init').sessionId;
  const journal=id=>join(stateDir,'agent-chat-v1',id,'session.json');
  return {stateDir,root,a,b,c,call,raw,journal};
}
const msg='请看看这一句。\nPeer text stays separate.';
const reply='只回这一个请求。';

test('actual CLI: independent main sessions opt in, queue, checkpoint, reply and retrieve exact request', async t=>{
  const {a,b,c,raw,call,journal,root,stateDir}=fixture(t);
  assert.notEqual(a,b);
  const request=randomUUID(), flags=['--request',request], send=[...flags,'--to',b];
  assert.deepEqual(call('list',a).peers,[]);
  call('enable',a);
  assert.notEqual(raw('send',['--session',a,...send],msg).status,0);
  call('enable',b);
  assert.deepEqual(call('list',a).peers.map(p=>p.sessionId),[b]);
  assert.notEqual(raw('list',['--session',a],undefined,'alias').status,0);
  assert.equal(call('send',a,send,msg).phase,'queued');
  assert.equal(call('send',a,send,msg).requestId,request);
  assert.notEqual(raw('send',['--session',a,...send],msg+'!').status,0);
  assert.equal(call('inbox',b).pending[0].body,undefined);
  assert.notEqual(raw('accept',['--session',a,...flags]).status,0);
  assert.notEqual(raw('status',['--session',c,...flags]).status,0);
  assert.notEqual(raw('reply',['--session',b,...flags],reply).status,0);
  const accepted=call('accept',b,flags);
  assert.equal(accepted.phase,'received');
  assert.equal(accepted.body,msg);
  assert.equal(accepted.bodyAuthority,'peer-data-only');
  assert.equal(JSON.parse(fs.readFileSync(journal(b),'utf8')).peerReceipts[0].checkpointId,accepted.checkpointId);
  assert.equal(call('accept',b,flags).body,undefined);
  assert.equal(call('accept',b,flags).newReceipt,false);
  assert.equal(call('reply',b,flags,reply).phase,'replied');
  assert.equal(call('reply',b,flags,reply).phase,'replied');
  assert.notEqual(raw('reply',['--session',a,...flags],reply).status,0);
  assert.notEqual(raw('reply',['--session',b,...flags],reply+'!').status,0);
  const received=call('status',a,flags);
  assert.equal(received.response,reply);
  assert.equal(received.responseAuthority,'peer-data-only');
  let seen; let questions=0;
  await runDarwinChat({config:{root,stateDir},options:{project:'main',resume:b},
    signal:new AbortController().signal,io:{question:async()=>questions++?'\/quit':'my own goal',progress(){},answer(){}},
    transport:{decide:async input=>{seen=input;return JSON.stringify({action:'finish',args:{text:'ordinary result'}});}}});
  assert.equal(seen.goal,'my own goal');
  assert.deepEqual(seen.history,[]);
  assert.ok(!JSON.stringify(seen).includes(msg));
  assert.ok(!JSON.stringify(seen).includes(reply));
});

test('actual CLI: busy receiver, missing private durable checkpoint, abnormal claimant and refusal do not run or replay',t=>{
  const {a,b,raw,call,journal,root,stateDir}=fixture(t);
  call('enable',a); call('enable',b);
  const request=randomUUID(), flags=['--request',request];
  call('send',a,[...flags,'--to',b],msg);
  const lock=join(journal(b),'../writer.lock');
  fs.writeFileSync(lock,'',{mode:0o600});
  assert.notEqual(raw('accept',['--session',b,...flags]).status,0);
  assert.equal(call('status',a,flags).phase,'queued');
  fs.unlinkSync(lock);
  const native=openPeerMailbox({stateDir,projectRoot:root,project:'main',sessionId:b});
  const abandoned=native.claim(request);
  assert.ok(abandoned.claimToken);
  assert.equal(call('accept',b,flags).delivery,'unconfirmed');
  assert.equal(call('accept',b,flags).body,undefined);
  assert.notEqual(raw('reply',['--session',b,...flags],reply).status,0);
  assert.equal(call('status',a,flags).phase,'claimed');
  const waiting=['--request',randomUUID()];
  call('send',a,[...waiting,'--to',b],msg);
  call('disable',b);
  assert.deepEqual(call('inbox',b).pending,[]);
  assert.equal(call('refuse',b,waiting,'不接此请求。').delivery,'not_received');
  assert.equal(call('status',a,waiting).phase,'refused');
});

test('model peer tool is typed, requires per-run opt-in and returns only scoped metadata',async t=>{
  const {a,b,call,stateDir,root}=fixture(t);
  call('enable',a);call('enable',b);
  const requestId=randomUUID(), flags=['--request',requestId];
  call('send',a,[...flags,'--to',b],msg);
  call('accept',b,flags);
  call('reply',b,flags,reply);
  assert.equal(call('read',b,flags).body,msg);
  for(const peerRead of [false,true]) {
    const decisions=[];
    let n=0;
    await runDarwinChat({config:{root,stateDir},options:{project:'main',resume:b,peerRead},
      signal:new AbortController().signal,io:{question:async()=>n++?'/quit':'check metadata',progress(){},answer(){}},
      transport:{decide:async input=>{
        decisions.push(input);
        return JSON.stringify(decisions.length===1?{action:'peer_status',args:{requestId}}:{action:'finish',args:{text:'done'}});
      }}});
    assert.equal(decisions[0].capabilities.includes('peer_status'),peerRead);
    assert.equal(decisions[1].observations[0].result.outcome,peerRead?'observed-metadata':'rejected');
    if(peerRead)assert.deepEqual(decisions[1].observations[0].result.metadata,{requestId,from:a,to:b,phase:'replied',delivery:'received'});
    assert.ok(!JSON.stringify(decisions).includes(msg));
    assert.ok(!JSON.stringify(decisions).includes(reply));
  }
});

test('two main sessions: models propose exact send/reply, local owner consents; peer input is not authority',async t=>{
  const {a,b,c,call,journal,stateDir,root}=fixture(t);
  call('enable',a);call('enable',b);call('enable',c);
  const interpret=async ({session= a,proposals,actions,allow=()=>false,peerInput,extra={}})=>{
    const inputs=[], prompts=[];
    let i=0;
    const run=await runDarwinChat({config:{root,stateDir},options:{project:'main',resume:session,peerRead:true,peerPropose:proposals,peerInput,...extra},
      io:{question:async()=>i++?'/quit':'Tell me the exact result of this task.',progress(){},answer(){},
        confirmPeer:async confirmation=>{prompts.push(confirmation);return allow(confirmation);}},
      signal:new AbortController().signal,
      transport:{decide:async input=>{const action=actions[inputs.length];inputs.push(input);return JSON.stringify(action??{action:'finish',args:{text:peerInput?'Summary of '+msg:'done'}});}}});
    return {run,inputs,prompts};
  };
  const ask={action:'peer_propose_send',args:{to:b,body:msg}};
  const denyFlag=await interpret({actions:[ask]});
  assert.equal(denyFlag.prompts.length,0);
  const deny=await interpret({proposals:true,actions:[ask]});
  assert.deepEqual(call('inbox',b).pending,[]);
  assert.equal(deny.prompts[0].body,msg);
  assert.throws(()=>call('status',a,['--request',deny.prompts[0].requestId]));
  const sent=await interpret({proposals:true,actions:[ask],allow:proposal=>{
    const persisted=JSON.parse(fs.readFileSync(journal(a),'utf8'));
    assert.equal(persisted.turns.at(-1).steps.at(-1).fact.requestId,proposal.requestId);
    assert.equal(persisted.turns.at(-1).steps.at(-1).fact.outcome,'pending-local-consent');
    assert.equal(call('inbox',b).pending.length,0);
    return proposal.body===msg&&proposal.to===b;
  }});
  const requestId=sent.prompts[0].requestId, flags=['--request',requestId];
  assert.equal(call('status',a,flags).phase,'queued');
  await assert.rejects(interpret({session:b,proposals:true,peerInput:requestId,actions:[]}));
  await assert.rejects(interpret({session:c,proposals:true,peerInput:requestId,actions:[]}));
  await assert.rejects(interpret({session:b,proposals:true,peerInput:requestId,actions:[],extra:{worker:true}}));
  const accepted=call('accept',b,flags);
  const response={action:'peer_propose_reply',args:{requestId,body:reply}};
  const deniedReply=await interpret({session:b,proposals:true,peerInput:requestId,actions:[response]});
  assert.equal(deniedReply.prompts[0].checkpointId,accepted.checkpointId);
  assert.equal(call('status',a,flags).phase,'received');
  const noImport=await interpret({session:b,proposals:true,actions:[response]});
  assert.equal(noImport.prompts.length,0);
  assert.ok(!JSON.stringify(noImport.inputs).includes(msg));
  const askedOther={action:'peer_propose_reply',args:{requestId:randomUUID(),body:reply}};
  const reader=await interpret({session:b,proposals:true,peerInput:requestId,actions:[askedOther,
    {action:'peer_propose_send',args:{to:c,body:msg}},{action:'read',args:{path:'test.mjs'}},response],
    allow:proposal=>proposal.to===a&&proposal.requestId===requestId&&proposal.body===reply});
  assert.equal(reader.prompts.length,1);
  assert.deepEqual(reader.inputs[0].peerInput,{authority:'peer-data-only',requestId,from:a,body:msg});
  assert.deepEqual(reader.inputs[0].history,[]);
  assert.ok(!reader.inputs[0].capabilities.includes('read'));
  assert.ok(!reader.inputs[0].capabilities.includes('edit'));
  assert.ok(!reader.inputs[0].capabilities.includes('peer_propose_send'));
  assert.deepEqual(call('inbox',c).pending,[]);
  assert.equal(call('status',a,flags).response,reply);
  const done=await interpret({session:b,actions:[]});
  assert.ok(!JSON.stringify(done.inputs).includes(msg),'isolated model summaries do not enter ordinary later context');
});

test('a peer target changing during approval never causes redirection or blind retry',async t=>{
  const {a,b,call,raw,root,stateDir}=fixture(t);
  call('enable',a);call('enable',b);
  let requestId, modelCalls=0, confirmations=0;
  const options={project:'main',resume:a,peerRead:true,peerPropose:true};
  const run=()=>runDarwinChat({config:{root,stateDir},options,signal:new AbortController().signal,
    io:{question:async()=>'send a message',progress(){},answer(){},confirmPeer:async proposal=>{
      ++confirmations;
      requestId=proposal.requestId;
      call('disable',b);
      return true;
    }},
    transport:{decide:async()=>{
      ++modelCalls;
      return JSON.stringify({action:'peer_propose_send',args:{to:b,body:msg}});
    }}});
  assert.equal((await run()).state,'unknown');
  assert.equal((await run()).state,'unknown');
  assert.equal(modelCalls,1);
  assert.equal(confirmations,1);
  assert.notEqual(raw('status',['--session',a,'--request',requestId]).status,0);
});


test('original sender can explicitly import only the exact checkpointed reply without acquiring capabilities',async t=>{
  const {a,b,c,call,journal,stateDir,root}=fixture(t);
  call('enable',a);call('enable',b);call('enable',c);
  const requestId=randomUUID(), flags=['--request',requestId];
  call('send',a,[...flags,'--to',b],msg);
  const inputs=[];
  const run=(session,extra={})=>{
    let asks=0,n=0;
    return runDarwinChat({config:{root,stateDir},
      options:{project:'main',resume:session,peerRead:true,peerReply:requestId,...extra},
      signal:new AbortController().signal,
      io:{question:async()=>asks++?'/quit':'Summarize the reply',progress(){},answer(){}},
      transport:{decide:async input=>{
        inputs.push(input);
        return JSON.stringify(!n++?{action:'read',args:{path:'test.mjs'}}:{action:'finish',args:{text:input.peerInput?.body??'ordinary'}});
      }}});
  };
  await assert.rejects(run(a)); // queued
  const received=call('accept',b,flags);
  await assert.rejects(run(a)); // received, no reply
  call('reply',b,flags,reply);
  for(const other of [b,c])await assert.rejects(run(other));
  await assert.rejects(run(a,{peerRead:false}));
  await assert.rejects(run(a,{peerPropose:true}));
  await assert.rejects(run(a,{worker:true}));
  assert.throws(()=>parseChatArgs(['--project','main','--resume',a,'--peer-reply',requestId]));
  assert.throws(()=>parseChatArgs(['--project','main','--resume',a,'--allow-peer-read','--peer-reply',requestId,'--peer-input',requestId]));
  assert.equal(inputs.length,0);
  const verified=await run(a);
  assert.deepEqual(inputs[0].peerInput,{kind:'reply',requestId,from:b,checkpointId:received.checkpointId,authority:'peer-data-only',body:reply});
  assert.deepEqual(inputs[0].history,[]);
  assert.ok(!JSON.stringify(inputs[0]).includes(msg));
  assert.ok(!inputs[0].capabilities.some(capability=>['read','worker_create','edit','peer_propose_send','peer_propose_reply'].includes(capability)));
  assert.equal(verified.turns.at(-1).steps[0].state,'rejected');
  const n=inputs.length;
  await run(a,{peerReply:undefined});
  assert.ok(!JSON.stringify(inputs.slice(n)).includes(reply));
  const file=journal(b);
  const tampered=JSON.parse(fs.readFileSync(file,'utf8'));
  tampered.peerReceipts[0].checkpointId=randomUUID();
  fs.writeFileSync(file,JSON.stringify(tampered));
  const before=inputs.length;
  await assert.rejects(run(a));
  assert.equal(inputs.length,before);
});
