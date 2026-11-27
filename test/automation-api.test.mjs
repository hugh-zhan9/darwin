import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { Evolution } from '../src/evolution.mjs';
import { releasePaths, writeReleaseJson } from '../src/evolution-release.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

async function response(promise, status) {
  const res = await promise;
  const body = await res.json();
  assert.equal(res.status, status, JSON.stringify(body));
  return body;
}

async function automationServer(t) {
  const f = workbenchFixture(t);
  const server = new WorkbenchServer({ gateway: f.gateway });
  await server.start();
  t.after(() => server.close());
  const fetchPath = (path, init) => fetch(server.origin + path, init);
  const { url } = await response(fetchPath('/api/tickets', { method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap } }), 200);
  const jsonHeaders = { Origin: server.origin, 'Content-Type': 'application/json' };
  const pair = await fetchPath('/api/pair', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ ticket: new URL(url).hash.slice('#ticket='.length) }) });
  const { csrf } = await response(pair, 200);
  const headers = { ...jsonHeaders, Cookie: pair.headers.get('set-cookie').split(';')[0], 'X-God-Csrf': csrf };
  return {
    ...f, headers,
    get: (area, auth = headers) => fetchPath('/api/automation/' + area, { headers: auth }),
    post: (area, body, auth = headers) => fetchPath(`/api/automation/${area}/action`, { method: 'POST', headers: auth, body: JSON.stringify(body) }),
  };
}

test('tasks HTTP actions validate, load, control and show limited run history', async t => {
  const { gateway, config, store, dir, get, post } = await automationServer(t);
  const tasksDir = join(dir, 'tasks');
  mkdirSync(tasksDir);
  writeFileSync(join(tasksDir, 'daily.mjs'), "export default { id: 'daily', schedule: '0 9 * * *', project: 'p', agent: 'codex', prompt: () => 'test' };\n");
  const scheduler = gateway.scheduler = new Scheduler({ config, store, tasksDir, runs: gateway.runs, log() {} });
  assert.deepEqual(await response(get('tasks'), 200), { available: true, tasksDir, tasks: [] });

  const validated = await response(post('tasks', { action: 'validate' }), 200);
  assert.equal(validated.count, 1);
  assert.equal(validated.message, '任务校验成功：1 个。');
  assert.deepEqual(validated.tasks, []);
  const reloaded = await response(post('tasks', { action: 'reload' }), 200);
  assert.equal(reloaded.count, 1);
  assert.equal(reloaded.tasks[0].id, 'daily');
  assert.deepEqual(reloaded.tasks[0].history, []);

  for (let i = 0; i < 11; i++) store.createRun({ id: `run-${i}`, source: 'task', taskId: 'daily', state: 'completed', startedAt: i + 1 });
  store.createRun({ id: 'unrelated', source: 'task', taskId: 'other', state: 'failed', startedAt: 12 });
  const view = await response(get('tasks'), 200);
  assert.deepEqual(view.tasks[0].history.map(r => r.id), Array.from({ length: 10 }, (_, i) => `run-${10 - i}`));
  assert.deepEqual(view.tasks[0].history[0], { id: 'run-10', state: 'completed', startedAt: 11, endedAt: null, error: null });

  const act = action => post('tasks', { action, id: 'daily' });
  assert.equal((await response(act('pause'), 200)).tasks[0].enabled, false);
  assert.equal((await response(act('resume'), 200)).tasks[0].enabled, true);
  const log = t.mock.method(gateway, 'log');
  const run = t.mock.method(scheduler, 'runNow', async () => { throw new Error('测试未执行'); });
  assert.equal((await response(act('run'), 200)).message, '已触发定时任务 daily 立即执行。');
  assert.deepEqual(run.mock.calls.map(call => call.arguments), [['daily']]);
  assert.equal(log.mock.calls[0].arguments[0], '定时任务 daily 未执行：测试未执行');
  assert.equal((await response(act('stop'), 200)).message, '任务当前未运行。');
  assert.equal((await response(act('recover'), 200)).message, '任务 daily 无需恢复。');
  assert.equal((await response(act('unknown'), 400)).error.code, 'invalid_action');
  assert.equal((await response(post('tasks', { action: 'run', id: 'missing' }), 404)).error.code, 'not_found');
});

test('automation HTTP routes require pairing and write CSRF, and report an unavailable scheduler', async t => {
  const { gateway, config, get, post, headers } = await automationServer(t);
  config.tasksDir = '/configured/tasks';
  for (const area of ['tasks', 'evolution']) {
    assert.equal((await response(get(area, {}), 401)).error.code, 'pair_required');
    assert.equal((await response(post(area, { action: 'pause' }, { ...headers, 'X-God-Csrf': 'wrong' }), 403)).error.code, 'csrf');
  }
  assert.deepEqual(await response(get('tasks'), 200), { available: false, tasksDir: config.tasksDir, tasks: [] });
  assert.equal((await response(post('tasks', { action: 'reload' }), 503)).error.code, 'scheduler_unavailable');
  assert.equal(gateway.evolution.paused(), false);
});

test('evolution HTTP actions pause, resume, validate, enqueue and retry without chat commands', async t => {
  const { gateway, store, config, dir, repo, get, post } = await automationServer(t);
  config.evolution = { enabled: true, targets: { god: {
    project: 'p', files: [{ from: 'main.txt', to: join(dir, 'installed.txt') }],
    verify: [['true']], install: [['god:copy']], health: [['true']],
  } } };
  const evo = gateway.evolution = new Evolution({ gateway });
  const tick = t.mock.method(evo, 'tick', async () => {});
  const say = t.mock.method(gateway, 'say');
  const act = (action, fields = {}) => post('evolution', { action, ...fields });
  assert.deepEqual(await response(get('evolution'), 200), {
    enabled: true, paused: false, executor: 'codex', reviewer: 'claude', summary: evo.summary(),
    targets: [{ name: 'god', project: 'p', root: repo }], records: [],
  });
  assert.equal((await response(act('pause'), 200)).paused, true);
  assert.equal(evo.paused(), true);
  assert.equal(tick.mock.callCount(), 0);
  assert.equal((await response(act('resume'), 200)).paused, false);
  assert.equal(tick.mock.callCount(), 1);
  assert.equal((await response(act('unknown'), 400)).error.code, 'invalid_action');
  for (const fields of [
    { target: 'unknown' }, { target: 'constructor' }, { requirement: ' ' }, { requirement: 1 },
    { requirement: 'x'.repeat(4001) }, { title: 'x'.repeat(121) }, { title: 1 },
  ]) {
    assert.equal((await response(act('run', { target: 'god', requirement: '改进', ...fields }), 400)).error.code, 'invalid_request');
  }
  assert.deepEqual(evo.records(), []);

  const requirement = '改进'.repeat(40);
  const first = (await response(act('run', { target: 'god', requirement: ` ${requirement} `, title: ' ' }), 200)).records[0];
  assert.deepEqual(first, {
    id: first.id, type: 'candidate', kind: 'god', project: 'p', title: requirement.slice(0, 60), requirement,
    state: 'queued', commit: null, error: null, hasRequest: false, maintenanceReleased: false,
    createdAt: first.createdAt, updatedAt: first.createdAt, installedAt: null,
  });
  assert.match(store.evolution(first.id).key, /^manual-/);
  assert.deepEqual(store.evolution(first.id).evidence, ['工作台发起']);
  assert.equal((await response(act('retry', { id: first.id }), 409)).error.code, 'evolution_conflict');
  evo.change(first.id, { state: 'failed', error: '验证失败' });
  const retried = await response(act('retry', { id: first.id }), 200);
  const [next, old] = retried.records;
  assert.notEqual(next.id, first.id);
  assert.equal(old.id, first.id);
  assert.equal(old.state, 'failed');
  assert.equal(next.state, 'queued');
  assert.equal(next.requirement, requirement);
  assert.equal(store.evolution(next.id).retryOf, first.id);
  assert.equal(tick.mock.callCount(), 3);
  assert.equal(say.mock.callCount(), 0);
});

test('evolution HTTP release requires confirmed installer exit and does not mark installed', async t => {
  const { gateway, config, store, post, get } = await automationServer(t);
  const evo = gateway.evolution;
  const id = 'a'.repeat(64);
  const paths = releasePaths(config, id);
  const act = (action, id) => post('evolution', { action, id });
  assert.equal((await response(act('release', 'missing'), 404)).error.code, 'not_found');
  store.saveEvolution({ id, type: 'candidate', kind: 'god', state: 'queued', createdAt: 1 });
  assert.equal((await response(act('release', id), 409)).error.code, 'evolution_conflict');
  assert.equal((await response(act('recover', id), 409)).error.code, 'evolution_conflict');

  evo.change(id, { state: 'installing', requestPath: paths.request });
  evo.syncMaintenance();
  const drain = t.mock.method(gateway.runs, 'drain');
  assert.match((await response(act('release', id), 409)).error.message, /结束未确认/);
  assert.equal(gateway.runs.maintenance, true);
  assert.equal(drain.mock.callCount(), 0);
  writeReleaseJson(paths.launcher, { pid: 2147483647 });
  const { records: [released] } = await response(act('release', id), 200);
  assert.equal(released.state, 'unknown');
  assert.equal(released.hasRequest, true);
  assert.equal(released.maintenanceReleased, true);
  assert.equal(released.installedAt, null);
  assert.equal(gateway.runs.maintenance, false);
  assert.equal(drain.mock.callCount(), 1);
  assert.deepEqual((await response(get('evolution'), 200)).records, [released]);
});
