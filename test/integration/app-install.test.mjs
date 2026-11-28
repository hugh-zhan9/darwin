import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Service, plist, LABEL, LEGACY_LABEL } from '../../src/service.mjs';
import { runtimeCompatibility } from '../../packages/god-core/runtime-compat.mjs';
import { Store } from '../../src/store.mjs';
import { installApp } from '../../scripts/install-app.mjs';

const supported = process.platform === 'darwin' && spawnSync('/bin/launchctl', ['print', `gui/${process.getuid?.()}`], { stdio: 'ignore' }).status === 0;
test('application startup failure restores the source service, links, credentials and persistent data', { skip: !supported, timeout: 20000 }, async t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-app-rollback-'));
  const root = join(dir, 'source'), home = join(dir, 'home'), state = join(dir, 'state');
  for (const path of [join(root, 'src'), join(root, 'bin'), home, state]) mkdirSync(path, { recursive: true });
  const config = JSON.stringify({ appId: 'cli_fixture', ownerOpenId: 'owner', botOpenId: 'bot', projects: { test: root }, stateDir: state, socketPath: join(dir, 'codex.sock') });
  writeFileSync(join(root, 'config.json'), config); writeFileSync(join(root, '.env'), 'FEISHU_APP_SECRET=fixture\n');
  writeFileSync(join(root, 'bin/darwin.mjs'), '// fixture'); writeFileSync(join(state, 'sentinel'), 'persistent');
  writeFileSync(join(root, 'src/service-runner.mjs'), `import{mkdirSync,writeFileSync,rmSync}from'node:fs';
const lock=${JSON.stringify(join(state, 'instance.lock'))};mkdirSync(lock,{recursive:true});writeFileSync(lock+'/pid',String(process.pid));writeFileSync(lock+'/ready.json',JSON.stringify({pid:process.pid}));
process.on('SIGTERM',()=>{rmSync(lock,{recursive:true});process.exit(0)});setInterval(()=>{},1000);`);
  const label = `dev.god.app-test.${process.pid}`;
  const service = new Service({ root, home, label, timeoutMs: 2500 });
  t.after(async () => { try { await service.mutate('uninstall'); } finally { rmSync(dir, { recursive: true, force: true }); } });
  const old = await service.mutate('install');
  new Store(state,JSON.parse(config)).close();
  const bundle = join(dir, 'Broken.app'), contents = join(bundle, 'Contents');
  mkdirSync(join(contents, 'Resources/app'), { recursive: true }); mkdirSync(join(contents, 'MacOS'));
  writeFileSync(join(contents, 'Resources/app/build.json'), JSON.stringify({ appId: 'dev.darwin.gateway', platform: process.platform, arch: process.arch, build: 'fixture', runtimeCompatibility }));
  writeFileSync(join(contents, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.darwin.gateway</string><key>CFBundleExecutable</key><string>darwin</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
  writeFileSync(join(dir, 'fail.c'), '#include <string.h>\nint main(int n,char**v){return n==2 && !strcmp(v[1],"--version") ? 0 : 1;}\n');
  // The failing candidate persists a new task before its failed health check.
  writeFileSync(join(dir,'candidate.mjs'),`import{DatabaseSync}from'node:sqlite';const db=new DatabaseSync(${JSON.stringify(join(state,'gateway.sqlite'))});db.prepare('INSERT OR REPLACE INTO run_records VALUES (?,?)').run('new-task',JSON.stringify({id:'new-task',state:'completed',executionEnded:true,result:'preserve me'}));db.close();process.exit(1);`);
  writeFileSync(join(dir,'fail.c'),`#include <string.h>\n#include <unistd.h>\nint main(int n,char**v){if(n==2&&!strcmp(v[1],"--version"))return 0;execl(${JSON.stringify(process.execPath)},${JSON.stringify(process.execPath)},${JSON.stringify(join(dir,'candidate.mjs'))},(char*)0);return 1;}\n`);
  assert.equal(spawnSync('/usr/bin/clang', [join(dir, 'fail.c'), '-o', join(contents, 'MacOS/darwin')]).status, 0);
  assert.equal(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle]).status, 0);
  const initial = new Store(state,JSON.parse(config));
  initial.db.prepare('INSERT INTO wb_deliveries VALUES (?,0,?)').run('room',JSON.stringify({executionMode:'room/v1',minReader:1}));initial.close();
  const manifestPath=join(contents,'Resources/app/build.json'),manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  delete manifest.runtimeCompatibility;writeFileSync(manifestPath,JSON.stringify(manifest));
  assert.equal(spawnSync('/usr/bin/codesign',['--force','--sign','-',bundle]).status,0);
  await assert.rejects(installApp({sourceRoot:root,home,bundle,label,timeoutMs:2500}),/minReader=1/);
  assert.equal(service.status().pid,old.pid,'reader refusal precedes stopping the old service');
  const restored = new Store(state,JSON.parse(config));restored.db.prepare("DELETE FROM wb_deliveries WHERE id='room'").run();restored.close();
  manifest.runtimeCompatibility=runtimeCompatibility;writeFileSync(manifestPath,JSON.stringify(manifest));
  assert.equal(spawnSync('/usr/bin/codesign',['--force','--sign','-',bundle]).status,0);
  await assert.rejects(installApp({ sourceRoot: root, home, bundle, label, timeoutMs: 2500 }), /已恢复原安装/);
  const currentState=new Store(state,JSON.parse(config));assert.equal(currentState.runRecord('new-task').result,'preserve me');currentState.close();
  const current = service.status();
  assert.equal(current.ready, true); assert.notEqual(current.pid, old.pid);
  assert.equal(readFileSync(join(state, 'sentinel'), 'utf8'), 'persistent');
  assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), config);
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'FEISHU_APP_SECRET=fixture\n');
  assert.equal(readlinkSync(service.links[0]), join(root, 'bin/darwin.mjs'));
  assert.equal(existsSync(join(home, 'Applications/Darwin.app')), false);
  assert.equal(existsSync(join(home, 'Library/Application Support/darwin')), false);
});

test('Darwin upgrade failure restores the owned God app, data directory and legacy command links', {skip:!supported,timeout:20000},async t=>{
 const dir=realpathSync(mkdtempSync('/tmp/darwin-app-rollback-')),home=join(dir,'home'),source=join(dir,'source'),state=join(dir,'state');
 const legacyRoot=join(home,'Library/Application Support/god'),legacyApp=join(home,'Applications/God Gateway.app'),code=join(legacyApp,'Contents/Resources/app'),oldExe=join(legacyApp,'Contents/MacOS/god');
 for(const path of [source,state,legacyRoot,code,join(legacyApp,'Contents/MacOS'),join(home,'.local/bin')])mkdirSync(path,{recursive:true});
 const config=JSON.stringify({appId:'cli_fixture',ownerOpenId:'owner',botOpenId:'bot',projects:{test:source},stateDir:state,socketPath:join(dir,'codex.sock'),tasksDir:join(legacyRoot,'tasks')});
 writeFileSync(join(legacyRoot,'config.json'),config);writeFileSync(join(legacyRoot,'.env'),'FEISHU_APP_SECRET=fixture\n');writeFileSync(join(state,'sentinel'),'persistent');
 const {Store}=await import('../../src/store.mjs');const {loadConfig}=await import('../../src/config.mjs');const beforeConfig=loadConfig(join(legacyRoot,'config.json'),{},false);new Store(state,beforeConfig).close();
 const runner=join(dir,'runner.mjs');writeFileSync(runner,`import{mkdirSync,writeFileSync,rmSync}from'node:fs';const lock=${JSON.stringify(join(state,'instance.lock'))};mkdirSync(lock,{recursive:true});writeFileSync(lock+'/pid',String(process.pid));writeFileSync(lock+'/ready.json',JSON.stringify({pid:process.pid}));process.on('SIGTERM',()=>{rmSync(lock,{recursive:true});process.exit(0)});setInterval(()=>{},1000);`);
 const {chmodSync,symlinkSync}=await import('node:fs');const {plist}=await import('../../src/service.mjs');
 writeFileSync(oldExe,`#!/bin/sh\nexec '${process.execPath}' '${runner}'\n`);chmodSync(oldExe,0o755);
 const label=`dev.god.rename-test.${process.pid}`,service=new Service({root:legacyRoot,codeRoot:code,executable:oldExe,home,label,timeoutMs:2500});
 mkdirSync(join(home,'Library/LaunchAgents'),{recursive:true});writeFileSync(service.path,plist({root:legacyRoot,executable:oldExe,codexBin:process.execPath,env:{HOME:home,PATH:process.env.PATH},label}));
 for(const name of ['god','.god'])symlinkSync(oldExe,join(home,'.local/bin',name));
 t.after(async()=>{try{await service.mutate('uninstall');}finally{rmSync(dir,{recursive:true,force:true});}});await service.startLoaded();
 const bundle=join(dir,'Darwin.app'),contents=join(bundle,'Contents');mkdirSync(join(contents,'Resources/app'),{recursive:true});mkdirSync(join(contents,'MacOS'));
 writeFileSync(join(contents,'Resources/app/build.json'),JSON.stringify({appId:'dev.darwin.gateway',platform:process.platform,arch:process.arch,build:'fixture'}));
 writeFileSync(join(contents,'Info.plist'),'<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.darwin.gateway</string><key>CFBundleExecutable</key><string>darwin</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
 writeFileSync(join(dir,'fail.c'),'#include <string.h>\nint main(int n,char**v){return n==2 && !strcmp(v[1],"--version") ? 0 : 1;}\n');
 assert.equal(spawnSync('/usr/bin/clang',[join(dir,'fail.c'),'-o',join(contents,'MacOS/darwin')]).status,0);assert.equal(spawnSync('/usr/bin/codesign',['--force','--sign','-',bundle]).status,0);
 await assert.rejects(installApp({sourceRoot:source,home,bundle,label,timeoutMs:2500,projectMove:{from:source,to:join(dir,'darwin-source')}}),/已恢复原安装/);
 assert.equal(service.status().ready,true);assert.equal(existsSync(source),true);assert.equal(existsSync(join(dir,'darwin-source')),false);new Store(state,beforeConfig).close();assert.equal(readFileSync(join(legacyRoot,'config.json'),'utf8'),config);assert.equal(readFileSync(join(state,'sentinel'),'utf8'),'persistent');
 assert.equal(readlinkSync(join(home,'.local/bin/god')),oldExe);assert.equal(existsSync(join(home,'.local/bin/darwin')),false);
 assert.equal(existsSync(join(home,'Applications/Darwin.app')),false);assert.equal(existsSync(join(home,'Library/Application Support/darwin')),false);assert.equal(existsSync(oldExe),true);
});

test('upgrading the legacy label replaces its plist and owned links and restores them on failure', { skip: process.platform !== 'darwin' }, async t => {
  const dir = realpathSync(mkdtempSync('/tmp/darwin-label-upgrade-')), home = join(dir, 'home');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(home, 'Library/Application Support/darwin'), app = join(home, 'Applications/Darwin.app');
  const bundle = join(dir, 'Darwin.app'), bin = join(home, '.local/bin');
  const executable = join(app, 'Contents/MacOS/darwin');
  const descriptor = join(home, 'Library/LaunchAgents', `${LABEL}.plist`), oldPath = join(dirname(descriptor), `${LEGACY_LABEL}.plist`);
  for (const path of [root, bin, dirname(descriptor), dirname(executable), ...[app, bundle].map(path => join(path, 'Contents/Resources/app')), join(bundle, 'Contents/MacOS')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify({ appId: 'cli_fixture', ownerOpenId: 'owner', botOpenId: 'bot', projects: { test: dir }, stateDir: join(dir, 'state') }));
  writeFileSync(join(root, '.env'), 'FEISHU_APP_SECRET=fixture\n');
  writeFileSync(executable, 'old application');
  const oldPlist = plist({ root, executable, codexBin: process.execPath, env: { HOME: home }, label: LEGACY_LABEL }).replaceAll('DARWIN_', 'GOD_');
  writeFileSync(oldPath, oldPlist);
  symlinkSync(executable, join(bin, 'god')); symlinkSync(process.execPath, join(bin, '.god'));
  writeFileSync(join(bundle, 'Contents/Resources/app/build.json'), JSON.stringify({ appId: LABEL, platform: process.platform, arch: process.arch, build: 'fixture', runtimeCompatibility }));
  writeFileSync(join(bundle, 'Contents/Info.plist'), `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${LABEL}</string><key>CFBundleExecutable</key><string>darwin</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  writeFileSync(join(dir, 'app.c'), `#include <stdlib.h>\n#include <stdio.h>\n#include <string.h>\nint main(int n,char**v){if(n==2&&!strcmp(v[1],"--version"))return 0;const char* data=getenv("DARWIN_DATA_DIR");if(!data||strcmp(data,${JSON.stringify(root)}))return 1;puts("{\\\"ok\\\":true,\\\"runtime\\\":{\\\"feishu\\\":\\\"connected\\\"}}");return 0;}\n`);
  assert.equal(spawnSync('/usr/bin/clang', [join(dir, 'app.c'), '-o', join(bundle, 'Contents/MacOS/darwin')]).status, 0);
  assert.equal(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle]).status, 0);

  // The production labels are global to the GUI session, so isolate launchctl for this fixture.
  let running = LEGACY_LABEL, fail = true;
  t.mock.method(Service.prototype, 'launch', function ([action, target]) {
    if (action === 'print') return running === this.label
      ? { status: 0, stdout: `${running === LEGACY_LABEL ? 'GOD' : 'DARWIN'}_PROJECT_ROOT => ${root}\n` }
      : { status: 113, stderr: 'Could not find service' };
    if (action === 'bootout') { assert.equal(target, `${this.domain}/${running}`); running = null; }
    if (action === 'bootstrap') { if (fail && this.label === LABEL) throw new Error('fixture bootstrap failure'); running = this.label; }
    return { status: 0 };
  });
  t.mock.method(Service.prototype, 'status', function () { return { ready: running === this.label, health: { state: 'current', feishu: 'connected' } }; });
  await assert.rejects(installApp({ sourceRoot: dir, home, bundle }), /已恢复原安装.*fixture bootstrap failure/);
  assert.equal(running, LEGACY_LABEL); assert.equal(readFileSync(oldPath, 'utf8'), oldPlist); assert.equal(existsSync(descriptor), false);
  assert.equal(readlinkSync(join(bin, 'god')), executable);
  fail = false;
  const { backup } = await installApp({ sourceRoot: dir, home, bundle });
  assert.equal(running, LABEL); assert.equal(existsSync(oldPath), false);
  assert.equal(dirname(backup), join(home, '.local/state/darwin-app-backups'));
  assert.equal(readFileSync(join(backup, 'service.plist'), 'utf8'), oldPlist);
  assert.doesNotMatch(readFileSync(descriptor, 'utf8'), /GOD_(DATA_DIR|PROJECT_ROOT)/);
  assert.equal(existsSync(join(bin, 'god')), false); assert.equal(readlinkSync(join(bin, '.god')), process.execPath);
  for (const name of ['darwin', '.darwin']) assert.equal(readlinkSync(join(bin, name)), executable);
});
