import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pipelineFixture} from './fixtures/test-delivery.mjs';
import {git} from '../packages/god-core/workspaces.mjs';

test('accepted native cwd survives failed persistence and inspection recovers the exact turn without resending',async t=>{
 for(const wrong of [false,true])await t.test(wrong?'third directory remains unknown':'exact target recovers',async t=>{
  const f=await pipelineFixture(t);await f.finishExec();const original=f.w.row(f.id).stageSessions.develop;
  writeFileSync(join(f.repo,'remote.txt'),'test change');git(f.repo,['add','remote.txt']);git(f.repo,['commit','-m','test change']);git(f.repo,['push','origin','HEAD:refs/heads/test']);
  const confirm=f.w.confirmSessionCwd.bind(f.w);f.w.confirmSessionCwd=()=>{throw Error('binding persistence interrupted');};
  await f.authorize();let d=f.w.row(f.id),a=f.w.db.get('attempt',d.activeAttemptId);
  assert.equal(d.state,'unknown');assert.equal(a.sessionId,original.sessionId);assert.equal(a.sessionCwd,original.cwd);assert.equal(f.threads.get(a.sessionId).cwd,a.cwd);assert.notEqual(a.cwd,original.cwd);
  const starts=f.calls.filter(x=>x.method==='start').length,turnId=a.turnId;f.w.confirmSessionCwd=confirm;
  if(wrong)f.threads.get(a.sessionId).cwd=f.repo;
  f.w.recover();d=await f.w.inspect(d.id);a=f.w.db.get('attempt',a.id);
  assert.equal(d.state,wrong?'unknown':'running');assert.equal(a.turnId,turnId);assert.equal(f.calls.filter(x=>x.method==='start').length,starts);
  assert.equal(f.w.row(d.id).stageSessions.develop.cwd,wrong?original.cwd:a.cwd);
 });
});


test('proven preflight rejection releases the attempt and retries in the original stage session',async t=>{
 const f=await pipelineFixture(t);await f.finishExec();const original=f.w.row(f.id).stageSessions.develop;
 writeFileSync(join(f.repo,'remote.txt'),'test change');git(f.repo,['add','remote.txt']);git(f.repo,['commit','-m','test change']);git(f.repo,['push','origin','HEAD:refs/heads/test']);
 const start=f.agents[0].start;const starts=f.calls.filter(x=>x.method==='start').length;
 f.agents[0].start=async()=>{throw Object.assign(Error('directory preflight rejected'),{submitted:false});};
 await f.authorize();let d=f.w.row(f.id);assert.equal(d.state,'blocked');assert.equal(d.activeAttemptId,null);assert.equal(f.calls.filter(x=>x.method==='start').length,starts);
 const failed=f.w.db.all('attempt').filter(a=>a.deliveryId===d.id).at(-1);assert.equal(failed.submitted,false);assert.equal(failed.sessionId,original.sessionId);assert.equal(failed.state,'failed');
 f.agents[0].start=start;await f.w.continue(d.id,d.revision);await f.w.idle();d=f.w.row(d.id);
 assert.equal(d.state,'running');assert.equal(f.w.db.get('attempt',d.activeAttemptId).sessionId,original.sessionId);assert.equal(f.calls.filter(x=>x.method==='start').length,starts+1);assert.equal(d.stageSessions.develop.cwd,d.workspaces[0].path);
});
