import { policyFlux } from '../tool-policy.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PiRpc } from './pi-rpc.mjs';
import { PiMcp } from './pi-mcp.mjs';
import { Flux, FluxError } from '../flux.mjs';
import { projectQuery } from '../readonly.mjs';
import { isAllowedCwd } from '../config.mjs';
import { modelName } from './model.ts';

const modelId = model => model?.provider && model?.id ? `${model.provider}/${model.id}` : null;

export function piEnvironment(env = process.env) {
  const keys = ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL', 'PI_CODING_AGENT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
    'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'XAI_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'CEREBRAS_API_KEY', 'ZAI_API_KEY'];
  return { ...Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]])), PI_OFFLINE: '1' };
}

export class PiAgent {
  id = 'pi'; label = 'pi';
  capabilities = { steer: true, readOnly: true, sharedTerminal: false, images: true };
  context = () => ({ active: false, mode: 'write' });
  markRead = () => {};
  eventHandler = async () => {};
  interactionHandler = async () => {};
  clients = new Map();
  constructor({ config, store, env = piEnvironment(), flux = new Flux(), mcpServers = {}, extraTools = [], requireMcpResult = false, timeoutMs = 15000, rpcFactory = (args, options) => new PiRpc(process.execPath, args, options) }) {
    Object.assign(this, { config, store, env, flux, timeoutMs, rpcFactory });
    this.mcp = new PiMcp(mcpServers, extraTools);
    this.requireMcpResult = requireMcpResult;
    this.agentDir = resolve(env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? homedir(), '.pi', 'agent'));
    this.sessionDir = resolve(store.dir, 'pi-sessions');
    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    this.available = store.configurePi({ version: '0.87.1', agentDir: this.agentDir, sessionDir: this.sessionDir });
  }
  checkCwd(cwd) {
    if (!this.available) throw new Error('pi 不可用：适配器已关闭或配置目录变化，请检查 stateDir。');
    if (!isAllowedCwd(this.config, cwd)) throw new Error('该会话不属于配置允许的项目目录。');
    return realpathSync(cwd);
  }
  row(id) {
    if (!/^pi:[a-f0-9-]{36}$/i.test(id)) throw new Error('无效 pi 会话 ID。');
    let row = this.store.piSession(id.slice(3));
    if (!row) throw new Error('未找到网关创建的 pi 会话；不接入外部历史或活动终端。');
    this.checkCwd(row.cwd);
    if (row.mode === 'read') this.markRead(id);
    if (!this.clients.has(id) && (row.state !== 'idle' || row.pid)) {
      let gone = false;
      if (row.pid) { try { process.kill(row.pid, 0); } catch (error) { gone = error.code === 'ESRCH'; } }
      row = this.store.savePi({ id: row.id, state: gone ? 'idle' : 'unknown', run_status: gone ? 'interrupted' : 'unknown', ...(gone ? { pid: null } : {}), error: '上次执行未正常关闭；不会重发或接管未知进程。' });
    }
    return row;
  }
  snapshot(row, turns = true, items = false) {
    return { id: `pi:${row.id}`, cwd: row.cwd, status: { type: row.state }, preview: row.last_text, model: row.last_model, updatedAt: row.updated_at,
      ...(turns ? { turns: row.run_id ? [{ id: row.run_id, status: row.state !== 'idle' ? 'inProgress' : row.run_status, items: items && row.last_text ? [{ type: 'agentMessage', text: row.last_text }] : [] }] : [] } : {}),
    };
  }
  async create(cwd, mode = 'write') {
    if (!['write', 'read'].includes(mode)) throw new Error('无效 pi 会话模式。');
    const row = this.store.savePi({ id: randomUUID(), cwd: this.checkCwd(cwd), mode });
    if (mode === 'read') this.markRead(`pi:${row.id}`);
    const policy=this.toolPolicy?.(row.cwd,mode);if(policy)this.saveToolPolicy?.(`pi:${row.id}`,policy);
    return this.snapshot(row);
  }
  async list(cwd, cursor) {
    if (cursor !== undefined && !/^\d+$/.test(cursor)) throw new Error('无效历史游标。');
    const offset = Number(cursor ?? 0);
    if (!Number.isSafeInteger(offset)) throw new Error('无效历史游标。');
    const rows = this.store.piSessions(this.checkCwd(cwd));
    return { data: rows.slice(offset, offset + 10).map(row => this.snapshot(this.row(`pi:${row.id}`), false)), nextCursor: rows.length > offset + 10 ? String(offset + 10) : null };
  }
  async read(id, turns = true, items = false) { return this.snapshot(this.row(id), turns, items); }
  async resume(id) {
    const row = this.row(id);
    if (row.state !== 'idle' && !this.clients.has(id)) throw new Error('pi 上次进程状态未确认；不能自动恢复或重发。');
    // Loading does not prompt a model, and verifies the original file before use.
    await this.client(id);
    return this.read(id, true, true);
  }
  async resolveModel(id, value) {
    modelName(value);
    const entry = await this.client(id);
    const { models } = await entry.rpc.request('get_available_models');
    const exact = models.find(model => modelId(model) === value);
    if (exact) return modelId(exact);
    const matches = models.filter(model => model.id === value);
    if (matches.length !== 1) throw new Error(matches.length ? 'pi 模型名称重复，请使用 provider/model 完整名称。' : 'pi 模型不存在或未配置认证，请使用本机可用的 model 或 provider/model。');
    return modelId(matches[0]);
  }
  emit(event) { void this.eventHandler(event).catch(() => {}); }
  async client(id) {
    // Read sessions never connect to task-configured MCP servers.
    const initial = this.row(id);
    if (initial.mode !== 'read') await this.mcp.open();
    const prior = this.clients.get(id);
    if (prior) { await prior.ready; return prior; }
    const row = this.row(id);
    if (row.state !== 'idle') throw new Error('pi 会话仍在执行或状态未知。');
    if (row.materialized && (!row.session_file || !existsSync(row.session_file))) throw new Error('pi 原会话文件缺失；未创建替代会话。');
    if (row.session_file && existsSync(row.session_file) && dirname(realpathSync(row.session_file)) !== realpathSync(this.sessionDir)) throw new Error('pi 会话文件超出网关目录。');
    const policy=this.toolPolicy?.(row.cwd,row.mode,id);
    const entry = { policy, run: null, tools: new Map(), closing: false };
    this.clients.set(id, entry);
    const options = { cwd: row.cwd, agentDir: this.agentDir, sessionDir: this.sessionDir, id: row.id, mode: row.mode, fluxEnabled:policy?.fluxEnabled??true,
      mcpTools: row.mode === 'read' ? [] : this.mcp.definitions,
      ...(row.session_file && existsSync(row.session_file) ? { file: row.session_file } : {}),
      // Restoring an existing session preserves its saved model.
      ...(!row.materialized ? { provider: this.config.piProvider, model: this.config.piModel } : {}),
    };
    let readyResolve, readyReject;
    const toolReady = new Promise((ok, fail) => { readyResolve = ok; readyReject = fail; });
    const timer = setTimeout(() => readyReject(new Error('pi 启动权限校验超时；未提交任务。')), this.timeoutMs);
    entry.rpc = this.rpcFactory([fileURLToPath(new URL('./pi-worker.mjs', import.meta.url)), JSON.stringify(options)], {
      cwd: row.cwd, env: this.env, timeoutMs: this.timeoutMs,
      event: event => this.event(id, entry, event),
      ipc: message => {
        if (message?.type === 'god_ready') {
          const expected = row.mode === 'read' ? (options.fluxEnabled?['project_query', 'flux_skill', 'flux']:['project_query']) : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', ...options.mcpTools.map(t => t.name)];
          if (!Array.isArray(message.tools) || message.tools.length !== expected.length || expected.some(name => !message.tools.includes(name))) readyReject(new Error('pi 工具权限未生效；未提交任务。'));
          else readyResolve();
        } else void this.tool(id, entry, message).catch(() => entry.rpc.fail());
      },
      exited: () => {
        readyReject(new Error('pi 启动或运行进程已退出。'));
        this.forget(id);
        if (entry.run) this.complete(id, entry, entry.closing ? 'interrupted' : 'failed', 'pi 进程退出；未重发任务。');
        if (this.clients.get(id) === entry) {
          this.clients.delete(id);
          this.store.savePi({ id: row.id, state: 'idle', pid: null });
        }
      },
    });
    this.store.savePi({ id: row.id, pid: entry.rpc.child.pid ?? null });
    entry.ready = (async () => {
      try {
        await toolReady;
        const state = await entry.rpc.request('get_state');
        if (state.sessionId !== row.id || !state.sessionFile || dirname(resolve(state.sessionFile)) !== this.sessionDir || state.isStreaming) throw new Error('pi 恢复身份或状态不匹配。');
        this.store.savePi({ id: row.id, session_file: state.sessionFile, last_model: modelId(state.model) });
      } catch (error) { await entry.rpc.close(); throw error; }
      finally { clearTimeout(timer); }
    })();
    await entry.ready;
    return entry;
  }
  event(id, entry, event) {
    if (this.clients.get(id) !== entry || !entry.run) return;
    const run = entry.run;
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const text = (event.message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
      if (['error', 'aborted'].includes(event.message.stopReason)) {
        run.status = event.message.stopReason === 'aborted' ? 'interrupted' : 'failed';
        if (run.status === 'failed' && /timeout|timed out|超时/i.test(event.message.errorMessage ?? '')) { run.error = 'pi 模型接口响应超时；未自动重试。请检查接口可用性，或切换后端。'; run.failureCode = 'provider_timeout'; }
      }
      if (text) { this.store.savePi({ id: id.slice(3), last_text: text }); this.emit({ type: 'message', sessionId: id, runId: run.id, text }); }
    } else if (event.type === 'tool_execution_start') this.emit({ type: 'progress', sessionId: id, runId: run.id, text: `pi 正在执行：${event.toolName}` });
    else if (event.type === 'agent_settled') this.complete(id, entry, run.status ?? 'completed', run.error);
  }
  complete(id, entry, status, error) {
    const run = entry.run;
    if (!run) return;
    if (status === 'completed' && this.requireMcpResult && !run.mcpSucceeded) { status = 'failed'; error = 'pi 未成功读取 MCP 数据，未将本次输出视为完整报告。'; }
    entry.run = null; this.forget(id, run.id);
    const row = this.store.piSession(id.slice(3));
    this.store.savePi({ id: row.id, state: 'idle', run_status: status, materialized: row.session_file && existsSync(row.session_file) ? 1 : row.materialized, error: error ?? (status === 'failed' ? 'pi 模型执行失败；请检查本机模型配置。' : null) });
    this.emit({ type: 'completed', sessionId: id, runId: run.id, status, ...(error || status === 'failed' ? { error: { message: error ?? 'pi 模型执行失败；未重发任务。', ...(run.failureCode ? { code: run.failureCode } : {}) } } : {}) });
  }
  input(input) {
    if (!Array.isArray(input) || !input.length || input.some(p => p.type !== 'text' && p.type !== 'image')) throw new Error('无效 pi 输入。');
    const images = input.filter(p => p.type === 'image').map(p => {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+=*)$/.exec(p.url);
      if (!match) throw new Error('无效 pi 图片。');
      return { type: 'image', mimeType: match[1], data: match[2] };
    });
    return { message: input.filter(p => p.type === 'text').map(p => p.text).join('\n'), ...(images.length ? { images } : {}) };
  }
  async start(id, input, accepted = () => {}, model) {
    if (model !== undefined) modelName(model);
    const payload = this.input(input), row = this.row(id);
    if (!this.context(id).active || row.state !== 'idle') throw new Error('pi 会话未绑定、仍在执行或状态未知。');
    let entry;
    try { entry = await this.client(id); }
    catch (error) {
      // No god_begin/prompt has been sent by this start invocation.
      throw Object.assign(error, { status: 'failed', submitted: false, failureCode: 'preparation_failed' });
    }
    if (!this.context(id).active || entry.closing || entry.run || entry.preparing || this.store.piSession(row.id).state !== 'idle') throw new Error('pi 会话已失效或仍在执行。');
    entry.preparing = true;
    try {
      if (model) {
        const separator = model.indexOf('/');
        if (separator <= 0 || separator === model.length - 1) throw new Error('pi 模型需要 provider/model 完整名称。');
        const chosen = await entry.rpc.request('set_model', { provider: model.slice(0, separator), modelId: model.slice(separator + 1) });
        if (modelId(chosen) !== model) throw new Error('pi 未确认指定模型，未提交任务。');
        this.store.savePi({ id: row.id, last_model: model });
      }
      if (!this.context(id).active || entry.closing || this.clients.get(id) !== entry) throw new Error('pi 会话已失效，未提交任务。');
    } catch (error) {
      if (!error.rejected) {
        // A timed-out native set_model can still finish after a later prompt.
        // Fence that worker by confirming its exit before this session is reusable.
        entry.closing = true;
        this.store.savePi({ id: row.id, state: 'unknown', last_model: null });
        entry.rpc.fail();
        await entry.rpc.close();
      }
      // No prompt or begin token was sent; preserve that evidence for every caller.
      throw Object.assign(error, { status: 'failed', submitted: false, failureCode: 'preparation_failed' });
    }
    finally { entry.preparing = false; }
    const run = { id: randomUUID() }; entry.run = run;
    this.store.savePi({ id: row.id, state: 'active', run_id: run.id, run_status: 'inProgress', last_text: '', error: null });
    accepted(run.id);
    try { await entry.rpc.control('god_begin', { runId: run.id }); await entry.rpc.request('prompt', payload); }
    catch (error) {
      if (entry.run === run) {
        if (error.rejected) {
          try { await entry.rpc.control('god_release', { runId: run.id }); this.complete(id, entry, 'failed'); }
          catch { if (entry.run === run) this.store.savePi({ id: row.id, state: 'unknown', run_status: 'unknown' }); }
        }
        else this.store.savePi({ id: row.id, state: 'unknown', run_status: 'unknown' });
      }
      throw error;
    }
    return { id: run.id, status: 'inProgress', items: [] };
  }
  async steer(id, runId, input, accepted = () => {}) {
    const payload = this.input(input), entry = this.clients.get(id);
    if (!this.context(id).active || entry?.run?.id !== runId || entry.closing) throw new Error('pi 当前任务已结束或不可追加。');
    accepted(runId);
    await entry.rpc.control('god_steer', { ...payload, runId });
  }
  async interrupt(id, runId) { return this.interruptAndWait(id, runId); }
  async interruptAndWait(id, runId) {
    const entry = this.clients.get(id);
    if (!entry || (entry.run && entry.run.id !== runId)) throw new Error('pi 任务不属于当前网关或状态未确认。');
    if (!entry.run) return;
    entry.run.status = 'interrupted';
    this.forget(id, runId);
    await entry.rpc.request('clear_queue');
    await entry.rpc.request('abort');
    if (entry.run) {
      const state = await entry.rpc.request('get_state');
      if (state.isStreaming || state.isCompacting || state.pendingMessageCount) throw new Error('pi 停止尚未确认。');
      // A begin acknowledgement may have been lost before any prompt was sent.
      // No agent_settled event exists in that case; release that exact token.
      await entry.rpc.control('god_release', { runId });
      this.complete(id, entry, 'interrupted');
    }
  }
  async unsubscribe(id) {
    const row = this.row(id), entry = this.clients.get(id);
    if (row.state !== 'idle') throw new Error('pi 任务仍在执行或状态未确认，未解除连接。');
    if (entry) { entry.closing = true; this.forget(id); await entry.rpc.close(); }
    if (!this.clients.size) await this.mcp.close();
  }
  respond() { throw new Error('pi 当前没有可处理的审批；请直接发送文字。'); }
  forget(id, runId) {
    (this.policyClients??this.flux).cancel(id, runId);
    const entry = this.clients.get(id);
    if (entry) for (const [key, request] of entry.tools) if (!runId || request.runId === runId) {
      entry.tools.delete(key); entry.rpc.send({ type: 'god_tool_result', id: key, runId: request.runId, error: '会话或任务已失效。' });
      request.controller?.abort();
    }
  }
  async tool(id, entry, message) {
    if (!message || this.clients.get(id) !== entry) return;
    if (message.type === 'god_tool_cancel') { const task = entry.tools.get(message.id); if (task?.runId === message.runId) { (this.policyClients??this.flux).cancelRequest(task.key); task.controller?.abort(); entry.tools.delete(message.id); } return; }
    if (message.type !== 'god_tool' || typeof message.id !== 'string') return;
    const row = this.store.piSession(id.slice(3)), runId = message.runId;
    const mcp = this.mcp.routes.has(message.name);
    const mode = mcp ? 'write' : 'read';
    const valid = () => this.clients.get(id) === entry && !!runId && entry.run?.id === runId && this.context(id).active && this.context(id).mode === mode && row.mode === mode && !entry.closing;
    if (!valid() || (!mcp && !['project_query', 'flux_skill', 'flux'].includes(message.name)) || entry.tools.has(message.id)) {
      entry.rpc.send({ type: 'god_tool_result', id: message.id, runId, error: '工具调用已失效或不受支持。' }); return;
    }
    const request = { runId, key: `${id}:${runId}:${message.id}`, controller: new AbortController() }; entry.tools.set(message.id, request);
    try {
      this.checkCwd(row.cwd); this.context(id).validate?.(this.snapshot(row));
      let toolFlux=this.flux;
      if (['flux','flux_skill'].includes(message.name)) {
        try { if(entry.policy?.fluxEnabled===false)throw new FluxError('工具未启用。');
          this.policyClients??=policyFlux(this.flux);toolFlux=this.policyClients.forPolicy(this.assertFluxIntegration?.(id,runId,row.cwd)); }
        catch { throw new FluxError('本轮工具未获授权；请核对当前会话和集成设置。'); }
      }
      const result = mcp ? await this.mcp.call(message.name, message.args, request.controller.signal)
        : message.name === 'project_query' ? projectQuery(row.cwd, message.args)
        : message.name === 'flux_skill' ? toolFlux.skill(message.args)
          : await toolFlux.execute(row.cwd, message.args, id, runId, request.key);
      if (!valid() || entry.tools.get(message.id) !== request) return;
      this.context(id).validate?.(this.snapshot(row));
      if (mcp && !result.isError) entry.run.mcpSucceeded = true;
      entry.rpc.send({ type: 'god_tool_result', id: message.id, runId, result });
    } catch (error) {
      if (valid() && entry.tools.get(message.id) === request) entry.rpc.send({ type: 'god_tool_result', id: message.id, runId, error: error instanceof FluxError ? error.message : '项目查询被拒绝或工具执行未确认；请检查参数，不要盲目重发。' });
    } finally { if (entry.tools.get(message.id) === request) entry.tools.delete(message.id); }
  }
  async close() {
    this.available = false; (this.policyClients??this.flux).close();
    await Promise.allSettled([...this.clients].map(async ([id, entry]) => { entry.closing = true; this.forget(id); await entry.rpc.close(); }));
    await this.mcp.close();
  }
}
