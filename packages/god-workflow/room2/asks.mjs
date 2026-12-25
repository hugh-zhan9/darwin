import { randomUUID } from 'node:crypto';
import { WorkbenchError, requireValue } from '../../god-core/errors.mjs';

export const ASK_KINDS = Object.freeze(['question', 'conflict', 'budget', 'approval']);
export const AGENT_ASK_KINDS = Object.freeze(['question', 'approval']);
export const ASK_STATUSES = Object.freeze(['open', 'answered', 'expired', 'cancelled']);

function validateShortText(value, field, maxLen) {
  requireValue(
    typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen && !value.includes('\0'),
    'invalid_ask',
    `${field} 必须为非空字符串、不含 NUL 且不超过 ${maxLen} 字符。`,
    400
  );
  return value.trim();
}

function validateOptionalText(value, field, maxLen) {
  if (value === undefined || value === null) return '';
  requireValue(
    typeof value === 'string' && value.length <= maxLen && !value.includes('\0'),
    'invalid_ask',
    `${field} 必须为字符串、不含 NUL 且不超过 ${maxLen} 字符。`,
    400
  );
  return value.trim();
}

export function normalizeAskOptions(options) {
  if (options === undefined || options === null) return [];
  requireValue(Array.isArray(options) && options.length <= 12, 'invalid_ask_options', 'Ask 选项必须为不超过 12 项的数组。', 400);
  const seen = new Set();
  return options.map(raw => {
    let id, label, description;
    if (typeof raw === 'string') {
      id = raw.trim();
      label = id;
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      requireValue(
        Object.keys(raw).every(k => ['id', 'label', 'description'].includes(k)),
        'invalid_ask_options',
        'Ask 选项包含未知字段。',
        400
      );
      id = typeof raw.id === 'string' ? raw.id.trim() : '';
      label = typeof raw.label === 'string' ? raw.label.trim() : id;
      if (raw.description !== undefined) {
        requireValue(
          typeof raw.description === 'string' && raw.description.length <= 500 && !raw.description.includes('\0'),
          'invalid_ask_options',
          'Ask 选项说明无效。',
          400
        );
        description = raw.description.trim();
      }
    } else {
      throw new WorkbenchError('invalid_ask_options', 'Ask 选项格式无效。', 400);
    }
    requireValue(id && id.length <= 120 && !id.includes('\0'), 'invalid_ask_options', 'Ask 选项 id 无效。', 400);
    requireValue(label && label.length <= 200 && !label.includes('\0'), 'invalid_ask_options', 'Ask 选项标签无效。', 400);
    requireValue(!seen.has(id), 'invalid_ask_options', `Ask 选项 id 重复：${id}`, 400);
    seen.add(id);
    return { id, label, ...(description ? { description } : {}) };
  });
}

export function assertHumanAskActor(actorKind) {
  requireValue(
    actorKind === 'user',
    'ask_answer_forbidden',
    '只有人工操作者可以回答 Ask，Agent 禁止自行回答。',
    403
  );
}

export function askView(row) {
  if (!row) return null;
  const options = JSON.parse(row.options_json);
  const meta = JSON.parse(row.meta_json || '{}');
  return {
    askId: row.id,
    id: row.id,
    roomId: row.room_id,
    kind: row.kind,
    title: row.title,
    detail: row.detail,
    options,
    meta,
    from: row.from_member,
    status: row.status,
    version: row.version,
    revision: row.version,
    answer: row.answer_json ? JSON.parse(row.answer_json) : null,
    answeredBy: row.answered_by ?? null,
    answeredAt: row.answered_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function createAsk(sql, roomId, { kind, title, detail = '', options = [], allowCustom, meta = {}, fromMember }) {
  requireValue(ASK_KINDS.includes(kind), 'invalid_ask_kind', `无效的 Ask 类型：${kind}`, 400);
  const cleanTitle = validateShortText(title, 'title', 300);
  const cleanDetail = validateOptionalText(detail, 'detail', 10000);
  const cleanFrom = validateShortText(fromMember, 'fromMember', 64);
  const normalizedOptions = normalizeAskOptions(options);
  requireValue(meta && typeof meta === 'object' && !Array.isArray(meta), 'invalid_ask', 'Ask 元数据必须为对象。', 400);
  const customAllowed = allowCustom !== undefined ? Boolean(allowCustom) : normalizedOptions.length === 0;
  requireValue(normalizedOptions.length > 0 || customAllowed, 'invalid_ask_options', '无预设选项的 Ask 必须允许自定义回复。', 400);
  const storedMeta = { ...meta, allowCustom: customAllowed };
  const id = randomUUID();
  const now = Date.now();
  sql.prepare(`INSERT INTO wb_room2_asks
    (id, room_id, kind, title, detail, options_json, meta_json, from_member, status, version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)`)
    .run(id, roomId, kind, cleanTitle, cleanDetail, JSON.stringify(normalizedOptions), JSON.stringify(storedMeta), cleanFrom, now, now);
  return getAsk(sql, roomId, id);
}

export function getAsk(sql, roomId, askId) {
  requireValue(typeof askId === 'string' && askId.trim().length > 0, 'invalid_ask', 'askId 无效。', 400);
  const row = sql.prepare('SELECT * FROM wb_room2_asks WHERE room_id=? AND id=?').get(roomId, askId);
  return askView(row);
}

export function listAsks(sql, roomId, { status, kind } = {}) {
  if (status !== undefined) requireValue(ASK_STATUSES.includes(status), 'invalid_ask_status', 'Ask 状态过滤无效。', 400);
  if (kind !== undefined) requireValue(ASK_KINDS.includes(kind), 'invalid_ask_kind', 'Ask 类型过滤无效。', 400);
  const clauses = ['room_id=?'];
  const params = [roomId];
  if (status !== undefined) {
    clauses.push('status=?');
    params.push(status);
  }
  if (kind !== undefined) {
    clauses.push('kind=?');
    params.push(kind);
  }
  return sql.prepare(`SELECT * FROM wb_room2_asks WHERE ${clauses.join(' AND ')} ORDER BY created_at, rowid`)
    .all(...params)
    .map(askView);
}

export function answerAsk(sql, roomId, { askId, expectedVersion, actorKind = 'user', choice, text }) {
  assertHumanAskActor(actorKind);
  requireValue(typeof askId === 'string' && askId.trim().length > 0, 'invalid_ask', 'askId 无效。', 400);
  requireValue(
    Number.isSafeInteger(expectedVersion) && expectedVersion >= 1,
    'invalid_ask_version',
    '必须提供有效的 expectedVersion。',
    400
  );
  const existing = getAsk(sql, roomId, askId);
  requireValue(existing, 'ask_not_found', 'Ask 不存在。', 404);
  requireValue(existing.status === 'open', 'ask_stale', `Ask 状态已变为 ${existing.status}，无法重复提交。`, 409);
  requireValue(existing.version === expectedVersion, 'ask_stale', 'Ask 版本已变化，请刷新后重新确认。', 409);

  const hasChoice = choice !== undefined && choice !== null;
  const hasText = text !== undefined && text !== null && String(text).trim().length > 0;
  requireValue(hasChoice || hasText, 'invalid_ask_answer', '请提供选项 choice 或回复内容 text。', 400);

  let cleanChoice = null;
  if (hasChoice) {
    requireValue(typeof choice === 'string' && choice.trim().length > 0, 'invalid_ask_answer', 'choice 必须为非空字符串。', 400);
    cleanChoice = choice.trim();
    const errorCode = existing.kind === 'conflict' ? 'invalid_conflict_choice' : 'invalid_ask_answer';
    requireValue(
      existing.options.some(opt => opt.id === cleanChoice),
      errorCode,
      `选项 ${cleanChoice} 不在当前 Ask 允许范围内。`,
      400
    );
  }

  let cleanText = '';
  if (text !== undefined && text !== null) {
    requireValue(typeof text === 'string' && text.length <= 10000 && !text.includes('\0'), 'invalid_ask_answer', '回复内容无效。', 400);
    cleanText = text.trim();
  }
  if (!cleanChoice) {
    const errorCode = existing.kind === 'conflict' ? 'invalid_conflict_choice' : 'invalid_ask_answer';
    requireValue(existing.meta?.allowCustom === true, errorCode, '当前 Ask 必须从预设选项中选择。', 400);
    requireValue(cleanText.length > 0, 'invalid_ask_answer', '自定义回复不能为空。', 400);
  }

  const answer = {
    ...(cleanChoice ? { choice: cleanChoice } : {}),
    ...(cleanText ? { text: cleanText } : {})
  };
  const now = Date.now();
  const updated = sql.prepare(`UPDATE wb_room2_asks
    SET status='answered', version=version+1, answer_json=?, answered_by='user', answered_at=?, updated_at=?
    WHERE id=? AND room_id=? AND status='open' AND version=?`)
    .run(JSON.stringify(answer), now, now, askId, roomId, expectedVersion);
  requireValue(updated.changes === 1, 'ask_stale', 'Ask 状态或版本已变化，请刷新后重试。', 409);
  return getAsk(sql, roomId, askId);
}

export function transitionAsk(sql, roomId, askId, nextStatus, { expectedVersion } = {}) {
  requireValue(['expired', 'cancelled'].includes(nextStatus), 'invalid_ask_status', '目标 Ask 状态无效。', 400);
  const existing = getAsk(sql, roomId, askId);
  requireValue(existing, 'ask_not_found', 'Ask 不存在。', 404);
  requireValue(existing.status === 'open', 'ask_stale', `Ask 状态已为 ${existing.status}，无法变更。`, 409);
  if (expectedVersion !== undefined) {
    requireValue(Number.isSafeInteger(expectedVersion) && expectedVersion >= 1, 'invalid_ask_version', 'expectedVersion 无效。', 400);
    requireValue(existing.version === expectedVersion, 'ask_stale', 'Ask 版本已变化。', 409);
  }
  const now = Date.now();
  const updated = sql.prepare(`UPDATE wb_room2_asks
    SET status=?, version=version+1, updated_at=?
    WHERE id=? AND room_id=? AND status='open' AND version=?`)
    .run(nextStatus, now, askId, roomId, existing.version);
  requireValue(updated.changes === 1, 'ask_stale', 'Ask 状态已变化。', 409);
  return getAsk(sql, roomId, askId);
}

export function closeOpenAsks(sql, roomId, { kind, status = 'expired' } = {}) {
  requireValue(['expired', 'cancelled'].includes(status), 'invalid_ask_status', '关闭状态无效。', 400);
  const now = Date.now();
  if (kind !== undefined) {
    requireValue(ASK_KINDS.includes(kind), 'invalid_ask_kind', 'Ask 类型无效。', 400);
    return sql.prepare(`UPDATE wb_room2_asks
      SET status=?, version=version+1, updated_at=?
      WHERE room_id=? AND status='open' AND kind=?`).run(status, now, roomId, kind).changes;
  }
  return sql.prepare(`UPDATE wb_room2_asks
    SET status=?, version=version+1, updated_at=?
    WHERE room_id=? AND status='open'`).run(status, now, roomId).changes;
}
