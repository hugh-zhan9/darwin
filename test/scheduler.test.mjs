import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseCron, nextCronDate, upcomingCronDates, renderPromptTemplate, markdownCard, validateTask, Scheduler } from '../src/scheduler.mjs';
import { toolMatches } from '../src/agents/claude.ts';
import { Store } from '../src/store.mjs';

test('parseCron 接受标准表达式并映射周日', () => {
  const parsed = parseCron('0 7 * * *');
  assert.equal(parsed.minutes.size, 1);
  assert.ok(parsed.minutes.has(0));
  assert.ok(parsed.hours.has(7));
  assert.ok(parseCron('*/15 0-6 1 1 0,7').weekdays.has(0));
  assert.equal(parseCron('* * * * 7').weekdays.size, 1);
  assert.throws(() => parseCron('60 * * * *'), /范围/);
  assert.throws(() => parseCron('* * * *'), /5 个字段/);
  assert.throws(() => parseCron('a * * * *'), /cron/);
  assert.throws(() => parseCron('*/0 * * * *'), /步长/);
});

test('nextCronDate 计算下一次执行时间', () => {
  const local = date => [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];
  const daily = parseCron('0 7 * * *');
  assert.deepEqual(local(nextCronDate(daily, new Date('2025-06-01T08:00:00'))), [2025, 6, 2, 7, 0]);
  assert.deepEqual(local(nextCronDate(daily, new Date('2025-06-01T06:59:00'))), [2025, 6, 1, 7, 0]);
  const step = parseCron('*/15 * * * *');
  assert.equal(nextCronDate(step, new Date('2025-06-01T07:01:00')).getMinutes(), 15);
  // 日和周同时受限时按 cron 惯例取并集：每月 1 号或每个周一。
  const union = parseCron('0 12 1 * 1');
  const first = nextCronDate(union, new Date('2025-05-30T00:00:00')); // 6月1日是周日，但 1 号命中。
  assert.equal(first.getDate(), 1);
  const monday = nextCronDate(union, new Date('2025-06-02T00:00:00')); // 6月2日是周一。
  assert.equal(monday.getDay(), 1);
  // 2 月 30 日不存在，四年内无匹配。
  assert.equal(nextCronDate(parseCron('0 0 30 2 *'), new Date('2025-01-01T00:00:00')), null);
});

test('markdownCard 使用 2.0 渲染并保留跨旧分片边界的 Markdown 结构', () => {
  const card = markdownCard({ title: '报告', body: '短内容' });
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'blue');
  assert.deepEqual(card.body.elements[0], { tag: 'markdown', content: '短内容' });
  const empty = markdownCard({ title: 'x', body: '' });
  assert.equal(empty.body.elements[0].content, '（无输出）');
  const body = '# 报告\n\n' + '说明'.repeat(445) + '\n\n| 日期 | 跑量 |\n| --- | --- |\n| 今天 | 5 km |\n\n```js\n' + 'console.log(1);\n'.repeat(80) + '```';
  const report = markdownCard({ title: 'x', body, footer: '来源' });
  assert.equal(report.body.elements[0].content, body);
  assert.equal(report.body.elements.at(-1).text_size, 'notation');
  assert.equal(report.elements, undefined);
});

test('markdownCard 限制序列化字节数，保留 Unicode，超长内容有明确提示', () => {
  for (const body of ['字'.repeat(9900), '😀'.repeat(9900), '\u0000'.repeat(9900), '好'.repeat(9000)]) {
    const card = markdownCard({ title: '报告', body, footer: '来源' });
    assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') <= 30000);
    assert.ok(card.body.elements[0].content.isWellFormed());
    if (body !== '好'.repeat(9000)) assert.match(card.body.elements[1].content, /已截断/);
  }
});

test('validateTask 校验任务定义', () => {
  const config = { projects: { demo: '/tmp/demo' } };
  const base = { id: 'demo', agent: 'claude', project: 'demo', schedule: '0 7 * * *', prompt: async () => 'x' };
  const task = validateTask(base, config);
  assert.equal(task.enabled, true);
  assert.equal(task.timeoutMinutes, 30);
  assert.equal(task.agent, 'claude');
  assert.throws(() => validateTask({ ...base, agent: 'gpt' }, config), /agent/);
  assert.throws(() => validateTask({ ...base, project: 'nope' }, config), /projects/);
  assert.throws(() => validateTask({ ...base, id: '冒号:非法' }, config), /任务 id/);
  assert.throws(() => validateTask({ ...base, prompt: null }, config), /prompt/);
  assert.throws(() => validateTask({ ...base, timeoutMinutes: 0 }, config), /timeoutMinutes/);
  assert.throws(() => validateTask({ ...base, mcpServers: [] }, config), /mcpServers/);
  const pi = { ...base, agent: 'pi', mcpServers: { yayarun: { type: 'http', url: 'https://example.com/mcp' } }, tools: ['mcp__yayarun'], requireMcpResult: true };
  assert.equal(validateTask(pi, config).agent, 'pi');
  assert.throws(() => validateTask({ ...pi, tools: [] }, config), /显式允许/);
  assert.throws(() => validateTask({ ...pi, mcpServers: { local: { command: 'anything' } } }, config), /仅支持/);
  assert.throws(() => validateTask({ ...pi, mcpServers: {} }, config), /requireMcpResult/);
  assert.equal(validateTask({ ...pi, enabled: false, mcpServers: {} }, config).enabled, false);
  assert.throws(() => validateTask({ ...pi, piModel: '' }, config), /piModel/);
});

test('toolMatches 支持 server 前缀与通配符', () => {
  assert.ok(toolMatches(['mcp__yayarun'], 'mcp__yayarun__get_runs'));
  assert.ok(toolMatches(['mcp__yayarun'], 'mcp__yayarun'));
  assert.ok(toolMatches(['mcp__yayarun__*'], 'mcp__yayarun__push_plan'));
  assert.ok(!toolMatches(['mcp__yayarun'], 'mcp__other__tool'));
  assert.ok(!toolMatches(['mcp__yayarun__x'], 'mcp__yayarun__y'));
});

function fakeAgent({ behavior = 'ok', text = '分析结果：一切正常。', gate } = {}) {
  const agent = {
    id: 'fake',
    context: () => ({ mode: 'write', active: false }),
    eventHandler: async () => {},
    interactionHandler: async () => {},
    markRead: () => {},
    async create(cwd) { return { id: `fake:${randomUUID()}`, cwd }; },
    async start(sessionId, input) {
      const turn = { id: randomUUID(), status: 'inProgress', items: [] };
      const emit = () => {
        agent.eventHandler({ type: 'message', sessionId, runId: turn.id, text: `${text}${input[0].text.length}` });
        agent.eventHandler({ type: 'completed', sessionId, runId: turn.id, status: 'completed' });
      };
      if (gate) gate.then(emit).catch(() => agent.eventHandler({ type: 'completed', sessionId, runId: turn.id, status: 'failed', error: { message: '已取消' } }));
      else if (behavior === 'throw') throw new Error('agent 启动失败');
      else setTimeout(emit, 5);
      return turn;
    },
    async forget() {}, async unsubscribe() {}, async interrupt() {}, async interruptAndWait() {}, respond() {},
  };
  return agent;
}

function makeScheduler({ agent, now = () => Date.now() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'god-scheduler-'));
  const config = { projects: { demo: dir }, stateDir: dir, ownerOpenId: 'ou_owner' };
  const messenger = { cards: [], sent: [], async card(target, content) { this.cards.push({ target, content }); }, async send(target, text) { this.sent.push(text); } };
  const scheduler = new Scheduler({
    config, store: new Store(dir, config), messenger, tasksDir: join(dir, 'tasks'), statePath: join(dir, 'scheduled-tasks.json'),
    log: () => {}, now, createAgent: async () => agent ?? fakeAgent(),
  });
  const definition = { id: 'demo', agent: 'claude', project: 'demo', schedule: '0 7 * * *', prompt: async () => '请分析跑步数据。' };
  scheduler.tasks.set('demo', validateTask(definition, config));
  return { scheduler, messenger, dir, config };
}

function unknownTask(f, fields = {}) {
  const row = f.scheduler.runs.create({ source: 'task', taskId: 'demo', target: 'ou_owner', project: 'demo', backend: 'pi', state: 'unknown', phase: 'starting', ...fields });
  f.scheduler.runs.slots.add(row.id);
  f.scheduler.saveState('demo', { activeRunId: row.id, lastStatus: 'unknown', nextRunAt: new Date(0).toISOString() });
  return row;
}

test('known preparation failure releases capacity and preserves an actionable cause after retention', async () => {
  const agent = fakeAgent();
  agent.start = async () => { throw Object.assign(new Error('MCP unavailable secret detail'), { status: 'failed', submitted: false, failureCode: 'preparation_failed' }); };
  const f = makeScheduler({ agent });
  await f.scheduler.runNow('demo');
  const row = f.scheduler.store.runRecord(f.scheduler.state.demo.activeRunId);
  assert.equal(row.state, 'failed'); assert.equal(f.scheduler.runs.slots.size, 0);
  assert.equal(row.failureCode, 'preparation_failed');
  f.scheduler.store.updateRun(row.id, { expiresAt: 1 });
  assert.match(f.scheduler.describe(), /准备阶段失败/);
  assert.doesNotMatch(f.scheduler.describe(), /secret detail/);
});

test('legacy never-submitted pi task recovers on load without a worker, replay or delivery', async () => {
  const f = makeScheduler();
  const id = randomUUID();
  f.scheduler.store.savePi({ id, cwd: f.dir, mode: 'write' });
  const row = unknownTask(f, { sessionId: `pi:${id}` });
  f.scheduler.saveState('demo', { ...f.scheduler.state.demo, paused: true });
  f.scheduler.createAgent = async () => { throw new Error('must not create an agent'); };
  mkdirSync(join(f.dir, 'tasks'));
  writeFileSync(join(f.dir, 'tasks/demo.mjs'), `export default {id:'demo',agent:'pi',project:'demo',schedule:'0 7 * * *',prompt:()=> 'never replay'}`);
  await f.scheduler.load();
  assert.equal(f.scheduler.store.runRecord(row.id).state, 'failed');
  assert.equal(f.scheduler.store.runRecord(row.id).executionEnded, true);
  assert.equal(f.scheduler.runs.slots.size, 0);
  assert.equal(f.scheduler.state.demo.paused, true);
  assert.ok(Date.parse(f.scheduler.state.demo.nextRunAt) > Date.now());
  assert.match(await f.scheduler.recover('demo'), /无需恢复/);
  assert.deepEqual(f.messenger.cards, []); assert.deepEqual(f.messenger.sent, []);
});

test('recovery does not infer no submission from idle alone or discard live pi evidence', async () => {
  for (const extra of [{ pid: process.pid }, { materialized: 1 }, { session_file: '/tmp/history' }, { run_id: 'original' }]) {
    const f = makeScheduler(), id = randomUUID();
    f.scheduler.tasks.get('demo').agent = 'pi';
    f.scheduler.store.savePi({ id, cwd: f.dir, mode: 'write', ...extra });
    const row = unknownTask(f, { sessionId: `pi:${id}` });
    await assert.rejects(f.scheduler.recover('demo'), /未确认|无法/);
    assert.equal(f.scheduler.store.runRecord(row.id).state, 'unknown');
    assert.equal(f.scheduler.runs.slots.has(row.id), true);
    assert.match(f.scheduler.describe(), /排程已阻塞/);
    assert.match(f.scheduler.describe(), /\/tasks recover demo/);
  }
});

test('unknown stop never interrupts a newer turn or overwrites state changed while awaiting the backend', async () => {
  for (const scenario of ['other-turn', 'changed-read', 'changed-interrupt', 'confirmed']) {
    const agent = fakeAgent(), f = makeScheduler({ agent });
    const row = unknownTask(f, { backend: 'claude', sessionId: 'session', turnId: 'old-turn' });
    let interrupts = 0;
    agent.read = async () => {
      if (scenario === 'changed-read') f.scheduler.saveState('demo', { ...f.scheduler.state.demo, activeRunId: 'new-run' });
      return { id: 'session', cwd: f.dir, status: { type: 'active' }, turns: [{ id: scenario === 'other-turn' ? 'new-turn' : 'old-turn', status: 'inProgress' }] };
    };
    agent.interruptAndWait = async (id, turn) => {
      assert.deepEqual([id, turn], ['session', 'old-turn']); interrupts++;
      if (scenario === 'changed-interrupt') f.scheduler.store.updateRun(row.id, { turnId: 'new-turn' });
    };
    if (scenario === 'confirmed') {
      assert.match(await f.scheduler.stop('demo'), /已确认停止/);
      assert.equal(f.scheduler.runs.slots.size, 0);
      assert.equal(f.scheduler.store.runRecord(row.id).state, 'interrupted');
    } else {
      await assert.rejects(f.scheduler.stop('demo'), /变化/);
      assert.equal(f.scheduler.runs.slots.has(row.id), true);
    }
    assert.equal(interrupts, ['changed-interrupt', 'confirmed'].includes(scenario) ? 1 : 0);
  }
});

test('recovery verifies exact terminal turn and rejects a stale task or run snapshot', async () => {
  for (const change of ['none', 'task', 'run', 'other-turn', 'active']) {
    const agent = fakeAgent(), f = makeScheduler({ agent });
    const row = unknownTask(f, { backend: 'claude', sessionId: 'original-session', turnId: 'original-turn' });
    agent.read = async () => {
      if (change === 'task') f.scheduler.saveState('demo', { ...f.scheduler.state.demo, activeRunId: 'new-run' });
      if (change === 'run') f.scheduler.store.updateRun(row.id, { turnId: 'new-turn' });
      return { id: row.sessionId, cwd: f.dir, status: { type: change === 'active' ? 'active' : 'idle' }, turns: [{ id: change === 'other-turn' ? 'other' : row.turnId, status: 'completed' }] };
    };
    if (change === 'none') {
      assert.match(await f.scheduler.recover('demo'), /已恢复/);
      assert.equal(f.scheduler.store.runRecord(row.id).state, 'completed');
      assert.equal(f.scheduler.runs.slots.size, 0);
    } else {
      await assert.rejects(f.scheduler.recover('demo'), /变化|未确认/);
      assert.equal(f.scheduler.runs.slots.has(row.id), true);
    }
    assert.deepEqual(f.messenger.cards, []);
  }
});

test('Codex systemError with the exact failed last turn is recoverable through recover and stop', async () => {
  for (const action of ['recover', 'stop']) {
    const agent = fakeAgent(), f = makeScheduler({ agent });
    f.scheduler.tasks.get('demo').agent = 'codex';
    const row = unknownTask(f, { backend: 'codex', sessionId: 'codex-session', turnId: 'failed-turn' });
    agent.read = async () => ({ id: row.sessionId, cwd: f.dir, status: { type: 'systemError' }, turns: [{ id: row.turnId, status: 'failed' }] });
    await f.scheduler[action]('demo');
    assert.equal(f.scheduler.store.runRecord(row.id).state, 'failed');
    assert.equal(f.scheduler.runs.slots.size, 0);
    assert.equal(f.scheduler.state.demo.lastStatus, 'failed');
  }
});

test('runNow 无头执行并推送卡片，状态落盘', async () => {
  const { scheduler, messenger, dir } = makeScheduler();
  await scheduler.runNow('demo');
  assert.equal(messenger.cards.length, 1);
  assert.deepEqual(messenger.cards[0].target, scheduler.store.target('ou_owner'));
  assert.match(messenger.cards[0].content.header.title.content, /demo/);
  assert.match(messenger.cards[0].content.body.elements[0].content, /一切正常/);
  const state = scheduler.store.taskRecords();
  assert.equal(state.demo.lastStatus, 'completed');
  assert.equal(state.demo.lastError, null);
  const status = scheduler.status().find(row => row.id === 'demo');
  assert.equal(status.running, false);
  assert.equal(status.nextRunAt > status.lastRunAt, true);
});

test('执行失败时推送红色失败卡片', async () => {
  const { scheduler, messenger } = makeScheduler({ agent: fakeAgent({ behavior: 'throw' }) });
  await scheduler.runNow('demo');
  assert.equal(messenger.cards.length, 1);
  assert.equal(messenger.cards[0].content.header.template, 'red');
  assert.match(messenger.cards[0].content.body.elements[0].content, /agent 启动失败/);
  assert.equal(scheduler.state.demo.lastStatus, 'unknown');
});

test('同一任务不并发执行；未知任务报错', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { scheduler } = makeScheduler({ agent: fakeAgent({ gate }) });
  const first = scheduler.runNow('demo');
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(scheduler.runNow('demo'), /正在执行/);
  await assert.rejects(scheduler.runNow('missing'), /未知定时任务/);
  release();
  await first;
  assert.equal(scheduler.state.demo.lastStatus, 'completed');
});

test('check 触发到期任务并跳过停用任务', async () => {
  const { scheduler, messenger } = makeScheduler({ now: () => new Date('2025-06-02T08:00:00').getTime() });
  scheduler.saveState('demo', { lastRunAt: '2025-06-01T07:00:00.000Z', nextRunAt: '2025-06-02T00:00:00.000Z' });
  scheduler.tasks.get('demo').enabled = false;
  await scheduler.check();
  await scheduler.idle();
  assert.equal(messenger.cards.length, 0);
  scheduler.tasks.get('demo').enabled = true;
  await scheduler.check();
  await scheduler.idle();
  assert.equal(messenger.cards.length, 1);
  // 未到下次排程不会重复执行。
  await scheduler.check();
  await scheduler.idle();
  assert.equal(messenger.cards.length, 1);
});

test('describe 列出任务信息', () => {
  const { scheduler } = makeScheduler();
  const text = scheduler.describe();
  assert.match(text, /demo · claude · demo · 0 7 \* \* \*/);
  assert.match(text, /尚未运行/);
});

test('close 停止调度并等待在途任务', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { scheduler } = makeScheduler({ agent: fakeAgent({ gate }) });
  const running = scheduler.runNow('demo');
  await new Promise(resolve => setTimeout(resolve, 10));
  const closed = scheduler.close();
  release();
  await running;
  await closed;
  assert.equal(scheduler.stopped, true);
  await assert.rejects(scheduler.runNow('demo'), /已停止/);
});
test('首次等下次排程，暂停持久化，重载失败保留原任务', async () => {
  const { scheduler, dir } = makeScheduler({ now: () => new Date('2026-10-08T08:00:00').getTime() });
  mkdirSync(join(dir, 'tasks'));
  writeFileSync(join(dir, 'tasks/demo.mjs'), "export default {id:'demo',agent:'claude',project:'demo',schedule:'0 7 * * *',prompt:()=> 'x'}");
  await scheduler.load();
  assert.ok(scheduler.nextDue(scheduler.tasks.get('demo')).getTime() > scheduler.now());
  scheduler.pause('demo', true); assert.equal(scheduler.store.taskRecord('demo').paused, true);
  const old = scheduler.tasks;
  writeFileSync(join(dir, 'tasks/bad.mjs'), 'export default {}');
  await assert.rejects(scheduler.load(), /校验失败/); assert.equal(scheduler.tasks, old);
});
test('错过排程默认跳过，配置 once 仅补一次，unknown 不自动重跑', async () => {
  const now = () => new Date('2026-10-08T08:00:00').getTime();
  for (const policy of ['skip', 'once']) {
    const { scheduler, dir, messenger } = makeScheduler({ now });
    mkdirSync(join(dir, 'tasks'));
    writeFileSync(join(dir, 'tasks/demo.mjs'), `export default {id:'demo',agent:'claude',project:'demo',schedule:'0 7 * * *',missedPolicy:'${policy}',prompt:()=> 'x'}`);
    scheduler.saveState('demo', { lastRunAt: new Date('2026-10-07T07:00:00').toISOString() });
    await scheduler.load(); await scheduler.check(); await scheduler.idle();
    assert.equal(messenger.cards.length, policy === 'once' ? 1 : 0);
    await scheduler.check(); await scheduler.idle(); assert.equal(messenger.cards.length, policy === 'once' ? 1 : 0);
    scheduler.saveState('demo', { ...scheduler.state.demo, lastStatus: 'unknown', nextRunAt: new Date(0).toISOString() });
    await scheduler.check(); await scheduler.idle(); assert.equal(messenger.cards.length, policy === 'once' ? 1 : 0);
  }
});
test('准备阶段超时不启动 Agent，晚到启动确认后中断且不误报完成', async () => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const agent = fakeAgent(); let starts = 0;
  agent.create = async cwd => { await delayed; return { id: 'fake:late', cwd }; };
  agent.start = async () => { starts++; return { id: 'late-turn' }; };
  const { scheduler } = makeScheduler({ agent });
  scheduler.tasks.get('demo').timeoutMinutes = 0.0001;
  await scheduler.runNow('demo'); assert.equal(scheduler.state.demo.lastStatus, 'interrupted');
  release(); await new Promise(resolve => setImmediate(resolve)); assert.equal(starts, 0);

  let resolveStart, interrupted = 0;
  const second = fakeAgent();
  second.start = () => new Promise(resolve => { resolveStart = resolve; });
  second.interruptAndWait = async () => { interrupted++; };
  const f = makeScheduler({ agent: second }); f.scheduler.tasks.get('demo').timeoutMinutes = 0.0001;
  await f.scheduler.runNow('demo'); assert.equal(f.scheduler.state.demo.lastStatus, 'unknown');
  resolveStart({ id: 'late' }); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(interrupted, 1); assert.equal(f.scheduler.state.demo.lastStatus, 'interrupted');
});
test('中断失败保留 unknown；任务报告保存完整正文且交付文件', async () => {
  const hanging = fakeAgent({ gate: new Promise(() => {}) });
  hanging.interruptAndWait = async () => { throw new Error('not confirmed'); };
  const f = makeScheduler({ agent: hanging }); f.scheduler.tasks.get('demo').timeoutMinutes = 0.0001;
  await f.scheduler.runNow('demo'); assert.equal(f.scheduler.state.demo.lastStatus, 'unknown');
  assert.match(f.scheduler.state.demo.lastError, /停止未确认/);
  await assert.rejects(f.scheduler.runNow('demo'), /待核实/);
  const agent = fakeAgent();
  const g = makeScheduler({ agent });
  writeFileSync(join(g.dir, 'report.txt'), 'result');
  agent.start = async (sessionId, input) => {
    const token = /"token":"([a-f0-9]{32})"/.exec(input.at(-1).text)[1];
    setImmediate(() => {
      agent.eventHandler({ type: 'message', sessionId, runId: 'export', text: '正文\n```god-file\n' + JSON.stringify({ token, path: 'report.txt' }) + '\n```' });
      agent.eventHandler({ type: 'completed', sessionId, runId: 'export', status: 'completed' });
    });
    return { id: 'export' };
  };
  const files = []; g.messenger.sendFile = async (target, file) => files.push(file);
  await g.scheduler.runNow('demo');
  assert.equal(files[0].bytes.toString(), 'result');
  assert.match(g.scheduler.runs.describe(g.scheduler.state.demo.activeRunId), /正文/);
});

test('已取得 turnId 的启动超时保持 unknown，阻止再次执行', async () => {
  const agent = fakeAgent(); let starts = 0;
  agent.start = async (id, input, accepted) => { starts++; accepted('uncertain'); throw new Error('response timed out'); };
  const { scheduler } = makeScheduler({ agent });
  await scheduler.runNow('demo');
  const row = scheduler.store.runRecord(scheduler.state.demo.activeRunId);
  assert.equal(row.state, 'unknown'); assert.equal(row.turnId, 'uncertain');
  assert.equal(scheduler.runs.slots.has(row.id), true);
  await assert.rejects(scheduler.runNow('demo'), /待核实/); assert.equal(starts, 1);
});
test('永不结束的 prompt 超时后允许再次手动执行，迟到工作不会启动', async () => {
  const { scheduler } = makeScheduler();
  const task = scheduler.tasks.get('demo'); task.timeoutMinutes = 0.0001;
  task.prompt = () => new Promise(() => {});
  await scheduler.runNow('demo');
  assert.equal(scheduler.current.has('demo'), false); assert.equal(scheduler.state.demo.lastStatus, 'interrupted');
  task.prompt = () => 'next'; task.timeoutMinutes = 1;
  await scheduler.runNow('demo'); assert.equal(scheduler.state.demo.lastStatus, 'completed');
});
test('运行中 reload 保留本轮实例，下一轮使用新配置，关闭所有自有后端', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { scheduler, dir } = makeScheduler();
  const models = [], closed = [];
  scheduler.createAgent = async task => {
    models.push(task.piModel ?? 'old');
    const agent = fakeAgent(models.length === 1 ? { gate } : {}); agent.id = 'claude';
    agent.close = async () => { closed.push(task.piModel ?? 'old'); };
    return agent;
  };
  const first = scheduler.runNow('demo'); await new Promise(resolve => setTimeout(resolve, 10));
  mkdirSync(join(dir, 'tasks'));
  writeFileSync(join(dir, 'tasks/demo.mjs'), `export default { id:'demo',agent:'pi',piModel:'new',project:'demo',schedule:'0 7 * * *',prompt:()=> 'next' }`);
  await scheduler.load(); assert.deepEqual(closed, []);
  release(); await first; await scheduler.runNow('demo');
  assert.deepEqual(models, ['old', 'new']); assert.deepEqual(closed, ['old']);
  await scheduler.close(); assert.deepEqual(closed, ['old', 'new']);
});
test('卡片渲染或发送失败仍保存完整正文和附件，补发无需再次执行', async () => {
  for (const renderFailure of [true, false]) {
    const { scheduler, messenger, dir } = makeScheduler();
    const task = scheduler.tasks.get('demo');
    if (renderFailure) task.card = () => { throw new Error('render failed'); };
    else messenger.card = async () => { throw new Error('network failed'); };
    writeFileSync(join(dir, 'report.txt'), 'original');
    const record = scheduler.runs.create({ source: 'task', taskId: task.id, target: 'ou_owner', project: 'demo', backend: 'claude' });
    scheduler.runs.finish(record.id, 'completed');
    const files = []; messenger.sendFile = async (target, file) => { files.push(file.bytes.toString()); };
    await scheduler.deliver(task, new Date(), { status: 'completed', token: 'a'.repeat(32), text: '完整正文\n```god-file\n' + JSON.stringify({ token: 'a'.repeat(32), path: 'report.txt' }) + '\n```' }, record);
    assert.deepEqual(files, ['original']); assert.match(scheduler.runs.describe(record.id), /完整正文/);
    assert.equal(scheduler.store.deliveries(record.id).length, 2);
    writeFileSync(join(dir, 'report.txt'), 'changed'); messenger.card = async () => {};
    await scheduler.runs.resend(record.id); assert.deepEqual(files, ['original', 'original']);
    if (renderFailure) assert.ok(messenger.sent.includes('完整正文'));
  }
});

test('旧调度 JSON 仅导入一次，结果过期也清除任务错误正文', () => {
  const { scheduler, config, dir } = makeScheduler();
  // Recreate only the new migration tables, simulating a pre-upgrade state directory.
  scheduler.store.db.exec('DELETE FROM task_records');
  writeFileSync(join(dir, 'scheduled-tasks.json'), JSON.stringify({ demo: { lastRunAt: '2026-01-01T00:00:00Z', lastStatus: 'failed', lastError: 'old error' } }));
  const options = { config, store: scheduler.store, messenger: {}, log() {} };
  const first = new Scheduler(options); assert.equal(first.state.demo.lastError, 'old error');
  writeFileSync(join(dir, 'scheduled-tasks.json'), '{broken');
  const second = new Scheduler(options); assert.equal(second.state.demo.lastError, 'old error');
  const row = second.runs.create({ source: 'task', taskId: 'demo' });
  second.store.updateRun(row.id, { endedAt: 1, expiresAt: 1 });
  second.saveState('demo', { activeRunId: row.id, lastError: 'private error', lastPreview: 'private text' });
  second.tasks.set('demo', scheduler.tasks.get('demo'));
  assert.doesNotMatch(second.describe(), /private error|private text/);
  assert.equal(second.state.demo.lastError, null); assert.equal(second.state.demo.lastPreview, null);
});

test('恢复时任务摘要跟随持久运行终态，不残留取消前的 starting', () => {
  const { scheduler, config } = makeScheduler();
  const row = scheduler.runs.create({ source: 'task', taskId: 'demo' });
  scheduler.saveState('demo', { activeRunId: row.id, lastStatus: 'starting' });
  scheduler.runs.finish(row.id, 'cancelled');
  const restored = new Scheduler({ config, store: scheduler.store, messenger: {}, log() {} });
  assert.equal(restored.state.demo.lastStatus, 'cancelled');
});

test('validateTask 校验 piModelFallbacks', () => {
  const config = { projects: { demo: '/tmp/demo' } };
  const base = { id: 'demo', agent: 'pi', project: 'demo', schedule: '0 7 * * *', prompt: async () => 'x' };
  assert.deepEqual(validateTask({ ...base, piModelFallbacks: ['magpie/https-tokenhub-icu/deepseek-4.1-flash'] }, config).piModelFallbacks,
    ['magpie/https-tokenhub-icu/deepseek-4.1-flash']);
  assert.deepEqual(validateTask({ ...base, piModelFallbacks: ['a/b/c', ' a/b/c '] }, config).piModelFallbacks, ['a/b/c']);
  assert.throws(() => validateTask({ ...base, agent: 'claude', piModelFallbacks: ['a/b'] }, config), /仅用于 pi/);
  assert.throws(() => validateTask({ ...base, piModelFallbacks: [] }, config), /piModelFallbacks/);
  assert.throws(() => validateTask({ ...base, piModelFallbacks: ['broken'] }, config), /piModelFallbacks/);
  assert.throws(() => validateTask({ ...base, piModelFallbacks: ['a/b', 'c/d', 'e/f', 'g/h'] }, config), /piModelFallbacks/);
});

test('pi 任务在未产生工具调用时按 piModelFallbacks 回退并记录最终模型', async () => {
  const starts = [];
  const agent = fakeAgent();
  agent.start = async (sessionId, input, accepted, model) => {
    starts.push(model);
    const turn = { id: randomUUID(), status: 'inProgress', items: [] };
    const first = starts.length === 1;
    setTimeout(() => {
      if (first) agent.eventHandler({ type: 'completed', sessionId, runId: turn.id, status: 'failed', error: { message: '403 blocked' } });
      else {
        agent.eventHandler({ type: 'message', sessionId, runId: turn.id, text: '回退后的报告' });
        agent.eventHandler({ type: 'completed', sessionId, runId: turn.id, status: 'completed' });
      }
    }, 5);
    return turn;
  };
  const f = makeScheduler({ agent });
  Object.assign(f.scheduler.tasks.get('demo'), { agent: 'pi', piModelFallbacks: ['magpie/https-tokenhub-icu/deepseek-4.1-flash'] });
  await f.scheduler.runNow('demo');
  assert.deepEqual(starts, [undefined, 'magpie/https-tokenhub-icu/deepseek-4.1-flash']);
  const row = f.scheduler.store.runRecord(f.scheduler.state.demo.activeRunId);
  assert.equal(row.state, 'completed');
  assert.equal(row.modelFallback.to, 'magpie/https-tokenhub-icu/deepseek-4.1-flash');
  assert.match(f.messenger.cards.at(-1).content.body.elements.at(-1).content, /已回退/);
});

test('pi 任务在准备阶段失败时也能回退，且使用显式 primary 模型', async () => {
  const starts = [];
  const agent = fakeAgent();
  agent.start = async (sessionId, input, accepted, model) => {
    starts.push(model);
    if (starts.length === 1) throw Object.assign(new Error('pi 启动权限校验超时'), { status: 'failed', submitted: false, failureCode: 'preparation_failed' });
    const turn = { id: randomUUID(), status: 'inProgress', items: [] };
    setTimeout(() => {
      agent.eventHandler({ type: 'message', sessionId, runId: turn.id, text: '报告' });
      agent.eventHandler({ type: 'completed', sessionId, runId: turn.id, status: 'completed' });
    }, 5);
    return turn;
  };
  const f = makeScheduler({ agent });
  const task = f.scheduler.tasks.get('demo');
  Object.assign(task, { agent: 'pi', piProvider: '黑白', piModel: 'z-ai/glm-5.3', piModelFallbacks: ['magpie/https-tokenhub-icu/deepseek-4.1-flash'] });
  await f.scheduler.runNow('demo');
  assert.deepEqual(starts, ['黑白/z-ai/glm-5.3', 'magpie/https-tokenhub-icu/deepseek-4.1-flash']);
  assert.equal(f.scheduler.store.runRecord(f.scheduler.state.demo.activeRunId).state, 'completed');
});

test('pi task models end with the current default, inherit partial overrides and avoid duplicate attempts', () => {
  const { scheduler, config } = makeScheduler();
  const task = { agent: 'pi', piProvider: 'custom', piModel: 'removed', piModelFallbacks: ['other/backup'] };
  const defaults = { provider: 'default', model: 'current' };
  assert.deepEqual(scheduler.modelCandidates(task, defaults), ['custom/removed', 'other/backup', 'default/current']);
  assert.deepEqual(scheduler.modelCandidates({ ...task, piModelFallbacks: ['default/current'] }, defaults), ['custom/removed', 'default/current']);
  assert.deepEqual(scheduler.modelCandidates({ agent: 'pi', piModel: 'alternate' }, defaults), ['default/alternate', 'default/current']);
  assert.deepEqual(scheduler.modelCandidates({ agent: 'pi' }, defaults), ['default/current']);
  assert.deepEqual(scheduler.modelCandidates({ agent: 'pi', piProvider: 'default', piModel: 'current' }, defaults), ['default/current']);
  assert.deepEqual(scheduler.modelCandidates(task), ['custom/removed', 'other/backup', undefined]);
  Object.assign(config, { piProvider: 'gateway', piModel: 'default' });
  assert.deepEqual(scheduler.modelCandidates(task), ['custom/removed', 'other/backup', 'gateway/default']);
  assert.deepEqual(scheduler.modelCandidates({ agent: 'claude' }, defaults), [undefined]);
  scheduler.store.close();
});

test('pi missing primary automatically falls back to the effective default and boots each candidate independently', async () => {
  const starts = [], creates = [], inputs = [], agent = fakeAgent();
  agent.modelDefaults = () => ({ provider: 'default', model: 'current' });
  const create = agent.create;
  agent.create = async (cwd, mode, options) => { creates.push({ mode, ...options }); return create(cwd); };
  agent.start = async (id, input, accepted, model) => {
    starts.push(model); inputs.push(JSON.stringify(input));
    if (starts.length === 1) throw Object.assign(new Error('model removed'), { status: 'failed', submitted: false, failureCode: 'preparation_failed' });
    const turn = { id: randomUUID() };
    setTimeout(() => agent.eventHandler({ type: 'completed', sessionId: id, runId: turn.id, status: 'completed' }), 1);
    return turn;
  };
  const f = makeScheduler({ agent });
  Object.assign(f.scheduler.tasks.get('demo'), { agent: 'pi', piProvider: 'custom', piModel: 'removed' });
  await f.scheduler.runNow('demo');
  assert.deepEqual(starts, ['custom/removed', 'default/current']);
  assert.deepEqual(creates, [{ mode: 'write', model: 'custom/removed' }, { mode: 'write', model: 'default/current' }]);
  assert.equal(inputs[0], inputs[1]);
  const row = f.scheduler.store.runRecord(f.scheduler.state.demo.activeRunId);
  assert.equal(row.state, 'completed'); assert.equal(row.model, 'default/current');
  assert.equal(row.modelAttempts[0].model, 'custom/removed'); assert.equal(row.modelAttempts[0].turnId, null);
  assert.equal(row.modelFallback.to, 'default/current');
  await f.scheduler.close(); f.scheduler.store.close();
});

test('automatic default fallback never replays tools, unknown work, timeout or an unconfirmed failed start', async () => {
  for (const failure of ['tool', 'unknown', 'timeout', 'unconfirmed']) {
    let starts = 0;
    const agent = fakeAgent(); agent.modelDefaults = () => ({ provider: 'default', model: 'current' });
    agent.start = async id => {
      starts++;
      if (failure === 'unconfirmed') throw Object.assign(new Error('start failed without unsent proof'), { status: 'failed' });
      const turn = { id: randomUUID() };
      setTimeout(() => {
        if (failure === 'tool') agent.eventHandler({ type: 'progress', sessionId: id, runId: turn.id, text: 'pi 正在执行：bash' });
        agent.eventHandler({ type: 'completed', sessionId: id, runId: turn.id, status: failure === 'unknown' ? 'unknown' : 'failed',
          error: { message: failure, ...(failure === 'timeout' ? { code: 'provider_timeout' } : {}) } });
      }, 1);
      return turn;
    };
    const f = makeScheduler({ agent });
    Object.assign(f.scheduler.tasks.get('demo'), { agent: 'pi', piProvider: 'custom', piModel: 'primary' });
    await f.scheduler.runNow('demo');
    assert.equal(starts, 1, failure);
    await f.scheduler.close(); f.scheduler.store.close();
  }
});

test('pi task adapter keeps gateway defaults separate from per-attempt task overrides', async () => {
  const f = makeScheduler();
  Object.assign(f.config, { piProvider: 'gateway', piModel: 'current' });
  const agent = await f.scheduler.defaultCreateAgent({ agent: 'pi', piProvider: 'custom', piModel: 'removed' });
  assert.equal(agent.config.piProvider, 'gateway'); assert.equal(agent.config.piModel, 'current');
  await agent.close(); f.scheduler.store.close();
});

test('pi 任务已产生工具调用后失败不回退', async () => {
  const starts = [];
  const agent = fakeAgent();
  agent.start = async (sessionId, input, accepted, model) => {
    starts.push(model);
    const turn = { id: randomUUID(), status: 'inProgress', items: [] };
    setTimeout(() => {
      agent.eventHandler({ type: 'progress', sessionId, runId: turn.id, text: 'pi 正在执行：mcp__yayarun__runyay_push_training_plan' });
      agent.eventHandler({ type: 'completed', sessionId, runId: turn.id, status: 'failed', error: { message: '模型中断' } });
    }, 5);
    return turn;
  };
  const f = makeScheduler({ agent });
  Object.assign(f.scheduler.tasks.get('demo'), { agent: 'pi', piModelFallbacks: ['magpie/https-tokenhub-icu/deepseek-4.1-flash'] });
  await f.scheduler.runNow('demo');
  assert.equal(starts.length, 1);
  const row = f.scheduler.store.runRecord(f.scheduler.state.demo.activeRunId);
  assert.equal(row.state, 'failed');
  assert.match(f.messenger.cards.at(-1).content.body.elements[0].content, /已尝试模型/);
});

test('fallback errors redact known secrets and credential URLs even when the next model succeeds',async()=>{
 const agent=fakeAgent(),logs=[];let starts=0;
 agent.start=async id=>{if(++starts===1)throw Object.assign(new Error('app-secret-value bearer-value https://user:pass@example.com/?token=query-secret'),{status:'failed',submitted:false});const turn={id:randomUUID()};setTimeout(()=>agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:'completed'}),1);return turn;};
 const f=makeScheduler({agent});f.config.appSecret='app-secret-value';f.scheduler.log=x=>logs.push(x);Object.assign(f.scheduler.tasks.get('demo'),{agent:'pi',piModelFallbacks:['next/model'],mcpServers:{m:{headers:{Authorization:'bearer-value'}}}});
 await f.scheduler.runNow('demo');assert.equal(starts,2);assert.equal(f.scheduler.state.demo.lastStatus,'completed');assert.equal(logs.some(x=>x.includes('改用')),true);for(const secret of ['app-secret-value','bearer-value','user:pass','query-secret'])assert.equal(logs.join('\n').includes(secret),false);
});

test('fallback generates the trusted prompt once and reuses identical input',async()=>{
 const agent=fakeAgent();let prompts=0;const inputs=[];
 agent.start=async(id,input)=>{inputs.push(JSON.stringify(input));const turn={id:randomUUID()};setTimeout(()=>agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:inputs.length===1?'failed':'completed'}),1);return turn;};
 const f=makeScheduler({agent});Object.assign(f.scheduler.tasks.get('demo'),{agent:'pi',piModelFallbacks:['next/model'],prompt:async()=>`side-effect ${++prompts}`});await f.scheduler.runNow('demo');assert.equal(prompts,1);assert.equal(inputs.length,2);assert.equal(inputs[0],inputs[1]);
});

test('provider timeout completion is terminal and never selects a fallback',async()=>{
 const agent=fakeAgent();let starts=0;
 agent.start=async id=>{starts++;const turn={id:randomUUID()};setTimeout(()=>agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:'failed',error:{message:'pi 模型接口响应超时；未自动重试。',code:'provider_timeout'}}),1);return turn;};
 const f=makeScheduler({agent});Object.assign(f.scheduler.tasks.get('demo'),{agent:'pi',piModelFallbacks:['next/model']});await f.scheduler.runNow('demo');assert.equal(starts,1);assert.equal(f.scheduler.state.demo.lastStatus,'failed');
});

test('an unknown completion remains unknown and never selects a fallback',async()=>{
 const agent=fakeAgent();let starts=0;agent.start=async id=>{starts++;const turn={id:randomUUID()};setTimeout(()=>agent.eventHandler({type:'completed',sessionId:id,runId:turn.id,status:'unknown',error:{message:'unconfirmed input'}}),1);return turn;};
 const f=makeScheduler({agent});Object.assign(f.scheduler.tasks.get('demo'),{agent:'pi',piModelFallbacks:['next/model']});await f.scheduler.runNow('demo');assert.equal(starts,1);assert.equal(f.scheduler.state.demo.lastStatus,'unknown');
});

test('a failing trusted prompt is not rerun and does not create fallback sessions',async()=>{
 const agent=fakeAgent();let creates=0,prompts=0,starts=0;const create=agent.create;agent.create=async cwd=>{creates++;return create(cwd);};agent.start=async()=>{starts++;throw new Error('must not start');};
 const f=makeScheduler({agent});Object.assign(f.scheduler.tasks.get('demo'),{agent:'pi',piModelFallbacks:['next/model'],prompt:async()=>{prompts++;throw new Error('prompt failed');}});await f.scheduler.runNow('demo');assert.equal(prompts,1);assert.equal(creates,1);assert.equal(starts,0);assert.equal(f.scheduler.state.demo.lastStatus,'failed');
});

test('fallback preparation stores no foreign turn and survives a real Store restart without replay',async()=>{
 const agent=fakeAgent();let f,starts=0,secondReady,finishSecond;const ready=new Promise(r=>secondReady=r),blocked=new Promise(r=>finishSecond=r);const ids=[],firstTurn=randomUUID();
 agent.create=async cwd=>{const id=randomUUID();ids.push(id);f.scheduler.store.savePi({id,cwd,mode:'write'});return{id:`pi:${id}`,cwd};};
 agent.start=async(id,input,accepted)=>{if(++starts===1){accepted(firstTurn);f.scheduler.store.savePi({id:ids[0],run_id:firstTurn,run_status:'failed',state:'idle'});setTimeout(()=>agent.eventHandler({type:'completed',sessionId:id,runId:firstTurn,status:'failed'}),1);return{id:firstTurn};}secondReady();await blocked;throw Object.assign(new Error('known unsent preparation failure'),{status:'failed',submitted:false,failureCode:'preparation_failed'});};
 f=makeScheduler({agent});Object.assign(f.scheduler.tasks.get('demo'),{agent:'pi',piModelFallbacks:['next/model']});const pending=f.scheduler.runNow('demo');await ready;
 const row=f.scheduler.store.runRecord(f.scheduler.state.demo.activeRunId),copy=mkdtempSync(join(tmpdir(),'god-fallback-restart-'));copyFileSync(join(f.dir,'gateway.sqlite'),join(copy,'gateway.sqlite'));
 try{assert.equal(row.sessionId,`pi:${ids[1]}`);assert.equal(row.turnId,null);assert.equal(row.modelAttempts[0].sessionId,`pi:${ids[0]}`);assert.equal(row.modelAttempts[0].turnId,firstTurn);assert.equal(row.modelAttempts[0].status,'failed');
  mkdirSync(join(copy,'tasks'));writeFileSync(join(copy,'tasks/demo.mjs'),"export default {id:'demo',agent:'pi',project:'demo',schedule:'0 7 * * *',prompt:()=> 'must not replay'}");
  const config={...f.config,stateDir:copy},store=new Store(copy,config),restored=new Scheduler({config,store,messenger:{},tasksDir:join(copy,'tasks'),log(){},createAgent:()=>{throw new Error('must not create a model worker');}});restored.runs.recover();await restored.load();assert.equal(restored.state.demo.lastStatus,'failed');assert.equal(store.runRecord(row.id).failureCode,'preparation_failed');store.close();
 }finally{finishSecond();await pending;}
});

test('renderPromptTemplate 仅做安全字面替换，支持 now 与 lastRunAt', () => {
  const now = new Date('2026-05-01T08:30:00');
  const lastRunAt = new Date('2026-04-30T08:30:00');
  assert.equal(
    renderPromptTemplate('现在 {{now}}，上次 {{lastRunAt}}，原样 ${process.exit(1)} {{other}}', { now, lastRunAt }),
    `现在 ${now.toLocaleString('zh-CN')}，上次 ${lastRunAt.toLocaleString('zh-CN')}，原样 \${process.exit(1)} {{other}}`,
  );
  assert.equal(renderPromptTemplate('上次：{{lastRunAt}}', { now, lastRunAt: null }), '上次：尚未运行');
});

test('upcomingCronDates 计算即将运行时间并处理边界情况', () => {
  const after = new Date('2026-06-01T06:00:00');
  const five = upcomingCronDates('0 7 * * *', undefined, after);
  assert.equal(five.length, 5);
  assert.equal(new Date(five[0]).getHours(), 7);
  assert.ok(five.every((iso, i) => i === 0 || Date.parse(iso) > Date.parse(five[i - 1])));

  assert.equal(upcomingCronDates('*/10 * * * *', 0, after).length, 1);
  assert.equal(upcomingCronDates('*/10 * * * *', 99, after).length, 10);
  assert.deepEqual(upcomingCronDates('0 0 30 2 *', 5, after), []);
  assert.throws(() => upcomingCronDates('bad cron', 5, after), /5 个字段/);
  assert.throws(() => upcomingCronDates('0 7 * * *', 5, new Date('invalid')), /无效的时间基准/);
});

test('validateTask 支持字符串 prompt 模板与 name/description 校验', () => {
  const config = { projects: { demo: '/tmp/demo' } };
  const base = { id: 'str-task', agent: 'codex', project: 'demo', schedule: '0 7 * * *', prompt: '日报 {{now}} / {{lastRunAt}}' };
  const task = validateTask({ ...base, name: '  每日巡检  ', description: '   ' }, config);
  assert.equal(task.name, '每日巡检');
  assert.equal(task.description, null);
  assert.equal(task.promptTemplate, '日报 {{now}} / {{lastRunAt}}');
  assert.equal(typeof task.prompt, 'function');
  const now = new Date('2026-06-01T07:00:00');
  assert.equal(task.prompt({ now, lastRunAt: null }), `日报 ${now.toLocaleString('zh-CN')} / 尚未运行`);

  const fnTask = validateTask({ ...base, prompt: () => 'fn' }, config);
  assert.equal(fnTask.promptTemplate, null);

  assert.throws(() => validateTask({ ...base, prompt: '   ' }, config), /prompt/);
  assert.throws(() => validateTask({ ...base, prompt: 'x'.repeat(20001) }, config), /prompt/);
  assert.throws(() => validateTask({ ...base, name: 123 }, config), /name/);
  assert.throws(() => validateTask({ ...base, name: 'x'.repeat(121) }, config), /name/);
  assert.throws(() => validateTask({ ...base, description: 123 }, config), /description/);
  assert.throws(() => validateTask({ ...base, description: 'x'.repeat(501) }, config), /description/);
});

test('Scheduler 加载 *.json 任务、扩展 status 字段、禁用 card 并拒绝与 .mjs 重名', async () => {
  const { scheduler, messenger, dir } = makeScheduler();
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'tasks/json-task.json'), JSON.stringify({
    id: 'json-task',
    name: '早报任务',
    description: '每天 7 点汇总',
    agent: 'pi',
    project: 'demo',
    schedule: '0 7 * * *',
    enabled: false,
    timeoutMinutes: 15,
    missedPolicy: 'once',
    piProvider: 'openai',
    piModel: 'gpt-5',
    piModelFallbacks: ['openai/gpt-4o'],
    mcpServers: { srv: { type: 'http', url: 'https://example.com', headers: { Authorization: 'secret-token' } } },
    tools: ['mcp__srv'],
    requireMcpResult: true,
    prompt: '汇报时间 {{now}}，上次 {{lastRunAt}}',
  }));
  writeFileSync(join(dir, 'tasks/script-task.mjs'), `export default { id: "script-task", agent: "claude", project: "demo", schedule: "0 8 * * *", card: () => ({}), prompt: () => "hi" };`);

  assert.equal(await scheduler.load(), 2);
  scheduler.pause('script-task', true);
  const statuses = scheduler.status();
  const jsonStatus = statuses.find(s => s.id === 'json-task');
  const scriptStatus = statuses.find(s => s.id === 'script-task');

  assert.equal(jsonStatus.name, '早报任务');
  assert.equal(jsonStatus.description, '每天 7 点汇总');
  assert.equal(jsonStatus.definitionEnabled, false);
  assert.equal(jsonStatus.enabled, false);
  assert.equal(jsonStatus.paused, false);
  assert.equal(jsonStatus.timeoutMinutes, 15);
  assert.equal(jsonStatus.missedPolicy, 'once');
  assert.equal(jsonStatus.piProvider, 'openai');
  assert.equal(jsonStatus.piModel, 'gpt-5');
  assert.deepEqual(jsonStatus.piModelFallbacks, ['openai/gpt-4o']);
  assert.deepEqual(jsonStatus.mcpServers, ['srv']);
  assert.deepEqual(jsonStatus.tools, ['mcp__srv']);
  assert.equal(jsonStatus.requireMcpResult, true);
  assert.equal(jsonStatus.hasCustomCard, false);
  assert.equal(jsonStatus.sourceKind, 'json');
  assert.equal(jsonStatus.sourceFile, 'json-task.json');
  assert.equal(jsonStatus.editable, true);
  assert.equal(jsonStatus.prompt, '汇报时间 {{now}}，上次 {{lastRunAt}}');
  assert.equal(JSON.stringify(jsonStatus).includes('secret-token'), false);

  assert.equal(scriptStatus.hasCustomCard, true);
  assert.equal(scriptStatus.sourceKind, 'script');
  assert.equal(scriptStatus.sourceFile, 'script-task.mjs');
  assert.equal(scriptStatus.editable, false);
  assert.equal(scriptStatus.prompt, null);
  assert.equal(scriptStatus.definitionEnabled, true);
  assert.equal(scriptStatus.paused, true);
  assert.equal(scriptStatus.enabled, false);

  // deliver() uses task.name as default card title when present
  const jsonTask = scheduler.tasks.get('json-task');
  const record = scheduler.runs.create({ source: 'task', taskId: 'json-task', target: 'ou_owner', project: 'demo', backend: 'pi' });
  await scheduler.deliver(jsonTask, new Date('2026-06-01T07:00:00Z'), { status: 'completed', token: 'a'.repeat(32), text: 'ok' }, record);
  assert.equal(messenger.cards.at(-1).content.header.title.content, '早报任务 · 2026-06-01');

  // Reject card inside .json
  writeFileSync(join(dir, 'tasks/bad-card.json'), JSON.stringify({ id: 'bad-card', agent: 'codex', project: 'demo', schedule: '0 7 * * *', prompt: 'ok', card: null }));
  await assert.rejects(scheduler.load(), /bad-card\.json 校验失败/);
  writeFileSync(join(dir, 'tasks/_ignored.json'), '{}');
  writeFileSync(join(dir, 'tasks/bad-card.json'), JSON.stringify({ id: 'bad-card', agent: 'codex', project: 'demo', schedule: '0 7 * * *', prompt: 'ok' }));

  // Reject duplicate ID across .json and .mjs
  writeFileSync(join(dir, 'tasks/dup.json'), JSON.stringify({ id: 'script-task', agent: 'codex', project: 'demo', schedule: '0 7 * * *', prompt: 'dup' }));
  await assert.rejects(scheduler.load(), /校验失败/);
});
