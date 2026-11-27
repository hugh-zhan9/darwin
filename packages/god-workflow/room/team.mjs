import { safeError } from '../../../src/diagnostics.mjs';
import { requireValue, WorkbenchError } from '../../god-core/errors.mjs';
import { modelName } from '../../../src/agents/model.ts';
import { hash } from '../store.mjs';

const profiles = new Set(['coordinator', 'developer', 'reviewer', 'observer']);
export function fields(value, keys, code = 'invalid_team') {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)), code, '字段无效或包含不可编辑内容。', 400);
}
export function text(value, max, label) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), 'invalid_team', `${label}为空或超出限制。`, 400);
  return value;
}
export function validateMembers(members, { frozen = false } = {}) {
  requireValue(Array.isArray(members) && members.length >= 1 && members.length <= 16, 'invalid_team', '团队需要 1～16 名成员。', 400);
  const result = members.map(member => {
    fields(member, ['memberId', 'name', 'roleLabel', 'responsibilities', 'profile', 'backend', 'model']);
    requireValue(typeof member.memberId === 'string' && /^[\w-]{1,100}$/.test(member.memberId), 'invalid_team', '成员 ID 无效。', 400);
    requireValue(profiles.has(member.profile), 'invalid_team', '执行类型无效。', 400);
    requireValue(['codex', 'claude', 'agy'].includes(member.backend), 'invalid_team', '小黑屋只支持 Codex、Claude 和 AGY。', 400);
    const row = { memberId: member.memberId, name: text(member.name, 100, '成员名称'), roleLabel: text(member.roleLabel, 100, '角色名称'), responsibilities: text(member.responsibilities, 8000, '职责'), profile: member.profile, backend: member.backend };
    if (member.model !== undefined || frozen) {
      try { row.model = modelName(member.model); } catch { throw new WorkbenchError('invalid_team', '成员模型需要有效的模型 ID。', 400); }
    }
    return row;
  });
  requireValue(new Set(result.map(m => m.memberId)).size === result.length, 'invalid_team', '成员 ID 不能重复。', 400);
  requireValue(result.filter(m => m.profile === 'coordinator').length === 1 && result.some(m => m.profile === 'developer') && result.some(m => m.profile === 'reviewer'), 'invalid_team', '团队需要恰好一名协调员、至少一名开发员和一名审核员。', 400);
  return result;
}
export function defaultMembers(backend = 'codex') {
  return validateMembers([
    { memberId: 'coordinator', name: '协调员', roleLabel: '主协调员', responsibilities: '组织任务、协调变更和收拢结果；不开发代码。', profile: 'coordinator', backend },
    { memberId: 'developer', name: '开发员', roleLabel: '开发员', responsibilities: '完成实现、修复和相关验证。', profile: 'developer', backend },
    { memberId: 'reviewer', name: '审核员', roleLabel: '审核员', responsibilities: '独立核对需求、变更和验证证据。', profile: 'reviewer', backend },
  ]);
}
// Role labels and prose never grant execution capabilities.
export function memberAccess(member, purpose) {
  const allowed = { coordinator: ['coordinate', 'analysis', 'design', 'question'], developer: ['analysis', 'design', 'question', 'implementation', 'repair', 'test'], reviewer: ['review', 'question'], observer: ['analysis', 'design', 'question'] };
  requireValue(allowed[member.profile]?.includes(purpose), 'role_forbidden', '成员执行类型不允许此任务。', 403);
  return ['implementation', 'repair', 'test'].includes(purpose) ? 'write' : 'inspect';
}
export const teamHash = members => hash(validateMembers(members, { frozen: true }));

// Existing adapters validate explicit model names without creating a session.
// A missing native default remains a visible preparation gap, never a guess.
export async function resolveTeam(members, agents, cwd) {
  const resolved = [], missing = [];
  for (const member of validateMembers(members)) {
    const agent = agents.get(member.backend);
    if (!agent?.available || !agent.capabilities?.inspect || typeof agent.resolveModel !== 'function' || typeof agent.configuredModel !== 'function') {
      missing.push({ memberId: member.memberId, code: 'agent_unavailable', message: '所选 Agent 不可用或不支持只读角色。' }); continue;
    }
    let model;
    try {
      const configured = await agent.configuredModel(cwd, member.model);
      if (configured === null) {
        missing.push({ memberId: member.memberId, code: 'model_required', message: '无法解析有效模型，请为此成员指定明确的模型 ID。' }); continue;
      }
      model = modelName(await agent.resolveModel(undefined, modelName(configured)));
    } catch (error) {
      missing.push({ memberId: member.memberId, code: 'agent_unavailable', message: `无法读取或核验所选 Agent 的模型配置：${safeError(error)}` }); continue;
    }
    resolved.push({ ...member, model });
  }
  return missing.length ? { members: null, teamHash: null, missing } : { members: resolved, teamHash: teamHash(resolved), missing };
}
