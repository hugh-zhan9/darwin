import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React, {act, useState} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const dir = mkdtempSync('/tmp/darwin-new-ui-');
symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
const entries = ['requirements-hub', 'memory', 'channels', 'projects', 'rooms', 'automation'];
buildSync({
  entryPoints: entries.map(name => 'packages/god-ui/' + name + '.jsx'), outdir: dir, outExtension: {'.js': '.mjs'},
  bundle: true, platform: 'node', format: 'esm', packages: 'external'
});
const [{RequirementsHub}, {MemoryPage}, {ChannelsPage}, {ProjectSettings}, {RoomsPage}, {AutomationPage}] = await Promise.all(entries.map(name => import(pathToFileURL(join(dir, name + '.mjs')))));
const dom = new JSDOM('<div id="root"></div>', {url: 'http://localhost'});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const {createRoot} = await import('react-dom/client');
const project = {id: 'p', root: '/repo', executor: 'codex'};
const hubProps = {active: true, projects: [], open() {}, perform: fn => fn(), goSettings() {}};
const html = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
const roomMembers = ['coordinator', 'developer', 'reviewer'].map(profile => ({
  memberId: profile, name: profile, roleLabel: profile, responsibilities: profile, profile, backend: 'codex'
}));

test.after(() => { dom.window.close(); rmSync(dir, {recursive: true, force: true}); });

test('requirements hub defaults to the existing zero-project Meegle view', () => {
  const output = html(RequirementsHub, hubProps);
  assert.match(output, /aria-pressed="true">飞书项目/);
  assert.match(output, />GitHub<.*>本地需求</);
  assert.match(output, /正在读取飞书空间和工作项类型/);
  assert.doesNotMatch(output, /<label>工程项目|先关联飞书空间与仓库/);
});

test('memory status, scope and tabs render with escaped project identifiers', () => {
  const output = html(MemoryPage, {projects: [{id: '<script>unsafe()</script>'}]});
  assert.match(output, /role="status">正在检测服务/);
  assert.match(output, /工程项目.*指定 Bank ID/);
  assert.match(output, /aria-expanded="false"[^>]*>记忆设置/);
  assert.match(output, /aria-pressed="true">智能检索.*近期记录.*记录经验.*深度总结/);
  assert.match(output, /&lt;script&gt;unsafe\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(output, /<script>/);
});

test('channels renders its loading state and local-only configuration guidance', () => {
  const output = html(ChannelsPage);
  assert.match(output, /<h1>消息渠道<\/h1>/);
  assert.match(output, /role="status"[^>]*>正在读取渠道状态/);
  assert.match(output, /<details.*配置示例.*config\.json.*\.env/);
  assert.match(output, /Bot 凭据仅存于本机.*\.env.*不要提交到仓库.*TELEGRAM_BOT_TOKEN/s);
  assert.doesNotMatch(output, /QQ_BOT_APP_ID/);
});

async function render(t, Component, props, respond) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path, options) => {
    const body = options?.body && JSON.parse(options.body);
    calls.push([path, body]);
    const value = respond(path, body, options?.method ?? 'GET');
    assert.notEqual(value, undefined, path);
    return {ok: true, json: async () => value};
  };
  const root = createRoot(document.getElementById('root'));
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; });
  await act(async () => root.render(React.createElement(Component, props)));
  return calls;
}

async function click(name, parent = document) {
  const button = [...parent.querySelectorAll('button')].find(button => button.textContent === name);
  assert.ok(button, name);
  assert.equal(button.disabled, false, name);
  await act(async () => button.click());
}

async function change(selector, value) {
  const field = document.querySelector(selector);
  assert.ok(field, selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
    field.dispatchEvent(new dom.window.Event(field.tagName === 'SELECT' ? 'change' : 'input', {bubbles: true}));
  });
}

test('rooms lists both room modes, opens the Swarm form, and saves or copies team templates with AGY', async t => {
  const deliveries = [
    {id: 'room', executionMode: 'room/v1', title: '团队交付', project: 'p', phaseLabel: '分析', summary: '等待核对', state: 'waiting'},
    {id: 'swarm', executionMode: 'room/v2', title: 'Swarm 协作', project: 'p', phaseLabel: '小黑屋', state: 'running'},
    {id: 'single', title: '单人交付', project: 'p', stage: 'analyze', state: 'running'}
  ];
  const opened = [], destinations = [];
  const templates = {
    default: {id: 'default', name: '默认团队', revision: 0, members: roomMembers},
    custom: {id: 'custom', name: '备用团队', revision: 2, members: roomMembers}
  };
  const calls = await render(t, RoomsPage, {deliveries, projects: [project], open: id => opened.push(id), navigate: page => destinations.push(page)}, (path, body) => {
    if (path === '/api/room-templates' && !body) return {items: Object.values(templates).map(({members, ...row}) => ({...row, memberCount: members.length})), nextCursor: null};
    if (path === '/api/room-templates') {
      const {id = 'copy', expectedRevision = -1, name, members} = body;
      const revision = expectedRevision + 1;
      templates[id] = {id, revision, name, members};
      return {id, revision};
    }
    return templates[path.split('/').at(-1)];
  });
  const list = document.querySelector('.list-surface');
  const rows = [...list.querySelectorAll('.item-row')];
  assert.equal(rows.length, 2);
  const legacy = rows.find(row => row.querySelector('h3').textContent === '团队交付');
  const swarm = rows.find(row => row.querySelector('h3').textContent === 'Swarm 协作');
  assert.match(legacy.textContent, /旧版只读.*p · 分析 · 等待核对.*需要回答/);
  assert.equal(swarm.querySelector('.cap-chip').textContent, 'Swarm');
  await click('进入小黑屋', legacy);
  await click('进入小黑屋', swarm);
  await click('从需求中心发起');
  assert.deepEqual(opened, ['room', 'swarm']);
  assert.deepEqual(destinations, ['requirements']);
  assert.deepEqual(calls, []);

  await click('直接发起小黑屋');
  const form = document.querySelector('section[aria-label="直接发起小黑屋"] form');
  assert.ok(form);
  assert.equal(form.querySelector('button[type="submit"]').disabled, true);

  await click('团队模板');
  assert.deepEqual(calls, [['/api/room-templates', undefined], ['/api/room-templates/default', undefined]]);
  await change('.room-controls > label select', 'custom');
  assert.deepEqual(calls.at(-1), ['/api/room-templates/custom', undefined]);
  await change('.room-member-editor:nth-of-type(2) select:has(option[value=agy])', 'agy');
  const members = roomMembers.map(m => m.profile === 'developer' ? {...m, backend: 'agy'} : m);
  await click('更新模板');
  const [updatePath, {requestKey: updateKey, ...update}] = calls.at(-1);
  assert.equal(updatePath, '/api/room-templates');
  assert.ok(updateKey);
  assert.deepEqual(update, {id: 'custom', expectedRevision: 2, name: '备用团队', members});
  assert.match(document.querySelector('[role=status]').textContent, /团队模板已保存/);
  await change('.room-controls > label input', 'AGY 团队');
  await click('另存为新模板');
  const [copyPath, {requestKey: copyKey, ...copy}] = calls.at(-1);
  assert.equal(copyPath, '/api/room-templates');
  assert.ok(copyKey);
  assert.deepEqual(copy, {name: 'AGY 团队', members});
  assert.equal(document.querySelector('.room-controls > label select').value, 'copy');
  assert.match(document.querySelector('[role=status]').textContent, /已另存为新团队模板/);
  await click('小黑屋交付');
  assert.ok(document.querySelector('.list-surface'));
});

test('rooms without deliveries keeps requirements and team templates accessible from the top controls', async t => {
  const navigated = [];
  await render(t, RoomsPage, {deliveries: [], open() {}, navigate: page => navigated.push(page)}, path => ({
    '/api/room-templates': {items: [{id: 'default', name: '默认团队', memberCount: 3}], nextCursor: null},
    '/api/room-templates/default': {id: 'default', revision: 0, name: '默认团队', members: roomMembers}
  })[path]);
  const empty = document.querySelector('.empty');
  assert.match(empty.textContent, /当前还没有小黑屋交付.*「直接发起小黑屋」即可启动 Swarm 协作室.*「需求中心」从任意需求发起/);
  assert.equal(empty.querySelector('button, a'), null);
  await click('从需求中心发起', document.querySelector('.page-head'));
  assert.deepEqual(navigated, ['requirements']);
  await click('团队模板', document.querySelector('[aria-label="小黑屋视图"]'));
  assert.ok(document.querySelector('.room-team-editor'));
});

test('project settings register a chosen directory and confirm removal of the selected project', async t => {
  let projects = [project];
  const picked = [];
  const originalWebkit = globalThis.webkit;
  globalThis.webkit = {messageHandlers: {godDirectories: {async postMessage(message) {
    picked.push(message);
    return '/workspace/my-service';
  }}}};
  t.after(() => { globalThis.webkit = originalWebkit; });
  function Settings() {
    const [rows, setRows] = useState([project]);
    return React.createElement(ProjectSettings, {projects: rows, defaultRoot: '/workspace',
      reload: async () => setRows((await (await fetch('/api/projects')).json()).projects)});
  }
  const calls = await render(t, Settings, {}, (path, body) => {
    if (path === '/api/projects/register') { projects = [...projects, {...body, executor: 'codex'}]; return {ok: true}; }
    if (path === '/api/projects/remove') { projects = projects.filter(p => p.id !== body.id); return {ok: true}; }
    if (path === '/api/projects') return {projects};
  });
  assert.equal([...document.querySelectorAll('button')].find(b => b.textContent === '移除项目')?.disabled, true);
  await click('添加本机项目');
  const add = document.querySelector('[aria-label="添加本机工程项目"]');
  await click('选择目录…', add);
  assert.deepEqual(picked, [{root: '/workspace'}]);
  assert.equal(add.querySelector('input[name=id]').value, 'my-service');
  assert.equal(add.querySelector('input[name=root]').value, '/workspace/my-service');
  await click('添加项目', add);
  assert.deepEqual(calls.slice(-2), [['/api/projects/register', {id: 'my-service', root: '/workspace/my-service'}], ['/api/projects', undefined]]);
  assert.equal(document.querySelector('.dialog'), null);
  assert.equal(document.querySelector('select[aria-label="工程项目"]').value, 'my-service');
  await click('移除项目');
  assert.equal(calls.at(-1)[0], '/api/projects');
  await click('确认移除', document.querySelector('.dialog'));
  assert.deepEqual(calls.slice(-2), [['/api/projects/remove', {id: 'my-service'}], ['/api/projects', undefined]]);
  assert.equal(document.querySelector('select[aria-label="工程项目"]').value, 'p');
});

test('GitHub browse filters, previews safely, continues existing work and starts a new delivery', async t => {
  let existingDeliveryId = 'existing';
  const openIds = [];
  const item = {id: '42', type: 'issue', sourceKey: 'gh:42', title: 'Issue title', platformState: 'open'};
  const calls = await render(t, RequirementsHub, {...hubProps, projects: [project], open: id => openIds.push(id)}, path => ({
    '/api/catalog/preferences': {profile: 'default', types: []},
    '/api/catalog/spaces': {spaces: []},
    '/api/sources/github': {sources: [{id: 'gh', container: 'org/repo'}]},
    '/api/sources/github/browse': {items: [item]},
    '/api/sources/github/preview': {sourceId: 'gh', objectId: item.id, type: item.type, projectId: project.id, existingDeliveryId,
      requirement: {title: item.title, body: '<script>unsafe()</script>'}},
    '/api/requirements/prepare': {projectId: 'p', sourceId: 'gh', snapshotId: 'snapshot', mappingRevision: 2, integrationDigest: 'digest', prepareHash: 'hash', directory: '/repo'},
    '/api/deliveries': {id: 'new'}
  })[path]);
  await click('GitHub');
  await change('select[name=type]', 'issue');
  await change('input[type=search]', 'Issue title');
  await click('搜索');
  assert.deepEqual(calls.at(-1), ['/api/sources/github/browse', {sourceId: 'gh', type: 'issue', query: 'Issue title'}]);
  await click('查看详情');
  assert.deepEqual(calls.at(-1), ['/api/sources/github/preview', {sourceId: 'gh', objectId: '42', type: 'issue'}]);
  assert.match(document.querySelector('.dialog').textContent, /<script>unsafe/);
  assert.equal(document.querySelector('script'), null);
  await click('继续开发');
  assert.deepEqual(openIds, ['existing']);
  existingDeliveryId = null;
  await click('查看详情');
  await click('开始分析');
  assert.deepEqual(calls.at(-2), ['/api/requirements/prepare', {projectId: 'p', sourceId: 'gh', objectId: '42', type: 'issue', directoryMode: true, directory: '/repo'}]);
  const [path, {requestKey, ...start}] = calls.at(-1);
  assert.equal(path, '/api/deliveries');
  assert.ok(requestKey);
  assert.deepEqual(start, {projectId: 'p', sourceId: 'gh', objectId: '42', type: 'issue', snapshotId: 'snapshot', mappingRevision: 2, integrationDigest: 'digest', prepareHash: 'hash', directoryMode: true, directory: '/repo', agent: 'codex', notifyFeishu: true});
  assert.deepEqual(openIds, ['existing', 'new']);
});

test('GitHub source editor probes gh, saves selected project and repository, and confirms removal', async t => {
  let sources = [];
  const identity = {available: true, cliPath: '/usr/local/bin/gh', host: 'github.com', profile: 'octocat', account: 'U_fixture', repos: [{fullName: 'org/repo', private: false}]};
  const calls = await render(t, RequirementsHub, {...hubProps, projects: [project]}, (path, body) => {
    if (path === '/api/catalog/preferences') return {profile: 'default', types: []};
    if (path === '/api/catalog/spaces') return {spaces: []};
    if (path === '/api/sources/github') return {sources};
    if (path === '/api/sources/github/probe?host=github.com') return identity;
    if (path === '/api/sources/github/save') {
      const source = {...body, id: body.originalId || 'gh', filters: {states: body.states}};
      sources = [source];
      return {source, sources};
    }
    if (path === '/api/sources/github/browse') return {items: []};
    if (path === '/api/sources/github/delete') { sources = []; return {deleted: body.id, sources}; }
  });
  await click('GitHub');
  assert.ok(document.querySelector('.github-config'));
  await click('添加 GitHub 仓库');
  const editor = document.querySelector('.dialog');
  assert.equal(calls.at(-1)[0], '/api/sources/github/probe?host=github.com');
  assert.match(editor.textContent, /已检测到 gh 登录：@octocat/);
  for (const name of ['cliPath', 'profile', 'account']) assert.equal(editor.querySelector(`input[name=${name}]`).value, identity[name]);
  assert.equal(editor.querySelector('input[name=trustedActors]').value, identity.account);
  assert.equal(editor.querySelector('input[name=container]').list.options[0].value, 'org/repo');
  await change('input[name=container]', 'org/repo');
  await change('select[name=project]', 'p');
  await click('保存来源', editor);
  assert.deepEqual(calls.find(([path]) => path === '/api/sources/github/save')[1], {
    id: '', host: 'github.com', container: 'org/repo', project: 'p', types: ['issue', 'pr'], agent: 'codex',
    enabled: true, manualOnly: true, cliPath: identity.cliPath, profile: identity.profile, account: identity.account,
    trustedActors: [identity.account], states: ['open']
  });
  assert.equal(document.querySelector('.dialog'), null);
  assert.match(document.querySelector('.hub-toolbar select').selectedOptions[0].textContent, /org\/repo · gh/);
  await click('编辑来源');
  assert.equal(document.querySelector('.dialog input[name=container]').value, 'org/repo');
  await click('保存来源', document.querySelector('.dialog'));
  assert.equal(calls.filter(([path]) => path === '/api/sources/github/save').at(-1)[1].originalId, 'gh');
  await click('删除来源');
  assert.ok(!calls.some(([path]) => path === '/api/sources/github/delete'));
  await click('确认删除', document.querySelector('.dialog'));
  assert.deepEqual(calls.slice(-2), [['/api/sources/github/delete', {id: 'gh'}], ['/api/sources/github', undefined]]);
  assert.ok(document.querySelector('.github-config'));
});

test('local requirements create, edit, archive, restore and prepare with project identity', async t => {
  let item;
  const calls = await render(t, RequirementsHub, {...hubProps, projects: [project]}, (path, body) => {
    if (path === '/api/catalog/preferences') return {profile: 'default', types: []};
    if (path === '/api/catalog/spaces') return {spaces: []};
    if (path.startsWith('/api/sources/local?')) return {items: item && (item.state === 'open' || path.includes('includeArchived=1')) ? [item] : []};
    if (path === '/api/sources/local') return item = {...body, id: 'r', state: 'open', revision: 1};
    if (path === '/api/sources/local/update') return item = {...item, ...body, revision: item.revision + 1};
    if (path === '/api/requirements/prepare') return {existingDeliveryId: 'existing-local'};
  });
  await click('本地需求');
  await click('新建本地需求');
  await change('input[name=title]', 'Local');
  await change('input[name=labels]', 'one, two');
  await change('textarea[name=acceptance]', 'Acceptance');
  await click('保存需求');
  assert.deepEqual(calls.find(([path, body]) => path === '/api/sources/local' && body)[1],
    {project: 'p', title: 'Local', labels: ['one', 'two'], body: '', priority: 'normal', acceptance: 'Acceptance'});
  await click('编辑');
  await change('input[name=title]', 'Updated');
  await click('保存需求');
  assert.equal(item.title, 'Updated');
  await click('归档');
  assert.match(document.body.textContent, /没有匹配的本地需求/);
  await act(async () => document.querySelector('.toolbar-check input').click());
  await click('恢复');
  assert.equal(item.state, 'open');
  assert.deepEqual(calls.filter(([path]) => path.endsWith('/update')).map(([, body]) => body.expectedRevision), [1, 2, 3]);
  await click('转入开发');
  assert.match(document.querySelector('.dialog').textContent, /Acceptance/);
  await click('开始分析');
  assert.deepEqual(calls.at(-1), ['/api/requirements/prepare', {projectId: 'p', sourceId: 'local-p', objectId: 'r', type: 'requirement', directoryMode: true, directory: '/repo'}]);
  assert.match(document.querySelector('.dialog').textContent, /继续开发/);
});

test('local requirements mount compact Swarm setup and start directly with the local source identity', async t => {
  const opened = [];
  const calls = await render(t, RequirementsHub, {...hubProps, projects: [project], open: id => opened.push(id)}, (path, body, method) => {
    if (path.startsWith('/api/sources/local?')) return {items: [{id: 'r', project: 'p', title: 'Local room', labels: [], body: '', state: 'open', priority: 'normal'}]};
    if (path === '/api/rooms/v2/start' && method === 'POST') return {deliveryId: 'local-room'};
    return {
      '/api/catalog/preferences': {profile: 'default', types: []},
      '/api/catalog/spaces': {spaces: []}
    }[path];
  });
  await click('本地需求');
  await click('转入开发');
  const dialog = document.querySelector('.dialog');
  assert.match(dialog.textContent, /普通交付.*小黑屋团队协作.*开始分析/s);
  assert.equal(dialog.querySelector('.room-setup'), null);
  await change('.development-entry > label > select', 'room');
  assert.match(dialog.querySelector('.room-setup.room2-start-compact').textContent, /单协调员/);
  assert.doesNotMatch(dialog.textContent, /开始分析|执行 Agent/);
  await click('一键启动小黑屋', dialog);
  const roomCalls = calls.filter(([path]) => path.startsWith('/api/room'));
  assert.equal(roomCalls.length, 1);
  const [path, {requestKey, ...start}] = roomCalls[0];
  assert.match(requestKey, /^[0-9a-f-]{36}$/);
  assert.deepEqual([path, start], ['/api/rooms/v2/start', {
    projectId: 'p', directory: '/repo', title: 'Local room', goal: '【来源：local-p · 类型：requirement · ID：r】\n\nLocal room',
    coordinatorBackend: 'codex', notifyFeishu: true
  }]);
  assert.deepEqual(opened, ['local-room']);
  assert.equal(document.querySelector('.dialog'), null);
});

test('memory requests use the selected project and Bank, and never inject returned HTML', async t => {
  const policy = {enabled: true, bankId: 'shared', autoRecall: false, autoRetain: false};
  const record = {id: 'one', type: 'world', text: '<img src=x onerror=alert(1)>', tags: ['example'], date: '2026-11-26'};
  const calls = await render(t, MemoryPage, {projects: [project]}, (path, body) => ({
    '/api/memory/status': {online: true, latencyMs: 3, banks: [{bank_id: 'shared'}], bankFacts: {shared: 1}, projects: {p: policy}, projectOverrides: {p: {}}},
    '/api/memory/search': {results: [record]},
    '/api/memory/reflect': {text: '## Synthesis\n\n<script>unsafe()</script>'},
    '/api/memory/list?bankId=custom&limit=30': {memories: {items: [record]}, documents: {items: [{id: 'd', metadata: {title: 'Document title'}}]}},
    '/api/memory/config': {...policy, bankId: body?.bankId, enabled: body?.enabled},
    '/api/memory/retain': {success: true}
  })[path]);
  assert.match(document.body.textContent, /记忆服务在线/);
  assert.equal(document.querySelector('[aria-label="记忆设置"]'), null);
  await click('记忆设置');
  const diagnostics = document.querySelector('[aria-label="记忆设置"] details');
  assert.equal(diagnostics.open, false);
  await act(async () => diagnostics.querySelector('summary').click());
  assert.equal(diagnostics.open, true);
  assert.match(diagnostics.textContent, /3 ms.*1 条事实/s);
  assert.equal(document.querySelector('select[name=enabled]').value, 'inherit');
  await change('select[name=enabled]', 'true');
  await change('input[name=bankId]', 'custom');
  await click('保存策略');
  assert.deepEqual(calls.at(-1), ['/api/memory/config', {projectId: 'p', enabled: true, bankId: 'custom'}]);
  await change('input[type=search]', 'design');
  await click('语义搜索');
  assert.deepEqual(calls.at(-1), ['/api/memory/search', {projectId: 'p', query: 'design'}]);
  assert.match(document.body.textContent, /<img src=x/);
  assert.equal(document.querySelector('img'), null);
  await click('深度总结');
  assert.equal(calls.at(-1)[0], '/api/memory/reflect');
  assert.match(document.body.textContent, /Synthesis.*<script>unsafe/s);
  assert.equal(document.querySelector('script'), null);
  await click('近期记录');
  assert.equal(calls.at(-1)[0], '/api/memory/list?bankId=custom&limit=30');
  assert.match(document.body.textContent, /最近记忆.*文档记录.*Document title/s);
  await change('.toolbar > label select', '');
  await change('input[name=bank]', 'custom');
  await click('使用 Bank');
  await click('记录经验');
  await change('select[name=kind]', 'correction');
  await change('input[name=title]', 'Correction');
  await change('textarea[name=content]', 'Corrected fact');
  await change('input[name=tags]', 'one, two');
  await click('写入记忆');
  assert.deepEqual(calls.at(-1), ['/api/memory/retain', {bankId: 'custom', kind: 'correction', title: 'Correction', content: 'Corrected fact', tags: ['one', 'two']}]);
  assert.match(document.body.textContent, /已写入项目记忆/);
});

test('channel cards show backend metadata and only enabled implementations can be probed', async t => {
  const channels = [['feishu', '飞书', 'disabled'], ['telegram', 'Telegram', 'not_started'], ['qq', 'QQ', 'planned'], ['wechat', '微信', 'planned']]
    .map(([id, name, status]) => ({id, name, status, enabled: id === 'telegram', implemented: id === 'feishu' || id === 'telegram',
      protocol: 'Fixture protocol', accountId: 'owner', ownerConfigured: id === 'telegram', capabilities: {cards: true}, requiredEnv: ['BOT_TOKEN'], note: 'Fixture channel'}));
  const calls = await render(t, ChannelsPage, {}, path => path === '/api/channels' ? {channels} : {ok: true, status: 'connected', bot: {username: 'fixture_bot'}});
  const cards = [...document.querySelectorAll('[aria-label="渠道列表"] .channel-card')];
  assert.deepEqual(cards.map(card => card.querySelector('h2').textContent), ['飞书', 'Telegram', '个人微信']);
  assert.equal([...document.querySelectorAll('.channel-card button')].filter(b => b.textContent === '测试连接').length, 1);
  const advanced = cards[1].querySelector('details');
  assert.equal(advanced.open, false);
  await act(async () => advanced.querySelector('summary').click());
  assert.equal(advanced.open, true);
  assert.match(advanced.textContent, /Fixture protocol.*BOT_TOKEN/s);
  await click('测试连接', advanced);
  assert.deepEqual(calls.at(-1), ['/api/channels/test', {channel: 'telegram'}]);
  assert.match(cards[1].textContent, /连接正常 · 已连接 · @fixture_bot/);
});

test('Telegram configuration can enable a disabled channel and refreshes the card from the save response', async t => {
  const telegram = {id: 'telegram', name: 'Telegram', status: 'disabled', implemented: true, enabled: false,
    protocol: 'Bot API', capabilities: {}, requiredEnv: ['TELEGRAM_BOT_TOKEN'], tokenConfigured: false};
  let finishSave;
  const calls = await render(t, ChannelsPage, {}, (path, body) => {
    if (path === '/api/channels') return {channels: [telegram]};
    if (path === '/api/channels/config') return new Promise(resolve => {
      finishSave = () => resolve({channels: [{...telegram, ...body, botToken: undefined,
        status: 'not_started', tokenConfigured: true, ownerConfigured: true}], warning: '重启 Darwin 后生效'});
    });
  });
  const card = document.querySelector('.channel-card');
  assert.deepEqual([...card.querySelectorAll('button')].map(b => b.textContent), ['开始配对', '手动配置']);
  const advanced = card.querySelector('details');
  assert.equal(advanced.open, false);
  await act(async () => advanced.querySelector('summary').click());
  assert.equal(advanced.open, true);
  await click('手动配置', advanced);
  const dialog = document.querySelector('[aria-label="配置 Telegram 渠道"]');
  const enabled = dialog.querySelector('input[name=enabled]'), token = dialog.querySelector('input[name=botToken]');
  assert.equal(enabled.checked, false);
  assert.equal(dialog.querySelector('input[name=accountId]').value, 'default');
  assert.equal(token.type, 'password');
  assert.match(token.placeholder, /将写入本机 \.env/);
  await act(async () => enabled.click());
  await change('input[name=accountId]', 'my-bot');
  await change('input[name=ownerChatId]', '123456789');
  await change('input[name=allowedGroupIds]', '-100123, -100456');
  await change('input[name=botToken]', '123:fixture');
  await act(async () => dialog.querySelector('summary').click());
  await change('input[name=apiBase]', 'https://api.telegram.org');
  await click('保存配置', dialog);
  const save = dialog.querySelector('footer button');
  assert.equal(save.matches(':disabled'), true);
  await act(async () => save.click());
  assert.equal(calls.filter(([path]) => path === '/api/channels/config').length, 1);
  assert.deepEqual(calls.at(-1), ['/api/channels/config', {channel: 'telegram', enabled: true, accountId: 'my-bot',
    ownerChatId: '123456789', allowedGroupIds: ['-100123', '-100456'], botToken: '123:fixture', apiBase: 'https://api.telegram.org'}]);
  await act(async () => finishSave());
  assert.equal(document.querySelector('.dialog'), null);
  assert.equal(card.querySelector('.status').textContent, '未连接');
  assert.match(advanced.textContent, /测试连接.*my-bot.*已配置/s);
  assert.match(document.querySelector('[role=alert]').textContent, /重启 Darwin 后生效/);
  await click('手动配置', advanced);
  const savedToken = document.querySelector('.dialog input[name=botToken]');
  assert.equal(savedToken.value, '');
  assert.equal(savedToken.placeholder, '已配置，留空保持不变');
});

test('Telegram pairing disables duplicate clicks and refreshes connection status', async t => {
  const telegram = {id: 'telegram', name: 'Telegram', status: 'disabled', implemented: true, enabled: false};
  let finishPair, status = 'disconnected';
  const calls = await render(t, ChannelsPage, {}, path => {
    if (path === '/api/channels') return {channels: [telegram], telegram: {status, label: '@fixture_bot'}};
    if (path === '/api/channels/telegram/start') return new Promise(resolve => {
      finishPair = () => { status = 'connected'; resolve({}); };
    });
  });
  const card = document.querySelector('.channel-card');
  const pair = card.querySelector('button[type=submit]'), refresh = document.querySelector('.page-head button');
  assert.equal(pair.disabled, true);
  await change('#telegram-bot-token', '123:fixture');
  await click('开始配对', card);
  assert.equal(pair.disabled, true);
  assert.equal(refresh.disabled, true);
  await act(async () => { pair.click(); refresh.click(); });
  assert.deepEqual(calls, [
    ['/api/channels', undefined], ['/api/channels/telegram/start', {token: '123:fixture'}]
  ]);
  await act(async () => finishPair());
  assert.equal(card.querySelector('.status').textContent, '已连接');
  assert.deepEqual(calls.at(-1), ['/api/channels', undefined]);
  await click('刷新状态');
  assert.equal(calls.filter(([path]) => path === '/api/channels').length, 3);
});

test('automation loads scheduled tasks and posts task actions without allowing repeat clicks', async t => {
  const path = '/api/automation/tasks', actionPath = path + '/action', tasksDir = '/repo/tasks';
  const lastRunAt = '2026-11-26T08:00:00Z', nextRunAt = '2026-11-27T08:00:00Z';
  const daily = {id: 'daily', agent: 'codex', project: 'p', schedule: '0 8 * * *', enabled: true,
    running: false, blocked: false, lastRunAt, nextRunAt, lastStatus: 'completed',
    history: [{id: 'run-1', startedAt: lastRunAt, state: 'completed'}]};
  const blocked = {...daily, id: 'blocked', blocked: true, lastStatus: 'unknown', lastError: '上次运行待核实', failureReason: '提交结果未知', history: []};
  let available = true, offline = false, finishRun;
  const calls = await render(t, AutomationPage, {}, (url, body, method) => {
    assert.equal(url, body ? actionPath : path);
    assert.equal(method, body ? 'POST' : 'GET');
    if (offline) throw new Error('offline');
    if (body?.action === 'run') return new Promise(resolve => { finishRun = resolve; });
    if (body?.action === 'stop') daily.running = false;
    if (body?.action === 'pause') daily.enabled = false;
    if (body?.action === 'resume') daily.enabled = true;
    if (body?.action === 'recover') blocked.blocked = false;
    return {available, tasksDir, tasks: available ? [daily, blocked] : [], ...(body && {message: `${body.action} 已完成`})};
  });
  assert.deepEqual(calls, [[path, undefined]]);
  const scripts = document.querySelector('[aria-label="定时任务"] > details');
  assert.equal(scripts.open, false);
  assert.equal(scripts.querySelector('summary').textContent, '脚本任务管理');
  await act(async () => scripts.querySelector('summary').click());
  assert.equal(scripts.open, true);
  assert.match(scripts.textContent, /任务目录：\/repo\/tasks/);
  const [dailyRow, blockedRow] = document.querySelectorAll('.list-surface .item-row');
  assert.match(dailyRow.textContent, /daily.*已启用.*codex · p · 0 8 \* \* \*.*上次运行：.*成功.*下次排程：/);
  assert.match(blockedRow.textContent, /已阻塞.*上次运行待核实.*提交结果未知/);
  assert.equal(dailyRow.querySelector('details').open, false);
  assert.match(dailyRow.querySelector('details').textContent, /最近运行记录（1）.*run-1.*成功/);
  await click('校验配置', scripts);
  assert.equal(document.querySelector('[role=status]').textContent, 'validate 已完成');
  await click('重新加载', scripts);
  await click('立即执行', dailyRow);
  const run = [...dailyRow.querySelectorAll('button')].find(button => button.textContent === '立即执行');
  assert.equal(run.disabled, true);
  assert.equal(document.querySelector('[role=status]').textContent, '正在立即执行…');
  await act(async () => run.click());
  assert.equal(calls.filter(([, body]) => body?.action === 'run').length, 1);
  daily.running = true;
  await act(async () => finishRun({available, tasksDir, tasks: [daily, blocked], message: '已请求执行'}));
  assert.equal(dailyRow.querySelector('.status').textContent, '执行中');
  await click('停止', dailyRow);
  await click('暂停', dailyRow);
  assert.equal(dailyRow.querySelector('.status').textContent, '已暂停');
  await click('恢复', dailyRow);
  await click('核实恢复', blockedRow);
  assert.equal(blockedRow.querySelector('.status').textContent, '已启用');
  assert.deepEqual(calls.filter(([url]) => url === actionPath).map(([, body]) => body), [
    {action: 'validate'}, {action: 'reload'}, {action: 'run', id: 'daily'}, {action: 'stop', id: 'daily'},
    {action: 'pause', id: 'daily'}, {action: 'resume', id: 'daily'}, {action: 'recover', id: 'blocked'}
  ]);
  assert.equal(calls.filter(([url]) => url === path).length, 1);
  offline = true;
  await click('刷新');
  assert.match(document.querySelector('[role=alert]').textContent, /本机连接中断/);
  offline = false;
  available = false;
  await click('刷新');
  assert.deepEqual(calls.at(-1), [path, undefined]);
  assert.match(document.body.textContent, /定时任务调度器未启用/);
  assert.match(document.querySelector('.empty').textContent, /暂无定时任务.*新建定时任务.*脚本任务管理.*加载已有脚本任务/);
  assert.match(scripts.textContent, /任务目录：\/repo\/tasks/);
  assert.equal([...scripts.querySelectorAll('button')].find(button => button.textContent === '重新加载').disabled, true);
});

test('automation loads evolution on tab selection and posts schedule, manual run, and record actions', async t => {
  const path = '/api/automation/evolution', actionPath = path + '/action';
  const unknown = {id: 'a123456789', kind: 'god', project: 'p', commit: 'c123456789', state: 'unknown',
    type: 'candidate', error: '安装结果待核实', hasRequest: true, maintenanceReleased: false};
  const blocked = {id: 'b123456789', title: '修复测试', kind: 'loopx', project: 'p', state: 'blocked', type: 'candidate'};
  const discovery = {id: 'd123456789', project: 'p', state: 'failed', type: 'discovery'};
  const targets = [{name: 'god', project: 'p', root: '/repo/god'}, {name: 'loopx', project: 'p', root: '/repo/loopx'}];
  let enabled = true, paused = false;
  const calls = await render(t, AutomationPage, {}, (url, body, method) => {
    if (url === '/api/automation/tasks') return {available: true, tasksDir: '/repo/tasks', tasks: []};
    assert.equal(url, body ? actionPath : path);
    assert.equal(method, body ? 'POST' : 'GET');
    if (body?.action === 'pause') paused = true;
    if (body?.action === 'release') unknown.maintenanceReleased = true;
    return {enabled, paused, executor: 'codex', reviewer: 'claude', summary: '当前有两条改进待处理',
      targets, records: [unknown, blocked, discovery], ...(body && {message: `${body.action} 已完成`})};
  });
  assert.deepEqual(calls, [['/api/automation/tasks', undefined]]);
  await click('自进化');
  assert.deepEqual(calls.at(-1), [path, undefined]);
  const panel = document.querySelector('.panel');
  assert.match(panel.textContent, /已启用.*当前有两条改进待处理.*执行 Agent · codex.*审查 Agent · claude/);
  assert.deepEqual([...panel.querySelectorAll('.cap-chip')].map(chip => chip.textContent), ['Darwin 主系统', 'Loopx 工作流']);
  await click('暂停排程');
  assert.equal(panel.querySelector('.status').textContent, '已暂停');
  await click('手动发起改进');
  const dialog = document.querySelector('[aria-label="发起自进化改进"]');
  assert.equal(dialog.querySelector('textarea[name=requirement]').required, true);
  assert.equal(dialog.querySelector('input[name=title]').required, false);
  await change('select[name=target]', 'loopx');
  await change('input[name=title]', '简化反馈');
  await change('textarea[name=requirement]', '合并重复提示');
  await click('发起改进', dialog);
  assert.equal(document.querySelector('[role=dialog]'), null);
  assert.equal(document.querySelector('[role=status]').textContent, 'run 已完成');
  const [unknownRow, blockedRow, discoveryRow] = document.querySelectorAll('.list-surface .item-row');
  assert.match(unknownRow.textContent, /Darwin 主系统.*待核实.*a1234567 · Darwin 主系统 · p · c1234567.*安装结果待核实/);
  assert.match(blockedRow.textContent, /修复测试.*已阻塞.*Loopx 工作流/);
  assert.match(discoveryRow.textContent, /复盘.*失败/);
  assert.equal(discoveryRow.querySelector('button'), null);
  await click('核实恢复', unknownRow);
  await click('解除维护锁定', unknownRow);
  assert.doesNotMatch(unknownRow.textContent, /解除维护锁定/);
  await click('重试', blockedRow);
  assert.deepEqual(calls.filter(([url]) => url === actionPath).map(([, body]) => body), [
    {action: 'pause'}, {action: 'run', target: 'loopx', title: '简化反馈', requirement: '合并重复提示'},
    {action: 'recover', id: unknown.id}, {action: 'release', id: unknown.id}, {action: 'retry', id: blocked.id}
  ]);
  enabled = false;
  await click('刷新');
  assert.match(panel.textContent, /自进化当前未启用.*在系统配置中开启/);
  assert.equal(panel.querySelector('.primary').disabled, true);
  assert.equal([...panel.querySelectorAll('button')].find(button => button.textContent === '恢复排程').disabled, true);
});

test('automation displays prompt preview, Chinese cron summary, and creates visual tasks', async t => {
  const path = '/api/automation/tasks', actionPath = path + '/action', tasksDir = '/repo/tasks';
  const options = {
    projects: ['god', 'loopx'],
    agents: [{id: 'codex', label: 'codex'}, {id: 'pi', label: 'pi'}],
    defaults: {agent: 'codex', missedPolicy: 'skip', timeoutMinutes: 30, piProvider: 'global-provider', piModel: 'global-model'}
  };
  let tasks = [
    {
      id: 'inspect',
      name: '每日需求巡检',
      description: '汇总当天开放需求',
      agent: 'codex',
      project: 'god',
      schedule: '30 9 * * 1-5',
      enabled: true,
      definitionEnabled: true,
      running: false,
      blocked: false,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      nextRunAt: '2026-11-27T09:30:00Z',
      failureReason: null,
      timeoutMinutes: 45,
      missedPolicy: 'once',
      sourceKind: 'json',
      sourceFile: 'inspect.json',
      editable: true,
      prompt: '请检查当前待办需求并输出汇总报告。',
      history: []
    }
  ];

  const calls = await render(t, AutomationPage, {}, (url, body, method) => {
    assert.equal(url, body ? actionPath : path);
    assert.equal(method, body ? 'POST' : 'GET');
    if (body?.action === 'create') {
      tasks = [...tasks, {
        ...body.task,
        definitionEnabled: body.task.enabled,
        running: false,
        blocked: false,
        lastRunAt: null,
        lastStatus: null,
        lastError: null,
        nextRunAt: null,
        failureReason: null,
        sourceKind: 'json',
        sourceFile: `${body.task.id}.json`,
        editable: true,
        history: []
      }];
      return {available: true, tasksDir, options, tasks, message: `已创建任务 ${body.task.id}`};
    }
    return {available: true, tasksDir, options, tasks};
  });

  const row = document.querySelector('.list-surface .item-row');
  assert.match(row.textContent, /每日需求巡检.*已启用.*可视化/);
  assert.match(row.textContent, /codex · god · 30 9 \* \* 1-5 · 工作日（周一至周五）09:30/);
  assert.match(row.textContent, /超时 45 分钟/);
  assert.match(row.textContent, /错过补跑/);
  assert.match(row.textContent, /汇总当天开放需求/);
  assert.equal(row.querySelector('.task-report-preview').textContent, '请检查当前待办需求并输出汇总报告。');

  await click('新建定时任务');
  const dialog = document.querySelector('[aria-label="新建定时任务"]');
  assert.ok(dialog);
  const advanced = dialog.querySelector('.task-advanced');
  assert.equal(advanced.open, false);
  await act(async () => advanced.querySelector('summary').click());
  assert.equal(advanced.open, true);
  await change('.dialog input[name=id]', 'weekly-sync');
  await change('.dialog input[name=name]', '周报汇总');
  await change('.dialog select[name=project]', 'loopx');
  await change('.dialog select[name=agent]', 'pi');
  assert.equal(dialog.querySelector('input[name=piProvider]').value, '');
  assert.match(dialog.querySelector('input[name=piProvider]').placeholder, /global-provider/);
  assert.equal(dialog.querySelector('input[name=piModel]').value, '');
  assert.match(dialog.querySelector('input[name=piModel]').placeholder, /global-model/);

  // 切换到「每周」并选周三、周五 18:15
  await click('每周', dialog);
  await click('周三', dialog);
  await click('周五', dialog);
  await change('.dialog select[name=cronHour]', '18');
  await change('.dialog select[name=cronMinute]', '15');
  assert.match(dialog.querySelector('.cron-preview').textContent, /15 18 \* \* 1,3,5/);
  assert.match(dialog.querySelector('.cron-preview').textContent, /每周一、三、五 18:15/);

  // 测试切换到「自定义」模式
  await click('自定义', dialog);
  await change('.dialog input[name=cronExpression]', 'bad-cron');
  assert.match(dialog.querySelector('.cron-preview-error').textContent, /必须包含 5 个字段/);
  assert.equal([...dialog.querySelectorAll('button')].find(b => b.textContent === '创建任务').disabled, true);

  // 切回「工作日」并设置 09:30
  await click('工作日', dialog);
  await change('.dialog select[name=cronHour]', '9');
  await change('.dialog select[name=cronMinute]', '30');
  assert.match(dialog.querySelector('.cron-preview').textContent, /30 9 \* \* 1-5.*工作日（周一至周五）09:30/);

  await click('+ 当前时间 {{now}}', dialog);
  await change('.dialog textarea[name=prompt]', '生成本周周报 {{now}}');
  await change('.dialog input[name=piModel]', 'claude-sonnet-4');

  await click('创建任务', dialog);
  assert.equal(document.querySelector('[role=dialog]'), null);
  assert.equal(document.querySelector('[role=status]').textContent, '已创建任务 weekly-sync');

  const createCall = calls.find(([, body]) => body?.action === 'create');
  assert.deepEqual(createCall[1], {
    action: 'create',
    task: {
      id: 'weekly-sync',
      name: '周报汇总',
      agent: 'pi',
      project: 'loopx',
      schedule: '30 9 * * 1-5',
      prompt: '生成本周周报 {{now}}',
      enabled: true,
      timeoutMinutes: 30,
      missedPolicy: 'skip',
      piModel: 'claude-sonnet-4'
    }
  });
});

test('automation edits and deletes editable tasks with confirmation', async t => {
  const path = '/api/automation/tasks', actionPath = path + '/action', tasksDir = '/repo/tasks';
  const options = {
    projects: ['god'],
    agents: [{id: 'codex', label: 'codex'}, {id: 'pi', label: 'pi'}],
    defaults: {agent: 'codex', missedPolicy: 'skip', timeoutMinutes: 30, piProvider: 'global-provider', piModel: 'global-model'}
  };
  let tasks = [
    {
      id: 'editable-task',
      name: '巡检任务',
      description: '旧描述',
      agent: 'pi',
      project: 'god',
      schedule: '0 8 * * *',
      enabled: true,
      definitionEnabled: true,
      running: false,
      blocked: false,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      nextRunAt: null,
      failureReason: null,
      timeoutMinutes: 60,
      missedPolicy: 'once',
      piProvider: 'anthropic',
      piModel: 'claude-3-7',
      sourceKind: 'json',
      sourceFile: 'editable-task.json',
      editable: true,
      prompt: '原始 Prompt',
      history: []
    }
  ];

  const calls = await render(t, AutomationPage, {}, (url, body) => {
    if (body?.action === 'update') {
      tasks = tasks.map(item => item.id === body.id ? {...item, ...body.task} : item);
      return {available: true, tasksDir, options, tasks, message: '已更新任务'};
    }
    if (body?.action === 'delete') {
      tasks = tasks.filter(item => item.id !== body.id);
      return {available: true, tasksDir, options, tasks, message: '已删除任务'};
    }
    return {available: true, tasksDir, options, tasks};
  });

  const row = document.querySelector('.list-surface .item-row');
  await click('编辑', row);
  const editDialog = document.querySelector('[aria-label="编辑定时任务：editable-task"]');
  assert.ok(editDialog);
  assert.equal(editDialog.querySelector('input[name=id]').disabled, true);
  assert.equal(editDialog.querySelector('input[name=name]').value, '巡检任务');
  assert.equal(editDialog.querySelector('textarea[name=prompt]').value, '原始 Prompt');
  assert.equal(editDialog.querySelector('.task-advanced').open, true);
  assert.equal(editDialog.querySelector('input[name=piModel]').value, 'claude-3-7');

  // 切换 agent 为 codex 时不应上传 piProvider/piModel
  await change('.dialog select[name=agent]', 'codex');
  assert.equal(editDialog.querySelector('input[name=piModel]'), null);
  await change('.dialog input[name=name]', '巡检任务 v2');
  await change('.dialog textarea[name=prompt]', '更新后的 Prompt');
  await click('保存修改', editDialog);

  assert.equal(document.querySelector('[role=dialog]'), null);
  assert.equal(document.querySelector('[role=status]').textContent, '已更新任务');
  const updateCall = calls.find(([, body]) => body?.action === 'update');
  assert.deepEqual(updateCall, [actionPath, {
    action: 'update',
    id: 'editable-task',
    task: {
      name: '巡检任务 v2',
      description: '旧描述',
      agent: 'codex',
      project: 'god',
      schedule: '0 8 * * *',
      prompt: '更新后的 Prompt',
      enabled: true,
      timeoutMinutes: 60,
      missedPolicy: 'once'
    }
  }]);

  await click('删除', document.querySelector('.list-surface .item-row'));
  const deleteDialog = document.querySelector('[aria-label="删除定时任务"]');
  assert.match(deleteDialog.textContent, /巡检任务 v2.*editable-task/);
  await click('确认删除', deleteDialog);

  assert.equal(document.querySelector('[role=dialog]'), null);
  assert.equal(document.querySelector('[role=status]').textContent, '已删除任务');
  assert.equal(document.querySelectorAll('.list-surface .item-row').length, 0);
  assert.deepEqual(calls.find(([, body]) => body?.action === 'delete'), [actionPath, {action: 'delete', id: 'editable-task'}]);
});

test('automation hides edit/delete for script tasks and views readonly source and reports', async t => {
  const path = '/api/automation/tasks', tasksDir = '/repo/tasks';
  const scriptTask = {
    id: 'legacy-script',
    agent: 'codex',
    project: 'god',
    schedule: '0 */2 * * *',
    enabled: false,
    definitionEnabled: false,
    running: false,
    blocked: false,
    lastRunAt: '2026-11-26T08:00:00Z',
    lastStatus: 'completed',
    lastError: null,
    nextRunAt: null,
    failureReason: null,
    sourceKind: 'script',
    sourceFile: 'legacy-script.mjs',
    editable: false,
    history: [{id: 'run-9', startedAt: '2026-11-26T08:00:00Z', state: 'completed', hasReport: true, reportPreview: '检查通过'}]
  };

  const calls = await render(t, AutomationPage, {}, (url) => {
    if (url === '/api/automation/tasks/legacy-script') {
      return {
        task: scriptTask,
        source: 'export default { id: "legacy-script", token: "***" };',
        sourceTruncated: true,
        upcomingRuns: ['2026-11-27T02:00:00Z', '2026-11-27T04:00:00Z'],
        runs: [
          {
            id: 'run-9',
            state: 'completed',
            startedAt: '2026-11-26T08:00:00Z',
            endedAt: '2026-11-26T08:01:00Z',
            error: null,
            model: 'gpt-5',
            report: '## 执行报告\n\n- 状态正常'
          }
        ]
      };
    }
    return {available: true, tasksDir, tasks: [scriptTask]};
  });

  const row = document.querySelector('.list-surface .item-row');
  assert.equal(row.querySelector('.status').textContent, '已停用');
  assert.match(row.textContent, /脚本.*每 2 小时（第 00 分）/);
  assert.match(row.textContent, /脚本任务 · legacy-script\.mjs/);
  assert.equal([...row.querySelectorAll('button')].find(b => b.textContent === '编辑'), undefined);
  assert.equal([...row.querySelectorAll('button')].find(b => b.textContent === '删除'), undefined);
  assert.equal([...row.querySelectorAll('button')].find(b => b.textContent === '立即执行').disabled, true);
  assert.equal([...row.querySelectorAll('button')].find(b => b.textContent === '恢复').disabled, true);

  await click('详情', row);
  const detailDialog = document.querySelector('[aria-label="任务内容：legacy-script"]');
  assert.ok(detailDialog);
  assert.match(detailDialog.textContent, /只读查看；敏感凭证已脱敏/);
  assert.match(detailDialog.textContent, /已截断/);
  assert.match(detailDialog.textContent, /export default \{ id: "legacy-script", token: "\*\*\*" \};/);
  assert.match(detailDialog.textContent, /后续计划执行时间/);
  assert.equal(detailDialog.querySelectorAll('.task-upcoming-list li').length, 2);
  assert.match(detailDialog.textContent, /查看运行报告.*执行报告.*状态正常/);
  assert.equal(calls.at(-1)[0], '/api/automation/tasks/legacy-script');
  await click('关闭', detailDialog);
  assert.equal(document.querySelector('[role=dialog]'), null);
});
