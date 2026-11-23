import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openPeerMailbox } from '../src/darwin-peers.mjs';
import { runDarwinChat } from '../src/darwin-chat.mjs';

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
