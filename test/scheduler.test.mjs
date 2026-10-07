import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseCron, nextCronDate, markdownCard, validateTask, Scheduler } from '../src/scheduler.mjs';
import { toolMatches } from '../src/agents/claude.ts';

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

test('markdownCard 分片与截断', () => {
  const card = markdownCard({ title: '报告', body: '短内容' });
  assert.equal(card.header.template, 'blue');
  assert.deepEqual(card.elements[0], { tag: 'markdown', content: '短内容' });
  const empty = markdownCard({ title: 'x', body: '' });
  assert.equal(empty.elements[0].content, '（无输出）');
  const long = markdownCard({ title: 'x', body: '字'.repeat(900 * 11) });
  assert.equal(long.elements.length, 11);
  assert.match(long.elements.at(-1).content, /已截断/);
  assert.ok(JSON.stringify(markdownCard({ title: 'x', body: '好'.repeat(9000) })).length <= 30000);
  assert.ok(Buffer.byteLength(JSON.stringify(markdownCard({ title: 'x', body: '好'.repeat(9000) })), 'utf8') <= 30000);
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
    config, messenger, tasksDir: join(dir, 'tasks'), statePath: join(dir, 'scheduled-tasks.json'),
    log: () => {}, now, createAgent: async () => agent ?? fakeAgent(),
  });
  const definition = { id: 'demo', agent: 'claude', project: 'demo', schedule: '0 7 * * *', prompt: async () => '请分析跑步数据。' };
  scheduler.tasks.set('demo', validateTask(definition, config));
  return { scheduler, messenger, dir, config };
}

test('runNow 无头执行并推送卡片，状态落盘', async () => {
  const { scheduler, messenger, dir } = makeScheduler();
  await scheduler.runNow('demo');
  assert.equal(messenger.cards.length, 1);
  assert.equal(messenger.cards[0].target, 'ou_owner');
  assert.match(messenger.cards[0].content.header.title.content, /demo/);
  assert.match(messenger.cards[0].content.elements[0].content, /一切正常/);
  const state = JSON.parse(readFileSync(join(dir, 'scheduled-tasks.json'), 'utf8'));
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
  assert.match(messenger.cards[0].content.elements[0].content, /agent 启动失败/);
  assert.equal(scheduler.state.demo.lastStatus, 'failed');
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
  scheduler.state.demo = { lastRunAt: '2025-06-01T07:00:00.000Z' };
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
