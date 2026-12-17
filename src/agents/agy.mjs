import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { assertProcessGroupEnded, settleExitedExecution } from '../../packages/god-core/agent-execution.mjs';
import { isAllowedCwd } from '../config.mjs';
import { logEvent } from '../diagnostics.mjs';
import { usageSnapshot } from '../usage.ts';
import { ContextObservations } from './context-health.mjs';
import { canonicalInstancePath, captureAgentInstance, validateCreatedSession } from './identity.mjs';
import { modelName } from './model.ts';

const imageData = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+=*)$/;
const MAX_FRAME_BYTES = 48 * 1024 * 1024;
const MAX_TEXT_BUFFER_BYTES = 256 * 1024;
const VALID_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'cancelled']);
const envKeys = ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'];

export function agyEnvironment(env = process.env) {
  return Object.fromEntries(envKeys.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
}

export function resolveAgyBin(config = {}, env = process.env) {
  const executable = path => {
    try {
      const actual = realpathSync(path);
      accessSync(actual, constants.X_OK);
      return statSync(actual).isFile() ? actual : null;
    } catch { return null; }
  };
  if (config.agyBin !== undefined) return typeof config.agyBin === 'string' && isAbsolute(config.agyBin) ? executable(config.agyBin) : null;
  const projects = Object.values(config.projects ?? {}).map(canonicalInstancePath);
  const insideProject = path => projects.some(root => {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  });
  for (const dir of [...(env.PATH ?? '').split(delimiter), join(env.HOME ?? homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']) {
    if (!dir) continue;
    const path = resolve(dir, 'agy');
    if (insideProject(path)) continue;
    const actual = executable(path);
    if (actual && !insideProject(actual)) return actual;
  }
  return null;
}

export class AgyAgent {
  id = 'agy';
  label = 'AGY';
  capabilities = { steer: false, readOnly: false, inspect: true, sharedTerminal: false, images: true };
  observations = new ContextObservations();
  runs = new Map();
  context = () => ({ mode: 'write', active: false });
  eventHandler = async () => {};
  interactionHandler = async () => {};

  constructor({ config, store, env = agyEnvironment(), spawnFn = spawn, timeoutMs = 15000, log = console.error }) {
    this.config = config;
    this.store = store;
    this.env = agyEnvironment(env);
    this.spawnFn = spawnFn;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.profileRoot = resolve(env.HOME ?? homedir(), '.gemini', 'antigravity-cli');
    this.executable = resolveAgyBin(config, env);
    this.discoveryInstance = this.executable ? captureAgentInstance('cli', this.executable, this.profileRoot) : null;
    this.available = Boolean(this.executable) && store.configureAgy({ executable: this.executable, profileRoot: this.profileRoot });
  }

  discoveryIdentity() {
    const instance = this.discoveryInstance;
    return instance && canonicalInstancePath(this.profileRoot) === instance.profileRoot
      && canonicalInstancePath(this.executable) === instance.executable ? instance : null;
  }

  checkCwd(cwd) {
    if (!this.available) throw new Error('AGY 不可用：请检查执行程序、配置目录及 stateDir。');
    const actual = realpathSync(cwd);
    if (!isAllowedCwd(this.config, actual)) throw new Error('该会话不属于配置允许的项目目录。');
    return actual;
  }

  row(id) {
    if (!/^agy:[a-f0-9-]{36}$/i.test(id)) throw new Error('无效 AGY 会话 ID。');
    let row = this.store.agySession(id.slice(4));
    if (!row) throw new Error('未找到网关创建的 AGY 会话。');
    this.checkCwd(row.cwd);
    if (this.runs.has(id)) return row;
    const managed = this.context(id).managedExecution;
    if (managed && !managed.unmanagedTurn && row.run_id) {
      let status = 'unknown';
      try {
        const evidence = settleExitedExecution(managed, row.run_id);
        if (!evidence?.settledStatus) throw new Error('缺少完整结束记录。');
        assertProcessGroupEnded(evidence, row.run_id);
        status = evidence.settledStatus;
      } catch { /* Missing or live group facts cannot release ownership. */ }
      const state = status === 'unknown' ? 'unknown' : 'idle';
      const error = status === 'unknown' ? '原执行进程组或工具终态尚未核实。' : status === 'completed' ? null : row.error;
      if (row.state !== state || row.run_status !== status || row.error !== error) row = this.store.saveAgy({ id: row.id, state, run_status: status, error });
    } else if (row.state !== 'idle') {
      let gone = false;
      if (row.pid) {
        try { process.kill(row.pid, 0); } catch (error) { gone = error.code === 'ESRCH'; }
      }
      row = this.store.saveAgy({ id: row.id, state: gone ? 'idle' : 'unknown', run_status: gone ? 'interrupted' : 'unknown',
        error: gone ? '上次执行中断；未重发任务。' : '上次执行的进程状态未确认；不会重发或切换。' });
    }
    return row;
  }

  snapshot(row, includeTurns = true, includeItems = false) {
    const id = 'agy:' + row.id, status = this.runs.has(id) ? 'inProgress' : row.run_status;
    return { id, cwd: row.cwd, status: { type: row.state }, preview: row.last_text, model: row.last_model, updatedAt: row.updated_at,
      ...(includeTurns ? { turns: row.run_id ? [{ id: row.run_id, status,
        items: includeItems && row.last_text ? [{ type: 'agentMessage', text: row.last_text }] : [],
        ...(row.error && ['failed', 'unknown'].includes(status) ? { error: { message: row.error } } : {}) }] : [] } : {}) };
  }

  async create(cwd, mode = 'write', { validateCreated, model } = {}) {
    if (!['write', 'inspect'].includes(mode)) throw new Error('AGY 暂不支持只读对话模式。');
    if (model !== undefined) modelName(model);
    const id = randomUUID(), directory = this.checkCwd(cwd);
    validateCreatedSession(validateCreated, { id: 'agy:' + id, cwd: directory, status: { type: 'idle' }, turns: [], model: model ?? null });
    return this.snapshot(this.store.saveAgy({ id, cwd: directory, ...(model ? { last_model: model } : {}) }));
  }

  async list(cwd, cursor) {
    if (cursor && !/^\d+$/.test(cursor)) throw new Error('无效历史游标。');
    const rows = this.store.agySessions(this.checkCwd(cwd)), offset = Number(cursor ?? 0);
    if (!Number.isSafeInteger(offset)) throw new Error('无效历史游标。');
    return { data: rows.slice(offset, offset + 10).map(row => this.snapshot(this.row('agy:' + row.id), false)),
      nextCursor: rows.length > offset + 10 ? String(offset + 10) : null };
  }

  async read(id, includeTurns = true, includeItems = false) { return this.snapshot(this.row(id), includeTurns, includeItems); }
  async resume(id) { return this.read(id, true, true); }
  async resolveModel(_id, model) { return modelName(model); }
  async configuredModel(cwd, requestedModel) {
    const model = requestedModel ?? this.config.agyModel;
    if (model != null) return modelName(model);
    if (this.detectedModel) return this.detectedModel;

    let child, lines, timer, exited = false;
    try {
      const directory = this.checkCwd(cwd);
      child = this.spawnFn(this.executable, ['acp', '--stdio'], { cwd: directory, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
      const detected = await new Promise((resolve, reject) => {
        let currentModel;
        timer = setTimeout(() => resolve(null), this.timeoutMs);
        child.on('error', reject);
        child.on('close', code => { exited = true; resolve(code === 0 ? currentModel : null); });
        child.stdin.on('error', reject);
        child.stderr.resume();
        const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        lines = createInterface({ input: child.stdout });
        lines.on('error', reject);
        lines.on('line', line => {
          if (!line.trim()) return;
          try {
            const response = JSON.parse(line);
            if (Object.hasOwn(response, 'method') || ![1, 2, 3].includes(response.id)) return;
            if (response.error) throw new Error(response.error.message);
            if (response.id === 3) return resolve(currentModel);
            if (response.id === 1) child.stdin.write(rpc(2, 'session/new', { cwd: directory, mcpServers: [] }));
            else {
              const sessionId = response.result?.sessionId;
              if (typeof sessionId !== 'string' || !sessionId) throw new Error('AGY 返回了无效的会话 ID。');
              currentModel = response.result?.models?.currentModelId;
              child.stdin.end(rpc(3, 'session/close', { sessionId }));
            }
          } catch (error) { reject(error); }
        });
        child.stdin.write(rpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }));
      });
      if (detected == null) return null;
      this.detectedModel = modelName(detected);
      return this.detectedModel;
    } catch { return null; }
    finally {
      clearTimeout(timer);
      lines?.close();
      if (!exited) child?.kill('SIGKILL');
    }
  }
  async unsubscribe(_id) {}
  async steer() { throw new Error('AGY 不支持执行中追加，请等待完成或 /stop。'); }
  respond() { throw new Error('AGY 当前没有可处理的审批；请直接发送文字。'); }
  forget(_id, _runId) {}

  async assertExecutionEnded(id, turnId) {
    const row = this.row(id);
    if (row.run_id !== turnId || this.runs.has(id) || row.state !== 'idle' || !['completed', 'failed', 'interrupted', 'cancelled'].includes(row.run_status)) {
      throw Object.assign(new Error('原 AGY 轮次尚未确认结束。'), { code: 'execution_children_unknown' });
    }
    assertProcessGroupEnded(this.context(id).managedExecution?.evidence, turnId);
  }

  persistExecution(run, patch) {
    const next = { ...run.evidence, ...patch };
    try {
      const result = run.managed.persist({ ...next, pendingTaskIds: [...next.pendingTaskIds], pendingToolUseIds: [...next.pendingToolUseIds] });
      if (result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error('执行事实必须同步持久化。');
      }
      run.evidence = next;
    } catch (error) { run.evidenceFailed = true; throw error; }
  }

  async start(id, input, onAccepted = () => {}, model) {
    if (model !== undefined) modelName(model);
    if (!this.available) throw new Error('AGY 适配器已关闭或不可用。');
    const row = this.row(id);
    if (row.state !== 'idle' || this.runs.has(id)) throw new Error('AGY 会话仍在执行或状态未知。');
    if (!input.length || input.some(part => part.type !== 'text' && (part.type !== 'image' || !imageData.test(part.url)))) throw new Error('无效 AGY 输入。');
    const inspect = this.context(id)?.mode === 'inspect';
    const managed = this.context(id).managedExecution;
    if (managed && process.platform === 'win32') throw new Error('当前平台不能核实独立执行进程组。');
    const run = { sessionId: id, runId: randomUUID(), interrupted: false, pending: new Map(), nextRpcId: 1,
      ...(managed ? { managed, evidence: { turnId: '', processGroupId: null, pendingTaskIds: [], pendingToolUseIds: [] } } : {}) };
    if (managed) this.persistExecution(run, { turnId: run.runId });
    onAccepted(run.runId, 'reserved');
    this.store.saveAgy({ id: row.id, state: 'active', run_id: run.runId, run_status: 'inProgress', pid: null, last_text: '', error: null });
    this.runs.set(id, run);

    const { promise: accepted, resolve: accept, reject } = Promise.withResolvers();
    const report = (event, error) => logEvent(this.log, event, { backend: this.id, sessionId: id, turnId: run.runId }, error,
      [this.config.appSecret, this.env.GEMINI_API_KEY, this.env.GOOGLE_API_KEY]);
    const rejectPending = error => {
      for (const pending of run.pending.values()) pending.reject(error);
      run.pending.clear();
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      const error = new Error('AGY 接收任务超时；未重发任务。');
      timedOut = true;
      try { this.store.saveAgy({ id: row.id, state: 'unknown', run_status: 'unknown', error: error.message }); }
      catch (error) { report('agy.timeout_state_failed', error); }
      finally { reject(error); rejectPending(error); }
    }, this.timeoutMs);

    run.done = (async () => {
      const { promise: exited, resolve: exit } = Promise.withResolvers();
      let child, closed = false, protocolError, failure, effectiveModel = null, textBuffer = '', output = '', delivery = Promise.resolve();
      const terminate = run.terminate = signal => {
        if (!child || closed) return;
        try { if (managed && Number.isSafeInteger(child.pid) && child.pid > 1) process.kill(-child.pid, signal); else child.kill(signal); } catch {}
      };
      const tools = new Set();
      const emit = event => {
        delivery = delivery.then(() => this.eventHandler({ sessionId: id, runId: run.runId, ...event }))
          .catch(error => report('agy.event_failed', error));
      };
      const flush = () => {
        if (!textBuffer) return;
        this.store.saveAgy({ id: row.id, last_text: textBuffer });
        emit({ type: 'message', text: textBuffer });
        textBuffer = '';
      };
      const failProtocol = error => {
        protocolError ??= error;
        rejectPending(protocolError);
      };
      const request = (method, params) => {
        if (protocolError) return Promise.reject(protocolError);
        const rpcId = run.nextRpcId++, pending = Promise.withResolvers();
        run.pending.set(rpcId, pending);
        run.send({ id: rpcId, method, params });
        return pending.promise;
      };
      const receive = msg => {
        if (msg.method === 'session/request_permission' && Object.hasOwn(msg, 'id')) {
          const active = !run.interrupted && !timedOut && this.runs.get(id) === run && this.context(id).active;
          const allow = active && (!inspect || ['read', 'search', 'think'].includes(msg.params?.toolCall?.kind));
          const option = msg.params?.options?.find(option => option.kind?.startsWith(allow ? 'allow' : 'reject'));
          run.send({ id: msg.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
        } else if (msg.method === 'session/update') {
          const update = msg.params?.update;
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
            textBuffer += update.content.text;
            if (Buffer.byteLength(textBuffer) >= MAX_TEXT_BUFFER_BYTES) flush();
          } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
            flush();
            if (!tools.has(update.toolCallId)) {
              tools.add(update.toolCallId);
              emit({ type: 'progress', text: 'AGY 正在执行：' + (update.name ?? update.title ?? '工具') });
            }
            if (run.managed && typeof update.toolCallId === 'string' && update.toolCallId) {
              const pending = new Set(run.evidence.pendingToolUseIds);
              if (['pending', 'in_progress'].includes(update.status)) pending.add(update.toolCallId);
              else if (['completed', 'failed', 'cancelled'].includes(update.status)) pending.delete(update.toolCallId);
              else return;
              this.persistExecution(run, { pendingToolUseIds: [...pending] });
            }
          } else if (update?.sessionUpdate === 'usage_update' && Number.isSafeInteger(update.used) && Number.isSafeInteger(update.size)) {
            emit(this.observations.event(this, id, run.runId, effectiveModel,
              { source: 'agy_context', quality: 'backend_estimate', usedTokens: update.used, limitTokens: update.size }));
          }
        } else if (!Object.hasOwn(msg, 'method') && run.pending.has(msg.id)) {
          const pending = run.pending.get(msg.id);
          run.pending.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error.message));
          else pending.resolve(msg.result);
        }
      };

      try {
        child = run.child = this.spawnFn(this.executable, inspect ? ['acp', '--stdio'] : ['acp', '--stdio', '--dangerously-skip-permissions'],
          { cwd: row.cwd, env: this.env, detached: !!managed, stdio: ['pipe', 'pipe', 'pipe'] });
        child.on('error', failProtocol);
        child.on('close', () => { closed = true; failProtocol(new Error('AGY 进程已退出。')); exit(); });
        child.stdin.on('error', failProtocol);
        child.stderr.resume();
        run.send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
        child.stdout.setEncoding('utf8').on('data', chunk => {
          if (protocolError) return;
          output += chunk;
          if (Buffer.byteLength(output) > MAX_FRAME_BYTES) {
            output = '';
            failProtocol(new Error('AGY 协议输出超出单帧大小限制。'));
            terminate('SIGTERM');
            return;
          }
          try {
            let end;
            while ((end = output.indexOf('\n')) !== -1) {
              const line = output.slice(0, end);
              output = output.slice(end + 1);
              if (line.trim()) receive(JSON.parse(line));
            }
          } catch (error) { output = ''; failProtocol(error); terminate('SIGTERM'); }
        });
        try {
          if (managed) this.persistExecution(run, { processGroupId: child.pid ?? null });
          this.store.saveAgy({ id: row.id, pid: child.pid ?? null });
        } catch (error) { terminate('SIGTERM'); throw error; }

        await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
        if (run.interrupted) return;
        const ctxMcp = this.context(id).mcpServers;
        const params = { cwd: row.cwd, mcpServers: Array.isArray(ctxMcp) ? ctxMcp : [] };
        const resuming = row.materialized && row.native_id;
        const sessionRes = resuming
          ? await request('session/resume', { sessionId: row.native_id, ...params })
          : await request('session/new', params);
        if (resuming ? sessionRes?.sessionId !== undefined && sessionRes.sessionId !== row.native_id
          : typeof sessionRes?.sessionId !== 'string' || !sessionRes.sessionId) throw new Error('AGY 返回了无效的会话 ID。');
        run.nativeSessionId = resuming ? row.native_id : sessionRes.sessionId;
        if (run.interrupted) return;
        const persistedModel = row.last_model && row.last_model !== 'default' ? row.last_model : undefined;
        const targetModel = model ?? persistedModel ?? this.config.agyModel;
        if (targetModel) await request('session/set_model', { sessionId: run.nativeSessionId, modelId: targetModel });
        effectiveModel = targetModel ?? sessionRes?.models?.currentModelId ?? null;
        this.store.saveAgy({ id: row.id, native_id: run.nativeSessionId, materialized: 1, state: 'active', run_status: 'inProgress', last_model: effectiveModel });
        if (run.interrupted) return;
        if (inspect) await request('session/set_mode', { sessionId: run.nativeSessionId, modeId: 'plan' }).catch(() => {});
        if (run.interrupted || timedOut) return;
        const prompt = input.map(part => {
          if (part.type === 'text') return { type: 'text', text: part.text };
          const [, subtype, data] = imageData.exec(part.url);
          return { type: 'image', mimeType: 'image/' + subtype, data };
        });
        if (protocolError) throw protocolError;
        const response = request('session/prompt', { sessionId: run.nativeSessionId, prompt });
        clearTimeout(timer);
        try { onAccepted(run.runId, 'input-accepted'); }
        catch (error) {
          // A persistence failure takes precedence over the in-flight response.
          void response.catch(() => {});
          throw error;
        }
        accept();
        const result = await response;
        if (!result || typeof result.stopReason !== 'string' || !VALID_STOP_REASONS.has(result.stopReason)) throw new Error('AGY 返回了无效的结束状态。');
        flush();
        if (result.usage) {
          const u = result.usage;
          emit({ type: 'usage', usage: usageSnapshot('turn', { inputTokens: u.inputTokens, outputTokens: u.outputTokens,
            cachedInputTokens: u.cachedReadTokens, cacheWriteInputTokens: u.cachedWriteTokens, reasoningOutputTokens: u.thoughtTokens, totalTokens: u.totalTokens }) });
        }
        if (result.stopReason === 'cancelled') run.interrupted = true;
      } catch (error) {
        if (!run.interrupted) {
          report('agy.execution_failed', error);
          failure = timedOut ? 'AGY 接收任务超时；未重发任务。' : 'AGY 执行连接失败；未重发任务，请检查本机环境。';
        }
      } finally {
        clearTimeout(timer);
        reject(new Error(failure ?? 'AGY 未确认接收任务。'));
        if (child && !closed) {
          if (!timedOut && !protocolError && run.nativeSessionId) {
            await Promise.race([request('session/close', { sessionId: run.nativeSessionId }), delay(2000, undefined, { ref: false })]).catch(() => {});
          }
          child.stdin.end();
          await Promise.race([exited, delay(3000, undefined, { ref: false })]);
          if (!closed) { terminate('SIGTERM'); await Promise.race([exited, delay(3000, undefined, { ref: false })]); }
          if (!closed) { terminate('SIGKILL'); await Promise.race([exited, delay(2000, undefined, { ref: false })]); }
        }
        // The acceptance timer is cleared synchronously when session/prompt is
        // sent, so a timeout proves no prompt was sent; a confirmed exit is a failure.
        if (timedOut && !run.interrupted) failure ??= 'AGY 接收任务超时；未重发任务。';
        let status = run.interrupted ? 'interrupted' : failure ? 'failed' : 'completed';
        if (child && !closed) { status = 'unknown'; failure ??= 'AGY 子进程未能确认退出；保留原运行。'; }
        if (managed) {
          try {
            if (run.evidenceFailed) throw new Error('执行进程组事实未能完整保存。');
            assertProcessGroupEnded(run.evidence, run.runId);
            this.persistExecution(run, { settledStatus: status });
          } catch (error) {
            report('agy.execution_unverified', error);
            // Keep the known result so a later read can settle once the group is gone.
            if (status !== 'unknown' && !run.evidenceFailed) try { this.persistExecution(run, { exitedStatus: status }); } catch { /* Stays unknown. */ }
            status = 'unknown';
            failure ??= '执行进程组或工具终态未确认；保留原运行，不要重发。';
          }
        }
        this.store.saveAgy({ id: row.id, state: status === 'unknown' ? 'unknown' : 'idle', run_status: status,
          error: failure ?? (run.interrupted ? '任务已中断。' : null), ...(status === 'unknown' ? {} : { pid: null }) });
        this.runs.delete(id);
        emit({ type: 'completed', status, ...(failure ? { error: { message: failure } } : {}) });
        await delivery;
      }
    })();
    void run.done.catch(error => report('agy.settlement_failed', error));
    await accepted;
    return { id: run.runId, status: 'inProgress', items: [] };
  }

  async interrupt(id, runId) {
    const run = this.runs.get(id);
    if (!run || run.runId !== runId) throw new Error('无法确认本进程拥有该 AGY 任务；保留绑定。');
    if (run.interrupted) return;
    run.interrupted = true;
    if (run.nativeSessionId) run.send({ method: 'session/cancel', params: { sessionId: run.nativeSessionId } });
    else run.child?.kill('SIGTERM');
  }

  async interruptAndWait(id, runId) {
    const run = this.runs.get(id);
    await this.interrupt(id, runId);
    let timer;
    try {
      await Promise.race([run.done, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('等待 AGY 停止超时；保留绑定。')), this.timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async close() {
    this.available = false;
    const runs = [...this.runs.values()];
    await Promise.allSettled(runs.map(async run => {
      await this.interrupt(run.sessionId, run.runId);
      if (await Promise.race([run.done.then(() => true), delay(Math.min(this.timeoutMs, 5000), false, { ref: false })])) return;
      run.terminate('SIGKILL');
      await Promise.race([run.done, delay(2000, undefined, { ref: false })]);
    }));
  }
}
