import { randomUUID } from 'node:crypto';
import { requireValue } from '../../god-core/errors.mjs';
import { defaultMembers, fields, text, validateMembers } from './team.mjs';

export class RoomTemplates {
  constructor(workflow) { this.w = workflow; this.db = workflow.db; }
  get(id) {
    requireValue(typeof id === 'string' && /^[\w-]{1,100}$/.test(id), 'invalid_team', '模板 ID 无效。', 400);
    const row = this.db.get('roomTemplate', id) ?? (id === 'default' ? { id, revision: 0, name: '默认团队', members: defaultMembers(['codex', 'claude', 'agy'].includes(this.w.config?.defaultAgent) ? this.w.config.defaultAgent : 'codex') } : null);
    requireValue(row, 'not_found', '团队模板不存在。', 404);
    return { id: row.id, revision: row.revision, name: row.name, members: validateMembers(row.members) };
  }
  list({ cursor, limit = 20 } = {}) {
    requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 50 && (cursor === undefined || typeof cursor === 'string' && /^[\w-]{1,100}$/.test(cursor)), 'invalid_request', '模板分页参数无效。', 400);
    const rows = this.db.all('roomTemplate');
    if (!rows.some(row => row.id === 'default')) rows.push(this.get('default'));
    const page = rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).filter(row => cursor === undefined || row.id > cursor).slice(0, limit + 1);
    return { items: page.slice(0, limit).map(row => ({ id: row.id, name: row.name, revision: row.revision, memberCount: row.members.length })), nextCursor: page.length > limit ? page[limit - 1].id : null };
  }
  save(input) {
    fields(input, ['requestKey', 'id', 'expectedRevision', 'name', 'members']);
    const members = validateMembers(input.members), name = text(input.name, 200, '模板名称');
    requireValue(input.id === undefined ? input.expectedRevision === undefined : typeof input.id === 'string' && /^[\w-]{1,100}$/.test(input.id) && Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 0, 'invalid_team', '编辑模板需要有效 ID 和版本。', 400);
    const op = this.db.operation('room-template', input.requestKey, input, () => {
      const id = input.id ?? randomUUID(), previous = input.id && this.get(id);
      requireValue(!previous || previous.revision === input.expectedRevision, 'stale_action', '团队模板已变化，请重新准备。');
      const stored = this.db.get('roomTemplate', id);
      // The virtual default's first edit advances revision just like any template.
      if (previous && !stored) this.db.save('roomTemplate', previous);
      const row = this.db.save('roomTemplate', { id, name, members }, previous ? previous.revision : undefined);
      return { id: row.id, revision: row.revision };
    });
    this.w.changed?.();
    return op.result;
  }
}
