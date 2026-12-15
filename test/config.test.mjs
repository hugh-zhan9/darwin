import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expandPath, isAllowedCwd, loadConfig } from '../src/config.mjs';
import { doctor } from '../src/health.mjs';
import { Store } from '../src/store.mjs';
import { repository } from '../packages/god-core/workspaces.mjs';

test('defaultMode accepts only the three native permission modes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const raw = { appId: 'cli_1234567890abcdef', ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', projects: { demo: dir } };
  const read = defaultMode => { writeFileSync(path, JSON.stringify({ ...raw, defaultMode })); return loadConfig(path, {}, false); };
  assert.equal(read().defaultMode, undefined);
  for (const mode of ['auto-edit', 'full-auto', 'plan']) assert.equal(read(mode).defaultMode, mode);
  for (const mode of ['ask', '', null, 1]) assert.throws(() => read(mode), /defaultMode 必须为 auto-edit、full-auto 或 plan。/);
});

test('hardening limits have explicit defaults, reject invalid boundaries and preserve existing identity scope', t => {
  const dir = mkdtempSync(join(tmpdir(), 'god-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json'), raw = { appId: 'cli_1234567890abcdef', ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', projects: { demo: dir }, stateDir: dir };
  const read = patch => { writeFileSync(path, JSON.stringify({ ...raw, ...patch })); return loadConfig(path, {}, false); };
  const defaults = read({});
  assert.deepEqual([defaults.retentionDays, defaults.cacheMaxBytes, defaults.maxConcurrentRuns, defaults.maxConcurrentPerAgent, defaults.maxQueuedRuns, defaults.taskMissedPolicy], [7, 1073741824, 2, 2, 20, 'skip']);
  assert.equal(read({maxConcurrentRuns:4}).maxConcurrentPerAgent,4);
  assert.equal(read({maxConcurrentRuns:4,maxConcurrentPerAgent:1}).maxConcurrentPerAgent,1);
  for (const key of ['retentionDays', 'cacheMaxBytes', 'maxConcurrentRuns', 'maxConcurrentPerAgent']) {
    for (const value of [0, -1, 1.5, '2']) assert.throws(() => read({ [key]: value }), /整数/);
  }
  assert.throws(() => read({ maxQueuedRuns: -1 }), /整数/); assert.throws(() => read({ taskMissedPolicy: 'all' }), /skip/);
  let store = new Store(dir, defaults); store.bind('dm', 'session'); store.close();
  store = new Store(dir, read({ maxQueuedRuns: 0, retentionDays: 1, taskMissedPolicy: 'once' }));
  assert.equal(store.binding('dm'), 'session'); store.close();
});

test('sources default empty and malformed individual sources cannot take down chat config',t=>{
 const dir=mkdtempSync(join(tmpdir(),'god-sources-config-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'config.json'),raw={appId:'cli_1234567890abcdef',ownerOpenId:'ou_owner',botOpenId:'ou_bot',projects:{demo:dir},stateDir:dir};
 const read=sources=>{writeFileSync(path,JSON.stringify({...raw,...(sources===undefined?{}:{sources})}));return loadConfig(path,{},false);};
 assert.deepEqual(read().sources,[]);
 const bad=read([{id:'missing',enabled:true}]);assert.equal(bad.sources[0].enabled,false);assert.ok(bad.sources[0].configError);
 assert.throws(()=>read([{id:'same'},{id:'same'}]),/唯一/);
 const valid={id:'g',provider:'github',enabled:true,host:'github.test',account:'owner',profile:'test',container:'a/b',types:['issue'],cliPath:'/fake/gh',project:'demo',agent:'codex',mode:'write',initialSync:'baseline',trustedActors:['owner'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:10};
 assert.equal(read([valid]).sources[0].enabled,true);
 for(const patch of [{initialSync:undefined},{mode:'read'},{mode:'inspect',agent:'pi'},{trustedActors:[]},{filters:{}},{cliPath:'gh'},{token:'secret'}])assert.equal(read([{...valid,...patch}]).sources[0].enabled,false);
 const first=new Store(dir,read([valid]));first.bind('dm','retained');first.close();const second=new Store(dir,read([{...valid,trustedActors:['other']} ]));assert.equal(second.binding('dm'),'retained');second.close();
});

test('renamed project aliases match only the same real directory',async t=>{
 const {sameProjectDirectory}=await import('../src/config.mjs');const {mkdtempSync,mkdirSync,symlinkSync,rmSync}=await import('node:fs');const {join}=await import('node:path');
 const dir=mkdtempSync('/tmp/darwin-path-');t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'darwin'));mkdirSync(join(dir,'other'));symlinkSync(join(dir,'darwin'),join(dir,'god'));
 assert.equal(sameProjectDirectory(join(dir,'god'),join(dir,'darwin')),true);
 assert.equal(sameProjectDirectory(join(dir,'god'),join(dir,'other')),false);
 assert.equal(sameProjectDirectory(join(dir,'missing'),join(dir,'darwin')),false);assert.equal(sameProjectDirectory(undefined,undefined),false);
});

test('a missing project directory preserves Store scope and is reported as a warning', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'god-config-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const configured = `${dir}/./demo`;
  const projectDir = resolve(expandPath(configured));
  const raw = { appId: 'cli_1234567890abcdef', ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', projects: { demo: configured }, stateDir: dir };
  assert.throws(() => loadConfig(path, {}, false), { code: 'ENOENT' });
  mkdirSync(projectDir);
  writeFileSync(path, JSON.stringify(raw));
  const initial = new Store(dir, loadConfig(path, {}, false));
  initial.bind('dm', 'session');
  initial.close();

  rmSync(projectDir, { recursive: true });
  const config = loadConfig(path, {}, false);
  assert.equal(config.projects.demo, projectDir);
  const reopened = new Store(dir, config);
  try {
    assert.equal(reopened.binding('dm'), 'session');
  } finally {
    reopened.close();
  }
  assert.equal(isAllowedCwd(config, projectDir), false);
  assert.throws(() => repository(config, 'demo', projectDir), { code: 'invalid_repository', status: 400 });
  assert.throws(() => repository({ projects: { demo: dir } }, 'demo', projectDir), { code: 'invalid_repository', status: 400 });

  const report = await doctor(config, {
    env: { HOME: dir, PATH: '' },
    rpcFactory: () => ({ initialize: async () => {}, close() {} }),
    probeFeishu: async () => {},
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks.find(check => check.name === '目录 demo'), {
    name: '目录 demo', state: 'warning', detail: '项目目录不存在，可在工作台移除或重新创建',
  });

  writeFileSync(projectDir, '');
  assert.throws(() => loadConfig(path, {}, false), /不是目录/);
});
