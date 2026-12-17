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
  entryPoints: ['packages/god-ui/main.jsx', 'packages/god-ui/agent-select.jsx', 'packages/god-ui/automation.jsx'],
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
class FakeEventSource {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  close() {}
}
globalThis.EventSource = FakeEventSource;

const {createRoot} = await import('react-dom/client');
const {App} = await import(pathToFileURL(join(dir, 'main.mjs')));
const {AgentCapabilitiesContext, AgentSelect} = await import(pathToFileURL(join(dir, 'agent-select.mjs')));
const {AutomationPage} = await import(pathToFileURL(join(dir, 'automation.mjs')));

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
  assert.deepEqual(tabLabels, ['项目设置', 'Agent 状态', '消息渠道', '项目记忆', '高级与会话']);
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
