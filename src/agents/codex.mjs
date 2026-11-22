import {ContextObservations} from './context-health.mjs';
import {validateCreatedSession} from './identity.mjs';
import {assertNativeExecutionEnded,assertNativeRegisteredWorkEnded} from '../../packages/god-core/agent-execution.mjs';
import { EventEmitter } from 'node:events';
import { FLUX_TOOL, FLUX_SKILL_TOOL, Flux, FluxError } from '../flux.mjs';
import { isAllowedCwd } from '../config.mjs';
import { policyFlux } from '../tool-policy.mjs';
import { QUERY_TOOL, READ_TURN, readOnlyOptions, verifyReadOnly, projectQueryRoots } from '../readonly.mjs';
import { modelName } from './model.ts';
import { logEvent } from '../diagnostics.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { usageSnapshot } from '../usage.ts';

export class CodexAgent extends EventEmitter {
  observations = new ContextObservations();
  contextModels = new Map();
  id = 'codex';
  label = 'Codex';
  capabilities = { steer: true, readOnly: true, sharedTerminal: true, images: true, inspect: true, loopxExec: true, nativeExecutionEvidence: true };
  requests = new Map();
  fileChanges = new Map();
  pendingSubscriptions = new Set();
  catchups = new Map();
  pendingCommandResults = new Map();
  context = () => ({ mode: 'write', active: false });
  markRead = () => {};
  markFailedReadOrigin = () => {};
  markInspect = () => {};
  eventHandler = async () => {};
  interactionHandler = async () => {};
  constructor({ rpc, config, log = console.error, flux = new Flux() }) {
    super(); Object.assign(this, { rpc, config, log, flux });

    this.discoveryInstance=rpc.connectionIdentity??null;
    this.available = !rpc.closed;
    rpc.on('notification', event => this.notification(event).catch(error => this.diagnostic('codex.notification_failed', { method: event.method, sessionId: event.params?.threadId, turnId: event.params?.turnId ?? event.params?.turn?.id }, error)));
    rpc.on('request', request => this.handleRequest(request).catch(error => this.diagnostic('codex.interaction_failed', { method: request.method, sessionId: request.params?.threadId, turnId: request.params?.turnId }, error)));
    rpc.on('disconnect', error => { this.available = false; (this.policyClients??this.flux).close(); this.requests.clear(); this.diagnostic('codex.disconnected', {}, error); void this.eventHandler({ type: 'disconnected' }).catch(error => this.diagnostic('codex.disconnect_handler_failed', {}, error)); });
  }
  discoveryIdentity(){return this.discoveryInstance;}
  diagnostic(event, context, error) { logEvent(this.log, event, { backend: this.id, ...context }, error, [this.config.appSecret]); }
  async assertExecutionEnded(id, turnId) { await assertNativeExecutionEnded(this, {sessionId:id, turnId, submitted:true});this.assertHostExecutionEnded?.(id,turnId); }
  async assertSegmentExecutionEnded(id,currentTurnId) {
    const current=async()=>{const thread=await this.read(id,true);if(thread.id!==id||thread.status.type!=='idle'||thread.turns?.[0]?.id!==currentTurnId||!['completed','failed','interrupted','cancelled'].includes(thread.turns[0].status))throw Object.assign(new Error('原会话或最新轮次在核实期间已变化。'),{code:'execution_children_unknown'});};
    await current();const budget={rows:0,bytes:0};
    const turns=await this.executionPage('thread/turns/list',{threadId:id,itemsView:'notLoaded'},budget);
    if(!turns.length)throw Object.assign(new Error('缺少完整原生轮次登记。'),{code:'execution_children_unknown'});
    for(const turn of turns){
      if(typeof turn.id!=='string'||!['completed','failed','interrupted','cancelled'].includes(turn.status))throw Object.assign(new Error('历史原生轮次终态未确认。'),{code:'execution_children_unknown'});
      const items=await this.executionPage('thread/items/list',{threadId:id,turnId:turn.id},budget,row=>{if(!row?.item||typeof row.item.type!=='string')throw new Error('登记工具记录不完整。');return row.item;});
      await assertNativeRegisteredWorkEnded(this,{sessionId:id,turnId:turn.id},items,{tools:true});
    }
    await current();
  }
  async initialize({ strict = false } = {}) {
    try { const server = await this.rpc.initialize(); this.available = true; this.diagnostic('codex.connected', { version: server?.userAgent }); }
    catch (error) { this.diagnostic('codex.initialize_failed', {}, error); this.available = false; this.rpc.close(); if (strict) throw error; this.log('Codex 启动连接失败；Claude 仍可通过私聊 /cc claude 使用。'); }
  }
  async create(cwd, mode = 'write', {taskExecution = false,validateCreated,reserveCreated,model} = {}) {
    const policy=this.toolPolicy?.(cwd,mode);
    const options = ['read', 'inspect'].includes(mode)
      ? { ...await readOnlyOptions(this.rpc, cwd, mode === 'inspect',policy?.fluxEnabled??true), dynamicTools: mode === 'inspect'||policy?.fluxEnabled===false ? [QUERY_TOOL] : [QUERY_TOOL, FLUX_SKILL_TOOL, FLUX_TOOL], environments: [], selectedCapabilityRoots: [] }
      : { cwd, sandbox: 'danger-full-access', approvalPolicy: 'never', ...(taskExecution ? {dynamicTools:[{name:'prepare_review',description:'Freeze the current code and declared checks before final validation and independent review. Returns required checks and review fingerprints.',inputSchema:{type:'object',properties:{},additionalProperties:false}},{name:'verify_review',description:'Verify actual checks and independent reviews before ending this task. Fix any reported problems and retry verification in the same session.',inputSchema:{type:'object',properties:{},additionalProperties:false}}]} : {}) };
    if(model!==undefined)options.model=modelName(model);
    const response = await this.rpc.request('thread/start', options);
    validateCreatedSession(reserveCreated,{...response.thread,model:response.model??response.thread?.model??null});
    const thread = this.validateThread(response.thread);
    if(model!==undefined){if(response.model&&response.model!==model)throw Object.assign(new Error('新会话模型与原模型不匹配。'),{candidateSessionId:thread.id});thread.model=response.model??model;}
    if(['read','inspect'].includes(mode)){try{verifyReadOnly(response);}catch(error){if(mode==='read')this.markFailedReadOrigin(thread.id);throw Object.assign(error,{candidateSessionId:thread.id});}}
    validateCreatedSession(validateCreated,thread);
    if(policy)this.saveToolPolicy?.(thread.id,policy);
    if (['read', 'inspect'].includes(mode)) { if (mode === 'inspect') this.markInspect(thread.id); else this.markRead(thread.id); }
    return thread;
  }
  list(cwd, cursor) { return this.rpc.request('thread/list', { cwd, limit: 10, cursor: cursor ?? null, sourceKinds: ['cli', 'appServer', 'exec', 'vscode'], modelProviders: [] }); }
  async resolveModel(_id, model) { return modelName(model); }
  async configuredModel(cwd, requestedModel) {
    if (requestedModel !== undefined) return modelName(requestedModel);
    const { config } = await this.rpc.request('config/read', { cwd, includeLayers: false });
    return config?.model ? modelName(config.model) : null;
  }
  async start(id, input, onAccepted = () => {}, model) {
    const context = this.context(id), cwd = context.executionCwd;
    if (cwd !== undefined) {
      try {
        if (!context.active || context.mode !== 'write' || !isAllowedCwd(this.config, cwd)) throw new Error('当前执行目录未获有效写阶段授权。');
        const { thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false });
        this.validateThread(thread);
        const idle = thread.status?.type === 'idle' || thread.status?.type === 'systemError' && (await this.recentTurn(thread)).turns?.[0]?.status === 'failed';
        if (thread.id !== id || thread.active === true || !idle || ![context.sessionCwd, cwd].includes(thread.cwd)) throw new Error('原会话目录或空闲状态与当前执行绑定不符。');
        const current = this.context(id);
        if (!current.active || current.mode !== 'write' || current.executionCwd !== cwd || current.sessionCwd !== context.sessionCwd) throw new Error('提交前执行目录授权已变化。');
      } catch (error) { throw Object.assign(error, { submitted: false }); }
    }
    if (this.pendingSubscriptions.has(id)) this.catchups.set(id, { turnId: null, items: new Set(), completed: new Set() });
    if(model)this.contextModels.set(id,model);
    const result = await this.rpc.request('turn/start', { threadId: id, input, ...(cwd !== undefined ? { cwd } : {}), ...(model ? { model: modelName(model) } : {}), ...(['read', 'inspect'].includes(this.context(id).mode) ? READ_TURN : {}) });
    onAccepted(result.turn.id, 'input-accepted');
    if (cwd !== undefined) {
      const { thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false });
      this.validateThread(thread);
      if (thread.id !== id || thread.cwd !== cwd) throw new Error('原生轮次已接受，但执行目录尚未确认；请核实原运行。');
      onAccepted(result.turn.id, 'cwd-confirmed');
    }
    if (this.pendingSubscriptions.has(id)) await this.attachStarted(id, result.turn.id);
    return result.turn;
  }
  async steer(id, runId, input, onAccepted = () => {}) {
    if (this.pendingSubscriptions.has(id)) this.catchups.set(id, { turnId: runId, items: new Set(), completed: new Set() });
    const result = await this.rpc.request('turn/steer', { threadId: id, expectedTurnId: runId, input });
    onAccepted(runId);
    if (this.pendingSubscriptions.has(id)) await this.attachStarted(id, runId);
    return result;
  }
  interrupt(id, runId) { return this.rpc.request('turn/interrupt', { threadId: id, turnId: runId }); }
  unsubscribe(id) { return this.rpc.request('thread/unsubscribe', { threadId: id }); }
  close() { (this.policyClients??this.flux).close(); this.rpc.close(); }
  forget(id, runId) {
    (this.policyClients??this.flux).cancel(id, runId);
    for (const [key, entry] of this.fileChanges) if (entry.threadId === id && (runId === undefined || entry.turnId === runId)) this.fileChanges.delete(key);
    for (const [key, entry] of this.requests) if (entry.params.threadId === id && (runId === undefined || entry.params.turnId === runId)) this.requests.delete(key);
    for(const key of this.pendingCommandResults.keys()){const [session,turn]=JSON.parse(key);if(session===id && (runId===undefined || turn===runId))this.pendingCommandResults.delete(key);}
    if (runId === undefined) { this.pendingSubscriptions.delete(id); this.catchups.delete(id); }
  }
  validateThread(thread) {
    if (!thread?.id || !isAllowedCwd(this.config, thread.cwd)) throw new Error('该会话不属于配置允许的项目目录。');
    if (!['cli', 'appServer', 'exec', 'vscode'].includes(thread.source)) throw new Error('只接受 Codex 主会话，不接入子代理或未知来源会话。');
    return thread;
  }
  async recentTurn(thread, includeItems = false, turnId, liveStart=false) {
    let page;
    try {
      let cursor;
      do {
        page = await this.rpc.request('thread/turns/list', { threadId: thread.id, limit: turnId ? 32 : 1, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor ? { cursor } : {}) });
        if (!turnId) break;
        const found = page.data.find(turn => turn.id === turnId);
        cursor = page.nextCursor;
        page.data = found ? [found] : [];
        if (found) break;
      } while (cursor);
    } catch (error) {
      // Loaded empty threads have no persisted turns in Codex 0.155.1.
      if (error.cause?.code === -32600 && error.cause.message === `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message` && thread.status.type === 'idle' && thread.preview === '') return { ...thread, turns: [] };
      throw error;
    }
    const turns = page.data;
    if (includeItems && turns.length) turns[0] = { ...turns[0], items: await this.turnDetails(thread.id, turns[0].id, liveStart && turns[0].id===turnId) };
    return { ...thread, turns };
  }
  async turnDetails(threadId, turnId, liveStart=false) {
    const items = [];
    let cursor;
    do {
      // Summary views also retain image data URLs. Page by one item so neither
      // multiple turns nor repeated steers accumulate image bytes in one frame.
      const page = await this.rpc.request('thread/items/list', { threadId, turnId, limit: 1, sortDirection: 'asc', ...(cursor ? { cursor } : {}) });
      for (const {item} of page.data){
        if(['agentMessage','fileChange'].includes(item.type))items.push(item);
        else if(liveStart && item.type==='commandExecution' && item.exitCode>0){
          const {type,id,command,cwd,startedAtMs,status,exitCode}=item;items.push({type,id,command,cwd,startedAtMs,status,exitCode});
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }
  async executionPage(method, params, budget, unwrap = value => value) {
    const rows = [], cursors = new Set(); let cursor;
    do {
      budget.pages = (budget.pages ?? 0) + 1;
      if (budget.pages > 20000) throw new Error('原生执行证据超过完整读取预算。');
      const page = await this.rpc.request(method, { ...params, limit: 1, sortDirection: 'asc', ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(page?.data)) throw new Error('原生执行证据分页无效。');
      for (const raw of page.data) {
        if (++budget.rows > 20000) throw new Error('原生执行证据超过完整读取预算。');
        const row = unwrap(raw);
        if (row) { budget.bytes += Buffer.byteLength(JSON.stringify(row)); if (budget.bytes > 16 * 1024 * 1024) throw new Error('原生执行证据超过完整读取预算。'); rows.push(row); }
      }
      cursor = page.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) throw new Error('原生执行证据分页游标重复或无效。');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return rows;
  }
  async executionItems(threadId, turnId) {
    const parent = this.validateThread((await this.rpc.request('thread/read', { threadId, includeTurns: false })).thread);
    if (parent.id !== threadId || typeof turnId !== 'string' || !turnId) throw new Error('执行证据归属无效。');
    return this.executionItemPages(threadId, turnId, { rows: 0, bytes: 0 });
  }
  executionItemPages(threadId, turnId, budget, {includeRegisteredTools=false}={}) {
    return this.executionPage('thread/items/list', { threadId, turnId }, budget, row => {
      if (!row?.item || typeof row.item.type !== 'string') throw new Error('原生执行证据项目无效。');
      return includeRegisteredTools||['commandExecution','agentMessage','fileChange','collabAgentToolCall','subAgentActivity'].includes(row.item.type) ? row.item : null;
    });
  }
  executionClosureReview(parentId,childId,ancestorIds=[]) {return this.executionReview(parentId,childId,ancestorIds,{includeRegisteredTools:true});}
  async executionReview(parentId, childId, ancestorIds = [], {includeRegisteredTools=false}={}) {
    const parent = this.validateThread((await this.rpc.request('thread/read', { threadId: parentId, includeTurns: false })).thread);
    if (parent.id !== parentId || !childId || childId === parentId) throw new Error('原生子代理归属无效。');
    if (!Array.isArray(ancestorIds) || ancestorIds.length > 16 || ancestorIds.some(id => typeof id !== 'string' || !id || id === parentId || id === childId) || new Set(ancestorIds).size !== ancestorIds.length) throw new Error('原生子代理祖先链无效。');
    let immediateParent = parentId, thread;
    for (const id of [...ancestorIds, childId]) {
      thread = (await this.rpc.request('thread/read', { threadId: id, includeTurns: false })).thread;
      if (thread?.id !== id || thread.parentThreadId !== immediateParent || thread.source?.subAgent?.thread_spawn?.parent_thread_id !== immediateParent || !isAllowedCwd(this.config, thread.cwd)) throw new Error('原生子代理归属或目录无效。');
      immediateParent = id;
    }
    const budget = { rows: 0, bytes: 0 };
    const turns = await this.executionPage('thread/turns/list', { threadId: childId, itemsView: 'notLoaded' }, budget);
    const ids = new Set(), items = [];
    for (const turn of turns) {
      if (typeof turn.id !== 'string' || !turn.id || ids.has(turn.id)) throw new Error('原生子代理轮次无效。');
      ids.add(turn.id); items.push(...await this.executionItemPages(childId, turn.id, budget,{includeRegisteredTools}));
    }
    return { thread, firstTurn: turns[0] ?? null, turn: turns.at(-1) ?? null, latestTurn: turns.at(-1) ?? null, items };
  }
  async read(threadId, includeTurns = true, includeItems = false) {
    const thread = this.validateThread((await this.rpc.request('thread/read', { threadId, includeTurns: false })).thread);
    return includeTurns ? this.recentTurn(thread, includeItems) : thread;
  }
  async resume(threadId, turnId, liveStart=false) {
    const summary = await this.read(threadId, false); // Validate before loading or subscribing.
    try {
      const options = ['read', 'inspect'].includes(this.context(threadId).mode) ? await readOnlyOptions(this.rpc, summary.cwd, this.context(threadId).mode === 'inspect',this.toolPolicy?.(summary.cwd,this.context(threadId).mode,threadId)?.fluxEnabled??true) : {};
      const response = await this.rpc.request('thread/resume', { threadId, ...options, excludeTurns: true });
      if (['read', 'inspect'].includes(this.context(threadId).mode)) verifyReadOnly(response);
      const thread = this.validateThread(response.thread);

      this.pendingSubscriptions.delete(threadId);
      return await this.recentTurn(thread, true, turnId, liveStart);
    }
    catch (error) {
      // An empty loaded thread is addressable but cannot be subscribed until its
      // first turn is persisted. Remember to attach after that single submission.
      if (error.cause?.code === -32600 && error.cause.message === `no rollout found for thread id ${threadId}` && summary.status.type === 'idle' && summary.preview === '') {
        this.pendingSubscriptions.add(threadId);
        return summary;
      }
      throw error;
    }
  }

  async attachStarted(threadId, turnId) {
    const tracking = this.catchups.get(threadId) ?? { turnId: turnId ?? null, items: new Set(), completed: new Set() };
    if (turnId) tracking.turnId = turnId;
    this.catchups.set(threadId, tracking);
    const deadline = performance.now() + (this.rpc.timeoutMs ?? 15000);
    let thread;
    while (true) {
      try { thread = await this.resume(threadId, turnId, !!turnId && this.context(threadId).observeCommands===true); break; }
      catch (error) {
        const paths = /^failed to read thread: thread-store internal error: failed to read session metadata (.+): rollout at (.+) is empty$/.exec(error.cause?.message ?? '');
        const waiting = turnId && this.pendingSubscriptions.has(threadId) && this.catchups.get(threadId) === tracking &&
          error.cause?.code === -32603 && paths?.[1] === paths?.[2] && paths?.[1]?.endsWith(`-${threadId}.jsonl`);
        if (!waiting || this.rpc.closed || performance.now() >= deadline) throw error;
        this.diagnostic('codex.subscription_waiting', { sessionId: threadId, turnId }, error);
        await delay(Math.min(50, Math.max(1, deadline - performance.now())));
        if (!this.pendingSubscriptions.has(threadId) || this.catchups.get(threadId) !== tracking || this.rpc.closed) throw error;
      }
    }
    if (this.pendingSubscriptions.has(threadId)) throw new Error('任务已提交，但结果订阅尚未建立。请用 /status 查看，不要重发任务。');
    // A fast first turn can finish before resume subscribes. Reconcile the last
    // snapshot with live notifications using item/turn identities, without replaying inputs.
    const turn = turnId ? thread.turns?.find(turn => turn.id === turnId) : thread.turns?.at(-1);
    if (turn) {
      tracking.turnId = turn.id;
      for (const item of turn.items ?? []) if (item.type === 'agentMessage' || item.type==='commandExecution' && this.context(threadId).observeCommands) await this.notification({ method: 'item/completed', params: { threadId, turnId: turn.id, item } });
      if (turn.status !== 'inProgress') await this.notification({ method: 'turn/completed', params: { threadId, turn } });
    }
  }
  async interruptAndWait(threadId, turnId) {
    let resolveCompleted, rejectCompleted, rejectAborted, abortError;
    const completed = new Promise((resolve, reject) => { resolveCompleted = resolve; rejectCompleted = reject; });
    const aborted = new Promise((_, reject) => { rejectAborted = reject; });
    const abort = error => {
      abortError = error;
      rejectCompleted(error);
      rejectAborted(error);
    };
    const onCompleted = ({ method, params }) => {
      if (method === 'turn/completed' && params?.threadId === threadId && params.turn?.id === turnId) resolveCompleted();
    };
    const onDisconnect = () => abort(new Error('停止期间连接断开，结果未确认；保留绑定。'));
    this.rpc.on('notification', onCompleted);
    this.rpc.on('disconnect', onDisconnect);
    const timer = setTimeout(() => abort(new Error('等待停止确认超时；保留绑定，请查询原会话状态。')), this.rpc.timeoutMs ?? 15000);
    // Completion/disconnect may arrive while the interrupt RPC is still pending.
    void completed.catch(() => {});
    try {
      await Promise.race([aborted, (async () => {
        await this.rpc.request('turn/interrupt', { threadId, turnId });
        if (abortError) throw abortError;
        const thread = await this.read(threadId, false);
        if (thread.status.type !== 'idle') await completed;
      })()]);
    } finally {
      clearTimeout(timer);
      this.rpc.off('notification', onCompleted);
      this.rpc.off('disconnect', onDisconnect);
    }
  }

  async notification({ method, params: p }) {
    if (method === 'serverRequest/resolved') {
      this.requests.delete(p.requestId);
      (this.policyClients??this.flux).cancelRequest(p.requestId);
      await this.eventHandler({ type: 'requestResolved', sessionId: p.threadId, requestId: p.requestId });
      return;
    }
    if (!p?.threadId) return;
    if (method === 'item/started' && p.item?.type === 'contextCompaction') await this.eventHandler(this.observations.event(this,p.threadId,p.turnId,this.contextModels.get(p.threadId)??null,{},true));
    if (method === 'thread/tokenUsage/updated') {
      if (p.turnId && p.tokenUsage?.total) await this.eventHandler({ type: 'usage', sessionId: p.threadId, runId: p.turnId, usage: usageSnapshot('session', p.tokenUsage.total) });
      if(p.turnId)await this.eventHandler(this.observations.event(this,p.threadId,p.turnId,this.contextModels.get(p.threadId)??p.model??null,{source:'codex_last',quality:'backend_estimate',usedTokens:p.tokenUsage?.last?.totalTokens,limitTokens:p.tokenUsage?.modelContextWindow}));
      return;
    }
    const context=this.context(p.threadId);
    if (!context.active) return;
    if(method==='item/completed' && p.item?.type==='commandExecution' && context.commandResult && p.item.exitCode>0){
      const key=JSON.stringify([p.threadId,p.turnId]),pending=this.pendingCommandResults.get(key)??{reads:new Set(),failed:new Map()};
      const {id,command,cwd,startedAtMs,status,exitCode}=p.item;
      const result=context.commandResult(this,p.turnId,{id,command,cwd,startedAtMs,status,exitCode});pending.reads.add(result);this.pendingCommandResults.set(key,pending);
      try {if(await result)pending.failed.delete(id);} // Only an accepted replay of this item clears its write failure.
      catch(error){if(error.findingWriteFailed || error.code==='delivery_write_busy')pending.failed.set(id,error);throw error;}
      finally {pending.reads.delete(result);if(!pending.reads.size && !pending.failed.size && this.pendingCommandResults.get(key)===pending)this.pendingCommandResults.delete(key);}
      return;
    }
    if (method === 'item/started' && p.item?.type === 'fileChange') {
      this.fileChanges.set(JSON.stringify([p.threadId, p.turnId, p.item.id]), { threadId: p.threadId, turnId: p.turnId, changes: p.item.changes });
    }
    if (method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text) {
      const candidate = this.catchups.get(p.threadId);
      const tracking = candidate && (candidate.turnId === null || candidate.turnId === p.turnId) ? candidate : undefined;
      const key = JSON.stringify([p.turnId, p.item.id]);
      if (tracking?.items.has(key)) return;
      tracking?.items.add(key);
      await this.eventHandler({ type: 'message', sessionId: p.threadId, runId: p.turnId, text: p.item.text });
    } else if (method === 'item/started' && ['commandExecution', 'fileChange', 'mcpToolCall'].includes(p.item?.type)) {
      await this.eventHandler({ type: 'progress', sessionId: p.threadId, runId: p.turnId, text: `正在处理：${p.item.type}\n${String(p.item.command ?? p.item.tool ?? '').slice(0, 1000)}` });
    } else if (method === 'turn/completed') {
      // Native notifications are concurrent. Don't retire the owning attempt
      // while this turn's already delivered check is being read back.
      const pending=this.pendingCommandResults.get(JSON.stringify([p.threadId,p.turn.id]));
      if(pending?.reads.size)await Promise.all(pending.reads);
      if(pending?.failed.size)throw pending.failed.values().next().value;
      const candidate = this.catchups.get(p.threadId);
      const tracking = candidate && (candidate.turnId === null || candidate.turnId === p.turn.id) ? candidate : undefined;
      if (tracking?.completed.has(p.turn.id)) return;
      tracking?.completed.add(p.turn.id);
      this.forget(p.threadId, p.turn.id);
      await this.eventHandler({ type: 'completed', sessionId: p.threadId, runId: p.turn.id, status: p.turn.status, error: p.turn.error });
    }
  }

  async handleRequest(request) {
    if (!request.params?.threadId) return;
    const context = this.context(request.params.threadId);
    if (!context.active) return; // Other clients own their unbound sessions and approvals.
    if (request.method === 'item/tool/call' && ['prepare_review','verify_review'].includes(request.params.tool)) {
      const p = request.params, run = p.tool==='prepare_review'?context.prepareReview:context.verifyReview;
      try {
        if (context.mode !== 'write' || !run || !context.acceptsRun?.(p.turnId) || !p.arguments || typeof p.arguments !== 'object' || Array.isArray(p.arguments) || Object.keys(p.arguments).length) throw new Error('当前任务或参数无效。');
        const result = await run(p.turnId);
        const current = this.context(p.threadId);
        if (!current.active || current.mode !== 'write' || !current.acceptsRun?.(p.turnId)) throw new Error('当前任务已停止。');
        return this.rpc.respond(request.id, {contentItems:[{type:'inputText',text:JSON.stringify(result)}],success:true});
      } catch (error) {
        const detail=['execution_evidence_invalid','snapshot_changed'].includes(error.code)?error.message.replaceAll('god_acceptance','acceptance').replaceAll('god_checks','checks'): '核对当前任务授权、计划中的 checks/acceptance、工作区及必要文件。';
        return this.rpc.respond(request.id, {contentItems:[{type:'inputText',text:'审查依据未通过核验：'+detail+' 继续修复本轮可解决的问题，不要伪造检查或审查结果。'}],success:false});
      }
    }
    if (['read', 'inspect'].includes(context.mode)) {
      if (context.mode === 'inspect' && context.acceptsRun && !await context.acceptsRun(request.params.turnId)) return this.rpc.reject(request.id, '审查轮次已失效。');
      if (context.mode === 'inspect' && (request.method !== 'item/tool/call' || request.params.tool !== QUERY_TOOL.name)) return this.rpc.reject(request.id, '协作讨论和审查仅允许项目只读查询。');
      if (request.method === 'item/tool/call' && request.params.tool === 'flux_query') return this.rpc.respond(request.id, { contentItems: [{ type: 'inputText', text: '旧 flux_query 已停用；请新建 /ask 话题使用原生 Flux CLI 和 skill，原会话历史保留。' }], success: false });
      if (request.method !== 'item/tool/call' || ![QUERY_TOOL.name, FLUX_SKILL_TOOL.name, FLUX_TOOL.name].includes(request.params.tool)) return this.rpc.reject(request.id, '只读问答不支持此工具或审批。请直接用文字交流。');
      this.requests.set(request.id, request);
      const live = () => {
        if (this.requests.get(request.id) !== request) return false;
        const current = this.context(request.params.threadId);
        if (current.active && current.mode === context.mode && current.runId === context.runId) return true;
        this.requests.delete(request.id); this.rpc.reject(request.id, '会话已解除绑定。'); return false;
      };
      try {
        const thread = await this.read(request.params.threadId, false);
        if (!live()) return;
        let queryContext = context;
        if (request.params.tool === QUERY_TOOL.name) {
          const current = this.context(request.params.threadId);
          const accepted = current.mode !== 'inspect' || !current.acceptsRun || await current.acceptsRun(request.params.turnId);
          if (!live()) return;
          if (!accepted) return this.rpc.reject(request.id, '审查轮次已失效。');
          // Scope can narrow while native read or turn validation is pending.
          // Capture it after the last await, immediately before the sync query.
          queryContext = this.context(request.params.threadId);
        }
        queryContext.validate?.(thread);
        let toolFlux=this.flux;
        if ([FLUX_TOOL.name,FLUX_SKILL_TOOL.name].includes(request.params.tool)) {
          try { this.policyClients??=policyFlux(this.flux);toolFlux=this.policyClients.forPolicy(this.assertFluxIntegration?.(thread.id,request.params.turnId,thread.cwd)); }
          catch { throw new FluxError('本轮工具未获授权；请核对当前会话和集成设置。'); }
        }
        const result = request.params.tool === FLUX_TOOL.name
          ? await toolFlux.execute(thread.cwd, request.params.arguments, thread.id, request.params.turnId, request.id,this.toolExecution?event=>this.toolExecution(thread.id,request.params.turnId,event,context.observeCommands && request.params.arguments?.stdin===undefined ? {argv:[toolFlux.bin??'flux',...request.params.arguments.args],cwd:thread.cwd}:undefined):undefined)
          : request.params.tool === FLUX_SKILL_TOOL.name ? toolFlux.skill(request.params.arguments) : projectQueryRoots(queryContext.queryCwd ?? thread.cwd, request.params.arguments, queryContext.queryRoots);
        if (!live()) return;
        const current = this.context(thread.id);
        current.validate?.(thread);
        return this.rpc.respond(request.id, { contentItems: [{ type: 'inputText', text: JSON.stringify(result) }], success: result.exitCode === undefined || (result.exitCode === 0 && !result.signal) });
      } catch (error) { if (!live()) return; return this.rpc.respond(request.id, { contentItems: [{ type: 'inputText', text: [FLUX_TOOL.name, FLUX_SKILL_TOOL.name].includes(request.params.tool) ? 'Flux 未完成：' + (error instanceof FluxError ? error.message : '执行结果未确认，请查询原操作状态，不要盲目重发。') : '查询被拒绝：仅允许项目内非敏感普通文本文件，检查路径、操作及大小限制。' }], success: false }); }
      finally { if (this.requests.get(request.id) === request) this.requests.delete(request.id); }
    }
    // Keep resolution/completion effective while a submission is awaiting its ID.
    this.requests.set(request.id, request);
    if (context.acceptsRun && !await context.acceptsRun(request.params.turnId)) {
      this.requests.delete(request.id);
      return;
    }
    if (!this.requests.has(request.id) || !this.context(request.params.threadId).active) return;
    const methods = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput'];
    if (!methods.includes(request.method)) {
      this.requests.delete(request.id);
      this.rpc.reject(request.id);
      await this.eventHandler({ type: 'message', sessionId: request.params.threadId, runId: request.params.turnId, text: `Codex 请求了暂不支持的交互：${request.method}，已拒绝该请求。` });
      return;
    }
    const p = request.params;
    const isQuestion = request.method === 'item/tool/requestUserInput';
    // Display the full protocol request, including writeStdin/network context.
    let details = isQuestion ? p.questions : { ...p };
    request.approvable = false; // Enable only after full details were delivered.
    let canApprove = true;
    if (request.method === 'item/fileChange/requestApproval') {
      let changes = this.fileChanges.get(JSON.stringify([p.threadId, p.turnId, p.itemId]))?.changes;
      if (!changes) {
        // Pending approvals may be replayed on resume without item/started.
        try {
          await this.read(p.threadId, false);
          changes = (await this.turnDetails(p.threadId, p.turnId)).find(item => item.id === p.itemId && item.type === 'fileChange')?.changes;
        } catch { /* Missing details must never permit approval. */ }
      }
      canApprove = !p.grantRoot && Array.isArray(changes) && changes.length > 0 && changes.every(change => typeof change.path === 'string' && change.path && typeof change.diff === 'string' && change.kind);
      details = { ...p, changes, approvalRestriction: canApprove ? undefined : '无法确认完整文件变更或请求涉及会话级授权；飞书仅允许拒绝，请在终端查看并处理批准。' };
    }
    if (!this.requests.has(request.id) || !this.context(p.threadId).active) return;
    await this.interactionHandler({ id: request.id, sessionId: p.threadId, runId: p.turnId,
      kind: isQuestion ? 'question' : 'approval', details, questions: p.questions, canApprove });
  }

  respond(id, response) {
    const request = this.requests.get(id);
    if (!request || !this.context(request.params.threadId).active) throw new Error('请求已过期。');
    const p = request.params;
    let result;
    if (request.method === 'item/tool/requestUserInput') {
      result = { answers: Object.fromEntries(Object.entries(response.answers).map(([id, values]) => [id, { answers: values }])) };
    } else if (request.method === 'item/permissions/requestApproval') {
      result = { permissions: response.decision === 'approve' ? p.permissions : {}, scope: 'turn' };
    } else {
      const decision = response.decision === 'approve' ? 'accept' : 'decline';
      if (p.availableDecisions && !p.availableDecisions.includes(decision)) throw new Error('Codex 没有提供该决定，请在终端回答。');
      result = { decision };
    }
    this.rpc.respond(id, result);
    this.requests.delete(id);
  }
}
