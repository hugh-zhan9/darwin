import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { ExecutionOwnership, installationKeys } from '../packages/god-core/ownership.mjs';
import { projectQuery } from '../src/readonly.mjs';

function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'god-runs-')), config = { projects: { demo: dir }, ownerOpenId: 'owner', retentionDays: 7, ...extra };
  const store = new Store(dir, config), sent = [];
  let now = 1000;
  const messenger = { send: async (...args) => sent.push(args), sendFile: async (...args) => sent.push(args), card: async (...args) => sent.push(args) };
  const runs = new Runs({ store, config, messenger, now: () => now, log() {} });
  store.bind('dm', 'session');
  const row = runs.create({ source: 'chat', target: 'dm', project: 'demo', sessionId: 'session', backend: 'codex' });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, config, store, sent, messenger, runs, row, advance: ms => { now += ms; } };
}
test('delivery failure survives reconstruction; explicit resend sends saved output without running an agent', async t => {
  const f = fixture(t), item = f.runs.add(f.row.id, 'text', '完整结果');
  f.messenger.send = async () => { throw new Error('timeout'); };
  await assert.rejects(f.runs.send(item));
  assert.equal(f.store.delivery(item.id).state, 'unknown');
  f.runs.finish(f.row.id, 'completed');
  const restored = new Runs({ store: f.store, config: f.config, messenger: { send: async (target, text) => f.sent.push([target, text]) }, now: () => 2000, log() {} });
  restored.recover();
  assert.deepEqual(f.sent, []);
  await restored.resend(f.row.id);
  assert.deepEqual(f.sent, [[f.store.target('dm'), '完整结果']]);
  f.store.detach('dm');
  await assert.rejects(restored.resend(f.row.id), /绑定/);
});
test('retention removes text/card payloads and snapshots and blocks late queries and resend', async t => {
  const f = fixture(t), file = f.runs.cache.put({ name: 'a.txt', bytes: Buffer.from('private') }, 'dm', f.row.id);
  f.runs.add(f.row.id, 'text', 'private text'); f.runs.add(f.row.id, 'card', { private: 'card' });
  f.runs.add(f.row.id, 'file', { fileId: file.id }); f.runs.finish(f.row.id, 'completed');
  f.advance(7 * 86400000 + 1);
  assert.match(f.runs.describe(f.row.id), /过期/);
  assert.ok(f.store.deliveries(f.row.id).every(item => !Object.hasOwn(item, 'payload')));
  assert.equal(f.store.cachedFiles().length, 0);
  await assert.rejects(f.runs.resend(f.row.id), /过期/);
});
test('cache enforces target, capacity, tamper checks and readonly project isolation', t => {
  const f = fixture(t, { cacheMaxBytes: 8 }), file = f.runs.cache.put({ name: 'a.txt', bytes: Buffer.from('private') }, 'dm');
  assert.throws(() => f.runs.cache.read(file.id, 'other'), /不属于/);
  assert.throws(() => f.runs.cache.put({ name: 'b', bytes: Buffer.from('xx') }, 'dm'), /容量/);
  const path = join(f.runs.cache.root, file.id);
  assert.throws(() => projectQuery(f.dir, { operation: 'read', path: `.god-cache/${file.id}` }));
  assert.ok(!JSON.stringify(projectQuery(f.dir, { operation: 'list' })).includes(file.id));
  writeFileSync(path, 'changed'); assert.throws(() => f.runs.cache.read(file.id, 'dm'), /变化/);
  rmSync(path); symlinkSync(join(f.dir, 'gateway.sqlite'), path);
  assert.throws(() => f.runs.cache.read(file.id, 'dm'));
  assert.throws(() => new Runs({ store: f.store, config: { ...f.config, projects: { bad: f.runs.cache.root } }, messenger: f.messenger }), /项目目录/);
});
test('shared capacity bounds execution and queue; sources alternate and cancellation never starts work', async t => {
  const f = fixture(t, { maxConcurrentRuns: 1, maxConcurrentPerAgent: 1, maxQueuedRuns: 2 }), order = [];
  const create = (source, backend = 'codex') => f.runs.create({ source, target: 'dm', project: 'demo', backend });
  const first = create('chat'), nextChat = create('chat'), task = create('task');
  await f.runs.schedule(first, async () => { order.push('first'); }).done;
  const chatJob = f.runs.schedule(nextChat, async () => { order.push('chat'); });
  const taskJob = f.runs.schedule(task, async () => { order.push('task'); });
  assert.equal(chatJob.queued, true); assert.equal(taskJob.queued, true);
  assert.throws(() => f.runs.schedule(create('task'), async () => {}), /队列已满/);
  f.runs.finish(first.id, 'completed'); await taskJob.done;
  assert.deepEqual(order, ['first', 'task']);
  f.runs.finish(task.id, 'unknown'); assert.equal(f.runs.queue.length, 1);
  const cancelled = assert.rejects(chatJob.done, /取消/); f.runs.cancel(nextChat.id); await cancelled;
  assert.deepEqual(order, ['first', 'task']);
});
for (const admission of ['schedule', 'queued launch']) test(`live installation cancels ordinary work before ${admission}`, async t => {
  const f = fixture(t, { maxConcurrentRuns: 1 }), peer = new Store(f.dir, f.config);
  t.after(() => peer.close());
  const ownership = new ExecutionOwnership(peer), key = installationKeys([join(f.dir, 'instance')])[0];
  const claim = () => ownership.claim(key, 'tool-installation', 'formal-operation');
  f.runs.setInstallationMaintenance(() => new ExecutionOwnership(f.store).installations().length > 0);
  const create = () => f.runs.create({ source:'chat', project:'demo', backend:'codex' });
  const row = create(), unexpected = () => assert.fail('work ran during installation');
  let lease;
  if (admission === 'schedule') {
    lease = claim();
    assert.throws(() => f.runs.schedule(row, unexpected), { status:'cancelled', submitted:false });
  } else {
    const occupying = create();
    await f.runs.schedule(occupying, async () => {}).done;
    const job = f.runs.schedule(row, unexpected);
    assert.equal(job.queued, true);
    const rejected = assert.rejects(job.done, { status:'cancelled', submitted:false });
    const launch = f.runs.launch.bind(f.runs);
    f.runs.launch = queued => { lease = claim(); return launch(queued); };
    f.runs.finish(occupying.id, 'completed');
    f.runs.launch = launch;
    await rejected;
  }
  const cancelled = peer.runRecord(row.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.ok(Number.isFinite(cancelled.endedAt));
  assert.equal(cancelled.executionStartedAt, undefined);
  assert.equal(f.runs.queue.length, 0);
  assert.equal(f.runs.slots.has(row.id), false);
  ownership.release(key, 'tool-installation', 'formal-operation', lease.generation);
  const next = create();
  assert.equal(await f.runs.schedule(next, async () => 'ran').done, 'ran');
  f.runs.finish(next.id, 'completed');
});

test('execution admission timestamp excludes queued wait and queued cancellation preserves missing start', async t => {
  const f=fixture(t,{maxConcurrentRuns:1,maxConcurrentPerAgent:1});
  const create=()=>f.runs.create({source:'chat',project:'demo',backend:'codex',access:'inspect'});
  const first=create(),second=create(),cancelled=create();
  await f.runs.schedule(first,async()=>{}).done;
  f.advance(100);const pending=f.runs.schedule(second,async()=>{}),cancelJob=f.runs.schedule(cancelled,async()=>{});
  assert.equal(pending.queued,true);assert.equal(f.store.runRecord(second.id).executionStartedAt,undefined);
  const rejected=assert.rejects(cancelJob.done,/取消/);f.runs.cancel(cancelled.id);await rejected;
  assert.equal(f.store.runRecord(cancelled.id).executionStartedAt,undefined);
  f.advance(100);f.store.updateRun(first.id,{executionEnded:true});f.runs.finish(first.id,'completed');await pending.done;f.advance(100);f.store.updateRun(second.id,{executionEnded:true});f.runs.finish(second.id,'completed');
  f.advance(100);f.runs.finish(first.id,'completed');
  const a=f.store.runRecord(first.id),b=f.store.runRecord(second.id);
  assert.equal(a.startedAt,first.startedAt);assert.equal(b.startedAt,second.startedAt);
  assert.ok(b.startedAt<a.endedAt,'queue lifecycle overlaps even though execution is serial');
  assert.equal(a.executionStartedAt,1000);assert.equal(b.executionStartedAt,1200);assert.equal(a.executionEndedAt,1200);assert.equal(b.executionEndedAt,1300);
  assert.equal(a.endedAt,1400,'old finish lifecycle timestamp keeps its existing behavior');assert.ok(a.executionEndedAt<=b.executionStartedAt);
  const uncertain=create();await f.runs.schedule(uncertain,async()=>{}).done;f.advance(100);f.runs.finish(uncertain.id,'unknown');assert.equal(f.store.runRecord(uncertain.id).executionEndedAt,undefined);
  f.advance(100);f.store.updateRun(uncertain.id,{executionEnded:true});f.runs.finish(uncertain.id,'completed');assert.equal(f.store.runRecord(uncertain.id).executionEndedAt,1600);
  f.store.updateRun(f.row.id,{executionEnded:true});f.runs.finish(f.row.id,'completed');assert.equal(f.store.runRecord(f.row.id).executionEndedAt,undefined,'historical unadmitted record has no inferred interval');
  f.store.updateRun(f.row.id,{executionStartedAt:null,executionEndedAt:null});f.runs.finish(f.row.id,'completed');assert.equal(f.store.runRecord(f.row.id).executionEndedAt,null,'historical null does not become execution evidence');
});

test('per-agent limits share global capacity, revalidate queued routes and preserve unknown after restart', async t => {
  const f = fixture(t, { maxConcurrentRuns: 2, maxConcurrentPerAgent: 1 });
  const a = f.runs.create({ backend: 'codex' }), b = f.runs.create({ backend: 'pi' }), c = f.runs.create({ backend: 'codex' });
  await f.runs.schedule(a, async () => {}).done;
  await f.runs.schedule(b, async () => {}).done;
  let ran = false;
  const waiting = f.runs.schedule(c, async () => { ran = true; }, () => false);
  const rejected = assert.rejects(waiting.done, /已变化/);
  f.runs.finish(a.id, 'completed'); await rejected; assert.equal(ran, false);
  const restored = new Runs({ store: f.store, config: f.config, messenger: f.messenger, now: () => 3000, log() {} });
  restored.recover(); assert.equal(restored.slots.has(b.id), true); assert.equal(f.store.runRecord(b.id).state, 'unknown');
});

test('reopening SQLite preserves unknown delivery and immutable files, including partial snapshot failures', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-run-reopen-')); const config = { projects: { demo: dir }, ownerOpenId: 'owner' };
  let store = new Store(dir, config);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let runs = new Runs({ store, config, messenger: {}, log() {} });
  store.bind('dm', 'session');
  const row = runs.create({ source: 'chat', target: 'dm', sessionId: 'session', project: 'demo', backend: 'codex' });
  const cached = runs.cache.put({ name: 'report.txt', bytes: Buffer.from('original') }, 'dm', row.id);
  const file = runs.add(row.id, 'file', { fileId: cached.id }, 'report.txt');
  store.saveDelivery({ ...file, state: 'sending' }); runs.fileFailure(row.id, 'invalid.txt'); runs.finish(row.id, 'completed');
  store.close(); store = new Store(dir, config);
  const sent = []; runs = new Runs({ store, config, messenger: { sendFile: async (target, file) => sent.push([target, file.bytes.toString()]) }, log() {} });
  runs.recover(); assert.equal(store.delivery(file.id).state, 'unknown'); assert.deepEqual(sent, []);
  assert.match(await runs.resend(row.id), /补发 1 项，失败或未确认 1 项/);
  assert.deepEqual(sent, [[store.target('dm'), 'original']]);
});

test('input snapshots remain available while queued/running and expire only after completion or cancellation', t => {
  const f = fixture(t);
  const file = f.runs.cache.put({ name: 'input.csv', bytes: Buffer.from('a,b') }, 'dm');
  f.runs.cache.associate([file.id], f.row.id); f.store.updateRun(f.row.id, { state: 'queued' });
  f.advance(8 * 86400000); f.runs.prune();
  assert.equal(f.runs.cache.read(file.id, 'dm').bytes.toString(), 'a,b');
  f.runs.finish(f.row.id, 'cancelled'); f.advance(6 * 86400000); f.runs.prune();
  assert.equal(f.store.cachedFiles().length, 1);
  f.advance(86400000 + 1); f.runs.prune(); assert.equal(f.store.cachedFiles().length, 0);
});
test('cache registration failure removes bytes; reopening reclaims crash orphans only inside the private cache', async t => {
  const { readdirSync, existsSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const f = fixture(t), save = f.store.saveCachedFile;
  f.store.saveCachedFile = () => { throw new Error('database failed'); };
  assert.throws(() => f.runs.cache.put({ name: 'a', bytes: Buffer.from('secret') }, 'dm'), /database failed/);
  assert.equal(readdirSync(f.runs.cache.root).length, 0); f.store.saveCachedFile = save;
  // Exit precisely between file fsync and SQLite registration, then construct a fresh cache.
  const script = `import { Store } from './src/store.mjs'; import { Runs } from './src/runs.mjs';
    const dir = process.argv[1], config = { projects: { demo: dir }, ownerOpenId: 'owner' }, store = new Store(dir, config);
    const runs = new Runs({ store, config }); store.saveCachedFile = () => process.exit(42);
    runs.cache.put({ name: 'orphan', bytes: Buffer.from('private orphan') }, 'dm');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.dir], { encoding: 'utf8' });
  assert.equal(child.status, 42, child.stderr); assert.equal(readdirSync(f.runs.cache.root).length, 1);
  writeFileSync(join(f.dir, 'project.txt'), 'keep'); writeFileSync(join(f.runs.cache.root, 'unrecognized'), 'keep');
  new Runs({ store: f.store, config: f.config, messenger: f.messenger });
  assert.deepEqual(readdirSync(f.runs.cache.root), ['unrecognized']); assert.ok(existsSync(join(f.dir, 'project.txt')));
});

test('repeated output never retries a successful or uncertain delivery; explicit resend remains available', async t => {
  const f = fixture(t), item = f.runs.add(f.row.id, 'text', 'result'); let attempts = 0;
  f.messenger.send = async () => { attempts++; throw new Error('uncertain'); };
  await assert.rejects(f.runs.send(item)); await f.runs.send(f.runs.add(f.row.id, 'text', 'result'));
  assert.equal(attempts, 1); assert.equal(f.store.delivery(item.id).state, 'unknown');
  f.runs.finish(f.row.id, 'completed'); f.messenger.send = async () => { attempts++; };
  await f.runs.resend(f.row.id); await f.runs.send(item);
  assert.equal(attempts, 2); assert.equal(f.store.delivery(item.id).state, 'delivered');
});

test('workitem and collaboration project tickets share persistent ordering across overlapping paths',t=>{
 const f=fixture(t);f.runs.finish(f.row.id,'completed');f.config.projects={demo:f.dir,alias:f.dir,child:join(f.dir,'sub'),other:'/tmp/else'};
 const w=f.store.saveWorkItem({id:'w',project:'demo',projectTicket:f.store.collaborationTicket()});
 f.store.createCollaboration({id:'c',project:'alias',projectTicket:f.store.collaborationTicket(),state:'waiting_project'});
 assert.equal(f.runs.projectOwner('child').ownerKind,'workitem');assert.equal(f.runs.projectOwner('child').ownerId,w.id);
 for(const source of ['chat','task','collaboration'])assert.equal(f.runs.projectAllowed({source,collaborationId:'c',project:'alias'}),false);
 assert.equal(f.runs.projectAllowed({source:'workitem',workItemId:'w',project:'demo'}),true);
 assert.equal(f.runs.projectAllowed({source:'chat',project:'other'}),true);
 const unknown=f.runs.create({source:'chat',external:true,project:'child',backend:'codex',state:'unknown'});
 assert.equal(f.runs.projectAllowed({source:'workitem',workItemId:'w',project:'demo'}),false);
 f.store.updateRun(unknown.id,{executionEnded:true});assert.equal(f.runs.projectAllowed({source:'workitem',workItemId:'w',project:'demo'}),true);
 f.store.saveWorkItem({...w,projectTicket:null},w.revision);assert.equal(f.runs.projectOwner('demo').ownerKind,'collaboration');
});

test('independent workspaces share default capacity even on the same backend and project',async t=>{
 const f=fixture(t),a=f.runs.create({source:'chat',project:'demo',backend:'codex',sessionId:'a',cwd:join(f.dir,'one')}),b=f.runs.create({source:'chat',project:'demo',backend:'codex',sessionId:'b',cwd:join(f.dir,'two')});let started=[];
 const first=f.runs.schedule(a,async()=>started.push('a')),second=f.runs.schedule(b,async()=>started.push('b'));assert.equal(second.queued,false);await Promise.all([first.done,second.done]);assert.deepEqual(started,['a','b']);
});
test('workflow worktree ticket leaves original project available while protecting all owned workspaces',t=>{
 const f=fixture(t),worktree=join(f.dir,'isolated'),other=join(f.dir,'isolated-two');
 f.store.saveWork('wb_deliveries',{id:'d',project:'demo',projectTicket:1,workspaces:[{path:worktree},{path:other}]});
 assert.equal(f.runs.projectAllowed({source:'chat',project:'demo',cwd:join(f.dir,'original')}),true);
 for(const cwd of [worktree,other,join(worktree,'sub'),f.dir])assert.equal(f.runs.projectAllowed({source:'chat',project:'demo',cwd}),false);
});
test('same workspace writes and same native session wait despite spare capacity',async t=>{
 const f=fixture(t,{maxConcurrentRuns:4,maxConcurrentPerAgent:4});
 const a=f.runs.create({source:'chat',project:'demo',backend:'codex',sessionId:'a',cwd:join(f.dir,'one')});await f.runs.schedule(a,async()=>{}).done;
 const overlap=f.runs.create({source:'chat',project:'demo',backend:'claude',sessionId:'b',cwd:join(f.dir,'one/sub')});assert.equal(f.runs.capacity(overlap),false);
 const sameSession=f.runs.create({source:'chat',project:'demo',backend:'codex',sessionId:'a',cwd:join(f.dir,'two'),access:'read'});assert.equal(f.runs.capacity(sameSession),false);
 f.runs.finish(a.id,'unknown');assert.equal(f.runs.capacity(overlap),false);
 f.store.updateRun(a.id,{executionEnded:true});f.runs.finish(a.id,'completed');assert.equal(f.runs.capacity(overlap),true);
});

test('real-path aliases conflict and unresolved runs retain their original recorded workspace',async t=>{
 const {mkdirSync}=await import('node:fs');const f=fixture(t,{maxConcurrentRuns:3});f.runs.finish(f.row.id,'completed');const aDir=join(f.dir,'a'),bDir=join(f.dir,'b'),alias=join(f.dir,'alias');mkdirSync(aDir);mkdirSync(bDir);symlinkSync(aDir,alias);
 const a=f.runs.create({source:'chat',project:'demo',sessionId:'a',backend:'codex',cwd:alias});await f.runs.schedule(a,async()=>{}).done;
 const blocked=f.runs.create({source:'chat',project:'demo',sessionId:'b',backend:'codex',cwd:aDir});assert.equal(f.runs.capacity(blocked),false);f.runs.finish(blocked.id,'cancelled');
 f.runs.finish(a.id,'unknown');const restored=new Runs({store:f.store,config:f.config,messenger:f.messenger,log(){}});assert.equal(restored.capacity({source:'chat',project:'demo',backend:'codex',cwd:bDir}),true);assert.equal(restored.capacity({source:'chat',project:'demo',backend:'codex',cwd:aDir}),false);
});

test('legacy evolution ticket protects its actual worktree between runs rather than the source project',t=>{
 const f=fixture(t),original=join(f.dir,'original'),isolated=join(f.dir,'evolution');f.config.projects.demo=original;
 f.store.saveEvolution({id:'e',project:'demo',workspace:isolated,state:'executing'});
 f.store.createCollaboration({id:'c',project:'demo',evolutionId:'e',projectTicket:1,state:'executing'});
 assert.equal(f.runs.projectAllowed({source:'chat',project:'demo',cwd:original}),true);
 assert.equal(f.runs.projectAllowed({source:'chat',project:'demo',cwd:isolated}),false);
});

test('room same owner serializes overlapping writes including delivery-derived mode while independent roots run',t=>{
 const f=fixture(t,{maxConcurrentRuns:4,maxConcurrentPerAgent:4});f.store.saveWork('wb_deliveries',{id:'room-owner',executionMode:'room/v1',active:true});
 const first=f.runs.create({source:'workflow',workflowId:'room-owner',project:'demo',backend:'codex',access:'write',workspacePaths:[join(f.dir,'member-one')],state:'running'});f.runs.slots.add(first.id);
 const row={source:'workflow',workflowId:'room-owner',project:'demo',backend:'codex',access:'write'};
 assert.equal(f.runs.projectAllowed({...row,workspacePaths:[join(f.dir,'member-one')]}),false);assert.equal(f.runs.projectAllowed({...row,workspacePaths:[join(f.dir,'member-one','child')]}),false);assert.equal(f.runs.projectAllowed({...row,workspacePaths:[join(f.dir,'member-two')]}),true);
 f.store.updateRun(first.id,{state:'unknown'});assert.equal(f.runs.projectAllowed({...row,workspacePaths:[join(f.dir,'member-one')]}),false);
 f.store.updateRun(first.id,{executionEnded:true});f.store.saveWork('wb_deliveries',{id:'legacy-owner',active:true});const legacy=f.runs.create({...row,workflowId:'legacy-owner',workspacePaths:[join(f.dir,'member-one')],state:'running'});f.runs.slots.add(legacy.id);assert.equal(f.runs.projectAllowed({...row,workflowId:'legacy-owner',workspacePaths:[join(f.dir,'member-one')]}),true);
});
