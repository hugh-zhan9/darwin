import {requireValue} from './errors.mjs';

const terminal = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const inactive = (thread, turn) => thread?.active !== true && (['idle', 'notLoaded'].includes(thread?.status?.type) || thread?.status?.type === 'systemError' && turn?.status === 'failed');
const activityChildren = item => item.type === 'subAgentActivity' && item.kind === 'started' && typeof item.agentThreadId === 'string' ? [item.agentThreadId] : item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? item.receiverThreadIds ?? [] : [];
// Read native closure facts only. Never stop, restart, or replay a parent/child here.
export async function assertNativeExecutionEnded(agent, a) {
  if (!a.sessionId || !a.turnId) { requireValue(!a.submitted, 'execution_children_unknown', '父执行身份未确认，不能释放原运行。'); return; }
  requireValue(agent && typeof agent.read === 'function' && typeof agent.executionItems === 'function' && typeof agent.executionReview === 'function', 'execution_children_unknown', '缺少原生执行结束核验能力。');
  const parentEnded = async () => {
    const parent = await agent.read(a.sessionId, true), latest = parent?.turns?.[0];
    requireValue(parent?.id === a.sessionId && inactive(parent, latest) && latest?.id === a.turnId && terminal.has(latest.status), 'execution_children_unknown', '父执行仍活动或终态未确认，保留原运行等待核实。');
  };
  await parentEnded();
  const items = await agent.executionItems(a.sessionId, a.turnId);
  await assertNativeRegisteredWorkEnded(agent,a,items);
  await parentEnded();
}


// Historical registration enumeration intentionally does not assert that its
// source turn is the latest. The caller still brackets the entire operation
// with the exact current parent/session guard.
export async function assertNativeRegisteredWorkEnded(agent,a,items,{tools=false}={}) {
  const toolsEnded=rows=>{
    if(!tools)return;
    for(const item of rows)if(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall'].includes(item.type))requireValue(['completed','failed','interrupted','cancelled','declined'].includes(item.status),'execution_children_unknown','仍有登记工具或后台任务未确认结束。');
  };
  requireValue(Array.isArray(items), 'execution_children_unknown', '无法完整读取原执行的子代理记录。');
  toolsEnded(items);
  const queue = items.flatMap(activityChildren).map(id => ({parent: a.sessionId, id, ancestors: []})), seen = new Map();
  while (queue.length) {
    const child = queue.shift();
    requireValue(typeof child.id === 'string' && child.id && child.id !== a.sessionId && (!seen.has(child.id) || seen.get(child.id) === child.parent), 'execution_children_unknown', '子代理归属无法确认。');
    if (seen.has(child.id)) continue;
    requireValue(seen.size < 256, 'execution_children_unknown', '子代理记录超过完整核实预算。'); seen.set(child.id, child.parent);
    const review=tools&&typeof agent.executionClosureReview==='function'?agent.executionClosureReview.bind(agent):agent.executionReview.bind(agent);
    const evidence = await review(a.sessionId, child.id, child.ancestors), latest = evidence?.latestTurn ?? evidence?.turn;
    requireValue(evidence?.thread?.id === child.id && evidence.thread.parentThreadId === child.parent && inactive(evidence.thread, latest) && latest && terminal.has(latest.status) && Array.isArray(evidence.items), 'execution_children_unknown', '仍有活动子代理或无法确认其终态，已有工作保留，请核实原运行。');
    toolsEnded(evidence.items);
    queue.push(...evidence.items.flatMap(activityChildren).map(id => ({parent: child.id, id, ancestors: [...child.ancestors, child.id]})));
  }
}


/** Read-only probe of a recorded process group; never sends a terminating signal.
 * Only ESRCH proves the group absent; EPERM and missing/invalid IDs stay unverified.
 */
export function probeProcessGroup(processGroupId, probe = process.kill.bind(process)) {
  if (!Number.isSafeInteger(processGroupId) || processGroupId <= 1) return 'missing';
  try { probe(-processGroupId, 0); return 'alive'; }
  catch (error) { return error?.code === 'ESRCH' ? 'absent' : error?.code === 'EPERM' ? 'eperm' : 'unknown'; }
}

/** CLI group absence does not prove detached tools ended; their hook evidence is required.
 * Only ESRCH proves the recorded group absent; EPERM and missing evidence stay unknown.
 * This function never signals a recovered process group with a terminating signal.
 */
export function assertProcessGroupEnded(evidence, turnId, probe = process.kill.bind(process)) {
  requireValue(evidence && evidence.turnId === turnId && Number.isSafeInteger(evidence.processGroupId) && evidence.processGroupId > 1 && Array.isArray(evidence.pendingTaskIds) && evidence.pendingTaskIds.length === 0 && Array.isArray(evidence.pendingToolUseIds) && evidence.pendingToolUseIds.length === 0,
    'execution_children_unknown', '执行进程组身份或工具终态未确认。');
  requireValue(probeProcessGroup(evidence.processGroupId, probe) === 'absent', 'execution_children_unknown', '执行进程组仍活动或无法核实，保留原运行。');
}

export function inspectExecutionGroup(evidence, turnId, probe) {
  const present = !!evidence && typeof evidence === 'object';
  const turnMatched = present && typeof turnId === 'string' && !!turnId && evidence.turnId === turnId;
  const processGroupId = present && Number.isSafeInteger(evidence.processGroupId) && evidence.processGroupId > 1 ? evidence.processGroupId : null;
  return {
    evidencePresent: present,
    turnMatched,
    processGroupId,
    processGroupState: probeProcessGroup(processGroupId, probe),
    pendingTaskIds: Array.isArray(evidence?.pendingTaskIds) ? [...evidence.pendingTaskIds] : [],
    pendingToolUseIds: Array.isArray(evidence?.pendingToolUseIds) ? [...evidence.pendingToolUseIds] : [],
    settledStatus: evidence?.settledStatus ?? null,
    exitedStatus: evidence?.exitedStatus ?? null,
    executionUnknown: evidence?.executionUnknown === true,
    operatorDisposition: evidence?.operatorDisposition ?? null,
  };
}

/** The business result was known but the process group outlived the first
 * closure check. Settle it only after the same group is later proven absent. */
export function settleExitedExecution(managed, turnId, probe) {
  const evidence = managed?.evidence;
  if (!evidence || evidence.settledStatus || !evidence.exitedStatus || evidence.turnId !== turnId) return evidence;
  assertProcessGroupEnded(evidence, turnId, probe);
  const settled = { ...evidence, settledStatus: evidence.exitedStatus };
  const result = managed.persist(settled);
  if (result && typeof result.then === 'function') { void Promise.resolve(result).catch(() => {}); throw new Error('执行事实必须同步持久化。'); }
  return settled;
}

/** Idempotently reconcile an authoritative terminal proof bound to the exact
 * session, turn and pending background task. Never infers completion without exitedStatus. */
export function reconcileTaskEvidence(managed, proof, probe) {
  const evidence = managed?.evidence;
  requireValue(evidence && typeof evidence === 'object' && typeof managed?.persist === 'function', 'execution_children_unknown', '缺少受管执行记录。');
  requireValue(typeof proof?.sessionId === 'string' && proof.sessionId && proof.sessionId === proof.expectedSessionId, 'evidence_mismatch', '任务终态证据不属于原会话。');
  requireValue(typeof proof?.turnId === 'string' && proof.turnId && evidence.turnId === proof.turnId, 'evidence_mismatch', '任务终态证据不属于原轮次。');
  requireValue(typeof proof?.taskId === 'string' && proof.taskId, 'evidence_mismatch', '缺少后台任务 ID。');
  requireValue(['completed', 'failed', 'stopped'].includes(proof?.status), 'invalid_evidence', '任务终态证据无效；不能将普通输出文本作为终态凭证。');
  const pending = Array.isArray(evidence.pendingTaskIds) ? evidence.pendingTaskIds : [];
  const recorded = evidence.taskTerminals?.[proof.taskId];
  if (!pending.includes(proof.taskId)) {
    requireValue(recorded && recorded.status === proof.status, 'evidence_mismatch', '后台任务不属于该轮次待核实列表。');
    try { return settleExitedExecution(managed, proof.turnId, probe) ?? evidence; } catch { return evidence; }
  }
  const nextPending = pending.filter(id => id !== proof.taskId);
  const next = {
    ...evidence,
    pendingTaskIds: nextPending,
    taskTerminals: { ...(evidence.taskTerminals ?? {}), [proof.taskId]: { status: proof.status, recordedAt: Date.now() } },
  };
  if (!next.settledStatus && next.exitedStatus && !nextPending.length && !(next.pendingToolUseIds?.length) && probeProcessGroup(next.processGroupId, probe) === 'absent') {
    next.settledStatus = next.exitedStatus;
  }
  const result = managed.persist(next);
  if (result && typeof result.then === 'function') { void Promise.resolve(result).catch(() => {}); throw new Error('执行事实必须同步持久化。'); }
  return next;
}

export async function assertAgentExecutionEnded(agent, attempt) {
  if (typeof agent?.assertExecutionEnded === 'function') {
    if (!attempt.sessionId || !attempt.turnId) { requireValue(!attempt.submitted, 'execution_children_unknown', '执行身份未确认。'); return; }
    return agent.assertExecutionEnded(attempt.sessionId, attempt.turnId);
  }
  return assertNativeExecutionEnded(agent, attempt);
}

export const isNativeExecution = a => ['loopx','native'].includes(a?.executionKind);
export function supportsNativeExecution(d,agent) {
  if(!d.integrationSnapshot)return agent?.capabilities?.loopxExec===true;
  return agent?.capabilities?.nativeExecutionEvidence===true && ['read','executionItems','executionReview'].every(k=>typeof agent[k]==='function');
}
