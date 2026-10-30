import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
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
