import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchServer, deliveryView } from '../packages/god-core/http.mjs';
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

test('room inspection result projects only file location and image, never the internal intent or blob',()=>{
 const file={repoIndex:1,path:'src/report.mjs',image:'after'},internal={intentId:'internal',files:[{...file,cwd:'/fixture/worktree',afterBlob:'internal'}]};
 const row={executionMode:'room/v1',roomIntegrationObservation:internal};
 assert.deepEqual(deliveryView(row).roomIntegrationObservation,{files:[file]});assert.equal(deliveryView({...row,executionMode:undefined}).roomIntegrationObservation,undefined);
});

test('paired room public start freezes team, dispatches once and exposes bounded room/task DTOs', async t => {
  const f = await fixture(t);
  const p = await f.api('/api/rooms/prepare', f.request);
  assert.equal(p.status, 200); assert.equal(p.data.canStart, true);
  const input = { ...f.request, prepareHash: p.data.prepareHash, requestKey: 'public-room-start', notifyFeishu: false };
  assert.equal((await f.send('/api/rooms/start', input, { ...f.auth, 'X-God-Csrf': 'bad' })).status, 403);
  assert.equal(f.w.db.all('delivery').length, 0);
  const started = await f.api('/api/rooms/start', input); assert.equal(started.status, 200, JSON.stringify(started.data));
  await f.w.idle(); const id = started.data.deliveryId, original = f.calls.filter(c => c.method === 'start').length;
  const replay = await f.api('/api/rooms/start', input); await f.w.idle();
  assert.equal(replay.data.deliveryId, id); assert.equal(f.calls.filter(c => c.method === 'start').length, original);
  assert.equal((await f.api('/api/rooms/start', { ...input, notifyFeishu: true })).status, 409);
  const room = await f.api('/api/rooms/' + started.data.roomId); assert.equal(room.data.activeDeliveryId, id); assert.equal(room.data.sourceKey, undefined);
  const detail = await f.api('/api/deliveries/' + id + '/room'); assert.equal(detail.data.frozen, true); assert.equal(detail.data.members.length, 3); assert.equal(detail.data.teamSnapshot, undefined); assert.equal(detail.data.authGeneration, undefined);
  await f.api('/api/room-templates', { id: 'default', expectedRevision: 0, name: 'Edited template', members: defaultMembers('claude'), requestKey: 'edit-frozen-template' });
  assert.ok(f.w.roomRunner.row(id).teamSnapshot.members.every(m => m.backend === 'codex'));
  assert.equal((await f.api('/api/deliveries/' + id + '/room/team', { members: defaultMembers('claude') })).status, 404);
  for (let n = 0; n < 3; n++) f.w.db.create('roomTask', { id: 'task-' + n, deliveryId: id, stage: 'analyze', memberId: 'developer', kind: 'analysis', objective: 'Task ' + n, dependencies: [], state: 'planned', createdAt: n, internalSecret: 'not-public' });
  const first = await f.api('/api/deliveries/' + id + '/room/tasks?limit=2'); assert.equal(first.data.tasks.length, 2); assert.ok(first.data.nextCursor); assert.equal(JSON.stringify(first.data).includes('not-public'), false);
  const second = await f.api('/api/deliveries/' + id + '/room/tasks?limit=2&afterId=' + first.data.nextCursor); assert.equal(second.data.tasks.length, 1);
  assert.equal((await f.api('/api/deliveries/' + id + '/room/tasks?limit=101')).status, 400);
  assert.equal((await f.api('/api/room-templates?unknown=1')).status, 400);
});

test('room start rejects stale teams, unsupported members and hidden privilege fields before side effects', async t => {
  const f = await fixture(t), p = await f.api('/api/rooms/prepare', f.request);
  const input = { ...f.request, prepareHash: p.data.prepareHash, requestKey: 'reject-room-start' };
  assert.equal((await f.api('/api/rooms/start', { ...input, activeAttemptId: 'fake' })).status, 400);
  assert.equal((await f.api('/api/rooms/start', { ...input, members: defaultMembers().map(m => ({ ...m, backend: 'pi' })) })).status, 400);
  await f.api('/api/room-templates', { id: 'default', expectedRevision: 0, name: 'new', members: defaultMembers(), requestKey: 'changed-before-start' });
  assert.equal((await f.api('/api/rooms/start', input)).status, 409);
  assert.equal(f.w.db.all('delivery').length, 0); assert.equal(f.calls.length, 0);
});

test('room message save receipt and query use explicit recipient, current revision and strict public shape', async t => {
  const f = await fixture(t), p = await f.api('/api/rooms/prepare', f.request);
  const started = await f.api('/api/rooms/start', { ...f.request, prepareHash: p.data.prepareHash, requestKey: 'message-room-start' });
  await f.w.idle(); const id = started.data.deliveryId, d = f.w.roomRunner.row(id);
  const input = { requestKey: 'named-room-message', expectedRevision: d.revision, recipientId: 'developer', text: '当前进度？' };
  const saved = await f.api('/api/deliveries/' + id + '/room/messages', input); assert.equal(saved.status, 200); assert.equal(saved.data.state, 'saved');
  assert.deepEqual((await f.api('/api/deliveries/' + id + '/room/messages', input)).data, saved.data);
  const rows = await f.api('/api/deliveries/' + id + '/room/messages?afterSeq=0&limit=1'); assert.equal(rows.data.messages[0].recipientId, 'developer');
  assert.equal((await f.api('/api/deliveries/' + id + '/room/messages', { ...input, requestKey: 'old-page-message', text: 'other' })).status, 409);
  assert.equal((await f.api('/api/deliveries/' + id + '/room/messages', { ...input, executionMode: 'write' })).status, 400);
});
