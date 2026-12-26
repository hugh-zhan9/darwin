import {sameProjectDirectory} from './config.mjs';
import { sameTarget } from './target.mjs';
// Scheduled tasks: cron-driven headless agent runs with Feishu card delivery.
// Users implement task definitions as *.mjs modules in the tasks directory;
// see examples/tasks/yayarun-daily.mjs for an opt-in example.
import { existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { validatePiMcp } from './agents/pi-mcp.mjs';
import { AGENT_IDS } from './agents/registry.mjs';
import { Runs } from './runs.mjs';
import { safeError, logEvent } from './diagnostics.mjs';
import { markdownCard } from './feishu/cards.mjs';
export { markdownCard } from './feishu/cards.mjs';
import { extractFiles, fileInstructions, filePath, snapshotFile, MAX_FILES } from './artifacts.mjs';

const CRON_FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const TASK_ID = /^[\w-]{1,64}$/;
const TASK_AGENTS = AGENT_IDS;
const messageOf = error => String(error?.message ?? error ?? '未知错误');
const FAILURE_LABELS = { preparation_failed: '准备阶段失败，未提交模型任务', execution_unconfirmed: '执行结果未确认', execution_failed: '执行失败', execution_interrupted: '执行已中断' };

function parseCronField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isSafeInteger(step) || step < 1) throw new Error('无效 cron 步长。');
    let low, high;
    if (range === '*') { low = min; high = max; }
    else {
      const match = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(range);
      if (!match) throw new Error(`无效 cron 字段值：${JSON.stringify(part)}`);
      low = Number(match[1]);
      high = match[2] === undefined ? low : Number(match[2]);
      if (low < min || high > max || low > high) throw new Error(`cron 字段值超出范围：${JSON.stringify(part)}`);
    }
    for (let value = low; value <= high; value += step) values.add(value === 7 && max === 7 ? 0 : value);
  }
  if (!values.size) throw new Error('空的 cron 字段。');
  return values;
}

/** Parse a 5-field cron expression (minute hour day-of-month month day-of-week, local time). */
export function parseCron(expression) {
  if (typeof expression !== 'string') throw new Error('cron 表达式必须是字符串。');
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`无效 cron 表达式 ${JSON.stringify(expression)}：需要 5 个字段（分 时 日 月 周）。`);
  const parsed = fields.map((field, index) => parseCronField(field, ...CRON_FIELD_RANGES[index]));
  return {
    minutes: parsed[0], hours: parsed[1], days: parsed[2], months: parsed[3], weekdays: parsed[4],
    domRestricted: fields[2] !== '*', dowRestricted: fields[4] !== '*',
  };
}

/** Next local time strictly after `after` matching the parsed cron; null if none within 4 years. */
export function nextCronDate(parsed, after) {
  const cursor = new Date(after);
  if (Number.isNaN(cursor.getTime())) throw new Error('无效的时间基准。');
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  for (let guard = 0; guard < 1461; guard++) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setDate(1);
      cursor.setMonth(cursor.getMonth() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = parsed.days.has(cursor.getDate());
    const dowMatch = parsed.weekdays.has(cursor.getDay());
    const dayOk = parsed.domRestricted && parsed.dowRestricted ? domMatch || dowMatch : domMatch && dowMatch;
    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    for (let hour = cursor.getHours(); hour <= 23; hour++) {
      if (!parsed.hours.has(hour)) continue;
      for (let minute = hour === cursor.getHours() ? cursor.getMinutes() : 0; minute <= 59; minute++) {
        if (!parsed.minutes.has(minute)) continue;
        cursor.setHours(hour, minute, 0, 0);
        return new Date(cursor);
      }
    }
    cursor.setDate(cursor.getDate() + 1);
    cursor.setHours(0, 0, 0, 0);
  }
  return null;
}

/** Safely substitute literal {{now}} and {{lastRunAt}} placeholders in a prompt template. */
export function renderPromptTemplate(template, { now, lastRunAt } = {}) {
  const nowText = (now instanceof Date ? now : new Date()).toLocaleString('zh-CN');
  const lastText = lastRunAt instanceof Date ? lastRunAt.toLocaleString('zh-CN') : '尚未运行';
  return String(template).replaceAll('{{now}}', nowText).replaceAll('{{lastRunAt}}', lastText);
}

/** Collect up to count (clamped 1-10) upcoming ISO run timestamps for a cron expression. */
export function upcomingCronDates(expression, count = 5, after = new Date()) {
  const parsed = parseCron(expression);
  const limit = count == null ? 5 : Number.isFinite(Number(count)) ? Math.min(10, Math.max(1, Math.trunc(Number(count)))) : 5;
  const results = [];
  let cursor = after;
  for (let i = 0; i < limit; i++) {
    const next = nextCronDate(parsed, cursor);
    if (!next) break;
    results.push(next.toISOString());
    cursor = next;
  }
  return results;
}

/** Validate and normalize a user task definition against the gateway config. */
export function validateTask(definition, config) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new Error('任务定义必须是对象。');
  const task = { ...definition };
  if (!TASK_ID.test(task.id ?? '')) throw new Error(`任务 id 无效：${JSON.stringify(task.id)}；仅限字母、数字、下划线、横线，长度 1-64。`);
  if (typeof task.schedule !== 'string') throw new Error(`任务 ${task.id} 缺少 schedule（5 字段 cron 表达式）。`);
  task.cron = parseCron(task.schedule);
  if (!TASK_AGENTS.includes(task.agent)) throw new Error(`任务 ${task.id} 的 agent 必须是 ${TASK_AGENTS.join(' / ')} 之一。`);
  if (!Object.hasOwn(config.projects, task.project ?? '')) throw new Error(`任务 ${task.id} 的项目 ${JSON.stringify(task.project)} 未在 config.json projects 中配置。`);
  if (task.name !== undefined && task.name !== null) {
    if (typeof task.name !== 'string' || task.name.trim().length > 120) throw new Error(`任务 ${task.id} 的 name 须为不超过 120 字符的字符串。`);
    task.name = task.name.trim() || null;
  } else {
    task.name = null;
  }
  if (task.description !== undefined && task.description !== null) {
    if (typeof task.description !== 'string' || task.description.trim().length > 500) throw new Error(`任务 ${task.id} 的 description 须为不超过 500 字符的字符串。`);
    task.description = task.description.trim() || null;
  } else {
    task.description = null;
  }
  if (typeof task.prompt === 'string') {
    if (!task.prompt.trim() || task.prompt.length > 20000) throw new Error(`任务 ${task.id} 的 prompt 须为 1-20000 字符的非空字符串。`);
    const template = task.prompt;
    task.promptTemplate = template;
    task.prompt = context => renderPromptTemplate(template, context);
  } else if (typeof task.prompt === 'function') {
    task.promptTemplate = null;
  } else {
    throw new Error(`任务 ${task.id} 必须实现 prompt(context) 函数或非空字符串模板。`);
  }
  if (task.card !== undefined && typeof task.card !== 'function') throw new Error(`任务 ${task.id} 的 card 必须是函数。`);
  if (task.enabled !== undefined && typeof task.enabled !== 'boolean') throw new Error(`任务 ${task.id} 的 enabled 必须是布尔值。`);
  task.enabled ??= true;
  task.missedPolicy ??= config.taskMissedPolicy ?? 'skip';
  if (!['skip', 'once'].includes(task.missedPolicy)) throw new Error('missedPolicy 必须为 skip 或 once。');
  task.timeoutMinutes = task.timeoutMinutes === undefined ? 30 : task.timeoutMinutes;
  if (!Number.isSafeInteger(task.timeoutMinutes) || task.timeoutMinutes < 1 || task.timeoutMinutes > 360) throw new Error(`任务 ${task.id} 的 timeoutMinutes 必须是 1-360 的整数分钟。`);
  if (task.mcpServers !== undefined && (typeof task.mcpServers !== 'object' || task.mcpServers === null || Array.isArray(task.mcpServers)
    || Object.values(task.mcpServers).some(value => !value || typeof value !== 'object' || Array.isArray(value)))) throw new Error(`任务 ${task.id} 的 mcpServers 必须是服务器名到配置对象的映射（Claude / pi 任务使用）。`);
  if (task.tools !== undefined && (!Array.isArray(task.tools) || task.tools.some(name => typeof name !== 'string' || !name))) throw new Error(`任务 ${task.id} 的 tools 必须是非空字符串数组（Claude / pi 任务使用）。`);
  if (task.agent === 'pi') validatePiMcp(task.mcpServers, task.tools);
  for (const key of ['piProvider', 'piModel']) if (task[key] !== undefined && (typeof task[key] !== 'string' || !task[key].trim())) throw new Error(`任务 ${task.id} 的 ${key} 必须是非空字符串。`);
  if (task.piModelFallbacks !== undefined) {
    const names = task.piModelFallbacks;
    if (task.agent !== 'pi') throw new Error(`任务 ${task.id} 的 piModelFallbacks 仅用于 pi 任务。`);
    if (!Array.isArray(names) || !names.length || names.length > 3
      || names.some(name => typeof name !== 'string' || !/^[^\s/]+\/\S+$/.test(name.trim()))) throw new Error(`任务 ${task.id} 的 piModelFallbacks 必须是 1-3 个 provider/model 完整模型名称。`);
    task.piModelFallbacks = [...new Set(names.map(name => name.trim()))];
  }
  if (task.requireMcpResult !== undefined && (typeof task.requireMcpResult !== 'boolean' || task.agent !== 'pi' || (task.enabled && task.requireMcpResult && !Object.keys(task.mcpServers ?? {}).length))) throw new Error('requireMcpResult 仅用于已配置 MCP 的 pi 任务。');
  return task;
}

export class Scheduler {
  constructor({ config, rpc, store, messenger, tasksDir, statePath, log = console.error, now = () => Date.now(), createAgent, runs }) {
    Object.assign(this, { config, rpc, store, messenger, tasksDir, log, now });
    this.createAgent = createAgent ?? (async task => this.defaultCreateAgent(task));
    this.statePath = statePath ?? join(config.stateDir, 'scheduled-tasks.json');
    this.tasks = new Map();
    this.agents = new Map();
    this.active = new Set();
    this.owners = new Map();
    this.current = new Map();
    this.running = new Set();
    this.inflight = new Set();
    this.timer = null;
    this.stopped = false;
    this.runs = runs ?? new Runs({ store, config, messenger, now, log });
    if (!store.taskRecord('__migrated__')) {
      let legacy = {};
      if (existsSync(this.statePath)) {
        legacy = JSON.parse(readFileSync(this.statePath, 'utf8'));
        if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw new Error('旧定时任务状态无效，未覆盖。');
      }
      store.db.exec('BEGIN');
      try {
        for (const [id, state] of Object.entries(legacy)) if (TASK_ID.test(id) && state && typeof state === 'object' && !store.taskRecord(id)) store.saveTask(id, state);
        store.saveTask('__migrated__', { done: true }); store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    }
    for (const [id, state] of Object.entries(this.state)) if (state.activeRunId) {
      const record = store.runRecord(state.activeRunId);
      if (record) this.saveState(id, { ...state, lastStatus: ['completed', 'failed', 'interrupted', 'cancelled'].includes(record.state) ? record.state : 'unknown' });
    }
  }
  get state() { return this.store.taskRecords(); }
  saveState(id, state) { this.store.saveTask(id, state); }

  async defaultCreateAgent(task) {
    if (task.agent === 'codex') {
      const { CodexAgent } = await import('./agents/codex.mjs');
      return new CodexAgent({ rpc: this.rpc, config: this.config, log: this.log });
    }
    if (task.agent === 'claude') {
      const { ClaudeAgent } = await import('./agents/claude.ts');
      return new ClaudeAgent({ config: this.config, store: this.store, mcpServers: task.mcpServers ?? {}, extraTools: task.tools ?? [] });
    }
    if (task.agent === 'agy') {
      const { AgyAgent } = await import('./agents/agy.mjs');
      return new AgyAgent({ config: this.config, store: this.store, log: this.log });
    }
    const { PiAgent } = await import('./agents/pi.mjs');
    // Task overrides belong to individual attempts, never the adapter's defaults:
    // a removed primary must not poison the bootstrap of every fallback worker.
    return new PiAgent({ config: this.config, store: this.store, mcpServers: task.mcpServers, extraTools: task.tools, requireMcpResult: task.requireMcpResult });
  }

  async agentFor(task) {
    let entry = this.agents.get(task.id);
    if (entry?.stale) {
      if (entry.agent.id !== 'codex') await entry.agent.close?.();
      this.agents.delete(task.id); entry = undefined;
    }
    if (!entry) {
      const agent = await this.createAgent(task);
      agent.context = id => ({ mode: 'write', active: this.active.has(id) });
      agent.eventHandler = async event => {
        const taskId = this.owners.get(event.sessionId);
        const run = taskId === undefined ? undefined : this.current.get(taskId);
        if (!run) return;
        const attempt = run.attempt;
        if (event.type === 'message' && event.text) { if (attempt) attempt.text = event.text; else run.text = event.text; }
        else if (event.type === 'progress') { if (attempt) attempt.toolCalls += 1; }
        else if (event.type === 'completed') {
          const target = attempt ?? run;
          target.status = event.status ?? 'completed'; target.error = event.error?.message ?? null; target.failureCode = event.error?.code; target.settled = true; target.settle?.();
        }
      };
      // Headless runs have nobody to answer; requests and questions are denied, the model proceeds.
      agent.interactionHandler = async request => {
        this.log(`定时任务 ${task.id} 的人工请求已自动拒绝。`);
        try { agent.respond(request.id, { decision: 'deny' }); }
        catch { try { agent.rpc?.reject?.(request.id); } catch { /* The backend request expires on its own. */ } }
      };
      if (typeof agent.markRead === 'function') agent.markRead = () => {};
      entry = { agent };
      this.agents.set(task.id, entry);
    }
    return entry.agent;
  }

  async definitions() {
    let entries;
    try { entries = readdirSync(this.tasksDir); }
    catch (error) {
      if (error.code === 'ENOENT') return new Map();
      throw error;
    }
    const definitions = new Map();
    for (const name of entries.sort()) {
      const isJson = name.endsWith('.json');
      const isScript = name.endsWith('.mjs');
      if ((!isJson && !isScript) || name.startsWith('.') || name.startsWith('_')) continue;
      const file = resolve(this.tasksDir, name);
      try {
        if (!lstatSync(file).isFile()) continue;
        let definition;
        if (isJson) {
          definition = JSON.parse(readFileSync(file, 'utf8'));
          if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new Error('JSON 任务定义必须是对象。');
          if (Object.hasOwn(definition, 'card')) throw new Error('JSON 任务不支持 card 属性。');
        } else {
          const module = await import(`${pathToFileURL(file).href}?t=${randomBytes(8).toString('hex')}`);
          definition = module.default ?? module;
          if (typeof definition === 'function') definition = await definition(this.config);
        }
        const task = validateTask(definition, this.config);
        task.sourceKind = isJson ? 'json' : 'script';
        task.sourceFile = name;
        task.filePath = file;
        if (definitions.has(task.id)) throw new Error(`任务 ID 重复：${task.id}`);
        definitions.set(task.id, task);
      } catch { throw new Error(`定时任务 ${name} 校验失败，原任务集合保持。`); }
    }
    return definitions;
  }
  async load() {
    const definitions = await this.definitions();
    this.tasks = definitions;
    for (const entry of this.agents.values()) entry.stale = true;
    for (const task of definitions.values()) {
      const state = this.state[task.id] ?? {};
      let next = state.nextRunAt;
      if (!next && state.lastRunAt && task.missedPolicy === 'once') next = nextCronDate(task.cron, new Date(state.lastRunAt))?.toISOString();
      if (!next || (task.missedPolicy === 'skip' && Date.parse(next) < this.now()) || (state.schedule && state.schedule !== task.schedule)) next = nextCronDate(task.cron, new Date(this.now()))?.toISOString();
      this.saveState(task.id, { ...state, nextRunAt: next ?? null, schedule: task.schedule });
    }
    for (const [id, entry] of this.agents) if (!this.running.has(id) && !this.current.has(id)) { if (entry.agent.id !== 'codex') await entry.agent.close?.(); this.agents.delete(id); }
    for (const task of definitions.values()) {
      const state = this.state[task.id], row = state?.activeRunId && this.store.runRecord(state.activeRunId);
      if (state?.lastStatus === 'unknown' && row?.state === 'unknown' && this.neverSubmittedPi(task, row) && !this.running.has(task.id) && !this.current.has(task.id)) {
        this.resolveRecovery(task, state, row, 'failed', 'never_submitted');
      }
    }
    this.log(`已加载定时任务 ${this.tasks.size} 个（目录：${this.tasksDir}）。`);
    return definitions.size;
  }

  nextDue(task) {
    const state = this.state[task.id] ?? {};
    return state.nextRunAt ? new Date(state.nextRunAt) : nextCronDate(task.cron, new Date(this.now()));
  }

  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.check(); }, 30000);
    this.timer.unref();
    void this.check();
  }

  /** Evaluate schedules once; due tasks launch in the background. */
  async check() {
    if (this.stopped) return;
    const now = this.now();
    for (const task of [...this.tasks.values()]) {
      if (!task.enabled || this.state[task.id]?.paused || this.state[task.id]?.lastStatus === 'unknown' || this.running.has(task.id) || this.current.has(task.id)) continue;
      const due = this.nextDue(task);
      if (due && due.getTime() <= now) this.launch(task);
    }
  }

  launch(task) {
    const promise = this.run(task).catch(error => this.log(`定时任务 ${task.id} 执行异常：${messageOf(error)}`));
    this.inflight.add(promise);
    void promise.finally(() => this.inflight.delete(promise)).catch(() => {});
  }

  async runNow(id) {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`未知定时任务：${JSON.stringify(id)}`);
    if (this.stopped) throw new Error('定时任务已停止。');
    if (this.running.has(id) || this.current.has(id) || this.state[id]?.lastStatus === 'unknown') throw new Error(`任务 ${id} 正在执行或状态待核实，请先停止/查询。`);
    if (!task.enabled) throw new Error(`任务 ${id} 已停用（enabled: false）。`);
    const work = this.run(task);
    this.inflight.add(work);
    try { return await work; } finally { this.inflight.delete(work); }
  }
  pause(id, paused) {
    const task = this.tasks.get(id); if (!task) throw new Error('未知定时任务。');
    this.saveState(id, { ...this.state[id], paused, nextRunAt: nextCronDate(task.cron, new Date(this.now()))?.toISOString() ?? null });
  }
  neverSubmittedPi(task, row) {
    if (row.source !== 'task' || row.taskId !== task.id || row.backend !== 'pi' || task.agent !== 'pi' || row.project !== task.project || !sameTarget(row.target,this.store.target(this.config.ownerOpenId)) || row.turnId || !['preparing', 'starting'].includes(row.phase) || !/^pi:[a-f0-9-]{36}$/i.test(row.sessionId ?? '')) return false;
    const session = this.store.piSession(row.sessionId.slice(3));
    return sameProjectDirectory(session?.cwd,this.config.projects[task.project]) && session.state === 'idle' && !session.pid && !session.run_id && session.materialized === 0 && !session.session_file;
  }
  assertRecoveryCurrent(task, state, row) {
    if (this.stopped || this.tasks.get(task.id) !== task || this.running.has(task.id) || this.current.has(task.id) ||
      JSON.stringify(this.state[task.id]) !== JSON.stringify(state) || JSON.stringify(this.store.runRecord(row.id)) !== JSON.stringify(row)) throw new Error('定时任务或运行状态已变化，未恢复或停止。');
  }
  resolveRecovery(task, state, row, status, reason) {
    this.assertRecoveryCurrent(task, state, row);
    this.store.db.exec('BEGIN');
    try {
      this.store.updateRun(row.id, { state: status, executionEnded: true, recoveryReason: reason,
        ...(reason === 'never_submitted' ? { failureCode: 'preparation_failed' } : {}) });
      this.saveState(task.id, { ...state, lastStatus: status, nextRunAt: nextCronDate(task.cron, new Date(this.now()))?.toISOString() ?? null });
      this.store.db.exec('COMMIT');
    } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    this.runs.finish(row.id, status);
    logEvent(this.log, 'task.recovered', { runId: row.id, sessionId: row.sessionId, state: status });
    return `任务 ${task.id} 已恢复：${status}；已释放执行名额，未重放旧任务。${state.paused ? '当前仍暂停。' : '等待下一次计划时间。'}`;
  }
  async recover(id, expectedRunId) {
    const task = this.tasks.get(id); if (!task) throw new Error('未知定时任务。');
    const state = this.state[id];
    if (expectedRunId && state?.activeRunId !== expectedRunId) throw new Error('定时任务已进入其他运行，未恢复。');
    if (this.running.has(id) || this.current.has(id)) throw new Error(`任务仍在执行，请先 /tasks stop ${id}。`);
    if (state?.lastStatus !== 'unknown') return `任务 ${id} 无需恢复。`;
    const row = this.store.runRecord(state.activeRunId);
    if (!row || row.state !== 'unknown' || row.source !== 'task' || row.taskId !== id || row.project !== task.project || row.backend !== task.agent || !sameTarget(row.target,this.store.target(this.config.ownerOpenId))) throw new Error('原运行身份未确认，无法恢复。');
    if (this.neverSubmittedPi(task, row)) return this.resolveRecovery(task, state, row, 'failed', 'never_submitted');
    if (!row.sessionId || !row.turnId) throw new Error(`原提交没有可靠轮次，执行结果仍未确认；请核实后端。运行：${row.id}；/tasks history ${id}。`);
    const agent = await this.agentFor(task);
    const session = await agent.read(row.sessionId, true);
    this.assertRecoveryCurrent(task, state, row);
    const turn = session.turns?.find(turn => turn.id === row.turnId);
    const failedCodex = row.backend === 'codex' && session.status?.type === 'systemError' && turn?.status === 'failed' && session.turns?.at(-1)?.id === row.turnId;
    if (session.id !== row.sessionId || !sameProjectDirectory(session.cwd,this.config.projects[task.project]) || (session.status?.type !== 'idle' && !failedCodex) || session.turns?.some(turn => turn.status === 'inProgress') || !['completed', 'failed', 'interrupted', 'cancelled'].includes(turn?.status)) throw new Error(`原轮次结束仍未确认；运行：${row.id}；可用 /tasks stop ${id} 请求停止。`);
    return this.resolveRecovery(task, state, row, turn.status, 'original_turn_ended');
  }
  async stop(id, expectedRunId) {
    if (expectedRunId && this.state[id]?.activeRunId !== expectedRunId) throw new Error('定时任务已进入其他运行，未停止。');
    const queued = this.state[id]?.activeRunId;
    if (queued && this.store.runRecord(queued)?.state === 'queued') { this.runs.cancel(queued); return '排队任务已取消。'; }
    const run = this.current.get(id);
    if (run) { run.cancel('已请求停止'); return '已请求停止；结果以运行状态为准。'; }
    const state = this.state[id];
    if (state?.lastStatus === 'unknown') {
      const row = this.store.runRecord(state.activeRunId), task = this.tasks.get(id);
      if (!task || !row?.sessionId) throw new Error('上次启动结果未确认，请在对应 Agent 核实，不能自动重跑。');
      if (this.neverSubmittedPi(task, row)) return this.resolveRecovery(task, state, row, 'failed', 'never_submitted');
      if (row.source !== 'task' || row.taskId !== id || row.project !== task.project || row.backend !== task.agent || !sameTarget(row.target,this.store.target(this.config.ownerOpenId)) || !row.turnId) throw new Error('原运行身份或轮次未确认，未停止。');
      const agent = this.agents.get(id)?.agent ?? await this.agentFor(task); this.active.add(row.sessionId);
      try {
        const session = await agent.read(row.sessionId, true);
        this.assertRecoveryCurrent(task, state, row);
        if (session.id !== row.sessionId || !sameProjectDirectory(session.cwd,this.config.projects[task.project])) throw new Error('原会话身份已变化，未停止。');
        const turn = session.turns?.findLast(turn => turn.status === 'inProgress');
        if (turn && turn.id !== row.turnId) throw new Error('定时任务轮次已变化，未停止。');
        if (turn) await agent.interruptAndWait(row.sessionId, turn.id);
        else return await this.recover(id, row.id);
        this.resolveRecovery(task, state, row, 'interrupted', 'stop_confirmed');
      }
      finally { this.active.delete(row.sessionId); }
      return '已确认停止。';
    }
    return '任务当前未运行。';
  }

  async run(task) {
    if (this.running.has(task.id)) throw new Error(`任务 ${task.id} 正在执行。`);
    this.running.add(task.id);
    try {
      const startedAt = new Date(this.now());
      const previous = this.state[task.id] ?? {};
      const record = this.runs.create({ source: 'task', cwd:this.config.projects[task.project], taskId: task.id, target: this.store.target(this.config.ownerOpenId), project: task.project, backend: task.agent, model: task.piModel ?? (task.agent === 'pi' ? this.config.piModel ?? null : task.agent === 'agy' ? this.config.agyModel ?? null : null) });
      this.saveState(task.id, { ...previous, activeRunId: record.id, lastStatus: 'starting', lastRunAt: startedAt.toISOString(), nextRunAt: nextCronDate(task.cron, startedAt)?.toISOString() ?? null });
      let outcome;
      try { outcome = await this.runs.schedule(record, () => this.execute(task, previous, startedAt, record), () => !this.stopped && this.tasks.has(task.id)).done; }
      catch (error) {
        const secrets = [this.config.appSecret, ...Object.values(task.mcpServers ?? {}).flatMap(server => Object.values(server.headers ?? {}))];
        outcome = { status: error.status ?? 'failed', error: safeError(error, secrets), text: '', attempts: error.attempts ?? [] , failureCode: error.failureCode === 'preparation_failed' ? error.failureCode : error.status === 'unknown' ? 'execution_unconfirmed' : error.status === 'interrupted' ? 'execution_interrupted' : 'execution_failed' };
        logEvent(this.log, 'task.execution_failed', { ...record, runId: record.id }, error, secrets);
      }
      if (outcome.failureCode) this.store.updateRun(record.id, { failureCode: outcome.failureCode });
      if (outcome.model) this.store.updateRun(record.id, { model: outcome.model });
      this.runs.finish(record.id, outcome.status);
      this.remember(task, startedAt, outcome);
      try { await this.deliver(task, startedAt, outcome, record); }
      catch { this.log(`运行 ${record.id}：结果推送失败或未确认，可查询历史并手动补发。`); }
    } finally { this.running.delete(task.id); }
  }

  /** Snapshot the effective default once per run; try it last, at most once. */
  modelCandidates(task, defaults = { provider: this.config.piProvider, model: this.config.piModel }) {
    if (task.agent !== 'pi') return [undefined];
    const provider = task.piProvider ?? defaults.provider;
    const model = task.piModel ?? defaults.model;
    const defaultModel = defaults.provider && defaults.model ? `${defaults.provider}/${defaults.model}` : undefined;
    const list = [provider && model ? `${provider}/${model}` : undefined];
    for (const fallback of task.piModelFallbacks ?? []) if (!list.includes(fallback)) list.push(fallback);
    if (!list.includes(defaultModel)) list.push(defaultModel);
    return list;
  }

  async execute(task, previous, startedAt, record) {
    const run = { sessionId: null, turnId: null, text: '', status: null, error: null, settled: false, submitted: false, cancelled: null,
      token: randomBytes(16).toString('hex'), attempt: null, failures: [] };
    let cancel;
    const cancelled = new Promise(resolve => { cancel = resolve; });
    run.cancel = reason => { if (!run.cancelled) { run.cancelled = reason; cancel(); } };
    this.current.set(task.id, run);
    let agent;
    const attempts = new Set();
    let promptPromise;
    const taskPrompt = () => promptPromise ??= (async () => {
      const value=String(await task.prompt({ now: new Date(this.now()), lastRunAt: previous.lastRunAt ? new Date(previous.lastRunAt) : null, state: previous, config: this.config }) ?? '');
      if(!value.trim())throw new Error('任务 prompt() 返回空内容。');
      return value;
    })().catch(cause=>{const error=new Error(messageOf(cause),{cause});error.promptFailed=true;error.status=cause?.status;throw error;});
    const interrupt = async () => {
      const attempt = run.attempt;
      if (!attempt) return !run.submitted;
      if (attempt.interruption) return attempt.interruption;
      if (!attempt.turnId) return !attempt.submitted;
      // A settled attempt has no live turn: there is nothing left to interrupt.
      if (attempt.settled) return true;
      attempt.interruption = (async () => {
        let timer;
        try { return await Promise.race([agent.interruptAndWait(attempt.sessionId, attempt.turnId).then(() => true, () => false), new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); })]); }
        finally { clearTimeout(timer); }
      })();
      return attempt.interruption;
    };
    const check = () => { if (run.cancelled) { const error = new Error(run.cancelled); error.status = run.cancelStatus ?? (run.submitted ? 'unknown' : 'interrupted'); throw error; } };
    const release = async attempt => {
      if (!attempt?.sessionId || attempt.released) return;
      attempt.released = true;
      this.active.delete(attempt.sessionId); this.owners.delete(attempt.sessionId);
      try { agent?.forget(attempt.sessionId, attempt.turnId ?? undefined); } catch {}
      try { await agent?.unsubscribe(attempt.sessionId); } catch {}
    };
    const attemptOnce = async model => {
      const previousAttempt = run.attempt;
      const attempt = { sessionId: null, turnId: null, text: '', status: null, error: null, settled: false, submitted: false,
        toolCalls: 0, model: model ?? null, interruption: null, released: false };
      attempt.finished = new Promise(resolve => { attempt.settle = resolve; });
      run.attempt = attempt; run.sessionId = null; run.turnId = null; run.submitted = false;
      run.settled = false; run.status = null; run.error = null; run.interruption = null; run.text = '';
      try {
        const session = task.agent === 'pi'
          ? await agent.create(this.config.projects[task.project], 'write', model ? { model } : {})
          : await agent.create(this.config.projects[task.project]);
        attempt.sessionId = session.id; attempts.add(attempt); run.sessionId = session.id;
        this.active.add(session.id); this.owners.set(session.id, task.id);
        const history=this.store.runRecord(record.id).modelAttempts??[];
        const modelAttempts=previousAttempt?[...history,{sessionId:previousAttempt.sessionId,turnId:previousAttempt.turnId,model:previousAttempt.model,status:previousAttempt.failureStatus??previousAttempt.status,toolCalls:previousAttempt.toolCalls,failureCode:previousAttempt.failureCode??'execution_failed'}]:history;
        this.store.updateRun(record.id, { sessionId: session.id, turnId: null, phase: 'preparing', modelAttempts }); check();
        const prompt = await taskPrompt();check();
        attempt.submitted = true; run.submitted = true;
        this.store.updateRun(record.id, { phase: 'starting' });
        const accepted = id => { attempt.turnId = id; run.turnId = id; this.runs.accepted(record.id, session.id, id); };
        const turn = await agent.start(session.id, [{ type: 'text', text: prompt }, { type: 'text', text: fileInstructions(run.token) }], accepted, model);
        if (!attempt.turnId) accepted(turn.id);
        if (run.cancelled) { await interrupt(); check(); }
        await attempt.finished; check();
        if (attempt.error || ['failed', 'interrupted'].includes(attempt.status)) {
          const error = new Error(attempt.error ?? `agent 执行结束，状态为 ${attempt.status ?? 'failed'}。`);
          error.status = ['unknown','interrupted'].includes(attempt.status) ? attempt.status : 'failed';
          error.code = attempt.failureCode;
          throw error;
        }
        return attempt;
      } catch (error) {
        if (!error.attempt) error.attempt = attempt;
        if (attempt.submitted && !attempt.settled && !error.status) error.status = 'unknown';
        throw error;
      }
    };
    const work = (async () => {
      agent = await this.agentFor(task); check();
      const candidates = this.modelCandidates(task, task.agent === 'pi' ? agent.modelDefaults?.() : undefined);
      for (let index = 0; index < candidates.length; index++) {
        check();
        const model = candidates[index];
        try {
          const attempt = await attemptOnce(model);
          const stored = attempt.sessionId ? (task.agent === 'pi' ? this.store.piSession(attempt.sessionId.slice(3)) : task.agent === 'agy' ? this.store.agySession(attempt.sessionId.slice(4)) : task.agent === 'claude' ? this.store.claudeSession(attempt.sessionId.slice(7)) : null) : null;
          return { status: attempt.status ?? 'completed', error: null, text: attempt.text, token: run.token,
            model: model ?? stored?.last_model ?? null, attempts: run.failures };
        } catch (error) {
          const attempt = error.attempt ?? run.attempt;
          const reason = safeError(error,[this.config.appSecret,...Object.values(task.mcpServers??{}).flatMap(server=>Object.values(server.headers??{}))]);
          if(attempt){attempt.failureStatus=error.status??'failed';if(error.failureCode==='preparation_failed')attempt.failureCode=error.failureCode;}
          run.failures.push({ model: model ?? null, error: reason });
          // Only a run that never started a tool can be replayed safely: tools may
          // have written data (MCP push, bash side effects) and must not run twice.
          const retry = index + 1 < candidates.length && !run.cancelled
            && !error.promptFailed && error.code !== 'provider_timeout' && error.status !== 'unknown' && error.status !== 'interrupted'
            && (!attempt?.submitted || error.submitted === false || attempt.settled) && (attempt?.toolCalls ?? 0) === 0;
          await release(attempt);
          if (!retry) { error.attempts = run.failures; throw error; }
          this.log(`定时任务 ${task.id}：模型 ${model ?? '默认'} 失败（${reason}），未产生工具调用，改用 ${candidates[index + 1] ?? '默认'} 重试。`);
          this.store.updateRun(record.id, { phase: 'preparing', modelFallback: { from: model ?? null, to: candidates[index + 1] ?? null } });
        }
      }
      throw new Error('pi 模型候选列表为空。');
    })();
    const cleanup = async () => {
      if (run.cancelled) {
        const attempt = run.attempt;
        if (attempt?.turnId) {
          const confirmed = await interrupt();
          if (confirmed && this.store.runRecord(record.id)?.state === 'unknown') {
            this.runs.finish(record.id, 'interrupted');
            if (this.state[task.id]?.activeRunId === record.id) this.saveState(task.id, { ...this.state[task.id], lastStatus: 'interrupted' });
          }
        }
      }
      if (this.current.get(task.id) === run) this.current.delete(task.id);
      for (const attempt of attempts) await release(attempt);
    };
    const timer = setTimeout(() => run.cancel(`任务超过 ${task.timeoutMinutes} 分钟`), task.timeoutMinutes * 60000);
    try {
      return await Promise.race([work, cancelled.then(async () => {
        const confirmed = await interrupt();
        run.cancelStatus = confirmed ? 'interrupted' : 'unknown';
        if (confirmed) run.attempt?.settle?.();
        const error = new Error(`${run.cancelled}；${confirmed ? '已停止，未继续提交任务' : '停止未确认，请核实原会话'}。`);
        error.status = run.cancelStatus; throw error;
      })]);
    } finally {
      clearTimeout(timer);
      await cleanup();
      if (run.cancelled) void work.catch(() => {}).then(cleanup).catch(() => {});
    }
  }

  remember(task, startedAt, outcome) {
    this.saveState(task.id, { ...this.state[task.id], lastRunAt: startedAt.toISOString(), lastStatus: outcome.status,
      lastError: outcome.error, lastPreview: null });
  }

  async deliver(task, startedAt, outcome, record) {
    const parsed = extractFiles(outcome.text);
    outcome = { ...outcome, text: parsed.text };
    const ok = outcome.status === 'completed' && !outcome.error;
    const fallbackNote = outcome.attempts?.length ? `已尝试模型：${outcome.attempts.map(item => item.model ?? '默认').join(' → ')}` : '';
    const footer = `god 定时任务 · ${task.agent}${outcome.model ? ` · ${outcome.model}` : ''}${outcome.attempts?.length ? ' · 已回退' : ''} · ${startedAt.toLocaleString('zh-CN')}`;
    // Persist the complete result and every valid snapshot before rendering or sending.
    let report = this.runs.add(record.id, 'report', { card: null, text: outcome.text || outcome.error }, 'result');
    const items = [], paths = new Set();
    for (const file of parsed.files) {
      if (file.token !== outcome.token || paths.has(file.path)) continue;
      if (paths.size >= MAX_FILES) break;
      paths.add(file.path);
      try {
        const snapshot = snapshotFile(this.config.projects[task.project], filePath(file.path));
        const cached = this.runs.cache.put(snapshot, this.config.ownerOpenId, record.id);
        items.push(this.runs.add(record.id, 'file', { fileId: cached.id }, file.path));
      } catch { this.runs.fileFailure(record.id, file.path); this.log(`运行 ${record.id}：附件快照保存失败。`); }
    }
    try {
      const card = task.card
        ? await task.card({ ok, text: outcome.text, error: outcome.error, status: outcome.status, startedAt, state: this.state[task.id] })
        : ok ? markdownCard({ title: `${task.name ?? task.id} · ${startedAt.toISOString().slice(0, 10)}`, body: outcome.text, footer })
          : markdownCard({ title: `${task.id} 执行失败`, body: `错误：${outcome.error ?? outcome.status}${fallbackNote ? `\n${fallbackNote}` : ''}\n运行：${record.id}\n${outcome.status === 'unknown' ? `排程已阻塞。/tasks recover ${task.id} 核实并恢复；/tasks stop ${task.id} 请求停止。` : `可用 /tasks 查看下一次排程，或 /tasks run ${task.id} 手动执行。`}`, template: 'red', footer });
      if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('card() 必须返回飞书卡片对象。');
      report = this.store.saveDelivery({ ...report, payload: { ...report.payload, card } });
      await this.runs.send(report);
    } catch {
      if (this.store.delivery(report.id).state === 'pending') this.store.saveDelivery({ ...report, state: 'failed' });
      this.log(`运行 ${record.id}：卡片交付失败或未确认，正文已保存，可手动补发。`);
    }
    for (const item of items) try { await this.runs.send(item); }
    catch { this.log(`运行 ${record.id}：附件交付失败或结果未确认。`); }
  }

  status() {
    this.runs.prune();
    return [...this.tasks.values()].map(task => {
      const state = this.state[task.id] ?? {};
      const run = state.activeRunId && this.store.runRecord(state.activeRunId);
      return {
        id: task.id, agent: task.agent, project: task.project, schedule: task.schedule, enabled: task.enabled && !state.paused,
        running: this.running.has(task.id), lastRunAt: state.lastRunAt ?? null, lastStatus: state.lastStatus ?? null,
        lastError: state.lastError ?? null, nextRunAt: this.nextDue(task)?.toISOString() ?? null,
        activeRunId: state.activeRunId ?? null, failureReason: FAILURE_LABELS[run?.failureCode] ?? null,
        blocked: state.lastStatus === 'unknown',
        name: task.name ?? null,
        description: task.description ?? null,
        definitionEnabled: task.enabled,
        paused: Boolean(state.paused),
        timeoutMinutes: task.timeoutMinutes,
        missedPolicy: task.missedPolicy,
        piProvider: task.piProvider ?? null,
        piModel: task.piModel ?? null,
        piModelFallbacks: task.piModelFallbacks ? [...task.piModelFallbacks] : [],
        mcpServers: Object.keys(task.mcpServers ?? {}),
        tools: task.tools ? [...task.tools] : [],
        requireMcpResult: Boolean(task.requireMcpResult),
        hasCustomCard: typeof task.card === 'function',
        sourceKind: task.sourceKind ?? 'script',
        sourceFile: task.sourceFile ?? null,
        editable: task.sourceKind === 'json',
        prompt: task.promptTemplate ?? null,
      };
    });
  }

  describe() {
    const rows = this.status();
    if (!rows.length) return `没有定时任务。在 ${this.tasksDir} 目录添加自己的 *.mjs 任务定义（可参考 examples/tasks/yayarun-daily.mjs），使用 /tasks reload 加载。`;
    return ['定时任务 · /tasks run 任务ID 可立即执行', ...rows.map(row =>
      `${row.running ? '⏳ ' : ''}${row.id} · ${row.agent} · ${row.project} · ${row.schedule}${row.enabled ? '' : '（已停用）'}\n上次：${row.lastRunAt ? `${row.lastRunAt} ${row.lastStatus ?? ''}` : row.lastStatus ?? '尚未运行'}${row.lastError || row.failureReason ? ` · ${row.lastError?.slice(0, 120) ?? row.failureReason}` : ''}${row.activeRunId ? `\n运行：${row.activeRunId}` : ''}\n${row.blocked ? `排程已阻塞；/tasks recover ${row.id} 核实并恢复，/tasks stop ${row.id} 请求停止。` : `下次：${row.nextRunAt ?? '无法计算（cron 无匹配时间）'}`}`)].join('\n\n');
  }

  async idle() { await Promise.allSettled([...this.inflight]); }

  async close() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const run of this.current.values()) run.cancel('网关正在停止');
    const deadline = new Promise(resolve => { const timer = setTimeout(resolve, 10000); timer.unref(); });
    await Promise.race([this.idle(), deadline]);
    // Codex borrows the shared RPC; other task agents own their processes and transports.
    await Promise.allSettled([...this.agents.values()].filter(({ agent }) => agent.id !== 'codex').map(({ agent }) => agent.close?.()));
  }
}
