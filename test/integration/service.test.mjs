import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Service } from '../../src/service.mjs';

const supported = process.platform === 'darwin' && spawnSync('/bin/launchctl', ['print', `gui/${process.getuid?.()}`], { stdio: 'ignore' }).status === 0;
test('real launchd: install, graceful restart, crash recovery, stop and uninstall preserve detached backend', { skip: !supported, timeout: 60000 }, async t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-launchd-'));
  const root = join(dir, 'project space'), home = join(dir, 'home'), stateDir = join(dir, 'state');
  mkdirSync(join(root, 'src'), { recursive: true }); mkdirSync(join(root, 'bin')); mkdirSync(home); mkdirSync(stateDir);
  writeFileSync(join(root, 'config.json'), JSON.stringify({ appId: 'cli_1234567890abcdef', ownerOpenId: 'fixture', botOpenId: 'fixture', projects: { test: root }, stateDir, socketPath: join(dir, 'fixture.sock') }));
  writeFileSync(join(root, '.env'), 'FEISHU_APP_SECRET=fixture\n'); writeFileSync(join(root, 'bin/darwin.mjs'), '// fixture');
  // Stand-in worker exercises launchd itself without Feishu, model or credential access.
  writeFileSync(join(root, 'src/service-runner.mjs'), `import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,appendFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const state=${JSON.stringify(stateDir)};
const backend=state+'/backend.pid';
if(!existsSync(backend)) { const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});child.unref();writeFileSync(backend,String(child.pid)); }
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});writeFileSync(state+'/worker.pid',String(child.pid));
mkdirSync(state+'/instance.lock',{recursive:true});writeFileSync(state+'/instance.lock/pid',String(process.pid));writeFileSync(state+'/instance.lock/ready.json',JSON.stringify({pid:process.pid}));
process.once('SIGTERM',()=>{appendFileSync(state+'/stops','term\\n');child.kill('SIGTERM');rmSync(state+'/instance.lock',{recursive:true});process.exit(0);});
setInterval(()=>{},1000);
`);
  const service = new Service({ root, home, label: `dev.god.test.${process.pid}`, timeoutMs: 18000 });
  const live = pid => { const p = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }); return p.status === 0 && !p.stdout.trim().startsWith('Z'); };
  t.after(async () => {
    try { await service.mutate('uninstall'); }
    finally {
      for (const name of ['backend.pid', 'worker.pid']) if (existsSync(join(stateDir, name))) { const pid = Number(readFileSync(join(stateDir, name), 'utf8')); if (live(pid)) process.kill(pid, 'SIGTERM'); }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const first = await service.mutate('install'); assert.equal(first.ready, true);
  const backend = Number(readFileSync(join(stateDir, 'backend.pid'), 'utf8'));
  const restarted = await service.mutate('restart'); assert.equal(restarted.ready, true); assert.notEqual(restarted.pid, first.pid);
  assert.equal(live(backend), true); assert.equal(readFileSync(join(stateDir, 'stops'), 'utf8'), 'term\n');
  const orphan = Number(readFileSync(join(stateDir, 'worker.pid'), 'utf8'));
  process.kill(restarted.pid, 'SIGKILL');
  const end = Date.now() + 20000; let recovered;
  while (Date.now() < end) { recovered = service.status(); if (recovered.ready && recovered.pid !== restarted.pid) break; await delay(200); }
  assert.equal(recovered.ready, true); assert.notEqual(recovered.pid, restarted.pid);
  assert.equal(live(orphan), false, 'launchd must reclaim non-detached worker on parent crash');
  assert.equal(live(backend), true, 'detached shared backend survives gateway crash');
  await service.mutate('stop'); assert.equal(service.status().state, 'stopped'); assert.equal(service.status().autoStart, true);
  await service.mutate('start'); assert.equal(service.status().ready, true);
  await service.mutate('uninstall'); assert.equal(service.status().installed, false); assert.equal(live(backend), true);
  assert.equal(existsSync(join(root, 'config.json')), true);
});
