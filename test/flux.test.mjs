import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Flux } from '../src/flux.mjs';

test('Flux explicit deployment paths work without a developer HOME or PATH and are inspected without execution', async t => {
  const f = fixture(t);
  const flux = new Flux({ env: { HOME: '/different/home', PATH: '/missing', FLUX_BIN: f.flux.bin, FLUX_SKILL_PATH: f.flux.skillPath } });
  assert.equal(flux.inspect().available, true);
  assert.match(flux.skill({}).text, /Flux/);
  assert.equal(f.calls().length, 0);
  await flux.execute(f.root, { args: ['version'] });
  assert.equal(f.calls().length, 1);
  const missing = new Flux({ env: { HOME: f.root, PATH: '/missing', FLUX_BIN: f.root + '/absent', FLUX_SKILL_PATH: f.root + '/absent.md' } });
  assert.equal(missing.inspect().available, false);
  assert.deepEqual(missing.inspect().missing, ['binary', 'skill']);
});

function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync('/tmp/god-flux-test-'));
  const bin = root + '/flux', skillPath = root + '/SKILL.md';
  writeFileSync(skillPath, '# Flux\nUse flux xxl inspect for the native schedule.');
  const save = (data = {}) => writeFileSync(root + '/fixture.json', JSON.stringify(data)); save();
  // Kernel shebang paths cannot contain spaces (the bundled App's Node does).
  symlinkSync(process.execPath, root + '/node');
  writeFileSync(bin, `#!${root}/node
import fs from 'node:fs';import{spawn}from'node:child_process';
const root=${JSON.stringify(root)}, argv=process.argv.slice(2), data=JSON.parse(fs.readFileSync(root+'/fixture.json'));
fs.appendFileSync(root+'/calls',JSON.stringify({argv,cwd:process.cwd(),env:process.env})+'\\n');
if(data.hang){const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(root+'/child',String(child.pid));setInterval(()=>{},1000);}
else {if(data.stdin)fs.writeFileSync(root+'/input',fs.readFileSync(0));console.log(data.stdout??JSON.stringify({scheduleConf:'0 0 9 * * ?',scheduleTimezone:'Asia/Shanghai',ticket_id:42,extra:'NATIVE_FIELD'}));if(data.stderr)console.error(data.stderr);process.exitCode=data.code??0;}
`, { mode: 0o700 });
  const flux = new Flux({ bin, skillPath, ...options });
  t.after(() => { flux.close(); rmSync(root, { recursive: true, force: true }); });
  const calls = () => existsSync(root + '/calls') ? readFileSync(root + '/calls', 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { root, flux, save, calls, execute: input => flux.execute(root, input, 'thread', 'run') };
}
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await delay(10); } throw Error('fixture timeout'); }

test('Flux uses actual skill and unmodified native arguments, including XXL queries and writes', async t => {
  const f = fixture(t, { env: { ...process.env, FEISHU_APP_SECRET: 'BOT_SECRET', FLUX_XXL_SERVER: 'https://configured', NODE_OPTIONS: '--bad', GIT_CONFIG_COUNT: '1' } });
  assert.match(f.flux.skill({}).text, /xxl inspect/);
  writeFileSync(f.flux.skillPath, 'UPDATED_SKILL'); assert.equal(f.flux.skill({}).text, 'UPDATED_SKILL');
  for (const args of [[], ['--help'], ['xxl', 'list', '--handler', 'executeRecordOnlyMarketNotify', '-e', 'tx-youfi-test-sg', '--json'], ['xxl', 'inspect', '--id', '42'], ['xxl', 'logs', '--id', '42'], ['xxl', 'run', '--id', '42', '--yes'], ['deploy', '--repo', '/another/repo', '--yes'], ['logs', '--lines', '1000'], ['trace', '--endpoint', 'https://custom', 'id']]) {
    const result = await f.execute({ args });
    assert.deepEqual(f.calls().at(-1).argv, args);
    assert.equal(result.exitCode, 0); assert.equal(result.truncated, false);
    const body = JSON.parse(result.stdout); assert.equal(body.extra, 'NATIVE_FIELD'); assert.equal(body.ticket_id, 42); assert.equal(body.scheduleConf, '0 0 9 * * ?');
  }
  for (const call of f.calls()) {
    assert.equal(call.cwd, f.root); assert.equal(call.env.FEISHU_APP_SECRET, undefined);
    assert.equal(call.env.NODE_OPTIONS, undefined); assert.equal(call.env.GIT_CONFIG_COUNT, undefined);
    assert.equal(call.env.FLUX_XXL_SERVER, 'https://configured');
  }
});

test('Flux treats shell syntax as literal arguments, accepts stdin and does not invoke a shell', async t => {
  const f = fixture(t); f.save({ stdin: true });
  const args = ['xxl', 'update', '--file', '/dev/stdin', '--params', `$(touch ${f.root}/escaped); touch ${f.root}/escaped`, '', 'a b', '\n'];
  await f.execute({ args, stdin: '{"handler":"notify"}\n' });
  assert.deepEqual(f.calls()[0].argv, args); assert.equal(existsSync(f.root + '/escaped'), false);
  assert.equal(readFileSync(f.root + '/input', 'utf8'), '{"handler":"notify"}\n');
});

test('Flux validates transport shape without a command allowlist', async t => {
  const f = fixture(t);
  for (const input of [null, [], {}, { args: 'xxl inspect' }, { args: [1] }, { args: ['nul\0'] }, { args: [], cwd: '/etc' }, { args: [], env: {} }, { args: [], stdin: 1 }, { args: [], timeout_ms: 0 }, { args: [], timeout_ms: 2147483648 }]) await assert.rejects(f.execute(input));
  assert.equal(f.calls().length, 0);
  for (const input of [null, [], { path: '/private' }]) assert.throws(() => f.flux.skill(input));
  rmSync(f.flux.skillPath); assert.throws(() => f.flux.skill({}), /skill 未安装/);
});

test('Flux preserves diagnostic stdout/stderr and nonzero status, redacts credentials and never retries', async t => {
  const f = fixture(t);
  f.save({ code: 7, stdout: JSON.stringify({ ticket_id: 42, token: 'PRIVATE_TOKEN', session_token: 'PRIVATE_SESSION', credentials: { cookies: ['PRIVATE_COOKIE'] }, tags: [{ key: 'password', value: 'PRIVATE_PASSWORD' }, { key: 'http.request.header.authorization', value: 'PRIVATE_HEADER' }, { key: 'db.password', value: 'PRIVATE_DB_PASSWORD' }], reason: 'task not found' }), stderr: 'invalid executor; password="PRIVATE_PASSWORD" Bearer PRIVATE_TOKEN' });
  const result = await f.execute({ args: ['xxl', 'inspect', '--id', '42'] });
  assert.equal(result.exitCode, 7); assert.match(result.stdout, /task not found/); assert.match(result.stderr, /invalid executor/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/); assert.equal(JSON.parse(result.stdout).ticket_id, 42); assert.equal(f.calls().length, 1);
  f.save({ stdout: 'plain CLI output is valid' }); assert.match((await f.execute({ args: [] })).stdout, /plain CLI/);
  const absent = new Flux({ bin: f.root + '/absent' }); await assert.rejects(absent.execute(f.root, { args: [] }), /无法启动/);
});

test('Flux marks reply truncation and reports unknown results on process output overflow', async t => {
  const f = fixture(t); f.save({ stdout: 'x'.repeat(30000), stderr: 'y'.repeat(30000) });
  const result = await f.execute({ args: [] }); assert.equal(result.truncated, true); assert.equal(result.stdout.length, 24000); assert.equal(result.stderr.length, 24000);
  f.flux.maxBytes = 1000; f.save({ stdout: 'x'.repeat(2000) });
  await assert.rejects(f.execute({ args: [] }), /超过.*执行结果未确认/);
});

test('Flux configurable timeout kills the owned process group and reports uncertain remote effects', async t => {
  const f = fixture(t, { timeoutMs: 1 }); f.save({ hang: true });
  const pending = assert.rejects(f.execute({ args: ['deploy'], timeout_ms: 800 }), /取消或超时.*执行结果未确认/);
  await until(() => existsSync(f.root + '/child')); const pid = Number(readFileSync(f.root + '/child'));
  await pending; await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  assert.equal(f.flux.active.size, 0); assert.equal(f.calls().length, 1);
});

test('Flux concurrency, scoped cancellation and close do not affect other runs or leak processes', async t => {
  const f = fixture(t); f.save({ hang: true });
  const one = assert.rejects(f.flux.execute(f.root, { args: [] }, 'one', 'run', 1), /取消或超时/);
  const two = assert.rejects(f.flux.execute(f.root, { args: [] }, 'two', 'run', 2), /取消或超时/);
  await assert.rejects(f.execute({ args: [] }), /正忙/);
  f.flux.cancel('one', 'wrong-run'); assert.equal(f.flux.active.size, 2);
  f.flux.cancelRequest(1); await one; assert.equal(f.flux.active.size, 1);
  f.flux.close(); await two; assert.equal(f.flux.active.size, 0);
  await assert.rejects(f.execute({ args: [] }), /关闭/); assert.throws(() => f.flux.skill({}), /关闭/);
});

test('Flux persists registered process-group facts after close and active-map cleanup',async t=>{
 const f=fixture(t),events=[];
 writeFileSync(f.root+'/background.mjs',`setTimeout(()=>process.exit(0),700);`);
 writeFileSync(f.flux.bin,`#!${f.root}/node\nimport{spawn}from'node:child_process';const c=spawn(process.execPath,[${JSON.stringify(f.root+'/background.mjs')}],{stdio:'ignore'});c.unref();console.log('parent complete');\n`,{mode:0o700});
 const result=await f.flux.execute(f.root,{args:[]},'source','turn','request',event=>events.push(event));
 assert.equal(result.exitCode,0);assert.equal(f.flux.active.size,0);assert.deepEqual(events.map(e=>e.state),['starting','running','exited']);assert.equal(events[0].processGroupId,null);assert.equal(events[1].processGroupId,events[2].processGroupId);
 assert.doesNotThrow(()=>process.kill(-events[1].processGroupId,0),'the registered group must not be forgotten when the CLI closes');
 await until(()=>{try{process.kill(-events[1].processGroupId,0);return false;}catch(e){return e.code==='ESRCH';}});
});
test('Flux refuses asynchronous registration before spawning and preserves uncertain execution facts after a recording failure',async t=>{
 const f=fixture(t);await assert.rejects(f.flux.execute(f.root,{args:[]},'source','turn','request',async()=>{}),/同步/);assert.equal(f.calls().length,0);
 const events=[];await assert.rejects(f.flux.execute(f.root,{args:[]},'source','turn','request',event=>{events.push(event);if(event.state==='running')throw Error('storage failed');}),/未确认/);assert.equal(f.calls().length,1);assert.equal(events[0].state,'starting');assert.equal(events.at(-1).state,'exited');
});

test('Codex disconnect cancels active Flux work and leaves the client usable after reconnection', async t => {
  const { EventEmitter } = await import('node:events');
  const { CodexAgent } = await import('../src/agents/codex.mjs');
  const { policyFlux } = await import('../src/tool-policy.mjs');
  const f = fixture(t);
  const rpc = new EventEmitter();
  const agent = new CodexAgent({ rpc, config: {}, flux: f.flux, log() {} });
  agent.policyClients = policyFlux(f.flux);
  const client = agent.policyClients.forPolicy({ flux: { bin: f.flux.bin, skillPath: f.flux.skillPath } });
  f.save({ hang: true });
  const task = assert.rejects(client.execute(f.root, { args: ['first'] }, 'thread', 'turn', 1), /执行结果未确认/);
  await until(() => existsSync(f.root + '/child'));
  rpc.emit('disconnect');
  await task;
  rpc.emit('reconnected');
  f.save();
  assert.equal((await client.execute(f.root, { args: ['next'] }, 'thread', 'next', 1)).exitCode, 0);
  assert.deepEqual(f.calls().map(c => c.argv), [['first'], ['next']]);
});
