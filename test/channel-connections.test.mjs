import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Channels} from '../src/channels/index.mjs';
import {ChannelConnections} from '../src/channels/connections.mjs';
import {nativeMessageId} from '../src/target.mjs';

const owner='42';
const fakeToken='42:local_MOCK_only_token';
const verify=async fn=>{for(let i=0;i<180;i++){const result=fn();if(result)return result;await sleep(20);}throw new Error('Expected state did not arrive');};
function transport(accountId,label){
  const waiters=[], batches=[], cursorSeen=[], out=[];
  return {accountId,label,out,cursorSeen,
    push(cursor,...events){const batch={cursor,events},next=waiters.shift();if(next)next(batch);else batches.push(batch);},
    next({cursor,signal}){cursorSeen.push(cursor);if(signal.aborted)return Promise.reject(signal.reason);if(batches.length)return Promise.resolve(batches.shift());
      return new Promise((resolve,reject)=>{const next=batch=>{signal.removeEventListener('abort',abort);resolve(batch);};
        const abort=()=>{const i=waiters.indexOf(next);if(i>=0)waiters.splice(i,1);reject(signal.reason);};
        waiters.push(next);signal.addEventListener('abort',abort,{once:true});});
    },
    async send(args){out.push(args);return 'receipt';},
  };
}
const message=(id,text,senderId=owner,chatId=senderId,contextToken)=>({id,text,senderId,chatId,contextToken,createdAt:'2026-11-01T00:00:00.000Z'});

function setup(t,options={}) {
  const stateDir=mkdtempSync(join(tmpdir(),'darwin-channels-'));
  const telegram=transport('7','@example_bot'), wechat=transport('wxbot','微信机器人');
  const incoming=[], read=[];
  const config={stateDir};
  const connectTelegram=async ({token})=>{read.push(token);return telegram;};
  const connectWechat=()=>wechat;
  const beginWechat=async()=>({qrId:'qr-123',qrContent:'https://ilinkai.weixin.qq.com/qr'});
  const pollWechat=async()=>({status:'confirmed',expectedOwnerId:owner,credentials:{token:'wechat-mock-secret',baseUrl:'https://ilinkai.weixin.qq.com',accountId:'wxbot'}});
  const defaultReceive=event=>{if(event.text==='forced quota')throw Object.assign(new Error('quota'),{submitted:false});incoming.push(event);};
  const services=[];
  const instantiate=(onMessage=defaultReceive)=>{
    const channels=new Channels([]);
    const service=new ChannelConnections({config,channels,onMessage,connectTelegram,connectWechat,beginWechat,pollWechat,...options});
    service.start();services.push(service);return {service,channels};
  };
  t.after(async()=>{for(const service of services)await service.close();rmSync(stateDir,{recursive:true,force:true});});
  return {stateDir,telegram,wechat,incoming,read,instantiate};
}

test('Telegram binds one exact DM, isolates account namespace, persists cursor privately, and disconnect revokes old replies',async t=>{
  const f=setup(t), {service,channels}=f.instantiate();
  const started=await service.enroll('telegram',{token:fakeToken});
  const p=started.telegram;
  assert.equal(p.status,'waiting_for_owner');
  assert.equal(new URL(p.startUrl).origin,'https://t.me');
  assert.equal(new URL(p.startUrl).searchParams.get('start'),p.pairCode);
  assert.doesNotMatch(JSON.stringify(started),/local_MOCK_only_token/);
  f.telegram.push('11',message('2','/start '+p.pairCode,'43','44'),message('1','old task'));
  await verify(()=>f.telegram.cursorSeen.includes('11'));
  assert.equal(service.report().telegram.status,'waiting_for_owner');
  f.telegram.push('12',message('3','/start '+p.pairCode));
  await verify(()=>service.report().telegram.status==='connected');
  f.telegram.push('13',message('4','suspicious','43'),message('5','forced quota'),message('6','/stop'),message('7','hello'));
  await verify(()=>f.incoming.length===2&&f.telegram.out.length===1);
  assert.deepEqual(f.incoming.map(m=>m.text),['/stop','hello']);
  assert.match(f.telegram.out[0].text,/未提交/);
  const {target}=f.incoming[1];
  assert.equal(nativeMessageId(f.incoming[1].messageId,target),'7');
  assert.ok(channels.isOwner(target,owner));
  assert.ok(!channels.isOwner({...target,chatId:'43'},'43'));
  assert.equal((await channels.send(target,'result')).messageId,'receipt');
  const file=join(f.stateDir,'message-channels/connections.json');
  assert.equal(statSync(file).mode&0o077,0);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).rows.telegram.cursor,'13');
  await service.close();
  const next=f.instantiate();
  await verify(()=>next.service.report().telegram.status==='connected'&&f.telegram.cursorSeen.at(-1)==='13');
  assert.ok(next.channels.isOwner(target,owner));
  next.service.disconnect('telegram');
  assert.equal(next.service.report().telegram.status,'disconnected');
  assert.throws(()=>next.channels.send(target,'should not send'),/未配置/);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).rows.telegram,undefined);
});

test('WeChat pairing requires nonce and matching QR scanner when Tencent reports it, and strips reply tokens from Gateway events',async t=>{
  const f=setup(t), {service,channels}=f.instantiate();
  const started=await service.enroll('wechat',{});
  assert.equal(started.wechat.status,'waiting_for_scan');
  const p=await verify(()=>{const x=service.report().wechat;return x.status==='waiting_for_owner'?x:false;});
  assert.equal(p.qrContent,undefined);
  f.wechat.push('wx-1',message('x',p.pairCode,'other','other','enemy-context'));
  await verify(()=>f.wechat.cursorSeen.includes('wx-1'));
  assert.equal(service.report().wechat.status,'waiting_for_owner');
  f.wechat.push('wx-2',message('y',p.pairCode,owner,owner,'own-pair-context'));
  await verify(()=>service.report().wechat.status==='connected');
  assert.equal(service.report().wechat.pairCode,undefined);
  f.wechat.push('wx-3',message('z','hello',owner,owner,'own-reply-context'));
  await verify(()=>f.incoming.length===1);
  const {target}=f.incoming[0];
  assert.equal(target.channel,'wechat');
  assert.equal(f.incoming[0].contextToken,undefined);
  await channels.send(target,'verified');
  assert.equal(f.wechat.out[0].contextToken,'own-reply-context');
  assert.doesNotMatch(JSON.stringify(service.report()),/wechat-mock-secret|own-reply-context/);
  await service.close();
  const restored=f.instantiate();
  await verify(()=>restored.service.report().wechat.status==='connected'&&f.wechat.cursorSeen.at(-1)==='wx-3');
  await restored.channels.send(target,'reply after restart');
  assert.equal(f.wechat.out.at(-1).contextToken,'own-reply-context');
});

test('cancel invalidates enrollment and prevents a late nonce from creating a binding',async t=>{
  const f=setup(t),{service}=f.instantiate();
  const {telegram}=await service.enroll('telegram',{token:fakeToken});
  assert.rejects(service.enroll('telegram',{token:fakeToken}),{code:'channel_conflict'});
  service.disconnect('telegram');
  f.telegram.push('101',message('99','/start '+telegram.pairCode));
  await sleep(20);
  assert.equal(service.report().telegram.status,'disconnected');
  assert.deepEqual(f.incoming,[]);
  assert.throws(()=>statSync(join(f.stateDir,'message-channels/connections.json')),{code:'ENOENT'});
});

test('expired WeChat QR is hidden without creating any credentials on disk',async t=>{
  const f=setup(t,{pollWechat:async()=>({status:'expired'})}),{service}=f.instantiate();
  assert.equal((await service.enroll('wechat',{})).wechat.status,'waiting_for_scan');
  await verify(()=>service.report().wechat.status==='error');
  assert.equal(service.report().wechat.qrContent,undefined);
  assert.throws(()=>statSync(join(f.stateDir,'message-channels/connections.json')),{code:'ENOENT'});
});
