import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
import { defaultMembers } from '../packages/god-workflow/room/team.mjs';

async function fixture(t) {
  const f = workbenchFixture(t);
  for (const agent of f.agents) {
    agent.configuredModel = async (_cwd, model) => model ?? 'fixture-model';
    agent.resolveModel = async (_id, model) => model;
    agent.assertExecutionEnded = async () => {};
  }
  const server = new WorkbenchServer({ gateway: f.gateway, assets: f.repo });
  await server.start(); t.after(() => server.close());
  const send = async (path, body, headers = {}) => {
    const res = await fetch(server.origin + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, headers: res.headers, data: await res.json() };
  };
  const ticket = await send('/api/tickets', {}, { Authorization: 'Bearer ' + server.bootstrap });
  const paired = await send('/api/pair', { ticket: new URL(ticket.data.url).hash.slice(8) }, { Origin: server.origin });
  const auth = { Origin: server.origin, Cookie: paired.headers.get('set-cookie').split(';')[0], 'X-God-Csrf': paired.data.csrf };
  const api = (path, body) => send(path, body, auth);
  const request = { projectId: 'p', objectId: '42', type: 'story', templateId: 'default', templateRevision: 0 };
  return { ...f, server, send, auth, api, request };
}

test('retired room start replays a persisted receipt without dispatch and keeps room/task reads', async t => {
  const f = await fixture(t);
  const p = await f.w.rooms.prepare(f.request);
  const input = { ...f.request, prepareHash: p.prepareHash, requestKey: 'public-room-start', notifyFeishu: false };
  assert.equal((await f.send('/api/rooms/start', input, { ...f.auth, 'X-God-Csrf': 'bad' })).status, 403);
  assert.equal(f.w.db.all('delivery').length, 0);
  const started = await f.w.rooms.start(input);
  await f.w.idle(); const id = started.deliveryId, original = f.calls.filter(c => c.method === 'start').length;
  const replay = await f.api('/api/rooms/start', input); await f.w.idle();
  assert.equal(replay.status, 200); assert.equal(replay.data.duplicate, true);
  assert.equal(replay.data.deliveryId, id); assert.equal(f.calls.filter(c => c.method === 'start').length, original);
  assert.equal((await f.api('/api/rooms/start', { ...input, notifyFeishu: true })).status, 409);
  const room = await f.api('/api/rooms/' + started.roomId); assert.equal(room.data.activeDeliveryId, id); assert.equal(room.data.sourceKey, undefined);
  const detail = await f.api('/api/deliveries/' + id + '/room'); assert.equal(detail.data.frozen, true); assert.equal(detail.data.members.length, 3); assert.equal(detail.data.teamSnapshot, undefined); assert.equal(detail.data.authGeneration, undefined);
  f.w.rooms.templates.save({ id: 'default', expectedRevision: 0, name: 'Edited template', members: defaultMembers('claude'), requestKey: 'edit-frozen-template' });
  assert.ok(f.w.roomRunner.row(id).teamSnapshot.members.every(m => m.backend === 'codex'));
  assert.equal((await f.api('/api/deliveries/' + id + '/room/team', { members: defaultMembers('claude') })).status, 404);
  for (let n = 0; n < 3; n++) f.w.db.create('roomTask', { id: 'task-' + n, deliveryId: id, stage: 'analyze', memberId: 'developer', kind: 'analysis', objective: 'Task ' + n, dependencies: [], state: 'planned', createdAt: n, internalSecret: 'not-public' });
  const first = await f.api('/api/deliveries/' + id + '/room/tasks?limit=2'); assert.equal(first.data.tasks.length, 2); assert.ok(first.data.nextCursor); assert.equal(JSON.stringify(first.data).includes('not-public'), false);
  const second = await f.api('/api/deliveries/' + id + '/room/tasks?limit=2&afterId=' + first.data.nextCursor); assert.equal(second.data.tasks.length, 1);
  assert.equal((await f.api('/api/deliveries/' + id + '/room/tasks?limit=101')).status, 400);
  assert.equal((await f.api('/api/room-templates?unknown=1')).status, 400);
});

test('retired v1 creation and template writes return 410 without side effects', async t => {
  const f = await fixture(t);
  const message = '旧版团队小黑屋已停用，请改用新版 Swarm 小黑屋发起协作。';
  for (const [path, body, expected] of [
    ['/api/rooms/prepare', f.request, message],
    ['/api/rooms/start', { ...f.request, requestKey: 'reject-room-start' }, message],
    ['/api/rooms/start', { requestKey: 42 }, message],
    ['/api/room-templates', { name: 'new', members: defaultMembers(), requestKey: 'new-template' }, '旧版团队模板已停用，请改用新版 Swarm 小黑屋。'],
  ]) {
    const { status, data } = await f.api(path, body);
    assert.equal(status, 410);
    assert.deepEqual(data.error, { code: 'room_v1_retired', message: expected, retryAutomatically: false });
  }
  for (const kind of ['roomTemplate', 'room', 'delivery', 'operation']) assert.equal(f.w.db.all(kind).length, 0);
  assert.equal(f.calls.length, 0);
});

test('room message save receipt and query use explicit recipient, current revision and strict public shape', async t => {
  const f = await fixture(t), p = await f.w.rooms.prepare(f.request);
  const started = await f.w.rooms.start({ ...f.request, prepareHash: p.prepareHash, requestKey: 'message-room-start' });
  await f.w.idle(); const id = started.deliveryId, d = f.w.roomRunner.row(id);
  const input = { requestKey: 'named-room-message', expectedRevision: d.revision, recipientId: 'developer', text: '当前进度？' };
  const saved = await f.api('/api/deliveries/' + id + '/room/messages', input); assert.equal(saved.status, 200); assert.equal(saved.data.state, 'saved');
  assert.deepEqual((await f.api('/api/deliveries/' + id + '/room/messages', input)).data, saved.data);
  const rows = await f.api('/api/deliveries/' + id + '/room/messages?afterSeq=0&limit=1'); assert.equal(rows.data.messages[0].recipientId, 'developer');
  assert.equal((await f.api('/api/deliveries/' + id + '/room/messages', { ...input, requestKey: 'old-page-message', text: 'other' })).status, 409);
  assert.equal((await f.api('/api/deliveries/' + id + '/room/messages', { ...input, executionMode: 'write' })).status, 400);
});
