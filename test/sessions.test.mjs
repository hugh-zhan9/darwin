import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { Sessions, boundedText } from '../src/sessions.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/god-sessions-')), other = join(dir, 'other'); mkdirSync(other);
  const config = { ownerOpenId: 'owner', projects: { p: dir, q: other } };
  const store = new Store(join(dir, 'state'), config), threads = new Map(), calls = [];
  const agents = new Map(['codex', 'claude', 'pi'].map(id => [id, {
    id, label: id, available: true,
    list: async (cwd, cursor) => {
      calls.push(['list', id]);
      const rows = [...threads.values()].filter(row => row.backend === id && row.cwd === cwd), offset = Number(cursor ?? 0);
      return { data: rows.slice(offset, offset + 2), nextCursor: offset + 2 < rows.length ? String(offset + 2) : null };
    },
    read: async key => { calls.push(['read', key]); if (!threads.has(key)) throw Error('missing'); return threads.get(key); },
  }]));
  const sessions = new Sessions({ config, store, agents });
  const add = (backend = 'codex', patch = {}) => {
    const id = (backend === 'codex' ? '' : backend + ':') + randomUUID();
    const row = { id, backend, cwd: dir, status: { type: 'idle' }, preview: '原始摘要', ...patch }; threads.set(id, row); return row;
  };
  const group = { type: 'group', chatId: 'group', target: 'group' }, dm = { type: 'private', chatId: 'dm', target: 'dm' };
  store.bindGroup('group', 'p'); store.bindGroup('another', 'p');
  const bind = (row, chatId = 'group', mode = 'write') => {
    const target = { ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, topicId: randomUUID(), rootMessageId: randomUUID() };
    store.createTopic(target, mode, row.backend); store.bind(target, row.id); return target;
  };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, other, config, store, threads, calls, agents, sessions, add, bind, group, dm };
}

test('directory joins all native pages and backends, filters exact project and literal Unicode text without inference', async t => {
  const f = fixture(t);
  assert.equal((await f.sessions.list(f.dm)).rows.length, 0);
  const rows = Array.from({ length: 5 }, (_, i) => f.add('codex', { name: `任务${i}`, updatedAt: 1700000000 + i }));
  f.add('claude', { preview: 'HTTP 问题' }); f.add('pi', { cwd: f.other, name: '另一个项目' });
  assert.equal((await f.sessions.list(f.dm)).rows.length, 7);
  const result = await f.sessions.list(f.dm, { project: 'p', agent: 'codex', query: '任务' });
  assert.equal(result.rows.length, 5); assert.equal(result.rows[0].id, rows[4].id);
  assert.equal((await f.sessions.list(f.dm, { query: 'http' })).rows.length, 1);
  assert.equal((await f.sessions.list(f.dm, { query: '.*' })).rows.length, 0);
  assert.ok(f.calls.every(call => ['list', 'read'].includes(call[0])));
  await assert.rejects(f.sessions.list(f.group, { project: 'q' }), /本群/);
});

test('group catalogue never discovers private or other-group histories and revokes old scope before reading a moved session', async t => {
  const f = fixture(t), own = f.add(), other = f.add(), privateRow = f.add();
  const target = f.bind(own); f.bind(other, 'another'); f.store.bind('dm', privateRow.id);
  assert.deepEqual((await f.sessions.list(f.group)).rows.map(row => row.id), [own.id]);
  assert.ok(!f.calls.some(call => call[0] === 'list'));
  f.store.detach(target); assert.equal((await f.sessions.list(f.group)).rows.length, 1);
  f.store.bind('dm', own.id); own.preview = 'private secret'; f.calls.length = 0;
  await assert.rejects(f.sessions.get(f.group, own.id), /管理范围/);
  assert.equal((await f.sessions.list(f.group)).rows.length, 0); assert.equal(f.calls.length, 0);
  f.store.detach('dm'); assert.equal((await f.sessions.list(f.group)).rows.length, 0);
});

test('organizing preserves native history and binding, supports combinations, CAS, title reset and restart', async t => {
  const f = fixture(t), row = f.add('pi', { status: { type: 'active' } }), target = f.bind(row), original = structuredClone(row);
  let meta = f.store.sessionMetadata(row.id);
  const epoch = meta.binding_revision;
  meta = await f.sessions.organize(f.group, row.id, meta.revision, { title: '公司行动排查', favorite: true, archived: true });
  assert.equal((await f.sessions.list(f.group)).rows.length, 0);
  assert.equal((await f.sessions.list(f.group, { archive: 'archived', favorite: 'yes', query: '行动' })).rows[0].title, '公司行动排查');
  assert.equal(f.store.binding(target), row.id); assert.equal(meta.binding_revision, epoch); assert.deepEqual(row, original);
  await assert.rejects(f.sessions.organize(f.group, row.id, meta.revision - 1, { title: 'stale' }), /已变化/);
  const reopened = new Store(join(f.dir, 'state'), f.config); t.after(() => reopened.close());
  assert.equal(reopened.sessionMetadata(row.id).title, '公司行动排查');
  meta = await f.sessions.organize(f.group, row.id, meta.revision, { title: '', archived: false, favorite: false });
  assert.equal((await f.sessions.list(f.group)).rows[0].title, '原始摘要'); assert.equal(meta.archived, 0);
  await assert.rejects(f.sessions.organize(f.group, row.id, meta.revision, { title: 'a'.repeat(121) }), /120/);
  await assert.rejects(f.sessions.organize(f.group, row.id, meta.revision, { favorite: 'yes' }), /无效/);
  assert.equal(boundedText('😀'.repeat(120), 120).length, 240);
  assert.throws(() => boundedText('bad\u202e', 120), /格式/);
});

test('binding generation defeats detach/rebind ABA and route/metadata changes roll back together', t => {
  const f = fixture(t), row = f.add(), target = f.bind(row), first = f.store.sessionMetadata(row.id);
  f.store.bind(target, row.id); assert.equal(f.store.sessionMetadata(row.id).binding_revision, first.binding_revision);
  f.store.detach(target); f.store.createTopic(target); f.store.bind(target, row.id);
  assert.equal(f.store.sessionMetadata(row.id).binding_revision, first.binding_revision + 2);
  const before = f.store.sessionMetadata(row.id);
  f.store.db.exec("CREATE TRIGGER fail_scope BEFORE UPDATE ON session_metadata BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
  assert.throws(() => f.store.detach(target), /fixture failure/);
  assert.equal(f.store.binding(target), row.id); assert.deepEqual(f.store.sessionMetadata(row.id), before);
  f.store.db.exec('DROP TRIGGER fail_scope');
  f.store.detach(target); f.store.bind('dm', row.id);
  const replacement = f.add(); const epoch = f.store.sessionMetadata(row.id).binding_revision;
  f.store.bind('dm', replacement.id); assert.equal(f.store.sessionMetadata(row.id).binding_revision, epoch + 1);
});

test('upgrade backfills only current routes, never stale run destinations, and preserves metadata on repeated open', t => {
  const f = fixture(t), bound = f.add(), detached = f.add(); f.bind(bound);
  f.store.createRun({ id: 'old', sessionId: detached.id, target: { chatId: 'group', topicId: 'old', rootMessageId: 'old-root' }, state: 'completed', startedAt: 1 });
  f.store.db.exec('DROP TABLE session_metadata');
  const reopened = new Store(join(f.dir, 'state'), f.config); t.after(() => reopened.close());
  assert.equal(reopened.sessionMetadata(bound.id).scope_type, 'group');
  assert.equal(reopened.sessionMetadata(detached.id), undefined);
  const meta = reopened.sessionMetadata(bound.id); reopened.updateSessionMetadata(bound.id, meta.revision, { title: '保存' });
  const again = new Store(join(f.dir, 'state'), f.config); t.after(() => again.close());
  assert.equal(again.sessionMetadata(bound.id).title, '保存');
});

test('empty read replacement retains organization and read origin without leaving the old id in group catalogue', t => {
  const f = fixture(t), old = f.add(), next = f.add(), target = f.bind(old, 'group', 'read');
  let meta = f.store.sessionMetadata(old.id);
  f.store.updateSessionMetadata(old.id, meta.revision, { title: '空白问题', archived: true });
  f.store.parkEmptyReadThread(old.id); f.store.beginReadWake(old.id); f.store.markReadThread(next.id);
  f.store.completeReadWake(old.id, next.id);
  assert.equal(f.store.binding(target), next.id); assert.equal(f.store.threadMode(next.id), 'read');
  assert.equal(f.store.sessionMetadata(next.id).title, '空白问题'); assert.equal(f.store.sessionMetadata(next.id).archived, 1);
  assert.equal(f.sessions.allowed(f.group, old.id), false); assert.equal(f.sessions.allowed(f.group, next.id), true);
});

test('unavailable sources are explicit and do not hide healthy agents or turn a failed search into an empty success', async t => {
  const f = fixture(t); f.add('pi'); f.agents.get('claude').available = false;
  f.agents.get('codex').list = async () => { throw Error('offline'); };
  const result = await f.sessions.list(f.dm);
  assert.equal(result.rows.length, 1); assert.equal(result.rows[0].backend, 'pi');
  assert.ok(result.errors.some(text => text.includes('claude'))); assert.ok(result.errors.some(text => text.includes('codex')));
});

test('persistent handoff CAS accepts one transition and rejects stale revision/state updates', t => {
  const f = fixture(t); let row = f.store.createHandoff({ id: 'h', sourceId: 'source' });
  row = f.store.updateHandoff(row.id, row.revision, ['preparing'], { state: 'ready', summary: 'saved' });
  const stale = row.revision; row = f.store.updateHandoff(row.id, stale, ['ready'], { state: 'starting' });
  assert.throws(() => f.store.updateHandoff(row.id, stale, ['ready'], { state: 'starting' }), /已变化/);
  assert.equal(f.store.handoff('h').state, 'starting'); assert.equal(f.store.handoff('h').summary, 'saved');
});

test('Codex latest-reply search reads the actual assistant item rather than the first-user preview', async t => {
  const f = fixture(t), row = f.add('codex', { preview: '最早的问题', turns: [{ id: 'latest', status: 'completed', items: [{ type: 'agentMessage', text: '最后确认的并发修复' }] }] });
  const found = await f.sessions.list(f.dm, { query: '并发修复' });
  assert.deepEqual(found.rows.map(item => item.id), [row.id]);
  assert.equal(found.rows[0].preview, '最后确认的并发修复');
  assert.equal(row.preview, '最早的问题');
});

test('workitem sessions stay out of ordinary discovery before native reads and error collection',async t=>{
 const f=fixture(t),owned=f.add('codex'),plain=f.add('codex');
 f.store.addWorkSession(owned.id,'work-attempt','write');
 const result=await f.sessions.list(f.dm);
 assert.deepEqual(result.rows.map(row=>row.id),[plain.id]);
 assert.ok(!f.calls.some(call=>call[0]==='read' && call[1]===owned.id));assert.deepEqual(result.errors,[]);
 await assert.rejects(f.sessions.get(f.dm,owned.id),/管理范围/);
 assert.throws(()=>f.store.bind('dm',owned.id),/协作/);
});
