import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openPeerMailbox, peerReceiptMarker } from '../src/darwin-peers.mjs';

const scopeReject = /未找到同一项目/;
const stateReject = /状态不相符/;
const stamp = s=>[s.dev,s.ino].join(':');
function fixture(t) {
  const top = fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'darwin-peers-test-')));
  t.after(()=>fs.rmSync(top,{recursive:true,force:true}));
  const stateDir=join(top,'state'), projectRoot=join(top,'project');
  for(const d of [stateDir,projectRoot,join(stateDir,'agent-chat-v1')])fs.mkdirSync(d,{mode:0o700});
  function binding(project='main',root=projectRoot) {
    const sessionId=randomUUID();
    const folder=join(stateDir,'agent-chat-v1',sessionId);
    fs.mkdirSync(folder,{mode:0o700});
    const receipt=join(folder,'session.json');
    const journal={version:1,id:sessionId,project,rootIdentity:stamp(fs.statSync(root,{bigint:true})),turns:[]};
    fs.writeFileSync(receipt,JSON.stringify(journal),{mode:0o600});
    return { options:{stateDir,projectRoot:root,project,sessionId}, receipt };
  }
  function peer(project,root) {
    const {options,receipt}=binding(project,root);
    return {options,receipt,id:options.sessionId,mail:openPeerMailbox(options)};
  }
  const a=peer(), b=peer();
  const enable=()=>{a.mail.setEnabled(true);b.mail.setEnabled(true);};
  const enqueue=(body='hello',requestId=randomUUID())=>a.mail.send({requestId,to:b.id,body}).requestId;
  return {top,stateDir,projectRoot,a,b,peer,enable,enqueue};
}

test('opt-in, authorized binding, read-only views, verification of exact endpoint and payload',t=>{
  const f=fixture(t), {a,b,stateDir}=f;
  assert.equal(a.mail.isEnabled(),false);
  assert.deepEqual(b.mail.pending(),[]);
  assert.equal(fs.existsSync(join(stateDir,'agent-peers-v1')),false);
  a.mail.setEnabled(true);
  const requestId=randomUUID();
  assert.throws(()=>f.enqueue('hello',requestId),scopeReject);
  b.mail.setEnabled(true);
  assert.deepEqual(a.mail.peers(),[{sessionId:b.id,available:'registered'}]);
  assert.equal(f.enqueue('hello',requestId),requestId);
  assert.equal(f.enqueue('hello',requestId),requestId);
  assert.throws(()=>f.enqueue('replacement',requestId),stateReject);
  assert.deepEqual(b.mail.pending().map(m=>m.requestId),[requestId]);
  assert.equal(a.mail.inspect(requestId).delivery,'not_received');
  assert.equal(a.mail.inspect(requestId).body,undefined);
  assert.equal(b.mail.pending()[0].body,undefined);
  assert.throws(()=>a.mail.claim(requestId),scopeReject);
  assert.throws(()=>a.mail.send({requestId:randomUUID(),to:a.id,body:'loop'}),scopeReject);
  assert.throws(()=>a.mail.send({requestId:randomUUID(),to:b.id,body:'\x1b[2J'}),/普通文本/);
  assert.throws(()=>a.mail.send({requestId:randomUUID(),to:b.id,body:'\ud800'}),/普通文本/);
  assert.doesNotThrow(()=>a.mail.send({requestId:randomUUID(),to:b.id,body:'可以 🐦'}));
});

test('claimed or received never redelivers after reopen; only exact receiver and checkpoint can record reply',t=>{
  const f=fixture(t),{a,b}=f; f.enable();
  const requestId=f.enqueue();
  const claimed=b.mail.claim(requestId);
  const reopen=()=>openPeerMailbox(b.options);
  assert.equal(claimed.body,'hello');
  assert.equal(claimed.bodyAuthority,'peer-data-only');
  assert.equal(a.mail.inspect(requestId).delivery,'unconfirmed');
  assert.equal(a.mail.inspect(requestId).claimToken,undefined);
  assert.equal(reopen().claim(requestId),null);
  assert.deepEqual(reopen().pending(),[]);
  const input={requestId,claimToken:claimed.claimToken,checkpointId:randomUUID()};
  assert.throws(()=>a.mail.markReceived(input),stateReject);
  assert.throws(()=>b.mail.reply({...input,body:'not until durable receipt'}),stateReject);
  assert.throws(()=>reopen().markReceived(input),/未核实/);
  const journal=JSON.parse(fs.readFileSync(b.receipt,'utf8'));
  const marker=peerReceiptMarker(claimed,input.checkpointId);
  journal.peerReceipts=[{...marker, bodyDigest:'wrong'}];
  fs.writeFileSync(b.receipt,JSON.stringify(journal));
  assert.throws(()=>reopen().markReceived(input),/未核实/);
  journal.peerReceipts=[marker];
  fs.writeFileSync(b.receipt,JSON.stringify(journal));
  assert.equal(reopen().markReceived(input).delivery,'received');
  assert.equal(b.mail.markReceived(input).checkpointId,input.checkpointId);
  assert.throws(()=>b.mail.markReceived({...input,checkpointId:randomUUID()}),stateReject);
  assert.throws(()=>b.mail.reply({...input,claimToken:randomUUID(),body:'fake'}),stateReject);
  assert.throws(()=>b.mail.reply({...input,checkpointId:randomUUID(),body:'fake'}),stateReject);
  const done=b.mail.reply({...input,body:'specific response'});
  assert.deepEqual(reopen().reply({...input,body:'specific response'}),done);
  assert.throws(()=>b.mail.reply({...input,body:'different response'}),stateReject);
  assert.equal(a.mail.inspect(requestId).responseAuthority,'peer-data-only');
  assert.equal(a.mail.inspect(requestId).response,'specific response');
  assert.equal(reopen().claim(requestId),null);
});

test('refusal, disabled receipts, and uncertainty are explicit and never requeue',t=>{
  const f=fixture(t),{a,b}=f; f.enable();
  const waiting=f.enqueue('reject this');
  b.mail.setEnabled(false);
  assert.deepEqual(b.mail.pending(),[]);
  assert.throws(()=>b.mail.claim(waiting),scopeReject);
  assert.throws(()=>f.enqueue('cannot send'),scopeReject);
  assert.equal(b.mail.refuse({requestId:waiting,reason:'not accepting'}).phase,'refused');
  assert.equal(a.mail.inspect(waiting).delivery,'not_received');
  b.mail.setEnabled(true);
  const sent=f.enqueue('failure');
  const {claimToken}=b.mail.claim(sent);
  assert.throws(()=>b.mail.markUncertain({requestId:sent,claimToken:randomUUID()}),stateReject);
  assert.equal(b.mail.markUncertain({requestId:sent,claimToken}).phase,'uncertain');
  assert.equal(a.mail.inspect(sent).delivery,'unconfirmed');
  assert.equal(b.mail.claim(sent),null);
  assert.throws(()=>b.mail.markReceived({requestId:sent,claimToken,checkpointId:randomUUID()}),stateReject);
});

test('wrong project/alias, vanished session, wrong file ownership mode and third actor are denied',t=>{
  const f=fixture(t),{a,b,top}=f; f.enable();
  const outsider=join(top,'different');fs.mkdirSync(outsider,{mode:0o700});
  const cross=f.peer('main',outsider), alias=f.peer('other');
  cross.mail.setEnabled(true);alias.mail.setEnabled(true);
  for (const to of [cross.id,alias.id])assert.throws(()=>a.mail.send({requestId:randomUUID(),to,body:'secret'}),scopeReject);
  const r=f.enqueue();
  const third=f.peer();third.mail.setEnabled(true);
  assert.throws(()=>third.mail.inspect(r),scopeReject);
  const claim=b.mail.claim(r);
  assert.throws(()=>third.mail.markUncertain({requestId:r,claimToken:claim.claimToken}),scopeReject);
  fs.chmodSync(b.receipt,0o644);
  assert.throws(()=>b.mail.pending(),scopeReject);
  assert.throws(()=>f.enqueue(),scopeReject);
  fs.chmodSync(b.receipt,0o600);
  fs.unlinkSync(b.receipt);fs.symlinkSync(a.receipt,b.receipt);
  assert.throws(()=>b.mail.setEnabled(true),scopeReject);
  assert.throws(()=>f.enqueue(),scopeReject);
});

function runChild(options,requestId) {
  const module = new URL('../src/darwin-peers.mjs',import.meta.url).href;
  const script=`const {openPeerMailbox}=await import(${JSON.stringify(module)});const m=openPeerMailbox(JSON.parse(process.argv[1]));console.log(JSON.stringify(m.claim(process.argv[2])));`;
  return new Promise((resolve,reject)=>{
    const cp=spawn(process.execPath,['--input-type=module','-e',script,JSON.stringify(options),requestId],{env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','pipe']});
    let out='',err='';
    cp.stdout.on('data',b=>out+=b);cp.stderr.on('data',b=>err+=b);
    cp.on('error',reject);cp.on('close',code=>{try{if(code!==0)throw new Error(err);resolve(JSON.parse(out));}catch(e){reject(e);}});
  });
}

test('two independent OS processes can claim once; a claimant exiting without receipt cannot be re-run',async t=>{
  const f=fixture(t),{a,b}=f; f.enable();
  const requestId=f.enqueue('once');
  const [l,r]=await Promise.all([runChild(b.options,requestId),runChild(b.options,requestId)]);
  assert.equal([l,r].filter(Boolean).length,1);
  assert.equal([l,r].find(Boolean)?.body,'once');
  assert.equal(a.mail.inspect(requestId).phase,'claimed');
  assert.equal(a.mail.inspect(requestId).delivery,'unconfirmed');
  assert.equal(await runChild(b.options,requestId),null);
});
