import { requireValue } from '../../god-core/errors.mjs';
import { hash } from '../store.mjs';

const stages = ['analyze', 'design', 'develop', 'verify'];
const kinds = ['analysis', 'design', 'implementation', 'test', 'repair', 'review'];
export const roomBasis = d => hash([d.snapshotId, d.materialDigest ?? null, d.inputVersion, d.inputDigest??null, d.decisions.filter(x=>x.kind!=='source_pin'), d.teamHash]);
const check = (ok, message, code = 'invalid_protocol') => requireValue(ok, code, message, 400);
function object(row, keys) { check(row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every(k => keys.includes(k)), '协议含未知字段或无效对象。'); }
function string(value, max = 20000) { check(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), '协议文本为空或过长。'); return value; }
function integer(value) { check(Number.isSafeInteger(value) && value >= 0, '协议版本或游标无效。'); }
function ids(value, max = 256) { check(Array.isArray(value) && value.length <= max && value.every(v => typeof v === 'string' && /^[\w-]{1,200}$/.test(v)) && new Set(value).size === value.length, '引用列表无效或重复。'); return value; }
function parse(text, limit) {
  check(typeof text === 'string' && Buffer.byteLength(text) <= limit, '协议输出超过限制。');
  try { return JSON.parse(text); } catch { check(false, '需要完整 JSON 协议输出。'); }
}
function owned(values, rows, deliveryId) { for (const id of values) check(rows.some(row => row.id === id && row.deliveryId === deliveryId), '引用不属于当前交付。'); }
export function document(value) {
  object(value, ['kind', 'summary', 'document', 'repositories']);
  check(['analysis', 'design', 'report'].includes(value.kind), '文档类型无效。'); string(value.summary); string(value.document, 1024 * 1024);
  if (value.repositories !== undefined) check(Array.isArray(value.repositories) && value.repositories.length >= 1 && value.repositories.length <= 20 && value.repositories.every(p => typeof p === 'string' && p.length <= 8192), '文档仓库范围无效。');
  return structuredClone(value);
}
export function validatePlan(text, { delivery: d, attempt: a, tasks, artifacts, messages, attempts = [] }) {
  const plan = parse(text, 256 * 1024);
  object(plan, ['protocol', 'expectedPlanVersion', 'basis', 'consumedThroughSeq', 'commands', 'summary']);
  check(plan.protocol === 'room-plan/v1', '协调协议版本无效。'); integer(plan.expectedPlanVersion); integer(plan.consumedThroughSeq); string(plan.summary);
  requireValue(plan.basis === roomBasis(d) && a.basis === plan.basis, 'stale_action', '协调依据已变化。');
  requireValue(a.expectedPlanVersion === d.planVersion, 'plan_changed', '本轮实际读取的计划版本已过期，请按最新事实重新安排；原命令未采用。');
  check(plan.expectedPlanVersion === a.expectedPlanVersion, '响应计划版本与本轮实际投递版本不匹配。');
  check(plan.consumedThroughSeq >= d.coordCursor && plan.consumedThroughSeq <= a.maxSeq, '游标不能超出本轮已交付事实。');
  check(Array.isArray(plan.commands) && plan.commands.length <= 32, '每批最多 32 个命令。');
  const next = new Map(tasks.filter(t => t.deliveryId === d.id).map(t => [t.id, structuredClone(t)])), touched = new Set();
  const commands = plan.commands.map(command => {
    check(command && typeof command === 'object', '命令无效。');
    check(!['release','acceptance'].includes(d.stage)||['resolve_message','ask_owner','publish_document'].includes(command.type),'发布与验收阶段只允许只读协调、消息分流及补充证据，不能接管原外部操作。');
    if (command.type === 'put_task') {
      object(command, ['type', 'taskId', 'memberId', 'stage', 'kind', 'objective', 'dependencies', 'repoIndex', 'expectedArtifacts']);
      ids([command.taskId]); ids([command.memberId]); ids(command.dependencies); string(command.objective); ids(command.expectedArtifacts, 20); check(command.expectedArtifacts.every(kind=>['analysis','design','report'].includes(kind)), 'expectedArtifacts仅允许analysis/design/report文档类型；implementation是任务用途，不是文档类型。');
      check(stages.includes(command.stage) && stages.indexOf(command.stage) >= stages.indexOf(d.stage) && kinds.includes(command.kind) && command.kind !== 'review', '任务阶段或类型无效；审查仅由宿主生成。');
      check(!['implementation', 'repair', 'test'].includes(command.kind) || command.stage === 'develop', '实现、修复与测试任务只能在 develop 阶段安排。');
      const member = d.teamSnapshot.members.find(m => m.memberId === command.memberId);
      check(member && member.profile !== 'coordinator', '任务成员必须来自冻结团队，协调员不能兼任成员任务。');
      check(['analysis', 'design'].includes(command.kind) ? ['developer', 'observer'].includes(member.profile) : member.profile === 'developer', '成员执行类型不能承担此任务。', 'role_forbidden');
      check(command.repoIndex === null ? d.directoryMode && !d.scopeSelected && command.stage === 'analyze' && command.kind === 'analysis' : Number.isSafeInteger(command.repoIndex) && command.repoIndex >= 0 && command.repoIndex < d.repositories.length, '任务仓库范围无效。');
      const old = tasks.find(t => t.id === command.taskId);
      check(!touched.has(command.taskId), '同一批次不能重复修改任务。'); touched.add(command.taskId);
      const executed=old&&(old.activeCandidateId||old.repairOfAttemptId||attempts.some(a=>a.deliveryId===d.id&&a.roomTaskId===old.id&&(a.submitted||a.turnId)));
      check(!old || old.deliveryId === d.id && ['planned', 'waiting_dependency'].includes(old.state) && !old.activeAttemptId && !executed, '只能修改本交付尚未提交的任务。');
      next.set(command.taskId, { ...old, ...structuredClone(command), id: command.taskId, deliveryId: d.id, state: 'planned', basis: plan.basis });
    } else if(command.type==='request_review'){
      object(command,['type','reviewerId','expectedIntegrationBasis','repoIndices']);ids([command.reviewerId]);string(command.expectedIntegrationBasis,64);check(d.stage==='verify'&&Array.isArray(command.repoIndices)&&command.repoIndices.every(Number.isSafeInteger),'正式审核只能使用 verify 阶段当前范围。');
    } else if (command.type === 'request_integration') {
      object(command, ['type','candidateIds','expectedIntegrationBasis']); ids(command.candidateIds); check(command.candidateIds.length>0,'候选列表不能为空。'); string(command.expectedIntegrationBasis,64);
      check(d.stage==='develop','只有已批准开发阶段可请求整合。'); owned(command.candidateIds,artifacts,d.id);
    } else if(command.type==='resolve_message'){
      object(command,['type','messageId','classification','reason','affectedTaskIds','clarifiesMessageId']);ids([command.messageId]);string(command.reason);owned(ids(command.affectedTaskIds),tasks,d.id);
      const m=messages.find(m=>m.id===command.messageId);check(m?.deliveryId===d.id&&m.senderKind==='user'&&(!m.classification||m.classification==='question'&&m.state==='failed'&&command.classification==='question')&&m.seq<=a.maxSeq,'消息已分流或不属于本轮输入。');
      check(!m.replyToMessageId||!command.clarifiesMessageId||m.replyToMessageId===command.clarifiesMessageId,'协调澄清关联不能更改本人明确回复对象。');const parentId=command.clarifiesMessageId??m.replyToMessageId;if(parentId){const parent=messages.find(x=>x.id===parentId);check(parent?.deliveryId===d.id&&parent.classification==='needs_clarification'&&!parent.resolvedBy&&parent.seq<m.seq,'澄清关联不属于未解决的原输入。');}
      check(['question','change','needs_clarification'].includes(command.classification),'消息分流类型无效。');check(command.classification==='change'||command.affectedTaskIds.length===0,'问答或澄清不能取消任务。');
      check(!touched.has(command.messageId),'同批不能重复分流消息。');touched.add(command.messageId);
    } else if (command.type === 'request_retry') {
      object(command,['type','taskId','failureEvidenceIds','reason','repairInstructions']);ids([command.taskId]);ids(command.failureEvidenceIds);string(command.reason);string(command.repairInstructions);
      check(!touched.has(command.taskId),'同批不能重复修改任务。');touched.add(command.taskId);owned([command.taskId],tasks,d.id);
      check(command.failureEvidenceIds.length===1,'修复须引用唯一宿主失败证据。');
    } else if (command.type === 'publish_document') {
      object(command, ['type', 'kind', 'summary', 'document', 'repositories']); const { type, ...value } = command; document(value);
    } else if (command.type === 'ask_owner') {
      object(command, ['type', 'question', 'options', 'evidenceIds', 'affectedTaskIds']); string(command.question);
      if (command.options !== undefined) { check(Array.isArray(command.options) && command.options.length <= 10, '选项过多。'); command.options.forEach(v => string(v, 1000)); }
      owned(ids(command.evidenceIds), artifacts, d.id); owned(ids(command.affectedTaskIds), tasks, d.id);
    } else if (command.type === 'propose_stage_done') {
      object(command, ['type', 'stage', 'artifactIds', 'evidenceIds']);
      check(command.stage === d.stage && stages.includes(command.stage), '此阶段完成能力尚未启用。');
      owned(ids(command.artifactIds), artifacts, d.id); owned(ids(command.evidenceIds), artifacts, d.id);
      check(!['analyze','design'].includes(command.stage)||command.artifactIds.length > 0, '阶段完成必须引用已有完整文档。');
    } else check(false, '此命令尚未启用或不受支持。');
    return structuredClone(command);
  });
  const resolutions=commands.filter(c=>c.type==='resolve_message');
  check(!messages.some(m=>m.seq>d.coordCursor&&m.seq<=plan.consumedThroughSeq&&m.senderKind==='user'&&!m.classification&&!resolutions.some(c=>c.messageId===m.id)),'不能越过未分流的用户消息。');
  const ordered=messages.filter(m=>m.senderKind==='user'&&!m.classification&&m.seq<=a.maxSeq);
  resolutions.filter(c=>!messages.find(m=>m.id===c.messageId)?.classification).forEach((c,i)=>check(ordered[i]?.id===c.messageId,'用户输入须按 seq 顺序分流。'));
  check(resolutions.filter(c=>c.classification==='change').length<=1&&(!resolutions.some(c=>c.classification==='change')||commands.every(c=>['resolve_message','ask_owner'].includes(c.type))),'采用变更的批次只能处理消息和询问。');
  check(commands.filter(c=>c.type==='request_integration').length<=1 && !(commands.some(c=>c.type==='request_integration')&&commands.some(c=>c.type==='request_retry')),'整合和冲突修复不能混为一批。');
  check(next.size <= 256, '单交付最多 256 个逻辑任务。');
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    check(!visiting.has(id), '任务依赖有环。', 'invalid_task_graph'); if (visited.has(id)) return;
    const row = next.get(id); check(row?.deliveryId === d.id, '依赖不存在或跨交付。', 'invalid_task_graph');
    visiting.add(id); for (const dep of row.dependencies) { check(dep !== id, '任务不能依赖自身。', 'invalid_task_graph'); check(stages.indexOf(next.get(dep)?.stage) <= stages.indexOf(row.stage), '任务不能依赖尚未进入的未来阶段。', 'invalid_task_graph'); visit(dep); } visiting.delete(id); visited.add(id);
  }
  for (const id of next.keys()) visit(id);
  check(commands.filter(c => c.type === 'propose_stage_done').length <= 1 && !(commands.some(c => c.type === 'propose_stage_done') && commands.some(c => ['put_task', 'ask_owner','request_review','request_integration','request_retry','publish_document'].includes(c.type))), '阶段完成不能与任务重排或提问混合。');
  return { ...plan, commands };
}
export function validateResult(text, { delivery: d, attempt: a, task, artifacts }) {
  const value = parse(text, 1024 * 1024);
  object(value, ['protocol', 'taskId', 'basis', 'status', 'summary', 'documents', 'artifactRefs', 'repositories', 'checks', 'checkReason', 'acceptance', 'questions', 'blockers']);
  check(value.protocol === 'room-result/v1' && value.taskId === task.id && value.basis === a.basis, '成员结果归属或依据不匹配。');
  requireValue(a.basis === (d.roomEvidenceBasis??roomBasis(d)), 'stale_action', '成员结果依据已过期。');
  check(['completed', 'failed', 'blocked'].includes(value.status), '成员结果状态无效。'); string(value.summary);
  check(Array.isArray(value.documents) && value.documents.length <= 16, '完整文档列表无效。'); value.documents.forEach(document);
  owned(ids(value.artifactRefs), artifacts, d.id);
  for (const key of ['questions', 'blockers']) { check(Array.isArray(value[key]) && value[key].length <= 16, '问题列表无效。'); value[key].forEach(v => string(v)); }
  if (value.repositories !== undefined) check(Array.isArray(value.repositories) && value.repositories.length >= 1 && value.repositories.length <= 20 && value.repositories.every(v => typeof v === 'string' && v.length <= 8192), '仓库范围无效。');
  check(value.acceptance===undefined||a.mode==='write'&&value.acceptance&&typeof value.acceptance==='object'&&!Array.isArray(value.acceptance),'只允许写任务提交业务验收计划，不能提交通过回执。');
  if(a.mode==='write') {
    check(Array.isArray(value.checks)&&value.checks.length<=32,'写任务必须提供检查建议列表。');
    // Suggested checks are evidence only; P-007 owns validation and execution.
    for(const item of value.checks) { object(item,['argv','reason']);check(Array.isArray(item.argv)&&item.argv.length>0&&item.argv.length<=64,'检查参数无效。');item.argv.forEach(v=>string(v,8192));if(item.reason!==undefined)string(item.reason); }
    if(value.checkReason!==undefined)string(value.checkReason);
    check(value.checks.length>0||value.checkReason?.trim(),'无检查时必须说明理由。');
  } else {check(!value.checks?.length&&value.checkReason===undefined,'只读任务不能提交执行回执。');if(value.checks!==undefined)check(Array.isArray(value.checks),'检查列表无效。');}
  return structuredClone(value);
}
