import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Channels } from '../src/channels/index.mjs';
import { channelOverview } from '../src/channels/registry.mjs';
import { loadConfig } from '../src/config.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import {
  deleteGitHubSource,
  probeGitHub,
  registerProject,
  removeProject,
  saveChannelConfig,
  saveGitHubSource
} from '../packages/god-core/local-config.mjs';

function makeEnvFixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/god-local-config-'));
  const repoA = join(dir, 'repo-a');
  const repoB = join(dir, 'repo-b');
  const stateDir = join(dir, 'state');
  mkdirSync(repoA);
  mkdirSync(repoB);
  mkdirSync(stateDir);

  const configPath = join(dir, 'config.json');
  const rawConfig = {
    appId: 'cli_test_app',
    ownerOpenId: 'ou_owner',
    botOpenId: 'ou_bot',
    allowedGroupIds: [],
    projects: { alpha: repoA },
    stateDir,
    socketPath: join(dir, 'app.sock'),
    sources: []
  };
  writeFileSync(configPath, JSON.stringify(rawConfig, null, 2), { mode: 0o600 });

  const env = { FEISHU_APP_SECRET: 'feishu-secret-value' };
  const config = loadConfig(configPath, env, true);
  const store = new Store(stateDir, config);
  const channels = new Channels([{ channel: 'feishu', accountId: config.appId, capabilities: {}, connectionStatus: () => 'connected' }], store.identity);
  const gateway = new Gateway({
    config,
    store,
    agents: [],
    messenger: channels,
    channels,
    log() {}
  });

  t.after(async () => {
    gateway.runs.close();
    await gateway.close();
    await gateway.idle();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, repoA, repoB, stateDir, configPath, env, config, store, gateway, w: gateway.workflow };
}

test('registerProject and removeProject persist config.json, update SQLite scope CAS, and enforce guards', t => {
  const f = makeEnvFixture(t);

  const reg = registerProject(f.w, { id: 'beta', root: f.repoB });
  assert.equal(reg.project.id, 'beta');
  assert.equal(reg.project.root, f.repoB);
  assert.deepEqual(reg.projects.map(p => p.id), ['alpha', 'beta']);

  // Reloading config and reopening Store succeeds with updated scope.
  f.store.close();
  const reloaded = loadConfig(f.configPath, f.env, true);
  assert.equal(reloaded.projects.beta, f.repoB);
  const reopened = new Store(f.stateDir, reloaded);
  reopened.close();

  // Reopen original store for further assertions.
  f.store.db = new DatabaseSync(join(f.stateDir, 'gateway.sqlite'));

  // Rejects duplicate id and invalid id/root.
  assert.throws(() => registerProject(f.w, { id: 'beta', root: f.repoB }), { code: 'project_exists', status: 409 });
  assert.throws(() => registerProject(f.w, { id: 'bad id!', root: f.repoB }), { code: 'invalid_project', status: 400 });
  assert.throws(() => registerProject(f.w, { id: 'gamma', root: join(f.dir, 'missing-dir') }), { code: 'invalid_project', status: 400 });
  assert.throws(() => registerProject(f.w, { id: 'gamma', root: f.configPath }), { code: 'invalid_project', status: 400 });

  // Rejects removing project with active delivery.
  const saved = f.w.db.save('delivery', {
    id: 'del-active',
    project: 'beta',
    state: 'running',
    sourceKey: 'local:beta:1',
    active: 1
  });
  assert.throws(() => removeProject(f.w, { id: 'beta' }), { code: 'project_busy', status: 409 });

  // Mark delivery finished, then attach a source to block removal.
  f.w.db.save('delivery', {
    id: 'del-active',
    project: 'beta',
    state: 'completed',
    sourceKey: 'local:beta:1',
    active: 0
  }, saved.revision);
  f.w.config.sources = [{ id: 'src-beta', project: 'beta', provider: 'github' }];
  assert.throws(() => removeProject(f.w, { id: 'beta' }), { code: 'project_in_use', status: 409 });
  f.w.config.sources = [];

  // CAS mismatch rolls back config.json and throws stale_action.
  const beforeText = readFileSync(f.configPath, 'utf8');
  f.store.db.prepare("UPDATE metadata SET value='tampered' WHERE key='scope'").run();
  assert.throws(() => removeProject(f.w, { id: 'beta' }), { code: 'stale_action', status: 409 });
  assert.equal(readFileSync(f.configPath, 'utf8'), beforeText);
});

test('removeProject removes project cleanly, allows Store reopen, and blocks deleting last project', t => {
  const f = makeEnvFixture(t);
  registerProject(f.w, { id: 'beta', root: f.repoB });
  const removed = removeProject(f.w, { id: 'beta' });
  assert.equal(removed.removed, 'beta');
  assert.deepEqual(removed.projects.map(p => p.id), ['alpha']);

  f.store.close();
  const reloaded = loadConfig(f.configPath, f.env, true);
  assert.deepEqual(Object.keys(reloaded.projects), ['alpha']);
  const reopened = new Store(f.stateDir, reloaded);
  reopened.close();
  f.store.db = new DatabaseSync(join(f.stateDir, 'gateway.sqlite'));

  assert.throws(() => removeProject(f.w, { id: 'alpha' }), { code: 'last_project', status: 409 });
});

test('saveGitHubSource add/edit and deleteGitHubSource update config.json, workitems and githubCatalog; probeGitHub handles logged-in and unauthenticated', async t => {
  const f = makeEnvFixture(t);
  const binDir = join(f.dir, 'bin');
  mkdirSync(binDir);
  const fakeGh = join(binDir, 'gh');
  writeFileSync(fakeGh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  // probeGitHub: logged in
  const probedOk = await probeGitHub('github.com', {
    env: { PATH: binDir, HOME: f.dir },
    cli: async (_path, args) => {
      if (args.includes('graphql')) return { data: { viewer: { id: 'U_123', login: 'octocat' } } };
      return [{ full_name: 'octocat/hello-world', private: true }];
    }
  });
  assert.equal(probedOk.available, true);
  assert.equal(probedOk.cliPath, fakeGh);
  assert.equal(probedOk.profile, 'octocat');
  assert.equal(probedOk.account, 'U_123');
  assert.deepEqual(probedOk.repos, [{ fullName: 'octocat/hello-world', private: true }]);

  // probeGitHub: not logged in
  const probedFail = await probeGitHub('github.com', {
    env: { PATH: binDir, HOME: f.dir },
    cli: async () => { throw Object.assign(new Error('not logged in'), { code: 'exit' }); }
  });
  assert.equal(probedFail.available, false);
  assert.equal(probedFail.cliPath, fakeGh);
  assert.equal(probedFail.profile, '');
  assert.equal(probedFail.account, '');
  assert.deepEqual(probedFail.repos, []);
  assert.ok(probedFail.error);

  // saveGitHubSource: add (auto-generated id)
  const added = saveGitHubSource(f.w, {
    container: 'octocat/Hello-World',
    project: 'alpha',
    profile: 'octocat',
    account: 'U_123',
    cliPath: fakeGh,
    types: ['issue']
  });
  assert.equal(added.source.id, 'github-octocat-hello-world');
  assert.equal(added.sources.length, 1);
  assert.equal(added.sources[0].profile, 'octocat');
  assert.equal(added.sources[0].account, 'U_123');
  assert.equal(added.sources[0].cliPath, fakeGh);
  assert.equal(added.sources[0].manualOnly, true);
  assert.deepEqual(added.sources[0].trustedActors, ['U_123']);
  assert.deepEqual(added.sources[0].filters, { states: ['open'] });
  assert.equal(f.gateway.workitems.source('github-octocat-hello-world').config.container, 'octocat/Hello-World');

  // saveGitHubSource: edit existing
  const edited = saveGitHubSource(f.w, {
    originalId: 'github-octocat-hello-world',
    id: 'gh-main',
    container: 'octocat/Hello-World',
    project: 'alpha',
    profile: 'octocat',
    account: 'U_123',
    cliPath: fakeGh,
    types: ['issue', 'pr'],
    states: ['open', 'closed']
  });
  assert.equal(edited.source.id, 'gh-main');
  assert.deepEqual(edited.sources.map(s => s.id), ['gh-main']);
  assert.deepEqual(edited.sources[0].filters, { states: ['open', 'closed'] });
  assert.equal(f.gateway.workitems.source('gh-main').config.enabled, true);
  assert.equal(f.gateway.workitems.source('github-octocat-hello-world').config.enabled, false);

  const persisted = JSON.parse(readFileSync(f.configPath, 'utf8'));
  assert.deepEqual(persisted.sources.map(s => s.id), ['gh-main']);

  // deleteGitHubSource
  const deleted = deleteGitHubSource(f.w, { id: 'gh-main' });
  assert.equal(deleted.deleted, 'gh-main');
  assert.deepEqual(deleted.sources, []);
  assert.equal(f.gateway.workitems.source('gh-main').config.enabled, false);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, 'utf8')).sources, []);
});

test('saveChannelConfig persists non-secret Telegram settings, writes token to .env with 0600, and hot-reloads adapter', async t => {
  const f = makeEnvFixture(t);
  const envPath = join(dirname(f.configPath), '.env');
  writeFileSync(envPath, 'FEISHU_APP_SECRET=feishu-secret-value\n', { mode: 0o600 });

  const lifecycle = [];
  const createTelegram = ({ config, token }) => {
    const adapter = {
      channel: 'telegram',
      accountId: config.accountId,
      connectionStatus: () => 'connected',
      async start() { lifecycle.push(['start', config.accountId, token]); },
      async close() { lifecycle.push(['close', config.accountId]); }
    };
    return adapter;
  };

  const res = await saveChannelConfig(f.gateway, {
    channel: 'telegram',
    enabled: true,
    accountId: 'default',
    ownerChatId: '987654321',
    allowedGroupIds: ['-100112233'],
    apiBase: 'https://tg-proxy.example',
    botToken: '123456:TEST_BOT_TOKEN'
  }, { env: f.env, createTelegram });

  const rawJson = readFileSync(f.configPath, 'utf8');
  assert.equal(rawJson.includes('123456:TEST_BOT_TOKEN'), false);
  const parsed = JSON.parse(rawJson);
  assert.deepEqual(parsed.channels.telegram, {
    enabled: true,
    accountId: 'default',
    ownerChatId: '987654321',
    allowedGroupIds: ['-100112233'],
    apiBase: 'https://tg-proxy.example'
  });

  const envContent = readFileSync(envPath, 'utf8');
  assert.match(envContent, /FEISHU_APP_SECRET=feishu-secret-value/);
  assert.match(envContent, /TELEGRAM_BOT_TOKEN=123456:TEST_BOT_TOKEN/);
  assert.equal(statSync(envPath).mode & 0o777, 0o600);
  assert.equal(f.env.TELEGRAM_BOT_TOKEN, '123456:TEST_BOT_TOKEN');

  const tgRow = res.channels.find(c => c.id === 'telegram');
  assert.equal(tgRow.enabled, true);
  assert.equal(tgRow.configured, true);
  assert.equal(tgRow.tokenConfigured, true);
  assert.equal(tgRow.ownerChatId, '987654321');
  assert.deepEqual(tgRow.allowedGroupIds, ['-100112233']);
  assert.equal(tgRow.apiBase, 'https://tg-proxy.example');
  assert.equal(JSON.stringify(res).includes('123456:TEST_BOT_TOKEN'), false);
  assert.deepEqual(lifecycle, [['start', 'default', '123456:TEST_BOT_TOKEN']]);

  // Reloading config.json succeeds cleanly.
  const reloaded = loadConfig(f.configPath, f.env, true);
  assert.equal(reloaded.channels.telegram.ownerChatId, '987654321');

  // Disabling stops and removes the adapter without clearing existing .env token.
  const disabled = await saveChannelConfig(f.gateway, {
    channel: 'telegram',
    enabled: false,
    ownerChatId: '987654321'
  }, { env: f.env, createTelegram });
  assert.deepEqual(lifecycle, [['start', 'default', '123456:TEST_BOT_TOKEN'], ['close', 'default']]);
  assert.equal(f.gateway.channels.adapters.has(JSON.stringify(['telegram', 'default'])), false);
  assert.equal(disabled.channels.find(c => c.id === 'telegram').enabled, false);

  // Start failure returns warning instead of throwing 500, and scrubs token.
  const warnRes = await saveChannelConfig(f.gateway, {
    channel: 'telegram',
    enabled: true,
    ownerChatId: '987654321'
  }, {
    env: f.env,
    createTelegram: ({ config, token }) => ({
      channel: 'telegram',
      accountId: config.accountId,
      connectionStatus: () => 'not_started',
      async start() { throw new Error(`bad token ${token}`); },
      async close() {}
    })
  });
  assert.ok(warnRes.warning);
  assert.equal(warnRes.warning.includes('123456:TEST_BOT_TOKEN'), false);
  assert.equal(channelOverview(f.gateway.config, f.gateway.channels, f.env).find(c => c.id === 'telegram').tokenConfigured, true);
});

test('HTTP routes expose defaultRoot and local-config mutations behind pairing', async t => {
  const f = makeEnvFixture(t);
  const assets = mkdtempSync('/tmp/god-local-assets-');
  writeFileSync(join(assets, 'index.html'), '<main>ok</main>');
  const server = new WorkbenchServer({ gateway: f.gateway, assets });
  await server.start();
  t.after(async () => {
    await server.close();
    rmSync(assets, { recursive: true, force: true });
  });

  const raw = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = request(url, { method, headers }, res => {
      let text = '';
      res.on('data', b => text += b);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    r.on('error', reject);
    r.end(body);
  });

  const ticket = await raw(server.origin + '/api/tickets', { method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap } });
  const token = new URL(JSON.parse(ticket.text).url).hash.slice('#ticket='.length);
  const paired = await raw(server.origin + '/api/pair', { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: token }) });
  const cookie = paired.headers['set-cookie'][0].split(';')[0];
  const csrf = JSON.parse(paired.text).csrf;
  const postHeaders = { Origin: server.origin, Cookie: cookie, 'X-God-Csrf': csrf, 'Content-Type': 'application/json' };

  const projectsRes = await raw(server.origin + '/api/projects', { headers: { Cookie: cookie } });
  assert.equal(projectsRes.status, 200);
  assert.equal(JSON.parse(projectsRes.text).defaultRoot, dirname(f.repoA));

  const regRes = await raw(server.origin + '/api/projects/register', { method: 'POST', headers: postHeaders, body: JSON.stringify({ id: 'beta', root: f.repoB }) });
  assert.equal(regRes.status, 200);
  assert.deepEqual(JSON.parse(regRes.text).projects.map(p => p.id), ['alpha', 'beta']);

  const remRes = await raw(server.origin + '/api/projects/remove', { method: 'POST', headers: postHeaders, body: JSON.stringify({ id: 'beta' }) });
  assert.equal(remRes.status, 200);
  assert.equal(JSON.parse(remRes.text).removed, 'beta');

  const invalidHostProbe = await raw(server.origin + '/api/sources/github/probe?host=bad%20host', { headers: { Cookie: cookie } });
  assert.equal(invalidHostProbe.status, 400);
});
