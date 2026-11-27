import test from 'node:test';
import assert from 'node:assert/strict';
import { Channels, channelMessage } from '../src/channels/index.mjs';
import { Runs } from '../src/runs.mjs';
import { Gateway } from '../src/gateway.mjs';

const ID = {channel:'telegram', accountId:'test'};
const TO = {...ID, scope:'private', chatId:'owner-1'};
const message = (fields = {}, target = TO) => channelMessage({channel: target.channel, accountId: target.accountId}, {target, text:'hello', senderId:'owner-1', messageId:'8', ...fields});
function fixture() {
  const received = [], claimed = [], output = [];
  const adapter = {...ID, isOwner:(t,id)=>t.chatId==='owner-1' && id==='owner-1', send:(_t,text)=>{output.push(text);}};
  const channels = new Channels([adapter]);
  const g = Object.assign(Object.create(Gateway.prototype), {
    channels, messenger:channels, config:{projects:{Demo:'/private/local/demo'}}, inputs:{claim:(...v)=>(claimed.push(v),true)},
    enqueue:(_t,fn)=>fn(), store:{target:t=>t, binding:()=>undefined}, submitInput:(...v)=>received.push(v),
    selected:()=>({id:'codex'})
  });
  return {g,channels,received,claimed,output};
}

test('text channels only claim owner-authenticated direct plain messages', async () => {
  const {g,claimed,output} = fixture();
  for (const m of [
    message({senderId:'owner-2'}), message({}, {...TO,chatId:'owner-2'}),
    message({}, {...TO,scope:'group'}), message({topicId:'topic',rootMessageId:'root'}),
    message({imageKeys:['img']}), message({files:[{key:'file'}]}),
    message({text:'  '}),message({}, {...TO,accountId:'other'})
  ]) await g.receive(m);
  assert.equal(claimed.length,0);
  await g.receive(message());
  assert.equal(claimed.length,1);
  assert.match(output.at(-1),/尚未绑定/);
});

test('text channel has narrow commands, never a card or automatic project', async () => {
  const {g,received,output} = fixture();
  const actor = message();
  for (const command of ['/approve 123','/runs','/resume id','/evolve','/queue']) {
    await g.dispatch(TO,command,actor);
    assert.match(output.at(-1),/不支持此命令/);
  }
  await g.dispatch(TO,'/projects',actor);
  assert.equal(output.at(-1),'Demo');
  await g.dispatch(TO,'/new missing',actor);
  assert.match(output.at(-1),/已配置的项目名/);
  await g.dispatch(TO,'/help',actor);
  assert.match(output.at(-1),/附件、卡片、审批/);
  await g.dispatch(TO,'/status',actor);
  assert.doesNotMatch(output.at(-1),/resume/);
  await g.dispatch(TO,'execute',actor);
  assert.equal(received.length,0);
  g.store.binding=()=> 'bound';
  await g.dispatch(TO,'execute',actor);
  assert.equal(received.length,1);
});

test('text channel declines safe interactions without disclosing request data', async () => {
  const {g,output} = fixture();
  const responses=[];
  g.store.sessionMetadata=()=>null;
  g.store.runForTurn=()=>null;
  const a={id:'codex', respond:(...args)=>responses.push(args)};
  await g.onInteraction(a,{id:17,sessionId:'session',runId:'run',kind:'approval',details:{secret:'hidden'}},TO);
  assert.deepEqual(responses,[[17,{decision:'deny'}]]);
  assert.match(output.at(-1),/已拒绝/);
  assert.doesNotMatch(output.at(-1),/hidden|\/approve/);
  await g.onInteraction(a,{id:18,sessionId:'session',runId:'run',kind:'question',details:{secret:'hidden'}},TO);
  assert.equal(responses.length,1);
  assert.match(output.at(-1),/在本机/);
  assert.doesNotMatch(output.at(-1),/hidden/);
});

test('registry owner checks and outbound routing are isolated by channel and account', () => {
  const {channels} = fixture();
  const comments = [];
  channels.register({ channel:'wechat', accountId:'test', isOwner:(t,id)=>t.chatId===id && id==='owner-2', send:(_t,text)=>comments.push(text) });
  const wechat = {...TO,channel:'wechat',chatId:'owner-2'};
  assert.equal(channels.isOwner(wechat, 'owner-2'),true);
  assert.equal(channels.isOwner(wechat, 'owner-1'),false);
  assert.equal(channels.isOwner(TO,'owner-1'),true);
  channels.send(wechat,'ok');
  assert.deepEqual(comments,['ok']);
  assert.equal(channels.unregister('wechat','test'),true);
  assert.equal(channels.isOwner(wechat,'owner-2'),false);
  assert.throws(()=>channels.send(wechat,'must not route'),/渠道账号未配置/);
  assert.equal(channels.isOwner(TO,'owner-1'),true);
});

test('Feishu chat cannot list, read, cancel or resend another channel run', async () => {
  const identity={channel:'feishu',accountId:'app'};
  const scope={...identity,scope:'private',chatId:'owner'};
  const base={source:'chat',project:'secret',backend:'codex',state:'completed',startedAt:0,endedAt:5};
  const legacy={...base,id:'legacy',target:'my-original-chat'};
  const external={...base,id:'external',target:TO};
  const data=[external,legacy];
  const runs=Object.assign(Object.create(Runs.prototype),{prune(){},now:()=>11,validTarget:()=>true,queue:data.map(row=>({row})),store:{
    identity,target:value=>typeof value==='string'?{...scope,chatId:value}:value,runRecords:()=>data,
    runRecord:id=>data.find(row=>row.id===id),deliveries:()=>[]
  }});
  assert.match(runs.describe(undefined,scope),/legacy/);
  assert.doesNotMatch(runs.describe(undefined,scope),/external/);
  assert.equal(runs.describe('external',scope),'暂无运行记录。');
  assert.match(runs.describe('external'),/external/); // scoped command guard does not narrow local callers
  assert.doesNotMatch(runs.queued(scope),/external/);
  assert.throws(()=>runs.cancel('external',{scope}),/未在排队/);
  await assert.rejects(runs.resend('external',scope),/不能补发/);
});
