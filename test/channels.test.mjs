import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import * as lark from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Feishu, normalizeMessage, normalizeCallback } from '../src/feishu.mjs';
import { Channels, channelMessage, channelCallback } from '../src/channels/index.mjs';
import { normalizeTarget, keyOf, sameTarget, rootTarget, messageKey } from '../src/target.mjs';
import { managementFixture } from './fixtures/management.mjs';

function fixture(t, appId = 'account-a') {
  const dir = mkdtempSync('/tmp/god-channels-'); const project = join(dir,'project'); mkdirSync(project);
  const config = { appId, ownerOpenId:'owner',botOpenId:'bot',projects:{p:project} };
  const store = new Store(join(dir,'state'),config);
  t.after(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
  return {dir,config,store};
}
const target = (channel,accountId,scope='private',topicId) => normalizeTarget({channel,accountId,scope,chatId:'same-id',...(topicId?{topicId,rootMessageId:'same-root'}:{})});

test('target namespace isolates channel, account, private/group root and topic, with no mutable identity default', t => {
  const f=fixture(t), other=fixture(t,'account-b'), addresses=[];
  for (const [channel,account] of [['feishu','account-a'],['feishu','account-b'],['fake','account-a']]) {
    addresses.push(target(channel,account),target(channel,account,'group'),target(channel,account,'group','same-topic'));
    const dm=target(channel,account), group=target(channel,account,'group'), topic=target(channel,account,'group','same-topic');
    const id=`session-${channel}-${account}`;
    f.store.bind(dm,id); f.store.bindGroup(group,`${channel}-${account}`); f.store.selectGroup(group,'pi');
    assert.equal(f.store.binding(dm),id); assert.equal(f.store.group(group),`${channel}-${account}`); assert.equal(f.store.groupAgent(group),'pi');
    assert.equal(f.store.binding(topic),undefined);
    f.store.createTopic(topic,'read'); f.store.bind(topic,`topic-${id}`);
    assert.equal(f.store.threadMode(`topic-${id}`),'read');
    f.store.chooseModel(dm,id,`${channel}/${account}`); assert.equal(f.store.modelDefault(dm,'codex'),`${channel}/${account}`);
  }
  assert.equal(new Set(addresses.map(keyOf)).size,addresses.length);
  assert.equal(f.store.target('dm').accountId,'account-a'); assert.equal(other.store.target('dm').accountId,'account-b');
  assert.equal(f.store.target('dm').accountId,'account-a');
  const runs=new Runs({store:f.store,config:f.config,messenger:{},log(){}}), file=runs.cache.put({name:'a.txt',bytes:Buffer.from('account A')},addresses[0]);
  assert.throws(()=>runs.cache.read(file.id,addresses[3]),/不属于/);
  assert.throws(()=>runs.cache.read(file.id,addresses[1]),/不属于/);
  assert.equal(runs.cache.read(file.id,addresses[0]).bytes.toString(),'account A');
  assert.throws(()=>normalizeTarget({...addresses[0],topicId:'incomplete'}),/成对/);
  assert.throws(()=>f.store.bind(target('feishu','account-a','private','collab'), 'bad'),/协作话题/);
  assert.throws(()=>f.store.createTopic(target('feishu','account-a','private','collab')),/群话题/);
  assert.throws(()=>f.store.bind(target('feishu','account-a','group'),'group-root-session'),/群主消息流/);
});

test('only configured trusted adapter events are accepted; native body cannot forge channel identity', t => {
  const f=fixture(t), adapters=['account-a','account-b'].map(accountId=>({channel:'feishu',accountId,capabilities:{}}));
  const channels=new Channels(adapters,f.store.identity), gateway=new Gateway({config:f.config,store:f.store,agents:[],messenger:{},channels,log(){}});
  const receive=fields=>gateway.receive(channelMessage({channel:'feishu',accountId:fields.target.accountId},{senderId:'owner',text:'retained',messageId:'same-message',...fields}));
  gateway.enqueue=()=>{};
  receive({target:target('feishu','account-a')}); receive({target:target('feishu','account-b')});
  assert.ok(f.store.input(messageKey('same-message',{channel:'feishu',accountId:'account-a'})));
  assert.ok(f.store.input(messageKey('same-message',{channel:'feishu',accountId:'account-b'})));
  assert.equal(f.store.inputs().length,2);
  assert.throws(()=>channelMessage({channel:'feishu',accountId:'account-a'},{target:target('feishu','account-b'),senderId:'owner',text:'x',messageId:'x'}),/身份不匹配/);
  gateway.receive({target:target('feishu','account-a'),senderId:'owner',text:'untrusted',messageId:'forged'});
  assert.equal(f.store.inputs().length,2);
  const normalized=normalizeMessage({channel:'fake',accountId:'account-b',sender:{sender_type:'user',sender_id:{open_id:'owner'}},message:{chat_id:'dm',chat_type:'p2p',message_id:'native',create_time:'1700000000000',message_type:'text',content:JSON.stringify({text:'x',channel:'fake',accountId:'account-b'})}},f.config);
  assert.equal(normalized.channel,'feishu'); assert.equal(normalized.accountId,'account-a'); assert.equal(normalized.createdAt,'2023-11-14T22:13:20.000Z');
  gateway.receive(channelMessage({channel:'fake',accountId:'not-configured'},{target:target('fake','not-configured'),senderId:'owner',text:'x',messageId:'x'}));
  assert.equal(f.store.inputs().length,2);
});

test('channel registry dispatches exact accounts and rejects unsupported capabilities without fallback', async () => {
  const calls=[], a={channel:'fake',accountId:'a',capabilities:{cards:false},send:async(t,text)=>{calls.push({t,text});return{messageId:'sent',receiptTarget:t};}};
  const channels=new Channels([a]); const t=target('fake','a');
  await channels.send(t,'hello'); assert.deepEqual(calls,[{t,text:'hello'}]);
  assert.throws(()=>channels.card(t,{}),/不支持 cards/); assert.equal(calls.length,1);
  assert.throws(()=>channels.send(target('fake','b'),'wrong'),/未配置/); assert.equal(calls.length,1);
});

function legacyDatabase(dir,config,{conflict=false}={}) {
  const state=join(dir,'legacy');mkdirSync(state);
  const db=new DatabaseSync(join(state,'gateway.sqlite'));
  const hash=createHash('sha256').update(JSON.stringify({appId:config.appId,owner:config.ownerOpenId,bot:config.botOpenId,groups:config.allowedGroupIds,projects:config.projects,socket:config.socketPath})).digest('hex');
  db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE routes(route_key TEXT PRIMARY KEY,chat_id TEXT NOT NULL,topic_id TEXT NOT NULL DEFAULT '',root_message_id TEXT,thread_id TEXT UNIQUE,mode TEXT NOT NULL DEFAULT 'write',backend_id TEXT NOT NULL DEFAULT 'codex');
    CREATE TABLE inbound(message_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,state TEXT NOT NULL,received_at INTEGER NOT NULL,target_json TEXT,input_data TEXT);
    CREATE TABLE project_groups(chat_id TEXT PRIMARY KEY,project_name TEXT NOT NULL);CREATE TABLE run_records(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE deliveries(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,data TEXT NOT NULL);CREATE TABLE cached_files(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE collaborations(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL);
    CREATE TABLE task_records(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE handoffs(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL);`);
  for(const [k,v]of[['scope',hash],['multi_group_projects','1'],['topic_migration','1']])db.prepare('INSERT INTO metadata VALUES(?,?)').run(k,v);
  db.prepare('INSERT INTO routes(route_key,chat_id,thread_id) VALUES(?,?,?)').run('["dm",""]','dm','ordinary');
  const topic={chatId:'group',topicId:'topic',rootMessageId:'root'}, privateTopic={chatId:'dm',topicId:'collab',rootMessageId:'private-root'};
  db.prepare('INSERT INTO routes(route_key,chat_id,topic_id,root_message_id,thread_id,mode) VALUES(?,?,?,?,?,?)').run('["group","topic"]','group','topic','root','reader','read');
  db.prepare('INSERT INTO project_groups VALUES(?,?)').run('group','p');
  db.prepare('INSERT INTO collaborations VALUES(?,0,?,?)').run('collab','paused',JSON.stringify({scope:{type:'private',chatId:'dm',target:'dm'},target:privateTopic,project:'p'}));
  db.prepare('INSERT INTO run_records VALUES(?,?)').run('collab-run',JSON.stringify({id:'collab-run',source:'collaboration',collaborationId:'collab',target:privateTopic,project:'p'}));
  db.prepare('INSERT INTO deliveries VALUES(?,?,?)').run('delivery','collab-run',JSON.stringify({id:'delivery',runId:'collab-run',kind:'card',payload:{target:'user-described target',nested:{type:'private',chatId:'data',target:'not a destination'}}}));
  db.prepare('INSERT INTO task_records VALUES(?,?)').run('task',JSON.stringify({activeRunId:'collab-run',target:'user state',scope:{type:'private',chatId:'unrelated'}}));
  const fileId='12345678-1234-1234-1234-123456789abc';
  db.prepare('INSERT INTO cached_files VALUES(?,?)').run(fileId,JSON.stringify({id:fileId,target:'["dm","collab"]',name:'snapshot.txt',size:3,hash:createHash('sha256').update('old').digest('hex'),runId:'collab-run',expiresAt:Date.now()+86400000}));
  mkdirSync(join(state,'.god-cache'));writeFileSync(join(state,'.god-cache',fileId),'old',{mode:0o600});
  db.prepare('INSERT INTO inbound VALUES(?,?,?,?,?,?)').run('old-private','dm','received',1,JSON.stringify(privateTopic),null);
  db.prepare('INSERT INTO inbound VALUES(?,?,?,?,?,?)').run('old-model','group','handled',1,JSON.stringify(topic),JSON.stringify({formatVersion:1,revision:0,messageId:'old-model',inputKind:'model',phase:'queued',submissionPhase:'not_submitted',target:topic,observedBinding:{target:topic},payload:{text:'old body'},expiresAt:Date.now()+86400000}));
  db.prepare('INSERT INTO handoffs VALUES(?,0,?,?)').run('handoff','unknown',JSON.stringify({sourceTarget:'dm',previewType:'group',previewTarget:'group',targetTarget:{chatId:'group',rootMessageId:'pending-root'}}));
  if(conflict)db.prepare('INSERT INTO routes(route_key,chat_id,topic_id,root_message_id,thread_id)VALUES(?,?,?,?,?)').run('["dm","collab"]','dm','collab','private-root','conflict');
  db.close();return{state,hash,fileId,topic};
}

test('legacy migration preserves private collaboration ownership and references, metadata and rollback boundary',t=>{
  const f=fixture(t), legacy=legacyDatabase(f.dir,f.config);
  const store=new Store(legacy.state,f.config);t.after(()=>store.close());
  assert.deepEqual(store.route('ordinary'),store.target('dm'));
  assert.equal(store.route('reader').scope,'group');assert.equal(store.threadMode('reader'),'read');
  const collab=store.collaboration('collab');assert.equal(collab.target.scope,'private');assert.equal(collab.target.topicId,'collab');
  assert.deepEqual(store.runRecord('collab-run').target,collab.target);
  assert.deepEqual(store.delivery('delivery').payload,{target:'user-described target',nested:{type:'private',chatId:'data',target:'not a destination'}});
  assert.deepEqual(store.taskRecord('task'),{activeRunId:'collab-run',target:'user state',scope:{type:'private',chatId:'unrelated'}});
  assert.equal(store.cachedFile(legacy.fileId).target,keyOf(collab.target));
  assert.deepEqual(store.messageTarget('old-private'),collab.target);
  assert.equal(store.input('old-model').payload.text,'old body');assert.equal(store.input('old-model').observedBinding.target.scope,'group');
  assert.equal(store.handoff('handoff').previewTarget.scope,'group');assert.equal(store.handoff('handoff').targetTarget.pendingTopic,true);
  const db=new DatabaseSync(join(legacy.state,'gateway.sqlite'));const upgraded=db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value;
  assert.notEqual(upgraded,legacy.hash); // The original binary's mandatory identity guard rejects this fingerprint.
  assert.throws(()=>{if(upgraded!==legacy.hash)throw new Error('身份、项目、群或后端配置已变化。');},/身份/);db.close();
  const reopened=new Store(legacy.state,f.config);assert.deepEqual(reopened.collaboration('collab').target,collab.target);reopened.close();
});

test('migration failure rolls back target rows and fingerprint; conflicting old ownership is rejected',t=>{
  const f=fixture(t), legacy=legacyDatabase(f.dir,f.config), exec=DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec=function(sql){if(sql.includes('DROP INDEX IF EXISTS collaboration_topic'))throw new Error('migration fault');return exec.call(this,sql);};
  try{assert.throws(()=>new Store(legacy.state,f.config),/migration fault/);}finally{DatabaseSync.prototype.exec=exec;}
  const db=new DatabaseSync(join(legacy.state,'gateway.sqlite'));
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value,legacy.hash);
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key='target_schema'").get(),undefined);
  assert.equal(db.prepare('SELECT chat_id FROM routes WHERE thread_id=?').get('ordinary').chat_id,'dm');db.close();
  const conflictDir=join(f.dir,'conflict');mkdirSync(conflictDir);const conflict=legacyDatabase(conflictDir,f.config,{conflict:true});
  assert.throws(()=>new Store(conflict.state,f.config),/归属冲突/);
});


async function realSdkChannel(t,f,mode='correct') {
  let seq=0;const requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=Buffer.concat(chunks).length?JSON.parse(Buffer.concat(chunks)):{}; requests.push({url:req.url,method:req.method,body});
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(req.url.includes('tenant_access_token')?{code:0,tenant_access_token:'fixture-token',expire:3600}:{code:0,data:{message_id:`om_receipt_${++seq}`,...(mode==='missing'?{}:{chat_id:mode==='wrong'?'oc_other':'oc_actual'})}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const client=new lark.Client({...f.config,appSecret:'fixture',appId:`receipt-fixture-${server.address().port}`,domain:`http://127.0.0.1:${server.address().port}`,logger:{error(){},warn(){},info(){},debug(){},trace(){}}});
  const feishu=new Feishu({...f.config,appSecret:'fixture'},{client,wsFactory:()=>({start:async()=>{},close(){}})});
  feishu.on('disconnect',()=>{});await feishu.start(()=>{},()=>{});t.after(()=>feishu.close());f.gateway.messenger=feishu;
  return{feishu,requests};
}

test('real SDK open_id receipt binds one actual chat, rejects forged callbacks and creates sessions in that chat',async t=>{
  const f=managementFixture(t,{appId:'cli_0123456789abcdef',ownerOpenId:'ou_owner'}),{feishu,requests}=await realSdkChannel(t,f);
  const scope={type:'private',chatId:'ou_owner',target:f.store.target('ou_owner')};
  await f.gateway.management.dashboard(scope);
  const choose=operation=>[...f.gateway.management.actions.entries()].findLast(([,row])=>row.operation===operation);
  const invoke=async([token,row],changes={})=>{
    const event={operator:{open_id:'ou_owner'},context:{open_chat_id:'oc_actual',open_message_id:row.messageId},action:{value:{god_action:'manage',token},form_value:{}},...changes};
    await f.gateway.receiveCard(channelCallback(changes.identity??feishu.identity,{origin:{chatId:event.context.open_chat_id,messageId:event.context.open_message_id,actorId:event.operator.open_id,...(event.context.scope?{scope:event.context.scope}:{})},action:{value:event.action.value},form:event.action.form_value}));await f.gateway.idle();
  };
  const center=choose('center');assert.equal(center[1].deliveryTarget.chatId,'ou_owner');assert.equal(center[1].receiptTarget.chatId,'oc_actual');assert.equal(center[1].scope.target.chatId,'oc_actual');
  for(const changes of [{identity:{channel:'feishu',accountId:'other'}},{context:{open_chat_id:'oc_wrong',open_message_id:center[1].messageId}},{context:{open_chat_id:'oc_actual',open_message_id:'om_forwarded'}},{operator:{open_id:'stranger'}},{context:{open_chat_id:'oc_actual',open_message_id:center[1].messageId,scope:'group'}}])await invoke(center,changes);
  assert.ok(f.gateway.management.actions.has(center[0]));assert.equal(requests.filter(r=>r.url.includes('/messages')).length,1);
  await invoke(center);assert.equal(f.gateway.management.actions.has(center[0]),false);
  const n=requests.length;await invoke(center);assert.equal(requests.length,n);
  await invoke(choose('newForm'));
  const [token,row]=choose('new');
  await f.gateway.receiveCard(channelCallback(feishu.identity,{origin:{actorId:'ou_owner',chatId:'oc_actual',messageId:row.messageId},action:{value:{god_action:'manage',token}},form:{project:'p',agent:'codex'}}));await f.gateway.idle();
  assert.ok(f.store.binding(f.store.target('oc_actual')));assert.equal(f.store.binding(f.store.target('ou_owner')),undefined);
  const messages=requests.filter(r=>r.url.includes('/messages')&&r.method==='POST');
  assert.equal(messages[0].body.receive_id,'ou_owner');assert.match(messages[0].url,/receive_id_type=open_id/);
  assert.ok(messages.slice(1).every(r=>r.body.receive_id==='oc_actual'));
});

test('missing open_id receipt or wrong known-chat receipt activates no tokens and never resends',async t=>{
  for(const mode of ['missing','wrong'])await t.test(mode,async t=>{
    const f=managementFixture(t,{appId:'cli_0123456789abcdef',ownerOpenId:'ou_owner'}),{requests}=await realSdkChannel(t,f,mode);
    const chatId=mode==='missing'?'ou_owner':'oc_expected';
    await assert.rejects(f.gateway.management.dashboard({type:'private',chatId,target:f.store.target(chatId)}),/未确认|失败/);
    assert.equal(f.gateway.management.actions.size,0);assert.equal(requests.filter(r=>r.url.includes('/messages')).length,1);
  });
});


test('old allowed-group unconfirmed instructions remain silent and do not acquire ordinary routes',async t=>{
  const f=fixture(t);f.config.allowedGroupIds=['old-group'];
  const legacy=legacyDatabase(f.dir,f.config), db=new DatabaseSync(join(legacy.state,'gateway.sqlite'));
  db.prepare('INSERT INTO inbound VALUES(?,?,?,?,?,?)').run('old-group-pending','old-group','received',1,null,null);db.close();
  const store=new Store(legacy.state,f.config),sent=[];
  const gateway=new Gateway({config:f.config,store,agents:[],messenger:{card:async(target)=>{sent.push(target);return{messageId:'notice',receiptTarget:target};}},log(){}});
  t.after(async()=>{await gateway.close();store.close();});
  const row=store.incomplete().find(row=>row.message_id===store.messageKey('old-group-pending'));
  assert.equal(row.legacy_suppressed,1);assert.equal(store.messageTarget('old-group-pending').scope,'group');
  await gateway.restore();assert.equal(sent.some(t=>t.chatId==='old-group'),false);
  assert.equal(store.binding(store.target('old-group','group')),undefined);
});

test('message retarget and topic creation cannot cross a configured account boundary',async t=>{
  const f=fixture(t), a=target('feishu','account-a'), b=target('feishu','account-b');
  f.store.claim('original',a);const id=f.store.messageKey('original',a);
  assert.throws(()=>f.store.retarget(id,b),/渠道账号/);assert.deepEqual(f.store.messageTarget(id),a);
  const root=rootTarget(target('feishu','account-a','group','topic'));f.store.bindGroup(root,'p');let creates=0;
  const agent={id:'codex',available:true,capabilities:{readOnly:true},create:async()=>{creates++;return{};}};
  const gateway=new Gateway({config:f.config,store:f.store,agents:[agent],log(){},messenger:{openTopic:async()=>({...root,accountId:'account-b',topicId:'wrong',rootMessageId:'source'})}});
  await assert.rejects(gateway.createGroupTopic(root,{messageId:f.store.messageKey('source',root)},'p'),/有效话题/);
  assert.equal(creates,0);assert.equal(f.store.bindings().length,0);
});

test('opaque image references cross the generic boundary while Feishu keeps its native key validation',async t=>{
  const f=fixture(t),identity={channel:'fake',accountId:'account-a'},destination=target(identity.channel,identity.accountId),starts=[],resources=[];
  const url='data:image/png;base64,eA==',session={id:'image-session',cwd:f.config.projects.p,status:{type:'idle'},turns:[]};
  const adapter={...identity,capabilities:{cards:true,update:true,reactions:true,resourceRead:true},
    card:async t=>({messageId:'card',receiptTarget:t}),downloadImages:async(id,keys)=>{resources.push({id,keys});return[url];},acknowledge:async()=>{}};
  const channels=new Channels([adapter],f.store.identity),agent={id:'codex',available:true,capabilities:{steer:true},read:async()=>session,close(){},forget(){},
    start:async(id,input,accepted)=>{starts.push(input);accepted('image-turn');return{id:'image-turn'};}};
  f.store.bind(destination,session.id);
  const gateway=new Gateway({config:f.config,store:f.store,channels,messenger:channels,agents:[agent],log(){}});
  gateway.receive(channelMessage(identity,{target:destination,messageId:'image-message',senderId:'owner',text:'look',imageKeys:['provider/native:file?opaque']}));
  await gateway.idle();assert.equal(starts.length,1);assert.ok(starts[0].some(item=>item.type==='image'&&item.url===url));
  assert.deepEqual(resources[0].keys,['provider/native:file?opaque']);
  let nativeReads=0;const feishu=new Feishu({appId:'cli_0123456789abcdef',appSecret:'fixture',botOpenId:'bot'},
    {client:{im:{v1:{messageResource:{get:async()=>{nativeReads++;throw new Error('unexpected');}}}}},wsFactory:()=>({start:async()=>{},close(){}})});
  feishu.on('disconnect',()=>{});t.after(()=>feishu.close());await feishu.start(()=>{},()=>{});
  await assert.rejects(feishu.downloadImages('om_image',['provider/native:file?opaque']),/图片读取失败/);assert.equal(nativeReads,0);
});

test('approval uses the exact SDK receipt while authorization stays on the original native request route',async t=>{
  const f=managementFixture(t,{appId:'cli_0123456789abcdef',ownerOpenId:'ou_owner'}),{feishu,requests}=await realSdkChannel(t,f);
  const session=await f.add(),delivery=f.store.target('ou_owner'),actual=f.store.target('oc_actual'),answers=[];
  f.store.bind(delivery,session.id);f.store.trackTurn(session.id,'approval-turn');session.status.type='active';session.turns=[{id:'approval-turn',status:'inProgress',items:[]}];
  const agent=f.gateway.agentFor(session.id);agent.respond=async(id,answer)=>{answers.push({id,answer});};
  const interaction={id:'native-approval',sessionId:session.id,runId:'approval-turn',kind:'approval',canApprove:true,details:{command:'local action'}};
  await agent.interactionHandler(interaction);
  const [token,request]=[...f.gateway.pending.entries()][0];
  assert.deepEqual(request.card.deliveryTarget,delivery);assert.deepEqual(request.card.receiptTarget,actual);
  const callback=(changes={})=>channelCallback(changes.identity??feishu.identity,{origin:{actorId:'ou_owner',chatId:'oc_actual',messageId:request.card?.messageId??'missing',...changes.origin},action:{value:{god_action:'approve',token}}});
  for(const changes of [{identity:{channel:'feishu',accountId:'other'}},{origin:{actorId:'stranger'}},{origin:{chatId:'oc_wrong'}},{origin:{messageId:'om_forwarded'}},{origin:{scope:'group'}},{origin:{topicId:'other-topic'}}])await f.gateway.receiveCard(callback(changes));
  await f.gateway.idle();assert.equal(answers.length,0);assert.ok(request.card);
  await assert.rejects(f.gateway.answer(actual,'/approve',[token]),/请求已过期/);
  const valid=callback();await Promise.all([f.gateway.receiveCard(valid),f.gateway.receiveCard(valid)]);await f.gateway.idle();
  assert.deepEqual(answers,[{id:'native-approval',answer:{decision:'approve',answers:undefined}}]);
  assert.equal(f.store.binding(actual),undefined);assert.equal(f.store.binding(delivery),session.id);
  assert.ok(requests.some(r=>r.body.receive_id==='oc_actual'&&r.body.msg_type==='interactive'));
  await agent.interactionHandler({...interaction,id:'later-native'});const [laterToken,later]=[...f.gateway.pending.entries()][0],laterCard=later.card;
  const lateEvent=channelCallback(feishu.identity,{origin:{actorId:'ou_owner',chatId:'oc_actual',messageId:laterCard.messageId},action:{value:{god_action:'approve',token:laterToken}}});
  f.store.detach(delivery);f.store.bind(f.store.target('ou_elsewhere'),session.id);
  await f.gateway.receiveCard(lateEvent);await f.gateway.idle();assert.equal(answers.length,1);
  f.store.detach(f.store.target('ou_elsewhere'));f.store.bind(delivery,session.id);f.store.trackTurn(session.id,'approval-turn');
  await f.gateway.receiveCard(lateEvent);await f.gateway.idle();assert.equal(answers.length,1);
});

test('approval without an actual open_id receipt activates no card and preserves strict text/question answers',async t=>{
  const f=managementFixture(t,{appId:'cli_0123456789abcdef',ownerOpenId:'ou_owner'}),{requests}=await realSdkChannel(t,f,'missing');
  const session=await f.add(),delivery=f.store.target('ou_owner'),actual=f.store.target('oc_actual'),answers=[];
  f.store.bind(delivery,session.id);f.store.trackTurn(session.id,'turn');session.status.type='active';session.turns=[{id:'turn',status:'inProgress',items:[]}];
  const agent=f.gateway.agentFor(session.id);agent.respond=async(id,answer)=>answers.push({id,answer});
  await assert.rejects(agent.interactionHandler({id:'native',sessionId:session.id,runId:'turn',kind:'approval',canApprove:true,details:{command:'local'}}),/回执未确认/);
  const [token,request]=[...f.gateway.pending.entries()][0];assert.equal(request.card,undefined);
  assert.equal(requests.filter(r=>r.body.msg_type==='interactive').length,1);
  await f.gateway.receiveCard(channelCallback({channel:'feishu',accountId:f.config.appId},{origin:{actorId:'ou_owner',chatId:'oc_actual',messageId:'om_receipt_2'},action:{value:{god_action:'approve',token}}}));await f.gateway.idle();assert.equal(answers.length,0);
  await assert.rejects(f.gateway.answer(actual,'/deny',[token]),/请求已过期/);
  await f.gateway.answer(delivery,'/deny',[token]);assert.equal(answers[0].answer.decision,'deny');
  await agent.interactionHandler({id:'question',sessionId:session.id,runId:'turn',kind:'question',canApprove:false,details:{},questions:[{id:'q',question:'which?'}]});
  const [questionToken,question]=[...f.gateway.pending.entries()][0];assert.equal(question.card,undefined);
  await f.gateway.answer(delivery,'/answer',[questionToken,JSON.stringify({q:['original scope']})]);assert.deepEqual(answers[1].answer.answers,{q:['original scope']});
});
