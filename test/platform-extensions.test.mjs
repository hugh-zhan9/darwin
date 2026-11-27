import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { Channels, channelCallback, channelMessage } from '../src/channels/index.mjs';
import { loadConfig } from '../src/config.mjs';
import { doctor } from '../src/health.mjs';
import { createSourceProviders } from '../src/sources/index.mjs';
import { WorkItems } from '../src/workitems.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

async function api(t, f) {
  const server = new WorkbenchServer({ gateway: f.gateway });
  await server.start();
  t.after(() => server.close());
  const ticket = await fetch(`${server.origin}/api/tickets`, { method: 'POST', headers: { authorization: `Bearer ${server.bootstrap}` } });
  assert.equal(ticket.status, 200);
  const pair = await fetch(`${server.origin}/api/pair`, { method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: new URL((await ticket.json()).url).hash.slice('#ticket='.length) }) });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get('set-cookie').split(';')[0], { csrf } = await pair.json();
  return async (path, body, status = 200, headers = {}) => {
    const response = await fetch(`${server.origin}${path}`, body === undefined ? { headers: { cookie, ...headers } } : {
      method: 'POST', headers: { cookie, origin: server.origin, 'content-type': 'application/json', 'x-god-csrf': csrf, ...headers }, body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(result)}`);
    return result;
  };
}

async function mockMemory(t, f) {
  const requests = [];
  const banks = '/v1/default/banks', bank = `${banks}/mock`;
  const memory = { id: 'history', text: 'Historical result', type: 'world' };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    requests.push({ path: req.url, body });
    const response = { '/health': { status: 'healthy' }, [banks]: { banks: [{ bank_id: 'mock' }] }, [`${bank}/stats`]: { total_nodes: 1 },
      [`${bank}/memories/list?limit=1`]: { items: [memory] }, [`${bank}/documents?limit=1`]: { items: [] },
      [`${bank}/memories/recall`]: { results: [memory] }, [`${bank}/reflect`]: { text: 'Synthesis' }, [`${bank}/memories`]: { success: true } }[req.url];
    res.writeHead(response ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response ?? {}));
    if (req.url === `${bank}/memories`) server.emit('retained', body.items[0]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  Object.assign(f.w.memory, { apiUrl: `http://127.0.0.1:${server.address().port}`, bankId: 'mock' });
  return { server, requests };
}

test('platform config validates channel, memory and local source settings and doctor does not probe them', async t => {
  const f = workbenchFixture(t), path = join(f.dir, 'platform.json');
  const local = { ...f.source, id: 'local-p', provider: 'local', enabled: true, manualOnly: true, host: 'local', account: 'owner',
    profile: 'local', cliPath: '/local', container: 'p', types: ['requirement'], trustedActors: ['owner'] };
  const raw = { ...f.config, appId: 'app', channels: { telegram: { enabled: true, accountId: 'bot', ownerChatId: 7,
    allowedGroupIds: [-9, '-10'], apiBase: 'http://127.0.0.1:1' }, qq: { enabled: false }, wechat: {} },
    memory: { hindsight: { enabled: true, apiUrl: 'http://127.0.0.1:1', bankId: 'mock', autoRecall: false, autoRetain: true, timeoutMs: 500 } }, sources: [local] };
  const read = patch => { writeFileSync(path, JSON.stringify({ ...raw, ...patch })); return loadConfig(path, {}, false); };
  const config = read();
  assert.deepEqual(config.channels, raw.channels);
  assert.deepEqual(config.memory, raw.memory);
  assert.equal(config.sources[0].enabled, true);
  assert.ok(createSourceProviders({ store: f.store }).local);
  assert.equal(read({ sources: [{ ...local, types: ['story'] }] }).sources[0].enabled, false);
  for (const field of ['token', 'secret']) assert.throws(() => read({ channels: { telegram: { [field]: 'forbidden' } } }), /\.env/);
  for (const field of ['apiToken', 'token']) assert.throws(() => read({ memory: { hindsight: { [field]: 'forbidden' } } }), /\.env/);
  for (const channels of [null, [], { feishu: {} }, { qq: { enabled: 1 } }, { wechat: { accountId: 'no' } },
    { telegram: { ownerChatId: {} } }, { telegram: { allowedGroupIds: [false] } }, { telegram: { apiBase: 'ftp://localhost' } }]) {
    assert.throws(() => read({ channels }), /channels/);
  }
  for (const memory of [[], { unknown: {} }, { hindsight: null }, ...[{ apiUrl: 'http://' }, { bankId: 123 }, { autoRecall: 'true' }, { timeoutMs: 499 }, { timeoutMs: 60001 }, { timeoutMs: 1000.5 }].map(hindsight => ({ hindsight }))]) {
    assert.throws(() => read({ memory }), /memory/);
  }
  const opts = { env: { PATH: '/missing', TELEGRAM_BOT_TOKEN: 'not-disclosed' }, rpcFactory: () => ({ initialize: async () => {}, close() {} }),
    probeFeishu: async () => {}, snapshot: () => ({ state: 'unknown' }) };
  const checks = (await doctor(config, opts)).checks;
  assert.equal(checks.find(check => check.name === 'Telegram').state, 'unverified');
  assert.equal(checks.find(check => check.name === '来源 local-p').state, 'unverified');
  assert.match(checks.find(check => check.name === 'Hindsight 记忆').detail, /http:\/\/127\.0\.0\.1:1/);
  assert.doesNotMatch(JSON.stringify(checks), /not-disclosed/);
  const missing = await doctor({ ...config, channels: { telegram: { enabled: true } } }, { ...opts, env: { PATH: '/missing' } });
  const telegram = missing.checks.find(check => check.name === 'Telegram');
  assert.equal(telegram.state, 'warning');
  assert.match(telegram.detail, /TELEGRAM_BOT_TOKEN.*ownerChatId/);
});

test('paired channel overview and test report configured, planned and unavailable adapters', async t => {
  const f = workbenchFixture(t);
  f.config.channels = { telegram: { enabled: true, ownerChatId: 7 } };
  const feishu = { ...f.store.identity, connectionStatus: () => 'connected' };
  const telegram = { channel: 'telegram', accountId: 'default', connectionStatus: () => 'not_started',
    probe: async signal => { assert.ok(signal instanceof AbortSignal && !signal.aborted); return { id: 1, username: 'fixture' }; } };
  f.gateway.channels = new Channels([feishu, telegram], f.store.identity);
  const request = await api(t, f);
  const { channels } = await request('/api/channels');
  assert.deepEqual(channels.map(channel => [channel.id, channel.status]), [['feishu', 'connected'], ['telegram', 'not_started'], ['qq', 'planned'], ['wechat', 'planned']]);
  assert.equal(channels[1].ownerConfigured, true);
  assert.equal(channels[1].protocol, 'Bot API long polling');
  assert.deepEqual(channels[1].requiredEnv, ['TELEGRAM_BOT_TOKEN']);
  assert.deepEqual(await request('/api/channels/test', { channel: 'feishu' }), { ok: true, status: 'connected' });
  assert.deepEqual((await request('/api/channels/test', { channel: 'telegram' })).bot, { id: 1, username: 'fixture' });
  assert.deepEqual(await request('/api/channels/test', { channel: 'qq' }), { ok: false, status: 'planned' });
  f.gateway.channels = new Channels([feishu], f.store.identity);
  assert.deepEqual(await request('/api/channels/test', { channel: 'telegram' }), { ok: false, status: 'not_registered' });
});

test('paired local CRUD prepares a delivery and the source identity survives registry reconstruction', async t => {
  const f = workbenchFixture(t), request = await api(t, f);
  await request('/api/sources/local', { project: 'missing', title: 'Unmapped' }, 404);
  await request('/api/sources/local', { project: 'p', title: 'CSRF' }, 403, { 'x-god-csrf': 'invalid' });
  const item = await request('/api/sources/local', { project: 'p', title: 'Local', body: 'Initial' });
  assert.equal(item.sourceId, 'local-p');
  assert.equal(item.existingDeliveryId, null);
  assert.equal(f.store.sourceBinding(item.sourceId).config.manualOnly, true);
  const edited = await request('/api/sources/local/update', { id: item.id, expectedRevision: item.revision, body: 'Edited', acceptance: 'Ready' });
  assert.equal(edited.revision, item.revision + 1);
  await request('/api/sources/local/update', { id: item.id, expectedRevision: item.revision, body: 'Stale' }, 409);
  const { items } = await request('/api/sources/local?project=p&query=ready');
  assert.deepEqual(items, [edited]);
  const preview = await request('/api/requirements/prepare', { projectId: 'p', sourceId: item.sourceId, objectId: item.id, type: 'requirement' });
  assert.equal(preview.requirement.body, 'Edited\n\n## 验收标准\nReady');
  assert.equal((await f.w.prepareLocalRequirement(item.id)).snapshotId, preview.snapshotId);
  const binding = f.store.sourceBinding(item.sourceId);
  const restored = new WorkItems({ gateway: f.gateway, providers: createSourceProviders({ store: f.store }) });
  assert.deepEqual(restored.source(item.sourceId).config, binding.config);
  assert.equal(restored.source(item.sourceId).bindingRevision, binding.bindingRevision);
  restored.close();
  await request('/api/sources/local/update', { id: item.id, expectedRevision: edited.revision, state: 'archived' });
  assert.deepEqual((await request('/api/sources/local')).items, []);
  assert.equal((await request('/api/sources/local?includeArchived=1')).items[0].state, 'archived');
});

test('paired GitHub routes list, browse and preview through the configured catalog', async t => {
  const f = workbenchFixture(t), request = await api(t, f);
  const source = { ...f.source, provider: 'github', id: 'gh', host: 'github.com', container: 'owner/repo', cliPath: '/mock/gh', types: ['issue', 'pr'] };
  f.config.sources.push(source);
  const issue = { id: '4', type: 'issue', title: 'Fixture issue', body: 'Description', state: 'open', version: 2 };
  f.w.githubCatalog.provider = { scan: async () => ({ complete: true, items: [issue, { ...issue, id: '5', type: 'pr' }] }), read: async () => issue };
  assert.deepEqual((await request('/api/sources/github')).sources.map(item => item.id), ['gh']);
  const { items } = await request('/api/sources/github/browse', { sourceId: 'gh', query: 'fixture', type: 'issue' });
  assert.deepEqual(items.map(item => item.id), ['4']);
  const preview = await request('/api/sources/github/preview', { sourceId: 'gh', objectId: '4', type: 'issue' });
  assert.equal(preview.sourceKey, items[0].sourceKey);
  assert.deepEqual(preview.requirement, issue);
});

test('paired Hindsight routes work without automatic global opt-in', async t => {
  const f = workbenchFixture(t), { requests } = await mockMemory(t, f), request = await api(t, f);
  const status = await request('/api/memory/status');
  assert.equal(status.online, true);
  assert.equal(status.projects.p.autoRecall, false);
  assert.equal(status.projects.p.autoRetain, false);
  for (const query of ['?bankId=%20', '?bankId=mock&limit=0', '?bankId=mock&limit=101', '?bankId=mock&limit=1.5']) await request(`/api/memory/list${query}`, undefined, 400);
  assert.deepEqual(status.bankFacts, { mock: 1 });
  assert.equal(requests.length, 3);
  const listed = await request('/api/memory/list?bankId=mock&limit=1');
  assert.equal(listed.memories.items[0].id, 'history');
  assert.deepEqual(listed.documents.items, []);
  assert.equal((await request('/api/memory/search', { projectId: 'p', query: 'history', tags: ['design'] })).results[0].id, 'history');
  assert.deepEqual(requests.at(-1).body.tags, ['project:p', 'design']);
  assert.deepEqual(await request('/api/memory/reflect', { projectId: 'p', query: 'what changed?' }), { text: 'Synthesis' });
  await request('/api/memory/retain', { projectId: 'p', title: 'Decision', content: 'Keep the design' }, 403, { origin: 'https://other.example' });
  assert.equal(requests.at(-1).path.endsWith('/reflect'), true);
  assert.deepEqual(await request('/api/memory/retain', { projectId: 'p', title: 'Decision', content: 'Keep the design' }), { success: true });
  assert.deepEqual(requests.at(-1).body.items[0].tags, ['darwin', 'project:p']);
  await request('/api/memory/config', { projectId: 'missing', autoRecall: true }, 404);
  const set = await request('/api/memory/config', { projectId: 'p', autoRecall: true, autoRetain: true });
  assert.equal(set.autoRecall, true);
  const updated = await request('/api/memory/status');
  assert.deepEqual(updated.projects.p, set);
  assert.deepEqual(updated.projectOverrides.p, { autoRecall: true, autoRetain: true });
});

test('workflow adds historical context to analyze/design without changing frozen input and retains successful outcomes', { timeout: 10000 }, async t => {
  const f = workbenchFixture(t), { server, requests } = await mockMemory(t, f);
  f.w.memory.setProjectConfig('p', { autoRecall: true, autoRetain: true });
  const preview = await f.w.prepare('p', '42', 'story'), original = f.w.db.get('snapshot', preview.snapshotId);
  let d = await f.start();
  const digest = d.materialDigest;
  assert.match(f.calls.find(call => call.method === 'start').input[0].text, /项目历史记忆（仅供参考）[\s\S]*Historical result/);
  d = await f.finish(d.id);
  assert.match(f.calls.filter(call => call.method === 'start').at(-1).input[0].text, /项目历史记忆（仅供参考）/);
  assert.deepEqual(f.w.db.get('snapshot', preview.snapshotId), original);
  assert.equal(d.materialDigest, digest);
  assert.deepEqual(requests.map(req => req.body.query.split(':')[0]), ['analyze', 'design']);
  let retained = once(server, 'retained');
  d = await f.finish(d.id, { summary: 'Design ready' });
  assert.equal((await retained)[0].metadata.stage, 'design');
  retained = once(server, 'retained');
  await f.w.decide(d.id, { expectedRevision: d.revision, approveImplementation: true, note: 'Approved', requestKey: randomUUID() });
  const [approval] = await retained;
  assert.equal(approval.metadata.stage, 'develop');
  assert.equal(JSON.parse(approval.content.split('\n\n')[1]).decisions.at(-1).implementationAuthorized, true);
  await f.w.idle();
  d = await f.finish(d.id);
  retained = once(server, 'retained');
  d = await f.finish(d.id);
  assert.equal(d.state, 'verified');
  assert.equal((await retained)[0].metadata.stage, 'verify');
  assert.equal(requests.filter(req => req.path.endsWith('/recall')).length, 2);
});

test('gateway accepts Telegram owner messages and management callbacks without trusting the Feishu owner on Telegram', async t => {
  const f = workbenchFixture(t), g = f.gateway;
  f.config.channels = { telegram: { enabled: true, ownerChatId: 7 } };
  const telegram = { channel: 'telegram', accountId: 'bot' };
  g.channels = new Channels([telegram, f.store.identity], f.store.identity);
  const target = { ...telegram, scope: 'private', chatId: '7' }, group = { ...telegram, scope: 'group', chatId: '-9' };
  const receive = (senderId, text, destination = target) => g.receive(channelMessage(telegram, {
    target: destination, senderId, text, mentioned: true, messageId: randomUUID()
  }));
  assert.equal(g.isOwner('7', target), true);
  assert.equal(g.isOwner('owner', 'telegram'), false);
  assert.equal(g.isOwner('owner', 'feishu'), true);
  receive('owner', '/bind p', group);
  receive('7', '/bind p', group);
  receive('owner', '/new p');
  receive('7', '/new p');
  await g.idle();
  assert.equal(f.store.group(group), 'p');
  assert.equal(f.calls.filter(call => call.method === 'create').length, 1);
  receive('7', 'Owner task');
  await g.idle();
  assert.equal(f.calls.filter(call => call.method === 'start').length, 1);
  receive('7', '/center');
  await g.idle();
  const [token, action] = [...g.management.actions].find(([, row]) => row.receiptTarget.channel === 'telegram');
  const callback = actorId => channelCallback(telegram, { origin: { chatId: '7', actorId, messageId: action.messageId, scope: 'private' },
    action: { value: { god_action: 'manage', token } } });
  assert.equal(g.receiveCard(callback('owner')), undefined);
  assert.equal(g.management.actions.has(token), true);
  await g.receiveCard(callback('7'));
  assert.equal(g.management.actions.has(token), false);
});
