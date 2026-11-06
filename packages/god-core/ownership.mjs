import { WorkbenchError } from './errors.mjs';

export function sourceObjectKey(config, item) {
  const parts = [config.provider, config.host?.toLowerCase(), config.provider === 'github' ? config.container?.toLowerCase() : config.container, item.type ?? item.objectType, String(item.objectId ?? item.id ?? '')];
  if (parts.some(v => typeof v !== 'string' || !v)) throw new WorkbenchError('invalid_source', '需求来源身份不完整。');
  return JSON.stringify(parts);
}
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** One transaction owner, shared by automatic WorkItems and explicit deliveries. */
export class ExecutionOwnership {
  constructor(store) { this.store = store; }
  get(key) { return this.store.db.prepare('SELECT * FROM wb_ownership WHERE resource_key=?').get(key); }
  live(row) {
    if (!row?.active) return false;
    if (row.owner_kind === 'workitem') {
      const a = this.store.workAttempt(row.owner_id);
      if (!a) return true; // A missing receipt is not proof of nonexecution.
      const run = a.runId && this.store.runRecord(a.runId);
      return a.active || run?.state === 'unknown' && !run.executionEnded || !terminal.has(a.state);
    }
    if (row.owner_kind === 'workflow') {
      const raw = this.store.db.prepare('SELECT data FROM wb_deliveries WHERE id=?').get(row.owner_id);
      return !raw || JSON.parse(raw.data).active !== false;
    }
    return true; // Release resources are only released by verified release transitions.
  }
  legacyAttempt(key, except) {
    return this.store.workAttempts().find(a => {
      if (a.id === except || !a.active) return false;
      const item = this.store.workItem(a.itemId), source = item && this.store.sourceBinding(a.sourceId);
      if (!source || !item) return false;
      return sourceObjectKey(source.config, item) === key;
    });
  }
  claim(key, kind, id) {
    return this.store.atomic(() => {
      const previous = this.get(key);
      if (previous?.active && previous.owner_kind === kind && previous.owner_id === id) return previous;
      if (this.live(previous) || kind !== 'release' && this.legacyAttempt(key, kind === 'workitem' ? id : undefined)) throw new WorkbenchError('resource_busy', '此需求或发布资源已有执行，请先查看并核实原任务。');
      const generation = (previous?.generation ?? 0) + 1;
      if (previous) {
        if (!this.store.db.prepare('UPDATE wb_ownership SET owner_kind=?,owner_id=?,generation=?,active=1 WHERE resource_key=? AND generation=?').run(kind, id, generation, key, previous.generation).changes) throw new WorkbenchError('stale_action', '执行所有权已变化。');
      } else this.store.db.prepare('INSERT INTO wb_ownership VALUES (?,?,?,?,1)').run(key, kind, id, generation);
      return this.get(key);
    });
  }
  valid(key, kind, id, generation) { const row = this.get(key); return !!row?.active && row.owner_kind === kind && row.owner_id === id && row.generation === generation; }
  release(key, kind, id, generation) {
    if (!this.store.db.prepare('UPDATE wb_ownership SET active=0,generation=generation+1 WHERE resource_key=? AND owner_kind=? AND owner_id=? AND generation=? AND active=1').run(key, kind, id, generation).changes) throw new WorkbenchError('stale_action', '执行所有权已变化，未释放其他任务。');
  }
}
