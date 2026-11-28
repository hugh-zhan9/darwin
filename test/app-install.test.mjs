import test from 'node:test';
import assert from 'node:assert/strict';
import { migratedConfig, verifyAppHealth, installationEnvironment } from '../scripts/install-app.mjs';
import { Service } from '../src/service.mjs';

test('application migration keeps authorization and session scope while moving tasks out of the checkout', () => {
  const raw = { appId: 'app', projects: { work: '~/work' }, stateDir: '~/state', tasksDir: './tasks', piModel: 'model' };
  const loaded = { ...raw, projects: { work: '/home/owner/work' }, stateDir: '/home/owner/state', socketPath: '/home/owner/codex.sock', claudeBin: '/tools/claude', appSecret: 'do-not-save' };
  const migrated = migratedConfig(raw, loaded, '/data');
  assert.deepEqual(migrated, { ...raw, projects: loaded.projects, stateDir: loaded.stateDir, socketPath: loaded.socketPath, claudeBin: loaded.claudeBin, tasksDir: '/data/tasks' });
  assert.equal(migrated.appSecret, undefined);
  assert.equal(raw.tasksDir, './tasks');
});

test('application upgrade refreshes PATH while preserving the installed backend identity', () => {
  const previous = { PATH: '/old/node/bin', HOME: '/owner', CODEX_HOME: '/owner/codex', CLAUDE_CONFIG_DIR: '/owner/claude', LANG: 'zh_CN.UTF-8' };
  const current = { PATH: '/new/node/bin', HOME: '/other', CODEX_HOME: '/other/codex', CLAUDE_CONFIG_DIR: '/other/claude', LANG: 'en_US.UTF-8' };
  const env = installationEnvironment(current, previous, '/owner', '/owner/god');
  assert.equal(env.DARWIN_DATA_DIR, '/owner/god');
  assert.equal(env.PATH, current.PATH);
  assert.equal(env.HOME, '/owner');
  assert.equal(env.CODEX_HOME, previous.CODEX_HOME);
  assert.equal(env.CLAUDE_CONFIG_DIR, previous.CLAUDE_CONFIG_DIR);
  assert.equal(env.LANG, previous.LANG);
  assert.equal(installationEnvironment({}, previous, '/owner', '/owner/god').PATH, previous.PATH);
  const defaults = installationEnvironment(current, { PATH: '/old/bin' }, '/owner', '/owner/god');
  assert.equal(Object.hasOwn(defaults, 'CODEX_HOME'), false);
  assert.equal(Object.hasOwn(defaults, 'CLAUDE_CONFIG_DIR'), false);
  assert.equal(installationEnvironment(current, undefined, '/owner', '/owner/god').CODEX_HOME, current.CODEX_HOME);
});


test('application verification waits for a current connected heartbeat before probing doctor', async () => {
  const snapshots = [
    { ready: true, health: { state: 'current', feishu: 'connecting' } },
    { ready: true, health: { state: 'stale', feishu: 'connected' } },
    { ready: false, health: { state: 'current', feishu: 'connected' } },
    { ready: true, health: { state: 'current', feishu: 'connected' } },
  ];
  let current, calls = 0;
  const service = { timeoutMs: 1000, until: Service.prototype.until, status() { return current = snapshots.shift(); } };
  await verifyAppHealth(service, () => {
    calls++;
    assert.equal(current?.ready, true);
    assert.equal(current?.health.state, 'current');
    assert.equal(current?.health.feishu, 'connected');
    return { ok: true, runtime: { feishu: 'connected' } };
  });
  assert.equal(calls, 1);
  assert.equal(snapshots.length, 0);
});

test('application verification fails on connection timeout without calling doctor', async () => {
  let calls = 0;
  const service = { timeoutMs: 1, until: Service.prototype.until, status: () => ({ ready: true, health: { state: 'current', feishu: 'connecting' } }) };
  await assert.rejects(verifyAppHealth(service, () => { calls++; return { ok: true, runtime: { feishu: 'connected' } }; }), /飞书连接/);
  assert.equal(calls, 0);
});

test('application verification retains doctor failures after the connection is ready', async () => {
  for (const report of [{ ok: false, runtime: { feishu: 'connected' } }, { ok: true, runtime: { feishu: 'connecting' } }]) {
    const service = { timeoutMs: 1000, until: Service.prototype.until, status: () => ({ ready: true, health: { state: 'current', feishu: 'connected' } }) };
    await assert.rejects(verifyAppHealth(service, () => report), /健康检查未通过/);
  }
});

test('renaming refuses occupied destinations including dangling links and rewrites only old-root paths',async t=>{
 const {assertRenameTargets,relocatedConfig}=await import('../scripts/install-app.mjs');
 const {mkdtempSync,symlinkSync,mkdirSync,rmSync}=await import('node:fs');const {join}=await import('node:path');
 const dir=mkdtempSync('/tmp/darwin-rename-');t.after(()=>rmSync(dir,{recursive:true,force:true}));
 assertRenameTargets(join(dir,'app'),join(dir,'data'));
 symlinkSync(join(dir,'missing'),join(dir,'app'));assert.throws(()=>assertRenameTargets(join(dir,'app'),join(dir,'data')),/未覆盖/);rmSync(join(dir,'app'));
 mkdirSync(join(dir,'data'));assert.throws(()=>assertRenameTargets(join(dir,'app'),join(dir,'data')),/未覆盖/);
 const old='/old/god',next='/new/darwin',raw={tasksDir:old+'/tasks',stateDir:'/external/state',nested:[old,old+'-other',null]};
 assert.deepEqual(relocatedConfig(raw,old,next),{tasksDir:next+'/tasks',stateDir:'/external/state',nested:[next,old+'-other',null]});assert.equal(raw.tasksDir,old+'/tasks');
});

test('rollback restores archived configuration while retaining its latest nested state',async t=>{
 const {rollbackAppData}=await import('../scripts/install-app.mjs');const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync}=await import('node:fs');const {join}=await import('node:path');
 const dir=mkdtempSync('/tmp/darwin-data-rollback-');t.after(()=>rmSync(dir,{recursive:true,force:true}));const root=join(dir,'darwin'),oldDataRoot=join(dir,'god'),backup=join(dir,'backup');
 for(const p of [root,join(backup,'previous-data/.state'),join(backup,'state')])mkdirSync(p,{recursive:true});
 writeFileSync(join(root,'new-data'),'failed');writeFileSync(join(backup,'previous-data/config.json'),'original-config');writeFileSync(join(backup,'previous-data/.state/sentinel'),'changed');writeFileSync(join(backup,'state/sentinel'),'original');
 rollbackAppData({root,oldDataRoot,backup,renaming:true,createdData:true,snapshot:true,swapped:true,stateDir:join(oldDataRoot,'.state')});
 assert.equal(readFileSync(join(oldDataRoot,'config.json'),'utf8'),'original-config');assert.equal(readFileSync(join(oldDataRoot,'.state/sentinel'),'utf8'),'changed');assert.equal(existsSync(root),false);assert.equal(readFileSync(join(backup,'failed-app-data/new-data'),'utf8'),'failed');
});

test('project rename migrates only the exact existing Store scope and preserves session records',async t=>{
 const {migrateRenamedProjectScope}=await import('../scripts/install-app.mjs');const {Store}=await import('../src/store.mjs');
 const {mkdtempSync,mkdirSync,renameSync,symlinkSync,rmSync}=await import('node:fs');const {join}=await import('node:path');const {DatabaseSync}=await import('node:sqlite');
 const dir=mkdtempSync('/tmp/darwin-scope-');t.after(()=>rmSync(dir,{recursive:true,force:true}));const from=join(dir,'god'),to=join(dir,'darwin'),stateDir=join(dir,'state');mkdirSync(from);mkdirSync(join(dir,'foreign'));
 const config={appId:'app',ownerOpenId:'owner',botOpenId:'bot',allowedGroupIds:[],projects:{god:from},socketPath:join(dir,'backend.sock'),stateDir};
 const old=new Store(stateDir,config);old.db.prepare('INSERT INTO run_records VALUES (?,?)').run('unknown',JSON.stringify({id:'unknown',state:'unknown',executionEnded:true}));old.close();
 renameSync(from,to);symlinkSync(to,from);
 const next=migrateRenamedProjectScope(config,{from,to});assert.equal(next.projects.god,to);
 const current=new Store(stateDir,next);assert.equal(current.db.prepare("SELECT data FROM run_records WHERE id='unknown'").get().data,JSON.stringify({id:'unknown',state:'unknown',executionEnded:true}));const scope=current.db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value;current.close();
 await assert.rejects(async()=>migrateRenamedProjectScope({...config,ownerOpenId:'foreign'},{from,to}),/不匹配/);
 await assert.rejects(async()=>migrateRenamedProjectScope(config,{from,to:join(dir,'foreign')}),/目录身份/);
 const db=new DatabaseSync(join(stateDir,'gateway.sqlite'),{readOnly:true});assert.equal(db.prepare("SELECT value FROM metadata WHERE key='scope'").get().value,scope);db.close();
});

test('failed project alias creation restores the project before its nested state and refuses foreign old-path occupants',async t=>{
 const {rollbackProjectMove,rollbackAppData}=await import('../scripts/install-app.mjs');const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,renameSync,rmSync}=await import('node:fs');const {join}=await import('node:path');
 const dir=mkdtempSync('/tmp/darwin-project-rollback-');t.after(()=>rmSync(dir,{recursive:true,force:true}));const from=join(dir,'god'),to=join(dir,'darwin'),backup=join(dir,'backup');
 mkdirSync(join(from,'.state'),{recursive:true});mkdirSync(join(backup,'state'),{recursive:true});writeFileSync(join(from,'.state/sentinel'),'changed');writeFileSync(join(backup,'state/sentinel'),'original');renameSync(from,to);
 rollbackProjectMove({from,to});rollbackAppData({root:join(dir,'data'),oldDataRoot:join(dir,'data'),backup,renaming:false,createdData:false,snapshot:true,swapped:true,stateDir:join(from,'.state')});
 assert.equal(readFileSync(join(from,'.state/sentinel'),'utf8'),'changed');
 renameSync(from,to);mkdirSync(from);assert.throws(()=>rollbackProjectMove({from,to}),/占用/);assert.equal(readFileSync(join(to,'.state/sentinel'),'utf8'),'changed');
});
