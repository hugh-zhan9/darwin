import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { RoomPreparation } from '../packages/god-workflow/room/prepare.mjs';
import { RoomStart } from '../packages/god-workflow/room/start.mjs';
import { defaultMembers } from '../packages/god-workflow/room/team.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

const code = expected => error => error.code === expected;
function fixture(t) {
  const f = workbenchFixture(t), prep = new RoomPreparation(f.w), start = new RoomStart(prep);
  for (const agent of f.agents) { agent.configuredModel = async (_cwd, requested) => requested ?? 'fixture-model-v1'; agent.resolveModel = async (_id, model) => model; }
  const request = { projectId: 'p', objectId: '42', type: 'story', templateId: 'default', templateRevision: 0 };
  return { ...f, prep, start, request, input: async (requestKey = 'start-room-key') => ({ ...request, requestKey, prepareHash: (await prep.prepare(request)).prepareHash }) };
}

test('room schema initializes repeatedly, with source/message uniqueness and query indexes', t => {
  const f = fixture(t), second = new Store(f.config.stateDir, f.config); second.close();
  const db = f.store.db;
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key='room_schema'").get().value, '2');
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'wb_room_%'").all().map(r => r.name);
  for (const name of ['wb_room_templates', 'wb_room_tasks', 'wb_room_messages', 'wb_room_integrations', 'wb_room_source', 'wb_room_task_state', 'wb_room_member_state', 'wb_room_message_seq', 'wb_room_message_request']) assert.ok(names.includes(name), name);
  f.w.db.save('room', { id: 'a', sourceKey: 'one' });
  assert.throws(() => f.w.db.save('room', { id: 'b', sourceKey: 'one' }), /UNIQUE/);
  f.w.db.save('delivery', { id: 'd', active: false });
  f.w.db.save('roomMessage', { id: 'm1', deliveryId: 'd', seq: 1, requestKey: 'one' });
  assert.throws(() => f.w.db.save('roomMessage', { id: 'm2', deliveryId: 'd', seq: 1, requestKey: 'two' }), /UNIQUE/);
  assert.throws(() => f.w.db.save('roomMessage', { id: 'm3', deliveryId: 'd', seq: 2, requestKey: 'one' }), /UNIQUE/);
});

test('schema failure rolls back all room DDL and metadata without changing previous database bytes', t => {
  const f = fixture(t), db = f.store.db;
  for (const table of ['wb_room_templates', 'wb_rooms', 'wb_room_tasks', 'wb_room_messages', 'wb_room_integrations']) db.exec(`DROP TABLE ${table}`);
  db.prepare("DELETE FROM metadata WHERE key='room_schema'").run();
  db.exec("CREATE TRIGGER fail_room_schema BEFORE INSERT ON metadata WHEN NEW.key='room_schema' BEGIN SELECT RAISE(ABORT,'room schema failure'); END");
  const file = join(f.config.stateDir, 'gateway.sqlite'), digest = () => createHash('sha256').update(readFileSync(file)).digest('hex'), before = digest();
  assert.throws(() => new Store(f.config.stateDir, f.config), /room schema failure/);
  assert.equal(digest(), before);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='wb_rooms'").get(), undefined);
});

test('double click and two independent requests produce a single frozen team/owner without native sessions', async t => {
  const f = fixture(t), input = await f.input();
  const [a, b] = await Promise.all([f.start.start(input), f.start.start(input)]);
  assert.equal(a.deliveryId, b.deliveryId); assert.equal(a.duplicate, false); assert.equal(b.duplicate, true);
  const c = await f.start.start(await f.input('another-start-key'));
  assert.equal(c.deliveryId, a.deliveryId); assert.equal(c.created, false);
  assert.equal(f.w.db.all('room').length, 1); assert.equal(f.w.db.all('delivery').length, 1);
  const d = f.w.db.get('delivery', a.deliveryId), room = f.w.db.get('room', a.roomId);
  assert.equal(room.activeDeliveryId, d.id); assert.equal(d.executionMode, 'room/v1'); assert.equal(d.teamSnapshot.members.length, 3);
  assert.equal(f.w.db.ownership.get(d.sourceKey).owner_id, d.id);
  assert.equal(f.store.canExecuteRecord(d), true); assert.equal(f.calls.length, 0);
  await assert.rejects(f.start.start({ ...input, members: defaultMembers('claude') }), code('idempotency_conflict'));
});

test('frozen members survive template/default changes and generic writes or paused edits remain rejected', async t => {
  const f = fixture(t), input = await f.input(), result = await f.start.start(input), d = f.w.db.get('delivery', result.deliveryId);
  f.prep.templates.save({ requestKey: 'change-used-template', id: 'default', expectedRevision: 0, name: 'new', members: defaultMembers('claude') });
  for (const agent of f.agents) agent.configuredModel = async () => 'fixture-model-v2';
  assert.deepEqual(f.w.db.get('delivery', result.deliveryId).teamSnapshot, d.teamSnapshot);
  assert.deepEqual(await f.start.start(input), { ...result, duplicate: true });
  for (const patch of [{ teamSnapshot: { members: defaultMembers('claude') } }, { executionMode: undefined, teamHash: 'replacement' }]) {
    assert.throws(() => f.w.db.update('delivery', d.id, d.revision, patch), code('team_frozen'));
  }
  assert.deepEqual(f.w.db.get('delivery', result.deliveryId).teamSnapshot, d.teamSnapshot);
});

test('default/model and template changes since preparation reject before ownership is claimed', async t => {
  const f = fixture(t), input = await f.input();
  for (const agent of f.agents) agent.configuredModel = async () => 'different-model';
  await assert.rejects(f.start.start(input), code('stale_action'));
  const next = await f.input('next-start-key');
  f.prep.templates.save({ requestKey: 'edit-template-now', id: 'default', expectedRevision: 0, name: 'new', members: defaultMembers() });
  await assert.rejects(f.start.start(next), code('stale_action'));
  assert.equal(f.w.db.all('room').length, 0); assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM wb_ownership').get().n, 0);
});

test('failure after delivery insert rolls back owner, room, delivery, operation and minReader', async t => {
  const f = fixture(t), input = await f.input();
  f.store.db.exec("CREATE TRIGGER room_insert_failure BEFORE INSERT ON wb_rooms BEGIN SELECT RAISE(ABORT,'injected room failure'); END");
  await assert.rejects(f.start.start(input), /injected room failure/);
  for (const table of ['wb_rooms', 'wb_deliveries', 'wb_operations', 'wb_ownership']) assert.equal(f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  assert.equal(f.store.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get(), undefined);
  f.store.db.exec('DROP TRIGGER room_insert_failure');
  assert.equal((await f.start.start(input)).created, true);
});

test('WorkItems owner and pre-ownership unknown attempt both prevent partial room creation; room owner blocks WorkItems', async t => {
  const f = fixture(t), p = await f.prep.resolve(f.request), input = await f.input();
  const owner = f.w.db.ownership.claim(p.sourceKey, 'workitem', 'existing-attempt');
  await assert.rejects(f.start.start(input), code('resource_busy'));
  assert.equal(f.w.db.all('room').length, 0);
  f.w.db.ownership.release(p.sourceKey, 'workitem', 'existing-attempt', owner.generation);
  f.store.saveWorkItem({ id: 'item', sourceId: p.sourceId, objectId: '42', type: 'story' });
  f.store.saveWorkAttempt({ id: 'legacy-attempt', sourceId: p.sourceId, itemId: 'item', active: true, state: 'unknown' });
  await assert.rejects(f.start.start(input), code('resource_busy'));
  f.store.saveWorkAttempt({ ...f.store.workAttempt('legacy-attempt'), active: false, state: 'completed' }, 0);
  const result = await f.start.start(input);
  assert.throws(() => f.w.db.ownership.claim(p.sourceKey, 'workitem', 'new-attempt'), code('resource_busy'));
  assert.equal(f.w.db.get('room', result.roomId).activeDeliveryId, result.deliveryId);
});

test('source identity change during async capability checks rejects without a partial team', async t => {
  const f = fixture(t), input = await f.input(); let changed = false;
  f.agents[0].configuredModel = async () => {
    if (!changed) { changed = true; const s = f.store.sourceBinding('meegle'); f.store.saveSource({ ...s, authGeneration: s.authGeneration + 1 }, s.revision); }
    return 'fixture-model-v1';
  };
  await assert.rejects(f.start.start(input), code('identity_changed'));
  assert.equal(f.w.db.all('delivery').length, 0);
});

test('an existing legacy delivery is returned unchanged, never converted into room execution', async t => {
  const f = fixture(t), p = await f.prep.resolve(f.request);
  f.w.db.save('delivery', { id: 'legacy', active: true, sourceKey: p.sourceKey });
  const before = f.w.db.get('delivery', 'legacy');
  assert.deepEqual(await f.start.start(await f.input()), { roomId: null, deliveryId: 'legacy', created: false, duplicate: false });
  assert.deepEqual(f.w.db.get('delivery', 'legacy'), before); assert.equal(f.w.db.all('room').length, 0);
});

test('same source across accounts reuses one room across completed deliveries; broken pointer stays blocked', async t => {
  const f = fixture(t), first = await f.start.start(await f.input());
  // Controlled persisted fixture of a completed room; no production bypass for updates.
  f.store.db.prepare("UPDATE wb_deliveries SET data=json_set(data,'$.active',json('false'),'$.state','completed') WHERE id=?").run(first.deliveryId);
  const source = f.store.sourceBinding('meegle'); f.store.saveSource({ ...source, id: 'other-binding', config: { ...source.config, id: 'other-binding', account: 'other-account' } });
  f.request.sourceId = 'other-binding';
  f.provider.authenticate = async () => ({ host: source.config.host, account: 'other-account' });
  const next = await f.start.start(await f.input('second-lifetime'));
  assert.equal(next.roomId, first.roomId); assert.notEqual(next.deliveryId, first.deliveryId);
  assert.equal(f.w.db.all('room').length, 1); assert.equal(f.w.db.all('delivery').length, 2);
  f.store.db.prepare('DELETE FROM wb_deliveries WHERE id=?').run(next.deliveryId);
  await assert.rejects(f.start.start(await f.input('missing-original')), code('resource_busy'));
});

test('operation persistence failure after minReader and frozen data leaves no committed start', async t => {
  const f = fixture(t), input = await f.input();
  f.store.db.exec("CREATE TRIGGER operation_insert_failure BEFORE INSERT ON wb_operations BEGIN SELECT RAISE(ABORT,'operation failure'); END");
  await assert.rejects(f.start.start(input), /operation failure/);
  for (const table of ['wb_rooms', 'wb_deliveries', 'wb_operations', 'wb_ownership']) assert.equal(f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  assert.equal(f.store.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get(), undefined);
});

test('prepare basis follows adopted source content, ignoring platform-only metadata and raw version changes', async t => {
  const f = fixture(t), input = await f.input(), fact = f.fact();
  f.setFact({ ...fact, version: 99, state: 'different-platform-status', assignee: 'another', schedule: 'later' });
  assert.equal((await f.prep.prepare(f.request)).prepareHash, input.prepareHash);
  assert.equal((await f.start.start(input)).created, true);
});

test('a changed requirement content snapshot invalidates preparation before room creation', async t => {
  const f = fixture(t), input = await f.input();
  f.setFact({ ...f.fact(), body: 'changed requirement' });
  await assert.rejects(f.start.start(input), code('stale_action'));
  assert.equal(f.w.db.all('delivery').length, 0);
});

test('source change exactly after Workflow.prepare cannot authorize an old snapshot under the new identity', async t => {
  const f = fixture(t), original = f.w.prepare.bind(f.w);
  f.w.prepare = async (...args) => {
    const p = await original(...args), source = f.store.sourceBinding(p.sourceId);
    f.store.saveSource({ ...source, authGeneration: source.authGeneration + 1 }, source.revision);
    return p;
  };
  await assert.rejects(f.prep.prepare(f.request), code('identity_changed'));
  assert.equal(f.w.db.all('delivery').length, 0);
});

test('an existing snapshot with another account identity is not relabeled by a newly authenticated source', async t => {
  const f = fixture(t); await f.prep.prepare(f.request);
  const source = f.store.sourceBinding('meegle');
  f.store.saveSource({ ...source, authGeneration: source.authGeneration + 1, config: { ...source.config, account: 'replacement-account' } }, source.revision);
  f.provider.authenticate = async () => ({ host: source.config.host, account: 'replacement-account' });
  await assert.rejects(f.prep.prepare(f.request), code('identity_changed'));
  assert.equal(f.w.db.all('delivery').length, 0);
});

test('commit rechecks source generation after asynchronous preparation before claiming ownership', async t => {
  const f = fixture(t), input = await f.input(), operation = f.w.db.operation.bind(f.w.db);
  f.w.db.operation = (...args) => {
    const source = f.store.sourceBinding('meegle');
    f.store.saveSource({ ...source, authGeneration: source.authGeneration + 1 }, source.revision);
    return operation(...args);
  };
  await assert.rejects(f.start.start(input), code('identity_changed'));
  assert.equal(f.w.db.all('delivery').length, 0); assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM wb_ownership').get().n, 0);
});

test('explicit model choices survive default changes between prepare and start', async t => {
  const f = fixture(t); f.request.members = defaultMembers().map(member => ({ ...member, model: 'chosen-model' }));
  const input = await f.input();
  for (const agent of f.agents) agent.configuredModel = async (_cwd, requested) => requested ?? 'changed-default';
  const result = await f.start.start(input);
  assert.ok(f.w.db.get('delivery', result.deliveryId).teamSnapshot.members.every(m => m.model === 'chosen-model'));
});

test('unresolved model defaults cannot create a partially frozen team', async t => {
  const f = fixture(t); for (const agent of f.agents) agent.configuredModel = async () => null;
  const input = await f.input();
  await assert.rejects(f.start.start(input), code('agent_unavailable'));
  assert.equal(f.w.db.all('delivery').length, 0); assert.equal(f.w.db.all('room').length, 0);
});

test('source identity comparison preserves canonical host and GitHub container equivalence', async t => {
  const f = fixture(t), source = f.store.sourceBinding('meegle');
  f.gateway.workitems.providers.github = f.provider;
  f.store.saveSource({ ...source, config: { ...source.config, provider: 'github', host: 'GITHUB.EXAMPLE', container: 'Org/Repo' } }, source.revision);
  f.provider.authenticate = async () => ({ host: 'github.example', account: source.config.account });
  const input = await f.input(), current = f.store.sourceBinding('meegle');
  f.store.saveSource({ ...current, config: { ...current.config, host: 'github.example', container: 'org/repo' } }, current.revision);
  assert.equal((await f.prep.prepare(f.request)).prepareHash, input.prepareHash);
  assert.equal((await f.start.start(input)).created, true);
});

test('new room delivery preserves modern workflow defaults without release authorization or legacy member scalars', async t => {
  const f = fixture(t), result = await f.start.start(await f.input()), delivery = f.w.db.get('delivery', result.deliveryId);
  assert.equal(delivery.workflowContractVersion, 2);
  assert.equal(delivery.executionProtocol, 'task/v1');
  assert.deepEqual(delivery.autoRelease, { enabled: false, status: 'off' });
  assert.equal(delivery.executionMode, 'room/v1');
  assert.equal(delivery.teamSnapshot.members.length, 3);
  assert.equal('executor' in delivery, false);
  assert.equal('reviewer' in delivery, false);
  assert.equal(f.store.canExecuteRecord(delivery), true);
});

test('unknown room schema versions refuse initialization without changing database fingerprints', t => {
  const f = fixture(t), db = f.store.db;
  db.exec('DROP INDEX wb_room_message_seq');
  const file = join(f.config.stateDir, 'gateway.sqlite'), digest = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  for (const version of ['3', 'future', '']) {
    db.prepare("UPDATE metadata SET value=? WHERE key='room_schema'").run(version);
    const before = digest();
    assert.throws(() => { const reopened = new Store(f.config.stateDir, f.config); reopened.close(); }, /不支持的小黑屋状态版本/);
    assert.equal(digest(), before);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='wb_room_message_seq'").get(), undefined);
    assert.equal(db.prepare("SELECT value FROM metadata WHERE key='room_schema'").get().value, version);
  }
});
