import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {requireValue} from '../god-core/errors.mjs';
import {workspaceSnapshot, workspaceChanges, isSensitiveWorkspacePath, validateWorkspaceText, validateWorkspaceTextFile} from '../../src/workspace.mjs';
import {hash} from './store.mjs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

export function readLoopxBaseline(ws) {
  const stat = lstatSync(ws.baselineFile);
  requireValue(stat.isFile() && !stat.isSymbolicLink() && realpathSync(ws.baselineFile) === ws.baselineFile, 'evidence_changed', '原始代码快照文件身份已变化。');
  const text = readFileSync(ws.baselineFile, 'utf8');
  requireValue(hash(text) === ws.baselineHash, 'evidence_changed', '原始代码快照变化。');
  const before = JSON.parse(text);
  requireValue(before.id === ws.baselineId, 'evidence_changed', '原始代码快照内容身份不匹配。');
  return before;
}

function validateLargeChange(path, before, after, ws) {
  requireValue(!isSensitiveWorkspacePath(path), 'evidence_changed', '敏感路径不能用大文件展示例外通过审查。');
  if (before?.textOmitted === 'large_file') {
    const bytes = execFileSync('git', ['-C', ws.path, 'cat-file', 'blob', `${ws.base}:${path}`], {maxBuffer: 32 * 1024 * 1024, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe']});
    validateWorkspaceText(bytes, before.hash);
  }
  if (after?.textOmitted === 'large_file') validateWorkspaceTextFile(join(ws.path, path), after.hash);
}

const terminal = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const inactive = (thread, turn) => thread?.active !== true && (['idle', 'notLoaded'].includes(thread?.status?.type) || thread?.status?.type === 'systemError' && turn?.status === 'failed');
const activityChildren = item => item.type === 'subAgentActivity' && item.kind === 'started' && typeof item.agentThreadId === 'string' ? [item.agentThreadId] : item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? item.receiverThreadIds ?? [] : [];
// Read native closure facts only. Never stop, restart, or replay a parent/child here.
export async function assertLoopxExecutionEnded(w, a) {
  if (!a.sessionId || !a.turnId) { requireValue(!a.submitted, 'execution_children_unknown', '父执行身份未确认，不能释放原运行。'); return; }
  const agent = w.g.agents.get(a.backend);
  const parentEnded = async () => {
    const parent = await agent.read(a.sessionId, true), latest = parent?.turns?.[0];
    requireValue(parent?.id === a.sessionId && inactive(parent, latest) && latest?.id === a.turnId && terminal.has(latest.status), 'execution_children_unknown', '父执行仍活动或终态未确认，保留原运行等待核实。');
  };
  await parentEnded();
  const items = await agent.executionItems(a.sessionId, a.turnId);
  requireValue(Array.isArray(items), 'execution_children_unknown', '无法完整读取原执行的子代理记录。');
  const queue = items.flatMap(activityChildren).map(id => ({parent: a.sessionId, id, ancestors: []})), seen = new Map();
  while (queue.length) {
    const child = queue.shift();
    requireValue(typeof child.id === 'string' && child.id && child.id !== a.sessionId && (!seen.has(child.id) || seen.get(child.id) === child.parent), 'execution_children_unknown', '子代理归属无法确认。');
    if (seen.has(child.id)) continue;
    requireValue(seen.size < 256, 'execution_children_unknown', '子代理记录超过完整核实预算。'); seen.set(child.id, child.parent);
    const evidence = await agent.executionReview(a.sessionId, child.id, child.ancestors), latest = evidence?.latestTurn ?? evidence?.turn;
    requireValue(evidence?.thread?.id === child.id && evidence.thread.parentThreadId === child.parent && inactive(evidence.thread, latest) && latest && terminal.has(latest.status) && Array.isArray(evidence.items), 'execution_children_unknown', '仍有活动子代理或无法确认其终态，已有工作保留，请核实原运行。');
    queue.push(...evidence.items.flatMap(activityChildren).map(id => ({parent: child.id, id, ancestors: [...child.ancestors, child.id]})));
  }
  await parentEnded();
}

export function holdLoopxExecution(w, attempt, error) {
  w.db.atomic(() => {
    const a = w.db.get('attempt', attempt.id), d = w.row(attempt.deliveryId);
    requireValue(a.active && d.activeAttemptId === a.id, 'stale_action', '原执行已由其他操作处理。');
    const message = `执行终态尚未核实：${w.g.safeError(error)}`;
    w.db.update('attempt', a.id, a.revision, {state: 'unknown', active: true, error: message});
    w.update(d.id, {state: 'unknown', error: message, errorCode: 'execution_children_unknown', activeAttemptId: a.id, projectTicket: d.projectTicket, nativeQuestion: null});
  });
  w.g.store.updateRun(attempt.runId, {executionEnded: false}); w.g.runs.finish(attempt.runId, 'unknown');
}

function displayedChanges(before, after, ws) {
  const old = new Map(before.files.map(file => [file.path, file])), current = new Map(after.files.map(file => [file.path, file]));
  const changed = [...new Set([...old.keys(), ...current.keys()])].sort().filter(path => JSON.stringify(old.get(path)) !== JSON.stringify(current.get(path)));
  const values = changed.flatMap(path => [old.get(path), current.get(path)]).filter(Boolean);
  // Unknown/binary/link evidence keeps the original rejection. Only the known
  // text display limits are distinct from the already-validated native review.
  const supported = values.every(file => file.kind === 'missing' || file.kind === 'file' && (typeof file.text === 'string' || file.textOmitted === 'large_file'));
  const large = values.some(file => file.textOmitted === 'large_file');
  let reason;
  if (supported && large) {
    for (const path of changed) if ([old.get(path), current.get(path)].some(file => file?.textOmitted === 'large_file')) validateLargeChange(path, old.get(path), current.get(path), ws);
    reason = '单文件超过 1 MiB，完整内容未嵌入展示快照';
  }
  else {
    try { return workspaceChanges(before, after); }
    catch (error) {
      if (!supported || error.message !== '完整变更材料超过 1 MiB，需缩小变更后重新审查。') throw error;
      reason = '完整文本差异超过 1 MiB 展示预算';
    }
  }
  const identity = file => file ? Object.fromEntries(Object.entries(file).filter(([key]) => key !== 'text')) : null;
  return JSON.stringify({scope: after.scope, baseline: before.id, snapshotId: after.id, displayOnly: true, fullDiffIncluded: false, reason, notice: '这里只展示路径、前后完整内容哈希及模式，不是完整差异。完整审查证据来自本次原生双轴回执；审查者须从原 Git 对象和当前工作区分段读取全部内容并核对基线身份。', fullContent: {workspace: ws.path, baseCommit: ws.base, baselineFile: ws.baselineFile}, changes: changed.map(path => ({path, before: identity(old.get(path)), after: identity(current.get(path))}))});
}

function verificationDocument(receipt, repoIndex) {
  const checks = receipt.commands.filter(command => command.repoIndex === repoIndex);
  const sections = receipt.reviews.map(review => `## ${review.axis === 'standards' ? 'Standards · 代码规范' : 'Spec · 需求符合度'}\n\n审查会话：${review.threadId}；轮次：${review.turnId}\n\n` + '```json\n' + JSON.stringify(review.report, null, 2) + '\n```');
  return `# 原生执行验证回执\n\n回执：${receipt.id}\n\n## 实际检查\n\n` + '```json\n' + JSON.stringify(checks, null, 2) + '\n```\n\n' + sections.join('\n\n');
}

// This only projects the independently validated receipt into existing workflow evidence.
// Execution, command scheduling, and reviewer admission remain outside this module.
export async function finishLoopxResult(w, attempt, result) {
  if (w.row(attempt.deliveryId).executionProtocol === 'task/v1') {
    result={...result,executionReceipt:w.row(attempt.deliveryId).execution?.pendingReceiptId};
  }
  requireValue(typeof result.executionReceipt === 'string' && result.executionReceipt, 'execution_receipt_missing', '执行尚未取得完整回执，已有实现保留；请继续完成原计划的检查和独立审查。');
  const receipt = await w.execution.accept(w.row(attempt.deliveryId), attempt, result.executionReceipt);
  const d = w.row(attempt.deliveryId), records = [], checkEvidence = {};
  for (const [repoIndex, ws] of d.workspaces.entries()) {
    const before = readLoopxBaseline(ws), after = workspaceSnapshot(ws.path);
    requireValue(after.id === receipt.codeSnapshots[repoIndex], 'snapshot_changed', '完成回执与当前工作区不一致。');
    const common = {deliveryId: d.id, attemptId: attempt.id, repoIndex, snapshotId: d.snapshotId, materialDigest: d.materialDigest ?? null, codeSnapshot: after.id, executionReceiptId: receipt.id, valid: true};
    records.push({...common, stage: 'changes', text: displayedChanges(before, after, ws)});
    checkEvidence[repoIndex] = receipt.commands.filter(command => command.repoIndex === repoIndex).map(command => ({argv: command.argv, code: command.exitCode, stdout: command.output.text, stderr: '', combinedOutput: true, truncated: command.output.truncated, startedAt: command.startedAtMs, completedAt: command.completedAtMs, snapshotId: after.id, itemId: command.itemId, executionReceiptId: receipt.id}));
    for (const review of receipt.reviews) records.push({...common, stage: 'review-axis', axis: review.axis, summary: `${review.axis === 'standards' ? '代码规范' : '需求符合度'}独立审查已完成`, text: JSON.stringify(review.report, null, 2), verdict: 'pass', sessionId: review.threadId, turnId: review.turnId, acceptancePlanDigest: receipt.acceptancePlanDigest});
    records.push({...common, stage: 'verify', summary: '原生执行检查与双轴独立审查已通过', text: verificationDocument(receipt, repoIndex), verdict: 'pass', acceptancePlanDigest: receipt.acceptancePlanDigest});
  }
  w.db.atomic(() => {
    const current = w.row(d.id), a = w.db.get('attempt', attempt.id);
    requireValue(a.active && a.executionKind === 'loopx' && w.validDeliveryResult(current, a) && a.generation === current.ownershipGeneration && w.db.ownership.valid(current.sourceKey, 'workflow', current.id, current.ownershipGeneration), 'stale_action', '原执行归属已变化，未采用完成回执。');
    for (const artifact of w.artifacts(d.id).filter(item => item.valid && ['verify', 'changes', 'review-axis'].includes(item.stage))) w.db.update('artifact', artifact.id, artifact.revision, {valid: false});
    w.db.create('artifact', {deliveryId: d.id, attemptId: a.id, stage: 'develop', repoIndex: 0, snapshotId: a.snapshotId, materialDigest: a.materialDigest ?? null, summary: result.summary, text: result.document, verdict: 'pass', valid: true, executionReceiptId: receipt.id});
    for (const record of records) w.db.create('artifact', record);
    w.db.update('attempt', a.id, a.revision, {state: 'completed', active: false, acceptedReceiptId: receipt.id});
    w.update(d.id, {activeAttemptId: null, nativeQuestion: null, projectTicket: null, stage: 'release', repoIndex: 0, state: current.stopRequested || w.closed || w.g.stopped ? 'paused' : 'verified', stopRequested: false, questions: [], approvalReady: false, summary: result.summary, error: null, checkEvidence, verificationSet: receipt.codeSnapshots, ...(receipt.acceptancePlans ? {acceptancePlans: receipt.acceptancePlans} : {}), acceptedReceiptId: receipt.id, execution: {...current.execution, phase: 'complete', acceptedReceiptId: receipt.id}});
  });
}
