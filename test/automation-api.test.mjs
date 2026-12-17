import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { agentCapabilities } from '../packages/god-core/agent-capabilities.mjs';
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
  const expectedOptions = {
    projects: ['p'],
    agents: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude' },
      { id: 'pi', label: 'pi' },
      { id: 'agy', label: 'AGY' },
    ],
    defaults: { agent: 'codex', missedPolicy: 'skip', timeoutMinutes: 30, piProvider: null, piModel: null },
  };
  assert.deepEqual(await response(get('tasks'), 200), {
    available: true, tasksDir, options: expectedOptions, tasks: [],
    agentCapabilities: agentCapabilities(gateway).backends, evolutionEnabled: true,
  });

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
  assert.deepEqual(view.tasks[0].history[0], { id: 'run-10', state: 'completed', startedAt: 11, endedAt: null, error: null, hasReport: false, reportPreview: null });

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
  assert.deepEqual(await response(get('tasks'), 200), {
    available: false, tasksDir: config.tasksDir,
    agentCapabilities: agentCapabilities(gateway).backends, evolutionEnabled: true,
    options: {
    projects: ['p'],
    agents: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude' },
      { id: 'pi', label: 'pi' },
      { id: 'agy', label: 'AGY' },
    ],
    defaults: { agent: 'codex', missedPolicy: 'skip', timeoutMinutes: 30, piProvider: null, piModel: null },
  },
    tasks: [],
  });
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

test('tasks HTTP create, update, delete, preview_schedule and task detail with redaction', async t => {
  const { gateway, config, store, dir, get, post } = await automationServer(t);
  config.appSecret = 'app-top-secret';
  const tasksDir = join(dir, 'tasks');
  mkdirSync(tasksDir);
  writeFileSync(join(tasksDir, 'script-only.mjs'), `const secret = "inline-secret-value";
const envAuth = process.env.MY_ENV_TOKEN;
export default {
  id: "script-only",
  name: "脚本任务",
  schedule: "0 9 * * *",
  project: "p",
  agent: "pi",
  mcpServers: {
    srv: {
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer mcp-header-secret", "X-Api-Key": "hardcoded-api-key" }
    }
  },
  tools: ["mcp__srv"],
  prompt: () => "app-top-secret " + envAuth + " " + secret
};
// ${'z'.repeat(66000)}
`);
  const scheduler = gateway.scheduler = new Scheduler({ config, store, tasksDir, runs: gateway.runs, log() {} });
  await scheduler.load();

  // preview_schedule valid and invalid
  const preview = await response(post('tasks', { action: 'preview_schedule', schedule: '0 9 * * *', count: 3 }), 200);
  assert.equal(preview.valid, true);
  assert.equal(preview.upcoming.length, 3);
  assert.equal((await response(post('tasks', { action: 'preview_schedule', schedule: 'invalid' }), 400)).error.code, 'invalid_request');

  // create validation errors
  assert.equal((await response(post('tasks', { action: 'create', task: { id: 'x', agent: 'codex', project: 'p', schedule: '0 9 * * *', prompt: 'ok', extraField: 1 } }), 400)).error.code, 'invalid_request');
  assert.equal((await response(post('tasks', { action: 'create', task: { id: 'script-only', agent: 'codex', project: 'p', schedule: '0 9 * * *', prompt: 'ok' } }), 409)).error.code, 'task_exists');
  assert.equal((await response(post('tasks', { action: 'create', task: { id: 'bad', agent: 'codex', project: 'p', schedule: 'bad', prompt: 'ok' } }), 400)).error.code, 'invalid_request');

  // create valid JSON task
  const created = await response(post('tasks', {
    action: 'create',
    task: {
      id: 'ui-job',
      name: '  界面任务  ',
      description: '  描述  ',
      agent: 'pi',
      project: 'p',
      schedule: '*/15 * * * *',
      prompt: '生成 {{now}} 报告',
      enabled: false,
      timeoutMinutes: 20,
      missedPolicy: 'once',
      piProvider: 'openai',
      piModel: 'gpt-5',
    },
  }), 200);
  assert.match(created.message, /已创建/);
  const createdTask = created.tasks.find(item => item.id === 'ui-job');
  assert.equal(createdTask.name, '界面任务');
  assert.equal(createdTask.description, '描述');
  assert.equal(createdTask.editable, true);
  assert.equal(createdTask.sourceKind, 'json');
  assert.equal(createdTask.definitionEnabled, false);
  assert.equal(createdTask.piProvider, 'openai');
  assert.equal(createdTask.piModel, 'gpt-5');

  // duplicate JSON create -> 409
  assert.equal((await response(post('tasks', { action: 'create', task: { id: 'ui-job', agent: 'codex', project: 'p', schedule: '0 9 * * *', prompt: 'ok' } }), 409)).error.code, 'task_exists');

  // simulate advanced JSON fields preserved across updates and stripped on agent switch
  const jsonPath = join(tasksDir, 'ui-job.json');
  const disk = JSON.parse(readFileSync(jsonPath, 'utf8'));
  disk.mcpServers = { srv: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer secret-json' } } };
  disk.tools = ['mcp__srv'];
  disk.piModelFallbacks = ['openai/gpt-4o'];
  disk.requireMcpResult = true;
  writeFileSync(jsonPath, JSON.stringify(disk, null, 2));
  await scheduler.load();
  scheduler.pause('ui-job', true);

  // update unknown field (including id) -> 400
  assert.equal((await response(post('tasks', { action: 'update', id: 'ui-job', task: { id: 'ui-job', agent: 'pi', project: 'p', schedule: '0 9 * * *', prompt: 'ok' } }), 400)).error.code, 'invalid_request');

  // update keeping pi preserves advanced fields and clears paused when enabled=true
  const updatedPi = await response(post('tasks', {
    action: 'update',
    id: 'ui-job',
    task: {
      name: '',
      agent: 'pi',
      project: 'p',
      schedule: '0 10 * * *',
      prompt: '更新后的提示词',
      enabled: true,
      timeoutMinutes: 45,
      missedPolicy: 'skip',
    },
  }), 200);
  const afterPiUpdate = updatedPi.tasks.find(item => item.id === 'ui-job');
  assert.equal(afterPiUpdate.name, null);
  assert.equal(afterPiUpdate.paused, false);
  assert.equal(afterPiUpdate.enabled, true);
  assert.deepEqual(afterPiUpdate.mcpServers, ['srv']);
  assert.deepEqual(afterPiUpdate.tools, ['mcp__srv']);
  assert.deepEqual(afterPiUpdate.piModelFallbacks, ['openai/gpt-4o']);
  assert.equal(afterPiUpdate.requireMcpResult, true);

  // switch pi -> claude: strips piModelFallbacks & requireMcpResult, preserves mcpServers & tools
  const updatedClaude = await response(post('tasks', {
    action: 'update',
    id: 'ui-job',
    task: { agent: 'claude', project: 'p', schedule: '0 10 * * *', prompt: 'claude 提示词', enabled: true },
  }), 200);
  const afterClaude = updatedClaude.tasks.find(item => item.id === 'ui-job');
  assert.deepEqual(afterClaude.mcpServers, ['srv']);
  assert.deepEqual(afterClaude.tools, ['mcp__srv']);
  assert.deepEqual(afterClaude.piModelFallbacks, []);
  assert.equal(afterClaude.requireMcpResult, false);

  // switch claude -> codex: strips mcpServers & tools
  const updatedCodex = await response(post('tasks', {
    action: 'update',
    id: 'ui-job',
    task: { agent: 'codex', project: 'p', schedule: '0 10 * * *', prompt: 'codex 提示词', enabled: true },
  }), 200);
  const afterCodex = updatedCodex.tasks.find(item => item.id === 'ui-job');
  assert.deepEqual(afterCodex.mcpServers, []);
  assert.deepEqual(afterCodex.tools, []);

  // script task update/delete -> 409 script_task_readonly
  assert.equal((await response(post('tasks', { action: 'update', id: 'script-only', task: { agent: 'codex', project: 'p', schedule: '0 9 * * *', prompt: 'x' } }), 409)).error.code, 'script_task_readonly');
  assert.equal((await response(post('tasks', { action: 'delete', id: 'script-only' }), 409)).error.code, 'script_task_readonly');

  // GET /api/automation/tasks/:id with redaction, truncation, upcomingRuns and delivery report
  const runRow = store.createRun({ id: 'run-report-1', source: 'task', taskId: 'script-only', state: 'completed', model: 'gpt-5', startedAt: 100, endedAt: 200 });
  store.saveDelivery({ id: 'deliv-1', runId: runRow.id, kind: 'report', state: 'sent', payload: { text: '  完整执行报告内容  ' } });

  const detail = await response(get('tasks/script-only'), 200);
  assert.equal(detail.task.id, 'script-only');
  assert.equal(detail.task.history[0].hasReport, true);
  assert.equal(detail.task.history[0].reportPreview, '完整执行报告内容');
  assert.equal(detail.sourceTruncated, true);
  assert.equal(detail.upcomingRuns.length, 5);
  assert.equal(detail.runs[0].report, '完整执行报告内容');
  assert.equal(detail.runs[0].model, 'gpt-5');
  assert.doesNotMatch(detail.source, /app-top-secret/);
  assert.doesNotMatch(detail.source, /mcp-header-secret/);
  assert.doesNotMatch(detail.source, /hardcoded-api-key/);
  assert.doesNotMatch(detail.source, /inline-secret-value/);
  assert.match(detail.source, /[REDACTED]/);
  assert.match(detail.source, /process.env.MY_ENV_TOKEN/);
  assert.equal((await response(get('tasks/missing-id'), 404)).error.code, 'not_found');

  // delete blocked when running or unknown
  scheduler.saveState('ui-job', { ...scheduler.state['ui-job'], lastStatus: 'unknown' });
  assert.equal((await response(post('tasks', { action: 'delete', id: 'ui-job' }), 409)).error.code, 'task_busy');
  scheduler.saveState('ui-job', { ...scheduler.state['ui-job'], lastStatus: 'completed' });
  scheduler.running.add('ui-job');
  assert.equal((await response(post('tasks', { action: 'delete', id: 'ui-job' }), 409)).error.code, 'task_busy');
  scheduler.running.delete('ui-job');

  // delete succeeds and removes file
  const deleted = await response(post('tasks', { action: 'delete', id: 'ui-job' }), 200);
  assert.match(deleted.message, /已删除/);
  assert.equal(existsSync(jsonPath), false);
  assert.equal(deleted.tasks.some(item => item.id === 'ui-job'), false);
});
