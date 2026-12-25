import {ContextObservations} from './context-health.mjs';
import {validateCreatedSession} from './identity.mjs';
import {captureAgentInstance,bundledAgentRoot,canonicalInstancePath} from './identity.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { QUERY_TOOL, projectQueryRoots } from '../readonly.mjs';
import { query, type Query, type Options, type SDKUserMessage, type PermissionResult, type ModelUsage } from '@anthropic-ai/claude-agent-sdk';
import {assertProcessGroupEnded,settleExitedExecution} from '../../packages/god-core/agent-execution.mjs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Agent, AgentInput, AgentSession, AgentEvent, Interaction, Answer, AgentExecutionGroup, ManagedExecution } from './contract.ts';
import { modelName } from './model.ts';
import { logEvent } from '../diagnostics.mjs';
import { isAllowedCwd } from '../config.mjs';
import { usageSnapshot } from '../usage.ts';

type PreToolUseDecision = boolean | { decision?: string; behavior?: string; reason?: string; message?: string };
type PreToolUseHook = (payload: { tool_name: string; tool_input: unknown; tool_use_id?: string; session_id?: string }) => PreToolUseDecision | Promise<PreToolUseDecision>;
type ExtendedAgentContext = ReturnType<Agent['context']> & { preToolUse?: PreToolUseHook };
type Row = { id: string; cwd: string; materialized: number; state: string; run_id: string | null; run_status: string; pid: number | null; last_text: string; last_model: string | null; error: string | null; updated_at: number };
type SessionStore = { markInspectThread(id: string): void; threadMode(id: string): string; configureClaude(identity: unknown): boolean; claudeSession(id: string): Row | undefined; saveClaude(row: Partial<Row> & { id: string }): Row; claudeSessions(cwd: string): Row[] };
type Run = { inputClosed?:boolean; wakeInput?:()=>void; queuedInput?:SDKUserMessage[]; checkpoint?:{uuid:string;consumed:boolean;resolve:()=>void;reject:(error:Error)=>void}; contextQueries?: Promise<void>[]; sessionId: string; runId: string; query?: Query; child?: ChildProcess; exited?: Promise<void>; done?: Promise<void>; interrupting?: Promise<void>; interrupted: boolean; managed?: ManagedExecution; evidence?: AgentExecutionGroup; evidenceFailed?: boolean; taskSnapshot?: string[]; taskEdges?: Set<string>; preToolUse?: PreToolUseHook };
const joinHome = (home: string | undefined) => resolve(home ?? '.', '.claude');
const TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'AskUserQuestion'];
const deny = (message = '会话已失效或请求不受支持。'): PermissionResult => ({ behavior: 'deny', message });

/** True when `name` matches a pattern: exact, `prefix*`, or all tools of an MCP server (`mcp__server`). */
export function toolMatches(patterns: string[], name: string): boolean {
  return patterns.some(pattern => pattern.endsWith('*')
    ? name.startsWith(pattern.slice(0, -1))
    : name === pattern || name.startsWith(`${pattern}__`));
}

// Only explicit runtime/auth variables cross into the subprocess; bot credentials never do.
export function claudeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keys = ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS'];
  return { ...Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]])),
    // Retry transient API failures inside the same turn, never resubmit a task or tool.
    CLAUDE_AGENT_SDK_CLIENT_APP: 'feishu-agent-gateway/0.1.0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_RETRIES: /^[0-3]$/.test(env.CLAUDE_CODE_MAX_RETRIES ?? '') ? env.CLAUDE_CODE_MAX_RETRIES : '2' };
}

export class ClaudeAgent implements Agent {
  observations = new ContextObservations();
  id = 'claude';
  label = 'Claude';
  capabilities = { steer: false, readOnly: false, sharedTerminal: false, images: true, inspect: true };
  available = true;
  context: Agent['context'] = () => ({ mode: 'write', active: false });
  eventHandler: Agent['eventHandler'] = async () => {};
  interactionHandler: Agent['interactionHandler'] = async () => {};
  mcpServers: Record<string, unknown> = {};
  extraTools: string[] = [];
  runs = new Map<string, Run>();
  requests = new Map<string, { sessionId: string; runId: string; resolve: (answer: Answer | null) => void }>();
  config: { projects: Record<string, string>; claudeBin?: string; appSecret?: string };
  log: (line: string) => void;
  store: SessionStore;
  env: NodeJS.ProcessEnv;
  queryFn: typeof query;
  timeoutMs: number;
  backgroundGraceMs: number;
  discoveryInstance: ReturnType<typeof captureAgentInstance>;
  constructor({ config, store, env = claudeEnvironment(), queryFn = query, timeoutMs = 15000, backgroundGraceMs = Math.min(timeoutMs, 3000), mcpServers = {}, extraTools = [], log = console.error }: { config: ClaudeAgent['config']; store: SessionStore; env?: NodeJS.ProcessEnv; queryFn?: typeof query; timeoutMs?: number; backgroundGraceMs?: number; mcpServers?: Record<string, unknown>; extraTools?: string[]; log?: (line: string) => void }) {
    this.config = config; this.store = store; this.env = env; this.queryFn = queryFn; this.timeoutMs = timeoutMs; this.backgroundGraceMs = backgroundGraceMs;
    this.log = log;
    // Scheduled tasks may declare their own MCP servers and tool patterns; interactive sessions pass none.
    this.mcpServers = mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers) ? mcpServers : {};
    this.extraTools = (extraTools ?? []).filter(name => typeof name === 'string' && /^mcp__[\w.*:-]+$/.test(name));
    this.discoveryInstance=captureAgentInstance(config.claudeBin?'cli':'sdk',config.claudeBin??bundledAgentRoot('claude'),resolve(env.CLAUDE_CONFIG_DIR??joinHome(env.HOME)));
    this.available = store.configureClaude({ executable: config.claudeBin ?? 'sdk-bundled', configDir: resolve(env.CLAUDE_CONFIG_DIR ?? joinHome(env.HOME)) });
  }
  discoveryIdentity(){const profile=canonicalInstancePath(resolve(this.env.CLAUDE_CONFIG_DIR??joinHome(this.env.HOME))),entry=this.config.claudeBin?canonicalInstancePath(this.config.claudeBin):bundledAgentRoot('claude');return profile===this.discoveryInstance.profileRoot&&entry===this.discoveryInstance.executable?this.discoveryInstance:null;}
  checkCwd(cwd: string) {
    if (!this.available) throw new Error('Claude 不可用：适配器已关闭或执行路径/配置目录变化，请检查配置并使用匹配的 stateDir。');
    const actual = realpathSync(cwd);
    if (!isAllowedCwd(this.config, actual)) throw new Error('该会话不属于配置允许的项目目录。');
    return actual;
  }
  row(id: string): Row {
    if (!/^claude:[a-f0-9-]{36}$/i.test(id)) throw new Error('无效 Claude 会话 ID。');
    let row = this.store.claudeSession(id.slice(7));
    if (!row) throw new Error('未找到网关创建的 Claude 会话；不支持接入外部活动终端。');
    this.checkCwd(row.cwd);
    const managed = this.context(id).managedExecution;
    if (managed && !managed.unmanagedTurn && row.run_id && !this.runs.has(id)) {
      let evidence = managed.evidence, ended = false;
      try { evidence = settleExitedExecution(managed, row.run_id); if (!evidence?.settledStatus) throw new Error('缺少完整结束记录。'); assertProcessGroupEnded(evidence, row.run_id); ended = true; } catch { /* Missing or live group facts cannot release ownership. */ }
      const state = ended ? 'idle' : 'unknown', status = ended ? evidence!.settledStatus! : 'unknown';
      const error = ended ? (status === 'completed' ? null : row.error) : '原执行进程组或工具终态尚未核实。';
      if (row.state !== state || row.run_status !== status || row.error !== error) row = this.store.saveClaude({ id: row.id, state, run_status: status, error });
    } else if (row.state !== 'idle' && !this.runs.has(id)) {
      let gone = false;
      if (row.pid) { try { process.kill(row.pid, 0); } catch (error) { gone = (error as NodeJS.ErrnoException).code === 'ESRCH'; } }
      row = this.store.saveClaude({ id: row.id, state: gone ? 'idle' : 'unknown', run_status: gone ? 'interrupted' : 'unknown', error: gone ? '上次执行中断；未重发任务。' : '上次执行的进程状态未确认；不会重发或切换。' });
    }
    return row;
  }
  snapshot(row: Row, includeTurns = true, includeItems = false): AgentSession {
    const status = this.runs.has(`claude:${row.id}`) ? 'inProgress' : row.run_status;
    return { id: `claude:${row.id}`, cwd: row.cwd, status: { type: row.state }, preview: row.last_text, model: row.last_model, updatedAt: row.updated_at,
      ...(includeTurns ? { turns: row.run_id ? [{ id: row.run_id, status, items: includeItems && row.last_text ? [{ type: 'agentMessage' as const, text: row.last_text }] : [], ...(row.error && ['failed', 'unknown'].includes(status) ? { error: { message: row.error } } : {}) }] : [] } : {}) };
  }
  async create(cwd: string, mode = 'write', {validateCreated,model}: {validateCreated?: (session: AgentSession) => void;model?:string} = {}) {
    if (!['write', 'inspect'].includes(mode)) throw new Error('Claude 暂不提供只读问答。');
    if(model!==undefined)modelName(model);
    const id=randomUUID(),directory=this.checkCwd(cwd);validateCreatedSession(validateCreated,{id:'claude:'+id,cwd:directory,status:{type:'idle'},turns:[],model:model??null});
    const row = this.store.saveClaude({ id, cwd:directory,...(model?{last_model:model}:{}) });
    if (mode === 'inspect') this.store.markInspectThread(`claude:${row.id}`);
    return this.snapshot(row);
  }
  async list(cwd: string, cursor?: string) {
    if (cursor && !/^\d+$/.test(cursor)) throw new Error('无效历史游标。');
    const rows = this.store.claudeSessions(this.checkCwd(cwd));
    const offset = Number(cursor ?? 0);
    if (!Number.isSafeInteger(offset)) throw new Error('无效历史游标。');
    return { data: rows.slice(offset, offset + 10).map(row => this.snapshot(this.row(`claude:${row.id}`), false)), nextCursor: rows.length > offset + 10 ? String(offset + 10) : null };
  }
  async read(id: string, includeTurns = true, includeItems = false) { return this.snapshot(this.row(id), includeTurns, includeItems); }
  async assertExecutionEnded(id: string, turnId: string) {
    const row = this.row(id);
    if (row.run_id !== turnId || this.runs.has(id) || row.state !== 'idle' || !['completed','failed','interrupted','cancelled'].includes(row.run_status)) throw Object.assign(new Error('原 Claude 轮次尚未确认结束。'), {code:'execution_children_unknown'});
    assertProcessGroupEnded(this.context(id).managedExecution?.evidence, turnId);
  }
  persistExecution(run: Run, patch: Partial<AgentExecutionGroup>) {
    if (!run.managed || !run.evidence) return;
    const next = {...run.evidence, ...patch};
    try {
      const result: unknown = run.managed.persist({...next, pendingTaskIds:[...next.pendingTaskIds], pendingToolUseIds:[...next.pendingToolUseIds]});
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error('执行事实必须同步持久化。');
      }
      run.evidence = next;
    }
    catch (error) { run.evidenceFailed = true; throw error; }
  }
  recordToolExecution(run: Run, sessionId: string, toolUseId: string, started: boolean, backgroundTaskId?: unknown) {
    if (!run.managed) return;
    if (sessionId !== run.sessionId.slice(7) || typeof toolUseId !== 'string' || !toolUseId || this.runs.get(run.sessionId) !== run || (backgroundTaskId !== undefined && (typeof backgroundTaskId !== 'string' || !backgroundTaskId))) {
      run.evidenceFailed = true; throw new Error('工具执行身份无法核实。');
    }
    const pending = new Set(run.evidence!.pendingToolUseIds);
    if (started) pending.add(toolUseId); else pending.delete(toolUseId);
    // A backgrounded Bash returns before its command ends. Persist that known
    // task atomically with the foreground completion, before later SDK events.
    if (typeof backgroundTaskId === 'string') (run.taskEdges ??= new Set<string>()).add(backgroundTaskId);
    this.persistExecution(run, {pendingToolUseIds:[...pending], ...(backgroundTaskId !== undefined ? {pendingTaskIds:[...new Set([...(run.taskSnapshot ?? []), ...run.taskEdges!])]} : {})});
  }
  async resume(id: string) { return this.read(id, true, true); }
  async resolveModel(_id: string, model: string) { return modelName(model); }
  async configuredModel(_cwd: string, requestedModel?: string): Promise<string | null> {
    const value = requestedModel ?? this.env.ANTHROPIC_MODEL;
    if (!value) return null;
    const model = modelName(value), alias = /^(default|sonnet|opus|haiku|opusplan)(\[1m\])?$/.exec(model);
    if (!alias) return model;
    if (['default', 'opusplan'].includes(alias[1])) return null;
    const mapped = this.env[`ANTHROPIC_DEFAULT_${alias[1].toUpperCase()}_MODEL`];
    if (!mapped || /^(default|sonnet|opus|haiku|opusplan)(\[1m\])?$/.test(mapped)) return null;
    return modelName(mapped + (alias[2] && !mapped.endsWith('[1m]') ? alias[2] : ''));
  }
  async unsubscribe(_id: string) {}
  async steer(_id: string, _runId: string, _input: AgentInput[]) { throw new Error('Claude 不支持执行中追加，请等待完成或 /stop。'); }
  async cooperativeYield(id:string,turnId:string) {
    const run=this.runs.get(id);
    if(!run||run.runId!==turnId||run.inputClosed||!run.queuedInput||!run.query||!this.context(id).active)throw new Error('原 Claude 轮次不可协作让出。');
    if(run.checkpoint)throw new Error('原轮次已请求检查点，不重复提交。');
    const uuid=randomUUID();
    let timer:ReturnType<typeof setTimeout>;
    const result=new Promise<void>((resolve,reject)=>{
      run.checkpoint={uuid,consumed:false,resolve,reject};
      timer=setTimeout(()=>reject(new Error('检查点请求接受结果未确认；仅核实原轮次。')),this.timeoutMs);
    });
    run.queuedInput.push({type:'user',uuid,session_id:id.slice(7),parent_tool_use_id:null,message:{role:'user',content:'请在当前受管轮次内协作让出：完成已开始且可结束的工具工作，停止开启新的业务动作，简要说明目标、已完成工作、剩余意图与未知结果，然后结束当前轮次。这不是业务验收通过，不要重放命令或提交外部操作。'}});
    run.wakeInput?.();
    try{await result;}finally{clearTimeout(timer!);}
  }

  forget(id: string, runId?: string) {
    for (const [key, request] of this.requests) if (request.sessionId === id && (!runId || request.runId === runId)) { request.resolve(null); this.requests.delete(key); }
  }
  async observeContext(id: string, run: Run, nativeId: string) {
    if (typeof run.query?.getContextUsage !== 'function') return;
    const basis=this.observations.states.get(id), model=this.store.claudeSession(nativeId)?.last_model ?? null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const u=await Promise.race([run.query.getContextUsage({detail:'summary'}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('context observation timeout')),this.timeoutMs);})]);
      if(this.runs.get(id)!==run || this.observations.states.get(id)!==basis || this.store.claudeSession(nativeId)?.last_model!==model)return;
      await this.emit(this.observations.event(this,id,run.runId,model,{source:'claude_summary',quality:'backend_estimate',usedTokens:u.totalTokens,limitTokens:u.maxTokens}));
    } catch { if(this.runs.get(id)===run && this.observations.states.get(id)===basis)await this.emit(this.observations.event(this,id,run.runId,model)); }
    finally { clearTimeout(timer); }
  }
  async emit(event: AgentEvent) { try { await this.eventHandler(event); } catch { /* Delivery failure must not stop consuming the agent or resubmit work. */ } }
  respond(id: string | number, answer: Answer) {
    const request = this.requests.get(String(id));
    if (!request || !this.context(request.sessionId).active || this.runs.get(request.sessionId)?.runId !== request.runId) throw new Error('请求已过期。');
    this.requests.delete(String(id)); request.resolve(answer);
  }
  allowedInput(name: string, input: Record<string, unknown>, id?: string) {
    if (id && this.store.threadMode(id) === 'inspect') return name === 'mcp__inspection__project_query' && !!input && typeof input === 'object' && !Array.isArray(input);
    const ctxExtra = id ? this.context(id).extraTools : undefined;
    return (TOOLS.includes(name) || toolMatches(this.extraTools, name) || toolMatches(ctxExtra ?? [], name)) && !!input && typeof input === 'object' && !Array.isArray(input);
  }
  async evaluatePreToolUse(run: Run, toolName: string, toolInput: unknown, toolUseId?: string): Promise<{ allowed: boolean; reason?: string }> {
    const ctx = this.context(run.sessionId) as ExtendedAgentContext;
    const hooks = [run.preToolUse, ctx.preToolUse].filter((fn, idx, arr): fn is PreToolUseHook => typeof fn === 'function' && arr.indexOf(fn) === idx);
    for (const hook of hooks) {
      let verdict: PreToolUseDecision;
      try {
        verdict = await hook({ tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId, session_id: run.sessionId });
      } catch {
        return { allowed: false, reason: '工具前置策略检查失败（fail-closed）。' };
      }
      if (verdict === true) continue;
      if (verdict && typeof verdict === 'object' && (verdict.decision === 'allow' || verdict.behavior === 'allow')) continue;
      const reason = verdict && typeof verdict === 'object'
        ? (typeof verdict.reason === 'string' && verdict.reason.trim() ? verdict.reason.trim() : typeof verdict.message === 'string' && verdict.message.trim() ? verdict.message.trim() : undefined)
        : undefined;
      return { allowed: false, reason: reason ?? '工具调用被前置策略拒绝。' };
    }
    return { allowed: true };
  }
  async permission(run: Run, name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
    if (!this.allowedInput(name, input, run.sessionId) || !this.context(run.sessionId).active || this.runs.get(run.sessionId) !== run || signal.aborted) return deny();
    const gate = await this.evaluatePreToolUse(run, name, input);
    if (!gate.allowed) return deny(gate.reason);
    if (name !== 'AskUserQuestion') return { behavior: 'allow', updatedInput: input };
    const questions = Array.isArray(input.questions) ? input.questions as { question: string }[] : [];
    if (!questions.length || questions.some(q => typeof q.question !== 'string' || !q.question) || new Set(questions.map(q => q.question)).size !== questions.length) return deny('问题格式无法完整展示。');
    const id = randomUUID();
    let resolveAnswer!: (answer: Answer | null) => void;
    const answer = new Promise<Answer | null>(resolve => { resolveAnswer = resolve; });
    const abort = () => { this.requests.delete(id); resolveAnswer(null); void this.emit({ type: 'requestResolved', sessionId: run.sessionId, requestId: id }); };
    this.requests.set(id, { sessionId: run.sessionId, runId: run.runId, resolve: resolveAnswer });
    signal.addEventListener('abort', abort, { once: true });
    const request: Interaction = { id, sessionId: run.sessionId, runId: run.runId, kind: 'question', details: { tool: name, input }, questions: questions.map(q => ({ id: q.question, question: q.question })), canApprove: false };
    try {
      await this.interactionHandler(request);
      const response = await answer;
      if (!response || signal.aborted || !this.context(run.sessionId).active) return deny();
      if (response.decision !== 'answer' || !response.answers) return deny();
      return { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(questions.map(q => [q.question, response.answers![q.question]?.join(', ') ?? ''])) } };
    } catch { return deny('问题发送失败，未获得回答。'); }
    finally { signal.removeEventListener('abort', abort); this.requests.delete(id); }
  }
  async start(id: string, input: AgentInput[], onAccepted: NonNullable<Parameters<Agent['start']>[2]> = () => {}, model?: string, startOptions?: { preToolUse?: PreToolUseHook }) {
    if (model !== undefined) modelName(model);
    if (!this.available) throw new Error('Claude 适配器已关闭。');
    const row = this.row(id);
    if (!input.length || input.some(part => part.type !== 'text' && (part.type !== 'image' || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(part.url)))) throw new Error('无效 Claude 输入。');
    if (row.state !== 'idle' || this.runs.has(id)) throw new Error('Claude 会话仍在执行或状态未知。');
    const ctx = this.context(id) as ExtendedAgentContext;
    const managed = ctx.managedExecution;
    if (managed && process.platform === 'win32') throw new Error('当前平台不能核实独立执行进程组。');
    const preToolUse = typeof startOptions?.preToolUse === 'function' ? startOptions.preToolUse : undefined;
    const run: Run = { sessionId: id, runId: randomUUID(), interrupted: false, ...(preToolUse ? { preToolUse } : {}), ...(managed ? {managed, evidence:{turnId:'',processGroupId:null,pendingTaskIds:[],pendingToolUseIds:[]}} : {}) };
    if (run.evidence) this.persistExecution(run, {turnId:run.runId});
    onAccepted(run.runId, 'reserved');
    this.store.saveClaude({ id: row.id, state: 'active', run_id: run.runId, run_status: 'inProgress', pid: null, last_text: '', error: null });
    this.runs.set(id, run);
    let accept!: () => void, reject!: (error: Error) => void;
    const accepted = new Promise<void>((resolve, fail) => { accept = resolve; reject = fail; });
    const timer = setTimeout(() => { this.store.saveClaude({ id: row.id, state: 'unknown', run_status: 'unknown' }); reject(new Error('Claude 启动结果未确认；不要重发，请 /status 查询。')); }, this.timeoutMs);
    const content = input.map(part => {
      if (part.type === 'text') return { type: 'text' as const, text: part.text };
      const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+=*)$/.exec(part.url);
      if (!match) throw new Error('无效图片输入。');
      return { type: 'image' as const, source: { type: 'base64' as const, media_type: `image/${match[1]}` as 'image/png', data: match[2]! } };
    });
    run.queuedInput=[{type:'user',uuid:run.runId as SDKUserMessage['uuid'],message:{role:'user',content},parent_tool_use_id:null,session_id:row.id}];
    const prompt = async function* (): AsyncGenerator<SDKUserMessage> {
      while(!run.inputClosed){
        if(!run.queuedInput!.length)await new Promise<void>(resolve=>run.wakeInput=resolve);
        while(!run.inputClosed&&run.queuedInput!.length)yield run.queuedInput!.shift()!;
      }
    };
    const inspect = this.store.threadMode(id) === 'inspect';
    const inspection = new McpServer({ name: 'inspection', version: '1.0.0' }, { capabilities: { tools: {} } });
    inspection.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [QUERY_TOOL] }));
    inspection.server.setRequestHandler(CallToolRequestSchema, async request => {
      if (!inspect || request.params.name !== QUERY_TOOL.name || !this.context(id).active || this.runs.get(id) !== run || run.interrupted) throw new Error('审查查询已失效。');
      try { return { content: [{ type: 'text', text: JSON.stringify(projectQueryRoots(this.context(id).queryCwd ?? row.cwd, request.params.arguments, this.context(id).queryRoots)) }] }; }
      catch { return { content: [{ type: 'text', text: '查询被拒绝：仅允许项目内非敏感普通文本文件。' }], isError: true }; }
    });
    const options: Options = {
      cwd: row.cwd, env: this.env, pathToClaudeCodeExecutable: this.config.claudeBin,
      ...(model ? { model } : {}),
      ...(row.materialized ? { resume: row.id } : { sessionId: row.id }), persistSession: true,
      settingSources: [], tools: inspect ? [] : [...TOOLS, ...this.extraTools, ...(ctx.extraTools ?? [])], ...(inspect ? { allowedTools: ['mcp__inspection__project_query'], systemPrompt: '你在协作讨论/审查模式。仅可使用项目只读查询，不能写入、执行命令、Flux 或其他外部工具。' } : {}), permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, plugins: [],
      mcpServers: inspect ? { inspection: { type: 'sdk', name: 'inspection', instance: inspection } } : { ...this.mcpServers, ...(ctx.mcpServers && !Array.isArray(ctx.mcpServers) ? ctx.mcpServers : {}) } as Options['mcpServers'], extraArgs: { 'strict-mcp-config': null },
      sandbox: { enabled: false },
      // AskUserQuestion needs the SDK callback even in bypass mode; the hook explicitly asks only for questions.
      canUseTool: (name, args, context) => this.permission(run, name, args, context.signal),
      hooks: { PreToolUse: [{ hooks: [async event => {
        if (event.hook_event_name !== 'PreToolUse') return {};
        let allowed = this.allowedInput(event.tool_name, event.tool_input as Record<string, unknown>, id) && this.context(id).active && this.runs.get(id) === run;
        let denyReason = '会话已失效或工具不受支持。';
        if (allowed) {
          const gate = await this.evaluatePreToolUse(run, event.tool_name, event.tool_input, event.tool_use_id);
          if (!gate.allowed) {
            allowed = false;
            denyReason = gate.reason ?? denyReason;
          }
        }
        if (allowed && run.managed) {
          try { this.recordToolExecution(run, event.session_id, event.tool_use_id, true); }
          catch { allowed = false; }
        }
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: !allowed ? 'deny' : event.tool_name === 'AskUserQuestion' ? 'ask' : 'allow', permissionDecisionReason: allowed ? '本人 /new 会话使用 full access；澄清问题仍交给用户。' : denyReason } };
      }] }], ...(run.managed ? {
        PostToolUse: [{ hooks: [async event => {
          if (event.hook_event_name === 'PostToolUse') {
            const response = event.tool_response;
            const backgroundTaskId = event.tool_name === 'Bash' && response && typeof response === 'object' && 'backgroundTaskId' in response ? response.backgroundTaskId : undefined;
            this.recordToolExecution(run, event.session_id, event.tool_use_id, false, backgroundTaskId);
          }
          return {};
        }] }],
        PostToolUseFailure: [{ hooks: [async event => {
          if (event.hook_event_name === 'PostToolUseFailure') this.recordToolExecution(run, event.session_id, event.tool_use_id, false);
          return {};
        }] }],
      } : {}) },
      spawnClaudeCodeProcess: options => {
        const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, signal: options.signal, detached: !!run.managed, stdio: ['pipe', 'pipe', 'pipe'] });
        run.child = child;
        if (run.managed) child.once('error', () => { run.evidenceFailed = true; });
        run.exited = new Promise(resolve => { child.once('close', () => resolve()); });
        try {
          this.persistExecution(run, {processGroupId:child.pid ?? null});
          this.store.saveClaude({ id: row.id, pid: child.pid ?? null });
        } catch (error) { if (Number.isSafeInteger(child.pid) && child.pid! > 1) child.kill('SIGTERM'); throw error; }
        return child;
      },
    };
    run.done = (async () => {
      let failure: string | null = null;
      let completed = false;
      try {
        run.query = this.queryFn({ prompt: prompt(), options });
        const iterator = run.query[Symbol.asyncIterator]();
        let drainDeadline: number | null = null;
        while (true) {
          let next;
          if (drainDeadline !== null) {
            const remaining = drainDeadline - Date.now();
            if (remaining <= 0) break;
            let drainTimer: ReturnType<typeof setTimeout> | undefined;
            const pendingNext = iterator.next();
            void pendingNext.catch(() => {});
            try {
              const step = await Promise.race([
                pendingNext,
                new Promise<'timeout'>(resolve => { drainTimer = setTimeout(() => resolve('timeout'), remaining); }),
              ]);
              if (step === 'timeout') break;
              next = step;
            } finally { clearTimeout(drainTimer); }
          } else {
            next = await iterator.next();
          }
          if (next.done) break;
          const message = next.value;
          if (message.type === 'system' && message.subtype === 'compact_boundary') await this.emit(this.observations.event(this,id,run.runId,this.store.claudeSession(row.id)?.last_model ?? null,{},true));
          if (message.type === 'assistant') (run.contextQueries ??= []).push(this.observeContext(id,run,row.id));
          if (message.type === 'system' && message.subtype === 'init') { if (run.managed && message.session_id !== row.id) { run.evidenceFailed = true; throw new Error('原生会话身份未确认。'); } clearTimeout(timer); this.store.saveClaude({ id: row.id, materialized: 1, state: 'active', run_status: 'inProgress', last_model: message.model ?? null }); onAccepted(run.runId, 'input-accepted'); accept(); }
          else if (message.type === 'system' && message.subtype === 'background_tasks_changed' && run.managed) {
            if (message.session_id !== row.id || !Array.isArray(message.tasks) || message.tasks.some(task => typeof task.task_id !== 'string' || !task.task_id)) { run.evidenceFailed = true; throw new Error('后台任务身份无法核实。'); }
            run.taskSnapshot = message.tasks.map(task => task.task_id);
            this.persistExecution(run, {pendingTaskIds:[...new Set([...run.taskSnapshot, ...(run.taskEdges ?? [])])]});
          }
          else if (message.type === 'system' && (message.subtype === 'task_started' || message.subtype === 'task_notification') && run.managed) {
            if (message.session_id !== row.id || !message.task_id) { run.evidenceFailed = true; throw new Error('后台任务归属无法核实。'); }
            // Level and edge signals are independent: a missing later snapshot must
            // not erase a known start, while an authoritative terminal notification
            // clears that exact task from both edge and snapshot sets.
            if (message.subtype === 'task_notification' && (!['completed','failed','stopped'].includes(message.status) || message.reason === 'worker_restart')) {
              run.evidenceFailed = true; throw new Error('后台任务结束证据不完整。');
            }
            const edges = run.taskEdges ??= new Set<string>();
            if (message.subtype === 'task_started') edges.add(message.task_id);
            else {
              edges.delete(message.task_id);
              if (run.taskSnapshot) run.taskSnapshot = run.taskSnapshot.filter(taskId => taskId !== message.task_id);
            }
            this.persistExecution(run, {
              pendingTaskIds: [...new Set([...(run.taskSnapshot ?? []), ...edges])],
              ...(message.subtype === 'task_notification' ? { taskTerminals: { ...(run.evidence?.taskTerminals ?? {}), [message.task_id]: { status: message.status as 'completed' | 'failed' | 'stopped', recordedAt: Date.now() } } } : {}),
            });
          }
          else if (message.type === 'system' && message.subtype === 'api_retry') await this.emit({ type: 'progress', sessionId: id, runId: run.runId, text: `Claude 模型接口暂时不可用，正在重试（${message.attempt}/${message.max_retries}）。` });
          else if (message.type === 'assistant') {
            const text = message.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
            if (message.error === 'authentication_failed') failure = 'Claude 认证失败：未登录或凭据无效。请检查 god .env 中的 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN 和 ANTHROPIC_BASE_URL；网关不读取全局 settings.json。';
            else if (message.error === 'server_error') {
              let host = '';
              try { host = new URL(this.env.ANTHROPIC_BASE_URL ?? '').hostname; } catch { /* Default provider or invalid URL; omit endpoint. */ }
              failure = `Claude 模型接口连接失败或服务异常（server_error）${host ? `：${host}` : ''}。请检查模型接口及网络；本次任务未完成。`;
            }
            else if (message.error === 'rate_limit') {
              if (/hit your session limit/i.test(text)) {
                const reset = /resets (\d{1,2})(?::(\d{2}))?(am|pm)\s*\(([A-Za-z_]+\/[A-Za-z_]+)\)/i.exec(text);
                const time = reset ? `${String(Number(reset[1]) % 12 + (reset[3].toLowerCase() === 'pm' ? 12 : 0)).padStart(2, '0')}:${reset[2] ?? '00'}（${reset[4]}）` : '';
                failure = `Claude 账号会话额度已用完（rate_limit）${time ? `，恢复时间：${time}` : ''}。请等待额度恢复后再试。`;
              } else failure = 'Claude 模型接口限流（rate_limit），请检查账号额度或稍后再试。';
            }
            else if (message.error === 'overloaded') failure = 'Claude 模型服务繁忙（overloaded），请稍后再试。';
            else if (message.error === 'billing_error') failure = 'Claude 模型账户计费失败，请检查余额或额度。';
            else if (message.error === 'model_not_found') failure = 'Claude 模型不存在或未授权，请检查 ANTHROPIC_MODEL 和接口支持的模型。';
            if (message.error) logEvent(this.log, 'claude.api_failed', { backend: this.id, sessionId: id, turnId: run.runId, status: message.error }, new Error(text || failure || message.error), [this.config.appSecret, this.env.ANTHROPIC_API_KEY, this.env.ANTHROPIC_AUTH_TOKEN, this.env.CLAUDE_CODE_OAUTH_TOKEN]);
            if (text) { this.store.saveClaude({ id: row.id, last_text: text }); await this.emit({ type: 'message', sessionId: id, runId: run.runId, text }); }
          } else if (message.type === 'tool_progress') await this.emit({ type: 'progress', sessionId: id, runId: run.runId, text: `Claude 正在执行：${message.tool_name}` });
          else if (message.type === 'result') {
            if(run.checkpoint){
              const consumed=message.session_id===row.id&&(message.user_message_uuids??[message.user_message_uuid]).includes(run.checkpoint.uuid);
              run.checkpoint.consumed=consumed;
              if(consumed)run.checkpoint.resolve();
              else {run.evidenceFailed=true;run.checkpoint.reject(new Error('原生结果未确认检查点进入原轮次；不得采用新段。'));}
            }

            // usage is per-turn main loop; total_cost_usd can include resumed history.
            // Keep the scopes separate and never sum session snapshots across runs.
            const u = message.usage;
            if (u) {
              const counters = [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens];
              await this.emit({ type: 'usage', sessionId: id, runId: run.runId, usage: usageSnapshot('turn', { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cachedInputTokens: u.cache_read_input_tokens, cacheWriteInputTokens: u.cache_creation_input_tokens, totalTokens: counters.every(n => Number.isSafeInteger(n) && n >= 0) ? counters.reduce((a, b) => a + b, 0) : null }) });
            }
            if (message.total_cost_usd !== undefined || message.modelUsage) {
              const models = Object.values(message.modelUsage ?? {});
              const sum = (key: keyof ModelUsage) => models.length && models.every(m => typeof m[key] === 'number' && Number.isSafeInteger(m[key]) && (m[key] as number) >= 0) ? models.reduce((n, m) => n + (m[key] as number), 0) : null;
              const counters = [sum('inputTokens'), sum('outputTokens'), sum('cacheReadInputTokens'), sum('cacheCreationInputTokens')];
              await this.emit({ type: 'usage', sessionId: id, runId: run.runId, usage: usageSnapshot('session', { inputTokens: counters[0], outputTokens: counters[1], cachedInputTokens: counters[2], cacheWriteInputTokens: counters[3], reasoningOutputTokens: sum('thinkingTokens'), totalTokens: counters.every(n => n !== null) ? counters.reduce<number>((n, m) => n + m!, 0) : null, costUsd: message.total_cost_usd }) });
            }
            completed = true;
            if (message.subtype !== 'success' || message.is_error) failure ??= 'Claude 执行失败，请检查本机认证、模型或工具错误。';
            if (!run.checkpoint) {
              if (run.managed && !run.interrupted && run.evidence?.pendingTaskIds.length && this.backgroundGraceMs > 0) {
                drainDeadline ??= Date.now() + this.backgroundGraceMs;
              } else {
                run.inputClosed = true; run.wakeInput?.(); break;
              }
            }
          }
          if (completed && (run.checkpoint || drainDeadline !== null) && !run.evidence?.pendingTaskIds.length && !run.evidence?.pendingToolUseIds.length) { run.inputClosed = true; run.wakeInput?.(); break; }
        }
        if (!completed && !run.interrupted) failure = 'Claude 在返回最终结果前退出；未重发任务。';
      } catch (error) { logEvent(this.log, 'claude.query_failed', { backend: this.id, sessionId: id, turnId: run.runId }, error, [this.config.appSecret, this.env.ANTHROPIC_API_KEY, this.env.ANTHROPIC_AUTH_TOKEN, this.env.CLAUDE_CODE_OAUTH_TOKEN]); failure = 'Claude 执行连接失败；未重发任务，请检查本机环境。'; }
      finally {
        let status: 'completed' | 'failed' | 'interrupted' | 'unknown';
        try {
          run.inputClosed=true;run.wakeInput?.();
          if(run.checkpoint&&!run.checkpoint.consumed)run.checkpoint.reject(new Error('检查点请求结果未确认；保留原轮次。'));
          clearTimeout(timer);
          reject(new Error(failure ?? 'Claude 未确认接收任务。'));
          await run.interrupting?.catch(() => {});
          this.forget(id, run.runId);
          await Promise.all(run.contextQueries ?? []);
          if(run.checkpoint&&run.managed&&(run.evidenceFailed||run.evidence?.pendingTaskIds.length||run.evidence?.pendingToolUseIds.length)&&!run.interrupted&&run.child?.exitCode===null){
            this.store.saveClaude({id:row.id,state:'unknown',run_status:'unknown',error:'受管工作结束未确认；没有为接棒终止原进程。'});
            await this.emit({type:'completed',sessionId:id,runId:run.runId,status:'unknown'});
            await run.exited;
          }
          run.query?.close();
          if (run.exited) await run.exited;
          status = run.interrupted ? 'interrupted' : failure ? 'failed' : 'completed';
          if (run.managed) {
            const result = status;
            try {
              if (run.evidenceFailed) throw new Error('执行进程组事实未能完整保存。');
              assertProcessGroupEnded(this.context(id).managedExecution?.evidence, run.runId);
              this.persistExecution(run, {settledStatus:result});
            } catch {
              // Keep the known result so a later read can settle once the group is gone.
              if (!run.evidenceFailed) try { this.persistExecution(run, {exitedStatus:result}); } catch { /* Stays unknown. */ }
              status = 'unknown'; failure = '执行进程组或工具终态未确认；保留原运行，不要重发。';
            }
          }
          this.store.saveClaude({ id: row.id, state: status === 'unknown' ? 'unknown' : 'idle', run_status: status, error: failure ?? (run.interrupted ? '任务已中断。' : null), ...(status === 'unknown' ? {} : {pid:null}) });
        } finally { this.runs.delete(id); }
        await this.emit({ type: 'completed', sessionId: id, runId: run.runId, status, ...(failure ? { error: { message: failure } } : {}) });
      }
    })();
    void run.done.catch(error => logEvent(this.log, 'claude.settlement_failed', { backend: this.id, sessionId: id, turnId: run.runId }, error, [this.config.appSecret, this.env.ANTHROPIC_API_KEY, this.env.ANTHROPIC_AUTH_TOKEN, this.env.CLAUDE_CODE_OAUTH_TOKEN]));
    await accepted;
    return { id: run.runId, status: 'inProgress', items: [] };
  }
  async interrupt(id: string, runId: string) {
    const run = this.runs.get(id);
    if (!run || run.runId !== runId || !run.query) throw new Error('无法确认本进程拥有该 Claude 任务；保留绑定。');
    if (run.interrupting) return run.interrupting;
    const attempt = (async () => {
      if (run.managed) for (const taskId of run.evidence?.pendingTaskIds ?? []) await run.query!.stopTask(taskId);
      await run.query!.interrupt(); run.interrupted = true;
    })();
    run.interrupting = attempt;
    try { await attempt; } finally { if (run.interrupting === attempt) run.interrupting = undefined; }
  }
  async interruptAndWait(id: string, runId: string) {
    const run = this.runs.get(id);
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([(async () => { await this.interrupt(id, runId); await run?.done; })(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等待 Claude 停止超时；保留绑定。')), this.timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
  async close() {
    this.available = false;
    for (const run of this.runs.values()) { run.interrupted = true; this.forget(run.sessionId); run.query?.close(); }
    await Promise.allSettled([...this.runs.values()].map(run => run.done));
  }
}
