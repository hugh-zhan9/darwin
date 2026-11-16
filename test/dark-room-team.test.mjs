import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultMembers, validateMembers, memberAccess, resolveTeam } from '../packages/god-workflow/room/team.mjs';
import { RoomTemplates } from '../packages/god-workflow/room/templates.mjs';
import { RoomPreparation } from '../packages/god-workflow/room/prepare.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

const agents = () => new Map(['codex', 'claude'].map(id => [id, { available: true, capabilities: { inspect: true }, resolveModel: async (_id, model) => model, configuredModel: async (_cwd, requested) => requested ?? `${id}-explicit-v1` }]));
const code = expected => error => error.code === expected;

test('team shape accepts same-backend, mixed-backend, custom roles and exactly 16 members', () => {
  const members = defaultMembers();
  assert.equal(validateMembers(members).length, 3);
  members[2].backend = 'claude';
  for (let i = 3; i < 16; i++) members.push({ ...members[1], memberId: `designer-${i}`, profile: 'observer', roleLabel: '设计师' });
  assert.equal(validateMembers(members).length, 16);
  assert.throws(() => validateMembers([...members, { ...members[1], memberId: 'overflow' }]), code('invalid_team'));
});

test('empty, duplicate, missing required roles, pi, invalid models and native identity fields are refused', () => {
  const base = defaultMembers();
  const invalid = [[], [base[0]], [base[1]], [base[0], base[0], base[2]], base.map(m => ({ ...m, profile: 'developer' })), base.map(m => ({ ...m, backend: 'pi' })), base.map(m => ({ ...m, model: '' })), base.map(m => ({ ...m, sessionId: 'injected' })), base.map(m => ({ ...m, profile: 'admin' })), base.map(m => ({ ...m, responsibilities: '' }))];
  for (const members of invalid) assert.throws(() => validateMembers(members), code('invalid_team'));
});

test('custom labels cannot grant write or self review; independent members may share backend', () => {
  const [coordinator, developer, reviewer] = defaultMembers();
  coordinator.roleLabel = '开发和管理员';
  for (const purpose of ['implementation', 'repair', 'test', 'review']) assert.throws(() => memberAccess(coordinator, purpose), code('role_forbidden'));
  assert.throws(() => memberAccess(developer, 'review'), code('role_forbidden'));
  assert.throws(() => memberAccess(reviewer, 'implementation'), code('role_forbidden'));
  assert.equal(memberAccess(coordinator, 'coordinate'), 'inspect');
  assert.equal(memberAccess(developer, 'analysis'), 'inspect');
  assert.equal(memberAccess(developer, 'test'), 'write');
  assert.equal(memberAccess(reviewer, 'review'), 'inspect');
  assert.notEqual(developer.memberId, reviewer.memberId);
});

test('effective models are resolved before freeze; missing defaults and mutable aliases never pretend to be frozen', async () => {
  const a = agents(), members = defaultMembers(); members[2].backend = 'claude';
  const first = await resolveTeam(members, a, '/repo');
  assert.equal(first.missing.length, 0);
  assert.deepEqual(first.members.map(m => m.model), ['codex-explicit-v1', 'codex-explicit-v1', 'claude-explicit-v1']);
  a.get('claude').configuredModel = async () => null;
  assert.deepEqual((await resolveTeam(members, a)).missing.map(m => m.memberId), ['reviewer']);
  a.get('claude').configuredModel = async (_cwd, requested) => requested ?? 'claude-pinned-v2';
  assert.equal((await resolveTeam(members, a)).members[2].model, 'claude-pinned-v2');
  assert.equal(first.members[2].model, 'claude-explicit-v1');
  a.get('codex').configuredModel = async (_cwd, requested) => requested ?? null;
  assert.equal((await resolveTeam(members, a)).missing.length, 2);
  for (const m of members) m.model = 'explicit-member-model';
  assert.equal((await resolveTeam(members, a)).missing.length, 0);
  a.get('codex').capabilities.inspect = false;
  assert.equal((await resolveTeam(members, a)).missing[0].code, 'agent_unavailable');
});

test('template edits have CAS and idempotency, preserve default and return bounded DTOs', t => {
  const f = workbenchFixture(t), templates = new RoomTemplates(f.w), members = defaultMembers();
  const input = { requestKey: 'template-save', name: '团队', members };
  const created = templates.save(input);
  assert.deepEqual(templates.save(input), created);
  assert.throws(() => templates.save({ ...input, name: '其他' }), code('idempotency_conflict'));
  const update = { ...input, id: created.id, expectedRevision: created.revision, requestKey: 'template-edit', name: '编辑' };
  assert.equal(templates.save(update).revision, 1);
  assert.throws(() => templates.save({ ...update, requestKey: 'stale-template-edit' }), code('stale_action'));
  assert.equal(templates.get(created.id).name, '编辑');
  assert.equal(templates.list({ limit: 1 }).items.length, 1);
  const cursor = templates.list({ limit: 1 }).nextCursor;
  assert.equal(templates.list({ limit: 1, cursor }).items.length, 1);
  for (const limit of [0, 51, NaN, 1.5]) assert.throws(() => templates.list({ limit }), code('invalid_request'));
  assert.equal(templates.save({ ...update, id: 'default', expectedRevision: 0, requestKey: 'edit-default' }).revision, 1);
});

test('prepare uses existing source reader, detects changes during capabilities, and never creates a room/run', async t => {
  const f = workbenchFixture(t), preparation = new RoomPreparation(f.w);
  for (const agent of f.agents) Object.assign(agent, agents().get(agent.id));
  const input = { projectId: 'p', objectId: '42', type: 'story', templateId: 'default', templateRevision: 0 };
  const p = await preparation.prepare(input);
  assert.equal(p.canStart, true); assert.equal(p.frozen, false); assert.equal(p.members[0].model, 'codex-explicit-v1');
  assert.equal(f.w.db.all('room').length, 0); assert.equal(f.w.db.all('delivery').length, 0); assert.equal(f.calls.length, 0);
  assert.equal('authGeneration' in p, false); assert.equal('sourceKey' in p, false);
  // A real edit during asynchronous capability lookup must invalidate preparation.
  let edited = false;
  f.agents[0].resolveModel = async (_id, model) => {
    if (!edited) { edited = true; preparation.templates.save({ id: 'default', expectedRevision: 0, name: 'new', members: defaultMembers(), requestKey: 'edit-during-resolve' }); }
    return model;
  };
  await assert.rejects(preparation.prepare(input), code('stale_action'));
});

test('HTTP room creation validates its own contract; generic execution cannot edit a frozen team', async t => {
  const f = workbenchFixture(t), server = new WorkbenchServer({ gateway: f.gateway });
  await assert.rejects(server.command('/api/rooms/start', { members: defaultMembers() }), code('invalid_request'));
  await assert.rejects(server.command('/api/deliveries', { executionMode: 'room/v1' }), code('unsupported_execution_mode'));
  await assert.rejects(server.command('/api/room-templates', { name: 'attack', members: defaultMembers(), teamSnapshot: {}, requestKey: 'attack-template' }), code('invalid_team'));
  await assert.rejects(server.command('/api/deliveries/frozen/room/team', { members: defaultMembers() }), code('not_found'));
  assert.equal(f.w.db.all('delivery').length, 0);
});

test('paired HTTP template/prepare APIs preserve CSRF and reject unsupported start fields before any write', async t => {
  const f = workbenchFixture(t), s = new WorkbenchServer({ gateway: f.gateway, assets: f.repo });
  await s.start(); t.after(() => s.close());
  const send = async (path, body, headers = {}) => {
    const response = await fetch(s.origin + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, value: await response.json() };
  };
  assert.equal((await send('/api/room-templates')).status, 401);
  const ticket = await send('/api/tickets', {}, { Authorization: 'Bearer ' + s.bootstrap });
  const paired = await send('/api/pair', { ticket: new URL(ticket.value.url).hash.slice(8) }, { Origin: s.origin });
  const auth = { Origin: s.origin, Cookie: paired.headers.get('set-cookie').split(';')[0], 'X-God-Csrf': paired.value.csrf };
  const input = { requestKey: 'http-template', name: 'HTTP 团队', members: defaultMembers('claude') };
  assert.equal((await send('/api/room-templates', input, { ...auth, 'X-God-Csrf': 'bad' })).status, 403);
  assert.equal(f.w.db.all('roomTemplate').length, 0);
  const saved = await send('/api/room-templates', input, auth); assert.equal(saved.status, 200);
  const row = await send('/api/room-templates/' + saved.value.id, undefined, auth);
  assert.deepEqual(Object.keys(row.value).sort(), ['id', 'members', 'name', 'revision']);
  const page = await send('/api/room-templates?limit=1', undefined, auth); assert.equal(page.value.items.length, 1); assert.ok(page.value.nextCursor);
  assert.equal((await send('/api/room-templates?limit=51', undefined, auth)).status, 400);
  const prepared = await send('/api/rooms/prepare', { projectId: 'p', objectId: '42', type: 'story', templateId: saved.value.id, templateRevision: saved.value.revision }, auth);
  assert.equal(prepared.status, 200); assert.equal(prepared.value.canStart, false); assert.equal(prepared.value.frozen, false); assert.equal(prepared.value.missing.length, 3);
  const before = f.store.db.prepare('SELECT COUNT(*) AS n FROM wb_operations').get().n;
  const started = await send('/api/rooms/start', { requestKey: 'http-start', ...prepared.value, executionMode: 'room/v1' }, auth);
  assert.equal(started.status, 400); assert.equal(started.value.error.code, 'invalid_request'); assert.equal(started.value.error.retryAutomatically, false);
  assert.equal(f.w.db.all('delivery').length, 0); assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM wb_operations').get().n, before);
});

test('model lookup distinguishes absent configuration from failed reads and validation with sanitized reasons', async () => {
  const a = agents(), members = defaultMembers();
  a.get('codex').configuredModel = async () => null;
  const absent = await resolveTeam(members, a, '/repo');
  assert.ok(absent.missing.every(item => item.code === 'model_required'));
  a.get('codex').configuredModel = async () => { throw Error('config/read disconnected; Authorization: Bearer very-sensitive-token password=private-password'); };
  const failed = await resolveTeam(members, a, '/repo');
  assert.ok(failed.missing.every(item => item.code === 'agent_unavailable'));
  assert.match(failed.missing[0].message, /config\/read disconnected/);
  assert.doesNotMatch(failed.missing[0].message, /very-sensitive-token|private-password/);
  assert.equal(failed.members, null); assert.equal(failed.teamHash, null);
  a.get('codex').configuredModel = async () => 'chosen-model';
  a.get('codex').resolveModel = async () => { throw Error('model validation failed'); };
  const invalid = await resolveTeam(members, a, '/repo');
  assert.equal(invalid.missing[0].code, 'agent_unavailable');
  assert.match(invalid.missing[0].message, /model validation failed/);
});
