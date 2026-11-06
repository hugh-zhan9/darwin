import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store as OldStore } from './fixtures/store-schema2.mjs';
import { Store } from '../src/store.mjs';
import { WorkflowStore } from '../packages/god-workflow/store.mjs';
import { ExecutionOwnership, sourceObjectKey } from '../packages/god-core/ownership.mjs';
const config = { projects: { p: '/tmp/project' }, ownerOpenId: 'owner' };
const source = { id: 's', provider: 'meegle', host: 'project.feishu.cn', container: 'space' };
const key = sourceObjectKey(source, { id: '1', type: 'story' });
function fixture(t) { const dir = mkdtempSync(join(tmpdir(), 'god-wb-store-')), store = new Store(dir, config), wb = new WorkflowStore(store); t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); }); return { dir, store, wb, owner: wb.ownership }; }

test('explicit delivery and automatic attempt share source ownership and generation guards', t => {
  const f = fixture(t);
  f.wb.save('delivery', { id: 'd', sourceKey: key, active: true });
  const first = f.owner.claim(key, 'workflow', 'd');
  assert.throws(() => f.owner.claim(key, 'workitem', 'a'), /已有执行/);
  f.wb.update('delivery', 'd', 0, { active: false });
  const next = f.owner.claim(key, 'workitem', 'a');
  assert.ok(next.generation > first.generation);
  assert.equal(f.owner.valid(key, 'workflow', 'd', first.generation), false);
  assert.throws(() => f.owner.release(key, 'workflow', 'd', first.generation), /未释放/);
});

test('pre-upgrade active and unknown workitem attempts block explicit delivery without an ownership row', t => {
  const f = fixture(t);
  f.store.saveSource({ id: 's', config: source });
  f.store.saveWorkItem({ id: 'item', sourceId: 's', objectId: '1', type: 'story' });
  f.store.saveWorkAttempt({ id: 'a', itemId: 'item', sourceId: 's', active: true, state: 'unknown' });
  assert.throws(() => f.owner.claim(key, 'workflow', 'd'), /已有执行/);
  assert.equal(f.owner.get(key), undefined);
});

test('release resources reserve atomically across deliveries and remain held until explicit release', t => {
  const f = fixture(t);
  const a = f.wb.reserveResources('a', ['env/service-a']);
  assert.throws(() => f.wb.reserveResources('b', ['env/service-b', 'env/service-a']), /已有执行/);
  assert.equal(f.owner.get('env/service-b'), undefined);
  assert.equal(f.owner.get('env/service-a').owner_id, 'a');
  f.owner.release('env/service-a', 'release', 'a', a[0].generation);
  assert.equal(f.wb.reserveResources('b', ['env/service-a'])[0].owner_id, 'b');
});

test('version CAS, idempotent commands and failures preserve transactional state', t => {
  const f = fixture(t), row = f.wb.create('delivery', { sourceKey: key, active: true });
  assert.throws(() => f.wb.create('delivery', { sourceKey: key, active: true }), /UNIQUE/);
  f.wb.update('delivery', row.id, row.revision, { stage: 'design' });
  assert.throws(() => f.wb.update('delivery', row.id, row.revision, { stage: 'develop' }), /已变化/);
  let calls = 0;
  const op = () => f.wb.operation('start', 'request-123', { value: 1 }, () => { calls++; return { id: row.id }; });
  assert.equal(op().duplicate, false); assert.equal(op().duplicate, true); assert.equal(calls, 1);
  assert.throws(() => f.wb.operation('start', 'request-123', { value: 2 }, () => null), /不同内容/);
  assert.throws(() => f.wb.operation('start', 'failure-123', {}, () => { f.wb.create('artifact', { id: 'rollback' }); throw Error('abort'); }), /abort/);
  assert.equal(f.wb.get('artifact', 'rollback'), undefined);
});

test('current schema upgrades frozen previous Store and that old Store refuses the upgraded database', t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-wb-migration-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new OldStore(join(dir, 'state'), config); old.bind('dm', 'native-session'); old.close();
  const current = new Store(join(dir, 'state'), config);
  assert.equal(current.binding('dm'), 'native-session');
  assert.equal(current.db.prepare("SELECT value FROM metadata WHERE key='workitem_schema'").get().value, '3');
  current.close(); assert.throws(() => new OldStore(join(dir, 'state'), config), /不支持的工作项状态版本/);
});
