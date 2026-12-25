import { randomUUID } from 'node:crypto';
import { WorkbenchError, requireValue } from '../../god-core/errors.mjs';
import { createAsk } from './asks.mjs';

const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_NAMES = new Set(['all', 'user', 'system']);

export function normalizeConflictPath(rawPath) {
  requireValue(
    typeof rawPath === 'string' && rawPath.trim().length > 0 && rawPath.length <= 500 && !rawPath.includes('\0'),
    'invalid_conflict',
    '冲突路径必须为非空字符串且不超过 500 字符。',
    400
  );
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  requireValue(
    cleaned.length > 0 && !cleaned.startsWith('/') && !/(^|\/)\.\.(\/|$)/.test(cleaned),
    'invalid_conflict',
    '冲突路径必须为项目内相对路径，不能包含父目录穿越。',
    400
  );
  return cleaned;
}

export function normalizeConflictMembers(members) {
  requireValue(Array.isArray(members) && members.length >= 2 && members.length <= 8, 'invalid_conflict', '冲突声明至少需要 2 位成员。', 400);
  const normalized = [];
  const seen = new Set();
  for (const raw of members) {
    requireValue(typeof raw === 'string', 'invalid_conflict', '冲突成员名必须为字符串。', 400);
    const name = raw.trim().toLowerCase();
    requireValue(MEMBER_NAME_RE.test(name) && !RESERVED_NAMES.has(name), 'invalid_conflict', `冲突成员名无效：${raw}`, 400);
    if (!seen.has(name)) {
      seen.add(name);
      normalized.push(name);
    }
  }
  requireValue(normalized.length >= 2, 'invalid_conflict', '冲突声明至少需要 2 位不同成员。', 400);
  return normalized;
}

export function conflictAskOptions(members) {
  const options = [];
  for (const name of members) {
    options.push({
      id: `owner:${name}`,
      label: `仅由 @${name} 修改`,
      description: `将此路径独占分配给 @${name}，其余成员不得修改。`
    });
    options.push({
      id: `first:${name}`,
      label: `@${name} 先行修改`,
      description: `由 @${name} 率先改动并合入，其余成员在此基础上继续。`
    });
  }
  options.push({
    id: 'ignore',
    label: '忽略冲突',
    description: '允许并行推进，整合时由协调员手工合并处理。'
  });
  return options;
}

export function validateConflictChoice(choice, members) {
  requireValue(typeof choice === 'string' && choice.trim().length > 0, 'invalid_conflict_choice', '冲突决策不能为空。', 400);
  const clean = choice.trim();
  if (clean === 'ignore') return 'ignore';
  const match = /^(owner|first):([a-z0-9][a-z0-9_-]{0,31})$/.exec(clean);
  requireValue(match && members.includes(match[2]), 'invalid_conflict_choice', `无效的冲突决策：${clean}（仅允许 owner:<member>、first:<member> 或 ignore）。`, 400);
  return clean;
}

export function conflictView(row) {
  if (!row) return null;
  return {
    conflictId: row.id,
    id: row.id,
    roomId: row.room_id,
    path: row.path,
    members: JSON.parse(row.members_json),
    detail: row.detail,
    declaredBy: row.declared_by,
    choice: row.choice ?? null,
    askId: row.ask_id ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: row.resolved_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function createConflictWithAsk(sql, roomId, { path, members, detail = '', declaredBy }) {
  const cleanPath = normalizeConflictPath(path);
  const cleanMembers = normalizeConflictMembers(members);
  requireValue(
    typeof detail === 'string' && detail.length <= 2000 && !detail.includes('\0'),
    'invalid_conflict',
    '冲突说明无效。',
    400
  );
  const cleanDetail = detail.trim();
  const conflictId = randomUUID();
  const now = Date.now();
  const options = conflictAskOptions(cleanMembers);
  const ask = createAsk(sql, roomId, {
    kind: 'conflict',
    title: `路径冲突：${cleanPath}`,
    detail: cleanDetail || `成员 ${cleanMembers.map(m => '@' + m).join('、')} 计划同时修改 \`${cleanPath}\`，请决定归属或先后顺序。`,
    options,
    allowCustom: false,
    meta: { conflictId, path: cleanPath, members: cleanMembers },
    fromMember: declaredBy
  });
  sql.prepare(`INSERT INTO wb_room2_conflicts
    (id, room_id, path, members_json, detail, declared_by, choice, ask_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`)
    .run(conflictId, roomId, cleanPath, JSON.stringify(cleanMembers), cleanDetail, declaredBy, ask.askId, now, now);
  return { conflict: getConflict(sql, roomId, conflictId), ask };
}

export function getConflict(sql, roomId, conflictId) {
  requireValue(typeof conflictId === 'string' && conflictId.trim().length > 0, 'invalid_conflict', 'conflictId 无效。', 400);
  return conflictView(sql.prepare('SELECT * FROM wb_room2_conflicts WHERE room_id=? AND id=?').get(roomId, conflictId));
}

export function listConflicts(sql, roomId) {
  return sql.prepare('SELECT * FROM wb_room2_conflicts WHERE room_id=? ORDER BY created_at, rowid')
    .all(roomId)
    .map(conflictView);
}

export function applyConflictResolution(sql, roomId, conflictId, choice) {
  const conflict = getConflict(sql, roomId, conflictId);
  requireValue(conflict, 'conflict_not_found', '冲突记录不存在。', 404);
  const cleanChoice = validateConflictChoice(choice, conflict.members);
  if (conflict.choice !== null) {
    throw new WorkbenchError('conflict_stale', '该冲突已完成决策，不能重复覆盖。', 409);
  }
  const now = Date.now();
  const res = sql.prepare(`UPDATE wb_room2_conflicts
    SET choice=?, resolved_by='user', resolved_at=?, updated_at=?
    WHERE id=? AND room_id=? AND choice IS NULL`)
    .run(cleanChoice, now, now, conflictId, roomId);
  requireValue(res.changes === 1, 'conflict_stale', '该冲突已完成决策，不能重复覆盖。', 409);
  return getConflict(sql, roomId, conflictId);
}

export function lessonView(row) {
  if (!row) return null;
  return {
    lessonId: row.id,
    id: row.id,
    roomId: row.room_id,
    memberName: row.member_name,
    authorName: row.author_name,
    sourceSeq: row.source_seq ?? null,
    text: row.text,
    createdAt: row.created_at
  };
}

export function insertLesson(sql, roomId, { memberName = '*', authorName, sourceSeq = null, text }) {
  requireValue(
    typeof text === 'string' && text.trim().length > 0 && text.length <= 2000 && !text.includes('\0'),
    'invalid_lesson',
    '返工经验内容必须为非空字符串且不超过 2000 字符。',
    400
  );
  requireValue(
    memberName === '*' || (typeof memberName === 'string' && MEMBER_NAME_RE.test(memberName) && !RESERVED_NAMES.has(memberName)),
    'invalid_lesson',
    `目标成员名无效：${memberName}`,
    400
  );
  requireValue(typeof authorName === 'string' && authorName.trim().length > 0, 'invalid_lesson', '记录人无效。', 400);
  const id = randomUUID();
  const now = Date.now();
  sql.prepare(`INSERT INTO wb_room2_lessons (id, room_id, member_name, author_name, source_seq, text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, roomId, memberName, authorName.trim(), sourceSeq ?? null, text.trim(), now);
  return lessonView(sql.prepare('SELECT * FROM wb_room2_lessons WHERE id=?').get(id));
}

export function listLessons(sql, roomId, { memberName } = {}) {
  if (memberName !== undefined) {
    return sql.prepare(`SELECT * FROM wb_room2_lessons
      WHERE room_id=? AND (member_name=? OR member_name='*')
      ORDER BY created_at, rowid`)
      .all(roomId, memberName)
      .map(lessonView);
  }
  return sql.prepare('SELECT * FROM wb_room2_lessons WHERE room_id=? ORDER BY created_at, rowid')
    .all(roomId)
    .map(lessonView);
}

export function isRejectionVerdict(text) {
  if (typeof text !== 'string') return false;
  return /\bREJECT(?:ED)?\b|拒绝|不通过|打回|需返工|需要返工/i.test(text);
}
