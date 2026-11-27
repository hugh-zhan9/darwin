import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContinuityStore, parseDarwinSchedule, watchContinuity } from '../src/darwin-continuity.mjs';
import { parseContinuityArgs, runContinuityCli } from '../src/darwin-continuity-cli.mjs';

const day = Date.parse('2026-12-01T01:00:00Z');
const profile='node-syntax/v1',path='demo.mjs',goal='验证 demo 文件通过 Node 语法检查';
const sameFact={path,profile,outcome:'pass',digest:'a'.repeat(64)};
function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-continuity-test-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'repo'),stateDir=join(dir,'state'), config=join(dir,'config.json');
  mkdirSync(root);mkdirSync(stateDir);
  const file=join(root,path);
  writeFileSync(file,'export const x = ;\n');
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args],{stdio:'ignore'});
  git('init','-q');git('add',path);
  let clock=day;
  const options={stateDir,project:'demo',root,clock:()=>clock};
  writeFileSync(config,JSON.stringify({stateDir,projects:{demo:root}}),{mode:0o600});
  function run(operation,...flags) {
    return runContinuityCli([operation,'--project','demo',...flags],config,{clock:options.clock,emit:()=>{}});
  }
  return {dir,root,stateDir,file,store:new ContinuityStore(options),reopen:()=>new ContinuityStore(options),run,
    other:()=>new ContinuityStore({...options,project:'other'}),advance:ms=>{clock+=ms;}};
}

test('deterministic Chinese and English schedules anchor relative time, bound repeats and reject ambiguous times',()=>{
  const timing={firstAt:day+60_000,everyMs:60_000,count:3,endAt:day+180_000,semantics:'elapsed-time'};
  assert.deepEqual(parseDarwinSchedule('每隔 1 分钟，共 3 次',day),timing);
  assert.deepEqual(parseDarwinSchedule('every 1 minute for 3 times',day),timing);
  assert.equal(parseDarwinSchedule('在 2026-12-01T19:30+08:00',day).firstAt,Date.parse('2026-12-01T11:30Z'));
  assert.equal(parseDarwinSchedule('2 分钟后',day).firstAt,day+120_000);
  assert.throws(()=>parseDarwinSchedule('明早九点',day));
  assert.throws(()=>parseDarwinSchedule('每 1 分钟共 31 次',day));
  for(const literal of ['2026-02-30T19:30+08:00','2026-12-02T19:30+08:99','2026-12-02T19:30-14:01'])assert.throws(()=>parseDarwinSchedule(literal,day));
});

test('a real tracked syntax failure blocks the same goal; scoped resolution and new evidence verify that goal',async t=>{
  const f=fixture(t),g=f.store.createGoal({goal,path});
  assert.equal(g.spec.acceptance.path,path);
  const blocked=await f.store.runCheck(g.id,g.revision);
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.attempts[0].fact.outcome,'fail');
  const re=f.reopen(),paused=re.pause(g.id,blocked.revision);
  assert.equal(paused.state,'paused');
  const held=re.resume(g.id,paused.revision);
  assert.equal(held.state,'blocked');
  assert.throws(()=>re.resolveDependency(g.id,held.revision,'different','fixed'));
  assert.throws(()=>re.resolveDependency(g.id,blocked.revision,held.dependency.id,'fixed'));
  writeFileSync(f.file,'import {writeFileSync} from "node:fs";\nwriteFileSync('+JSON.stringify(join(f.dir,'never-write'))+',"bad");\n');
  const ready=re.resolveDependency(g.id,held.revision,held.dependency.id,'the owner updated the tracked input');
  const verified=await re.runCheck(g.id,ready.revision);
  assert.equal(verified.id,g.id);
  assert.equal(verified.state,'verified');
  assert.equal(verified.attempts.length,2);
  assert.equal(verified.attempts[1].fact.profile,profile);
  assert.equal(verified.verifiedAcceptance.digest,verified.attempts[1].fact.digest);
  assert.notEqual(verified.attempts[0].fact.digest,verified.attempts[1].fact.digest);
  assert.equal(existsSync(join(f.dir,'never-write')),false);
  await assert.rejects(re.runCheck(g.id,verified.revision));
});

test('restart exposes unconfirmed running intent; mismatched evidence and second dispatch cannot complete or replay it',async t=>{
  const f=fixture(t), g=f.store.createGoal({goal,path});
  const claim=f.store.claim(g.id,g.revision), re=f.reopen();
  assert.equal(re.goal(g.id).lastActionUnconfirmed,true);
  assert.equal(re.goal(g.id).attempts.length,1);
  assert.throws(()=>re.claim(g.id,claim.revision));
  assert.throws(()=>re.settle(claim,{...sameFact,path:'other.mjs'}));
  assert.throws(()=>re.settle(claim,{...sameFact,digest:'invalid'}));
  assert.throws(()=>re.settle({...claim,attempt:{id:'different'}},sameFact));
  const uncertain=re.markUnknown(g.id,claim.revision,claim.attempt.id);
  assert.equal(uncertain.state,'unknown');
  await assert.rejects(re.runCheck(g.id,uncertain.revision));
  assert.throws(()=>re.settle(claim,sameFact));
  assert.equal(re.goal(g.id).attempts.length,1);
});

test('scheduled draft stays inert until confirmed; cadence has stable goals and quiet duplicate results',async t=>{
  const f=fixture(t);
  const draft=f.store.previewSchedule({phrase:'每隔 1 分钟共 3 次',goal,path});
  assert.deepEqual(f.store.tick(),[]);
  assert.throws(()=>f.store.confirmSchedule(draft.id,2));
  const active=f.store.confirmSchedule(draft.id,draft.revision);
  assert.equal(active.state,'active');
  f.advance(60_000);
  const [first]=f.reopen().tick();
  assert.equal(first.scheduleId,draft.id);
  assert.equal(first.id.length,64);
  assert.deepEqual(f.reopen().tick(),[]);
  assert.equal(f.store.goal(first.id).schedule.id,draft.id);
  assert.deepEqual(f.store.notices(),[]);
  await f.store.runCheck(first.id,1);
  const [notice]=f.store.notices();
  assert.equal(notice.state,'blocked');
  f.store.acknowledgeNotice(notice.id);
  assert.deepEqual(f.store.notices(),[]);
  f.advance(60_000);
  const [second]=f.reopen().tick();
  await f.store.runCheck(second.id,1);
  assert.deepEqual(f.store.notices(),[]);
  f.advance(60_000);
  writeFileSync(f.file,'export const x=1;\n');
  const [third]=f.reopen().tick();
  await f.store.runCheck(third.id,1);
  assert.equal(f.store.notices()[0].state,'verified');
  assert.equal(f.store.schedules()[0].state,'ended');
  f.advance(86400_000);
  assert.deepEqual(f.reopen().tick(),[]);
});

test('tick coalesces missed slots without duplicate firing and expires beyond its grace window',t=>{
  const f=fixture(t);
  const draft=f.store.previewSchedule({phrase:'every 1 minute for 4 times',goal,path});
  f.store.confirmSchedule(draft.id,1);
  f.advance(3*60_000);
  const [due]=f.store.tick();
  assert.equal(due.slot,2);assert.equal(due.skipped,2);
  assert.deepEqual(f.reopen().tick(),[]);
  f.advance(2*60_000);
  assert.deepEqual(f.store.tick(),[]);
  assert.equal(f.store.schedules()[0].state,'expired');
  const late=f.store.previewSchedule({phrase:'2 分钟后',goal,path});
  f.advance(2*60_000);
  assert.throws(()=>f.store.confirmSchedule(late.id,1),/预览已失效/);
});

test('different project, unsafe paths, symlinks, and untracked files are never authorized',async t=>{
  const f=fixture(t),g=f.store.createGoal({goal,path});
  assert.throws(()=>f.other().goal(g.id),/不属于当前项目/);
  assert.deepEqual(f.other().goals(),[]);
  assert.throws(()=>f.store.createGoal({goal,path:'../outside.mjs'}));
  const outside=join(f.dir,'outside.mjs');writeFileSync(outside,'export const x=1;');
  symlinkSync(outside,join(f.root,'link.mjs'));
  const link=f.store.createGoal({goal,path:'link.mjs'});
  assert.equal((await f.store.runCheck(link.id,1)).state,'unknown');
  writeFileSync(join(f.root,'untracked.cjs'),'console.log("must not read")');
  const untracked=f.store.createGoal({goal,path:'untracked.cjs'});
  assert.equal((await f.store.runCheck(untracked.id,1)).state,'unknown');
});

test('status is read-only despite a stale owner lock; cannot take over',t=>{
  const f=fixture(t),g=f.store.createGoal({goal,path});
  const c=f.store.claim(g.id,1);
  writeFileSync(join(f.stateDir,'darwin-continuity-v1','writer.lock'),'',{mode:0o600});
  assert.equal(f.reopen().goal(g.id).attempts[0].id,c.attempt.id);
  assert.throws(()=>f.reopen().markUnknown(g.id,c.revision,c.attempt.id),/不自动接管/);
});

test('CLI uses existing project config without Feishu; operation and explicit schedule confirmation are enforced',async t=>{
  const f=fixture(t);
  assert.throws(()=>parseContinuityArgs(['tick','--project','demo','--shell','anything']));
  const draft=await f.run('schedule-preview','--when','1 分钟后','--goal',goal,'--path',path);
  await f.run('schedule-confirm','--id',draft.id,'--revision','1');
  f.advance(60_000);
  const first=await f.run('tick','--check');
  assert.equal(first.due.length,1);
  assert.equal(first.checks[0].state,'blocked');
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
});

test('explicit foreground watch wakes at schedule time, runs durable ready checks, suppresses unchanged reports and stops',async t=>{
  const f=fixture(t);
  const plan=f.store.previewSchedule({phrase:'每 1 分钟共 3 次',goal,path});
  f.store.confirmSchedule(plan.id,1);
  const controller=new AbortController(), notices=[], delays=[];
  await watchContinuity(f.reopen(),{
    signal:controller.signal, emit:n=>notices.push(n),
    wait:async delay=>{
      delays.push(delay);
      if(delays.length===3)writeFileSync(f.file,'export const x=1;');
      if(delays.length>=4)controller.abort();
      else f.advance(delay);
    },
  });
  assert.deepEqual(delays,[60000,60000,60000,60000]);
  assert.deepEqual(notices.map(n=>n.state),['blocked','verified']);
  assert.deepEqual(f.store.goals().map(g=>g.attempts.length),[1,1,1]);
});

test('watch restart has no duplicate job: a claimed prior attempt stays pending; already-created ready slot can run',async t=>{
  const f=fixture(t);
  const plan=f.store.previewSchedule({phrase:'每隔 1 分钟共 3 次',goal,path});
  f.store.confirmSchedule(plan.id,1);
  f.advance(60000);
  const [first]=f.store.tick();
  const pending=f.store.claim(first.id,1);
  f.advance(60000);
  const [second]=f.store.tick();
  const resumed=await f.reopen().runDueChecks();
  assert.deepEqual(resumed.due,[]);
  assert.deepEqual(resumed.checks.map(g=>g.id),[second.id]);
  assert.equal(f.store.goal(first.id).attempts[0].id,pending.attempt.id);
  assert.equal(f.store.goal(first.id).lastActionUnconfirmed,true);
  assert.deepEqual((await f.reopen().runDueChecks()).checks,[]);
});

test('cancelling a schedule prevents its previously queued but unclaimed slot from running',async t=>{
  const f=fixture(t),draft=f.store.previewSchedule({phrase:'每 1 分钟共 3 次',goal,path});
  f.store.confirmSchedule(draft.id,1);
  f.advance(60000);
  const [queued]=f.store.tick();
  f.store.cancelSchedule(draft.id,3);
  await assert.rejects(f.store.runCheck(queued.id,1),/原计划已取消/);
  assert.deepEqual((await f.reopen().runDueChecks()).checks,[]);
  assert.equal(f.store.goal(queued.id).attempts.length,0);
});

test('scheduled CLI restart dispatches a materialized ready occurrence once, never an expired one-shot',async t=>{
  const f=fixture(t);
  writeFileSync(f.file,'export const x=1;');
  const repeat=await f.run('schedule-preview','--when','every 30 minutes for 3 times','--goal',goal,'--path',path);
  const once=await f.run('schedule-preview','--when','1 分钟后','--goal',goal,'--path',path);
  for(const row of [repeat,once])await f.run('schedule-confirm','--id',row.id,'--revision','1');

  // Simulate no launch while asleep, then interruption between recording the due slot and launching its check.
  f.advance(91*60_000);
  const materialized=await f.run('tick');
  assert.deepEqual(materialized.checks,[]);
  assert.equal(materialized.due.length,1);
  const [slot]=materialized.due;
  assert.equal(slot.scheduleId,repeat.id);
  assert.equal(slot.slot,2);
  assert.equal(slot.skipped,2);
  assert.equal(f.reopen().goal(slot.id).state,'ready');
  assert.equal(f.reopen().schedules().find(row=>row.id===once.id).state,'expired');

  const recovered=await f.run('tick','--check');
  assert.deepEqual(recovered.due,[]);
  assert.equal(recovered.checks.length,1);
  assert.equal(recovered.checks[0].id,slot.id);
  assert.equal(recovered.checks[0].state,'verified');
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  const [notice]=await f.run('notices');
  assert.equal(notice.goalId,slot.id);
  await f.run('ack','--id',notice.id);
  assert.deepEqual(await f.run('notices'),[]);
  assert.equal(f.reopen().goal(slot.id).attempts.length,1);
  assert.deepEqual(f.reopen().goals().map(row=>row.id),[slot.id]);
});

test('scheduled CLI restart never reclaims running, unknown or cancelled work',async t=>{
  const f=fixture(t), scheduled=[];
  for(let i=0;i<3;i++) {
    const row=await f.run('schedule-preview','--when','every 30 minutes for 2 times','--goal',goal,'--path',path);
    scheduled.push(row);
    await f.run('schedule-confirm','--id',row.id,'--revision','1');
  }
  f.advance(30*60_000);
  const {due}=await f.run('tick');
  const [running,unknown,cancelled]=scheduled.map(row=>due.find(item=>item.scheduleId===row.id));
  const pending=f.reopen().claim(running.id,1);
  const uncertain=f.reopen().claim(unknown.id,1);
  await f.run('unknown','--id',unknown.id,'--revision',String(uncertain.revision),'--attempt',uncertain.attempt.id);
  await f.run('schedule-cancel','--id',cancelled.scheduleId,'--revision','3');

  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  assert.equal(f.reopen().goal(running.id).lastActionUnconfirmed,true);
  assert.deepEqual(f.reopen().goal(running.id).attempts.map(a=>a.id),[pending.attempt.id]);
  assert.equal(f.reopen().goal(unknown.id).state,'unknown');
  assert.deepEqual(f.reopen().goal(unknown.id).attempts.map(a=>a.id),[uncertain.attempt.id]);
  assert.deepEqual(f.reopen().goal(cancelled.id).attempts,[]);
});

test('a previously queued one-shot cannot run before its scheduled time or after its grace window',async t=>{
  const f=fixture(t);
  const once=await f.run('schedule-preview','--when','1 分钟后','--goal',goal,'--path',path);
  await f.run('schedule-confirm','--id',once.id,'--revision','1');
  f.advance(60_000);
  const {due:[queued]}=await f.run('tick');
  f.advance(-1);
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  f.advance(3600_001);
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  assert.deepEqual(f.reopen().goal(queued.id).attempts,[]);
});

test('schedule cancellation fences a materialized unclaimed last slot for one-shot and recurrence',async t=>{
  const f=fixture(t);
  for(const when of ['1 分钟后','every 1 minute for 2 times']) {
    const draft=await f.run('schedule-preview','--when',when,'--goal',goal,'--path',path);
    await f.run('schedule-confirm','--id',draft.id,'--revision',String(draft.revision));
    f.advance((when.startsWith('every')?2:1)*60_000);
    const {due:[slot]}=await f.run('tick');
    const schedule=f.reopen().schedules().find(row=>row.id===draft.id);
    assert.equal(schedule.state,'ended');
    await assert.rejects(f.run('schedule-cancel','--id',draft.id,'--revision',String(schedule.revision-1)),/版本已变化/);
    assert.throws(()=>f.other().cancelSchedule(draft.id,schedule.revision),/不属于当前项目/);
    const cancelled=await f.run('schedule-cancel','--id',draft.id,'--revision',String(schedule.revision));
    assert.equal(cancelled.state,'cancelled');
    assert.equal(f.reopen().goal(slot.id).state,'cancelled');
    assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
    assert.throws(()=>f.reopen().claim(slot.id,1),/版本已变化/);
    assert.deepEqual(f.reopen().goal(slot.id).attempts,[]);
  }
});

test('a final claim wins over later schedule cancellation without losing its receipt',async t=>{
  const f=fixture(t);
  const draft=await f.run('schedule-preview','--when','1 分钟后','--goal',goal,'--path',path);
  await f.run('schedule-confirm','--id',draft.id,'--revision','1');
  f.advance(60_000);
  const {due:[slot]}=await f.run('tick');
  const claim=f.reopen().claim(slot.id,1);
  const schedule=f.reopen().schedules().find(row=>row.id===draft.id);
  await assert.rejects(f.run('schedule-cancel','--id',draft.id,'--revision',String(schedule.revision)),/已领取/);
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  assert.equal(f.reopen().goal(slot.id).attempts[0].id,claim.attempt.id);
  const settled=f.reopen().settle(claim,sameFact);
  assert.equal(settled.state,'verified');
  await assert.rejects(f.run('schedule-cancel','--id',draft.id,'--revision',String(schedule.revision)),/已处理/);
  assert.equal(f.reopen().goal(slot.id).attempts.length,1);
});

test('confirmed schedule policies control durable notifications without changing check results',async t=>{
  const f=fixture(t), ids={};
  const plan=(rule)=>f.run('schedule-preview','--when','every 1 minute for 2 times','--goal',goal,'--path',path,'--notify',rule);
  await assert.rejects(()=>plan('unknown-mode'),/通知规则/);
  for(const rule of ['changed','problem','always','never']){
    const draft=await plan(rule);
    assert.equal(draft.preview.notify,rule);
    assert.equal(draft.preview.graceMinutes,1);
    ids[draft.id]=rule;
    await f.run('schedule-confirm','--id',draft.id,'--revision','1');
  }
  f.advance(60_000);
  assert.equal((await f.run('tick','--check')).checks.filter(g=>g.state==='blocked').length,4);
  const first=await f.run('notices');
  assert.deepEqual(first.map(n=>ids[n.scheduleId]).sort(),['always','changed','problem']);
  for(const n of first)await f.run('ack','--id',n.id);

  f.advance(60_000);
  assert.equal((await f.run('tick','--check')).checks.filter(g=>g.state==='blocked').length,4);
  assert.deepEqual((await f.run('notices')).map(n=>ids[n.scheduleId]).sort(),['always','problem']);
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});

  writeFileSync(f.file,'export const valid = true;');
  const healthy=await plan('problem');
  await f.run('schedule-confirm','--id',healthy.id,'--revision','1');
  f.advance(60_000);
  assert.equal((await f.run('tick','--check')).checks[0].state,'verified');
  assert.equal((await f.run('notices')).some(n=>n.scheduleId===healthy.id),false);
});

test('confirmed shorter grace controls a missed trigger and a ready occurrence across separate invocations',async t=>{
  const f=fixture(t), cli=(minutes)=>f.run('schedule-preview','--when','every 3 minutes for 3 times','--goal',goal,'--path',path,'--grace-minutes',minutes);
  await assert.rejects(()=>cli('4'),/不能超过周期/);
  await assert.rejects(()=>cli('0'),/正整数/);
  const draft=await cli('1');
  assert.equal(draft.preview.graceMinutes,1);
  await f.run('schedule-confirm','--id',draft.id,'--revision','1');
  f.advance(4*60_000);
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  assert.equal(f.reopen().schedules()[0].missedOutsideGrace,1);

  f.advance(2*60_000);
  const {due:[queued]}=await f.run('tick');
  f.advance(60_000);
  assert.deepEqual(await f.run('tick','--check'),{due:[],checks:[]});
  assert.deepEqual(f.reopen().goal(queued.id).attempts,[]);

  f.advance(2*60_000);
  const final=await f.run('tick','--check');
  assert.equal(final.checks.length,1);
  assert.equal(final.due[0].slot,2);
  assert.notEqual(final.checks[0].id,queued.id);
});
