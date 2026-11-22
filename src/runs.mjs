import { assertStateReadable } from '../packages/god-core/runtime-compat.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { FileCache } from './cache.mjs';
import { relative, isAbsolute, resolve, dirname, basename, join } from 'node:path';
import {realpathSync} from 'node:fs';
import { sameTarget, isPrivateTarget } from './target.mjs';
import { recoverInputs, holdUnsubmittedInputs } from './inputs.mjs';
import { holdUnsubmittedWorkItems } from './workitems.mjs';
import { logEvent } from './diagnostics.mjs';
import { usageSnapshot } from './usage.ts';
import { ownsDeliveryExecution, recordDeliveryHandoff, toolPreparationFailure } from './delivery-evolution-executor.mjs';

const activeStates=new Set(['starting','running','waiting','unknown']);
const repairRun=row=>row?.backend==='local' && row.purpose==='delivery-repair';
const repairEnded=r=>!!(r?.repairIntent && r.executionEnded===true && r.repairExit?.claim===r.repairAdmission && r.repairExit?.intent===r.repairIntent &&
  (Number.isInteger(r.repairExit.code) && r.repairExit.signal===null || r.repairExit.code===null && /^SIG[A-Z0-9]+$/.test(r.repairExit.signal)));
const sameIntent=(fact,r)=>!!fact && !!r?.repairAdmission && !!r.repairIntent && fact.claim===r.repairAdmission && fact.intent===r.repairIntent;
const receivedRepair=r=>repairEnded(r) && r.repairExit.code===0 && r.repairExit.problem===null && sameIntent(r.repairHandoff,r) && /^[0-9a-f]{64}$/.test(r.repairHandoff.candidateDigest);
const missingHandoff=toolBlockReason=>Object.assign(new Error('修复候选交接未获确认，未标记完成。'),{code:'candidate_handoff_unconfirmed',...(toolBlockReason&&{toolBlockReason})});
export const repairFailed=r=>repairRun(r) && !!r.repairAdmission && repairEnded(r) && !r.repairHandoff && r.repairNotSubmitted!==r.repairIntent && ['candidate_failed','candidate_protocol'].includes(r.repairExit.problem);
export const unsubmitted=r=>r.repairIntent?r.repairNotSubmitted===r.repairIntent:!r.executionStartedAt || !!r.repairAdmission;
function recordedPreparation(r){
  const saved=r.repairPreparation, current=toolPreparationFailure(r,saved?.reason);
  return current && current.claim===saved.claim && current.intent===saved.intent?current:null;
}
export function repairCancellationReason(r){
  if(!repairRun(r) || r.state!=='cancelled' || !r.endedAt || r.repairExit || r.repairHandoff || r.repairIntent && !r.repairAdmission || !unsubmitted(r))return null;
  return recordedPreparation(r)?.reason??'tool_run_not_submitted';
}
const executing=r=>repairRun(r) && r.repairIntent?!repairEnded(r) && !unsubmitted(r):!r.executionEnded;
const pendingRepair=(row,store,work)=>repairRun(row) && ownsDeliveryExecution(work,store,row) && !row.repairIntent && !row.executionStartedAt && !row.endedAt && !row.executionEnded && ['starting','queued'].includes(row.state);
const duplicateRepair=()=>Object.assign(new Error('修复运行已经派发或不再待派发，原运行保持不变。'),{code:'delivery_repair_already_claimed'});
const maintenanceError=()=>Object.assign(new Error('god 正在更新本机应用，本次任务未提交，请稍后重试。'),{submitted:false,status:'cancelled'});
function canonical(path){
  if(typeof path!=='string'||!isAbsolute(path))return null;
  try{return realpathSync(path);}catch(error){if(error.code!=='ENOENT')return null;const parent=dirname(path);if(parent===path)return null;const root=canonical(parent);return root&&join(root,basename(path));}
}
const contains=(base,path)=>{const rel=relative(base,path);return rel===''||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../');};
const readonly=row=>['inspect','read'].includes(row.access)&&!row.protected;
const ownerKey=row=>row.source==='workflow'&&row.workflowId?'workflow:'+row.workflowId:row.source==='collaboration'&&row.collaborationId?'collaboration:'+row.collaborationId:row.source==='workitem'&&row.workItemId?'workitem:'+row.workItemId:null;
const hash = text => createHash('sha256').update(text).digest('hex');
export class Runs {
  #recoveredRepairs = new Map();
  constructor({ store, config, messenger, now = Date.now, log = console.error }) {
    Object.assign(this, { store, config, messenger, now, log });
    store.fenceContinuityConfig();
    this.cache = new FileCache({ store, config, now });
    this.sending = new Set();
    const held=store.runRecords().filter(row=>!row.external && executing(row) && activeStates.has(row.state));
    this.slots=new Set(held.map(row=>row.id));
    for(const row of held)this.#rememberRepair(row);
    this.queue = [];
    this.lastSource = 'task';
    this.closed = false;
  }
  #rememberRepair(row){
    if(repairRun(row) && row.repairAdmission && row.repairIntent && !this.#recoveredRepairs.has(row.id))
      this.#recoveredRepairs.set(row.id,{claim:row.repairAdmission,intent:row.repairIntent});
  }
  setInstallationMaintenance(check) { this.installationMaintenance = check; }
  get maintenance() { return !!(this.maintenanceFlag || this.installationMaintenance?.()); }
  set maintenance(value) { this.maintenanceFlag = value; }
  #reconcileRepairSlots(){
    let released=false;
    for(const [id,held] of this.#recoveredRepairs){
      const live=this.store.runRecord(id);
      // Only the physical occupancy is ours to reconcile, not candidate receipt
      // or lifecycle state. A replacement's terminal fact is not this slot's.
      if(!repairRun(live) || live.external || !this.store.canExecuteRun(live) || !sameIntent(held,live) || !(repairEnded(live) || unsubmitted(live)))continue;
      this.#recoveredRepairs.delete(id);this.slots.delete(id);released=true;
    }
    return released;
  }
  recover() {
    assertStateReadable(this.store.dir);
    recoverInputs(this.store, this.now());
    for (const row of this.store.runRecords()) {
      if (!this.store.canExecuteRun(row)) continue;
      const input = row.inputId && this.store.input(row.inputId);
      if(repairRun(row) && (['starting','queued','running','waiting'].includes(row.state) || row.state==='unknown' && (repairEnded(row) || unsubmitted(row)))) {
        // Reconcile from the intent and wait, never from the queue label alone.
        if(!unsubmitted(row) && !repairEnded(row)){this.slots.add(row.id);this.#rememberRepair(row);}
        this.finish(row.id,'unknown');
      } else if (input?.runId === row.id && input.phase === 'awaiting_resume' && !row.turnId) {
        this.finish(row.id, 'cancelled'); this.store.updateRun(row.id, { executionEnded: true, recoveryReason: 'awaiting_input_confirmation' });
      } else if (['queued', 'starting', 'running', 'waiting'].includes(row.state)) this.finish(row.id, row.state === 'queued' ? 'cancelled' : 'unknown');
      for (const item of this.store.deliveries(row.id)) if (item.state === 'sending') this.store.saveDelivery({ ...item, state: 'unknown' });
    }
    if(this.#reconcileRepairSlots())this.drain();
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
  // Explicit acknowledgement by the actual receiver; durable before finish
  // so recovery can consume the same fact without the bytes or a new launch.
  confirmDeliveryResult(id,work,candidate){
    if(this.closed)throw missingHandoff();
    const receipt=recordDeliveryHandoff(this.store,id,work,candidate);
    if(!receipt.confirmed){
      this.finish(id,'interrupted',work);throw missingHandoff(receipt.toolBlockReason);
    }
    const completed=this.finish(id,'completed',work);
    if(completed?.state!=='completed')throw missingHandoff();
    return completed;
  }
  finish(id, state, repairWork, toolBlockReason) {
    const endedAt = this.now(), expiresAt = endedAt + (this.config.retentionDays ?? 7) * 86400000;
    const previous=this.store.runRecord(id);
    const persist=(r,next,extra)=>{
      const confirmedEnd=Number.isFinite(r.executionStartedAt)&&r.executionEndedAt==null&&r.executionEnded===true&&['completed','failed','interrupted','cancelled'].includes(next);
      return this.store.updateRun(id,{state:next,endedAt,expiresAt,...(confirmedEnd?{executionEndedAt:endedAt}:{}),...extra});
    };
    const row=repairWork || repairRun(previous)?this.store.atomic(()=>{
      const live=this.store.runRecord(id);
      const held=this.#recoveredRepairs.get(id);
      if(!repairRun(live) || held && !sameIntent(held,live) || repairWork && !ownsDeliveryExecution(repairWork,this.store,live))return null;
      if(receivedRepair(live))return live.endedAt && live.state==='completed'?live:persist(live,'completed');
      if(live.endedAt && ['cancelled','failed','interrupted'].includes(live.state) && (unsubmitted(live) || repairEnded(live)))return live;
      if(state==='completed')throw missingHandoff();
      if(unsubmitted(live)){
        const preparation=recordedPreparation(live)??toolPreparationFailure(live,toolBlockReason);
        return persist(live,'cancelled',preparation?{repairPreparation:preparation}:undefined);
      }
      if(!repairEnded(live))return persist(live,'unknown');
      if(repairFailed(live))return persist(live,'failed');
      if(live.recoveryReason==='candidate_handoff_unconfirmed' || live.state==='unknown' || state==='unknown' || state==='interrupted')
        return persist(live,'interrupted',{recoveryReason:'candidate_handoff_unconfirmed'});
      return persist(live,state);
    },{deliveryFindings:true}):persist(previous,state);
    if(!row)return;state=row.state;
    for (const input of this.store.inputs()) if (this.store.canExecuteInput(input) && input.runId === id && input.phase === 'queued' && !input.continuationId && ['cancelled', 'failed'].includes(state)) this.store.updateInput(input.messageId, input.revision, { phase: state });
    if (!this.store.inputs().some(input => input.runId === id && input.phase === 'awaiting_resume')) this.cache.extend(id, expiresAt);
    this.diagnostic('run.finished', row);
    if (state !== 'unknown') { this.#recoveredRepairs.delete(id);this.slots.delete(id); this.drain(); }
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
    const active=this.store.runRecords().filter(other=>other.id!==row.id&&executing(other)&&activeStates.has(other.state)&&(this.slots.has(other.id)||other.external));
    if(row.sessionId&&active.some(other=>other.sessionId===row.sessionId))return false;
    if(readonly(row))return true;
    const owner=this.projectOwner(row),key=ownerKey(row);
    if(owner&&ownerKey(owner)!==key)return false;
    return !active.some(other=>!(key&&ownerKey(other)===key&&!this.roomRun(row)&&!this.roomRun(other))&&!readonly(other)&&this.overlapsRuns(other,row));
  }
  capacity(row) {
    this.#reconcileRepairSlots();
    const continuation=this.store.continuationForSource(row.sessionId);
    if(continuation?.inputBoundary&&!(row.purpose==='continuity-summary'&&row.continuationId===continuation.id&&continuation.state==='summarizing'&&continuation.summaryRunId===row.id))return false;
    if (!this.store.canExecuteRun(row) || this.maintenance) return false;
    if (!this.projectAllowed(row)) return false;
    const active = [...this.slots].map(id => this.store.runRecord(id)).filter(Boolean);
    return active.length < (this.config.maxConcurrentRuns ?? 2) && active.filter(item => item.backend === row.backend).length < (this.config.maxConcurrentPerAgent ?? this.config.maxConcurrentRuns ?? 2);
  }
  schedule(row, work, valid = () => true) {
    const actual=this.store.runRecord(row.id);
    if(repairRun(actual) || repairRun(row)){
      if(this.closed || this.store.db.isTransaction)throw new Error('修复运行须由活动的 Runs 在事务外派发。');
      // Before maintenance, queue or slot changes, reserve this exact Run once.
      // A second scheduler (even with a stale row) must not finish the first.
      row=this.store.atomic(()=>{
        const live=this.store.runRecord(row.id);
        if(!pendingRepair(live,this.store,work) || live.repairScheduled)throw duplicateRepair();
        const claimed=this.store.updateRun(live.id,{repairScheduled:true});if(!claimed)throw duplicateRepair();return claimed;
      },{deliveryFindings:true});
    }
    this.store.assertRunWritable(row);
    if (this.closed) throw new Error('网关正在关闭。');
    if (this.maintenance) { this.finish(row.id, 'cancelled', repairRun(row)?work:undefined); throw maintenanceError(); }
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
    const id=job.row.id;
    const admitted=this.store.atomic(()=>{
      const live=this.store.runRecord(id);
      if(repairRun(job.row) && (!pendingRepair(live,this.store,job.work) || !live.repairScheduled))return 'duplicate';
      this.store.assertRunWritable(live);
      if(this.maintenance)return 'maintenance';
      return this.store.updateRun(id,{state:'starting',executionStartedAt:this.now()}) ? undefined : 'duplicate';
    },{deliveryFindings:true});
    if(admitted==='duplicate'){job.reject(duplicateRepair());return;}
    if(admitted==='maintenance'){this.finish(id,'cancelled',repairRun(job.row)?job.work:undefined);job.reject(maintenanceError());return;}
    this.slots.add(id); this.lastSource = job.row.source;
    void (async () => {
      if (!job.valid()) { const error = new Error('排队期间会话或任务已变化，未执行。'); error.status = 'cancelled'; throw error; }
      return await job.work();
    })().then(job.resolve, error => {
      const row = this.store.runRecord(job.row.id);
      this.diagnostic('run.launch_failed', row, error);
      if(repairRun(job.row)){
        if(error.code!=='delivery_repair_already_claimed' && (!row.endedAt || repairEnded(row) || unsubmitted(row)))
          this.finish(row.id,error.status??'unknown',job.work,error.toolBlockReason??'tool_preparation_failed');
      }else if(!row.endedAt)this.finish(row.id,error.status??'unknown');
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
  cancel(id,{continuationHeld=false}={}) {
    const index = this.queue.findIndex(job => job.row.id === id);
    if (index < 0) throw new Error('此运行未在排队；执行中的任务请用 /stop 或 /tasks stop。');
    const [job] = this.queue.splice(index, 1);
    const error = new Error('排队任务已取消。'); error.status = 'cancelled';if(continuationHeld)error.continuationHeld=true;
    this.finish(id, 'cancelled',repairRun(job.row)?job.work:undefined); job.reject(error);
  }
  queued() { return this.queue.map(job => `${job.row.id} · ${job.row.project} · ${job.row.backend} · ${job.row.source}`).join('\n') || '暂无排队任务。'; }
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
  async resend(id) {
    const row = this.store.runRecord(id);
    if (!this.live(row) || !row.endedAt || !this.validTarget(row)) throw new Error('运行未结束、已过期或原会话绑定已变化，不能补发。');
    const items = this.store.deliveries(id);
    if (!items.length || items.some(item => !Object.hasOwn(item, 'payload'))) throw new Error('没有可补发的结果。');
    let failed = 0;
    for (const item of items) try { await this.send(item, undefined, undefined, true); } catch { failed++; }
    return `已向原会话补发 ${items.length - failed} 项，失败或未确认 ${failed} 项；未重新执行 Agent。此前未确认的消息可能重复。`;
  }
  describe(id) {
    this.prune();
    const rows = id ? [this.store.runRecord(id)].filter(Boolean) : this.store.runRecords().slice(0, 20);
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
  }
}
