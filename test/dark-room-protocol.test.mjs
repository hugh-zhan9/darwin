import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan, validateResult, roomBasis } from '../packages/god-workflow/room/protocol.mjs';
import { defaultMembers, teamHash } from '../packages/god-workflow/room/team.mjs';
const members = defaultMembers().map(m => ({ ...m, model: 'model' }));
function fixture() {
  const d = { id: 'd', stage: 'analyze', planVersion: 0, coordCursor: 0, inputVersion: 0, decisions: [], teamHash: teamHash(members), teamSnapshot: { members }, snapshotId: 'snapshot', repositories: ['/repo'] };
  const a = { basis: roomBasis(d), maxSeq: 2, expectedPlanVersion: 0 }, context = { delivery: d, attempt: a, tasks: [], artifacts: [], messages: [] };
  const plan = commands => ({ protocol: 'room-plan/v1', expectedPlanVersion: 0, basis: a.basis, consumedThroughSeq: 2, commands, summary: '安排' });
  const task = (taskId, dependencies = []) => ({ type: 'put_task', taskId, memberId: 'developer', stage: 'analyze', kind: 'analysis', objective: '分析', dependencies, repoIndex: 0, expectedArtifacts: ['analysis'] });
  return { d, a, context, plan, task, parse: value => validatePlan(JSON.stringify(value), context) };
}
test('strict bounded protocol accepts empty wait and valid DAG but rejects cycles, future-to-current edges and foreign references', () => {
  const f = fixture(); assert.equal(f.parse(f.plan([])).commands.length, 0);
  assert.equal(f.parse(f.plan([f.task('a'), f.task('b', ['a'])])).commands.length, 2);
  for (const commands of [[f.task('a',['a'])], [f.task('a',['b']),f.task('b',['a'])], [f.task('a',['foreign'])], [f.task('a'),f.task('a')]]) assert.throws(() => f.parse(f.plan(commands)));
  assert.throws(() => f.parse(f.plan([f.task('current',['future']),{...f.task('future'),stage:'design',kind:'design'}])));
  f.context.tasks = [{ ...f.task('foreign'), id: 'foreign', deliveryId: 'other', state: 'planned' }];
  assert.throws(() => f.parse(f.plan([f.task('foreign')])));
});
test('task expected artifacts must use attainable document types before dispatch',()=>{
 const f=fixture();for(const kind of ['implementation','alpha.txt','test'])assert.throws(()=>f.parse(f.plan([{...f.task('invalid'),expectedArtifacts:[kind]}])),{code:'invalid_protocol'});
 for(const kind of ['analysis','design','report'])assert.equal(f.parse(f.plan([{...f.task('valid'),expectedArtifacts:[kind]}])).commands[0].expectedArtifacts[0],kind);
});
test('profile, unknown fields, output limits, frozen identity and version/sequence barriers reject entire plans', () => {
  const f = fixture();
  for (const command of [{ ...f.task('a'), memberId: 'coordinator' }, { ...f.task('a'), memberId: 'reviewer' }, { ...f.task('a'), shell: 'write' }, { type: 'request_integration', candidateIds: [] }]) assert.throws(() => f.parse(f.plan([command])));
  assert.throws(() => f.parse({ ...f.plan([]), memberId: 'coordinator' }));
  assert.throws(() => f.parse({ ...f.plan([]), expectedPlanVersion: 1 }), { code: 'invalid_protocol' });
  assert.throws(() => f.parse({ ...f.plan([]), basis: 'old' }), { code: 'stale_action' });
  assert.throws(() => f.parse({ ...f.plan([]), consumedThroughSeq: 3 }));
  f.context.messages = [{ seq: 1, senderKind: 'user' }]; assert.throws(() => f.parse(f.plan([])));
  f.context.messages = []; assert.throws(() => f.parse(f.plan(Array.from({length:33},(_,i)=>f.task('t'+i)))));
  assert.throws(() => validatePlan('x'.repeat(256*1024+1),f.context));
});
test('task count limit, committed task immutability and complete member document ownership remain enforced', () => {
  const f = fixture(); f.context.tasks = Array.from({length:256},(_,i)=>({ ...f.task('t'+i), id:'t'+i, deliveryId:'d', state:'accepted' }));
  assert.throws(() => f.parse(f.plan([f.task('overflow')]))); assert.throws(() => f.parse(f.plan([f.task('t1')])));
  const value = { protocol:'room-result/v1',taskId:'task',basis:f.a.basis,status:'completed',summary:'分析',documents:[{kind:'analysis',summary:'报告',document:'# 完整文档'}],artifactRefs:[],questions:[],blockers:[] };
  const context = {delivery:f.d,attempt:f.a,task:{id:'task'},artifacts:[]};
  assert.equal(validateResult(JSON.stringify(value),context).documents[0].document,'# 完整文档');
  for(const bad of [{...value,taskId:'foreign'},{...value,memberId:'forged'},{...value,artifactRefs:['foreign']},{...value,documents:[{kind:'analysis',summary:'x',document:''}]}])assert.throws(()=>validateResult(JSON.stringify(bad),context));
});
