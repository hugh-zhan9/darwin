import { randomUUID } from 'node:crypto';
import { requireValue } from '../packages/god-core/errors.mjs';
import { formalPublicationReader, githubPublicationReader } from '../packages/god-core/runtime-compat.mjs';
import { fingerprint } from './evolution-policy.mjs';
import { backendOf } from './agents/identity.mjs';
import { contextInstanceId } from './agents/context-health.mjs';
import { deliveryObservationAllowed, deliveryTargetGrant, prepareDeliveryGrant, deliverySummaryValue, githubRepository, githubReleaseRef, githubInstanceScope, toolPublicationScope } from './delivery-evolution-policy.mjs';

// Installed inside the Store's existing gateway.sqlite migration transaction.
const toolBlockReasons = ['tool_executor_unavailable', 'tool_reviewer_unavailable', 'tool_preparation_failed', 'tool_stage_failed', 'tool_run_not_submitted'];
export const deliveryFindingsSchema = `
  CREATE TABLE IF NOT EXISTS delivery_evo_findings (
    id TEXT PRIMARY KEY, target_id TEXT NOT NULL, target_project TEXT NOT NULL, target_type TEXT NOT NULL,
    repository_digest TEXT NOT NULL, fault_digest TEXT NOT NULL,
    observed_version TEXT NOT NULL, source_delivery TEXT NOT NULL, source_project TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    owner TEXT NOT NULL DEFAULT 'pending', repair_ref TEXT UNIQUE, progress TEXT NOT NULL DEFAULT 'attributed',
    proof_digest TEXT, version TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS delivery_evo_active_fault ON delivery_evo_findings(repository_digest,fault_digest) WHERE progress <> 'resolved';
  CREATE TABLE IF NOT EXISTS delivery_evo_tool_block (
    finding_id TEXT PRIMARY KEY REFERENCES delivery_evo_findings(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, reason TEXT NOT NULL CHECK(reason IN (${toolBlockReasons.map(reason => `'${reason}'`).join(',')}))
  );
  CREATE TABLE IF NOT EXISTS delivery_evo_observations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL REFERENCES wb_deliveries(id) ON DELETE CASCADE,
    event_key TEXT NOT NULL UNIQUE, observed_at INTEGER NOT NULL, data TEXT NOT NULL,
    finding_id TEXT REFERENCES delivery_evo_findings(id), attribution TEXT
  );
  CREATE INDEX IF NOT EXISTS delivery_evo_page ON delivery_evo_observations(delivery_id,seq);
  CREATE INDEX IF NOT EXISTS delivery_evo_fault_history ON delivery_evo_findings(repository_digest,fault_digest,observed_version);
  CREATE TABLE IF NOT EXISTS delivery_evo_claims (
    finding_id TEXT PRIMARY KEY REFERENCES delivery_evo_findings(id), event_key TEXT NOT NULL,
    repair_policy_digest TEXT NOT NULL, resolved_through_seq INTEGER
  );
  CREATE TABLE IF NOT EXISTS delivery_evo_operations (
    id TEXT PRIMARY KEY, repair_ref TEXT NOT NULL REFERENCES delivery_evo_findings(repair_ref), step TEXT NOT NULL,
    generation INTEGER NOT NULL, intent TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'intent', revision INTEGER NOT NULL DEFAULT 0,
    receipt TEXT, UNIQUE(repair_ref,step,generation)
  );`;

const invalid = ok => requireValue(ok, 'invalid_delivery_evidence', '交付证据或身份无效。', 400);
const conflict = ok => requireValue(ok, 'idempotency_conflict', '同一身份对应不同事实，已保留原记录。');
const stale = ok => requireValue(ok, 'stale_action', '记录已变化，请核对当前结果。');
const integer = value => Number.isSafeInteger(value) && value >= 0;
const matches = (re, value) => typeof value === 'string' && re.test(value);
const id = v => matches(/^[\w-]{1,128}$/, v) && !Object.hasOwn(Object.prototype, v);
// Room protocol IDs are bound SQL values, never JavaScript property names.
const roomTaskId = v => matches(/^[\w-]{1,200}$/, v);
const validReferences = input => ['attemptId', 'artifactId'].every(k => input[k] === undefined || id(input[k])) && (input.taskId === undefined || roomTaskId(input.taskId));
const digest = v => matches(/^[a-f0-9]{64}$/, v);
const commit = v => digest(v) || matches(/^[a-f0-9]{40}$/, v);
const version = v => commit(v) || matches(/^v?\d{1,10}\.\d{1,10}\.\d{1,10}(?:-(?:alpha|beta|rc)\.\d{1,8})?$/, v);
const fields = (v, allowed) => v && [Object.prototype, null].includes(Object.getPrototypeOf(v)) && Object.keys(v).every(k => allowed.includes(k));
const exact = (v, keys) => fields(v, keys) && keys.every(k => Object.hasOwn(v, k));
const privateId = value => { invalid(typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 512); return fingerprint(value); };
const ord = n => integer(n) && n <= 0x7fffffff;

function originOf(origin, attemptId) {
  switch (origin?.kind) {
    case 'check': {
      const keys = ['repoIndex', 'executionIndex', 'commandIndex'];
      invalid(attemptId && exact(origin, ['kind', ...keys]) && keys.every(k => ord(origin[k])));
      return { kind: 'check', repoIndex: origin.repoIndex, executionIndex: origin.executionIndex, commandIndex: origin.commandIndex };
    }
    case 'native':
      invalid(attemptId && exact(origin, ['kind', 'backend', 'sessionId', 'turnId', 'itemId']) && ['codex', 'claude', 'pi'].includes(origin.backend));
      return { kind: 'native', backend: origin.backend, sessionDigest: privateId(origin.sessionId), turnDigest: privateId(origin.turnId), itemDigest: privateId(origin.itemId) };
    default:
      invalid(['review', 'stage', 'decision', 'room-task', 'room-plan', 'room-integration'].includes(origin?.kind) && fields(origin, ['kind', 'factId', 'ordinal']) && ord(origin.ordinal ?? 0));
      return { kind: origin.kind, factDigest: privateId(origin.factId), ordinal: origin.ordinal ?? 0 };
  }
}
function observationRow(row) {
  return row && { ...JSON.parse(row.data), deliveryId: row.delivery_id, eventKey: row.event_key, seq: row.seq, observedAt: row.observed_at,
    ...(row.finding_id && { findingId: row.finding_id, attribution: JSON.parse(row.attribution) }) };
}
// A reason belongs to this exact finding revision, not to later progress.
const toolBlockJoin = 'LEFT JOIN delivery_evo_tool_block b ON b.finding_id=f.id AND b.revision=f.revision';
const safeToolBlock = r => r.owner==='independent_repair' && ['blocked','committed'].includes(r.progress) && toolBlockReasons.includes(r.reason) ? { blockedReason:r.reason } : {};
const bindingKeys = ['targetId', 'repositoryDigest', 'remoteId', 'releaseRef', 'expectedOldHead', 'approvedTree', 'channelId', 'instanceId', 'channelBindingDigest', 'policyDigest'];
const artifactBindingKeys = [...bindingKeys, 'mergeCommit', 'artifactDigest'];
const githubBindingKeys = ['kind','targetId','repositoryDigest','remote','releaseRef','expectedOldHead','approvedTree','githubBindingDigest','policyDigest'];
const githubInstanceKeys = [...githubBindingKeys,'instanceId','mergeCommit','artifactDigest'];
const githubDeploymentKeys = ['instanceBindingDigest','instancePolicyDigest','pushReceiptDigest'];
const pushId = repairRef => fingerprint([repairRef,'push',1]);
// Both rows are selected by their newest generation before checking the current
// version. A stale receipt must not reappear when a later intent lacks one.
const latestFormalStep = (alias, step) => `LEFT JOIN delivery_evo_operations ${alias} ON f.progress='published' AND f.owner='independent_repair' AND f.target_type<>'business'
  AND ${alias}.id=(SELECT op.id FROM delivery_evo_operations op WHERE op.repair_ref=f.repair_ref AND op.step='${step}' ORDER BY op.generation DESC LIMIT 1)`;
const matchingArtifactBinding = artifactBindingKeys.map(key=>`json_extract(i.intent,'$.binding.${key}')=json_extract(p.intent,'$.binding.${key}')`).join(' AND ');
const matchingReceipt = alias => `json_extract(${alias}.receipt,'$.state')=${alias}.state
  AND json_extract(${alias}.receipt,'$.operationId')=${alias}.id AND json_extract(${alias}.receipt,'$.expectedVersion')=f.version`;
const installationStatus = readers => `CASE WHEN p.min_reader IN (${readers.filter(reader=>reader!==githubPublicationReader).join(',')}) AND i.min_reader=p.min_reader
  AND (p.min_reader=${formalPublicationReader} OR f.target_type='darwin')
  AND p.state='verified' AND i.state IN ('failed','unknown')
  AND ${matchingReceipt('p')} AND ${matchingReceipt('i')}
  AND json_extract(p.receipt,'$.receiptDigest')=f.proof_digest AND length(json_extract(i.receipt,'$.receiptDigest'))=64
  AND json_extract(p.receipt,'$.bindingDigest')=json_extract(i.receipt,'$.bindingDigest')
  AND json_extract(p.intent,'$.expectedVersion')=f.version AND json_extract(i.intent,'$.expectedVersion')=f.version
  AND json_extract(p.intent,'$.binding.targetId')=f.target_id AND json_extract(p.intent,'$.binding.repositoryDigest')=f.repository_digest
  AND ${matchingArtifactBinding}
  THEN i.state END AS installation_status`;
const latestGitStep = (alias,step) => `LEFT JOIN delivery_evo_operations ${alias} ON f.owner='independent_repair' AND f.target_type<>'business'
  AND f.progress IN (${step==='push'?"'committed',":''}'published','installed','verified','resolved') AND ${alias}.id=(SELECT op.id FROM delivery_evo_operations op
    WHERE op.repair_ref=f.repair_ref AND op.step='${step}' ORDER BY op.generation DESC LIMIT 1)`;
const projectedOperation = alias => `CASE WHEN ${alias}.min_reader=${githubPublicationReader} THEN
  json_object('id',${alias}.id,'state',${alias}.state,'intent',json(${alias}.intent),'receipt',json(${alias}.receipt),'evidence',json(${alias}.formal_evidence)) END`;
function githubProjection(row, readers) {
  if (!readers.includes(githubPublicationReader) || !row.git_push) return {};
  const push = JSON.parse(row.git_push), {binding,expectedVersion}=push.intent;
  const matches = op => op.receipt?.operationId===op.id && op.receipt.state===op.state && op.receipt.expectedVersion===op.intent.expectedVersion &&
    op.receipt.bindingDigest===fingerprint(op.intent.binding) && op.receipt.receiptDigest===fingerprint([op.id,op.receipt.bindingDigest,op.intent.expectedVersion,op.evidence]);
  if (binding.kind!=='github' || binding.targetId!==row.target_id || binding.repositoryDigest!==row.repository_digest) return {};
  if (row.progress==='committed') {
    if (row.version===expectedVersion && matches(push)) {
      const outcomes={formal_git_rejected:'rejected',formal_git_paused:'paused',formal_git_authorization_changed:'authorization_changed'};
      if (push.state==='failed' && typeof push.evidence==='string' && Object.hasOwn(outcomes,push.evidence)) return {githubPushStatus:outcomes[push.evidence]};
      if (push.state==='unknown') return {githubPushStatus:'unknown'};
    }
    return {};
  }
  if (push.state!=='verified' || !matches(push) || push.receipt.externalRef!==expectedVersion ||
      push.evidence?.head!==expectedVersion || push.evidence.remote!==binding.remote || push.evidence.releaseRef!==binding.releaseRef ||
      row.progress==='published' && (row.version!==expectedVersion || row.proof_digest!==push.receipt.receiptDigest)) return {};
  const install = JSON.parse(row.git_install), verify = JSON.parse(row.git_verify);
  let status = 'unverified';
  if (install && install.intent.binding.mergeCommit===expectedVersion && githubBindingKeys.every(key=>install.intent.binding[key]===binding[key]) && (!install.intent.binding.instanceBindingDigest || install.intent.binding.pushReceiptDigest===push.receipt.receiptDigest) && matches(install)) {
    if (['failed','unknown'].includes(install.state)) status=install.state;
    if (install.state==='verified' && verify && verify.intent.expectedVersion===install.intent.expectedVersion &&
        [...githubInstanceKeys,...githubDeploymentKeys].every(key=>verify.intent.binding[key]===install.intent.binding[key]) && matches(verify)) {
      if (verify.state==='failed') status='fault_failed';
      if (verify.state==='verified' && ['verified','resolved'].includes(row.progress) && row.version===verify.intent.expectedVersion &&
          row.proof_digest===verify.receipt.receiptDigest) status='verified';
    }
  }
  return {githubPush:expectedVersion,installationStatus:status};
}
const selectFinding = `SELECT f.*, c.event_key AS claim_event_key, c.repair_policy_digest, b.reason,
  e.delivery_id AS claim_delivery, json_extract(e.data,'$.project') AS claim_project FROM delivery_evo_findings f
  LEFT JOIN delivery_evo_claims c ON c.finding_id=f.id LEFT JOIN delivery_evo_observations e ON e.event_key=c.event_key AND e.finding_id=f.id ${toolBlockJoin}`;
function findingRow(r) {
  return r && { id: r.id, targetId: r.target_id, targetProject: r.target_project, targetType: r.target_type, repositoryDigest: r.repository_digest, faultDigest: r.fault_digest, observedVersion: r.observed_version,
    sourceDeliveryId: r.source_delivery, sourceProject: r.source_project, claimEventKey: r.claim_event_key, claimDeliveryId: r.claim_delivery, claimSourceProject: r.claim_project, repairPolicyDigest: r.repair_policy_digest,
    revision: r.revision, owner: r.owner, repairRef: r.repair_ref, progress: r.progress, proofDigest: r.proof_digest, version: r.version, ...safeToolBlock(r) };
}
function authorizationOf({binding,repairRef}) {
  if (binding.instanceBindingDigest) return {action:'install',digest:binding.instancePolicyDigest,publication:githubInstanceScope(binding,
    {pushOperationId:pushId(repairRef),commit:binding.mergeCommit,instanceId:binding.instanceId},binding.instanceBindingDigest)};
  return {action:'publish',digest:binding.policyDigest,publication:{...toolPublicationScope(binding),bindingDigest:binding.githubBindingDigest??binding.channelBindingDigest}};
}
function validateIntent(v) {
  invalid(exact(v, ['repairRef', 'step', 'generation', 'binding', 'expectedVersion']) && id(v.repairRef) && ['merge', 'push', 'publish', 'install', 'verify'].includes(v.step) && ord(v.generation) && v.generation >= 1 && version(v.expectedVersion));
  const b = v.binding;
  if (b?.kind==='github') {
    const modern=Object.hasOwn(b,'instanceBindingDigest');
    invalid(['push','install','verify'].includes(v.step) && exact(b,v.step==='push'?githubBindingKeys:modern?[...githubInstanceKeys,...githubDeploymentKeys]:githubInstanceKeys) &&
      (!modern || githubDeploymentKeys.every(key=>digest(b[key]))) &&
      id(b.targetId) && githubRepository(b.remote) && githubReleaseRef(b.releaseRef) &&
      [b.repositoryDigest,b.policyDigest,b.githubBindingDigest].every(digest) && commit(b.expectedOldHead) && commit(b.approvedTree));
    if (v.step==='push') invalid(v.generation===1 && commit(v.expectedVersion) && v.expectedVersion!==b.expectedOldHead);
    else invalid(id(b.instanceId) && commit(b.mergeCommit) && digest(b.artifactDigest));
    return;
  }
  invalid(v.step!=='push');
  invalid(exact(b, v.step === 'merge' ? bindingKeys : artifactBindingKeys) && [b.targetId, b.remoteId, b.channelId, b.instanceId].every(id) && [b.repositoryDigest, b.policyDigest, b.channelBindingDigest].every(digest) && commit(b.expectedOldHead) && commit(b.approvedTree) && matches(/^refs\/heads\/[\w./-]{1,160}$/, b.releaseRef) && !b.releaseRef.includes('..') && !b.releaseRef.includes('//'));
  if (v.step !== 'merge') invalid(commit(b.mergeCommit) && digest(b.artifactDigest));
}

/** Domain access on the owning Store connection. Only host-confirmed facts and
 * receipts enter here; this module neither runs nor authorizes external work. */
export class DeliveryFindings {
  #store; #db; #config; #reserved = false; #prepared; #codexProofs = new WeakMap();
  constructor(store, config) { this.#store = store; this.#db = store.db; this.#config = config; }
  // Composable local writes only. It is too late to promise serialization after
  // a legacy deferred BEGIN: never run that callback or replay an outer unit.
  atomic(work, operation) {
    requireValue(!this.#db.isTransaction || this.#reserved && operation === undefined, 'delivery_write_boundary_required', '请从最外层事务认领修复。');
    invalid(typeof work === 'function' && work.constructor?.name !== 'AsyncFunction');
    const prepared = operation === undefined ? this.#prepared : this.#prepare(operation);
    return this.#write(() => {
      const previous = this.#reserved, previousGrant = this.#prepared;
      this.#reserved = true; this.#prepared = prepared;
      try { const result = work(); invalid(!result || typeof result.then !== 'function'); return result; }
      finally { this.#reserved = previous; this.#prepared = previousGrant; }
    });
  }
  // Store.atomic joins an existing transaction. Keep this sub-write all or
  // nothing even if the enclosing workflow catches an error and keeps going.
  #write(work) {
    // Take the writer reservation before reading the CAS candidate. A blocked
    // contender then sees the committed state (or the rolled-back predecessor).
    // Scope the busy handler to this local transaction, never to an unrelated
    // legacy Store call or to the workflow's external command.
    const nested = this.#db.isTransaction, previous = this.#db.prepare('PRAGMA busy_timeout').get().timeout;
    this.#db.exec('PRAGMA busy_timeout=1500');
    try {
      this.#db.exec(nested ? 'SAVEPOINT delivery_evo_write' : 'BEGIN IMMEDIATE');
      try {
        // A surrounding deferred BEGIN may not yet hold a reservation. Acquire
        // it before any read; no row or trigger is touched. A pre-existing read
        // snapshot that cannot upgrade must fail closed, never replay its work.
        if (nested) this.#db.exec('UPDATE delivery_evo_claims SET event_key=event_key WHERE 0');
        const result = work();
        this.#db.exec(nested ? 'RELEASE delivery_evo_write' : 'COMMIT');
        return result;
      } catch (error) {
        this.#db.exec(nested ? 'ROLLBACK TO delivery_evo_write; RELEASE delivery_evo_write' : 'ROLLBACK');
        throw error;
      }
    } catch (error) {
      requireValue((error.errcode & 255) !== 5, 'delivery_write_busy', '原事务尚未结束；未确认本次写入，请核对已提交状态。');
      throw error;
    } finally { this.#db.exec(`PRAGMA busy_timeout=${previous}`); }
  }
  #delivery(deliveryId) {
    const d = id(deliveryId) && this.#db.prepare("SELECT id,json_extract(data,'$.project') AS project FROM wb_deliveries WHERE id=?").get(deliveryId);
    requireValue(d, 'delivery_not_found', '交付不存在。', 404); return d;
  }
  observation(key) { return observationRow(this.#db.prepare('SELECT * FROM delivery_evo_observations WHERE event_key=?').get(key)); }
  #references(input, delivery) {
    const record = (table, key) => {
      if (key === undefined) return;
      const row = (table === 'wb_room_tasks' ? roomTaskId(key) : id(key)) && this.#store.workRecord(table, key);
      invalid(row && row.id === key && row.deliveryId === delivery.id);
      return row;
    };
    invalid(validReferences(input));
    const artifact = record('wb_artifacts', input.artifactId);
    const attempt = record('wb_attempts', input.attemptId ?? artifact?.attemptId);
    const task = record('wb_room_tasks', input.taskId ?? artifact?.roomTaskId ?? attempt?.roomTaskId ?? undefined);
    if (artifact && attempt) {
      invalid(artifact.attemptId === attempt.id && ['sessionId', 'turnId', 'runId', 'backend'].every(k => artifact[k] == null || artifact[k] === attempt[k]));
    }
    if (task && attempt) invalid(attempt.roomTaskId === task.id);
    if (task && artifact) invalid((artifact.roomTaskId == null ? !!attempt : artifact.roomTaskId === task.id));
    let run;
    if (attempt?.runId != null) {
      invalid(id(attempt.runId));
      run = this.#store.runRecord(attempt.runId);
      invalid(run && !run.external && run.id === attempt.runId && run.attemptId === attempt.id && run.source === 'workflow' &&
        run.workflowId === delivery.id && run.project === delivery.project && ['backend', 'sessionId', 'turnId'].every(k => attempt[k] == null || run[k] === attempt[k]));
    }
    return { attempt, run, task, artifact };
  }
  // Host-only adapter seam: the caller supplies the gateway's live CodexAgent,
  // not a model result or a client-supplied tuple. Read only the persisted
  // attempt's turn, outside a transaction. The opaque witness has no raw item,
  // output or path, and cannot be reconstructed or transferred between Stores.
  async #codexTurn(agent, { deliveryId, attemptId, itemId:requestedItem }, single=false) {
    invalid(!this.#db.isTransaction && id(attemptId));
    const { CodexAgent } = await import('./agents/codex.mjs');
    invalid(!this.#db.isTransaction && agent instanceof CodexAgent && agent.id === 'codex' && agent.available && agent.config === this.#config && agent.executionItems === CodexAgent.prototype.executionItems);
    const d = this.#delivery(deliveryId);
    requireValue(deliveryObservationAllowed(this.#config, d.project), 'permission_denied', '该项目未启用交付观察。');
    const { attempt, run } = this.#references({ attemptId }, d);
    invalid(run && attempt.backend === 'codex' && typeof attempt.sessionId === 'string' && backendOf(attempt.sessionId) === 'codex');
    const { sessionId, turnId } = attempt;
    privateId(sessionId);privateId(turnId);if(single)privateId(requestedItem);
    if (run.instanceId != null) invalid(contextInstanceId('codex', agent.discoveryIdentity()) === run.instanceId);
    const items = await agent.executionItems(sessionId, turnId), byId = new Map();
    for(const item of items)byId.set(item.id,byId.has(item.id)?null:item);
    const receipt=(itemId,commandDigest)=>{
      const identity=originOf({kind:'native',backend:'codex',sessionId,turnId,itemId},attemptId),item=byId.get(itemId);
      invalid(item?.type==='commandExecution' && [item.sessionId,item.threadId].every(id=>id===undefined||id===sessionId) &&
        (item.turnId===undefined||item.turnId===turnId) && (item.status==='completed'||item.status==='failed'&&item.exitCode!==0) && ord(item.exitCode)&&item.exitCode<=255);
      if(commandDigest!==undefined){
        invalid(digest(commandDigest));
        if(typeof item.command!=='string'||typeof item.cwd!=='string'||!integer(item.startedAtMs)||fingerprint([item.command,item.cwd,item.startedAtMs])!==commandDigest)return null;
      }
      const proof=Object.freeze({exitCode:item.exitCode});
      this.#codexProofs.set(proof,fingerprint([deliveryId,d.project,attemptId,run.id,run.instanceId??null,identity]));
      return proof;
    };
    return {items,receipt};
  }
  async readCodexCommand(agent, binding) {
    const turn=await this.#codexTurn(agent,binding,true);return turn.receipt(binding.itemId,binding.commandDigest);
  }
  async inspectCodexTurn(agent,binding,select) {
    const {items,receipt}=await this.#codexTurn(agent,binding),commands=[];
    for(const row of items){
      // Declined/cancelled commands are not evidence of a failed check. A
      // previously pending receipt still has to match its own original item.
      if(row.type!=='commandExecution'||['declined','cancelled','interrupted'].includes(row.status))continue;
      const {id,command,cwd,startedAtMs,status,exitCode}=row,item={id,command,cwd,startedAtMs,status,exitCode};
      if(!select(item))continue;
      const proof=receipt(id,fingerprint([command,cwd,startedAtMs]));invalid(proof);
      if(exitCode!==0)commands.push({item,proof});
    }
    return {commands,output:items.filter(row=>row.type==='agentMessage').at(-1)?.text};
  }
  #verifyNative({ attempt, run }, origin, expected, actual, proof) {
    const { sessionId, turnId, itemId, backend } = origin;
    invalid(run && backendOf(sessionId) === backend && attempt.backend === backend && attempt.sessionId === sessionId && attempt.turnId === turnId);
    if (proof !== undefined) {
      const identity = originOf(origin, attempt.id);
      invalid(backend === 'codex' && this.#codexProofs.get(proof) === fingerprint([run.workflowId, run.project, attempt.id, run.id, run.instanceId ?? null, identity]) &&
        expected === 'check_passed' && (actual === `exit:${proof.exitCode}` || actual === 'check_failed' && proof.exitCode !== 0));
      return;
    }
    // Gateway.toolExecution owns hostToolGroups. Pi managed bash records the
    // same lifecycle under the exact executionGroup turn. A checkpoint, agent
    // report or a pending tool-use ID is not an exit receipt.
    const host = run.hostToolGroups ?? [], managed = run.executionGroup;
    invalid(Array.isArray(host));
    const items = host.filter(g => g?.id === itemId);
    if (backend === 'pi' && (managed || attempt.executionEvidence)) {
      invalid(managed?.turnId === turnId && managed.executionUnknown !== true && Array.isArray(managed.toolGroups));
      const matched = managed.toolGroups.filter(g => g?.id === itemId);
      if (attempt.executionEvidence || run.executionMode === 'room/v1' && matched.length) {
        const copy = attempt.executionEvidence;
        invalid(copy?.turnId === turnId && copy.executionUnknown !== true && Array.isArray(copy.toolGroups) &&
          fingerprint(copy.toolGroups.filter(g => g?.id === itemId)) === fingerprint(matched));
      }
      items.push(...matched);
    }
    invalid(items.length === 1);
    const [g] = items;
    invalid(g.state === 'exited' && Number.isSafeInteger(g.processGroupId) && g.processGroupId > 1 && expected === 'check_passed');
    if (g.exitCode == null) invalid(typeof g.exitSignal === 'string' && /^SIG[A-Z0-9]+$/.test(g.exitSignal) && actual === 'check_failed');
    else invalid(g.exitSignal == null && ord(g.exitCode) && g.exitCode <= 255 && (actual === `exit:${g.exitCode}` || actual === 'check_failed' && g.exitCode !== 0));
  }
  observe(input, codexProof) {
    // Opted-out delivery owners never need a writer reservation. Re-read the
    // live delivery under reservation before admitting an enabled observation.
    if (!deliveryObservationAllowed(this.#config, this.#delivery(input?.deliveryId).project)) return { status: 'disabled' };
    return this.#write(() => {
      const d = this.#delivery(input?.deliveryId);
      if (!deliveryObservationAllowed(this.#config, d.project)) return { status: 'disabled' };
      invalid(fields(input, ['deliveryId', 'stage', 'basisDigest', 'attemptId', 'taskId', 'artifactId', 'origin', 'expected', 'actual', 'observedAt']));
      const { observedAt, basisDigest } = input;
      const [stage, expected, actual] = ['stage', 'expected', 'actual'].map(k => deliverySummaryValue(k, input[k]));
      invalid(stage && expected && actual && digest(basisDigest) && (observedAt === undefined || integer(observedAt)));
      invalid(validReferences(input));
      // An explicit attempt suffices to locate a durable callback even after its
      // live Run/command group has disappeared. An artifact can also supply it.
      const attemptId = input.attemptId ?? (input.artifactId && this.#store.workRecord('wb_artifacts', input.artifactId)?.attemptId);
      const origin = originOf(input.origin, attemptId);
      const eventKey = 'ev_' + fingerprint([d.id, attemptId ?? null, origin]);
      const payload = taskId => JSON.stringify({ project: d.project, stage, expected, actual, basisDigest,
        ...(attemptId && {attemptId}), ...(taskId && {taskId}), ...(input.artifactId && {artifactId:input.artifactId}), origin });
      const old = this.#db.prepare('SELECT * FROM delivery_evo_observations WHERE event_key=?').get(eventKey);
      if (old) {
        const observation = observationRow(old);
        const taskId = input.taskId ?? (attemptId || input.artifactId ? observation.taskId : undefined);
        conflict(old.data === payload(taskId) && (observedAt === undefined || old.observed_at === observedAt));
        return { status:'duplicate', observation };
      }
      const execution = this.#references(input, d);
      if (origin.kind === 'native') this.#verifyNative(execution, input.origin, expected, actual, codexProof);
      else invalid(codexProof === undefined);
      const data = payload(execution.task?.id);
      this.#db.prepare('INSERT INTO delivery_evo_observations(delivery_id,event_key,observed_at,data) VALUES (?,?,?,?)').run(d.id, eventKey, observedAt ?? Date.now(), data);
      return { status: 'created', observation: this.observation(eventKey) };
    });
  }
  list(deliveryId, { afterSeq = 0, limit = 50 } = {}) {
    this.#delivery(deliveryId);
    requireValue(integer(afterSeq) && integer(limit) && limit >= 1 && limit <= 100, 'invalid_pagination', '分页参数无效。', 400);
    const rows = this.#db.prepare(`SELECT o.seq,o.event_key,o.observed_at,o.data,f.id,f.owner,f.progress,f.version,f.proof_digest,f.target_id,f.repository_digest,b.reason,
      ${installationStatus(this.#store.formalReaders)},${projectedOperation('g')} AS git_push,${projectedOperation('gi')} AS git_install,${projectedOperation('gv')} AS git_verify
      FROM delivery_evo_observations o LEFT JOIN delivery_evo_findings f ON f.id=o.finding_id ${toolBlockJoin}
      ${latestFormalStep('p','publish')} ${latestFormalStep('i','install')}
      ${latestGitStep('g','push')} ${latestGitStep('gi','install')} ${latestGitStep('gv','verify')}
      WHERE o.delivery_id=? AND o.seq>? ORDER BY o.seq LIMIT ?`).all(deliveryId, afterSeq, limit + 1);
    const items = rows.slice(0, limit).map(r => {
      const data = JSON.parse(r.data), [stage, expected, actual] = ['stage', 'expected', 'actual'].map(k => deliverySummaryValue(k, data[k]));
      invalid(stage && expected && actual);
      return { seq: r.seq, stage, observedAt: r.observed_at, expected, actual, evidenceRef: r.event_key,
        ...(r.id && { findingId: r.id, owner: r.owner, progress: r.progress }), ...(r.version && { version: r.version }),
        ...(r.installation_status && { installationStatus: r.installation_status }), ...githubProjection(r,this.#store.formalReaders), ...safeToolBlock(r) };
    });
    return { items, nextAfterSeq: rows.length > limit ? items.at(-1).seq : null };
  }
  finding(id) { return findingRow(this.#db.prepare(selectFinding + ' WHERE f.id=?').get(id)); }
  attribute(eventKey, attribution) {
    const a = attribution;
    invalid(fields(a, ['targetId', 'targetProject', 'targetType', 'repositoryDigest', 'faultDigest', 'observedVersion', 'basisDigest', 'acceptanceRef']) && id(a.targetId) && id(a.targetProject) && ['business', 'darwin', 'plugin', 'skill'].includes(a.targetType) && [a.repositoryDigest, a.faultDigest, a.basisDigest].every(digest) && version(a.observedVersion) && (a.acceptanceRef === undefined || digest(a.acceptanceRef)));
    return this.#write(() => {
      const o = this.observation(eventKey); invalid(o);
      if (o.findingId) { conflict(fingerprint(o.attribution) === fingerprint(a)); return { status: 'linked', finding: this.finding(o.findingId) }; }
      // A slow attribution can complete after resolution, even after a different
      // version is active. Use the durable observation order, never wall time.
      let f = findingRow(this.#db.prepare(selectFinding + ` WHERE repository_digest=? AND fault_digest=? AND observed_version=?
        AND target_id=? AND target_project=? AND target_type=? AND progress='resolved' AND resolved_through_seq>=?
        ORDER BY resolved_through_seq LIMIT 1`).get(a.repositoryDigest, a.faultDigest, a.observedVersion, a.targetId, a.targetProject, a.targetType, o.seq));
      f ??= findingRow(this.#db.prepare(selectFinding + " WHERE repository_digest=? AND fault_digest=? AND progress<>'resolved'").get(a.repositoryDigest, a.faultDigest));
      if (f && ['observedVersion', 'targetId', 'targetProject', 'targetType'].some(k => f[k] !== a[k])) return { status: 'version_conflict', finding: f };
      if (!f) {
        const id = randomUUID();
        this.#db.prepare('INSERT INTO delivery_evo_findings(id,target_id,target_project,target_type,repository_digest,fault_digest,observed_version,source_delivery,source_project) VALUES (?,?,?,?,?,?,?,?,?)').run(id, a.targetId, a.targetProject, a.targetType, a.repositoryDigest, a.faultDigest, a.observedVersion, o.deliveryId, o.project);
        f = this.finding(id);
      }
      stale(this.#db.prepare('UPDATE delivery_evo_observations SET finding_id=?,attribution=? WHERE event_key=? AND finding_id IS NULL').run(f.id, JSON.stringify(a), eventKey).changes === 1);
      return { status: 'linked', finding: f };
    });
  }
  #claimEvidence(f, key) {
    return key === undefined ? observationRow(this.#db.prepare(`SELECT * FROM delivery_evo_observations
      WHERE finding_id=? AND delivery_id=? AND json_extract(data,'$.project')=? ORDER BY seq LIMIT 1`).get(f.id, f.sourceDeliveryId, f.sourceProject)) : this.observation(key);
  }
  #byRepair(ref) { return findingRow(this.#db.prepare(selectFinding + ' WHERE f.repair_ref=?').get(ref)); }
  #request(f, evidence, action, publication) {
    if (!evidence || evidence.findingId !== f.id || this.#delivery(evidence.deliveryId).project !== evidence.project) return null;
    return { sourceProject:evidence.project, targetId:f.targetId, project:f.targetProject, type:f.targetType,
      repositoryDigest:f.repositoryDigest, action, ...(publication && {publication}) };
  }
  // Never export a reusable grant. Only the exact operation/evidence can use
  // these checks, and only inside the immediately following local transaction.
  #prepare(op) {
    let f, evidence, effect;
    invalid(integer(op?.revision));
    if (op.kind === 'claim') {
      invalid(fields(op,['kind','findingId','revision','owner','evidenceKey']) && id(op.findingId) && ['original_delivery','independent_repair'].includes(op.owner));
      f = this.finding(op.findingId);
      if (!f || f.targetType === 'business' || f.owner !== 'pending' || f.revision !== op.revision) return;
      evidence = this.#claimEvidence(f,op.evidenceKey);
    } else {
      invalid(exact(op,['kind','intent','revision']) && op.kind === 'intent'); validateIntent(op.intent);
      const {repairRef,step,generation,binding} = op.intent;
      if (this.operation(fingerprint([repairRef,step,generation]))) return; // inspection, not authorization
      f = this.#byRepair(repairRef);
      if (!f || f.targetType === 'business' || f.progress === 'resolved' || f.revision !== op.revision ||
          f.targetId !== binding.targetId || f.repositoryDigest !== binding.repositoryDigest) return;
      evidence = f.claimEventKey && this.observation(f.claimEventKey);
      effect = authorizationOf(op.intent);
    }
    const check = action => {
      const req = this.#request(f,evidence,action,action===effect?.action ? effect.publication : undefined);
      return req && prepareDeliveryGrant(this.#config,req);
    };
    return { key:fingerprint(op), evidenceKey:evidence?.eventKey, repair:check('repair'), ...(effect && {[effect.action]:check(effect.action)}) };
  }
  #action(op, work) { return this.#db.isTransaction ? this.#write(work) : this.atomic(work, op); }
  #grant(op, f, evidence, action, publication) {
    const req = this.#request(f,evidence,action,publication);
    if (!req) return null;
    if (f.targetType === 'business') return deliveryTargetGrant(this.#config,req); // no repository probe
    const proof = this.#prepared;
    requireValue(proof?.key === fingerprint(op), 'delivery_grant_preparation_required', '请在最外层事务之前核对本次工具操作的仓库授权。');
    return proof.evidenceKey === evidence.eventKey && proof[action]?.(req);
  }
  // The three-argument form is restricted to the first observer's delivery.
  // Another delivery must present its own already-attributed observation.
  claim(findingId, revision, owner, evidenceKey) {
    invalid(integer(revision) && ['original_delivery', 'independent_repair'].includes(owner));
    const op = {kind:'claim', findingId, revision, owner, evidenceKey};
    return this.#action(op, () => {
      const existing = this.finding(findingId); invalid(existing);
      if (existing.revision !== revision || existing.owner !== 'pending') return { claimed: false, finding: existing };
      const evidence = this.#claimEvidence(existing,evidenceKey);
      const grant = this.#grant(op,existing,evidence,'repair');
      requireValue(grant && (owner !== 'original_delivery' || existing.targetType === 'business' && existing.targetProject === evidence.project), 'permission_denied', '原交付和修复授权不匹配。');
      const r = this.#db.prepare("UPDATE delivery_evo_findings SET revision=revision+1,owner=?,repair_ref=?,progress='claimed' WHERE id=? AND revision=? AND owner='pending' AND repair_ref IS NULL").run(owner, 'repair_' + findingId, findingId, revision);
      if (r.changes) this.#db.prepare('INSERT INTO delivery_evo_claims(finding_id,event_key,repair_policy_digest) VALUES (?,?,?)').run(findingId, evidence.eventKey, grant.policyDigest);
      return { claimed: r.changes === 1, finding: this.finding(findingId) };
    });
  }
  // The responsible workflow verifies the phase-specific proof before passing
  // its immutable digest. No owner/ref transfer or reopening a closed finding.
  advance(findingId, revision, owner, proof) {
    invalid(integer(revision) && ['original_delivery', 'independent_repair'].includes(owner) && fields(proof, ['progress', 'proofDigest', 'version']) && digest(proof.proofDigest) && (proof.version === undefined || version(proof.version)) && ['blocked', 'committed', 'merged', 'published', 'installed', 'deployed', 'verified', 'resolved'].includes(proof.progress));
    return this.#write(() => {
      const f = this.finding(findingId);
      stale(f && f.owner === owner && f.revision === revision);
      const formalStep = { merged: 'merge', published: 'publish', installed: 'install', verified: 'verify', resolved: 'verify' }[proof.progress];
      if (formalStep && f.targetType !== 'business') {
        const git=this.latestOperation(f.repairRef,'push');
        const step=git && formalStep==='publish'?'push':formalStep;
        const reader=git?`min_reader=${githubPublicationReader}`:`min_reader IN (0,${this.#store.formalReaders.filter(value=>value!==githubPublicationReader).join(',')})`;
        requireValue(version(proof.version) && this.#db.prepare(`SELECT 1 FROM delivery_evo_operations WHERE repair_ref=? AND state='verified'
          AND step=? AND ${reader}
          AND json_extract(intent,'$.expectedVersion')=? AND json_extract(receipt,'$.receiptDigest')=?`).get(f.repairRef, step, proof.version, proof.proofDigest),
        'operation_unverified', '缺少同一修复、版本和步骤的已核实收据。');
      }
      stale(this.#db.prepare(`UPDATE delivery_evo_findings SET revision=revision+1, progress=?, proof_digest=?, version=COALESCE(?,version)
        WHERE id=? AND revision=? AND owner=? AND progress<>'resolved' AND (?<>'resolved' OR (progress='verified' AND version=? AND proof_digest=? AND NOT EXISTS
        (SELECT 1 FROM delivery_evo_operations WHERE repair_ref=delivery_evo_findings.repair_ref AND state IN ('intent','unknown'))))`)
        .run(proof.progress, proof.proofDigest, proof.version ?? null, findingId, revision, owner, proof.progress, proof.version ?? null, proof.proofDigest).changes === 1);
      if (proof.progress === 'resolved') stale(this.#db.prepare(`UPDATE delivery_evo_claims
        SET resolved_through_seq=(SELECT COALESCE(MAX(seq),0) FROM delivery_evo_observations) WHERE finding_id=?`).run(findingId).changes === 1);
      return this.finding(findingId);
    });
  }
  // A failed later tool stage blocks further work, not the already proved commit.
  blockTool(findingId, revision, reason, proofDigest) {
    invalid(integer(revision) && toolBlockReasons.includes(reason) && digest(proofDigest));
    return this.#write(() => {
      const f=this.finding(findingId);
      stale(f?.revision===revision && f.targetType!=='business' && f.owner==='independent_repair' && ['claimed','committed'].includes(f.progress));
      const committed=f.progress==='committed';
      stale(this.#db.prepare(`UPDATE delivery_evo_findings SET revision=revision+1,progress=?,proof_digest=? WHERE id=? AND revision=?`)
        .run(committed?'committed':'blocked',committed?f.proofDigest:proofDigest,findingId,revision).changes===1);
      this.#db.prepare(`INSERT INTO delivery_evo_tool_block(finding_id,revision,reason) VALUES (?,?,?)
        ON CONFLICT(finding_id) DO UPDATE SET revision=excluded.revision,reason=excluded.reason`).run(findingId,revision+1,reason);
      return this.finding(findingId);
    });
  }
  #operationRow(r) {
    if (!r) return undefined;
    if (r.min_reader!==0) this.#store.assertFormalReader(r.min_reader);
    const intent = JSON.parse(r.intent);
    return { ...intent, operationId:r.id, bindingDigest:fingerprint(intent.binding), revision:r.revision, state:r.state, receipt:JSON.parse(r.receipt),
      ...(r.min_reader!==0 && { minReader:r.min_reader }) };
  }
  operation(id) { return this.#operationRow(this.#db.prepare('SELECT * FROM delivery_evo_operations WHERE id=?').get(id)); }
  operations(repairRef) { return this.#db.prepare('SELECT * FROM delivery_evo_operations WHERE repair_ref=? ORDER BY rowid').all(repairRef).map(row=>this.#operationRow(row)); }
  latestOperation(repairRef,step) {
    return this.#operationRow(this.#db.prepare('SELECT * FROM delivery_evo_operations WHERE repair_ref=? AND step=? ORDER BY generation DESC LIMIT 1').get(repairRef,step));
  }
  // Returns created ONLY for the first insertion. An existing intent, including
  // one with no receipt at restart, can only be inspected under the original ID.
  intend(intent, findingRevision, reader=0) {
    validateIntent(intent); invalid(integer(findingRevision) && (intent.binding.kind==='github')===(reader===githubPublicationReader));
    if (reader===githubPublicationReader) invalid(this.#db.isTransaction && this.#reserved);
    const { repairRef, step, generation, binding } = intent, opId = fingerprint([repairRef, step, generation]);
    const op = {kind:'intent', intent, revision:findingRevision};
    return this.#action(op, () => {
      const old = this.#db.prepare('SELECT * FROM delivery_evo_operations WHERE id=?').get(opId);
      if (old) {
        const operation = this.#operationRow(old);
        conflict(fingerprint(JSON.parse(old.intent)) === fingerprint(intent));
        return { created:false, operation };
      }
      const f = this.#byRepair(repairRef);
      stale(f && f.revision === findingRevision && f.progress !== 'resolved' && f.targetId === binding.targetId && f.repositoryDigest === binding.repositoryDigest);
      const effect = authorizationOf(intent);
      const evidence = f.claimEventKey && this.observation(f.claimEventKey);
      requireValue(f.targetType !== 'business' && f.repairPolicyDigest && this.#grant(op, f, evidence, 'repair')?.policyDigest === f.repairPolicyDigest &&
        this.#grant(op, f, evidence, effect.action, effect.publication)?.policyDigest === effect.digest, 'permission_denied', '正式操作的冻结绑定与当前工具发布授权不符。');
      const latest = step => this.latestOperation(repairRef,step);
      if (binding.kind==='github') {
        const push=latest('push');
        const parent=step==='verify'?latest('install'):push;
        const predecessor = step==='push' ? f.progress==='committed' && f.version===intent.expectedVersion && !latest('merge') && !latest('publish') :
          f.progress===(step==='install'?'published':'installed') && push?.state==='verified' && push.minReader===githubPublicationReader &&
          push.receipt.externalRef===binding.mergeCommit && githubBindingKeys.every(key=>push.binding[key]===binding[key]) &&
          (binding.instanceBindingDigest ? binding.pushReceiptDigest===push.receipt.receiptDigest : step==='verify') &&
          parent?.state==='verified' && parent.minReader===githubPublicationReader && f.proofDigest===parent.receipt.receiptDigest &&
          (step==='install' || parent.expectedVersion===intent.expectedVersion && [...githubInstanceKeys,...githubDeploymentKeys].every(key=>parent.binding[key]===binding[key]));
        requireValue(predecessor,'operation_predecessor','前一步的版本、绑定和产物尚未核实。');
      } else if (step !== 'merge') {
        const parent = step === 'publish' ? latest('merge') : step === 'install' ? latest('publish') : (latest('install') ?? (f.targetType !== 'darwin' && latest('publish')));
        requireValue(parent?.state === 'verified' && parent.expectedVersion === intent.expectedVersion && bindingKeys.every(k => parent.binding[k] === binding[k]) &&
          (step === 'publish' ? parent.receipt.externalRef === binding.mergeCommit : parent.binding.mergeCommit === binding.mergeCommit && parent.binding.artifactDigest === binding.artifactDigest),
        'operation_predecessor', '前一步的版本、绑定和产物尚未核实。');
      }
      const prev = this.latestOperation(repairRef,step);
      requireValue(prev ? prev.state === 'not_executed' && generation === prev.generation + 1 : generation === 1, 'operation_unresolved', '核实原操作；不能重发或跳过代际。');
      this.#db.prepare('INSERT INTO delivery_evo_operations(id,repair_ref,step,generation,intent) VALUES (?,?,?,?,?)').run(opId, repairRef, step, generation, JSON.stringify(intent));
      return { created: true, operation: this.operation(opId) };
    });
  }
  settle(operationId, revision, receipt) {
    const r = receipt;
    invalid(integer(revision) && fields(r, ['operationId', 'bindingDigest', 'expectedVersion', 'state', 'receiptDigest', 'externalRef', 'executorExitDigest', 'nonSubmissionDigest']) && r.operationId === operationId && digest(r.receiptDigest) && ['unknown', 'failed', 'verified', 'not_executed'].includes(r.state) && (r.externalRef === undefined || commit(r.externalRef)));
    // Timeout/absence is not proof of non-submission. Both affirmative receipts
    // are required to fence this generation before another intent may exist.
    if (r.state === 'not_executed') invalid(digest(r.executorExitDigest) && digest(r.nonSubmissionDigest));
    else invalid(r.executorExitDigest === undefined && r.nonSubmissionDigest === undefined);
    return this.#write(() => {
      const op = this.operation(operationId);
      conflict(op && op.bindingDigest === r.bindingDigest && op.expectedVersion === r.expectedVersion && (op.receipt?.externalRef === undefined || op.receipt.externalRef === r.externalRef));
      if (op.step === 'merge' && r.state === 'verified') invalid(commit(r.externalRef));
      if (op.step === 'push' && r.state === 'verified') invalid(op.minReader===githubPublicationReader && r.externalRef===op.expectedVersion);
      if (op.receipt && fingerprint(op.receipt) === fingerprint(r)) return op;
      stale(this.#db.prepare(`UPDATE delivery_evo_operations SET revision=revision+1,state=?,receipt=? WHERE id=? AND revision=? AND state IN ('intent','unknown')`)
        .run(r.state, JSON.stringify(r), operationId, revision).changes === 1);
      return this.operation(operationId);
    });
  }
}
