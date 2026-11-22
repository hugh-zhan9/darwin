import { WorkbenchError } from './errors.mjs';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const installationDomain = 'evolution-installation';
const installationOwners = new Set(['legacy-installation','tool-installation']);
const canonical = path => lstatSync(path,{throwIfNoEntry:false}) ? realpathSync.native(path) : join(canonical(dirname(path)),basename(path));
// A missing destination and its later replacement use the same location.
// Include the resolved alias as well so either entry point fences a symlinked CLI.
export function installationKeys(paths) {
  return [...new Set(paths.flatMap(path=>{
    if(typeof path!=='string' || !isAbsolute(path) || resolve(path)!==path || dirname(path)===path)throw new WorkbenchError('invalid_installation_target','安装路径不是明确的本机位置。');
    return [join(canonical(dirname(path)),basename(path)),canonical(path)].map(p=>JSON.stringify([installationDomain,p]));
  }))].sort();
}
function installationPath(key){
  const row=JSON.parse(key);
  if(!Array.isArray(row) || row.length!==2 || row[0]!==installationDomain || typeof row[1]!=='string' || !isAbsolute(row[1]))throw new WorkbenchError('invalid_installation_target','安装资源身份无效。');
  return row[1];
}
const inside=(a,b)=>{const rel=relative(a,b);return rel==='' || !isAbsolute(rel) && rel.split(/[\\/]/,1)[0]!=='..';};
export function installationOverlap(left,right){
  const path=key=>{const p=installationPath(key);return process.platform==='darwin'?p.normalize('NFC').toLowerCase():p;};
  const a=path(left),b=path(right);return inside(a,b)||inside(b,a);
}

// This is a lock alias, not permission to send to or resolve another URL.
function githubRefIdentity(remote) {
  if(typeof remote!=='string')return;
  const alias = /^github:([a-z0-9-]+\/[a-z0-9_.-]+)$/.exec(remote);
  if (alias?.[0]===remote) return remote;
  const url = /^remote:(?:https:\/\/github\.com(?::443)?\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:\/?)([a-z0-9-]+)\/([a-z0-9_.-]+)$/i.exec(remote);
  if (url?.[0]!==remote) return;
  const repo = url[2].replace(/\.git$/i,'');
  if (repo && repo!=='.' && repo!=='..') return `github:${url[1]}/${repo}`.toLowerCase();
}
const gitRefKey = (identity,ref) => JSON.stringify(['git-ref',identity,ref]);
export function gitRefResources(remoteIdentity,ref) {
  const alias=githubRefIdentity(remoteIdentity);
  return [gitRefKey(remoteIdentity,ref),...(alias && alias!==remoteIdentity?[gitRefKey(alias,ref)]:[])];
}
function githubRefKey(key) {
  if (!key.startsWith('["git-ref",')) return;
  const [,remote,ref] = JSON.parse(key), identity=githubRefIdentity(remote);
  if (identity) return gitRefKey(identity,ref);
}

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
  installations() { return this.store.db.prepare("SELECT * FROM wb_ownership WHERE active=1 AND owner_kind IN ('legacy-installation','tool-installation')").all(); }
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
      const githubRef=githubRefKey(key);
      const gitOccupied=githubRef && this.store.db.prepare(`SELECT * FROM wb_ownership
        WHERE active=1 AND owner_kind IN ('release','tool-publication') AND resource_key GLOB '[[]"git-ref",*'`).all()
        .some(row=>(row.owner_kind!==kind || row.owner_id!==id) && githubRefKey(row.resource_key)===githubRef);
      const occupied = installationOwners.has(kind)
        ? this.installations().some(row => (row.owner_kind!==kind || row.owner_id!==id) && installationOverlap(key,row.resource_key))
        : !['release','tool-publication'].includes(kind) && this.legacyAttempt(key,kind==='workitem'?id:undefined);
      if (this.live(previous) || occupied || gitOccupied) throw new WorkbenchError('resource_busy', '此需求或发布资源已有执行，请先查看并核实原任务。');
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
