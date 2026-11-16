import { requireValue } from '../../god-core/errors.mjs';

const pick = (row, keys) => Object.fromEntries(keys.filter(key => row?.[key] !== undefined).map(key => [key, row[key]]));
export function roomTasks(runner, id, { afterId, limit = 50 } = {}) {
  runner.row(id);
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 && (afterId === undefined || typeof afterId === 'string' && /^[\w-]{1,200}$/.test(afterId)), 'invalid_request', '任务分页参数无效。', 400);
  const rows = runner.tasks(id).sort((a,b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const offset = afterId === undefined ? 0 : rows.findIndex(row => row.id === afterId) + 1;
  requireValue(afterId === undefined || offset > 0, 'invalid_request', '任务游标不属于当前小黑屋。', 400);
  const page = rows.slice(offset, offset + limit + 1), tasks = page.slice(0, limit).map(task => ({ ...pick(task, ['id','memberId','stage','kind','objective','repoIndex','dependencies','expectedArtifacts','state','summary','error','resultArtifactIds','activeAttemptId','createdAt']), artifactIds: [...new Set([...(task.resultArtifactIds ?? []), ...(task.activeCandidateId ? [task.activeCandidateId] : [])])] }));
  return { tasks, nextCursor: page.length > limit ? tasks.at(-1).id : null };
}
export function roomSummary(view) {
  return {
    ...pick(view, ['id','roomId','revision','title','stage','phaseLabel','state','summary','error','questions','availableActions','permissionNote','sourceChanged','approvalReady']),
    frozen: true,
    members: view.members.map(member => pick(member, ['memberId','name','roleLabel','responsibilities','profile','backend','model','execution','questions'])),
    taskCounts: view.taskCounts,
    repairGroups: view.repairGroups,
  };
}
