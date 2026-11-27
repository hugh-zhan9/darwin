import { assertStateReadable } from '../packages/god-core/runtime-compat.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { FileCache } from './cache.mjs';
import { relative, isAbsolute, resolve, dirname, basename, join } from 'node:path';
import {realpathSync} from 'node:fs';
import { sameTarget, sameAccount, isPrivateTarget } from './target.mjs';
import { recoverInputs, holdUnsubmittedInputs } from './inputs.mjs';
import { holdUnsubmittedWorkItems } from './workitems.mjs';
import { logEvent } from './diagnostics.mjs';
import { usageSnapshot } from './usage.ts';

const activeStates=new Set(['starting','running','waiting','unknown']);
function canonical(path){
  if(typeof path!=='string'||!isAbsolute(path))return null;
  try{return realpathSync(path);}catch(error){if(error.code!=='ENOENT')return null;const parent=dirname(path);if(parent===path)return null;const root=canonical(parent);return root&&join(root,basename(path));}
}
const contains=(base,path)=>{const rel=relative(base,path);return rel===''||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../');};
const readonly=row=>['inspect','read'].includes(row.access)&&!row.protected;
const ownerKey=row=>row.source==='workflow'&&row.workflowId?'workflow:'+row.workflowId:row.source==='collaboration'&&row.collaborationId?'collaboration:'+row.collaborationId:row.source==='workitem'&&row.workItemId?'workitem:'+row.workItemId:null;
const hash = text => createHash('sha256').update(text).digest('hex');
export class Runs {
  constructor({ store, config, messenger, now = Date.now, log = console.error }) {
    Object.assign(this, { store, config, messenger, now, log });
    store.fenceContinuityConfig();
    this.cache = new FileCache({ store, config, now });
    this.sending = new Set();
    this.slots = new Set(store.runRecords().filter(row => !row.external && !row.executionEnded && ['running', 'starting', 'waiting', 'unknown'].includes(row.state)).map(row => row.id));
    this.queue = [];
    this.lastSource = 'task';
    this.closed = false;
  }
  recover() {
    assertStateReadable(this.store.dir);
    recoverInputs(this.store, this.now());
    for (const row of this.store.runRecords()) {
      if (!this.store.canExecuteRun(row)) continue;
      const input = row.inputId && this.store.input(row.inputId);
      if (input?.runId === row.id && input.phase === 'awaiting_resume' && !row.turnId) {
        this.finish(row.id, 'cancelled'); this.store.updateRun(row.id, { executionEnded: true, recoveryReason: 'awaiting_input_confirmation' });
      } else if (['queued', 'starting', 'running', 'waiting'].includes(row.state)) this.finish(row.id, row.state === 'queued' ? 'cancelled' : 'unknown');
      for (const item of this.store.deliveries(row.id)) if (item.state === 'sending') this.store.saveDelivery({ ...item, state: 'unknown' });
    }
    this.prune();
  }
  create(data) {
    const row = this.store.createRun({ id: randomUUID(), state: 'starting', startedAt: this.now(), endedAt: null, model: null, ...data, workspacePaths:this.workspacePaths(data) });
    this.diagnostic('run.created', row); return row;
  }
  diagnostic(event, row, error) { logEvent(this.log, event, { ...row, runId: row.id }, error, [this.config.appSecret]); }
  accepted(id, sessionId, turnId) { const row = this.store.runRecord(id); const updated = this.store.updateRun(id, { sessionId, turnId, state: row.endedAt ? row.state : 'running' }); this.diagnostic('run.accepted', updated); return updated; }
  recordUsage(backend, event) {
    const row = this.store.runForTurn(event.sessionId, event.runId), scope = event.usage?.scope;
    if (!row || !this.store.canExecuteRun(row) || row.backend !== backend || !['turn', 'session'].includes(scope)) return;
    this.store.updateRun(row.id, { usage: { ...row.usage, [scope]: usageSnapshot(scope, event.usage) } });
  }
  finish(id, state) {
    const endedAt = this.now(), expiresAt = endedAt + (this.config.retentionDays ?? 7) * 86400000;
    const previous=this.store.runRecord(id);
    // Lifecycle finish can be replayed during recovery. Preserve the first
    // confirmed end of an admitted execution separately from that lifecycle.
    const confirmedEnd=Number.isFinite(previous.executionStartedAt)&&previous.executionEndedAt==null&&previous.executionEnded===true&&['completed','failed','interrupted','cancelled'].includes(state);
    const row = this.store.updateRun(id, { state, endedAt, expiresAt, ...(confirmedEnd?{executionEndedAt:endedAt}:{}) });
    for (const input of this.store.inputs()) if (this.store.canExecuteInput(input) && input.runId === id && input.phase === 'queued' && !input.continuationId && ['cancelled', 'failed'].includes(state)) this.store.updateInput(input.messageId, input.revision, { phase: state });
    if (!this.store.inputs().some(input => input.runId === id && input.phase === 'awaiting_resume')) this.cache.extend(id, expiresAt);
    this.diagnostic('run.finished', row);
    if (state !== 'unknown') { this.slots.delete(id); this.drain(); }
    return row;
  }
  overlaps(a, b) {
    const left = this.config.projects[a], right = this.config.projects[b];
    if (!left || !right) return a === b;
    const contains = (base, path) => { const rel = relative(base, path); return rel === '' || (!rel.startsWith('..' + '/') && rel !== '..' && !isAbsolute(rel)); };
    return contains(left, right) || contains(right, left);
  }
  workspacePaths(row){
    let paths=row.workspacePaths?.length?row.workspacePaths:row.cwd?[row.cwd]:null;
    if(!paths&&row.source==='collaboration'){const owner=row.evolutionId?row:this.store.collaboration(row.collaborationId);const evolution=owner?.evolutionId&&this.store.evolution(owner.evolutionId);if(evolution?.workspace)paths=[evolution.workspace];}
    if(!paths&&row.source==='workflow'&&row.workflowId){
      const d=this.store.workRecord('wb_deliveries',row.workflowId);
      if(d?.repositories?.length)paths=d.repositories.map((_,i)=>d.workspaces?.[i]?.path??join(this.config.stateDir??this.store.dir,'workbench-worktrees',`${d.id}-${i}`));
      else if(d?.workspaces?.length&&d.workspaces.every(ws=>ws?.path))paths=d.workspaces.map(ws=>ws.path);
    }
    paths??=[this.config.projects[row.project]];
    const actual=paths.map(canonical);
    if(actual.length&&actual.every(Boolean))return [...new Set(actual)];
    const fallback=canonical(this.config.projects[row.project]);return fallback?[fallback]:[];
  }
  matchesWorkspace(row,cwd){return JSON.stringify(row.workspacePaths??this.workspacePaths(row))===JSON.stringify(this.workspacePaths({cwd}));}
  overlapsRuns(a,b){
    const left=this.workspacePaths(a),right=this.workspacePaths(b);
    return left.length&&right.length?left.some(x=>right.some(y=>contains(x,y)||contains(y,x))):typeof a.project==='string'&&typeof b.project==='string'&&this.overlaps(a.project,b.project);
  }
  projectOwner(query) {
    const run=typeof query==='string'?{project:query}:query;
    return [...this.store.collaborationRecords().map(row=>({...row,source:'collaboration',collaborationId:row.id,ownerKind:'collaboration',ownerId:row.id})),...this.store.workItemRecords().map(row=>({...row,source:'workitem',workItemId:row.id,ownerKind:'workitem',ownerId:row.id})),...this.store.workRows('wb_deliveries').map(row=>({...row,source:'workflow',workflowId:row.id,ownerKind:'workflow',ownerId:row.id}))].filter(row => row.projectTicket && this.overlapsRuns(row,run))
      .sort((a, b) => a.projectTicket - b.projectTicket)[0];
  }
  roomRun(row) { return row.executionMode === 'room/v1' || row.source === 'workflow' && this.store.workRecord('wb_deliveries', row.workflowId)?.executionMode === 'room/v1'; }
  projectAllowed(row) {
    const active=this.store.runRecords().filter(other=>other.id!==row.id&&!other.executionEnded&&activeStates.has(other.state)&&(this.slots.has(other.id)||other.external));
    if(row.sessionId&&active.some(other=>other.sessionId===row.sessionId))return false;
    if(readonly(row))return true;
    const owner=this.projectOwner(row),key=ownerKey(row);
    if(owner&&ownerKey(owner)!==key)return false;
    return !active.some(other=>!(key&&ownerKey(other)===key&&!this.roomRun(row)&&!this.roomRun(other))&&!readonly(other)&&this.overlapsRuns(other,row));
  }
  capacity(row) {
    const continuation=this.store.continuationForSource(row.sessionId);
    if(continuation?.inputBoundary&&!(row.purpose==='continuity-summary'&&row.continuationId===continuation.id&&continuation.state==='summarizing'&&continuation.summaryRunId===row.id))return false;
    if (!this.store.canExecuteRun(row) || this.maintenance) return false;
    if (!this.projectAllowed(row)) return false;
    const active = [...this.slots].map(id => this.store.runRecord(id)).filter(Boolean);
    return active.length < (this.config.maxConcurrentRuns ?? 2) && active.filter(item => item.backend === row.backend).length < (this.config.maxConcurrentPerAgent ?? this.config.maxConcurrentRuns ?? 2);
  }
  schedule(row, work, valid = () => true) {
    this.store.assertRunWritable(row);
    if (this.closed) throw new Error('网关正在关闭。');
    if (this.maintenance) { this.finish(row.id, 'cancelled'); throw Object.assign(new Error('god 正在更新本机应用，本次任务未提交，请稍后重试。'), { submitted: false, status: 'cancelled' }); }
    if (row.sessionId && this.queue.some(job => job.row.sessionId === row.sessionId)) { this.finish(row.id, 'cancelled'); throw new Error('当前会话已有排队任务。'); }
    let resolve, reject;
    const done = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    const job = { row, work, valid, resolve, reject };
    const queued = !this.capacity(row) || this.queue.some(item => this.capacity(item.row));
    if (queued) {
      if (this.queue.length >= (this.config.maxQueuedRuns ?? 20)) { this.finish(row.id, 'cancelled'); throw new Error('任务队列已满，请稍后再试。'); }
      this.store.updateRun(row.id, { state: 'queued' }); this.diagnostic('run.queued', { ...row, state: 'queued' }); this.queue.push(job); this.drain();
    } else this.launch(job);
    return { queued, done };
  }
  launch(job) {
    this.store.assertRunWritable(this.store.runRecord(job.row.id));
    this.slots.add(job.row.id); this.lastSource = job.row.source;
    this.store.updateRun(job.row.id, { state: 'starting', executionStartedAt: this.now() });
    void (async () => {
      if (!job.valid()) { const error = new Error('排队期间会话或任务已变化，未执行。'); error.status = 'cancelled'; throw error; }
      return await job.work();
    })().then(job.resolve, error => {
      const row = this.store.runRecord(job.row.id);
      this.diagnostic('run.launch_failed', row, error);
      if (!row.endedAt) this.finish(row.id, error.status ?? 'unknown');
      job.reject(error);
    });
  }
  drain() {
    if (this.closed) return;
    while (true) {
      let index = this.queue.findIndex(job => job.row.source !== this.lastSource && this.capacity(job.row));
      if (index < 0) index = this.queue.findIndex(job => this.capacity(job.row));
      if (index < 0) return;
      this.launch(this.queue.splice(index, 1)[0]);
    }
  }
  accountAllows(row, scope) {
    if (!row) return false;
    if (!scope) return true; // local callers retain their established permission checks
    try {
      const target = this.store.target(scope);
      const original = row.target ? this.store.target(row.target) : { ...this.store.identity, scope: 'private', chatId: 'legacy-run' };
      return sameAccount(target, original);
    } catch { return false; }
  }
  cancel(id,{continuationHeld=false,scope}={}) {
    const index = this.queue.findIndex(job => job.row.id === id && this.accountAllows(job.row,scope));
    if (index < 0) throw new Error('此运行未在排队；执行中的任务请用 /stop 或 /tasks stop。');
    const [job] = this.queue.splice(index, 1);
    const error = new Error('排队任务已取消。'); error.status = 'cancelled';if(continuationHeld)error.continuationHeld=true;
    this.finish(id, 'cancelled'); job.reject(error);
  }
  queued(scope) { return this.queue.filter(job => this.accountAllows(job.row,scope)).map(job => `${job.row.id} · ${job.row.project} · ${job.row.backend} · ${job.row.source}`).join('\n') || '暂无排队任务。'; }
  close() { this.closed = true;for(const id of holdUnsubmittedWorkItems(this.store))this.finish(id,'cancelled'); holdUnsubmittedInputs(this.store, this.now()); for (const job of [...this.queue]) this.cancel(job.row.id); }
  validTarget(row) {
    if (!this.store.canExecuteRun(row)) return false;
    if (row.source === 'workitem') {
      const attempt=this.store.workAttempt(row.attemptId), member=this.store.workSession(row.sessionId);
      return !!attempt && member?.attempt_id===attempt.id && attempt.runId===row.id && sameTarget(row.target,this.store.target(this.config.ownerOpenId)) && !!this.config.projects[row.project];
    }
    if (row.source === 'collaboration') {
      const owner = this.store.collaboration(row.collaborationId), member = this.store.collaborationMember(row.sessionId);
      return !!owner?.target && member?.collaboration_id === owner.id && sameTarget(owner.target, row.target) && owner.target.rootMessageId === row.target.rootMessageId &&
        (owner.scope.type === 'private' || this.store.group(owner.target) === owner.project);
    }
    if (row.source === 'task') return sameTarget(row.target, this.store.target(this.config.ownerOpenId)) && !!this.config.projects[row.project];
    const route = this.store.route(row.sessionId);
    return sameTarget(route, row.target) && (isPrivateTarget(route) || route.rootMessageId === row.target.rootMessageId) && this.store.binding(row.target) === row.sessionId &&
      (isPrivateTarget(row.target) || this.store.group(row.target) === row.project);
  }
  live(row) { return !!row && (!row.expiresAt || row.expiresAt > this.now()); }
  add(runId, kind, payload, key = JSON.stringify(payload)) {
    const id = hash(`${runId}:${kind}:${key}`), old = this.store.delivery(id);
    if (old) return old;
    return this.store.saveDelivery({ id, runId, kind, payload, state: 'pending', createdAt: this.now() });
  }
  fileFailure(runId, name, key = name) {
    const item = this.add(runId, 'file', { name }, key);
    return item.payload?.fileId ? item : this.store.saveDelivery({ ...item, state: 'failed' });
  }
  async send(item, valid = () => true, signal, explicitResend = false) {
    if (!explicitResend && this.store.delivery(item.id)?.state !== 'pending') return;
    if (this.sending.has(item.id)) throw new Error('该结果正在交付。');
    const row = this.store.runRecord(item.runId);
    const check = () => !signal?.aborted && valid() && this.live(this.store.runRecord(item.runId)) && this.validTarget(row) &&
      (item.kind !== 'file' || row.source === 'task' || this.store.threadMode(row.sessionId) === 'write');
    if (!check()) throw new Error('结果已过期或原会话绑定已变化，未发送。');
    this.sending.add(item.id);
    try {
      const file = item.kind === 'file' ? this.cache.read(item.payload.fileId, row.target) : null;
      this.store.saveDelivery({ ...item, state: 'sending' });
      if (file) await this.messenger.sendFile(row.target, file, check, signal);
      else if (item.kind === 'report') {
        if (item.payload.card) await this.messenger.card(row.target, item.payload.card, check, signal);
        else await this.messenger.send(row.target, item.payload.text, check, signal);
      }
      else if (item.kind === 'card') await this.messenger.card(row.target, item.payload, check, signal);
      else await this.messenger.send(row.target, item.payload, check, signal);
      this.store.saveDelivery({ ...item, state: 'delivered' });
    } catch (error) { this.store.saveDelivery({ ...item, state: this.store.delivery(item.id)?.state === 'sending' ? 'unknown' : 'failed' }); throw error; }
    finally { this.sending.delete(item.id); }
  }
  async resend(id, scope) {
    const row = this.store.runRecord(id);
    if (!this.accountAllows(row,scope) || !this.live(row) || !row.endedAt || !this.validTarget(row)) throw new Error('运行未结束、已过期或原会话绑定已变化，不能补发。');
    const items = this.store.deliveries(id);
    if (!items.length || items.some(item => !Object.hasOwn(item, 'payload'))) throw new Error('没有可补发的结果。');
    let failed = 0;
    for (const item of items) try { await this.send(item, undefined, undefined, true); } catch { failed++; }
    return `已向原会话补发 ${items.length - failed} 项，失败或未确认 ${failed} 项；未重新执行 Agent。此前未确认的消息可能重复。`;
  }
  describe(id, scope) {
    this.prune();
    const rows = (id ? [this.store.runRecord(id)] : this.store.runRecords()).filter(row => this.accountAllows(row,scope)).slice(0,20);
    if (!rows.length) return '暂无运行记录。';
    return rows.map(row => {
      const items = this.store.deliveries(row.id);
      const summary = `${row.id}\n${row.source === 'task' ? `定时任务 ${row.taskId}` : row.source === 'collaboration' ? `协作 ${row.collaborationId} · ${row.label}` : '聊天'} · ${row.project} · ${row.backend} · 模型 ${row.model ?? '未知'}\n${row.state} · ${Math.max(0, Math.round(((row.endedAt ?? this.now()) - row.startedAt) / 1000))} 秒 · 交付 ${items.map(item => item.state).join(', ') || '暂无'}`;
      if (!id) return summary;
      if (!this.live(row)) return summary + '\n结果已过期。';
      return summary + (row.error ? '\n错误说明：' + row.error : '') + ((row.resultRecovered || !items.length) && row.result ? '\n\n原轮次已保存的输出：\n' + row.result : '') + '\n\n' + items.map(item => item.kind === 'file' ? `附件：${this.store.cachedFile(item.payload?.fileId)?.name ?? item.payload?.name ?? '已过期'}` : item.kind === 'report' ? item.payload?.text : typeof item.payload === 'string' ? item.payload : JSON.stringify(item.payload)).join('\n\n');
    }).join('\n\n');
  }
  prune() {
    this.store.pruneInputs(this.now());
    for (const row of this.store.runRecords()) if (this.store.canExecuteRun(row) && !this.live(row)) {
      for (const item of this.store.deliveries(row.id)) if (!this.sending.has(item.id)) {
        if(item.continuityArtifact&&this.store.continuityLogical(item.logicalSessionId))continue;
        const { payload, ...metadata } = item; this.store.saveDelivery({ ...metadata, state: 'expired' });
      }
    }
    for (const [id, state] of Object.entries(this.store.taskRecords())) {
      const row = state.activeRunId && this.store.runRecord(state.activeRunId);
      if (row && this.store.canExecuteRun(row) && !this.live(row) && (state.lastError || state.lastPreview)) this.store.saveTask(id, { ...state, lastError: null, lastPreview: null });
    }
    this.cache.prune();
    this.store.pruneWorkbenchEvents?.();
  }
}
