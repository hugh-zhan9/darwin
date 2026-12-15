import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { runtimeCompatibility, assertInstallationCompatible, assertStateReadable, packageCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

function state(t) {
  const dir=mkdtempSync('/tmp/darwin-compat-'); const config={projects:{p:dir},stateDir:dir};
  const store=new Store(dir,config); t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,config,store};
}
function futureDelivery(store,id='room',mode='room/v2-future') {
  store.db.prepare('INSERT INTO wb_deliveries VALUES (?,0,?)').run(id,JSON.stringify({executionMode:mode,minReader:1,active:true,state:'ready',stage:'develop',project:'p',sourceKey:'room-source',projectTicket:1}));
}
function rawRun(store,row){store.db.prepare('INSERT INTO run_records VALUES (?,?)').run(row.id,JSON.stringify(row));return row;}

test('minReader rejects Store and CLI startup before schema, lock, backend or recovery side effects',t=>{
  const futureReader=runtimeCompatibility.readerVersion+1;
  const {dir,store}=state(t);store.db.prepare("INSERT INTO metadata VALUES ('minReader',?)").run(String(futureReader));
  const before=readFileSync(join(dir,'gateway.sqlite'));
  assert.throws(()=>new Store(dir),new RegExp(`minReader=${futureReader}`));
  writeFileSync(join(dir,'config.json'),JSON.stringify({appId:'app',ownerOpenId:'owner',botOpenId:'bot',projects:{p:dir},stateDir:dir,socketPath:join(dir,'missing.sock')}));
  const result=spawnSync(process.execPath,[typeof GOD_BUNDLED!=='undefined'&&GOD_BUNDLED?fileURLToPath(new URL('./cli.mjs',import.meta.url)):'src/cli.mjs','start','--config',join(dir,'config.json')],{encoding:'utf8',env:{...process.env,FEISHU_APP_SECRET:'fixture'},timeout:10000});
  assert.equal(result.status,1);assert.match(result.stderr,new RegExp(`minReader=${futureReader}`));assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
  store.db.prepare("UPDATE metadata SET value='\"invalid\"' WHERE key='minReader'").run();assert.throws(()=>assertStateReadable(dir),/minReader/);
});

test('unsupported modes stay readable, immutable, unscheduled and keep conflicting execution slots',t=>{
  const {dir,store,config}=state(t);futureDelivery(store);
  const room=rawRun(store,{id:'run-room',source:'workflow',workflowId:'room',project:'p',backend:'codex',state:'unknown',sessionId:'room-session',turnId:'original',startedAt:1,endedAt:1,expiresAt:2,workspacePaths:[dir]});
  rawRun(store,{id:'future-run',executionMode:'future/v9',source:'chat',project:'p',backend:'claude',state:'running',startedAt:1,workspacePaths:[dir]});
  const legacy=store.createRun({id:'legacy',state:'running',startedAt:1,source:'chat',project:'p',backend:'codex'});
  store.db.prepare('INSERT INTO deliveries VALUES (?,?,?)').run('result',room.id,JSON.stringify({id:'result',runId:room.id,state:'sending',payload:'keep'}));
  store.db.prepare('INSERT INTO cached_files VALUES (?,?)').run('room-file',JSON.stringify({id:'room-file',runId:room.id,expiresAt:2}));
  mkdirSync(join(dir,'.god-cache'));writeFileSync(join(dir,'.god-cache/room-file'),'room artifact');
  const before=store.runRecords().filter(r=>r.id!==legacy.id),delivery=store.delivery('result');
  const runs=new Runs({store,config,messenger:{},log(){}});runs.recover();
  assert.deepEqual(store.runRecords().filter(r=>r.id!==legacy.id),before);assert.deepEqual(store.delivery('result'),delivery);
  assert.equal(store.runRecord(legacy.id).state,'unknown');assert.ok(runs.slots.has(room.id));assert.equal(runs.capacity({source:'chat',backend:'claude',project:'p',cwd:dir}),false);
  assert.throws(()=>runs.schedule(room,()=>assert.fail('must not execute')),/执行模式/);
  assert.throws(()=>store.updateRun(room.id,{state:'cancelled'}),/执行模式/);
  assert.throws(()=>store.saveWork('wb_deliveries',{...store.workRecord('wb_deliveries','room'),executionMode:undefined},0),/执行模式/);
  assert.match(runs.describe(room.id),/unknown/);
  assert.ok(store.cachedFile('room-file'));assert.equal(readFileSync(join(dir,'.god-cache/room-file'),'utf8'),'room artifact');assert.deepEqual(store.delivery('result'),delivery);
});

test('workflow recovery, events, disconnect, reads and all old actions preserve room and release records',async t=>{
  const f=workbenchFixture(t);const d=await f.start(),a=f.w.db.get('attempt',d.activeAttemptId);
  f.store.db.prepare("UPDATE wb_deliveries SET data=json_set(data,'$.executionMode','room/v2-future','$.minReader',1) WHERE id=?").run(d.id);
  for(const kind of ['git','test-integration','deploy'])f.store.db.prepare('INSERT INTO wb_releases VALUES (?,0,?)').run(kind,JSON.stringify({deliveryId:d.id,kind,state:'submitting',steps:[{state:'running'}]}));
  const snapshot=()=>JSON.stringify({delivery:f.w.readable(d.id),attempt:f.w.db.get('attempt',a.id),run:f.store.runRecord(a.runId),releases:f.w.db.all('release'),owner:f.w.db.ownership.get(d.sourceKey)});
  const before=snapshot(),calls=f.calls.length;
  f.gateway.runs.recover();f.w.recover();
  const agent=f.gateway.agents.get(a.backend);
  for(const type of ['message','progress','completed','usage','disconnected'])await agent.eventHandler({type,sessionId:type==='disconnected'?undefined:a.sessionId,runId:a.turnId,text:'foreign output',status:'completed',usage:{scope:'turn'}});
  await f.w.failAttempt(a.id,new Error('disconnect'));
  await f.w.event(agent,{type:'message',sessionId:a.sessionId,runId:a.turnId,text:'direct'});
  f.threads.get(a.sessionId).status.type='idle';await assert.rejects(f.gateway.read(a.sessionId),/执行模式/);
  assert.equal(agent.context(a.sessionId).active,false);
  await assert.rejects(f.w.schedule(d.id),/执行模式/);await assert.rejects(f.w.continue(d.id,d.revision),/执行模式/);
  await assert.rejects(f.w.pause(d.id,d.revision),/执行模式/);await assert.rejects(f.w.inspect(d.id),/执行模式/);
  await assert.rejects(f.gateway.submitTurn(a.sessionId,()=>assert.fail('must not submit')),/执行模式/);
  assert.equal(f.w.view(d.id).requirement.title,f.fact().title);assert.equal(f.w.view(d.id).requirement.body,f.fact().body);assert.equal(f.w.view(d.id).requirement.version,1);assert.equal(f.w.view(d.id).phaseLabel,'分析');
  assert.equal(f.w.view(d.id).readOnly,true);assert.deepEqual(f.w.view(d.id).availableActions,[]);assert.ok(f.w.list().some(r=>r.id===d.id&&r.readOnly));
  assert.equal(snapshot(),before);assert.equal(f.calls.length,calls);
});

test('an unsupported session without a workflow-session row cannot be restored, interrupted or rebound',async t=>{
  const f=workbenchFixture(t),id='unregistered-room-session';
  f.threads.set(id,{id,cwd:f.repo,status:{type:'idle'},turns:[]});
  rawRun(f.store,{id:'future-session-run',sessionId:id,executionMode:'future/v2',state:'completed',executionEnded:true});
  const agent=f.gateway.agents.get('codex');agent.resume=()=>assert.fail('native resume');agent.interruptAndWait=()=>assert.fail('native interrupt');
  await assert.rejects(f.gateway.resume(id),/执行模式/);
  await assert.rejects(f.gateway.controlSession(id),/执行模式/);
  assert.throws(()=>f.gateway.interruptAndWait(id,'turn'),/执行模式/);
  assert.throws(()=>f.store.bind('owner',id),/执行模式/);
  agent.read=()=>assert.fail('native read may reconcile mutable state');
  await assert.rejects(f.gateway.read(id),/执行模式/);
});

test('legacy Claude observation cannot mark an unsupported managed run interrupted when its direct PID disappeared',async t=>{
  const {store,dir}=state(t),id='12345678-1234-1234-1234-123456789012';
  store.saveClaude({id,cwd:dir,state:'running',run_id:'native-turn',run_status:'inProgress',pid:2147483647});
  rawRun(store,{id:'managed',sessionId:'claude:'+id,executionMode:'room/v2-future',state:'unknown'});
  const before=store.claudeSession(id),{ClaudeAgent}=await import('../src/agents/claude.ts');
  const legacy={store,context:()=>({active:false}),checkCwd(){},runs:new Map()};
  assert.throws(()=>ClaudeAgent.prototype.row.call(legacy,'claude:'+id),/执行模式/);
  assert.deepEqual(store.claudeSession(id),before);assert.equal(store.runRecord('managed').state,'unknown');
  const oldId='87654321-1234-1234-1234-123456789012';store.saveClaude({id:oldId,cwd:dir});
  assert.deepEqual(store.claudeSessions(dir).map(row=>row.id),[oldId],'legacy session list remains usable without observing the unsupported session');
  assert.deepEqual(store.claudeSession(id),before);
});

test('installer checks exact state path, reader floor and unknown downgrade/rollback',t=>{
  const {dir,store}=state(t);futureDelivery(store);
  assert.doesNotThrow(()=>assertInstallationCompatible(dir,runtimeCompatibility));
  assert.throws(()=>assertInstallationCompatible(dir,undefined),/minReader=1/);
  assert.doesNotThrow(()=>assertInstallationCompatible(join(dir,'different-empty-state'),undefined));
  assert.equal(packageCompatibility(dir),undefined);
  assert.throws(()=>assertInstallationCompatible(dir,packageCompatibility(dir)),/minReader=1/);
  rawRun(store,{id:'unknown',state:'unknown',executionEnded:true});
  assert.throws(()=>assertInstallationCompatible(dir,runtimeCompatibility,{readerVersion:2,executionModes:['room/v2-future']}),/unknown/);
  assert.throws(()=>assertInstallationCompatible(dir,runtimeCompatibility,runtimeCompatibility,{rollback:true}),/unknown/);
  store.db.prepare("DELETE FROM run_records WHERE id='unknown'").run();
  assert.doesNotThrow(()=>assertInstallationCompatible(dir,runtimeCompatibility,{readerVersion:2,executionModes:['room/v2-future']}));
});

// Installer entry-point side effects are tested in source/integration tests, not the runtime bundle.
if (typeof GOD_BUNDLED==='undefined'||!GOD_BUNDLED) test('failed upgrade preserves newly written database rows and reverses only its own scope change',async t=>{
  const {rollbackAppData,rollbackScopeMigration}=await import('../scripts/install-app.mjs');
  const {dir,store}=state(t),backup=join(dir,'backup');mkdirSync(join(backup,'state'),{recursive:true});
  writeFileSync(join(backup,'state/gateway.sqlite'),'obsolete database');
  const before=store.db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value;
  store.db.prepare("UPDATE metadata SET value='migrated' WHERE key='scope'").run();rawRun(store,{id:'new-run',state:'completed',executionEnded:true,result:'new data'});
  rollbackAppData({root:join(dir,'app-data'),oldDataRoot:join(dir,'app-data'),backup,createdData:false,snapshot:true,swapped:true,stateDir:dir});
  rollbackScopeMigration(dir,before,'migrated');assert.equal(store.runRecord('new-run').result,'new data');
  assert.equal(store.db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value,before);
  assert.throws(()=>rollbackScopeMigration(dir,before,'wrong-scope'),/身份已变化/);assert.equal(store.runRecord('new-run').result,'new data');
});

function rawInput(store,id,patch={}) {
  const target=store.target(patch.target??'owner'),messageId=store.messageKey(id,target);
  const row={messageId,revision:0,target,formatVersion:1,inputKind:'model',phase:'prepared',submissionPhase:'not_submitted',expiresAt:1000,payload:{text:'preserve payload'},preparedInput:{text:'preserve prepared'},preparedRefs:['ref'],...patch};
  store.db.prepare("INSERT INTO inbound(message_id,chat_id,state,received_at,target_json,input_data) VALUES (?,?,'received',0,?,?)").run(messageId,store.chatKey(target),JSON.stringify(target),JSON.stringify(row));return row;
}

test('review: recovery and expiry retain unsupported inputs while maintaining ordinary inputs',t=>{
  const {store,dir,config}=state(t);store.bind('bound','future-session');rawRun(store,{id:'future',sessionId:'future-session',executionMode:'room/v2-future',state:'unknown'});
  const observer=rawRun(store,{id:'old-observer',sessionId:'future-session',source:'chat',state:'running',expiresAt:5});
  const protectedRows=[];
  for(const link of [{executionMode:'future/v9'},{runId:'future'},{sessionId:'future-session'},{target:store.target('bound')}])for(const phase of ['prepared','submitting'])protectedRows.push(rawInput(store,'held-'+protectedRows.length,{...link,phase,expiresAt:phase==='prepared'?5:1000}));
  const legacy=rawInput(store,'legacy'),expired=rawInput(store,'expired',{expiresAt:5,preparedRefs:['legacy-ref']});
  mkdirSync(join(dir,'.god-cache'));
  for(const id of ['ref','legacy-ref']){store.saveCachedFile({id,expiresAt:5});writeFileSync(join(dir,'.god-cache',id),id);}
  const runs=new Runs({store,config,messenger:{},now:()=>10,log(){}});runs.recover();runs.prune();runs.close();
  assert.deepEqual(store.runRecord(observer.id),observer);assert.equal(readFileSync(join(dir,'.god-cache/ref'),'utf8'),'ref');assert.equal(existsSync(join(dir,'.god-cache/legacy-ref')),false);
  for(const row of protectedRows)assert.deepEqual(store.input(row.messageId),row,row.messageId);
  assert.equal(store.input(legacy.messageId).phase,'awaiting_resume');assert.equal(store.input(expired.messageId).phase,'expired');assert.equal(store.input(expired.messageId).payload,null);
});

test('review: direct input writes and new legacy runs cannot bypass unsupported session ownership',t=>{
  const {store}=state(t);store.bind('bound','future-session');rawRun(store,{id:'future',sessionId:'future-session',executionMode:'room/v2-future',state:'unknown'});
  const row=rawInput(store,'protected',{target:store.target('bound')});
  assert.throws(()=>store.updateInput(row.messageId,0,{phase:'expired',payload:null,sessionId:null,runId:null}),/执行模式/);
  assert.throws(()=>store.finish(row.messageId,'handled'),/执行模式/);
  assert.throws(()=>store.retarget(row.messageId,'another-target'),/执行模式/);
  assert.throws(()=>store.claim('new','bound',{inputKind:'model',sessionId:'future-session',revision:0}),/执行模式/);
  assert.throws(()=>store.createRun({id:'observer',sessionId:'future-session',source:'chat',state:'unknown',external:true,observation:true}),/执行模式/);
  store.createRun({id:'ordinary',sessionId:'legacy-session',state:'running'});
  assert.throws(()=>store.updateRun('ordinary',{sessionId:'future-session'}),/执行模式/);
  const plan=store.db.prepare("EXPLAIN QUERY PLAN SELECT data FROM run_records WHERE json_extract(data,'$.sessionId')=?").all('future-session');assert.ok(plan.some(row=>row.detail.includes('run_session')));
  assert.equal(store.runRecord('ordinary').sessionId,'legacy-session');assert.deepEqual(store.input(row.messageId),row);
});

test('review: project observer skips unsupported bindings before native read and cannot fabricate occupancy',async t=>{
  const f=workbenchFixture(t);f.store.bind('owner','future-session');
  rawRun(f.store,{id:'future',sessionId:'future-session',executionMode:'room/v2-future',state:'unknown',project:'p'});
  const original=f.store.runRecords();let calls=0;f.gateway.agents.get('codex').read=async()=>{calls++;throw Error('native observation must not run');};
  await f.gateway.collaborations.observeProject('p');assert.equal(calls,0);assert.deepEqual(f.store.runRecords(),original);
});

test('review: unsupported execution actions return domain HTTP 409 after actual pairing',async t=>{
  const {WorkbenchServer}=await import('../packages/god-core/http.mjs');
  const f=workbenchFixture(t),d=await f.start(),assets=join(f.dir,'assets');mkdirSync(assets);writeFileSync(join(assets,'index.html'),'<main>fixture</main>');
  f.store.db.prepare("UPDATE wb_deliveries SET data=json_set(data,'$.executionMode','room/v2-future') WHERE id=?").run(d.id);
  const server=new WorkbenchServer({gateway:f.gateway,assets});await server.start();t.after(()=>server.close());
  const ticket=await fetch(server.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+server.bootstrap}});assert.equal(ticket.status,200);
  const token=new URL((await ticket.json()).url).hash.slice('#ticket='.length);
  const pair=await fetch(server.origin+'/api/pair',{method:'POST',headers:{Origin:server.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket:token})});assert.equal(pair.status,200);
  const cookie=pair.headers.get('set-cookie').split(';')[0],csrf=(await pair.json()).csrf;
  const response=await fetch(server.origin+'/api/deliveries/'+d.id+'/actions',{method:'POST',headers:{Origin:server.origin,Cookie:cookie,'X-God-Csrf':csrf,'Content-Type':'application/json'},body:JSON.stringify({action:'pause',expectedRevision:d.revision})});
  assert.equal(response.status,409);assert.equal((await response.json()).error.code,'unsupported_execution_mode');
});

if(typeof GOD_BUNDLED==='undefined'||!GOD_BUNDLED)test('review: nested-state rollback keeps listening sockets and adopts the complete latest database set',async t=>{
  const {rollbackAppData}=await import('../scripts/install-app.mjs');const {createServer,createConnection}=await import('node:net');const {once}=await import('node:events');const {statSync}=await import('node:fs');const {DatabaseSync}=await import('node:sqlite');
  const dir=mkdtempSync('/tmp/dr-socket-'),root=join(dir,'new'),oldDataRoot=join(dir,'old'),backup=join(dir,'backup'),stateDir=join(oldDataRoot,'.state'),liveStateDir=join(root,'.state');
  for(const path of [join(stateDir,'nested'),join(liveStateDir,'nested'),backup])mkdirSync(path,{recursive:true});
  const socket=join(stateDir,'nested','backend.sock'),server=createServer(c=>c.end('alive'));
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});});
  const identity=[statSync(stateDir).ino,statSync(join(stateDir,'nested')).ino,statSync(socket).ino];
  const stale=new DatabaseSync(join(stateDir,'gateway.sqlite'));stale.exec("CREATE TABLE tasks(id TEXT);INSERT INTO tasks VALUES ('old')");stale.close();writeFileSync(join(stateDir,'gateway.sqlite-wal'),'stale-wal');writeFileSync(join(stateDir,'gateway.sqlite-shm'),'stale-shm');writeFileSync(join(stateDir,'stale-only'),'stale');
  const latest=new DatabaseSync(join(liveStateDir,'gateway.sqlite'));latest.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;CREATE TABLE tasks(id TEXT);INSERT INTO tasks VALUES ('new-task')");
  // Copy a coherent DB/WAL/SHM set while the source connection is idle; its final
  // close must not modify the fixture being adopted by rollback.
  const {cpSync}=await import('node:fs');const dbcopy=join(dir,'dbcopy');mkdirSync(dbcopy);for(const name of ['gateway.sqlite','gateway.sqlite-wal','gateway.sqlite-shm'])cpSync(join(liveStateDir,name),join(dbcopy,name));latest.close();for(const name of ['gateway.sqlite','gateway.sqlite-wal','gateway.sqlite-shm'])cpSync(join(dbcopy,name),join(liveStateDir,name));
  writeFileSync(join(liveStateDir,'nested','fresh'),'latest');
  rollbackAppData({root,oldDataRoot,backup,renaming:true,createdData:true,stateDir,liveStateDir});
  assert.deepEqual([statSync(stateDir).ino,statSync(join(stateDir,'nested')).ino,statSync(socket).ino],identity);
  const connection=createConnection(socket);let reply='';connection.setEncoding('utf8');connection.on('data',x=>reply+=x);await once(connection,'end');assert.equal(reply,'alive');
  const db=new DatabaseSync(join(stateDir,'gateway.sqlite'));assert.deepEqual(db.prepare('SELECT id FROM tasks').all().map(r=>r.id),['new-task']);db.close();
  assert.equal(readFileSync(join(stateDir,'nested','fresh'),'utf8'),'latest');assert.equal(existsSync(join(stateDir,'stale-only')),false);assert.equal(existsSync(root),false);
});

test('review: observer rechecks session ownership after native IO and continues ordinary observations',async t=>{
  for(const failed of [false,true])await t.test(failed?'read failure':'read success',async t=>{
    const f=workbenchFixture(t);f.store.bind('race','race-session');f.store.bind('ordinary','ordinary-session');
    const seen=[];f.gateway.agents.get('codex').read=async id=>{
      seen.push(id);
      if(id==='race-session'){
        rawRun(f.store,{id:'new-room',sessionId:id,executionMode:'room/v2-future',project:'p',state:'unknown'});
        if(failed)throw Error('transport failed after room ownership appeared');
      }
      return{id,cwd:f.repo,status:{type:'idle'},turns:[]};
    };
    await f.gateway.collaborations.observeProject('p');
    assert.deepEqual(seen,['race-session','ordinary-session']);assert.deepEqual(f.store.runRecords().map(r=>r.id),['new-room']);
  });
});
