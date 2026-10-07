// Scheduled tasks: cron-driven headless agent runs with Feishu card delivery.
// Users implement task definitions as *.mjs modules in the tasks directory;
// see tasks/yayarun-daily.mjs for a complete example.
import { existsSync, readFileSync, writeFileSync, readdirSync, lstatSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validatePiMcp } from './agents/pi-mcp.mjs';

const CRON_FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const TASK_ID = /^[\w-]{1,64}$/;
const TASK_AGENTS = ['codex', 'claude', 'pi'];
const messageOf = error => String(error?.message ?? error ?? '未知错误');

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

/** Build a Feishu interactive card carrying `body` as markdown elements. */
export function markdownCard({ title, body, template = 'blue', footer }) {
  const text = String(body ?? '').trim() || '（无输出）';
  // Feishu rejects card payloads over 30 KB; CJK text costs 3 bytes per character.
  const chunks = [];
  for (let offset = 0; offset < text.length && chunks.length < 10; offset += 900) chunks.push(text.slice(offset, offset + 900));
  if (chunks.length === 10 && text.length > 10 * 900) chunks.push('……内容过长，已截断。');
  return {
    config: { wide_screen_mode: true },
    header: { title: { content: String(title ?? '定时任务').slice(0, 50), tag: 'plain_text' }, template },
    elements: [...chunks.map(content => ({ tag: 'markdown', content })), ...(footer ? [{ tag: 'note', content: String(footer).slice(0, 200) }] : [])],
  };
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
  if (typeof task.prompt !== 'function') throw new Error(`任务 ${task.id} 必须实现 prompt(context) 函数。`);
  if (task.card !== undefined && typeof task.card !== 'function') throw new Error(`任务 ${task.id} 的 card 必须是函数。`);
  if (task.enabled !== undefined && typeof task.enabled !== 'boolean') throw new Error(`任务 ${task.id} 的 enabled 必须是布尔值。`);
  task.enabled ??= true;
  task.timeoutMinutes = task.timeoutMinutes === undefined ? 30 : task.timeoutMinutes;
  if (!Number.isSafeInteger(task.timeoutMinutes) || task.timeoutMinutes < 1 || task.timeoutMinutes > 360) throw new Error(`任务 ${task.id} 的 timeoutMinutes 必须是 1-360 的整数分钟。`);
  if (task.mcpServers !== undefined && (typeof task.mcpServers !== 'object' || task.mcpServers === null || Array.isArray(task.mcpServers)
    || Object.values(task.mcpServers).some(value => !value || typeof value !== 'object' || Array.isArray(value)))) throw new Error(`任务 ${task.id} 的 mcpServers 必须是服务器名到配置对象的映射（Claude / pi 任务使用）。`);
  if (task.tools !== undefined && (!Array.isArray(task.tools) || task.tools.some(name => typeof name !== 'string' || !name))) throw new Error(`任务 ${task.id} 的 tools 必须是非空字符串数组（Claude / pi 任务使用）。`);
  if (task.agent === 'pi') validatePiMcp(task.mcpServers, task.tools);
  for (const key of ['piProvider', 'piModel']) if (task[key] !== undefined && (typeof task[key] !== 'string' || !task[key].trim())) throw new Error(`任务 ${task.id} 的 ${key} 必须是非空字符串。`);
  if (task.requireMcpResult !== undefined && (typeof task.requireMcpResult !== 'boolean' || task.agent !== 'pi' || (task.enabled && task.requireMcpResult && !Object.keys(task.mcpServers ?? {}).length))) throw new Error('requireMcpResult 仅用于已配置 MCP 的 pi 任务。');
  return task;
}

export class Scheduler {
  constructor({ config, rpc, store, messenger, tasksDir, statePath, log = console.error, now = () => Date.now(), createAgent }) {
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
    try {
      const state = JSON.parse(readFileSync(this.statePath, 'utf8'));
      this.state = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
    } catch { this.state = {}; }
  }

  async defaultCreateAgent(task) {
    if (task.agent === 'codex') {
      const { CodexAgent } = await import('./agents/codex.mjs');
      return new CodexAgent({ rpc: this.rpc, config: this.config, log: this.log });
    }
    if (task.agent === 'claude') {
      const { ClaudeAgent } = await import('./agents/claude.ts');
      return new ClaudeAgent({ config: this.config, store: this.store, mcpServers: task.mcpServers ?? {}, extraTools: task.tools ?? [] });
    }
    const { PiAgent } = await import('./agents/pi.mjs');
    return new PiAgent({ config: { ...this.config, piProvider: task.piProvider ?? this.config.piProvider, piModel: task.piModel ?? this.config.piModel }, store: this.store, mcpServers: task.mcpServers, extraTools: task.tools, requireMcpResult: task.requireMcpResult });
  }

  async agentFor(task) {
    let entry = this.agents.get(task.id);
    if (!entry) {
      const agent = await this.createAgent(task);
      agent.context = id => ({ mode: 'write', active: this.active.has(id) });
      agent.eventHandler = async event => {
        const taskId = this.owners.get(event.sessionId);
        const run = taskId === undefined ? undefined : this.current.get(taskId);
        if (!run) return;
        if (event.type === 'message' && event.text) run.text = event.text;
        else if (event.type === 'completed') { run.status = event.status ?? 'completed'; run.error = event.error?.message ?? null; run.settled = true; run.settle?.(); }
      };
      // Headless runs have nobody to answer; requests and questions are denied, the model proceeds.
      agent.interactionHandler = async request => {
        this.log(`定时任务 ${task.id} 的人工请求已自动拒绝：${JSON.stringify(request?.details ?? request?.id ?? '').slice(0, 200)}`);
        try { agent.respond(request.id, { decision: 'deny' }); }
        catch { try { agent.rpc?.reject?.(request.id); } catch { /* The backend request expires on its own. */ } }
      };
      if (typeof agent.markRead === 'function') agent.markRead = () => {};
      entry = { agent };
      this.agents.set(task.id, entry);
    }
    return entry.agent;
  }

  async load() {
    let entries;
    try { entries = readdirSync(this.tasksDir); }
    catch (error) {
      if (error.code === 'ENOENT') { this.log(`定时任务目录不存在，未加载任务：${this.tasksDir}`); return; }
      throw error;
    }
    for (const name of entries.sort()) {
      if (!name.endsWith('.mjs') || name.startsWith('.') || name.startsWith('_')) continue;
      const file = resolve(this.tasksDir, name);
      try {
        if (!lstatSync(file).isFile()) continue;
        const module = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
        let definition = module.default ?? module;
        if (typeof definition === 'function') definition = await definition(this.config);
        const task = validateTask(definition, this.config);
        if (this.tasks.has(task.id)) throw new Error(`任务 ID 重复：${task.id}`);
        this.tasks.set(task.id, task);
      } catch (error) { this.log(`定时任务 ${name} 加载失败：${messageOf(error)}`); }
    }
    this.log(`已加载定时任务 ${this.tasks.size} 个（目录：${this.tasksDir}）。`);
  }

  nextDue(task) {
    const last = this.state[task.id]?.lastRunAt;
    const from = typeof last === 'string' && !Number.isNaN(Date.parse(last)) ? new Date(last) : new Date(0);
    return nextCronDate(task.cron, from);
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
      if (!task.enabled || this.running.has(task.id)) continue;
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
    if (this.running.has(id)) throw new Error(`任务 ${id} 正在执行，请在完成后重试。`);
    if (!task.enabled) throw new Error(`任务 ${id} 已停用（enabled: false）。`);
    return await this.run(task);
  }

  async run(task) {
    if (this.running.has(task.id)) throw new Error(`任务 ${task.id} 正在执行。`);
    this.running.add(task.id);
    try {
      const startedAt = new Date(this.now());
      const previous = this.state[task.id] ?? {};
      let outcome;
      try { outcome = await this.execute(task, previous, startedAt); }
      catch (error) { outcome = { status: 'failed', error: messageOf(error), text: '' }; }
      this.remember(task, startedAt, outcome);
      try { await this.deliver(task, startedAt, outcome); }
      catch (error) { this.log(`定时任务 ${task.id} 结果推送失败：${messageOf(error)}`); }
    } finally { this.running.delete(task.id); }
  }

  async execute(task, previous, startedAt) {
    const agent = await this.agentFor(task);
    const cwd = this.config.projects[task.project];
    const session = await agent.create(cwd);
    this.active.add(session.id);
    this.owners.set(session.id, task.id);
    const run = { sessionId: session.id, turnId: null, text: '', status: null, error: null, settled: false, timedOut: false, settle: null };
    run.finished = new Promise(resolve => { run.settle = resolve; });
    this.current.set(task.id, run);
    try {
      const prompt = String(await task.prompt({ now: new Date(this.now()), lastRunAt: previous.lastRunAt ? new Date(previous.lastRunAt) : null, state: previous, config: this.config }) ?? '');
      if (!prompt.trim()) throw new Error('任务 prompt() 返回空内容。');
      const turn = await agent.start(session.id, [{ type: 'text', text: prompt }]);
      run.turnId = turn.id;
      const timer = setTimeout(() => { if (!run.settled) { run.timedOut = true; run.settle(); } }, task.timeoutMinutes * 60000);
      timer.unref?.();
      await run.finished;
      clearTimeout(timer);
      if (run.timedOut) {
        try { await agent.interruptAndWait(session.id, turn.id); }
        catch { this.log(`定时任务 ${task.id} 中断未确认；请检查对应 agent 会话状态。`); }
        throw new Error(`任务超过 ${task.timeoutMinutes} 分钟未完成，已中断。`);
      }
      if (run.error || ['failed', 'interrupted'].includes(run.status)) throw new Error(run.error ?? `agent 执行结束，状态为 ${run.status}。`);
      return { status: run.status ?? 'completed', error: null, text: run.text };
    } finally {
      this.current.delete(task.id);
      this.active.delete(session.id);
      this.owners.delete(session.id);
      try { agent.forget(session.id, run.turnId ?? undefined); } catch { /* Cleanup only. */ }
      try { await agent.unsubscribe(session.id); } catch { /* Active or uncertain sessions cannot be detached. */ }
    }
  }

  remember(task, startedAt, outcome) {
    this.state[task.id] = {
      lastRunAt: startedAt.toISOString(), lastStatus: outcome.status,
      lastError: outcome.error, lastPreview: (outcome.text || outcome.error || '').slice(0, 500),
    };
    try {
      mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
      writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    } catch (error) { this.log(`定时任务状态保存失败：${messageOf(error)}`); }
  }

  async deliver(task, startedAt, outcome) {
    const ok = outcome.status === 'completed' && !outcome.error;
    const footer = `god 定时任务 · ${task.agent} · ${startedAt.toLocaleString('zh-CN')}`;
    let card;
    if (task.card) {
      card = await task.card({ ok, text: outcome.text, error: outcome.error, status: outcome.status, startedAt, state: this.state[task.id] });
      if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('card() 必须返回飞书卡片对象。');
    } else {
      card = ok
        ? markdownCard({ title: `${task.id} · ${startedAt.toISOString().slice(0, 10)}`, body: outcome.text, footer })
        : markdownCard({ title: `${task.id} 执行失败`, body: `错误：${outcome.error ?? outcome.status}`, template: 'red', footer });
    }
    await this.messenger.card(this.config.ownerOpenId, card);
  }

  status() {
    return [...this.tasks.values()].map(task => {
      const state = this.state[task.id] ?? {};
      return {
        id: task.id, agent: task.agent, project: task.project, schedule: task.schedule, enabled: task.enabled,
        running: this.running.has(task.id), lastRunAt: state.lastRunAt ?? null, lastStatus: state.lastStatus ?? null,
        lastError: state.lastError ?? null, nextRunAt: this.nextDue(task)?.toISOString() ?? null,
      };
    });
  }

  describe() {
    const rows = this.status();
    if (!rows.length) return `没有定时任务。在 ${this.tasksDir} 目录添加 *.mjs 任务定义（参考 tasks/yayarun-daily.mjs），重启网关后生效。`;
    return ['定时任务 · /tasks run 任务ID 可立即执行', ...rows.map(row =>
      `${row.running ? '⏳ ' : ''}${row.id} · ${row.agent} · ${row.project} · ${row.schedule}${row.enabled ? '' : '（已停用）'}\n上次：${row.lastRunAt ? `${row.lastRunAt} ${row.lastStatus ?? ''}${row.lastError ? ` · ${row.lastError.slice(0, 120)}` : ''}` : '尚未运行'}\n下次：${row.nextRunAt ?? '无法计算（cron 无匹配时间）'}`)].join('\n\n');
  }

  async idle() { await Promise.allSettled([...this.inflight]); }

  async close() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const [taskId, run] of [...this.current]) {
      const agent = this.agents.get(taskId)?.agent;
      if (agent && run.turnId) {
        try { await agent.interruptAndWait(run.sessionId, run.turnId); }
        catch { try { await agent.interrupt(run.sessionId, run.turnId); } catch { /* State persists in the store. */ } }
      }
    }
    const deadline = new Promise(resolve => { const timer = setTimeout(resolve, 10000); timer.unref(); });
    await Promise.race([this.idle(), deadline]);
    // Task-owned pi clients hold MCP transports as well as child processes.
    await Promise.allSettled([...this.agents.values()].filter(({ agent }) => agent.id === 'pi').map(({ agent }) => agent.close()));
  }
}
