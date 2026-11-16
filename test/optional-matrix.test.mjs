import test from 'node:test';
import assert from 'node:assert/strict';
import { pipelineFixture } from './fixtures/test-delivery.mjs';
for(const flux of [false,true])for(const loopx of [false,true])test(`explicit pipeline matrix flux=${flux} loopx=${loopx}`,async t=>{
 const f=await pipelineFixture(t,{command:!flux,explicit:true,loopx});await f.finishExec();await f.authorize();const d=f.w.row(f.id);assert.equal(d.state,'completed',JSON.stringify({error:d.error,auto:d.autoRelease}));assert.equal(d.integrationSnapshot.flux.enabled,flux);assert.equal(d.integrationSnapshot.loopx.enabled,loopx);assert.equal(d.acceptancePlans[0].runnerProtocol,flux?'e2e/v1':'e2e/v2');assert.equal(f.records.size,1);assert.equal(f.deployments.length,flux?1:0);assert.equal(d.execution.methodId,loopx?'loopx/v1':'builtin/v1');f.w.acceptance.assertCompleted(d);
});
test('host-driven builtin command automatic pipeline uses actual checks and independent host reviews',async t=>{
 const f=await pipelineFixture(t,{command:true,host:true});await f.finishExec();await f.authorize();const d=f.w.row(f.id);assert.equal(d.state,'completed',JSON.stringify({error:d.error,auto:d.autoRelease}));assert.equal(d.execution,undefined);assert.equal(f.records.size,1);const reviews=f.w.db.all('attempt').filter(a=>a.deliveryId===d.id&&a.parentAttemptId);assert.equal(new Set(reviews.map(a=>a.axis)).size,2);assert.ok(reviews.every(a=>f.store.runRecord(a.runId).executionEnded));f.w.acceptance.assertCompleted(d);
});
