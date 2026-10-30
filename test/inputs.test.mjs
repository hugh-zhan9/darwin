import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { Inputs } from '../src/inputs.mjs';

function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'god-inputs-'));
  const config = { appId: 'app', projects: { demo: dir }, cacheMaxBytes: 100000, ...extra };
  let now = 100;
  const store = new Store(dir, config), runs = new Runs({ store, config, messenger: {}, now: () => now, log() {} });
  const inputs = new Inputs({ store, runs, config, now: () => now });
  store.bind('dm', 'session');
  const message = { messageId: 'message', senderId: 'owner', text: 'private body', imageKeys: ['img_one'], files: [{ key: 'file_one', name: 'log.txt' }] };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, runs, inputs, message, config, dir, thread: { id: 'session' }, advance: n => { now += n; } };
}

test('input facts survive reopen, duplicate delivery does not replace the original body or binding', t => {
  const f = fixture(t);
  assert.equal(f.inputs.claim(f.message, 'dm'), true);
  const original = f.store.input('message');
  f.store.bind('dm', 'other');
  assert.equal(f.inputs.claim({ ...f.message, text: 'changed' }, 'dm'), false);
  assert.deepEqual(f.store.input('message'), original);
  const reopened = new Store(f.dir, f.config);
  assert.deepEqual(reopened.input('message').payload, { text: 'private body', imageKeys: ['img_one'], files: [{ key: 'file_one', name: 'log.txt' }] });
  assert.equal(reopened.input('message').sessionId, 'session'); reopened.close();
});

test('legacy ID-only, commands and unbound inputs never become recoverable model inputs', t => {
  const f = fixture(t); f.store.claim('legacy', 'dm');
  assert.equal(f.store.input('legacy'), undefined);
  for (const [messageId, text, target, kind] of [['cmd', '/new demo', 'dm', 'command'], ['unbound', 'hello', 'other', 'unbound']]) {
    f.inputs.claim({ ...f.message, messageId, text }, target);
    assert.equal(f.store.input(messageId)?.inputKind, kind === 'command' ? undefined : kind);
    assert.equal(f.inputs.begin(messageId, target, f.thread), null);
  }
});

test('binding ABA and model/mode changes are rejected before model submission', t => {
  for (const mutate of [f => { f.store.detach('dm'); f.store.bind('dm', 'session'); }, f => f.store.setSessionModel('session', 'different'), f => f.store.markReadThread('session')]) {
    const f = fixture(t); f.inputs.claim(f.message, 'dm'); mutate(f);
    assert.throws(() => f.inputs.begin('message', 'dm', f.thread), /已变化/);
    assert.equal(f.store.input('message').submissionPhase, 'not_submitted');
  }
});

test('prepared resources and attempt/run links commit atomically, pre-submit crash has no native claim', t => {
  const f = fixture(t); f.inputs.claim(f.message, 'dm'); const id = f.inputs.begin('message', 'dm', f.thread);
  const file = f.runs.cache.put({ name: 'log.txt', bytes: Buffer.from('snapshot') }, 'dm');
  f.inputs.prepared(id, [{ type: 'text', text: 'parsed snapshot' }], [file.id]);
  const row = f.inputs.createRun(id, { backend: 'codex', sessionId: 'session', target: 'dm' }, [file.id]);
  assert.equal(f.store.input(id).runId, row.id); assert.equal(f.store.runRecord(row.id).inputId, f.store.messageKey(id));
  assert.equal(f.store.cachedFile(file.id).runId, row.id);
  assert.equal(f.store.input(id).phase, 'queued'); assert.equal(f.store.input(id).turnId, undefined);
  assert.throws(() => f.inputs.createRun(id, { id: 'must-rollback' }, []), /状态已变化/);
  assert.equal(f.store.runRecord('must-rollback'), undefined);
  f.inputs.submitting(id, 'dm', f.thread);
  f.inputs.failed(id);
  assert.equal(f.store.input(id).phase, 'unknown'); assert.equal(f.store.input(id).turnId, undefined);
});

test('only matching accepted native identity can finalize submission; handled does not overwrite it', t => {
  const f = fixture(t); f.inputs.claim(f.message, 'dm'); const id = f.inputs.begin('message', 'dm', f.thread);
  f.inputs.prepared(id, [], []); const run = f.inputs.createRun(id, { sessionId: 'session' }, []);
  assert.throws(() => f.inputs.accepted(id, 'other', 'turn'), /身份/);
  assert.throws(() => f.inputs.accepted(id, 'session', 'turn'), /状态已变化/);
  f.inputs.submitting(id, 'dm', f.thread); f.inputs.accepted(id, 'session', 'turn');
  f.store.finish(id, 'handled'); f.inputs.failed(id);
  assert.equal(f.store.input(id).submissionPhase, 'accepted'); assert.equal(f.store.input(id).turnId, 'turn');
  assert.equal(f.store.runRecord(run.id).attemptId, f.store.input(id).attemptId);
});

test('retention clears original and prepared content without erasing submission tombstone or dedup', t => {
  const f = fixture(t); f.inputs.claim(f.message, 'dm'); const id = f.inputs.begin('message', 'dm', f.thread);
  f.inputs.prepared(id, [{ type: 'text', text: 'parsed secret' }], []); f.inputs.createRun(id, {}, []); f.inputs.submitting(id, 'dm', f.thread);
  f.advance(8 * 86400000); f.runs.prune();
  const row = f.store.input(id); assert.equal(row.phase, 'expired'); assert.equal(row.submissionPhase, 'submitting');
  assert.equal(row.payload, null); assert.equal(row.preparedInput, null);
  assert.equal(f.inputs.claim(f.message, 'dm'), false); assert.ok(!JSON.stringify(row).includes('private body'));
});

test('storage failure and shared input/resource capacity stop processing without losing the original claim', t => {
  const f = fixture(t, { cacheMaxBytes: 1000 });
  assert.throws(() => f.inputs.claim({ ...f.message, text: 'x'.repeat(2000) }, 'dm'), /容量/);
  assert.equal(f.store.input('message'), undefined);
  const claim = f.store.claim; f.store.claim = () => { throw new Error('disk full'); };
  assert.throws(() => f.inputs.claim(f.message, 'dm'), /disk full/); f.store.claim = claim;
  f.inputs.claim(f.message, 'dm');
  assert.throws(() => f.runs.cache.put({ name: 'large', bytes: Buffer.alloc(1000 - f.store.inputBytes() + 1) }, 'dm'), /容量/);
  assert.equal(f.store.input('message').phase, 'received');
});


test('old inbound rows survive a failed transactional migration and upgrade without fabricated payload', t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-input-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'gateway.sqlite'));
  db.exec("CREATE TABLE inbound (message_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,state TEXT NOT NULL,received_at INTEGER NOT NULL); INSERT INTO inbound VALUES ('old','dm','received',10)"); db.close();
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql) {
    if (sql === 'ALTER TABLE inbound ADD COLUMN input_data TEXT') throw new Error('migration disk fault');
    return exec.call(this, sql);
  };
  try { assert.throws(() => new Store(dir), /migration disk fault/); }
  finally { DatabaseSync.prototype.exec = exec; }
  const after = new DatabaseSync(join(dir, 'gateway.sqlite'));
  assert.ok(!after.prepare('PRAGMA table_info(inbound)').all().some(row => row.name === 'input_data'));
  assert.equal(after.prepare('SELECT state FROM inbound').get().state, 'received'); after.close();
  const store = new Store(dir);
  assert.equal(store.input('old'), undefined); assert.deepEqual(store.messageTarget('old'), store.target('dm')); store.close();
});

test('database uniqueness and optimistic input revision reject another connection without replacing facts', t => {
  const f = fixture(t); f.inputs.claim(f.message, 'dm');
  const peer = new Store(f.dir, f.config);
  const row = peer.input('message');
  assert.equal(peer.claim('message', 'other', { ...row, payload: { text: 'replace' } }), false);
  f.store.updateInput('message', row.revision, { phase: 'preparing' }, ['received']);
  assert.throws(() => peer.updateInput('message', row.revision, { phase: 'submitting' }, ['received']), /状态已变化/);
  assert.equal(peer.input('message').payload.text, 'private body'); peer.close();
});


test('arbitrary large commands keep ID-only dedup and cannot grow a quota-exempt input body', t => {
  const f = fixture(t, { cacheMaxBytes: 1 });
  assert.equal(f.inputs.claim({ ...f.message, text: '/status ' + 'x'.repeat(10000) }, 'dm'), true);
  assert.equal(f.store.input('message'), undefined);
  assert.equal(f.store.inputBytes(), 0);
  assert.equal(f.inputs.claim({ ...f.message, text: '/status changed' }, 'dm'), false);
});

test('startup classifies all known pre-submit phases but preserves unknown, accepted, cancellation and original deadlines', t => {
  for (const phase of ['received', 'preparing', 'prepared', 'queued', 'submitting', 'accepted', 'cancelled']) {
    const f = fixture(t), id = `phase-${phase}`;
    f.inputs.claim({ ...f.message, messageId: id }, 'dm');
    let row = f.store.input(id);
    row = f.store.updateInput(id, row.revision, { phase, submissionPhase: ['submitting', 'accepted'].includes(phase) ? phase : 'not_submitted', ...(phase === 'accepted' ? { turnId: 'exact-native' } : {}) });
    const deadline = row.expiresAt;
    f.runs.recover(); row = f.store.input(id);
    assert.equal(row.phase, ['received', 'preparing', 'prepared', 'queued'].includes(phase) ? 'awaiting_resume' : phase === 'submitting' ? 'unknown' : phase);
    assert.equal(row.expiresAt, deadline);
    if (phase === 'accepted') assert.equal(row.turnId, 'exact-native');
    assert.equal(f.runs.queue.length, 0);
  }
});

test('graceful queue shutdown holds known inputs without letting late acceptance lose its exact identity', async t => {
  const f = fixture(t); f.config.maxConcurrentRuns = 1;
  const active = f.runs.create({ backend: 'codex' }); await f.runs.schedule(active, async () => {}).done;
  f.inputs.claim(f.message, 'dm'); f.inputs.begin('message', 'dm', f.thread); f.inputs.prepared('message', [], []);
  const row = f.inputs.createRun('message', { sessionId: 'session', backend: 'codex' }, []);
  const queued = f.runs.schedule(row, async () => assert.fail('shutdown launched work')); const rejected = assert.rejects(queued.done);
  f.runs.close(); await rejected;
  assert.equal(f.store.input('message').phase, 'awaiting_resume'); assert.equal(f.store.input('message').submissionPhase, 'not_submitted');
  f.inputs.claim({ ...f.message, messageId: 'already-sent' }, 'dm'); f.inputs.begin('already-sent', 'dm', f.thread); f.inputs.prepared('already-sent', [], []);
  f.inputs.createRun('already-sent', {}, []); f.inputs.submitting('already-sent', 'dm', f.thread);
  f.runs.close(); assert.equal(f.store.input('already-sent').phase, 'submitting');
  f.inputs.accepted('already-sent', 'session', 'late-native'); assert.equal(f.store.input('already-sent').turnId, 'late-native');
});

test('first preparation pins a confirmed same-entry session once; preparation and recovery cannot repin', t => {
  const f = fixture(t); f.config.ownerOpenId = 'owner'; f.thread.cwd = f.dir;
  f.inputs.claim(f.message, 'dm'); f.store.bind('dm', 'confirmed');
  const confirmed = { id: 'confirmed', cwd: f.dir, status: { type: 'idle' }, turns: [] };
  f.inputs.begin('message', 'dm', confirmed, { initialBinding: true });
  const pinned = f.store.input('message');
  assert.equal(pinned.sessionId, 'confirmed'); assert.equal(pinned.observedBinding.sessionId, 'session');
  assert.equal(pinned.bindingFixed, true); assert.equal(pinned.phase, 'preparing');
  f.store.bind('dm', 'later');
  assert.throws(() => f.inputs.begin('message', 'dm', { ...confirmed, id: 'later' }, { initialBinding: true }), /已变化/);
  f.inputs.prepared('message', [], []); f.inputs.createRun('message', {}, []);
  assert.throws(() => f.inputs.submitting('message', 'dm', { ...confirmed, id: 'later' }), /已变化/);
  f.store.bind('dm', 'session');
  f.inputs.claim({ ...f.message, messageId: 'recovered' }, 'dm'); f.runs.recover();
  const held = f.store.input('recovered'); f.inputs.reserveResume('recovered', held.revision, 'dm', { ...f.thread, status: { type: 'idle' }, turns: [] });
  f.store.bind('dm', 'later');
  assert.throws(() => f.inputs.begin('recovered', 'dm', { ...confirmed, id: 'later' }, { initialBinding: true }), /已变化/);
});

test('first pin requires the authoritative target, project and sender permissions', t => {
  for (const kind of ['other-target', 'private-member', 'wrong-project']) {
    const f = fixture(t); f.config.ownerOpenId = 'owner'; f.thread.cwd = f.dir;
    f.inputs.claim({ ...f.message, senderId: kind === 'private-member' ? 'member' : 'owner' }, 'dm');
    let target = 'dm';
    if (kind === 'other-target') {
      target = { chatId: 'other-chat', topicId: 'topic', rootMessageId: 'message' };
      f.store.bindGroup('other-chat', 'demo'); f.store.createTopic(target, 'read'); f.store.bind(target, 'other');
      f.store.retarget('message', target);
    }
    const thread = { id: kind === 'other-target' ? 'other' : 'session', cwd: kind === 'wrong-project' ? '/not-allowed' : f.dir };
    assert.throws(() => f.inputs.begin('message', target, thread, { initialBinding: true }), /入口、项目或角色权限/);
    assert.equal(f.store.input('message').phase, 'received');
  }
});
