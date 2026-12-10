import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

test('blocked, needs-decision and paused deliveries can be cancelled and started again', async t => {
  const { w, start, finish } = workbenchFixture(t);
  let delivery = await start();
  for (const [state, result] of [
    ['blocked', { status: 'failed' }],
    ['needs_decision', { questions: [{ id: 'scope', text: '确认范围', options: [] }] }],
    ['paused', { status: 'interrupted' }],
  ]) {
    delivery = await finish(delivery.id, result);
    assert.equal(delivery.state, state);
    assert.ok(delivery.availableActions.some(action => action.id === 'cancel' && action.expectedRevision === delivery.revision));
    const cancelled = await w.cancel(delivery.id, delivery.revision);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.active, false);
    assert.ok(!cancelled.availableActions.some(action => action.id === 'cancel'));
    assert.equal((await w.cancel(cancelled.id, cancelled.revision)).revision, cancelled.revision);
    delivery = await start();
    assert.notEqual(delivery.id, cancelled.id);
    assert.equal(delivery.sourceKey, cancelled.sourceKey);
  }
});

test('cancellation rejects stale revisions, completed deliveries and busy releases', async t => {
  const { w, start, finish } = workbenchFixture(t);
  const started = await start();
  const paused = await finish(started.id, { status: 'interrupted' });
  await assert.rejects(w.cancel(paused.id, started.revision), { code: 'stale_action' });

  let release = w.db.create('release', { deliveryId: paused.id, state: 'prepared', steps: [] });
  for (const state of ['submitting', 'unknown', 'running', 'approval_required', 'finalizing', 'accepting']) {
    release = w.db.update('release', release.id, release.revision, { state });
    await assert.rejects(w.cancel(paused.id, paused.revision), { code: 'release_busy' });
    assert.equal(w.view(paused.id).revision, paused.revision);
    assert.equal(w.db.get('release', release.id).state, state);
  }
  w.db.update('release', release.id, release.revision, { state: 'verified' });
  const completed = w.update(paused.id, { state: 'completed', active: false });
  await assert.rejects(w.cancel(completed.id, completed.revision), { code: 'already_completed' });
  assert.ok(!w.view(completed.id).availableActions.some(action => action.id === 'cancel'));
});

test('paired HTTP cancellation closes a room delivery and serves the built finch PNG', async t => {
  const { w, gateway, agents, store } = workbenchFixture(t);
  for (const agent of agents) {
    agent.configuredModel = async (_cwd, model) => model ?? 'fixture-model';
    agent.resolveModel = async (_id, model) => model;
  }
  const request = { projectId: 'p', objectId: '42', type: 'story', templateId: 'default', templateRevision: 0 };
  const { prepareHash } = await w.rooms.prepare(request);
  const { deliveryId } = await w.rooms.start({ ...request, prepareHash, requestKey: 'room-to-cancel' });
  await w.idle();
  const d = w.view(deliveryId);
  const attempt = w.db.get('attempt', d.activeAttemptId);
  assert.equal(store.runRecord(attempt.runId).state, 'running');
  assert.ok(d.availableActions.some(action => action.id === 'cancel' && action.expectedRevision === d.revision));
  const pending = w.db.create('roomTask', { deliveryId, state: 'planned' });
  const accepted = w.db.create('roomTask', { deliveryId, state: 'accepted' });
  const release = w.db.create('release', { kind: 'deploy', deliveryId, state: 'prepared' });

  const server = new WorkbenchServer({ gateway, assets: fileURLToPath(new URL('../dist/workbench', import.meta.url)) });
  await server.start();
  t.after(() => server.close());
  const tickets = await fetch(server.origin + '/api/tickets', { method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap } });
  assert.equal(tickets.status, 200);
  const ticket = new URL((await tickets.json()).url).hash.slice('#ticket='.length);
  const headers = { Origin: server.origin, 'Content-Type': 'application/json' };
  const paired = await fetch(server.origin + '/api/pair', { method: 'POST', headers, body: JSON.stringify({ ticket }) });
  assert.equal(paired.status, 200);
  headers.Cookie = paired.headers.get('set-cookie').split(';')[0];
  headers['X-God-Csrf'] = (await paired.json()).csrf;

  const path = server.origin + '/api/deliveries/' + deliveryId + '/actions';
  const action = { action: 'cancel', expectedRevision: d.revision };
  const invalid = await fetch(path, { method: 'POST', headers, body: JSON.stringify({ ...action, unknown: true }) });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'invalid_request');
  const response = await fetch(path, { method: 'POST', headers, body: JSON.stringify(action) });
  const cancelled = await response.json();
  assert.equal(response.status, 200, JSON.stringify(cancelled));
  assert.equal(cancelled.state, 'cancelled');
  assert.ok(!cancelled.availableActions.some(action => action.id === 'cancel'));
  const row = w.roomRunner.row(deliveryId);
  assert.equal(row.active, false);
  assert.equal(row.activeAttemptId, null);
  assert.deepEqual(row.teamSnapshot, d.teamSnapshot);
  assert.equal(w.db.get('attempt', attempt.id).active, false);
  assert.equal(store.runRecord(attempt.runId).state, 'cancelled');
  assert.equal(store.runRecord(attempt.runId).executionEnded, true);
  assert.equal(w.db.get('roomTask', pending.id).state, 'cancelled');
  assert.equal(w.db.get('roomTask', accepted.id).state, 'accepted');
  assert.equal(w.db.get('release', release.id).state, 'cancelled');
  assert.equal(w.db.get('release', release.id).error, '任务已取消。');

  const icon = await fetch(server.origin + '/darwin-finch.png');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const { format, width, height, hasAlpha } = await sharp(Buffer.from(await icon.arrayBuffer())).metadata();
  assert.deepEqual({ format, width, height, hasAlpha }, { format: 'png', width: 64, height: 64, hasAlpha: true });
});
