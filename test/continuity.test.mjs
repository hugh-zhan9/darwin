import {integrationConfig,resolveIntegrations} from '../packages/god-core/integrations.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {Runs} from '../src/runs.mjs';
import {assertStateReadable,stateCompatibility} from '../packages/god-core/runtime-compat.mjs';
import {resolveContinuityPolicy,continuityPolicy,contextTriggers} from '../packages/god-core/continuity.mjs';
import {contextHealth} from '../src/usage.ts';
const policy=resolveContinuityPolicy();
function fixture(t){const dir=mkdtempSync('/tmp/continuity-state-'),store=new Store(dir);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,store};}
function initial(store,id='l',nativeSessionId='s'){return store.createLogical({id,ownerKind:'chat',ownerKey:id,project:'p',accountScope:'a',backend:'codex',model:'m',policy},{instanceId:'i',nativeSessionId,mode:'write',cwd:'/fixture'},{ended:true});}
const observation=(patch={})=>contextHealth({sessionId:'s',turnId:'t',instanceId:'i',model:'m',source:'codex_last',quality:'backend_estimate',usedTokens:80,limitTokens:100,sequence:1,compactionGeneration:0,...patch});
test('new defaults, historical explicit enable and project override reject unknown/null policy fields',()=>{
 assert.deepEqual(policy,{schema:'darwin-continuity/v1',mode:'auto',thresholdPercent:80});
 assert.equal(resolveContinuityPolicy({historical:true,global:policy}).mode,'notify');
 assert.equal(resolveContinuityPolicy({historical:true,explicit:policy}).mode,'auto');
 assert.equal(resolveContinuityPolicy({project:{thresholdPercent:95}}).thresholdPercent,95);
 for(const value of [null,{}, {...policy,mode:null},{...policy,thresholdPercent:49},{...policy,thresholdPercent:96},{...policy,extra:true}])assert.throws(()=>continuityPolicy(value));
 for(const n of [50,80,95])assert.equal(continuityPolicy({...policy,thresholdPercent:n}).thresholdPercent,n);
});
test('current occupancy only: zero, unknown, threshold and heuristic',()=>{
 assert.equal(observation({usedTokens:0}).ratio,0);
 for(const patch of [{usedTokens:null},{limitTokens:null},{limitTokens:0},{model:null},{instanceId:null},{source:'unknown'}])assert.equal(observation(patch).ratio,null);
 assert.equal(contextTriggers(policy,observation()),true);assert.equal(contextTriggers(policy,observation({usedTokens:79})),false);
 assert.equal(contextTriggers(policy,observation({source:'heuristic'})),false);assert.equal(contextTriggers({...policy,mode:'off'},observation()),false);
});
test('reader floor and unique logical/native identity are atomic with rollback',t=>{
 const {store,dir}=fixture(t);assert.equal(stateCompatibility(dir).minReader,0);
 assert.throws(()=>store.atomic(()=>{initial(store);throw Error('injected');}),/injected/);
 assert.equal(store.continuityLogical('l'),null);assert.equal(stateCompatibility(dir).minReader,0);
 initial(store);assert.equal(stateCompatibility(dir).minReader,3);
 const before=readFileSync(join(dir,'gateway.sqlite'));
 assert.throws(()=>assertStateReadable(dir,{readerVersion:2,executionModes:['room/v1']}),/minReader=3/);
 assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
 assert.throws(()=>initial(store,'other'));assert.equal(store.continuityLogical('other'),null);
 assert.throws(()=>store.createLogical({...store.continuityLogical('l'),id:'x'},{instanceId:'i',nativeSessionId:'other'},{ended:true}));
});
test('historical active/unknown saves enable intent but cannot adopt epoch zero',t=>{
 const {store}=fixture(t);for(const state of ['running','unknown']){
 store.createRun({id:state,sessionId:'s',backend:'codex',state});
 assert.equal(store.saveContinuityEnableIntent('chat','old',policy).policy.mode,'auto');
 assert.throws(()=>initial(store),/结束未确认/);assert.equal(store.continuityLogical('l'),null);
 }
});
test('source boundary idempotency, single pending operation, policy snapshot and ABA CAS',t=>{
 const {store}=fixture(t);initial(store);
 const request={id:'op',logicalId:'l',sourceEpoch:0,sourceBoundary:'turn:t:input:5',basisDigest:'b'};
 const op=store.requestContinuation(request,0);assert.equal(store.requestContinuation({...request,id:'duplicate'},0).id,'op');
 assert.throws(()=>store.requestContinuation({...request,id:'x',sourceBoundary:'next'},1),/已有/);
 store.updateContinuityPolicy('l',1,{...policy,mode:'off'});store.updateContinuityPolicy('l',2,policy);
 assert.throws(()=>store.updateContinuityPolicy('l',1,policy),/已变化/);assert.equal(store.continuation('op').policy.mode,'auto');
 assert.throws(()=>store.transitionContinuation('op',0,'creating'),/非法/);
 store.transitionContinuation('op',0,'draining');assert.throws(()=>store.transitionContinuation('op',0,'draining'),/已变化/);
 assert.throws(()=>store.transitionContinuation('op',1,'summarizing'),/同步|核实/);store.transitionContinuation('op',1,'summarizing',{},()=>true);store.transitionContinuation('op',2,'prepared',{},()=>true);store.transitionContinuation('op',3,'creating',{},()=>true);store.transitionContinuation('op',4,'unknown');
 assert.throws(()=>store.transitionContinuation('op',5,'creating'),/非法/);assert.equal(store.continuityLogical('l').currentEpoch,0);
});
test('context drops stale sequence, generation, wrong instance/model/turn and old segment; model change invalidates',t=>{
 const {store}=fixture(t);initial(store);store.createRun({id:'r',backend:'codex',sessionId:'s',turnId:'t',model:'m',instanceId:'i',logicalSessionId:'l',segmentEpoch:0,state:'running'});
 const save=h=>store.recordContext('codex',{sessionId:'s',runId:'t',contextHealth:h});
 assert.ok(save(observation()));
 for(const patch of [{sequence:1,usedTokens:90},{sequence:2,model:'wrong'},{sequence:2,instanceId:'wrong'},{sequence:2,turnId:'wrong'}])assert.equal(save(observation(patch)),null);
 save(observation({sequence:2,compactionGeneration:1,usedTokens:null}));assert.equal(store.runRecord('r').contextHealth.ratio,null);
 assert.equal(save(observation({sequence:3,compactionGeneration:0})),null);
 store.setSessionModel('s','new');assert.equal(store.runRecord('r').contextHealth,null);assert.equal(save(observation({sequence:4,compactionGeneration:1})),null);
 assert.throws(()=>store.updateRun('r',{segmentEpoch:1}),/归属/);store.db.prepare("UPDATE run_records SET data=json_set(data,'$.segmentEpoch',1) WHERE id='r'").run();assert.equal(save(observation({sequence:5,model:'new',compactionGeneration:1})),null);
});
test('global explicit policy fences before Runs and reader floor cannot be erased',t=>{
 const {store,dir}=fixture(t);store.continuityConfig=policy;new Runs({store,config:{projects:{}},messenger:{}});assert.equal(stateCompatibility(dir).minReader,3);
 store.createRun({id:'r',state:'starting',minReader:3});for(const v of [undefined,null,2])assert.throws(()=>store.updateRun('r',{minReader:v}),/降低|minReader/);
 store.saveWork('wb_projects',{id:'p',minReader:3});assert.throws(()=>store.saveWork('wb_projects',{id:'p'},0),/降低/);
});
test('atomic adoption rolls back both logical pointer and owner projection and rejects ABA/identity drift',t=>{
 const {store}=fixture(t);initial(store);store.requestContinuation({id:'op',logicalId:'l',sourceEpoch:0,sourceBoundary:'t',basisDigest:'b',expectedOwnerRevision:7},0);
 for(const [n,state] of ['draining','summarizing','prepared','creating'].entries())store.transitionContinuation('op',n,state,{},()=>true);
 const input={logicalRevision:1,ownerRevision:7,basisDigest:'b',target:{instanceId:'i',nativeSessionId:'new',model:'m',mode:'write',cwd:'/fixture'},owner:{verify:()=>true,project:()=>{store.db.prepare("INSERT INTO metadata VALUES ('projection','new')").run();throw Error('after projection');}}};
 assert.throws(()=>store.adoptContinuation('op',4,input),/after projection/);assert.equal(store.continuityLogical('l').currentEpoch,0);assert.equal(store.continuitySegment('l',1),null);assert.equal(store.db.prepare("SELECT value FROM metadata WHERE key='projection'").get(),undefined);assert.equal(store.continuation('op').state,'creating');
 assert.throws(()=>store.adoptContinuation('op',4,{...input,ownerRevision:6}),/变化/);
 assert.throws(()=>store.adoptContinuation('op',4,{...input,target:{...input.target,instanceId:'other'}}),/不匹配/);
 let called=false;assert.throws(()=>store.adoptContinuation('op',4,{...input,owner:{verify:()=>true,project:async()=>{called=true;return true;}}}),/同步/);assert.equal(called,false);assert.equal(store.continuityLogical('l').currentEpoch,0);
 assert.throws(()=>store.adoptContinuation('op',4,{...input,owner:{verify:()=>true,project:()=>Promise.resolve(true)}}),/同步/);assert.equal(store.continuityLogical('l').currentEpoch,0);
 const adopted=store.adoptContinuation('op',4,{...input,owner:{verify:()=>true,project:()=>true}});assert.equal(adopted.state,'bound');assert.equal(store.continuityLogical('l').currentEpoch,1);assert.equal(store.continuitySegment('l',0).state,'historical');
 assert.throws(()=>store.adoptContinuation('op',4,input),/变化/);
});
test('project policy is validated and fenced in the same transaction',t=>{
 const {store,dir}=fixture(t);assert.throws(()=>store.saveWork('wb_projects',{id:'p',sessionContinuity:{mode:null}}));assert.equal(stateCompatibility(dir).minReader,0);
 store.saveWork('wb_projects',{id:'p',sessionContinuity:{mode:'off',thresholdPercent:95}});assert.equal(stateCompatibility(dir).minReader,3);assert.equal(store.continuityPolicyFor('p').mode,'off');assert.equal(store.continuityPolicyFor('p',{historical:true}).mode,'notify');
});
test('late previous-turn health never becomes current-window pressure',t=>{
 const {store}=fixture(t);store.createRun({id:'old',backend:'codex',sessionId:'s',turnId:'t',model:'m',instanceId:'i',state:'completed',executionEnded:true});store.createRun({id:'new',backend:'codex',sessionId:'s',turnId:'new-turn',model:'m',instanceId:'i',state:'running'});
 assert.equal(store.recordContext('codex',{sessionId:'s',runId:'t',contextHealth:observation()}),null);
});

test('integration delivery, attempt and run consumers preserve reader3 and legacy2',t=>{
 const {store}=fixture(t),integration=resolveIntegrations(integrationConfig({integrations:{schema:'darwin-integrations/v1'}}),{});
 for(const minReader of [2,3]){
 const id='d'+minReader;store.saveWork('wb_deliveries',{id,integrationSnapshot:integration.integrationSnapshot,integrationDigest:integration.integrationDigest,minReader});
 const attempt=store.saveWork('wb_attempts',{id:'a'+minReader,deliveryId:id});assert.equal(attempt.minReader,minReader);
 const run=store.createRun({id:'r'+minReader,workflowId:id,state:'starting'});assert.equal(run.minReader,minReader);
 store.updateRun(run.id,{state:'running'});assert.equal(store.runRecord(run.id).minReader,minReader);
 }
});

test('repair: one native routing ID cannot belong to two instances or owners',t=>{
 const {store,dir}=fixture(t);initial(store);
 const before=readFileSync(join(dir,'gateway.sqlite'));
 assert.throws(()=>store.createLogical({...store.continuityLogical('l'),id:'other',ownerKey:'other'},{instanceId:'other-instance',nativeSessionId:'s',mode:'write',cwd:'/fixture'},{ended:true}));
 assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);assert.equal(store.continuityLogical('other'),null);
});
test('repair: wrong-backend target is refused before owner projection and leaves no routing side effects',t=>{
 const {store,dir}=fixture(t);initial(store);store.requestContinuation({id:'op',logicalId:'l',sourceEpoch:0,sourceBoundary:'t',basisDigest:'b',expectedOwnerRevision:7},0);
 for(const [n,state] of ['draining','summarizing','prepared','creating'].entries())store.transitionContinuation('op',n,state,{},()=>true);
 const before=readFileSync(join(dir,'gateway.sqlite'));let projected=0;
 assert.throws(()=>store.adoptContinuation('op',4,{logicalRevision:1,ownerRevision:7,basisDigest:'b',target:{instanceId:'i',nativeSessionId:'claude:wrong-backend',model:'m',mode:'write',cwd:'/fixture'},owner:{verify:()=>true,project:()=>{projected++;return true;}}}));
 assert.equal(projected,0);assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);assert.equal(store.continuityLogical('l').currentEpoch,0);
});
test('repair: explicit damaged or partial logical bindings never fall back to legacy telemetry',t=>{
 const {store,dir}=fixture(t);initial(store);
 store.createRun({id:'r',backend:'codex',sessionId:'s',turnId:'t',model:'m',instanceId:'i',state:'running'});
 const original=store.runRecord('r'),save=()=>store.recordContext('codex',{sessionId:'s',runId:'t',contextHealth:observation({usedTokens:90})});
 for(const patch of [{logicalSessionId:'missing',segmentEpoch:0},{logicalSessionId:null,segmentEpoch:0},{logicalSessionId:''},{segmentEpoch:0},{logicalSessionId:'l'},{logicalSessionId:'l',segmentEpoch:-1},{logicalSessionId:'l',segmentEpoch:0,instanceId:null}]){
  store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify({...original,...patch}),'r');
  const before=readFileSync(join(dir,'gateway.sqlite'));assert.equal(save(),null,JSON.stringify(patch));assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
 }
 store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify({...original,logicalSessionId:'l',segmentEpoch:0}),'r');
 store.db.prepare('DELETE FROM continuity_segments WHERE logical_id=?').run('l');
 assert.doesNotThrow(()=>assert.equal(save(),null));
 store.db.prepare('UPDATE run_records SET data=? WHERE id=?').run(JSON.stringify(original),'r');assert.equal(save().contextHealth.ratio,0.9);
});
test('repair: initial run binding assignment rejects partial or missing logical references atomically',t=>{
 const {store,dir}=fixture(t);initial(store);store.createRun({id:'r',backend:'codex',sessionId:'s',turnId:'t',model:'m',instanceId:'i',state:'running'});
 for(const patch of [{logicalSessionId:'missing',segmentEpoch:0},{logicalSessionId:'l'},{segmentEpoch:0}]){
  const before=readFileSync(join(dir,'gateway.sqlite'));assert.throws(()=>store.updateRun('r',patch));assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
 }
 const row=store.updateRun('r',{logicalSessionId:'l',segmentEpoch:0});assert.equal(row.logicalSessionId,'l');assert.equal(row.minReader,3);
});
test('repair: ambiguous pre-index state is refused without rewriting its records or schema',t=>{
 const {store,dir}=fixture(t);initial(store);
 store.db.exec('DROP INDEX continuity_native_session_owner');
 const duplicate={...store.continuitySegment('l',0),logicalId:'other',instanceId:'other-instance'};
 store.db.prepare('INSERT INTO continuity_segments VALUES (?,?,?,?,?)').run('other',0,'other-instance','s',JSON.stringify(duplicate));
 const before=readFileSync(join(dir,'gateway.sqlite'));
 assert.throws(()=>new Store(dir),/归属冲突/);assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
 assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM continuity_segments WHERE native_id=?').get('s').n,2);
});
test('repair: malformed initial run creation cannot raise reader or persist half a binding',t=>{
 const {store,dir}=fixture(t),before=readFileSync(join(dir,'gateway.sqlite'));
 for(const fields of [{logicalSessionId:'missing',segmentEpoch:0},{segmentEpoch:0},{logicalSessionId:null}]){
  assert.throws(()=>store.createRun({id:'bad',backend:'codex',sessionId:'s',turnId:'t',model:'m',instanceId:'i',state:'starting',...fields}),/归属/);
  assert.equal(store.runRecord('bad'),undefined);assert.equal(stateCompatibility(dir).minReader,0);assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
 }
});

test('migration rolls back a newly added native-owner index and preserves existing reader3 segments',t=>{
 const {store,dir}=fixture(t);initial(store);
 const logical=store.continuityLogical('l'),segment=store.continuitySegment('l',0);
 store.db.exec(`DROP INDEX continuity_native_session_owner;
   CREATE TRIGGER fail_continuity_upgrade BEFORE INSERT ON metadata WHEN NEW.key='workitem_schema'
   BEGIN SELECT RAISE(ABORT,'injected continuity migration'); END;`);
 const before=readFileSync(join(dir,'gateway.sqlite'));
 assert.throws(()=>new Store(dir),/injected continuity migration/);
 assert.deepEqual(readFileSync(join(dir,'gateway.sqlite')),before);
 assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='continuity_native_session_owner'").get(),undefined);
 assert.deepEqual(store.continuityLogical('l'),logical);assert.deepEqual(store.continuitySegment('l',0),segment);
 assert.equal(stateCompatibility(dir).minReader,3);
 store.db.exec('DROP TRIGGER fail_continuity_upgrade');
 const reopened=new Store(dir);
 try {
  assert.ok(reopened.db.prepare("SELECT name FROM sqlite_master WHERE name='continuity_native_session_owner'").get());
  assert.deepEqual(reopened.continuityLogical('l'),logical);assert.deepEqual(reopened.continuitySegment('l',0),segment);
  assert.equal(stateCompatibility(dir).minReader,3);
 } finally {reopened.close();}
});
test('delivery policy atomically fences reader3 before any native session and propagates to attempts/runs',t=>{
 const {store,dir}=fixture(t);const d=store.saveWork('wb_deliveries',{id:'delivery',sessionContinuity:policy});assert.equal(d.minReader,3);assert.equal(stateCompatibility(dir).minReader,3);assert.throws(()=>assertStateReadable(dir,{readerVersion:2,executionModes:[]}));assert.equal(store.continuations().length,0);
 assert.equal(store.saveWork('wb_attempts',{id:'attempt',deliveryId:d.id}).minReader,3);assert.equal(store.createRun({id:'run',source:'workflow',workflowId:d.id,state:'queued'}).minReader,3);
 assert.throws(()=>store.saveWork('wb_deliveries',{...d,minReader:2},d.revision),/降低/);assert.throws(()=>store.saveWork('wb_deliveries',{...d,sessionContinuity:undefined},d.revision),/删除|降低/);assert.equal(store.workRecord('wb_deliveries',d.id).sessionContinuity.mode,'auto');
});
test('failed policy transaction leaves no reader3 fence or partial delivery and legacy rows retain semantics',t=>{
 const {store,dir}=fixture(t);store.saveWork('wb_deliveries',{id:'legacy'});assert.equal(stateCompatibility(dir).minReader,0);
 assert.throws(()=>store.atomic(()=>{store.saveWork('wb_deliveries',{id:'new',sessionContinuity:policy});throw Error('rollback');}),/rollback/);assert.equal(store.workRecord('wb_deliveries','new'),undefined);assert.equal(stateCompatibility(dir).minReader,0);assert.doesNotThrow(()=>assertStateReadable(dir,{readerVersion:2,executionModes:[]}));
 assert.equal(store.saveWork('wb_attempts',{id:'old-attempt',deliveryId:'legacy'}).minReader,undefined);assert.equal(store.createRun({id:'old-run',workflowId:'legacy',state:'queued'}).minReader,undefined);
});
