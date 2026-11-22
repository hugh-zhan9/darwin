import { WorkbenchError } from './errors.mjs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Reader capability is independent of schema versions and public creation gates.
// Unknown execution modes remain read-only; room creation stays closed until ready.
export const formalPublicationReader = 5;
export const nativePublicationReader = 6;
export const githubPublicationReader = 7;
export const runtimeCompatibility = Object.freeze({ readerVersion: githubPublicationReader, executionModes: Object.freeze(['room/v1']) });
// The native package journal keeps its separately admitted storage capability.
export const nativePublicationCompatibility = Object.freeze({ ...runtimeCompatibility, readerVersion: nativePublicationReader });
const legacy = row => row?.executionMode === undefined;
const minimum = value => {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('无效的 minReader，未操作状态。');
  return value;
};
export function compatibilityError() {
  return Object.assign(new WorkbenchError('unsupported_execution_mode', '当前运行时不支持此执行模式，仅可查看；请使用支持该模式的版本。'), { submitted: false });
}
export function canExecute(row, capability = runtimeCompatibility) {
  return !!row && (legacy(row) || capability.executionModes.includes(row.executionMode)) && minimum(row.minReader) <= capability.readerVersion;
}
export function assertExecutable(row) { if (!canExecute(row)) throw compatibilityError(); }
export function packageCompatibility(codeRoot) {
  const path = join(codeRoot, 'build.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')).runtimeCompatibility;
  // A source installation may predate this bridge. Inspect that installation's
  // exported capability, never substitute the installer's own reader version.
  const module = join(codeRoot,'packages/god-core/runtime-compat.mjs');
  if (!existsSync(module)) return undefined;
  const result = spawnSync(process.execPath,['--input-type=module','-e','const m=await import(process.argv[1]);process.stdout.write(JSON.stringify(m.runtimeCompatibility));',pathToFileURL(module).href],{encoding:'utf8',timeout:10000});
  if(result.error||result.status!==0)throw new Error('无法核对原源码安装的运行时能力。');
  const capability=JSON.parse(result.stdout);readerVersion(capability);return capability;
}
export function readerVersion(capability) {
  if (capability === undefined) return 0;
  if (!capability || !Array.isArray(capability.executionModes) || !capability.executionModes.every(x => typeof x === 'string')) throw new Error('运行时兼容能力无效。');
  return minimum(capability.readerVersion);
}
export function stateCompatibility(stateDir) {
  const path = join(stateDir, 'gateway.sqlite');
  if (!existsSync(path)) return { minReader: 0, modes: [], runs: [] };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const has = table => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    let minReader = 0, requiresNativePublication = false;
    if (has('metadata')) {
      const raw = db.prepare("SELECT value FROM metadata WHERE key='minReader'").get()?.value;
      if (raw !== undefined) minReader = minimum(JSON.parse(raw));
      requiresNativePublication = minReader===nativePublicationReader;
    }
    if (has('delivery_evo_operations') && db.prepare('PRAGMA table_info(delivery_evo_operations)').all().some(column => column.name === 'min_reader')) {
      const {version:adopted,native} = db.prepare('SELECT MAX(min_reader) AS version, MAX(min_reader=?) AS native FROM delivery_evo_operations').get(nativePublicationReader);
      requiresNativePublication ||= native===1;
      minReader = Math.max(minReader, minimum(adopted ?? undefined));
    }
    const modes = new Set();
    const rows = table => has(table) ? db.prepare(`SELECT data FROM ${table}`).all().map(r => JSON.parse(r.data)) : [];
    const runs = rows('run_records');
    requiresNativePublication ||= runs.some(row=>row.minReader===nativePublicationReader);
    for (const row of [...rows('wb_deliveries'), ...rows('continuity_logicals'), ...runs]) {
      minReader = Math.max(minReader, minimum(row.minReader), row.integrationSnapshot || row.integrationDigest ? 2 : 0);
      if (!legacy(row)) { modes.add(row.executionMode); minReader = Math.max(minReader, 1); }
    }
    return { minReader, modes: [...modes], runs, ...(requiresNativePublication && {requiresNativePublication:true}) };
  } finally { db.close(); }
}
export function assertStateReadable(stateDir, capability = runtimeCompatibility) {
  const state = stateCompatibility(stateDir);
  const reader=readerVersion(capability);
  if (state.minReader > reader) throw new Error(`状态要求 minReader=${state.minReader}，目标 reader=${reader}；未启动或覆盖。`);
  if (reader===githubPublicationReader && state.requiresNativePublication) throw new WorkbenchError('unsupported_formal_reader','原生发布状态要求显式启用 reader 6。');
  return state;
}
export function assertInstallationCompatible(stateDir, candidate, previous, { rollback = false } = {}) {
  const state = assertStateReadable(stateDir, candidate ?? {readerVersion:0,executionModes:[]});
  const downgrade = readerVersion(candidate) < readerVersion(previous) || state.modes.some(mode => previous?.executionModes?.includes(mode) && !candidate?.executionModes?.includes(mode));
  if ((rollback || downgrade) && state.runs.some(r => r.state === 'unknown' || !r.executionEnded && ['starting','running','waiting'].includes(r.state))) {
    throw new Error('仍有 unknown 或未确认结束的运行，未回退应用或状态。');
  }
  return state;
}
