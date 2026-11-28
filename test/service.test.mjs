import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readlinkSync, symlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Service, plist, parseStatus, LABEL } from '../src/service.mjs';
import { acquireInstance, mutex } from '../src/instance.mjs';
import { parse } from '../bin/darwin.mjs';
import { socketAvailable } from '../src/service-runner.mjs';
import { createServer } from 'node:net';

// These lifecycle fixtures intercept launchctl; still parse the actual plist,
// using the native tool on macOS and Python's standard parser on Linux.
const nativePlist = existsSync('/usr/bin/plutil');
const fixturePlist = nativePlist || (process.platform === 'linux' && existsSync('/usr/bin/python3'));
const plistFixtureOptions = { skip: fixturePlist ? false : 'no supported plist parser for the service fixture' };
function parseFixturePlist(args, options) {
  if (nativePlist) return spawnSync('/usr/bin/plutil', args, options);
  assert.deepEqual(args.slice(0, 4), ['-convert', 'json', '-o', '-']);
  assert.equal(args.length, 5);
  return spawnSync('/usr/bin/python3', ['-I', '-c',
    'import json, plistlib, sys; f = open(sys.argv[1], "rb"); json.dump(plistlib.load(f), sys.stdout)',
    args[4]], options);
}

function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/god-service-'));
  const root = join(dir, 'project & space'), home = join(dir, 'home');
  mkdirSync(join(root, 'bin'), { recursive: true }); mkdirSync(home);
  writeFileSync(join(root, 'bin/darwin.mjs'), '// fixture');
  writeFileSync(join(root, '.env'), 'FEISHU_APP_SECRET=fixture-secret\n');
  const stateDir = join(dir, 'state');
  const binaries = join(dir, 'binaries'); mkdirSync(binaries);
  for (const name of ['node', 'codex']) symlinkSync(process.execPath, join(binaries, name));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ appId: 'cli_1234567890abcdef', ownerOpenId: 'owner', botOpenId: 'bot', projects: { test: root }, stateDir, socketPath: join(dir, 'codex.sock') }));
  let loaded = false, failing = false, ready = true, owner = root;
  const calls = [];
  const run = (bin, args, options) => {
    if (bin === '/usr/bin/plutil') return parseFixturePlist(args, options);
    if (bin !== '/bin/launchctl') throw new Error('Unexpected process command');
    calls.push(args);
    if (args[0] === 'print') return loaded ? { status: 0, stdout: `state = running\npid = ${process.pid}\nDARWIN_PROJECT_ROOT => ${owner}\n`, stderr: '' } : { status: 113, stdout: '', stderr: 'Could not find service' };
    if (args[0] === 'bootstrap') {
      if (failing) return { status: 5, stdout: '', stderr: 'fixture launch failed' };
      loaded = true;
      if (ready) { mkdirSync(join(stateDir, 'instance.lock'), { recursive: true }); writeFileSync(join(stateDir, 'instance.lock/ready.json'), JSON.stringify({ pid: process.pid })); }
    }
    if (args[0] === 'bootout') loaded = false;
    return { status: 0, stdout: '', stderr: '' };
  };
  const service = new Service({ root, home, uid: 501, platform: 'darwin', run, timeoutMs: 150, env: { HOME: home, PATH: `${binaries}:/usr/bin`, FEISHU_APP_SECRET: 'never-in-plist', ANTHROPIC_API_KEY: 'never-in-plist' } });
  // Lifecycle fixtures use temporary executables; production PATH intentionally excludes them.
  service.binary = name => join(binaries, name);
  // Unit fake PID is this test process; wait-for-exit is separately exercised with real child processes.
  service.stopLoaded = async () => { if (service.loaded()) service.launch(['bootout', service.target]); };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, root, home, stateDir, service, calls, fail: () => { failing = true; }, noReady: () => { ready = false; }, foreign: () => { loaded = true; owner = '/another/project'; } };
}

test('god parser rejects unknown options without work; help/version work from arbitrary cwd', () => {
  assert.deepEqual(parse(['status', '--json']), { command: 'status', json: true });
  assert.equal(parse(['logs', '--lines', '1000']).lines, 1000);
  for (const args of [['restart', '--force'], ['logs', '--lines', '0'], ['logs', '--lines', '1001'], ['restart', 'other'], ['invalid'], ['status', '--json', '--json']]) assert.throws(() => parse(args), /无效|未知/);
  for (const arg of ['--help', '--version']) {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'bin/darwin.mjs'), arg], { cwd: '/tmp', encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.ok(result.stdout);
  }
  const bad = spawnSync(process.execPath, ['bin/darwin.mjs', 'restart', '--force'], { encoding: 'utf8' });
  assert.equal(bad.status, 1); assert.equal(bad.stdout, '');
});

test('plist preserves literal paths and explicitly bounds lifecycle without leaking credentials', { skip: process.platform !== 'darwin' }, t => {
  const f = fixture(t);
  const file = join(f.dir, 'test.plist');
  writeFileSync(file, plist({ root: f.root, nodeBin: process.execPath, codexBin: '/path/with space/codex', env: f.service.env }));
  const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.Label, 'dev.darwin.gateway');
  assert.equal(parsed.EnvironmentVariables.DARWIN_PROJECT_ROOT, f.root);
  assert.equal(parsed.EnvironmentVariables.DARWIN_DATA_DIR, undefined);
  assert.equal(parsed.WorkingDirectory, f.root); assert.equal(parsed.RunAtLoad, true); assert.equal(parsed.KeepAlive, true);
  assert.equal(parsed.ProgramArguments[4], '/path/with space/codex');
  assert.equal(parsed.EnvironmentVariables.FEISHU_APP_SECRET, undefined); assert.equal(parsed.EnvironmentVariables.ANTHROPIC_API_KEY, undefined);
  assert.equal(parsed.AbandonProcessGroup, undefined);
});

test('service PATH omits transient and duplicate directories and uses the installing home', { skip: process.platform !== 'darwin' }, t => {
  const f = fixture(t), file = join(f.dir, 'clean.plist');
  writeFileSync(file, plist({ root: f.root, nodeBin: process.execPath, codexBin: '/stable/codex', env: { HOME: '/Users/new-owner', PATH: '/Users/new-owner/.codex/tmp/session:/tmp/shell/bin:relative:/opt/tools:/opt/tools:/usr/bin' } }));
  const parsed = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }).stdout);
  const paths = parsed.EnvironmentVariables.PATH.split(':');
  assert.ok(paths.includes('/Users/new-owner/.local/bin')); assert.ok(paths.includes('/opt/tools'));
  assert.equal(paths[0], '/opt/tools');
  assert.equal(paths.length, new Set(paths).size);
  assert.ok(paths.every(path => path.startsWith('/') && !path.includes('/tmp/')));
});

test('reinstall refreshes owned launch paths after dependency relocation and preserves data', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t);
  f.service.binary = () => '/old/node-version/codex';
  f.service.env.CODEX_HOME = '/owner/codex';
  f.service.env.CLAUDE_CONFIG_DIR = '/owner/claude';
  await f.service.mutate('install');
  f.service.binary = () => '/new/node-version/codex';
  f.service.env.PATH = '/new/node-version:/usr/bin';
  f.service.env.CODEX_HOME = '/other/codex';
  f.service.env.CLAUDE_CONFIG_DIR = '/other/claude';
  await f.service.mutate('install');
  assert.equal(f.service.descriptor().ProgramArguments.at(-1), '/new/node-version/codex');
  assert.match(f.service.descriptor().EnvironmentVariables.PATH, /\/new\/node-version/);
  assert.equal(f.service.status().ready, true);
  assert.equal(f.service.descriptor().EnvironmentVariables.CODEX_HOME, '/owner/codex');
  assert.equal(f.service.descriptor().EnvironmentVariables.CLAUDE_CONFIG_DIR, '/owner/claude');
  assert.equal(readFileSync(join(f.root, '.env'), 'utf8'), 'FEISHU_APP_SECRET=fixture-secret\n');
});

test('application services separate executable code from writable configuration and reject a foreign launcher', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t), codeRoot = join(f.dir, 'Gateway.app/Contents/Resources/app');
  const executable = join(f.dir, 'Gateway.app/Contents/MacOS/darwin');
  mkdirSync(codeRoot, { recursive: true }); mkdirSync(join(f.dir, 'Gateway.app/Contents/MacOS'));
  writeFileSync(executable, 'fixture');
  const service = new Service({ root: f.root, codeRoot, executable, home: f.home, run: f.service.run, env: f.service.env, platform: 'darwin', timeoutMs: 150 });
  service.binary = f.service.binary;
  const installed = await service.mutate('install');
  assert.equal(installed.ready, true);
  assert.equal(service.config().stateDir, f.stateDir);
  assert.equal(service.cliEntry, join(codeRoot, 'bin/cli.mjs'));
  assert.equal(readlinkSync(service.links[0]), executable);
  const descriptor = service.descriptor();
  assert.deepEqual(descriptor.ProgramArguments.slice(0, 3), [executable, '--run-service', f.root]);
  assert.equal(descriptor.EnvironmentVariables.DARWIN_DATA_DIR, f.root);
  assert.equal(descriptor.WorkingDirectory, f.root);
  assert.throws(() => f.service.descriptor(), /其他安装/);
  writeFileSync(service.path, readFileSync(service.path, 'utf8').replace('<string>--run-service</string>', '<string>--foreign</string>'));
  assert.throws(() => service.descriptor(), /其他安装/);
});

test('install is idempotent, links both commands, enables launchd, and never modifies app state or env', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t); const env = readFileSync(join(f.root, '.env'));
  assert.deepEqual(f.service.links, ['darwin', '.darwin'].map(name => join(f.home, '.local/bin', name)));
  const status = await f.service.mutate('install');
  assert.equal(status.ready, true); assert.equal(readlinkSync(f.service.links[1]), f.service.entry);
  await f.service.mutate('install');
  assert.equal(f.calls.filter(args => args[0] === 'bootstrap').length, 1);
  assert.deepEqual(readFileSync(join(f.root, '.env')), env);
  await f.service.mutate('restart'); assert.equal(f.calls.filter(args => args[0] === 'bootstrap').length, 2);
  await f.service.mutate('stop'); assert.equal(f.service.status().state, 'stopped');
  assert.equal(f.service.status().autoStart, true);
  await f.service.mutate('uninstall'); assert.equal(existsSync(f.service.path), false);
  assert.equal(existsSync(f.service.links[0]), false); assert.equal(existsSync(join(f.root, 'config.json')), true);
  await f.service.mutate('uninstall');
});

test('installation cannot replace another file, another checkout or foreign running job', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t); mkdirSync(join(f.home, '.local/bin'), { recursive: true });
  writeFileSync(f.service.links[0], 'user executable');
  await assert.rejects(f.service.mutate('install'), /占用/);
  assert.equal(existsSync(f.service.path), false);
  rmSync(f.service.links[0]);
  mkdirSync(join(f.home, 'Library/LaunchAgents'), { recursive: true });
  writeFileSync(f.service.path, plist({ root: '/another', nodeBin: process.execPath, codexBin: '/codex', env: {} }));
  await assert.rejects(f.service.mutate('install'), /其他安装/);
  rmSync(f.service.path); f.foreign();
  await assert.rejects(f.service.mutate('stop'), /不属于本项目/);
  assert.equal(f.calls.filter(args => args[0] === 'bootout').length, 0);
});

test('bootstrap failures and missing readiness are errors, never false running success', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t); f.fail();
  await assert.rejects(f.service.mutate('install'), /launchctl bootstrap 失败/);
  assert.equal(f.service.status().ready, false);
  const other = fixture(t); other.noReady();
  await assert.rejects(other.service.mutate('install'), /启动未确认/);
  assert.equal(other.service.status().ready, false);
});

test('status parsing distinguishes exit status and logs return bounded tail', t => {
  const f = fixture(t);
  assert.deepEqual(parseStatus('state = exited\nlast exit code = 1\n'), { state: 'exited', pid: null, lastExitCode: '1' });
  assert.match(f.service.logs(), /暂无/);
  mkdirSync(join(f.root, '.state')); writeFileSync(f.service.log, 'one\ntwo\nthree\n');
  assert.equal(f.service.logs(2), 'two\nthree\n');
});

test('OS mutex prevents concurrent owners and stale PID recovery preserves unknown/live owners', t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-lock-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const one = acquireInstance(dir); one.ready();
  assert.throws(() => acquireInstance(dir), /另一个/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'instance.lock/ready.json'))).pid, process.pid);
  one.release();
  mkdirSync(join(dir, 'instance.lock')); writeFileSync(join(dir, 'instance.lock/pid'), String(process.pid));
  assert.throws(() => acquireInstance(dir), /占用/);
  writeFileSync(join(dir, 'instance.lock/pid'), '2147483647');
  const recovered = acquireInstance(dir); recovered.release();
  const release = mutex(join(dir, 'control.sqlite')); assert.throws(() => mutex(join(dir, 'control.sqlite')), /另一个/); release();
});

test('process crash releases actual SQLite lock; a new process can recover without deleting app data', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-crash-lock-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'application-data'), 'keep');
  const script = `import {acquireInstance} from ${JSON.stringify(new URL('../src/instance.mjs', import.meta.url).href)}; acquireInstance(${JSON.stringify(dir)}); console.log('ready'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  const exit = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exit;
  const recovered = acquireInstance(dir); assert.equal(readFileSync(join(dir, 'application-data'), 'utf8'), 'keep'); recovered.release();
});

test('socket probe reuses live sockets and distinguishes absent/refused from unknown failure', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/god-sock-')); const path = join(dir, 's');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await socketAvailable(path), false);
  const server = createServer(socket => socket.end()); await new Promise(resolve => server.listen(path, resolve));
  assert.equal(await socketAvailable(path), true);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await socketAvailable(path), false);
});

test('legacy takeover never signals an unrelated process with a misleading command-line substring', async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', 'src/cli.mjs', 'start'], { cwd: f.root, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  t.after(async () => { if (child.exitCode === null && !child.signalCode) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; } });
  mkdirSync(join(f.stateDir, 'instance.lock'), { recursive: true }); writeFileSync(join(f.stateDir, 'instance.lock/pid'), String(child.pid));
  f.service.run = spawnSync;
  await assert.rejects(f.service.stopLegacy(), /不属于本项目/);
  assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
});

test('legacy takeover requires both exact process arguments and project cwd before signaling',
  {skip:!['linux','darwin'].includes(process.platform)}, async t => {
    const f = fixture(t);
    const foreign = join(f.dir, 'foreign');
    mkdirSync(join(f.stateDir, 'instance.lock'), { recursive: true });
    for (const cwd of [f.root, foreign]) {
      mkdirSync(join(cwd, 'src'), { recursive: true });
      writeFileSync(join(cwd, 'src/cli.mjs'), 'console.log("ready");setInterval(()=>{},1000);\n');
    }
    f.service.run = spawnSync;
    f.service.timeoutMs = 3000;
    async function start(cwd) {
      const child = spawn(process.execPath, ['src/cli.mjs', 'start'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
      const exited = new Promise((resolve,reject) => {
        child.once('error',reject);
        child.once('exit',(code,signal)=>resolve({code,signal}));
      });
      t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); await exited; });
      await new Promise((resolve,reject) => {
        child.stdout.once('data',resolve);
        child.once('error',reject);
        child.once('exit',()=>reject(new Error('Fixture exited before it was ready')));
      });
      return { child, exited };
    }
    const incorrect = await start(foreign);
    const correct = await start(f.root);
    const pidPath = join(f.stateDir, 'instance.lock/pid');
    writeFileSync(pidPath, String(incorrect.child.pid));
    await assert.rejects(f.service.stopLegacy(), /不属于本项目/);
    assert.equal(incorrect.child.signalCode, null);
    writeFileSync(pidPath, String(correct.child.pid));
    await f.service.stopLegacy();
    assert.deepEqual(await correct.exited, {code:null,signal:'SIGTERM'});
    assert.equal(incorrect.child.signalCode, null);
  });

test('uncertain live backend startup cannot spawn a duplicate on restart', async t => {
  const { ensureBackend } = await import('../src/service-runner.mjs');
  const f = fixture(t);
  mkdirSync(join(f.root, '.state'));
  const executable = join(f.dir, 'fake-codex');
  writeFileSync(executable, '#!/usr/bin/env node\nsetInterval(()=>{},1000);\n', { mode: 0o755 });
  const config = f.service.config();
  await assert.rejects(ensureBackend(config, { root: f.root, codexBin: executable, startupTimeoutMs: 20 }), /启动未确认/);
  const pid = Number(readFileSync(join(f.root, '.state/codex-app-server.pid'), 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; } });
  await assert.rejects(ensureBackend(config, { root: f.root, codexBin: executable, startupTimeoutMs: 20 }), /未重复启动/);
  assert.equal(Number(readFileSync(join(f.root, '.state/codex-app-server.pid'), 'utf8')), pid);
  writeFileSync(join(f.root, '.state/codex-app-server.pid'), 'starting');
  await assert.rejects(ensureBackend(config, { root: f.root, codexBin: executable, startupTimeoutMs: 20 }), /未重复启动/);
});

test('stale instance cleanup refuses symlinked directories or marker files and keeps external files intact', t => {
  const f = fixture(t), outside = join(f.dir, 'outside');
  mkdirSync(f.stateDir); mkdirSync(outside);
  writeFileSync(join(outside, 'pid'), '2147483647'); writeFileSync(join(outside, 'ready.json'), '{}');
  symlinkSync(outside, join(f.stateDir, 'instance.lock'));
  assert.throws(() => acquireInstance(f.stateDir), /不是普通目录/);
  assert.equal(readFileSync(join(outside, 'pid'), 'utf8'), '2147483647');
  assert.equal(readFileSync(join(outside, 'ready.json'), 'utf8'), '{}');
  unlinkSync(join(f.stateDir, 'instance.lock')); mkdirSync(join(f.stateDir, 'instance.lock'));
  symlinkSync(join(outside, 'pid'), join(f.stateDir, 'instance.lock/pid'));
  assert.throws(() => acquireInstance(f.stateDir), /结构不符合/);
  assert.equal(readFileSync(join(outside, 'pid'), 'utf8'), '2147483647');
});

test('source absolute CLI paths and profiles survive reinstall independently of shell PATH',plistFixtureOptions,async t=>{
 const f=fixture(t);const path=join(f.root,'config.json'),raw=JSON.parse(readFileSync(path,'utf8'));
 raw.sources=[{id:'external',provider:'github',enabled:true,host:'github.com',account:'U_fixture',profile:'fixture-login',cliPath:'/opt/tools/gh',container:'org/repo',types:['issue'],project:'test',agent:'codex',mode:'inspect',initialSync:'baseline',trustedActors:['U_fixture'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:1}];writeFileSync(path,JSON.stringify(raw));
 await f.service.mutate('install');f.service.env.PATH='/new/tools:/usr/bin';await f.service.mutate('install');
 assert.equal(f.service.config().sources[0].cliPath,'/opt/tools/gh');assert.equal(f.service.config().sources[0].profile,'fixture-login');assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),raw);assert.doesNotMatch(f.service.descriptor().EnvironmentVariables.PATH,/\/tmp\/|\/private\/tmp\//);
});

test('source installation accepts its exact legacy entry and creates Darwin commands without adopting foreign scripts',plistFixtureOptions,async t=>{
 const f=fixture(t);mkdirSync(join(f.home,'.local/bin'),{recursive:true});
 writeFileSync(join(f.root,'bin/god.mjs'),'// historical entry');
 for(const name of ['god','.god'])symlinkSync(join(f.root,'bin/god.mjs'),join(f.home,'.local/bin',name));
 await f.service.mutate('install');assert.equal(readlinkSync(join(f.home,'.local/bin/darwin')),join(f.root,'bin/darwin.mjs'));
 assert.equal(f.service.ownsEntry(join(f.root,'bin/foreign.mjs')),false);assert.equal(f.service.ownsEntry(join(f.root,'bin/god.mjs')),true);
 f.service.assertLinks();
});
