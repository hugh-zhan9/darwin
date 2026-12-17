import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React, {act} from 'react';

const dir = mkdtempSync('/tmp/darwin-shell-ui-');
symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
buildSync({
  entryPoints: ['packages/god-ui/main.jsx', 'packages/god-ui/agent-select.jsx', 'packages/god-ui/automation.jsx', 'packages/god-ui/room-v2.jsx', 'packages/god-ui/bug-watch.jsx'],
  outdir: dir,
  outExtension: {'.js': '.mjs'},
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  loader: {'.css': 'empty'}
});

globalThis.__DARWIN_NO_AUTO_MOUNT__ = true;
const dom = new JSDOM('<!doctype html><div id="root"></div>', {url: 'http://localhost/'});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.location = dom.window.location;
globalThis.history = dom.window.history;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window.scrollTo = () => {};
const eventSources = [];
class FakeEventSource {
  constructor() { this.listeners = new Map(); eventSources.push(this); }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  emit(type, data) { this.listeners.get(type)?.({data: JSON.stringify(data)}); }
  close() {}
}
globalThis.EventSource = FakeEventSource;

const {createRoot} = await import('react-dom/client');
const {App} = await import(pathToFileURL(join(dir, 'main.mjs')));
const {AgentCapabilitiesContext, AgentSelect} = await import(pathToFileURL(join(dir, 'agent-select.mjs')));
const {AutomationPage} = await import(pathToFileURL(join(dir, 'automation.mjs')));
const {Room2StartForm, Room2Delivery} = await import(pathToFileURL(join(dir, 'room-v2.mjs')));
const {BugWatchPanel} = await import(pathToFileURL(join(dir, 'bug-watch.mjs')));

test.after(() => {
  delete globalThis.__DARWIN_NO_AUTO_MOUNT__;
  dom.window.close();
  rmSync(dir, {recursive: true, force: true});
});

async function click(name, parent = document) {
  const button = [...parent.querySelectorAll('button')].find(b => b.textContent.trim() === name);
  assert.ok(button, `button not found: ${name}`);
  await act(async () => button.click());
}

test('App renders 5-item sidebar, collapses archived deliveries, opens Settings sub-tabs and preserves deep links with #ticket', async t => {
  const projects = [
    {id: 'alpha', root: '/alpha', directory: '/alpha', revision: 1, executor: 'codex', reviewer: 'claude', repositories: []},
    {id: 'beta', root: '/beta', directory: '/beta', revision: 1, executor: 'agy', reviewer: 'codex', repositories: []}
  ];
  const deliveries = [
    {id: 'active-1', title: '活跃小黑屋', project: 'alpha', executionMode: 'room/v2', phaseLabel: '小黑屋', state: 'running', summary: '正在推进'},
    {id: 'done-1', title: '已完成归档', project: 'beta', executionMode: 'room/v2', phaseLabel: '小黑屋', state: 'completed', summary: '已收口'}
  ];
  const backends = [
    {id: 'codex', label: 'Codex', available: true, authentication: 'unverified', domains: {room2: true, project: true, automation: true, bugWatch: true}},
    {id: 'agy', label: 'AGY', available: true, authentication: 'unverified', domains: {room2: true, project: true, automation: true, bugWatch: true}},
    {id: 'claude', label: 'Claude', available: false, authentication: 'unverified', reason: 'claude_unconfigured', domains: {room2: false, project: true, automation: true, bugWatch: true}}
  ];
  const fetched = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    fetched.push(url);
    const json = value => ({ok: true, json: async () => value});
    if (url === '/api/pair') return json({csrf: 'csrf-1'});
    if (url === '/api/session') return json({csrf: 'csrf-1', eventCursor: 0});
    if (url === '/api/projects') return json({projects, defaultRoot: '/workspace', sources: []});
    if (url === '/api/deliveries') return json({deliveries});
    if (url === '/api/agents') return json({backends, defaultAgent: 'codex', observedAt: null});
    if (url === '/api/agents/discovery') return json({instances: [], backends, observedAt: 1});
    if (url === '/api/catalog/preferences') return json({profile: 'default', space: 'qs', types: ['story'], revision: 1});
    if (url === '/api/catalog/spaces') return json({spaces: [{id: 'qs', name: 'QS项目空间'}], host: 'project.feishu.cn', account: 'me'});
    if (url === '/api/catalog/types') return json([{id: 'story', name: '需求'}, {id: 'issue', name: '缺陷'}]);
    if (url === '/api/deliveries/done-1') return json({...deliveries[1], room: {state: 'completed', members: []}, members: [], messages: []});
    if (url.startsWith('/api/deliveries/done-1/room2/messages')) return json({messages: [], nextCursor: null});
    return json({});
  };
  dom.reconfigure({url: 'http://localhost/?delivery=done-1#ticket=tok123'});
  const root = createRoot(document.getElementById('root'));
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; });

  await act(async () => root.render(React.createElement(App)));

  assert.ok(fetched.includes('/api/pair'));
  assert.equal(dom.window.location.search, '?delivery=done-1');
  assert.equal(dom.window.location.hash, '');

  const navButtons = [...document.querySelectorAll('nav[aria-label="工作台导航"] button span')].map(el => el.textContent);
  assert.deepEqual(navButtons, ['工作台', '需求中心', '小黑屋', '自动化', '设置']);

  // Return to Home and verify archived deliveries are collapsed inside <details>
  await click('工作台', document.querySelector('nav'));
  assert.equal(document.querySelectorAll('#all-deliveries > .list-surface .item-row').length, 1);
  const archive = document.querySelector('.home-archive');
  assert.ok(archive);
  assert.equal(archive.open, false);
  assert.match(archive.textContent, /已完成归档/);

  // Navigate to Settings and switch sub-tabs
  await click('设置', document.querySelector('nav'));
  const tabLabels = [...document.querySelectorAll('[aria-label="设置视图"] button')].map(b => b.textContent);
  assert.deepEqual(tabLabels, ['项目设置', '需求来源', 'Agent 状态', '消息渠道', '项目记忆', '高级与会话']);
  await click('需求来源', document.querySelector('[aria-label="设置视图"]'));
  assert.match(document.body.textContent, /飞书项目（Meegle）来源设置.*QS项目空间.*多账号配置/s);
  await click('Agent 状态', document.querySelector('[aria-label="设置视图"]'));
  assert.match(document.body.textContent, /Agent 可用性与诊断.*Codex.*Claude.*未配置凭据/s);
});

test('AgentSelect preserves unavailable saved backend with diagnostic link and AutomationPage hides disabled evolution', async t => {
  const diagnosed = [];
  const backends = [
    {id: 'codex', label: 'Codex', available: true, domains: {room2: true, project: true, automation: true, bugWatch: true}},
    {id: 'claude', label: 'Claude', available: false, reason: 'claude_unconfigured', domains: {room2: false, project: true, automation: true, bugWatch: true}}
  ];
  const root = createRoot(document.getElementById('root'));
  t.after(async () => { await act(async () => root.unmount()); });

  await act(async () => root.render(
    React.createElement(AgentCapabilitiesContext.Provider, {
      value: {backends, defaultAgent: 'codex', openDiagnostics: () => diagnosed.push(true)}
    }, React.createElement(AgentSelect, {domain: 'project', value: 'claude', onChange: () => {}}))
  ));
  assert.equal(document.querySelector('select').value, 'claude');
  assert.match(document.body.textContent, /Claude 当前不可用（未配置凭据）/);
  await click('去诊断');
  assert.equal(diagnosed.length, 1);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => ({
    ok: true,
    json: async () => url === '/api/automation/tasks'
      ? {available: true, evolutionEnabled: false, tasksDir: '/repo/tasks', tasks: []}
      : {}
  });
  t.after(() => { globalThis.fetch = originalFetch; });
  await act(async () => root.render(React.createElement(AutomationPage, {})));
  const tabs = [...document.querySelectorAll('[aria-label="自动化视图"] button')].map(b => b.textContent);
  assert.deepEqual(tabs, ['定时任务', '缺陷哨兵']);
});

test('Room2StartForm sends selected playbookId and Room2Delivery renders structured delivery receipt', async t => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push([url, options?.body && JSON.parse(options.body)]);
    return {ok: true, json: async () => ({deliveryId: 'r2-1', messages: [], nextCursor: null})};
  };
  const root = createRoot(document.getElementById('root'));
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; });

  await act(async () => root.render(React.createElement(Room2StartForm, {
    compact: true,
    initialProjectId: 'alpha',
    initialDirectory: '/alpha',
    initialTitle: '实现收口卡',
    initialGoal: '补齐收口卡与测试',
    onStarted: () => {}
  })));
  const playbookSelect = document.querySelector('select[aria-label="协作剧本"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(playbookSelect, 'feature-review');
    playbookSelect.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  });
  assert.match(document.body.textContent, /要求独立验收员发布结论后方可收口/);
  await click('一键启动小黑屋');
  assert.equal(calls[0][0], '/api/rooms/v2/start');
  assert.equal(calls[0][1].playbookId, 'feature-review');

  await act(async () => root.render(React.createElement(Room2Delivery, {
    delivery: {
      id: 'r2-1',
      title: '实现收口卡',
      project: 'alpha',
      state: 'completed',
      playbookId: 'feature-review',
      room: {state: 'completed', directory: '/alpha', members: [], hopCount: 2},
      members: [],
      messages: [],
      receipt: {
        revision: 1,
        summary: '已完成实现并通过验收。',
        completedAt: Date.now(),
        playbookId: 'feature-review',
        repos: [{repoRoot: '/alpha', filesChanged: 2, insertions: 45, deletions: 8, files: [{path: 'src/a.mjs', insertions: 45, deletions: 8}]}],
        branches: [{name: 'dev', branch: 'room/r2-1/dev', merged: false, removed: false, filesChanged: 2, insertions: 45, deletions: 8}],
        verdicts: [{seq: 9, member: 'verifier', role: 'verifier', body: 'PASS: 全部测试通过'}]
      }
    },
    refresh: () => {},
    back: () => {},
    perform: fn => fn()
  })));
  const receiptCard = document.querySelector('[aria-label="交付收口清单"]');
  assert.ok(receiptCard);
  assert.match(receiptCard.textContent, /已获独立验收（1）.*2 文件.*\+45.*-8.*已完成实现并通过验收.*PASS: 全部测试通过/s);
});

test('BugWatch WatchEditorDialog prefills Meegle space and project release target in one click', async t => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => ({
    ok: true,
    json: async () => url.startsWith('/api/automation/bug-watch') ? {
      available: true,
      projects: ['alpha'],
      agents: ['codex', 'agy'],
      meeglePreference: {profile: 'corp', space: 'space-99', types: ['story', 'issue']},
      projectTargets: {
        alpha: {
          releaseTargets: [{id: 'rt-1', repoPath: 'svc/api', runnerId: 'runner-a', targetName: 'api-fat', environment: 'fat', endpoint: 'https://fat.example'}],
          environments: []
        }
      },
      watches: [],
      runs: []
    } : {}
  });
  const root = createRoot(document.getElementById('root'));
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; });

  await act(async () => root.render(React.createElement(BugWatchPanel, {})));
  await click('新建规则');
  await click('一键填入 Meegle 空间');
  const spaceInput = document.querySelector('input[placeholder="例如：66a1..."]');
  assert.equal(spaceInput.value, 'space-99');
  await click('部署后验收');
  const presetSelect = document.querySelector('select[aria-label="从项目配置预填目标"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(presetSelect, '0');
    presetSelect.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  });
  await click('填入目标');
  assert.equal(document.querySelector('input[placeholder="例如：services/order-api"]').value, 'svc/api');
  assert.equal(document.querySelector('input[placeholder="例如：https://fat-order.internal"]').value, 'https://fat.example');
});

test('room_activity SSE updates Home pulse without refetching projects or deliveries, and MemoryRecallChip submits idempotent corrections', async t => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push([url, options?.body && JSON.parse(options.body)]);
    const json = value => ({ok: true, json: async () => value});
    if (url === '/api/session') return json({csrf: 'c1', eventCursor: 0});
    if (url === '/api/projects') return json({projects: [{id: 'alpha', root: '/alpha'}], defaultRoot: '/alpha', sources: []});
    if (url === '/api/deliveries') return json({
      deliveries: [{id: 'r-live', title: '实时脉搏房', project: 'alpha', executionMode: 'room/v2', phaseLabel: '小黑屋', state: 'running', summary: '执行中'}]
    });
    if (url === '/api/agents') return json({backends: [], defaultAgent: 'codex', observedAt: null});
    if (url === '/api/memory/retain') return json({ok: true});
    return json({});
  };
  dom.reconfigure({url: 'http://localhost/'});
  const root = createRoot(document.getElementById('root'));
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; });

  await act(async () => root.render(React.createElement(App)));
  const beforeCount = calls.filter(([u]) => u === '/api/projects' || u === '/api/deliveries').length;
  const es = eventSources.at(-1);
  await act(async () => es.emit('room_activity', {roomId: 'r-live', member: 'dev', activity: {kind: 'edit', label: '正在编辑文件', since: Date.now()}}));
  assert.match(document.body.textContent, /@dev · 正在编辑文件/);
  assert.equal(calls.filter(([u]) => u === '/api/projects' || u === '/api/deliveries').length, beforeCount);

  await act(async () => root.render(React.createElement(Room2Delivery, {
    delivery: {
      id: 'r-live',
      title: '记忆闭环房',
      project: 'alpha',
      state: 'running',
      room: {state: 'active', directory: '/alpha', members: [{name: 'dev', role: 'worker', backend: 'codex', state: 'working'}]},
      members: [{name: 'dev', role: 'worker', backend: 'codex', state: 'working'}],
      messages: [],
      memoryRecall: {status: 'ok', items: [{id: 'mem-7', type: 'experience', text: '旧规则：必须手动重启'}]}
    },
    liveActivities: {dev: {kind: 'command', label: '正在执行命令', since: Date.now()}},
    refresh: () => {},
    back: () => {},
    perform: fn => fn()
  })));
  assert.match(document.body.textContent, /正在执行命令/);
  assert.match(document.body.textContent, /已引用 1 条项目记忆/);
  await click('纠正');
  const textarea = document.querySelector('.memory-correction-box textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, '新规则：自动热重启即可');
    textarea.dispatchEvent(new dom.window.Event('input', {bubbles: true}));
  });
  await click('提交纠偏');
  const retainCall = calls.find(([u]) => u === '/api/memory/retain');
  assert.ok(retainCall);
  assert.equal(retainCall[1].kind, 'correction');
  assert.equal(retainCall[1].documentId, 'darwin:correction:mem-7');
  assert.equal(retainCall[1].content, '新规则：自动热重启即可');
  assert.match(document.body.textContent, /已记录纠偏/);
});
