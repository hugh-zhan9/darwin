import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor, readHealth, writeHealth } from '../src/health.mjs';

test('doctor exposes optional Flux absence and blocked tasks without inventing model or tool availability', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-health-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = await doctor({ stateDir: dir, projects: { demo: dir } }, {
    env: { HOME: dir, PATH: '/missing' }, rpcFactory: () => ({ initialize: async () => {}, close() {} }), probeFeishu: async () => {},
    snapshot: () => ({ state: 'current', feishu: 'connected', runs: { unknown: 1 } }),
  });
  assert.equal(report.ok, true); assert.equal(report.degraded, true);
  assert.equal(report.checks.find(row => row.name === 'Flux 本机工具').state, 'warning');
  assert.match(report.checks.find(row => row.name === '未确认运行').detail, /\/tasks recover/);
});

test('doctor isolates failures and never equates installed/auth configured with a working model', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-health-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let closed = false;
  const report = await doctor({ stateDir: dir, projects: { demo: dir }, piProvider: 'codex', piModel: 'model' }, {
    env: { ANTHROPIC_API_KEY: 'secret' }, rpcFactory: () => ({ initialize: async () => { throw new Error('secret'); }, close: () => { closed = true; } }),
    probeFeishu: async () => { throw new Error('secret'); }, snapshot: () => ({ state: 'unknown', reason: 'stale' }),
  });
  assert.equal(report.checks.find(c => c.name === 'pi 依赖').state, 'ok'); // pi only exports its ESM import entry.
  assert.equal(closed, true); assert.equal(report.ok, false); assert.equal(report.modelProbe, false);
  assert.equal(report.checks.find(c => c.name === 'Claude 认证').state, 'unverified');
  assert.doesNotMatch(JSON.stringify(report), /secret/);
});
test('runtime snapshot is private and stale/mismatched process data is not healthy', t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-health-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { stateDir: dir, appSecret: 'secret' };
  const gateway = { store: { runRecords: () => [{ state: 'unknown', prompt: 'secret' }] }, agents: new Map([['pi', { available: true, token: 'secret' }]]), runs: { slots: new Set(), queue: [] } };
  const row = writeHealth(config, gateway, { connectionStatus: () => 'connected' }, { tasks: new Map(), running: new Set() }, 1000);
  assert.doesNotMatch(JSON.stringify(row), /secret|prompt|token/);
  assert.equal(readHealth(dir, { now: 1001, pid: process.pid, isAlive: () => true }).state, 'current');
  assert.equal(readHealth(dir, { now: 1001, pid: process.pid + 1, isAlive: () => true }).state, 'unknown');
  assert.equal(readHealth(dir, { now: 47000, isAlive: () => true }).state, 'unknown');
  writeFileSync(join(dir, '.health.json'), '{broken');
  assert.equal(readHealth(dir).state, 'unknown');
});


test('doctor reports waiting input confirmation without exposing input content', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-input-health-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = await doctor({ stateDir: dir, projects: { demo: dir } }, {
    env: { HOME: dir, PATH: '/missing' }, rpcFactory: () => ({ initialize: async () => {}, close() {} }), probeFeishu: async () => {},
    snapshot: () => ({ state: 'current', feishu: 'connected', inputs: { awaitingResume: 2 } }),
  });
  const check = report.checks.find(row => row.name === '待恢复输入'); assert.equal(check.state, 'warning');
  assert.match(check.detail, /2.*dashboard/); assert.match(check.detail, /不会自动执行/);
});
test('platform action health exposes aggregate unknown and partial counts with read-only reconciliation entry',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'god-action-health-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const gateway={store:{runRecords:()=>[],externalDrafts:()=>[{state:'draft',specs:'secret'},{state:'partially_failed'}],externalActions:()=>[{state:'sending',payload:'secret'},{state:'unknown'}]},agents:new Map(),runs:{slots:new Set(),queue:[]}};
 const row=writeHealth({stateDir:dir},gateway,{connectionStatus:()=> 'connected'},{tasks:new Map(),running:new Set()});assert.deepEqual(row.workitems.actions,{pending:1,partiallyFailed:1,unknown:2});assert.doesNotMatch(JSON.stringify(row),/secret|payload|specs/);
 const report=await doctor({stateDir:dir,projects:{}},{env:{HOME:dir,PATH:'/missing'},rpcFactory:()=>({initialize:async()=>{},close(){}}),probeFeishu:async()=>{},snapshot:()=>({...row,state:'current'})});assert.match(report.checks.find(r=>r.name==='平台回写未知').detail,/dashboard.*核实/);
});

test('doctor only checks enabled source dependencies and distinguishes absent program and unwired business adapter',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'god-source-doctor-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const sources=[{id:'off',enabled:false,cliPath:'/missing'},{id:'missing',enabled:true,provider:'github',cliPath:join(dir,'missing')},{id:'denied',enabled:true,provider:'github',cliPath:join(dir,'denied')},{id:'meegle',enabled:true,provider:'meegle',cliPath:process.execPath},{id:'gh',enabled:true,provider:'github',cliPath:process.execPath}];writeFileSync(join(dir,'denied'),'x',{mode:0o600});
 const report=await doctor({stateDir:dir,projects:{},sources},{env:{HOME:dir,PATH:'/missing'},rpcFactory:()=>({initialize:async()=>{},close(){}}),probeFeishu:async()=>{},snapshot:()=>({state:'unknown'})});
 const row=id=>report.checks.find(c=>c.name===`来源 ${id}`);assert.equal(row('off'),undefined);assert.match(row('missing').detail,/不存在/);assert.match(row('denied').detail,/执行权限/);assert.equal(row('meegle').state,'unverified');assert.equal(row('gh').state,'unverified');
});
