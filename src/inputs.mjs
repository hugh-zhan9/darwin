import { randomUUID,createHash } from 'node:crypto';
import { sameTarget, isPrivateTarget, sameChat, rootTarget } from './target.mjs';
import { isChannelOwner } from './channels/index.mjs';

// Startup classification does not submit, schedule or infer a native turn.
export function holdUnsubmittedInputs(store, now = Date.now()) {
  store.pruneInputs(now);
  for (const row of store.inputs()) if (store.canExecuteInput(row) && row.formatVersion === 1 && row.inputKind === 'model' && row.submissionPhase === 'not_submitted' && ['received', 'preparing', 'prepared', 'queued'].includes(row.phase)) store.updateInput(row.messageId, row.revision, { phase: 'awaiting_resume' });
}
export function recoverInputs(store, now = Date.now()) {
  holdUnsubmittedInputs(store, now);
  for (const row of store.inputs()) if (store.canExecuteInput(row) && row.formatVersion === 1 && row.inputKind === 'model' && row.phase === 'submitting') store.updateInput(row.messageId, row.revision, { phase: 'unknown', submissionPhase: 'unknown' });
}

// Input facts belong to the existing inbound row. Runs remain the only scheduler.
export class Inputs {
  constructor({ store, runs, config, now = Date.now }) { Object.assign(this, { store, runs, config, now }); }
  prune() { this.store.pruneInputs(this.now()); }
  budget(row, old) {
    const added = this.store.inputContentBytes(row) - this.store.inputContentBytes(old);
    // Submission/unknown/terminal metadata must remain writable when content quota is full.
    if (added <= 0) return;
    if (this.store.inputBytes() + added + this.store.cachedFiles().reduce((sum, file) => sum + file.size, 0) > (this.config.cacheMaxBytes ?? 1073741824)) throw Object.assign(new Error('输入缓存容量不足，未保存或提交。'), { submitted: false });
  }
  claim(message, target, command = false) {
    // Commands retain ID-only dedup. Never exempt arbitrary command bodies from quota.
    if (command || message.text.startsWith('/')) return this.store.claim(message.messageId, target);
    target = this.store.target(target);
    this.prune();
    if (this.store.messageTarget(message.messageId) !== undefined) return false;
    const sessionId = this.store.binding(target), mode = sessionId ? this.store.threadMode(sessionId) : null;
    const row = { formatVersion: 1, messageId: message.messageId, revision: 0, phase: 'received', submissionPhase: 'not_submitted',
      sourceCreatedAt: message.createdAt ?? null, channel: target.channel, accountId: target.accountId, target, senderId: message.senderId,
      inputKind: sessionId ? 'model' : 'unbound',
      sessionId: sessionId ?? null, bindingRevision: sessionId ? this.store.sessionMetadata(sessionId)?.binding_revision ?? 0 : null,
      modelRevision: sessionId ? this.store.sessionMetadata(sessionId)?.model_revision ?? 0 : null,
      mode, model: sessionId ? this.store.sessionModel(sessionId) ?? null : null,
      payload: { text: message.text, imageKeys: message.imageKeys ?? [], files: message.files ?? [] },
      preparedRefs: [], attemptId: null, receivedAt: this.now(), expiresAt: this.now() + (this.config.retentionDays ?? 7) * 86400000 };
    this.budget(row);
    return this.store.claim(message.messageId, target, row);
  }
  change(id, patch, phases) {
    const old = this.store.input(id);
    if (!old) return;
    const row = { ...old, ...patch, revision: old.revision + 1 };
    this.budget(row, old);
    return this.store.updateInput(id, old.revision, patch, phases);
  }
  assertTarget(row, target, thread) {
    target = this.store.target(target);
    if (row.inputKind !== 'model' || row.sessionId !== thread.id || !sameTarget(row.target, target) || this.store.binding(target) !== row.sessionId ||
        row.bindingRevision !== (this.store.sessionMetadata(thread.id)?.binding_revision ?? 0) || row.mode !== this.store.threadMode(thread.id) || row.model !== (this.store.sessionModel(thread.id) ?? null) || (row.modelRevision ?? 0) !== (this.store.sessionMetadata(thread.id)?.model_revision ?? 0) || (row.project && this.config.projects[row.project] !== thread.cwd) || (!isPrivateTarget(target) && this.config.projects[this.store.group(target)] !== thread.cwd)) {
      throw Object.assign(new Error('原输入的会话、绑定或权限／模型已变化，未提交。'), { submitted: false });
    }
    if (row.expiresAt <= this.now()) throw Object.assign(new Error('原输入已过期，未提交。'), { submitted: false });
  }
  initialBinding(row, target, thread) {
    const route = this.store.route(thread.id), entry = this.store.messageTarget(row.messageId);
    const sameRoute = value => sameTarget(value && this.store.target(value), this.store.target(target)) && (isPrivateTarget(target) || value?.rootMessageId === target.rootMessageId);
    const project = isPrivateTarget(target) ? Object.entries(this.config.projects ?? {}).find(([, cwd]) => cwd === thread.cwd)?.[0] : this.store.group(target);
    const mode = this.store.threadMode(thread.id);
    const derivedTopic = row.inputKind === 'unbound' && !isPrivateTarget(row.target) && !row.target.topicId && typeof target === 'object' && sameChat(rootTarget(target), rootTarget(row.target)) && target.rootMessageId === (row.nativeMessageId ?? row.messageId) && mode === 'read';
    const owner = isChannelOwner(this.config, row.senderId, row.target);
    if ((!sameRoute(row.target) && !derivedTopic) || !sameRoute(entry) || !sameRoute(route) || this.store.binding(target) !== thread.id || !project || this.store.readWake(thread.id) ||
        this.config.projects?.[project] !== thread.cwd || (!owner && (isPrivateTarget(target) || mode !== 'read' || this.store.mode(target) !== 'read'))) {
      throw Object.assign(new Error('首次输入的入口、项目或角色权限未确认，未提交。'), { submitted: false });
    }
    return { inputKind: 'model', target, project, bindingFixed: true,
      observedBinding: row.observedBinding ?? { target: row.target, sessionId: row.sessionId, bindingRevision: row.bindingRevision, mode: row.mode, model: row.model, modelRevision: row.modelRevision },
      sessionId: thread.id, bindingRevision: this.store.sessionMetadata(thread.id)?.binding_revision ?? 0,
      mode, model: this.store.sessionModel(thread.id) ?? null, modelRevision: this.store.sessionMetadata(thread.id)?.model_revision ?? 0 };
  }
  holdForContinuation(id, sessionId) {
    const operation=this.store.continuationForSource(sessionId);
    if(!operation?.inputBoundary)return null;
    const row=id&&this.store.input(id);
    if(!row || row.sessionId!==sessionId || row.submissionPhase!=='not_submitted' || !['received','preparing','prepared','queued'].includes(row.phase)) throw Object.assign(new Error('续接期间输入无法确认，保留原记录。'),{submitted:false});
    this.change(id,{continuationId:operation.id,minReader:Math.max(row.minReader??0,3)});
    return operation;
  }
  holdCancelledContinuation(operationId,{includeUnassigned=false}={}) {
    const op=this.store.continuation(operationId);if(op?.state!=='cancelled')return;
    const source=this.store.continuitySegment(op.logicalId,op.sourceEpoch)?.nativeSessionId;
    for(const row of this.store.inputs()){
      const recovered=row.resumed&&row.continuityRecovery?.operationId===op.id&&row.continuityRecovery.revision===op.revision;
      const owned=row.continuationId===op.id||includeUnassigned&&!row.continuationId&&[source,op.targetSessionId].includes(row.sessionId);
      if(owned&&!recovered&&row.submissionPhase==='not_submitted'&&['received','preparing','prepared','queued'].includes(row.phase))this.change(row.messageId,{phase:'awaiting_resume',continuationId:op.id});
    }
  }
  assertContinuationAdmission(id,{automatic=false}={}) {
    const row=id&&this.store.input(id),op=row?.continuationId&&this.store.continuation(row.continuationId);
    if(op?.state!=='cancelled')return;
    const recovery=row.continuityRecovery;
    if(!automatic&&row.resumed&&recovery?.operationId===op.id&&recovery.revision===op.revision)return;
    this.holdCancelledContinuation(op.id);
    throw Object.assign(new Error('续接已取消；原输入已保留，须本人明确恢复。'),{code:'continuity_cancelled',submitted:false,status:'cancelled',continuationHeld:true});
  }
  begin(id, target, thread, { initialBinding = false,continuityReplay=false } = {}) {
    this.assertContinuationAdmission(id,{automatic:continuityReplay});
    const row = id && this.store.input(id);
    if (!row) return null;
    target = this.store.target(target);
    const first = initialBinding && row.phase === 'received' && row.submissionPhase === 'not_submitted' && !row.attemptId && !row.resumed && !row.bindingFixed;
    const pin = first ? this.initialBinding(row, target, thread) : {};
    const fixed = { ...row, ...pin };
    if (fixed.inputKind !== 'model') return null;
    this.assertTarget(fixed, target, thread);
    const project = fixed.project ?? (isPrivateTarget(target) ? Object.entries(this.config.projects ?? {}).find(([, cwd]) => cwd === thread.cwd)?.[0] : this.store.group(target));
    this.change(id, { ...pin, phase: 'preparing', project }, ['received']);
    return id;
  }
  reserveResume(id, revision, target, thread) {
    this.prune();
    const row = this.store.input(id);
    if (!row || row.revision !== revision || row.phase !== 'awaiting_resume' || row.submissionPhase !== 'not_submitted' || !row.payload) throw new Error('输入已变化、已过期或不可恢复，请刷新面板。');
    this.assertTarget(row, target, thread);
    if (thread.status?.type !== 'idle' || thread.turns?.some(turn => turn.status === 'inProgress')) throw new Error('原会话仍在执行，未恢复为补充要求。');
    const history = row.attemptId ? [...(row.attemptHistory ?? []), { attemptId: row.attemptId, runId: row.runId }] : row.attemptHistory ?? [];
    const op=row.continuationId&&this.store.continuation(row.continuationId);
    return this.change(id, { phase: 'received', resumed: true, attemptHistory: history,...(op?.state==='cancelled'?{continuityRecovery:{operationId:op.id,revision:op.revision}}:{}) }, ['awaiting_resume']);
  }
  discard(id, revision) {
    this.prune(); const row = this.store.input(id);
    if (!row || row.revision !== revision || row.phase !== 'awaiting_resume') throw new Error('输入已变化或不再等待恢复。');
    return this.change(id, { phase: 'cancelled', payload: null, preparedInput: null, preparedRefs: [] }, ['awaiting_resume']);
  }
  materialize(row) {
    for (const ref of row.preparedRefs ?? []) this.runs.cache.read(ref, row.target);
    return row.preparedInput.map(item => item.type === 'image'
      ? { type: 'image', url: `data:${item.mime};base64,${this.runs.cache.read(item.fileId, row.target).bytes.toString('base64')}` }
      : { ...item });
  }
  prepared(id, input, refs) {
    if (!id) return;
    this.change(id, { preparedInput: input, preparedRefs: refs, phase: 'prepared' }, ['preparing']);
  }
  associate(id, record, refs) {
    this.assertContinuationAdmission(id,{automatic:record.continuityReplay===true});
    if (!id) { this.runs.cache.associate(refs, record.id); return; }
    this.store.atomic(() => {
      this.runs.cache.associate(refs, record.id);
      const row = this.change(id, { phase: 'queued', runId: record.id, attemptId: randomUUID() }, ['prepared']);
      this.store.updateRun(record.id, { inputId: id, inputIds: [...new Set([...(record.inputIds ?? []), id])], attemptId: row.attemptId });
    });
    const continuationId=this.store.input(id)?.continuationId;
    if(continuationId)queueMicrotask(()=>this.continuationReady?.(continuationId));
  }
  createRun(id, data, refs) {
    return this.store.atomic(() => {
      this.assertContinuationAdmission(id,{automatic:data.continuityReplay===true});
      const input=id&&this.store.input(id),operationId=input?.continuationId??data.continuationBootstrap?.operationId,op=operationId&&this.store.continuation(operationId);
      let record;
      if(op?.state==='bound'&&op.continuationIntent===null){
        if(!data.continuationBootstrap)throw new Error('首条输入缺少冻结接棒材料。');
        const run={id:randomUUID(),startedAt:this.now(),endedAt:null,...data,workspacePaths:this.runs.workspacePaths(data)};
        this.store.beginContinuationSend(op.id,op.revision,run,{promptDigest:data.continuationBootstrap?.promptDigest??createHash('sha256').update(JSON.stringify(input.preparedInput)).digest('hex'),inputIds:input?[input.messageId]:[],hostIntent:input?undefined:data.hostSubmission,verify:()=>this.store.binding(input?.target??data.target)===op.targetSessionId});record=this.store.runRecord(run.id);
      }else if(op?.state==='cancelled'&&data.continuationBootstrap){
        record=this.runs.create({...data,continuationId:op.id});this.store.reserveSegmentMaterial(record.sessionId,record.id,data.continuationBootstrap.promptDigest);
      }else {if(data.continuationBootstrap)throw new Error('原接棒提交意图已变化，未重复发送。');record=this.runs.create(data);}
      this.associate(id,record,refs);return this.store.runRecord(record.id);
    });
  }
  submitting(id, target, thread) {
    if (!id) return;
    try {
      if(this.holdForContinuation(id,thread.id))throw Object.assign(new Error('输入已排队等待续接，未发送到原段。'),{submitted:false,status:'cancelled',continuationHeld:true});
      const row = this.store.input(id);this.assertContinuationAdmission(id,{automatic:this.store.runRecord(row.runId)?.continuityReplay===true});this.assertTarget(row, target, thread);
      this.change(id, { phase: 'submitting', submissionPhase: 'submitting' }, ['queued']);
    } catch (error) { if(error.continuationHeld)throw error;throw Object.assign(error, { submitted: false, status: 'failed' }); }
  }
  accepted(id, sessionId, turnId) {
    if (!id) return;
    const row = this.store.input(id);
    if (!turnId || sessionId !== row?.sessionId) throw new Error('原生轮次身份无效，输入结果未知。');
    this.change(id, { phase: 'accepted', submissionPhase: 'accepted', turnId }, ['submitting']);
  }
  releaseUnsubmitted(row) {
    if(row?.continuationId&&row.submissionPhase==='not_submitted'&&['failed','cancelled','expired'].includes(row.phase))this.continuationReady?.(row.continuationId,{released:true,sessionId:row.sessionId});
  }
  failed(id, error) {
    if(error?.continuationHeld)return;
    const row = id && this.store.input(id);
    if (!row) return;
    if(['expired','cancelled','failed'].includes(row.phase)){this.releaseUnsubmitted(row);return;}
    if(['accepted','unknown','awaiting_resume'].includes(row.phase))return;
    const knownUnsubmitted = error?.submitted === false && error?.status === 'failed';
    const unknown = row.phase === 'submitting' && !knownUnsubmitted;
    const next=this.change(id, { phase: unknown ? 'unknown' : 'failed', submissionPhase: unknown ? 'unknown' : knownUnsubmitted ? 'not_submitted' : row.submissionPhase, ...(knownUnsubmitted && error.failureCode === 'preparation_failed' ? { failureCode: error.failureCode } : {}) });
    this.releaseUnsubmitted(next);
  }
}
