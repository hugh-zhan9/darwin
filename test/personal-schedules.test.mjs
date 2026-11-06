import test from 'node:test';
import assert from 'node:assert/strict';
import {workbenchFixture} from './fixtures/workbench.mjs';
import {PersonalSchedules} from '../packages/god-workflow/personal-schedules.mjs';
import {readPersonalSchedule,writePersonalSchedule} from '../src/sources/meegle-schedule.mjs';
async function waitFor(probe){const end=performance.now()+2000;while(!probe()){assert.ok(performance.now()<end,'expected controlled request did not start');await new Promise(r=>setImmediate(r));}}
function fixture(t){
 const f=workbenchFixture(t),source={config:{...f.source}},me=f.source.account;let user=me,writes=0,mode='ok',release;
 const node={basic:{node_key:'dev',name:'研发',status:'doing'},assignees:{owners:[{user_key:me},{user_key:'other'}]},assignee_schedule_list:[{assignee:{user_key:me,name:'本人'},schedule_info:{estimate_start_time:null,estimate_finish_time:null,points:2}},{assignee:{user_key:'other'},schedule_info:{estimate_start_time:1000,estimate_finish_time:2000,points:3}}]};
 const provider={close(){},authenticate:async s=>{if(user!==s.account)throw Object.assign(Error('changed'),{code:'identity_changed'});},detail:async()=>({work_item_attribute:{work_item_mod:'节点流'}}),paged:async()=>[structuredClone(node)],command:async(_s,args,p)=>{writes++;assert.deepEqual(args,['workflow','update-node']);assert.deepEqual(Object.keys(p).sort(),['node_id','project_key','schedules','work_item_id']);assert.deepEqual(p.schedules[0].owners,[me]);assert.equal(p.schedules.length,1);assert.equal(p.schedules[0].points,2);if(mode==='pending')await new Promise(r=>{release=r;});if(mode!=='noapply'){node.assignee_schedule_list[0].schedule_info.estimate_start_time=p.schedules[0].estimate_start_date;node.assignee_schedule_list[0].schedule_info.estimate_finish_time=p.schedules[0].estimate_end_date;}if(mode==='lost'||mode==='noapply')throw Object.assign(Error('timeout'),{code:'timeout'});return {};}};
 provider.readPersonalSchedule=(s,id,type,key)=>readPersonalSchedule(provider,s,id,type,key);provider.writePersonalSchedule=(s,b,d,guard)=>writePersonalSchedule(provider,s,b,d,guard);
 f.w.catalog.selection=async()=>{await provider.authenticate(source.config);return source;};f.w.catalog.provider.close();f.w.catalog.provider=provider;const realInvalidate=f.w.catalog.invalidateDetail.bind(f.w.catalog);f.w.catalog.invalidateDetail=()=>{};const schedules=f.w.personalSchedules;
 const input={selectionId:'s',objectId:'42',nodeId:'dev'};
 return{...f,schedules,provider,node,input,me,realInvalidate,release:()=>release?.(),pending:()=>!!release,writes:()=>writes,setUser:v=>{user=v;},setMode:v=>{mode=v;}};
}
test('only the current node owner can save personal dates, and the payload never targets coworkers',async t=>{
 const f=fixture(t),prepared=await f.schedules.prepare(f.input);const result=await f.schedules.save({...f.input,expectedVersion:prepared.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-1'});
 assert.equal(result.state,'saved');assert.equal(f.writes(),1);assert.equal(result.schedule.start,Date.parse('2026-11-09T00:00:00+08:00'));assert.equal(result.schedule.end,Date.parse('2026-11-10T23:59:59.999+08:00'));assert.equal(f.node.assignee_schedule_list[1].schedule_info.estimate_start_time,1000);
 const again=await f.schedules.save({...f.input,expectedVersion:prepared.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-1'});assert.equal(again.id,result.id);assert.equal(f.writes(),1);
});
test('unknown writes retain ownership and inspection proves the original result without retrying',async t=>{
 const f=fixture(t),prepared=await f.schedules.prepare(f.input);f.setMode('lost');const body={...f.input,expectedVersion:prepared.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-unknown'};
 const result=await f.schedules.save(body);assert.equal(result.state,'unknown');assert.equal(f.writes(),1);await assert.rejects(f.schedules.save({...body,requestKey:'another-schedule'}),{code:'resource_busy'});
 const observed=await f.schedules.inspect(result.id,'s');assert.equal(observed.state,'saved');assert.equal(f.writes(),1);
});
test('stale values, invalid dates, another subject and forged assignee are rejected before writing',async t=>{
 const f=fixture(t),p=await f.schedules.prepare(f.input),body={...f.input,expectedVersion:p.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-boundary'};
 await assert.rejects(f.schedules.save({...body,personId:'other'}),{code:'invalid_request'});await assert.rejects(f.schedules.save({...body,startDate:'2026-02-30'}),{code:'invalid_dates'});await assert.rejects(f.schedules.save({...body,endDate:'2026-11-08'}),{code:'invalid_dates'});
 f.node.assignee_schedule_list[0].schedule_info.estimate_start_time=1000;await assert.rejects(f.schedules.save(body),{code:'stale_action'});f.setUser('other');await assert.rejects(f.schedules.save(body),{code:'identity_changed'});assert.equal(f.writes(),0);
});

test('a removed owner or a last-moment change fails before the writer and releases its reservation',async t=>{
 const f=fixture(t),p=await f.schedules.prepare(f.input),body={...f.input,expectedVersion:p.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-last-check'};
 const read=f.provider.readPersonalSchedule;let count=0;f.provider.readPersonalSchedule=async(...args)=>{const value=await read(...args);if(++count===1)f.node.assignee_schedule_list[0].schedule_info.estimate_finish_time=9000;return value;};
 const result=await f.schedules.save(body);assert.equal(result.state,'failed');assert.equal(f.writes(),0);assert.equal(f.w.db.ownership.get(f.schedules.key(f.source,'42','dev')).active,0);
 f.node.assignees.owners=[{user_key:'other'}];await assert.rejects(f.schedules.prepare(f.input),{code:'not_schedule_owner'});
});
test('same-request concurrency makes at most one write, and unknown survives reconstruction without replay',async t=>{
 const f=fixture(t),p=await f.schedules.prepare(f.input),body={...f.input,expectedVersion:p.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-concurrent'};
 await Promise.all([f.schedules.save(body),f.schedules.save(body)]);assert.equal(f.writes(),1);
 const g=fixture(t),q=await g.schedules.prepare(g.input);g.setMode('noapply');const result=await g.schedules.save({...g.input,expectedVersion:q.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'unknown-durable'});assert.equal(result.state,'unknown');
 const rebuilt=new PersonalSchedules(g.w),observed=await rebuilt.inspect(result.id,'s');assert.equal(observed.state,'unknown');assert.equal(g.writes(),1);
});
test('a write that changes another person cannot be reported as saved, and cross-subject inspection is denied',async t=>{
 const f=fixture(t),p=await f.schedules.prepare(f.input),original=f.provider.command;f.provider.command=async(...args)=>{const value=await original(...args);f.node.assignee_schedule_list[1].schedule_info.estimate_finish_time=9999;return value;};
 const result=await f.schedules.save({...f.input,expectedVersion:p.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-other-changed'});assert.equal(result.state,'unknown');f.setUser('other');await assert.rejects(f.schedules.inspect(result.id,'s'),{code:'identity_changed'});
});

test('inspection cannot release a schedule whose original writer is still running',async t=>{
 const f=fixture(t),p=await f.schedules.prepare(f.input);f.setMode('pending');const desired={startDate:'2026-11-09',endDate:'2026-11-10'},saving=f.schedules.save({...f.input,expectedVersion:p.version,...desired,requestKey:'schedule-inflight'});
 await waitFor(()=>f.pending());
 try{
  // Another client has converged the dates while the first request is still running.
  f.node.assignee_schedule_list[0].schedule_info.estimate_start_time=Date.parse('2026-11-09T00:00:00+08:00');f.node.assignee_schedule_list[0].schedule_info.estimate_finish_time=Date.parse('2026-11-10T23:59:59.999+08:00');
  const op=f.w.db.all('operation').find(r=>r.kind==='personal_schedule'),observed=await f.schedules.inspect(op.id,'s');assert.equal(observed.state,'sending');assert.equal(f.w.db.ownership.get(op.key).active,1);
  const latest=await f.schedules.prepare(f.input);await assert.rejects(f.schedules.save({...f.input,expectedVersion:latest.version,startDate:'2026-11-11',endDate:'2026-11-12',requestKey:'schedule-new-after-inspect'}),{code:'resource_busy'});
 }finally{f.release();await saving;}
 assert.equal(f.writes(),1);
});
test('a detail read begun during the platform write cannot repopulate old dates after success',async t=>{
 const f=fixture(t),p=await f.schedules.prepare(f.input);f.w.catalog.invalidateDetail=f.realInvalidate;f.provider.read=async()=>f.fact();f.provider.requirementLink=async()=>null;let releaseContext;
 f.provider.requirementContext=async()=>{const captured={documents:[],descriptions:[],schedules:[{key:'person:dev:'+f.me,name:'研发',start:f.node.assignee_schedule_list[0].schedule_info.estimate_start_time,end:null,people:[]}]};await new Promise(r=>{releaseContext=r;});return captured;};
 f.setMode('pending');const saving=f.schedules.save({...f.input,expectedVersion:p.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-cache-race'});await waitFor(()=>f.pending());const stale=f.w.catalog.preview('s','42',true);await waitFor(()=>!!releaseContext);
 f.release();await saving;releaseContext();await assert.rejects(stale,{code:'stale_detail'});
});

test('saving the existing exact dates verifies the goal without dispatching a platform write',async t=>{
 const f=fixture(t);f.node.assignee_schedule_list[0].schedule_info.estimate_start_time=Date.parse('2026-11-09T00:00:00+08:00');f.node.assignee_schedule_list[0].schedule_info.estimate_finish_time=Date.parse('2026-11-10T23:59:59.999+08:00');
 const p=await f.schedules.prepare(f.input),r=await f.schedules.save({...f.input,expectedVersion:p.version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'schedule-no-change'});assert.equal(r.state,'saved');assert.equal(f.writes(),0);
});
