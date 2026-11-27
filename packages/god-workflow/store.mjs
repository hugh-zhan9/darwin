import { createHash, randomUUID } from 'node:crypto';
import { ExecutionOwnership } from '../god-core/ownership.mjs';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';

export const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const tables = Object.freeze({ delivery: 'wb_deliveries', attempt: 'wb_attempts', artifact: 'wb_artifacts', snapshot: 'wb_snapshots', release: 'wb_releases', operation: 'wb_operations', project: 'wb_projects', connection: 'wb_connections', roomTemplate: 'wb_room_templates', room: 'wb_rooms', roomTask: 'wb_room_tasks', roomMessage: 'wb_room_messages', roomIntegration: 'wb_room_integrations' });
export class WorkflowStore {
  constructor(store) { this.store = store; this.ownership = new ExecutionOwnership(store); }
  table(kind) { requireValue(Object.hasOwn(tables, kind), 'invalid_record', '未知工作台记录类型。', 400); return tables[kind]; }
  get(kind, id) { if (typeof id !== 'string') return undefined; return this.store.workRecord(this.table(kind), id); }
  all(kind) { return this.store.workRows(this.table(kind)); }
  save(kind, row, expected) {
    requireValue(row && typeof row.id === 'string' && row.id.length <= 200, 'invalid_record', '工作台记录身份无效。', 400);
    requireValue(Buffer.byteLength(JSON.stringify(row)) <= 2 * 1024 * 1024, 'record_too_large', '记录超过保存限制。', 413);
    try { return this.store.saveWork(this.table(kind), row, expected); }
    catch (error) { if (expected !== undefined && /已变化/.test(error.message)) throw new WorkbenchError('stale_action', '内容已更新，请查看当前结果。'); throw error; }
  }
  create(kind, data) { return this.save(kind, { id: randomUUID(), createdAt: Date.now(), ...data }); }
  update(kind, id, expected, patch) {
    const row = this.get(kind, id);
    requireValue(row && row.revision === expected, 'stale_action', '内容已变化，请查看当前结果。');
    return this.save(kind, { ...row, ...patch, id, updatedAt: Date.now() }, expected);
  }
  atomic(fn) { return this.store.atomic(fn); }
  snapshot(source, fact) {
    const content = { title: fact.title, body: fact.body, facts: (fact.facts ?? []).map(({id,kind,text})=>({id,kind,text})) };
    const digest = hash(content), id = hash([source.id, fact.id, fact.type, digest]);
    return this.get('snapshot', id) ?? this.save('snapshot', { id, sourceId: source.id, objectId: fact.id, type: fact.type, sourceIdentity: source.config ? {provider:source.config.provider,host:source.config.host,account:source.config.account,container:source.config.container} : null, platformVersion: fact.version ?? null, contentDigest: digest, fact, createdAt: Date.now() });
  }
  active(sourceKey) {
    const row = this.store.db.prepare("SELECT id,revision,data FROM wb_deliveries WHERE json_extract(data,'$.active')=1 AND json_extract(data,'$.sourceKey')=?").get(sourceKey);
    return row && { ...JSON.parse(row.data), id: row.id, revision: row.revision };
  }
  operation(scope, key, input, work) {
    requireValue(typeof key === 'string' && key.length >= 8 && key.length <= 150, 'invalid_request', '操作标识无效。', 400);
    return this.atomic(() => {
      const id = hash([scope, key]), old = this.get('operation', id), digest = hash(input);
      if (old) { requireValue(old.inputHash === digest, 'idempotency_conflict', '同一操作标识对应了不同内容。'); return { result: old.result, duplicate: true }; }
      const result = work();
      this.save('operation', { id, scope, inputHash: digest, result, createdAt: Date.now() });
      return { result, duplicate: false };
    });
  }
  session(id) { return this.store.db.prepare('SELECT * FROM wb_sessions WHERE session_id=?').get(id); }
  addSession(id, attemptId, mode) {
    this.atomic(() => { if (mode === 'inspect') this.store.markInspectThread(id); this.store.db.prepare('INSERT INTO wb_sessions VALUES (?,?,?)').run(id, attemptId, mode); });
  }
  reuseSession(id, attemptId, mode) {
    const member=this.session(id),old=member&&this.get('attempt',member.attempt_id),next=this.get('attempt',attemptId);
    requireValue(old&&!old.active&&next?.active&&old.deliveryId===next.deliveryId&&old.stage===next.stage&&old.backend===next.backend&&member.mode===mode,'session_busy','原阶段会话尚未结束或归属不匹配，未创建替代会话。');
    if (this.get('delivery', next.deliveryId)?.executionMode === 'room/v1') requireValue(['memberId','purpose','repoIndex','model','cwd'].every(key => old[key] === next[key]) && old.mode === next.mode && this.store.runRecord(old.runId)?.executionEnded, 'session_busy', '原成员会话用途、模型或结束证据不匹配。');
    const result=this.store.db.prepare('UPDATE wb_sessions SET attempt_id=? WHERE session_id=? AND attempt_id=? AND mode=?').run(attemptId,id,member.attempt_id,mode);
    requireValue(result.changes===1,'stale_action','原会话归属已变化。');
  }
  reserveResources(actionId, keys) {
    requireValue(Array.isArray(keys) && keys.length > 0 && new Set(keys).size === keys.length, 'invalid_resources', '发布资源列表无效。', 400);
    return this.atomic(() => keys.map(key => this.ownership.claim(key, 'release', actionId)));
  }
}
