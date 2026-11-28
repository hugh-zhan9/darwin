import { EXTERNAL_AGENTS } from './darwin-external-agent.mjs';

export function normalizeSubagentTasks(input, startIndex = 0) {
  const { tasks = [input] } = input ?? {};
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 6) {
    throw new Error('子代理任务数必须为 1 至 6 条。');
  }

  return Array.from(tasks, (spec, index) => {
    const task = spec?.task;
    if (typeof task !== 'string' || !task.trim()) throw new Error(`第 ${index + 1} 条任务不能为空。`);
    return { ...normalizeSubagentOptions(spec, startIndex + index), task };
  });
}

function normalizeSubagentOptions(spec, index = 0) {
  const { role = `子代理 #${index + 1}`, mode = 'read', model, agent = 'darwin', profile, reasoningEffort, serviceTier, sessionId } = spec;
  if (mode !== 'read' && mode !== 'write') throw new Error(`第 ${index + 1} 条任务的 mode 必须为 read 或 write。`);
  if (model !== undefined && typeof model !== 'string') throw new Error(`第 ${index + 1} 条任务的 model 必须为字符串。`);
  if (agent !== 'darwin' && !EXTERNAL_AGENTS.includes(agent)) throw new Error(`不支持的子代理 agent：${agent}`);
  const options = { role, mode, model, agent };
  for (const [name, value] of Object.entries({ profile, reasoningEffort, serviceTier, sessionId })) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || ((name === 'profile' || name === 'sessionId') && !value.trim())) {
      throw new Error(`无效的子代理字段：${name}`);
    }
    options[name] = value;
  }
  return options;
}

export async function runSubagents({ tasks, cwd, maxConcurrency = 4, createSession, runTask, onProgress, signal }) {
  const specs = normalizeSubagentTasks({ tasks });
  if (signal?.aborted) throw signal.reason ?? new Error('已取消。');
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('maxConcurrency 必须为正整数。');

  const results = new Array(specs.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(maxConcurrency, specs.length) }, async () => {
    while (nextIndex < specs.length) {
      const index = nextIndex++;
      const spec = specs[index];
      const { role, mode, task, model } = spec;
      const started = Date.now();
      onProgress?.({ index, role, mode, status: 'running' });

      try {
        let output;
        if (runTask) {
          output = await runTask(spec, { index, signal });
        } else {
          const session = await createSession({
            cwd,
            readOnly: mode !== 'write',
            modelSpec: model,
            systemPrompt: `你是 Darwin 派发的子代理（角色：${role}，模式：${mode === 'write' ? '可写执行' : '只读调研'}）。请专注完成指定任务，给出清晰、带文件路径依据的简明结果，不要编造未核实的结论。`,
          });
          try {
            await session.prompt(task);
            output = session.getLastAssistantText() ?? '';
          } finally {
            await session.dispose();
          }
        }
        results[index] = { role, mode, status: 'done', output, durationMs: Date.now() - started };
      } catch (error) {
        results[index] = { role, mode, status: 'error', output: '', error: error?.message ?? String(error), durationMs: Date.now() - started };
      }

      const { status, error } = results[index];
      onProgress?.({ index, role, mode, status, error });
    }
  }));

  const markdown = results.map(({ role, mode, status, output, error }) => {
    const done = status === 'done';
    return `### ${role}（${mode === 'write' ? '可写' : '只读'} · ${done ? '完成' : '失败'}）\n\n${done ? output.trim() : `错误：${error}`}`;
  }).join('\n\n');
  return { results, markdown };
}

export class SubagentManager {
  #options;
  #agents = new Map();
  #nextId = 0;
  #queue = [];
  #active = new Map();

  constructor({ cwd, createSession, onEvent, onChange, onComplete, onNotifyMain, maxConcurrency = 4 }) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('maxConcurrency 必须为正整数。');
    this.#options = { cwd, createSession, onEvent, onChange, onComplete, onNotifyMain, maxConcurrency };
  }

  async spawn(input, { cwd = this.#options.cwd, background = false, signal } = {}) {
    const specs = normalizeSubagentTasks(input, this.#nextId);
    if (signal?.aborted) throw signal.reason ?? new Error('已取消。');
    const agents = [];
    const pending = specs.map(({ task, ...options }) => {
      const id = `sub-${++this.#nextId}`;
      const agent = { id, ...options, cwd, background, lastOutput: '' };
      this.#agents.set(id, agent);
      const run = this.#start(agent, task, () => this.#openSession(agent, cwd));
      agents.push(this.#snapshot(agent));
      return run;
    });
    if (!background) return this.#collect(pending, signal);
    const markdown = [
      '已在后台启动子代理，完成后会收到通知，也可以使用 `send` 或 `wait`。',
      ...agents.map(({ id, role }) => `- \`${id}\` · ${role}`),
    ].join('\n\n');
    return { agents, markdown };
  }

  async attach(spec = {}, { cwd = this.#options.cwd } = {}) {
    const options = normalizeSubagentOptions(spec, this.#nextId);
    const id = `sub-${++this.#nextId}`;
    const agent = { id, ...options, cwd, background: false, startedAt: Date.now(), lastOutput: '' };
    agent.session = await this.#openSession(agent, cwd);
    if (agent.session?.sessionFile) agent.sessionFile = agent.session.sessionFile;
    if (agent.session?.sessionId) agent.sessionId = agent.session.sessionId;
    agent.status = 'idle';
    agent.finishedAt = Date.now();
    const snapshot = this.#snapshot(agent);
    agent.pending = Promise.resolve(snapshot);
    this.#agents.set(id, agent);
    this.#options.onChange?.();
    return snapshot;
  }

  async send(agentId, message, { wait = false } = {}) {
    const agent = this.#requireAgent(agentId);
    if (typeof message !== 'string' || !message.trim()) throw new Error('消息不能为空。');
    if (agent.status === 'running' && agent.session?.isStreaming && agent.session.steer) {
      this.#options.onEvent?.(agent.id, { type: 'user_message', text: message });
      await agent.session.steer(message);
      return this.#snapshot(agent);
    }
    const pending = agent.session
      ? this.#start(agent, message)
      : this.#start(agent, message, () => this.#openSession(agent, agent.cwd ?? this.#options.cwd));
    return wait ? pending : this.#snapshot(agent);
  }

  async wait(agentIds, { signal } = {}) {
    const agents = Array.isArray(agentIds) && agentIds.length
      ? agentIds.map(id => this.#requireAgent(id))
      : [...this.#agents.values()].filter(agent => agent.status === 'running');
    const pending = agents.map(agent => {
      const snapshot = this.#snapshot(agent);
      return agent.pending.then(result => result ?? snapshot);
    });
    const { results, markdown } = await this.#collect(pending, signal);
    return { results, markdown };
  }

  restore(records) {
    if (!Array.isArray(records)) return;
    let restored = false;
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const { id, role, mode, model, agent: kind = 'darwin', profile, reasoningEffort, serviceTier, cwd, sessionFile } = record;
      if (typeof id !== 'string' || !id.trim() || typeof role !== 'string' || !role.trim() || this.#agents.has(id)) continue;
      if (kind !== 'darwin' && !EXTERNAL_AGENTS.includes(kind)) continue;
      const now = Date.now();
      this.#agents.set(id, {
        id, role, mode: mode === 'write' ? 'write' : 'read', model, agent: kind, profile, reasoningEffort, serviceTier, cwd, sessionFile,
        sessionId: record.externalSessionId ?? record.sessionId, background: false, status: record.status === 'error' ? 'error' : 'idle',
        startedAt: record.startedAt ?? now, finishedAt: record.finishedAt ?? record.startedAt ?? now,
        lastOutput: record.lastOutput ?? '', error: record.error, pending: Promise.resolve(),
      });
      const match = /^sub-(\d+)$/.exec(id);
      if (match) this.#nextId = Math.max(this.#nextId, Number(match[1]));
      restored = true;
    }
    if (restored) this.#options.onChange?.();
  }

  exportRecords() {
    return [...this.#agents.values()].filter(a => a.status !== 'closed').map(a => ({
      id: a.id, role: a.role, mode: a.mode, model: a.model, agent: a.agent, profile: a.profile,
      reasoningEffort: a.reasoningEffort, serviceTier: a.serviceTier, cwd: a.cwd,
      sessionFile: a.session?.sessionFile ?? a.sessionFile, externalSessionId: a.session?.sessionId ?? a.sessionId,
      status: a.status, startedAt: a.startedAt, finishedAt: a.finishedAt, lastOutput: a.lastOutput, error: a.error,
    }));
  }

  list() {
    return [...this.#agents.values()].filter(agent => agent.status !== 'closed').map(agent => this.#snapshot(agent));
  }

  get(agentId) {
    const agent = this.#find(agentId);
    return agent && this.#snapshot(agent);
  }

  abort(agentId) {
    return this.#find(agentId)?.session?.abort?.();
  }

  async close(agentId) {
    const agent = this.#agents.get(agentId) ?? this.#find(agentId);
    if (agent) await this.#close(agent);
  }

  async disposeAll() {
    await Promise.all([...this.#agents.values()].map(agent => this.#close(agent)));
  }

  #find(agentId) {
    const agent = this.#agents.get(agentId);
    if (agent && agent.status !== 'closed') return agent;
    const matches = [...this.#agents.values()].filter(agent => agent.status !== 'closed' && agent.role === agentId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  #requireAgent(agentId) {
    const agent = this.#find(agentId);
    if (!agent) throw new Error(`找不到唯一的子代理：${agentId}`);
    return agent;
  }

  #snapshot({ id, role, mode, model, agent = 'darwin', session, sessionId, sessionFile, cwd, status, startedAt, finishedAt, lastOutput, error }) {
    return Object.freeze({ id, role, mode, model, agent, externalSessionId: session?.sessionId ?? sessionId,
      sessionFile: session?.sessionFile ?? sessionFile, cwd, status, startedAt, finishedAt,
      durationMs: (finishedAt ?? Date.now()) - startedAt, lastOutput, error });
  }

  #openSession({ id, role, mode, model, agent, profile, reasoningEffort, serviceTier, session, sessionId, sessionFile }, cwd) {
    const { createSession, onEvent, onNotifyMain } = this.#options;
    return createSession({
      cwd, id, role, mode, readOnly: mode !== 'write', modelSpec: model, agent, profile, reasoningEffort, serviceTier,
      sessionFile, sessionId: session?.sessionId ?? sessionId,
      systemPrompt: `你是 Darwin 派发的子代理（ID：${id}，角色：${role}，模式：${mode === 'write' ? '可写执行' : '只读调研'}）。专注完成指定任务，给出带文件路径依据的简明结果；如运行中有重要进展、发现或需要主线程决策，可调用 notify_main 工具向主线程汇报。`,
      onEvent: event => onEvent?.(id, event),
      notifyMain(message) {
        if (typeof message !== 'string' || !message.trim()) throw new Error('汇报消息不能为空。');
        onNotifyMain?.({ agentId: id, role, message });
        onEvent?.(id, { type: 'notify_main', message });
      },
    });
  }

  #start(agent, text, openSession) {
    const job = { agent, text, openSession, startedAt: Date.now(), ...Promise.withResolvers() };
    Object.assign(agent, { status: 'running', startedAt: job.startedAt, finishedAt: undefined, error: undefined, pending: job.promise });
    this.#queue.push(job);
    this.#options.onEvent?.(agent.id, { type: 'user_message', text });
    this.#options.onChange?.();
    this.#drain();
    return job.promise;
  }

  #drain() {
    while (this.#active.size < this.#options.maxConcurrency) {
      const index = this.#queue.findIndex(({ agent }) => !this.#active.has(agent));
      if (index === -1) return;
      const [job] = this.#queue.splice(index, 1);
      this.#active.set(job.agent, job.promise);
      this.#run(job).finally(() => {
        this.#active.delete(job.agent);
        this.#drain();
      }).then(job.resolve, job.reject);
    }
  }

  async #run({ agent, text, openSession, startedAt, promise }) {
    let error;
    let lastOutput = '';
    try {
      if (openSession && !agent.session) {
        agent.session = await openSession();
        if (agent.session?.sessionFile) agent.sessionFile = agent.session.sessionFile;
        if (agent.session?.sessionId) agent.sessionId = agent.session.sessionId;
      }
      if (agent.status === 'closed') return this.#snapshot(agent);
      if (!agent.session) throw new Error('子代理会话未创建。');
      try {
        await agent.session.prompt(text);
      } finally {
        lastOutput = agent.session.getLastAssistantText() ?? '';
      }
    } catch (reason) {
      error = reason?.message ?? String(reason);
    }
    if (agent.status === 'closed') return this.#snapshot(agent);
    const turn = { status: error === undefined ? 'idle' : 'error', startedAt, finishedAt: Date.now(), lastOutput, error };
    agent.lastOutput = lastOutput;
    if (agent.pending === promise) Object.assign(agent, turn);
    const snapshot = this.#snapshot({ ...agent, ...turn });
    this.#options.onChange?.();
    this.#options.onComplete?.(snapshot);
    return snapshot;
  }

  #close(agent) {
    if (agent.status === 'closed') return agent.pending;
    Object.assign(agent, { status: 'closed', finishedAt: Date.now(), error: '子代理已关闭。' });
    const active = this.#active.get(agent);
    this.#queue = this.#queue.filter(job => {
      if (job.agent !== agent) return true;
      job.resolve(this.#snapshot(agent));
      return false;
    });
    agent.pending = Promise.resolve()
      .then(() => active && agent.session?.abort?.())
      .finally(() => active)
      .finally(() => agent.session?.dispose())
      .finally(() => this.#agents.delete(agent.id));
    this.#options.onChange?.();
    return agent.pending;
  }

  async #collect(pending, signal) {
    if (signal?.aborted) throw signal.reason ?? new Error('已取消。');
    const all = Promise.all(pending);
    let agents;
    if (signal) {
      const { promise, reject } = Promise.withResolvers();
      const abort = () => reject(signal.reason ?? new Error('已取消。'));
      signal.addEventListener('abort', abort, { once: true });
      try {
        agents = await Promise.race([all, promise]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    } else {
      agents = await all;
    }

    const results = agents.map(({ id, role, mode, status, lastOutput, error, durationMs }) => status === 'idle'
      ? { id, role, mode, status: 'done', output: lastOutput, durationMs }
      : { id, role, mode, status: 'error', output: '', error, durationMs });
    const markdown = results.map(({ id, role, mode, status, output, error }, index) => {
      const done = status === 'done';
      const { externalSessionId } = agents[index];
      const external = externalSessionId ? `\n\n外部会话 ID：\`${externalSessionId}\`` : '';
      return `### ${role}（${mode === 'write' ? '可写' : '只读'} · ${done ? '完成' : '失败'}）\n\n子代理 ID：\`${id}\`${external}\n\n${done ? output.trim() : `错误：${error}`}`;
    }).join('\n\n');
    return { results, agents, markdown };
  }
}
