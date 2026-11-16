import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { roomFixture } from './fixtures/dark-room.mjs';

test('missing original session blocks resume without a replacement; frozen model survives new defaults',async t=>{
 const f=await roomFixture(t),a=await f.start();await f.finish(a,f.plan([]));
 f.agents[0].configuredModel=async()=> 'new-default';f.r.update(f.id,{roomNeedsCoordinate:true});
 f.agents[0].resume=async()=>{throw Error('original session missing');};await f.w.schedule(f.id);await f.w.idle();
 assert.equal(f.calls.filter(c=>c.method==='create').length,1);assert.equal(f.row().state,'blocked');
 assert.equal(f.row().teamSnapshot.members[0].model,'frozen-fixture-model');
});

test('registry rejects member/purpose/model mismatches and shared legacy session reuse cannot cross room members',async t=>{
 const f=await roomFixture(t),a=await f.start();await f.finish(a,f.plan([]));
 f.store.db.prepare("UPDATE wb_room_sessions SET model='other-model' WHERE session_id=?").run(a.sessionId);
 f.r.update(f.id,{roomNeedsCoordinate:true});await f.w.schedule(f.id);await f.w.idle();
 assert.equal(f.row().state,'blocked');assert.equal(f.calls.filter(c=>c.method==='create').length,1);
 const next=f.attempts().at(-1);assert.throws(()=>f.w.db.reuseSession(a.sessionId,next.id,'write'));
});

test('schema 1 to 2 registry migration rolls back table and marker atomically on failure',async t=>{
 const f=await roomFixture(t);f.store.db.exec('DROP TABLE wb_room_sessions');f.store.db.prepare("UPDATE metadata SET value='1' WHERE key='room_schema'").run();
 f.store.db.exec("CREATE TRIGGER room_upgrade_failure BEFORE UPDATE ON metadata WHEN NEW.key='room_schema' AND NEW.value='2' BEGIN SELECT RAISE(ABORT,'upgrade failed'); END");
 const file=join(f.config.stateDir,'gateway.sqlite'),before=readFileSync(file);
 assert.throws(()=>new Store(f.config.stateDir,f.config),/upgrade failed/);assert.deepEqual(readFileSync(file),before);assert.equal(f.store.db.prepare("SELECT name FROM sqlite_master WHERE name='wb_room_sessions'").get(),undefined);
 f.store.db.exec('DROP TRIGGER room_upgrade_failure');const reopened=new Store(f.config.stateDir,f.config);assert.equal(reopened.db.prepare("SELECT value FROM metadata WHERE key='room_schema'").get().value,'2');reopened.close();
});

test('recovery of an unsent sibling cannot hide an earlier unknown coordinator',async t=>{
 const f=await roomFixture(t),a=await f.start();await f.r.fail(a.id,Object.assign(Error('lost turn'),{uncertain:true}));
 const queued=f.w.db.create('attempt',{...a,id:'unsent-sibling',memberId:'developer',purpose:'analysis',repoIndex:0,sessionId:null,turnId:null,submitted:false,state:'queued',active:true});
 const run=f.gateway.runs.create({source:'workflow',executionMode:'room/v1',workflowId:f.id,attemptId:queued.id,project:'p',backend:'codex',access:'inspect',state:'queued'});
 f.w.db.update('attempt',queued.id,queued.revision,{runId:run.id});
 f.r.recover();assert.equal(f.row().state,'unknown');assert.equal(f.w.db.get('attempt',a.id).state,'unknown');assert.equal(f.w.db.get('attempt',queued.id).state,'cancelled');
 assert.equal(f.store.runRecord(run.id).executionEnded,true);assert.ok(f.gateway.runs.slots.has(a.runId));
});
