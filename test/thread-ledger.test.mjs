import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import {
  applyMetadataPatch,
  checkVanishGuard,
  createThreadLedger,
  isOptimisticMessage,
  isTurnTransition,
  reconcileDeliverySnapshot,
  reconcileMessages,
  sendKey,
} from '../packages/god-ui/thread-ledger.mjs';
import { api, apiWithMeta, invalidateCache, peekCache, peekCacheMeta } from '../packages/god-ui/api.mjs';

const msg = (id, overrides = {}) => ({
  id,
  senderKind: 'member',
  senderName: 'coordinator',
  kind: 'chat',
  body: `body-${id}`,
  mentions: [],
  createdAt: 1000,
  ...overrides,
});

test('sendKey resolves stable identity from requestKey, optimisticId, id, or seq', () => {
  assert.equal(sendKey({ id: 'srv-1', seq: 4, requestKey: 'rk-1', optimisticId: 'optimistic-1' }), 'rk-1');
  assert.equal(sendKey({ id: 'srv-1', seq: 4, metadata: { requestKey: 'rk-meta' } }), 'rk-meta');
  assert.equal(sendKey({ id: 'srv-1', seq: 4, optimisticId: 'optimistic-9' }), 'optimistic-9');
  assert.equal(sendKey({ id: 'srv-1', seq: 4, metadata: { optimisticId: 'optimistic-meta' } }), 'optimistic-meta');
  assert.equal(sendKey({ id: 'srv-1', seq: 4 }), 'srv-1');
  assert.equal(sendKey({ seq: 4 }), 'seq:4');
  assert.equal(sendKey(null), '');

  assert.equal(isOptimisticMessage({ id: 'optimistic-1' }), true);
  assert.equal(isOptimisticMessage({ id: 'm1', pending: true }), true);
  assert.equal(isOptimisticMessage({ id: 'm1', optimistic: false, pending: false, requestKey: 'rk-1' }), false);
  assert.equal(isOptimisticMessage({ id: 'm1', requestKey: 'rk-1' }), false);
});

test('stale snapshot requested before live write is merge-only with zero vanish and preserves fresher live copy', () => {
  const ledger = createThreadLedger();
  const m1 = msg('m1', { seq: 1 });
  const m2Live = msg('m2', { seq: 2, body: 'full streamed content' });
  const m3Live = msg('m3', { seq: 3, body: 'newly arrived live' });

  ledger.markLiveWrite('m2', 2000);
  ledger.markLiveWrite('m3', 2050);

  // Fetch started at t=1500, BEFORE live writes at 2000/2050.
  const staleSnapshot = [m1, msg('m2', { seq: 2, body: 'stale partial content' })];
  const { messages, dropped, preserved } = ledger.reconcileMessages([m1, m2Live, m3Live], staleSnapshot, {
    requestedAt: 1500,
    reason: 'change',
  });

  assert.deepEqual(dropped, []);
  assert.deepEqual(preserved, ['m3']);
  assert.deepEqual(messages.map(m => m.id), ['m1', 'm2', 'm3']);
  assert.equal(messages[1].body, 'full streamed content');
  assert.equal(messages[2].body, 'newly arrived live');

  // Same-millisecond boundary (requestedAt === lastLiveWrite) must also preserve (strict > required to drop).
  const boundary = ledger.reconcileMessages([m1, m3Live], [m1], { requestedAt: 2050 });
  assert.deepEqual(boundary.messages.map(m => m.id), ['m1', 'm3']);
  assert.deepEqual(boundary.dropped, []);

  // Missing/unstamped requestedAt must NEVER drop live messages.
  const unstamped = ledger.reconcileMessages([m1, m3Live], [m1], {});
  assert.deepEqual(unstamped.messages.map(m => m.id), ['m1', 'm3']);
});

test('authoritative snapshot requested strictly after live write may drop excluded messages and exempts VanishGuard', () => {
  const violations = [];
  const ledger = createThreadLedger({ onVanishGuard: v => violations.push(v) });
  const m1 = msg('m1', { seq: 1 });
  const mOld = msg('m-old', { seq: 2 });
  const mNew = msg('m-new', { seq: 2 });

  ledger.markLiveWrite('m-old', 1000);
  const { messages, dropped } = ledger.reconcileMessages([m1, mOld], [m1, mNew], {
    requestedAt: 1500,
    reason: 'change',
  });

  assert.deepEqual(messages.map(m => m.id), ['m1', 'm-new']);
  assert.deepEqual(dropped, ['m-old']);
  assert.equal(ledger.isPathDropped('m-old'), true);

  // VanishGuard must NOT resurrect an authoritatively dropped message.
  const guard = ledger.checkVanishGuard([m1, mOld], messages, { source: 'post-reconcile' });
  assert.equal(guard.healed, false);
  assert.deepEqual(guard.lost, []);
  assert.equal(violations.length, 0);
});

test('tombstone deletion prevents resurrection across snapshots, live merges, and VanishGuard until cleared', () => {
  const violations = [];
  const ledger = createThreadLedger({ onVanishGuard: v => violations.push(v) });
  const m1 = msg('m1', { seq: 1 });
  const deleted = msg('m-del', { seq: 2 });

  ledger.markLiveWrite('m-del', 1000);
  ledger.addTombstone('m-del', 1050);
  assert.equal(ledger.isTombstoned('m-del'), true);

  // Snapshot containing tombstoned message must filter it out.
  const rec = ledger.reconcileMessages([m1], [m1, deleted], { requestedAt: 2000 });
  assert.deepEqual(rec.messages.map(m => m.id), ['m1']);

  // Live merge must also not resurrect a tombstoned item.
  const afterLiveMerge = ledger.mergeLiveMessage([m1], deleted);
  assert.deepEqual(afterLiveMerge.map(m => m.id), ['m1']);

  // VanishGuard must NOT treat tombstoned deletion as an accidental vanish.
  const guard = ledger.checkVanishGuard([m1, deleted], [m1]);
  assert.equal(guard.healed, false);
  assert.deepEqual(guard.lost, []);
  assert.equal(violations.length, 0);

  // Clearing tombstone allows future snapshots to accept it again.
  ledger.clearTombstone('m-del');
  assert.equal(ledger.isTombstoned('m-del'), false);
  const restored = ledger.reconcileMessages([m1], [m1, deleted], { requestedAt: 3000 });
  assert.deepEqual(restored.messages.map(m => m.id), ['m1', 'm-del']);
});

test('optimistic sendKey swap preserves identity without duplication across server echo and subsequent bare snapshots', () => {
  const ledger = createThreadLedger();
  const m1 = msg('m1', { seq: 1 });
  const opt = {
    id: 'optimistic-rk-77',
    requestKey: 'rk-77',
    optimisticId: 'optimistic-rk-77',
    optimistic: true,
    pending: true,
    senderKind: 'user',
    senderName: 'user',
    kind: 'chat',
    body: '@dev 请处理',
    mentions: ['dev'],
    createdAt: 1500,
  };

  ledger.markLiveWrite('rk-77', 1500);
  ledger.noteEntryEvent('rk-77', 1500);
  const withOpt = ledger.mergeLiveMessage([m1], opt, { at: 1500 });
  assert.equal(withOpt.length, 2);
  assert.equal(sendKey(withOpt[1]), 'rk-77');
  assert.equal(ledger.hasEntryEvent(withOpt[1]), true);

  // 1) Stale snapshot without the optimistic row keeps it intact.
  const stale = ledger.reconcileMessages(withOpt, [m1], { requestedAt: 1400 });
  assert.equal(stale.messages.length, 2);
  assert.equal(sendKey(stale.messages[1]), 'rk-77');

  // 2) Server confirms row carrying matching requestKey -> seamless swap, zero duplication.
  const serverRowWithKey = {
    id: 'srv-uuid-2',
    seq: 2,
    requestKey: 'rk-77',
    senderKind: 'user',
    senderName: 'user',
    kind: 'chat',
    body: '@dev 请处理',
    mentions: ['dev'],
    createdAt: 1510,
  };
  const swapped = ledger.reconcileMessages(stale.messages, [m1, serverRowWithKey], { requestedAt: 1600 });
  assert.equal(swapped.messages.length, 2);
  assert.equal(swapped.messages[1].id, 'srv-uuid-2');
  assert.equal(swapped.messages[1].seq, 2);
  assert.equal(isOptimisticMessage(swapped.messages[1]), false);
  assert.equal(sendKey(swapped.messages[1]), 'rk-77');

  // 3) Later snapshot omits requestKey (matches real Darwin backend messageView) -> bound sendKey survives!
  const bareServerRow = {
    id: 'srv-uuid-2',
    seq: 2,
    senderKind: 'user',
    senderName: 'user',
    kind: 'chat',
    body: '@dev 请处理',
    mentions: ['dev'],
    createdAt: 1510,
  };
  const later = ledger.reconcileMessages(swapped.messages, [m1, bareServerRow], { requestedAt: 2000 });
  assert.equal(later.messages.length, 2);
  assert.equal(later.messages[1].id, 'srv-uuid-2');
  assert.equal(sendKey(later.messages[1]), 'rk-77');
  assert.equal(ledger.sendKey(later.messages[1]), 'rk-77');

  // 4) Race where SSE delivered bare server row BEFORE POST confirmation resolved -> merge collapses duplicate!
  const ledger2 = createThreadLedger();
  const opt2 = { id: 'optimistic-rk-88', requestKey: 'rk-88', optimistic: true, pending: true, body: 'race' };
  const racedPrev = [m1, { id: 'srv-88', seq: 2, body: 'race' }, opt2];
  ledger2.bindSendKey('srv-88', 'rk-88');
  const collapsed = ledger2.mergeLiveMessage(racedPrev, {
    id: 'srv-88', seq: 2, requestKey: 'rk-88', optimistic: false, pending: false, body: 'race',
  });
  assert.equal(collapsed.length, 2);
  assert.deepEqual(collapsed.map(m => m.id), ['m1', 'srv-88']);
  assert.equal(sendKey(collapsed[1]), 'rk-88');
});

test('noteEntryEvent distinguishes live-arrived items from snapshot-latched items', () => {
  const ledger = createThreadLedger();
  const historical = msg('hist-1', { seq: 1 });
  const liveItem = msg('live-2', { seq: 2 });

  // Historical item enters via initial snapshot -> latched still, no entry event.
  ledger.reconcileMessages([], [historical], { requestedAt: 1000, reason: 'initial' });
  assert.equal(ledger.hasEntryEvent(historical), false);
  assert.equal(ledger.isSnapshotLatched(historical), true);
  assert.equal(ledger.getEntryOrigin(historical), 'snapshot');

  // Calling noteEntryEvent on an already snapshot-latched item does not retroactively animate it.
  assert.equal(ledger.noteEntryEvent(historical), false);
  assert.equal(ledger.hasEntryEvent(historical), false);

  // Live item earns entry event before/upon arrival -> stays 'live' even across subsequent snapshots.
  assert.equal(ledger.noteEntryEvent(liveItem, 1100), true);
  assert.equal(ledger.hasEntryEvent(liveItem), true);
  assert.equal(ledger.isSnapshotLatched(liveItem), false);
  assert.equal(ledger.getEntryOrigin(liveItem), 'live');

  ledger.reconcileMessages([historical, liveItem], [historical, liveItem], { requestedAt: 1200 });
  assert.equal(ledger.getEntryOrigin(liveItem), 'live');
  assert.equal(ledger.getEntryOrigin(historical), 'snapshot');
});

test('applyMetadataPatch updates delivery/room metadata and NEVER touches the messages array', () => {
  const ledger = createThreadLedger();
  const liveMessages = [msg('m1', { seq: 1 }), msg('m2', { seq: 2 })];
  const prev = {
    id: 'd1',
    revision: 2,
    state: 'running',
    summary: 'working',
    room: { roomId: 'd1', state: 'active', revision: 3 },
    messages: liveMessages,
  };

  const patched = applyMetadataPatch(prev, {
    id: 'd1',
    state: 'completed',
    summary: 'done',
    room: { state: 'completed', revision: 4 },
    messages: [msg('m1', { seq: 1 })], // stale cache array MUST be ignored
  });

  assert.equal(patched.state, 'completed');
  assert.equal(patched.summary, 'done');
  assert.equal(patched.room.state, 'completed');
  assert.equal(patched.room.revision, 4);
  assert.equal(patched.messages, liveMessages);
  assert.deepEqual(patched.messages.map(m => m.id), ['m1', 'm2']);

  // Ledger instance applyMetadataPatch also filters tombstones on initial adopt.
  ledger.addTombstone('gone');
  const adopted = ledger.applyMetadataPatch(null, { id: 'd2', messages: [msg('m1'), msg('gone')] });
  assert.deepEqual(adopted.messages.map(m => m.id), ['m1']);
});

test('isTurnTransition blocks explicit reason: reset resync events and bare generating:false', () => {
  // Explicit reset / resync MUST NEVER trigger completion side effects.
  assert.equal(isTurnTransition({ reason: 'reset' }), false);
  assert.equal(isTurnTransition({ type: 'reset' }), false);
  assert.equal(isTurnTransition({ event: 'reset' }), false);
  assert.equal(isTurnTransition({ type: 'change', reason: 'reset' }), false);
  assert.equal(isTurnTransition({ prevGenerating: true, generating: false, reason: 'reset' }), false);
  assert.equal(isTurnTransition({ prevState: 'running', nextState: 'completed', reason: 'reset' }), false);
  assert.equal(isTurnTransition({ type: 'change', resync: true }), false);

  // Bare generating:false without prior active state or explicit completion reason is blocked.
  assert.equal(isTurnTransition({ generating: false }), false);
  assert.equal(isTurnTransition({ prevGenerating: false, generating: false }), false);
  assert.equal(isTurnTransition({ prevGenerating: true, generating: true }), false);
  assert.equal(isTurnTransition({ prevState: 'completed', nextState: 'completed' }), false);
  assert.equal(isTurnTransition(null), false);
  assert.equal(isTurnTransition({}), false);

  // Genuine transitions pass.
  assert.equal(isTurnTransition({ prevGenerating: true, generating: false }), true);
  assert.equal(isTurnTransition({ generating: false, reason: 'turn_complete' }), true);
  assert.equal(isTurnTransition({ prevState: 'running', nextState: 'completed' }), true);
  assert.equal(isTurnTransition({ prevState: 'running', nextState: 'waiting' }), true);
  assert.equal(isTurnTransition({ type: 'change' }), true);
  assert.equal(isTurnTransition({ reason: 'completed' }), true);
});

test('VanishGuard detects accidental live-message drop, self-heals in original order, invokes callback, and respects guard window', () => {
  let fakeNow = 10_000;
  const violations = [];
  const ledger = createThreadLedger({
    vanishGuardWindowMs: 5_000,
    now: () => fakeNow,
    onVanishGuard: violation => violations.push(violation),
  });

  const m1 = msg('m1', { seq: 1 });
  const m2 = msg('m2', { seq: 2 });
  const m3 = msg('m3', { seq: 3 });

  // Mark m2 as live-written (using synthetic logical stamp 500 while wall clock is 10_000).
  ledger.markLiveWrite('m2', 500);

  // Buggy transition drops m2 without tombstone or authoritative proof.
  const res = ledger.checkVanishGuard([m1, m2, m3], [m1, m3], { source: 'buggy-overwrite' });
  assert.equal(res.healed, true);
  assert.deepEqual(res.lost.map(m => m.id), ['m2']);
  assert.deepEqual(res.messages.map(m => m.id), ['m1', 'm2', 'm3']);
  assert.equal(violations.length, 1);
  assert.deepEqual(violations[0].lostKeys, ['m2']);
  assert.equal(violations[0].context.source, 'buggy-overwrite');

  // After guard window expires, ancient history drops are left to the server.
  fakeNow += 6_000;
  const expired = ledger.checkVanishGuard([m1, m2, m3], [m1, m3]);
  assert.equal(expired.healed, false);
  assert.deepEqual(expired.messages.map(m => m.id), ['m1', 'm3']);
  assert.equal(violations.length, 1);
});

test('reconcileDeliverySnapshot blocks lower delivery/room revision, regressed lastSeq, older requestedAt, and protects live room2 messages', () => {
  const ledger = createThreadLedger();
  const m1 = msg('m1', { seq: 1 });
  const m2 = msg('m2', { seq: 2 });
  const m3 = msg('m3', { seq: 3 });

  const initial = ledger.reconcileDeliverySnapshot(null, {
    id: 'del-1',
    revision: 2,
    state: 'running',
    room: { roomId: 'del-1', state: 'active', revision: 4, lastSeq: 2 },
    messages: [m1, m2],
  }, { requestedAt: 1000 });
  assert.equal(initial.revision, 2);
  assert.equal(initial.messages.length, 2);

  // 1) Lower delivery revision must NOT overwrite newer delivery state.
  const olderRev = ledger.reconcileDeliverySnapshot(initial, {
    id: 'del-1',
    revision: 1,
    state: 'queued',
    room: { roomId: 'del-1', state: 'active', revision: 2, lastSeq: 1 },
    messages: [m1],
  }, { requestedAt: 1200 });
  assert.equal(olderRev, initial);
  assert.equal(olderRev.revision, 2);
  assert.equal(olderRev.state, 'running');

  // 2) Same delivery revision, lower room.revision must NOT overwrite newer room state.
  const olderRoomRev = ledger.reconcileDeliverySnapshot(initial, {
    id: 'del-1',
    revision: 2,
    state: 'running',
    room: { roomId: 'del-1', state: 'active', revision: 3, lastSeq: 2 },
    messages: [m1, m2],
  }, { requestedAt: 1300 });
  assert.equal(olderRoomRev, initial);

  // 3) Same revision & room.revision & lastSeq, strictly older requestedAt must NOT overwrite.
  const olderRequest = ledger.reconcileDeliverySnapshot(initial, {
    id: 'del-1',
    revision: 2,
    state: 'stale-state',
    room: { roomId: 'del-1', state: 'active', revision: 4, lastSeq: 2 },
    messages: [m1, m2],
  }, { requestedAt: 900 });
  assert.equal(olderRequest, initial);

  // 4) Higher revision snapshot requested BEFORE live message m3 was written updates metadata AND preserves m3!
  ledger.markLiveWrite('m3', 1500);
  const withLiveM3 = { ...initial, messages: [m1, m2, m3] };
  const newerRevStaleMessages = ledger.reconcileDeliverySnapshot(withLiveM3, {
    id: 'del-1',
    revision: 3,
    state: 'waiting',
    room: { roomId: 'del-1', state: 'active', revision: 5, lastSeq: 2 },
    messages: [m1, m2],
  }, { requestedAt: 1400 });
  assert.equal(newerRevStaleMessages.revision, 3);
  assert.equal(newerRevStaleMessages.state, 'waiting');
  assert.deepEqual(newerRevStaleMessages.messages.map(m => m.id), ['m1', 'm2', 'm3']);
  assert.equal(newerRevStaleMessages.room.lastSeq, 3);

  // 5) Standalone top-level helpers also work cleanly without explicit ledger.
  const standalone = reconcileDeliverySnapshot(
    { id: 'd2', revision: 5, state: 'completed', messages: [m1] },
    { id: 'd2', revision: 4, state: 'running', messages: [] },
    { requestedAt: 1000 }
  );
  assert.equal(standalone.revision, 5);
  assert.deepEqual(reconcileMessages([m1], [m1, m2], { requestedAt: 1000 }).messages.map(m => m.id), ['m1', 'm2']);
  assert.equal(checkVanishGuard([m1], [m1]).healed, false);
});

test('createThreadLedger enforces maxEntries bound and api.mjs prevents out-of-order cache clobber', async t => {
  const ledger = createThreadLedger({ maxEntries: 3 });
  ledger.markLiveWrite('k1', 100);
  ledger.markLiveWrite('k2', 200);
  ledger.markLiveWrite('k3', 300);
  ledger.markLiveWrite('k4', 400);
  assert.equal(ledger.lastLiveWrite('k1'), undefined);
  assert.equal(ledger.lastLiveWrite('k2'), 200);
  assert.equal(ledger.lastLiveWrite('k4'), 400);

  invalidateCache();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; invalidateCache(); });

  let resolveOld, resolveNew;
  let callIndex = 0;
  globalThis.fetch = () => new Promise(resolve => {
    const idx = ++callIndex;
    const finish = data => resolve({ ok: true, json: async () => data });
    if (idx === 1) resolveOld = () => finish({ rev: 1 });
    else resolveNew = () => finish({ rev: 2 });
  });

  const pOld = apiWithMeta('/deliveries/cache-race');
  await new Promise(r => setTimeout(r, 5));
  const pNew = apiWithMeta('/deliveries/cache-race');
  resolveNew();
  const newRes = await pNew;
  resolveOld();
  const oldRes = await pOld;

  assert.ok(newRes.requestedAt > oldRes.requestedAt);
  assert.deepEqual(peekCache('/deliveries/cache-race'), { rev: 2 });
  assert.equal(peekCacheMeta('/deliveries/cache-race').requestedAt >= newRes.requestedAt, true);
  // Sanity check standard api() still works.
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
  assert.deepEqual(await api('/health-check'), { ok: true });
});

test('JSDOM room-v2 UI preserves DOM row identity on optimistic send swap and blocks stale in-flight snapshot vanish & room revision regression', { timeout: 15000 }, async t => {
  const dir = mkdtempSync('/tmp/darwin-thread-ledger-ui-');
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  buildSync({
    entryPoints: ['packages/god-ui/room-v2.jsx', 'packages/god-ui/main.jsx'],
    outdir: dir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    loader: { '.css': 'empty' },
  });

  globalThis.__DARWIN_NO_AUTO_MOUNT__ = true;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const originalGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    location: globalThis.location,
    history: globalThis.history,
    DOMParser: globalThis.DOMParser,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    EventSource: globalThis.EventSource,
    fetch: globalThis.fetch,
    webkit: globalThis.webkit,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    location: dom.window.location,
    history: dom.window.history,
    DOMParser: dom.window.DOMParser,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: cb => { cb(0); return 0; },
  });
  dom.window.scrollTo = () => {};

  const eventSources = [];
  class FakeEventSource {
    constructor() { this.listeners = new Map(); eventSources.push(this); }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    emit(type, data) { this.listeners.get(type)?.({ data: JSON.stringify(data) }); }
    close() {}
  }
  globalThis.EventSource = FakeEventSource;

  const { createRoot } = await import('react-dom/client');
  const { Room2Delivery } = await import(pathToFileURL(join(dir, 'room-v2.mjs')));
  const { App } = await import(pathToFileURL(join(dir, 'main.mjs')));
  let activeRoot = createRoot(document.getElementById('root'));

  t.after(async () => {
    await act(async () => activeRoot.unmount());
    delete globalThis.__DARWIN_NO_AUTO_MOUNT__;
    Object.assign(globalThis, originalGlobals);
    dom.window.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const violations = [];
  const ledger = createThreadLedger({ onVanishGuard: v => violations.push(v) });

  const initialMsg = {
    id: 'msg-1',
    seq: 1,
    senderKind: 'member',
    senderName: 'coordinator',
    kind: 'brief',
    body: '初始化任务目标',
    mentions: ['dev'],
    createdAt: Date.now() - 5000,
  };

  let releaseStaleMessagesFetch;
  let releasePost;
  let messagesCallCount = 0;
  let roomCallCount = 0;
  let capturedPostBody = null;
  let serverConfirmedMessages = [initialMsg];
  let nextPostBehavior = 'hold';
  let staleRoomMode = false;

  globalThis.fetch = (url, options) => {
    if (url.startsWith('/api/deliveries/r-ledger/room2/messages') && options?.method === 'POST') {
      capturedPostBody = JSON.parse(options.body);
      if (nextPostBehavior === 'reject_400') {
        return Promise.resolve({
          ok: false,
          status: 400,
          json: async () => ({ error: { code: 'invalid_message', message: '消息格式无效' } }),
        });
      }
      if (nextPostBehavior === 'connection_lost') {
        return Promise.reject(new Error('network down'));
      }
      if (nextPostBehavior === 'confirm_retry') {
        const confirmed = {
          id: 'srv-msg-4',
          seq: 4,
          senderKind: 'user',
          senderName: 'user',
          kind: 'chat',
          body: capturedPostBody.text,
          mentions: capturedPostBody.mentions,
          createdAt: Date.now(),
        };
        serverConfirmedMessages = [...serverConfirmedMessages, confirmed];
        return Promise.resolve({
          ok: true,
          json: async () => ({ id: confirmed.id, seq: confirmed.seq, woken: ['coordinator'], queued: [] }),
        });
      }
      return new Promise(resolve => {
        releasePost = () => {
          const confirmed = {
            id: 'srv-msg-2',
            seq: 2,
            senderKind: 'user',
            senderName: 'user',
            kind: 'chat',
            body: capturedPostBody.text,
            mentions: capturedPostBody.mentions,
            createdAt: Date.now(),
          };
          serverConfirmedMessages = [initialMsg, confirmed];
          resolve({
            ok: true,
            json: async () => ({ id: confirmed.id, seq: confirmed.seq, woken: ['coordinator'], queued: [] }),
          });
        };
      });
    }
    if (url.startsWith('/api/deliveries/r-ledger/room2/messages')) {
      messagesCallCount += 1;
      const afterSeq = Number(new URL(url, 'http://localhost').searchParams.get('afterSeq') || 0);
      if (messagesCallCount === 1) {
        // Hold the initial full fetch (afterSeq=0) in-flight so it resolves AFTER the user submits an optimistic message!
        return new Promise(resolve => {
          releaseStaleMessagesFetch = () => resolve({
            ok: true,
            json: async () => ({ messages: [initialMsg], nextCursor: null }),
          });
        });
      }
      // Subsequent fetches return bare server rows (without requestKey), honoring afterSeq just like the real backend.
      return Promise.resolve({
        ok: true,
        json: async () => ({
          messages: serverConfirmedMessages.filter(m => m.seq > afterSeq),
          nextCursor: null,
        }),
      });
    }
    if (url === '/api/deliveries/r-ledger/room2') {
      roomCallCount += 1;
      if (staleRoomMode) {
        // Simulate a stale/regressed lower-revision room2 snapshot arriving on refresh.
        return Promise.resolve({
          ok: true,
          json: async () => ({
            roomId: 'r-ledger',
            title: '旧版标题不应覆盖',
            state: 'active',
            revision: 2,
            lastSeq: 1,
            members: [{ name: 'coordinator', role: 'coordinator', backend: 'codex', state: 'idle' }],
            asks: [],
          }),
        });
      }
      if (roomCallCount === 1) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            roomId: 'r-ledger',
            title: '初始标题',
            state: 'active',
            revision: 2,
            lastSeq: 1,
            members: [{ name: 'coordinator', role: 'coordinator', backend: 'codex', state: 'idle' }],
            asks: [],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          roomId: 'r-ledger',
          title: '最新房间标题 v4',
          state: 'active',
          revision: 4,
          lastSeq: 2,
          members: [{ name: 'coordinator', role: 'coordinator', backend: 'codex', state: 'working' }],
          asks: [{ askId: 'ask-4', version: 1, kind: 'question', status: 'open', title: '确认方案 A', from: 'coordinator', options: [{ id: 'a', label: '方案 A' }] }],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  };

  const baseDelivery = {
    id: 'r-ledger',
    revision: 1,
    executionMode: 'room/v2',
    title: '初始标题',
    project: 'p',
    state: 'running',
    room: { roomId: 'r-ledger', title: '初始标题', state: 'active', revision: 1, lastSeq: 1 },
    members: [{ name: 'coordinator', role: 'coordinator', backend: 'codex', state: 'idle' }],
    messages: [initialMsg],
  };

  await act(async () => activeRoot.render(React.createElement(Room2Delivery, {
    delivery: baseDelivery,
    ledger,
    refresh() {},
    back() {},
    perform: fn => fn(),
  })));

  // Wait > 2ms so user send happens strictly after initial stale fetch's requestedAt.
  await new Promise(r => setTimeout(r, 10));

  // User types and submits a message while the initial fetch is STILL in flight.
  const textarea = document.querySelector('.room2-composer textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, '@coordinator 请立即推进');
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });

  const submitBtn = [...document.querySelectorAll('.room2-composer button[type="submit"]')][0];
  await act(async () => submitBtn.click());

  // Optimistic message MUST appear immediately with stable data-send-key === requestKey!
  assert.ok(capturedPostBody?.requestKey);
  const rk = capturedPostBody.requestKey;
  const optimisticRow = document.querySelector(`article[data-send-key="${rk}"]`);
  assert.ok(optimisticRow, 'optimistic row rendered with requestKey sendKey');
  assert.equal(optimisticRow.dataset.pending, 'true');
  assert.match(optimisticRow.textContent, /发送中.*请立即推进/);
  assert.equal(document.querySelectorAll('.room2-msg').length, 2);

  // Stale in-flight full fetch (requested BEFORE send) resolves now with ONLY [msg-1] -> optimistic row MUST NOT vanish!
  await act(async () => {
    releaseStaleMessagesFetch();
    await new Promise(r => setTimeout(r, 10));
  });
  assert.equal(document.querySelectorAll('.room2-msg').length, 2);
  assert.equal(document.querySelector(`article[data-send-key="${rk}"]`), optimisticRow, 'DOM node preserved across stale fetch');

  // Now POST confirms with { id: 'srv-msg-2', seq: 2 } AND triggers revision-4 refresh!
  await act(async () => {
    releasePost();
    await new Promise(r => setTimeout(r, 20));
  });

  // Verify exact DOM element survived optimistic -> server-confirmed -> bare refetch swap WITHOUT remounting or duplicating!
  const confirmedRow = document.querySelector(`article[data-send-key="${rk}"]`);
  assert.equal(confirmedRow, optimisticRow, 'exact same DOM <article> node reused across optimistic->confirmed swap');
  assert.equal(confirmedRow.dataset.pending, undefined);
  assert.match(confirmedRow.textContent, /#2.*请立即推进/);
  assert.equal(document.querySelectorAll('.room2-msg').length, 2);
  assert.match(document.body.textContent, /最新房间标题 v4/);
  assert.match(document.body.textContent, /确认方案 A/);

  // Trigger manual refresh returning a stale lower-revision room2 snapshot (rev 2 < rev 4) -> MUST NOT revert!
  staleRoomMode = true;
  const refreshBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '刷新消息');
  assert.ok(refreshBtn);
  await act(async () => {
    refreshBtn.click();
    await new Promise(r => setTimeout(r, 20));
  });
  assert.match(document.body.textContent, /最新房间标题 v4/);
  assert.match(document.body.textContent, /确认方案 A/);
  assert.doesNotMatch(document.body.textContent, /旧版标题不应覆盖/);

  // Incremental server arrival (afterSeq > 0) must call markLiveWrite so stale pre-arrival full snapshots cannot drop it
  // and VanishGuard protects it against accidental drops.
  const preArrivalRequestedAt = Date.now() - 5;
  const incrementalReply = {
    id: 'srv-msg-inc-3',
    seq: 3,
    senderKind: 'member',
    senderName: 'coordinator',
    kind: 'chat',
    body: '协调员增量推送回复',
    mentions: ['user'],
    createdAt: Date.now(),
  };
  serverConfirmedMessages = [...serverConfirmedMessages, incrementalReply];
  await act(async () => {
    refreshBtn.click();
    await new Promise(r => setTimeout(r, 20));
  });
  assert.equal(document.querySelectorAll('.room2-msg').length, 3);
  assert.match(document.querySelector('.room2-board-stream').textContent, /协调员增量推送回复/);
  assert.ok(ledger.lastLiveWrite(incrementalReply) >= preArrivalRequestedAt, 'incremental message recorded in liveWrites');
  // Stale authoritative full snapshot requested BEFORE the incremental arrival MUST preserve incrementalReply.
  const staleFullReconcile = ledger.reconcileMessages(
    serverConfirmedMessages,
    serverConfirmedMessages.slice(0, 2),
    { requestedAt: preArrivalRequestedAt, reason: 'snapshot', authoritative: true }
  );
  assert.deepEqual(staleFullReconcile.messages.map(m => m.id), ['msg-1', 'srv-msg-2', 'srv-msg-inc-3']);
  assert.deepEqual(staleFullReconcile.dropped, []);
  // VanishGuard MUST detect and self-heal an accidental drop of the incrementally-synced message.
  const vanishCheck = ledger.checkVanishGuard(
    serverConfirmedMessages,
    serverConfirmedMessages.slice(0, 2),
    { source: 'incremental-drop-regression' }
  );
  assert.equal(vanishCheck.healed, true);
  assert.deepEqual(vanishCheck.lost.map(m => m.id), ['srv-msg-inc-3']);
  assert.equal(violations.length, 1);
  violations.length = 0;

  // Confirmed 400 rejection removes failed optimistic bubble cleanly without triggering VanishGuard.
  nextPostBehavior = 'reject_400';
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, '会被服务端拒绝');
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    submitBtn.click();
    await new Promise(r => setTimeout(r, 15));
  });
  assert.equal(document.querySelectorAll('.room2-msg').length, 3);
  assert.doesNotMatch(document.querySelector('.room2-board-stream').textContent, /会被服务端拒绝/);
  assert.match(document.body.textContent, /消息格式无效/);

  // Uncertain network error keeps single pending bubble and retry reuses exact requestKey & DOM node with zero duplicate.
  nextPostBehavior = 'connection_lost';
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, '@coordinator 断网重试消息');
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    submitBtn.click();
    await new Promise(r => setTimeout(r, 15));
  });
  const retryKey = capturedPostBody.requestKey;
  const pendingRetryRow = document.querySelector(`article[data-send-key="${retryKey}"]`);
  assert.ok(pendingRetryRow);
  assert.equal(document.querySelectorAll('.room2-msg').length, 4);
  nextPostBehavior = 'confirm_retry';
  const retryBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '用原请求键重试');
  assert.ok(retryBtn);
  await act(async () => {
    retryBtn.click();
    await new Promise(r => setTimeout(r, 20));
  });
  assert.equal(capturedPostBody.requestKey, retryKey);
  assert.equal(document.querySelector(`article[data-send-key="${retryKey}"]`), pendingRetryRow);
  assert.equal(document.querySelectorAll('.room2-msg').length, 4);
  assert.match(pendingRetryRow.textContent, /#4.*断网重试消息/);
  assert.equal(violations.length, 0);

  // Finally verify App (main.jsx): SSE 'reset' suppresses turn-completion desktop notifications, whereas 'change' delivers them,
  // AND stale lower-revision GET /deliveries/:id cannot overwrite higher-revision detail!
  const desktopNotifications = [];
  globalThis.webkit = {
    messageHandlers: {
      godNotifications: {
        postMessage(payload) {
          if (payload.kind === 'status') {
            window.dispatchEvent(new dom.window.CustomEvent('god-notifications', { detail: true }));
          } else if (payload.kind === 'notify') {
            desktopNotifications.push(payload);
          }
        },
      },
    },
  };

  let deliveryState = 'running';
  let deliveryRev = 1;
  let detailRev = 5;
  let detailTitle = '高版本交付 v5';
  globalThis.fetch = async url => {
    const ok = value => ({ ok: true, json: async () => value });
    if (url === '/api/session') return ok({ csrf: 'c1', eventCursor: 0 });
    if (url === '/api/projects') return ok({ projects: [], defaultRoot: '', sources: [] });
    if (url === '/api/agents') return ok({ backends: [], defaultAgent: 'codex' });
    if (url === '/api/deliveries') {
      return ok({
        deliveries: [{
          id: 'd-sse',
          title: 'SSE 语义守卫',
          project: 'p',
          stage: 'room',
          revision: deliveryRev,
          state: deliveryState,
          summary: deliveryState === 'completed' ? '已完成' : '运行中',
        }],
      });
    }
    if (url === '/api/deliveries/d-detail') {
      return ok({
        id: 'd-detail',
        revision: detailRev,
        executionMode: 'room/v2',
        title: detailTitle,
        project: 'p',
        state: 'running',
        room: { roomId: 'd-detail', title: detailTitle, state: 'active', revision: detailRev, lastSeq: 1 },
        members: [],
        messages: [initialMsg],
      });
    }
    if (url.startsWith('/api/deliveries/d-detail/room2/messages')) {
      return ok({ messages: [initialMsg], nextCursor: null });
    }
    if (url === '/api/deliveries/d-detail/room2') {
      return ok({ roomId: 'd-detail', title: detailTitle, state: 'active', revision: detailRev, lastSeq: 1, members: [], asks: [] });
    }
    return ok({});
  };

  dom.reconfigure({ url: 'http://localhost/' });
  await act(async () => activeRoot.render(React.createElement(App)));
  await new Promise(r => setTimeout(r, 20));
  const es = eventSources.at(-1);
  assert.ok(es);
  assert.equal(desktopNotifications.length, 0);

  // Emit SSE 'reset' followed immediately by a coalesced 'change' inside the 100ms debounce window
  // while delivery flipped to 'completed' -> sticky 'reset' MUST NOT fire turn-completion notification!
  deliveryState = 'completed';
  deliveryRev = 2;
  await act(async () => {
    es.emit('reset', {});
    await new Promise(r => setTimeout(r, 10));
    es.emit('change', { deliveryId: 'd-sse' });
    await new Promise(r => setTimeout(r, 150));
  });
  assert.equal(desktopNotifications.length, 0, 'SSE reset + coalesced change within debounce window must stay reset');

  // After the reset batch settles, a standalone genuine SSE 'change' with a new attention state fires normally!
  deliveryState = 'waiting';
  deliveryRev = 3;
  await act(async () => {
    es.emit('change', { deliveryId: 'd-sse' });
    await new Promise(r => setTimeout(r, 150));
  });
  assert.equal(desktopNotifications.length, 1);
  assert.equal(desktopNotifications[0].deliveryId, 'd-sse');

  // Verify App detail view blocks lower-revision GET /deliveries/:id regression!
  dom.reconfigure({ url: 'http://localhost/?delivery=d-detail' });
  await act(async () => activeRoot.unmount());
  activeRoot = createRoot(document.getElementById('root'));
  await act(async () => activeRoot.render(React.createElement(App)));
  await new Promise(r => setTimeout(r, 25));
  assert.match(document.body.textContent, /高版本交付 v5/);

  // Server returns regressed rev 2 on next SSE change -> reconcileDeliverySnapshot keeps rev 5!
  detailRev = 2;
  detailTitle = '低版本旧快照 v2';
  const es2 = eventSources.at(-1);
  await act(async () => {
    es2.emit('change', { deliveryId: 'd-detail' });
    await new Promise(r => setTimeout(r, 150));
  });
  assert.match(document.body.textContent, /高版本交付 v5/);
  assert.doesNotMatch(document.body.textContent, /低版本旧快照 v2/);
});
