import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { requireValue, WorkbenchError } from '../../packages/god-core/errors.mjs';

const execFileAsync = promisify(execFile);

export const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

const MAX_SUMMARY_DB_BYTES = 256 * 1024 * 1024;
const MAX_METADATA_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CONVERSATION_DB_BYTES = 256 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_LOCK_BYTES = 64 * 1024;
const MAX_STEP_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_MERGED_STEPS = 20000;
const MAX_MERGED_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 2000;
const MAX_OUTPUT_BYTES = 240 * 1024;
const MAX_FRAGMENT_BYTES = 32 * 1024;
const MAX_PB_DEPTH = 16;
const LSOF_BATCH_SIZE = 100;
const CHAT_STEP_TYPES = new Set([14, 15, 17, 132]);

const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const within = (root, p) => {
  const rel = relative(root, p);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};
const stamp = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs];
const sameStamp = (a, b) => JSON.stringify(stamp(a)) === JSON.stringify(stamp(b));

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/**
 * Verify that `targetPath` is a regular file strictly inside `root` with no
 * symlinks at the target or any intermediate directory component.
 */
function verifyFileBinding(root, targetPath) {
  const resolved = resolve(targetPath);
  if (!within(root, resolved)) throw new Error('unsafe');
  const rel = relative(root, resolved);
  if (!rel) throw new Error('unsafe');
  const parts = rel.split(sep);
  const ancestors = [];
  let current = root;
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('unsafe');
  ancestors.push([root, rootStat.dev, rootStat.ino]);
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]);
    const st = lstatSync(current);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe');
    ancestors.push([current, st.dev, st.ino]);
  }
  const leafStat = lstatSync(resolved);
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) throw new Error('unsafe');
  const actual = realpathSync(resolved);
  if (actual !== resolved || !within(root, actual)) throw new Error('unsafe');
  const actualStat = lstatSync(actual);
  if (actualStat.isSymbolicLink() || !actualStat.isFile() || !sameStamp(leafStat, actualStat)) throw new Error('unsafe');
  return { actual, stat: actualStat, ancestors };
}

function assertBindingUnchanged(root, targetPath, beforeBinding) {
  const now = verifyFileBinding(root, targetPath);
  if (
    now.actual !== beforeBinding.actual ||
    !sameStamp(now.stat, beforeBinding.stat) ||
    JSON.stringify(now.ancestors) !== JSON.stringify(beforeBinding.ancestors)
  ) {
    throw new Error('changed');
  }
}

/**
 * Inspect an optional path inside `root` top-down without following symlinks.
 * Returns `{ state: 'missing' }`, `{ state: 'unsafe' }`, or `{ state: 'ok', binding }`.
 */
function verifyOptionalFile(root, targetPath) {
  const resolved = resolve(targetPath);
  if (!within(root, resolved)) return { state: 'unsafe' };
  const rel = relative(root, resolved);
  if (!rel) return { state: 'unsafe' };
  const parts = rel.split(sep);
  let current = root;
  try {
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { state: 'unsafe' };
  } catch (err) {
    return err?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unsafe' };
  }
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      return err?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unsafe' };
    }
    if (st.isSymbolicLink()) return { state: 'unsafe' };
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { state: 'unsafe' };
    } else if (!st.isFile()) {
      return { state: 'unsafe' };
    }
  }
  try {
    return { state: 'ok', binding: verifyFileBinding(root, resolved) };
  } catch (err) {
    return err?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unsafe' };
  }
}

function verifyOptionalDir(root, dirPath) {
  const resolved = resolve(dirPath);
  if (!within(root, resolved)) return { state: 'unsafe' };
  const rel = relative(root, resolved);
  const parts = rel ? rel.split(sep) : [];
  let current = root;
  try {
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { state: 'unsafe' };
  } catch (err) {
    return err?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unsafe' };
  }
  for (const part of parts) {
    current = join(current, part);
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      return err?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unsafe' };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { state: 'unsafe' };
  }
  try {
    const actual = realpathSync(resolved);
    if (actual !== resolved || !within(root, actual)) return { state: 'unsafe' };
    return { state: 'ok', actual };
  } catch (err) {
    return err?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unsafe' };
  }
}

function openReadOnlyFile(root, targetPath, maxBytes) {
  const binding = verifyFileBinding(root, targetPath);
  if (binding.stat.size > maxBytes) throw new Error('large');
  const fd = openSync(binding.actual, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fdStat = fstatSync(fd);
    if (!sameStamp(binding.stat, fdStat)) throw new Error('changed');
    assertBindingUnchanged(root, targetPath, binding);
    return { fd, before: binding.stat, binding };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function readWholeFile(root, targetPath, maxBytes) {
  const opened = openReadOnlyFile(root, targetPath, maxBytes);
  try {
    const bytes = Buffer.alloc(opened.before.size + 1);
    const n = opened.before.size ? readSync(opened.fd, bytes, 0, bytes.length, 0) : 0;
    if (n !== opened.before.size || !sameStamp(opened.before, fstatSync(opened.fd))) throw new Error('changed');
    assertBindingUnchanged(root, targetPath, opened.binding);
    return { bytes: bytes.subarray(0, n), stat: opened.before };
  } finally {
    closeSync(opened.fd);
  }
}

function hasSqliteMagic(fd, size) {
  if (size < 100) return false;
  const header = Buffer.alloc(16);
  const n = readSync(fd, header, 0, 16, 0);
  return n === 16 && header.equals(SQLITE_MAGIC);
}

function checkSqliteMagic(root, targetPath, maxBytes) {
  const opened = openReadOnlyFile(root, targetPath, maxBytes);
  try {
    const ok = hasSqliteMagic(opened.fd, opened.before.size);
    if (!sameStamp(opened.before, fstatSync(opened.fd))) throw new Error('changed');
    assertBindingUnchanged(root, targetPath, opened.binding);
    return { ok, stat: opened.before, binding: opened.binding };
  } finally {
    closeSync(opened.fd);
  }
}

function openSqliteReadOnly(actualPath, hasWal) {
  if (!hasWal) {
    const uri = pathToFileURL(actualPath).href + '?mode=ro&immutable=1';
    return new DatabaseSync(uri, { readOnly: true });
  }
  return new DatabaseSync(actualPath, { readOnly: true, timeout: 1000 });
}

function withReadOnlySqlite(root, targetPath, maxBytes, fn) {
  const opened = openReadOnlyFile(root, targetPath, maxBytes);
  try {
    if (!hasSqliteMagic(opened.fd, opened.before.size)) throw new Error('not_sqlite');
    const walPath = `${targetPath}-wal`;
    const shmPath = `${targetPath}-shm`;
    const walCheck = verifyOptionalFile(root, walPath);
    const shmCheck = verifyOptionalFile(root, shmPath);
    if (walCheck.state === 'unsafe' || shmCheck.state === 'unsafe') throw new Error('unsafe');
    if (walCheck.state === 'ok' && walCheck.binding.stat.size > maxBytes) throw new Error('large');

    let db = null;
    let result;
    try {
      db = openSqliteReadOnly(opened.binding.actual, walCheck.state === 'ok');
      result = fn(db);
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore close failure */
      }
    }

    if (!sameStamp(opened.before, fstatSync(opened.fd))) throw new Error('changed');
    assertBindingUnchanged(root, targetPath, opened.binding);
    if (walCheck.state === 'ok') {
      assertBindingUnchanged(root, walPath, walCheck.binding);
    } else if (verifyOptionalFile(root, walPath).state !== 'missing') {
      throw new Error('changed');
    }
    return {
      result,
      stat: opened.before,
      walStat: walCheck.state === 'ok' ? walCheck.binding.stat : null,
    };
  } finally {
    closeSync(opened.fd);
  }
}

// ---------------------------------------------------------------------------
// Protobuf wire decoder & AGY step parser
// ---------------------------------------------------------------------------

/**
 * Decode a protobuf message into a Map<fieldNumber, (number | bigint | Buffer)[]>.
 * Returns null if the bytes are truncated or use invalid wire types.
 */
export function pbFields(input) {
  const b = toBuffer(input);
  if (!b) return null;
  const out = new Map();
  let i = 0;

  const readVarint = () => {
    let result = 0n;
    let shift = 0n;
    for (let n = 0; n < 10; n++) {
      if (i >= b.length) return null;
      const c = b[i++];
      if (n === 9 && c > 0x01) return null;
      result |= BigInt(c & 0x7f) << shift;
      if (c < 0x80) return result;
      shift += 7n;
    }
    return null;
  };

  while (i < b.length) {
    const key = readVarint();
    if (key === null || key <= 0n) return null;
    const fieldBig = key >> 3n;
    if (fieldBig <= 0n || fieldBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const field = Number(fieldBig);
    const wire = Number(key & 7n);

    let value;
    if (wire === 0) {
      const n = readVarint();
      if (n === null) return null;
      value = n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
    } else if (wire === 1 || wire === 5) {
      const len = wire === 1 ? 8 : 4;
      if (i + len > b.length) return null;
      i += len;
      continue;
    } else if (wire === 2) {
      const lenBig = readVarint();
      if (lenBig === null || lenBig < 0n || lenBig > BigInt(b.length - i)) return null;
      const len = Number(lenBig);
      value = b.subarray(i, i + len);
      i += len;
    } else {
      return null;
    }

    const list = out.get(field);
    if (list) list.push(value);
    else out.set(field, [value]);
  }
  return out;
}

function pbMessage(fields, ...path) {
  if (!fields || path.length > MAX_PB_DEPTH) return null;
  let at = fields;
  for (const field of path) {
    const v = at?.get(field)?.[0];
    if (!Buffer.isBuffer(v)) return null;
    at = pbFields(v);
    if (!at) return null;
  }
  return at;
}

function pbText(fields, field) {
  const v = fields?.get(field)?.[0];
  return Buffer.isBuffer(v) ? v.toString('utf8') : '';
}

function pbNumber(fields, field) {
  const v = fields?.get(field)?.[0];
  return typeof v === 'number' ? v : null;
}

function stepTime(fields) {
  const secs = pbNumber(pbMessage(fields, 5, 1), 1);
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs <= 0 || secs >= 1e12) return undefined;
  return new Date(secs * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
}

function stepFromFields(index, type, fields) {
  const createdAt = stepTime(fields);
  const base = {
    step_index: index,
    status: 'DONE',
    ...(createdAt ? { created_at: createdAt } : {}),
  };

  switch (type) {
    case 14: {
      const input = pbMessage(fields, 19);
      let content = pbText(input, 2);
      if (!content && input) {
        const chunks = [];
        for (const raw of input.get(3) ?? []) {
          if (!Buffer.isBuffer(raw)) continue;
          const text = pbText(pbFields(raw), 1);
          if (text) chunks.push(text);
        }
        content = chunks.join('');
      }
      return content ? { ...base, source: 'USER_EXPLICIT', type: 'USER_INPUT', content } : null;
    }
    case 15: {
      const res = pbMessage(fields, 20);
      if (!res) return null;
      const content = pbText(res, 1) || pbText(res, 8);
      const thinking = pbText(res, 3);
      const toolCalls = [];
      for (const raw of res.get(7) ?? []) {
        if (!Buffer.isBuffer(raw)) continue;
        const call = pbFields(raw);
        if (!call) continue;
        const name = pbText(call, 2);
        if (!name) continue;
        const id = pbText(call, 1);
        const args = {};
        try {
          const parsed = JSON.parse(pbText(call, 3) || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) args[k] = JSON.stringify(v);
          }
        } catch {
          /* malformed tool args stay empty */
        }
        toolCalls.push({ ...(id ? { id } : {}), name, args });
      }
      if (!content && !thinking && toolCalls.length === 0) return null;
      return {
        ...base,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        ...(content ? { content } : {}),
        ...(thinking ? { thinking } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      };
    }
    case 132: {
      const content = pbText(pbMessage(fields, 140, 2), 1);
      return { ...base, source: 'MODEL', type: 'GENERIC', content };
    }
    case 17: {
      const error = pbText(pbMessage(fields, 24, 3), 1);
      return error ? { ...base, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'ERROR', error } : null;
    }
    default:
      return null;
  }
}

/**
 * Parse one `steps` row payload into a transcript-shaped AGY step object.
 * Returns null for internal/unsupported step types or empty/corrupt payloads.
 */
export function agyHistoryStep(index, type, payload) {
  const buf = toBuffer(payload);
  if (!buf || buf.length > MAX_STEP_PAYLOAD_BYTES) return null;
  const fields = pbFields(buf);
  if (!fields) return null;
  return stepFromFields(index, type, fields);
}

export function parseAgyTime(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(\.\d+)?(.*)$/.exec(trimmed);
  if (!match) return null;
  const frac = (match[3] ?? '').slice(0, 4);
  const tz = match[4] || 'Z';
  const parsed = Date.parse(`${match[1]}T${match[2]}${frac}${tz}`);
  return Number.isFinite(parsed) ? parsed : null;
}

function urisToPaths(uris) {
  if (!Array.isArray(uris)) return [];
  const out = [];
  for (const uri of uris) {
    if (typeof uri !== 'string' || !uri.startsWith('file:')) continue;
    try {
      out.push(fileURLToPath(uri));
    } catch {
      /* ignore invalid file URI */
    }
  }
  return out;
}

export function parseTrajectoryWorkspaces(blob) {
  const buf = toBuffer(blob);
  if (!buf || buf.length > MAX_STEP_PAYLOAD_BYTES) return [];
  const fields = pbFields(buf);
  if (!fields) return [];
  const uris = [];
  for (const raw of fields.get(7) ?? []) {
    if (Buffer.isBuffer(raw)) uris.push(raw.toString('utf8'));
  }
  for (const raw of fields.get(1) ?? []) {
    if (!Buffer.isBuffer(raw)) continue;
    const sub = pbFields(raw);
    const uri = pbText(sub, 1);
    if (uri) uris.push(uri);
  }
  return [...new Set(urisToPaths(uris))];
}

// ---------------------------------------------------------------------------
// Presence lock parsing & activity inspection
// ---------------------------------------------------------------------------

export function presenceConversation(filePath) {
  if (typeof filePath !== 'string') return null;
  const m = /[\\/]presence[\\/]([^\\/]+)\.lock$/.exec(filePath);
  return m && AGY_UUID_RE.test(m[1]) ? m[1].toLowerCase() : null;
}

export function parsePresenceLockContent(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid } : null;
  }
  const kv = /^pid\s*[:=]\s*(\d+)$/i.exec(trimmed);
  if (kv) {
    const pid = Number(kv[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid } : null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const pid = parsed.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    return { pid };
  } catch {
    return null;
  }
}

export function parseLsofPresence(text, expectedPresenceDir = null) {
  const holders = new Map();
  if (typeof text !== 'string' || !text) return holders;
  let canonicalExpected = null;
  if (expectedPresenceDir) {
    try {
      canonicalExpected = realpathSync(expectedPresenceDir);
    } catch {
      canonicalExpected = resolve(expectedPresenceDir);
    }
  }
  let currentPid = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) {
      const rawPid = line.slice(1).trim();
      const pid = /^\d+$/.test(rawPid) ? Number(rawPid) : null;
      currentPid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } else if (line.startsWith('n') && currentPid !== null) {
      const file = line.slice(1).trim();
      const id = presenceConversation(file);
      if (!id) continue;
      if (canonicalExpected) {
        let actualDir;
        try {
          actualDir = realpathSync(dirname(file));
        } catch {
          actualDir = resolve(dirname(file));
        }
        if (actualDir !== canonicalExpected) continue;
      }
      let list = holders.get(id);
      if (!list) {
        list = [];
        holders.set(id, list);
      }
      if (!list.includes(currentPid)) list.push(currentPid);
    }
  }
  return holders;
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err?.code === 'ESRCH') return 'dead';
    if (err?.code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function defaultReadProcHolders(targetPathsById) {
  const byPath = new Map();
  for (const [id, actualPath] of targetPathsById) byPath.set(actualPath, id);
  const holders = new Map();
  let procEntries;
  try {
    procEntries = readdirSync('/proc');
  } catch {
    return { ok: false, holders };
  }
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    let fds;
    try {
      fds = readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target;
      try {
        target = readlinkSync(`/proc/${entry}/fd/${fd}`);
      } catch {
        continue;
      }
      const id = byPath.get(target);
      if (!id) continue;
      let list = holders.get(id);
      if (!list) {
        list = [];
        holders.set(id, list);
      }
      if (!list.includes(pid)) list.push(pid);
    }
  }
  return { ok: true, holders };
}

/**
 * Inspect `presence/<id>.lock` files for a batch of AGY session rows.
 * Strictly read-only & fail-closed: only reports `activity: 'active'` when a
 * live holder PID is verified; otherwise returns `activity: 'unknown'`.
 */
export async function inspectAgyPresenceLocks(
  root,
  rows,
  {
    platform = process.platform,
    runCmd = execFileAsync,
    isPidAlive = defaultIsPidAlive,
    readProc = defaultReadProcHolders,
  } = {}
) {
  const byId = new Map();
  const issues = [];
  const issue = code => {
    if (!issues.includes(code)) issues.push(code);
  };
  if (!Array.isArray(rows) || rows.length === 0) return { byId, issues };

  const presenceDir = join(root, 'presence');
  const dirCheck = verifyOptionalDir(root, presenceDir);
  if (dirCheck.state === 'unsafe') {
    issue('unsafe_path');
    for (const row of rows) {
      byId.set(row.nativeId, { state: 'unsafe', activity: 'unknown', pids: [], verified: false, issue: 'unsafe_path' });
    }
    return { byId, issues };
  }
  if (dirCheck.state === 'missing') {
    for (const row of rows) {
      byId.set(row.nativeId, { state: 'absent', activity: 'unknown', pids: [], verified: false, issue: null });
    }
    return { byId, issues };
  }

  const emptyLocks = [];
  for (const row of rows) {
    const id = row.nativeId;
    if (!AGY_UUID_RE.test(id)) {
      byId.set(id, { state: 'unverified', activity: 'unknown', pids: [], verified: false, issue: null });
      continue;
    }
    const lockPath = join(presenceDir, `${id}.lock`);
    const check = verifyOptionalFile(root, lockPath);
    if (check.state === 'missing') {
      byId.set(id, { state: 'absent', activity: 'unknown', pids: [], verified: false, issue: null });
      continue;
    }
    if (check.state === 'unsafe') {
      issue('unsafe_path');
      byId.set(id, { state: 'unsafe', activity: 'unknown', pids: [], verified: false, issue: 'unsafe_path' });
      continue;
    }
    let content;
    try {
      const read = readWholeFile(root, lockPath, MAX_LOCK_BYTES);
      content = read.bytes;
    } catch {
      issue('presence_unverified');
      byId.set(id, { state: 'corrupt', activity: 'unknown', pids: [], verified: false, issue: 'presence_unverified' });
      continue;
    }
    if (content.length === 0) {
      emptyLocks.push({ id, actualPath: check.binding.actual });
      continue;
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch {
      issue('presence_unverified');
      byId.set(id, { state: 'corrupt', activity: 'unknown', pids: [], verified: false, issue: 'presence_unverified' });
      continue;
    }
    const parsed = parsePresenceLockContent(text);
    if (!parsed) {
      issue('presence_unverified');
      byId.set(id, { state: 'corrupt', activity: 'unknown', pids: [], verified: false, issue: 'presence_unverified' });
      continue;
    }
    const alive = isPidAlive(parsed.pid);
    if (alive === 'alive') {
      byId.set(id, { state: 'active', activity: 'active', pids: [parsed.pid], verified: true, issue: null });
    } else if (alive === 'dead') {
      byId.set(id, { state: 'stale', activity: 'unknown', pids: [], verified: true, issue: null });
    } else {
      byId.set(id, { state: 'unverified', activity: 'unknown', pids: [], verified: false, issue: null });
    }
  }

  if (emptyLocks.length === 0) return { byId, issues };

  if (platform === 'darwin') {
    for (let offset = 0; offset < emptyLocks.length; offset += LSOF_BATCH_SIZE) {
      const batch = emptyLocks.slice(offset, offset + LSOF_BATCH_SIZE);
      let stdout = '';
      let probeOk = false;
      try {
        const res = await runCmd('lsof', ['-Fpn', '--', ...batch.map(x => x.actualPath)], {
          timeout: 3000,
          maxBuffer: 4 * 1024 * 1024,
          encoding: 'utf8',
        });
        stdout = String(res?.stdout ?? '');
        probeOk = true;
      } catch (err) {
        // lsof exits 1 when one or more requested files have no open holder,
        // while still printing open holders for the remaining files on stdout.
        if (err && typeof err.code === 'number' && err.code === 1 && !err.killed && !err.signal) {
          stdout = String(err.stdout ?? '');
          probeOk = true;
        }
      }
      const holders = probeOk ? parseLsofPresence(stdout, dirCheck.actual) : new Map();
      for (const item of batch) {
        const pids = holders.get(item.id) ?? [];
        if (pids.length > 0) {
          byId.set(item.id, { state: 'active', activity: 'active', pids, verified: true, issue: null });
        } else if (probeOk) {
          byId.set(item.id, { state: 'stale', activity: 'unknown', pids: [], verified: true, issue: null });
        } else {
          byId.set(item.id, { state: 'unverified', activity: 'unknown', pids: [], verified: false, issue: null });
        }
      }
    }
    return { byId, issues };
  }

  if (platform === 'linux') {
    const targetPathsById = new Map(emptyLocks.map(x => [x.id, x.actualPath]));
    const proc = readProc(targetPathsById);
    for (const item of emptyLocks) {
      const pids = proc.ok ? (proc.holders.get(item.id) ?? []) : [];
      if (pids.length > 0) {
        byId.set(item.id, { state: 'active', activity: 'active', pids, verified: true, issue: null });
      } else if (proc.ok) {
        byId.set(item.id, { state: 'stale', activity: 'unknown', pids: [], verified: true, issue: null });
      } else {
        byId.set(item.id, { state: 'unverified', activity: 'unknown', pids: [], verified: false, issue: null });
      }
    }
    return { byId, issues };
  }

  for (const item of emptyLocks) {
    byId.set(item.id, { state: 'unverified', activity: 'unknown', pids: [], verified: false, issue: null });
  }
  return { byId, issues };
}

// ---------------------------------------------------------------------------
// AGY discovery metadata (read-only, never reads step/transcript bodies)
// ---------------------------------------------------------------------------

function mergeCandidate(map, id, next) {
  const existing = map.get(id);
  if (!existing) {
    map.set(id, {
      workspaces: [...next.workspaces],
      title: next.title,
      updatedAt: next.updatedAt,
      stepCount: next.stepCount,
      fromIndex: next.fromIndex,
    });
    return;
  }
  const newer = next.updatedAt > existing.updatedAt;
  if (next.title && (newer || !existing.title)) existing.title = next.title;
  if (next.updatedAt > existing.updatedAt) existing.updatedAt = next.updatedAt;
  if (typeof next.stepCount === 'number' && (existing.stepCount === null || newer)) existing.stepCount = next.stepCount;
  if (next.workspaces.length > 0) {
    for (const ws of next.workspaces) {
      if (!existing.workspaces.includes(ws)) existing.workspaces.push(ws);
    }
  }
  existing.fromIndex = existing.fromIndex || next.fromIndex;
}

function cleanTitle(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= 200 ? trimmed : undefined;
}

function readSummariesDb(root, candidates, versions, issue) {
  const sumPath = join(root, 'conversation_summaries.db');
  const check = verifyOptionalFile(root, sumPath);
  if (check.state === 'missing') return false;
  if (check.state === 'unsafe') {
    issue('unsafe_path');
    return false;
  }
  try {
    const { result, stat, walStat } = withReadOnlySqlite(root, sumPath, MAX_SUMMARY_DB_BYTES, db => {
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(r => r.name));
      if (!cols.has('conversation_id') || !cols.has('workspace_uris')) throw new Error('schema');
      const selectCols = ['conversation_id', 'workspace_uris'];
      if (cols.has('title')) selectCols.push('title');
      if (cols.has('step_count')) selectCols.push('step_count');
      if (cols.has('last_modified_time')) selectCols.push('last_modified_time');
      return db.prepare(`SELECT ${selectCols.join(', ')} FROM conversation_summaries`).all();
    });
    versions.push(['summaries', stamp(stat), walStat ? stamp(walStat) : null]);
    for (const row of result) {
      const rawId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
      if (!AGY_UUID_RE.test(rawId)) {
        issue('ownership_unverified');
        continue;
      }
      let uris = [];
      if (typeof row.workspace_uris === 'string' && row.workspace_uris.trim()) {
        try {
          const parsed = JSON.parse(row.workspace_uris);
          if (Array.isArray(parsed)) uris = parsed;
        } catch {
          /* fail closed via empty workspaces */
        }
      }
      mergeCandidate(candidates, rawId.toLowerCase(), {
        workspaces: urisToPaths(uris),
        title: cleanTitle(row.title),
        updatedAt: parseAgyTime(row.last_modified_time) ?? 0,
        stepCount: typeof row.step_count === 'number' ? row.step_count : null,
        fromIndex: true,
      });
    }
    return true;
  } catch (err) {
    issue(err?.message === 'unsafe' ? 'unsafe_path' : 'metadata_unverified');
    return false;
  }
}

function readMetadataCache(root, candidates, versions, issue) {
  const cachePath = join(root, 'cache', 'conversation_metadata.json');
  const check = verifyOptionalFile(root, cachePath);
  if (check.state === 'missing') return false;
  if (check.state === 'unsafe') {
    issue('unsafe_path');
    return false;
  }
  try {
    const { bytes, stat } = readWholeFile(root, cachePath, MAX_METADATA_CACHE_BYTES);
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.conversations || typeof data.conversations !== 'object') {
      throw new Error('invalid');
    }
    versions.push(['cache', stamp(stat)]);
    for (const [rawId, entry] of Object.entries(data.conversations)) {
      if (!AGY_UUID_RE.test(rawId)) {
        issue('ownership_unverified');
        continue;
      }
      const summary = entry?.summary;
      if (!summary || typeof summary !== 'object') continue;
      mergeCandidate(candidates, rawId.toLowerCase(), {
        workspaces: urisToPaths(summary.WorkspaceURIs),
        title: cleanTitle(summary.Title),
        updatedAt: parseAgyTime(summary.UpdatedAt ?? entry?.last_modified_time) ?? 0,
        stepCount: typeof summary.NumSteps === 'number' ? summary.NumSteps : null,
        fromIndex: true,
      });
    }
    return true;
  } catch (err) {
    issue(err?.message === 'unsafe' ? 'unsafe_path' : 'metadata_unverified');
    return false;
  }
}

function scanDirectoryEntries(root, dirPath, issue) {
  const dirCheck = verifyOptionalDir(root, dirPath);
  if (dirCheck.state === 'missing') return { present: false, entries: [] };
  if (dirCheck.state === 'unsafe') {
    issue('unsafe_path');
    return { present: false, entries: [] };
  }
  const entries = [];
  let dir;
  try {
    dir = opendirSync(dirCheck.actual);
    let e;
    while ((e = dir.readSync())) {
      if (entries.length >= MAX_SCAN_ENTRIES) {
        issue('scan_limit');
        break;
      }
      entries.push(e);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') issue('metadata_unreadable');
    return { present: true, entries: [] };
  } finally {
    try {
      dir?.closeSync();
    } catch {
      /* ignore */
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { present: true, entries };
}

function readStandaloneDbWorkspaces(root, dbPath) {
  const { result } = withReadOnlySqlite(root, dbPath, MAX_CONVERSATION_DB_BYTES, db => {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob'")
      .get();
    if (!table) return [];
    const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    if (!row?.data) return [];
    return parseTrajectoryWorkspaces(row.data);
  });
  return result;
}

export function discoverAgyMetadata(root, project) {
  const rows = [];
  const issues = [];
  const versions = [];
  const issue = code => {
    if (!issues.includes(code)) issues.push(code);
  };

  const candidates = new Map();
  const hasSummaries = readSummariesDb(root, candidates, versions, issue);
  const hasCache = readMetadataCache(root, candidates, versions, issue);
  const hasIndex = hasSummaries || hasCache;

  const dbById = new Map();
  const pbIds = new Set();
  const convDir = join(root, 'conversations');
  const convScan = scanDirectoryEntries(root, convDir, issue);
  for (const entry of convScan.entries) {
    if (entry.isSymbolicLink()) {
      issue('unsafe_path');
      continue;
    }
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (lower.endsWith('.db')) {
      const stem = lower.slice(0, -3);
      if (!AGY_UUID_RE.test(stem)) continue;
      if (dbById.has(stem)) {
        issue('duplicate_identity');
        continue;
      }
      const dbPath = join(convDir, entry.name);
      dbById.set(stem, dbPath);
      if (!candidates.has(stem)) {
        try {
          const workspaces = readStandaloneDbWorkspaces(root, dbPath);
          const st = lstatSync(dbPath);
          mergeCandidate(candidates, stem, {
            workspaces,
            title: undefined,
            updatedAt: st.mtimeMs,
            stepCount: null,
            fromIndex: false,
          });
        } catch (err) {
          issue(err?.message === 'unsafe' ? 'unsafe_path' : 'metadata_unverified');
        }
      }
    } else if (lower.endsWith('.pb')) {
      const stem = lower.slice(0, -3);
      if (AGY_UUID_RE.test(stem)) pbIds.add(stem);
    }
  }

  const transcriptById = new Map();
  const brainDir = join(root, 'brain');
  const brainScan = scanDirectoryEntries(root, brainDir, issue);
  for (const entry of brainScan.entries) {
    if (entry.isSymbolicLink()) {
      issue('unsafe_path');
      continue;
    }
    if (!entry.isDirectory()) continue;
    const stem = entry.name.toLowerCase();
    if (!AGY_UUID_RE.test(stem)) continue;
    const transcriptPath = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    const check = verifyOptionalFile(root, transcriptPath);
    if (check.state === 'unsafe') {
      issue('unsafe_path');
      continue;
    }
    if (check.state === 'ok') {
      if (transcriptById.has(stem)) {
        issue('duplicate_identity');
        continue;
      }
      transcriptById.set(stem, check.binding);
      if (!candidates.has(stem)) {
        // Transcript alone has no workspace/project field: fail closed.
        issue(hasIndex ? 'ownership_unverified' : 'metadata_unavailable');
      }
    }
  }

  // Encrypted .pb files without readable .db or transcript cannot be verified or read.
  for (const pbId of pbIds) {
    if (!dbById.has(pbId) && !transcriptById.has(pbId)) {
      issue('encrypted_history_unreadable');
    }
  }

  for (const [id, meta] of candidates) {
    let matchedProject = false;
    let anyResolved = false;
    for (const wsPath of meta.workspaces) {
      let canonical;
      try {
        canonical = realpathSync(wsPath);
      } catch {
        continue;
      }
      anyResolved = true;
      if (canonical === project) matchedProject = true;
    }
    if (!matchedProject) {
      if (!anyResolved) issue('ownership_unverified');
      continue;
    }

    const dbPathCandidate = dbById.get(id) ?? join(convDir, `${id}.db`);
    const dbCheck = verifyOptionalFile(root, dbPathCandidate);
    const transcriptPathCandidate = transcriptById.get(id)?.actual ?? join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    const trCheck = verifyOptionalFile(root, transcriptPathCandidate);

    if (dbCheck.state === 'unsafe' || trCheck.state === 'unsafe') {
      issue('unsafe_path');
      continue;
    }

    let dbBinding = null;
    let walBinding = null;
    if (dbCheck.state === 'ok') {
      const walCheck = verifyOptionalFile(root, `${dbCheck.binding.actual}-wal`);
      const shmCheck = verifyOptionalFile(root, `${dbCheck.binding.actual}-shm`);
      if (walCheck.state === 'unsafe' || shmCheck.state === 'unsafe') {
        issue('unsafe_path');
        continue;
      }
      let magicOk = false;
      try {
        const checked = checkSqliteMagic(root, dbCheck.binding.actual, MAX_CONVERSATION_DB_BYTES);
        magicOk = checked.ok;
        dbBinding = checked.binding;
      } catch (err) {
        issue(err?.message === 'unsafe' ? 'unsafe_path' : 'metadata_unverified');
        continue;
      }
      if (!magicOk) {
        issue('metadata_unverified');
        if (trCheck.state !== 'ok') continue;
      }
      if (walCheck.state === 'ok') walBinding = walCheck.binding;
    }

    const trBinding = trCheck.state === 'ok' ? trCheck.binding : null;
    if (!dbBinding && !trBinding) {
      if (pbIds.has(id)) {
        issue('encrypted_history_unreadable');
      } else if (meta.stepCount && meta.stepCount > 0) {
        issue('metadata_unverified');
      }
      continue;
    }

    // Check presence lock path for symlink escape even during metadata scan.
    const lockPath = join(root, 'presence', `${id}.lock`);
    const lockCheck = verifyOptionalFile(root, lockPath);
    if (lockCheck.state === 'unsafe') issue('unsafe_path');

    const fileVersion = hash([
      'agy-v1',
      dbBinding ? stamp(dbBinding.stat) : null,
      walBinding ? stamp(walBinding.stat) : null,
      trBinding ? stamp(trBinding.stat) : null,
    ]);
    const updatedAt = Math.max(
      meta.updatedAt || 0,
      dbBinding?.stat.mtimeMs ?? 0,
      walBinding?.stat.mtimeMs ?? 0,
      trBinding?.stat.mtimeMs ?? 0
    );
    versions.push([id, fileVersion]);
    rows.push({
      nativeId: id,
      backend: 'agy',
      path: dbBinding?.actual ?? trBinding.actual,
      dbPath: dbBinding?.actual ?? null,
      transcriptPath: trBinding?.actual ?? null,
      lockPath,
      root,
      title: meta.title,
      updatedAt,
      fileVersion,
    });
  }

  const seen = new Set();
  const unique = [];
  for (const row of rows) {
    if (seen.has(row.nativeId)) {
      issue('duplicate_identity');
      continue;
    }
    seen.add(row.nativeId);
    unique.push(row);
  }
  unique.sort((a, b) => b.updatedAt - a.updatedAt || a.nativeId.localeCompare(b.nativeId));
  return { rows: unique, issues, version: hash([versions.sort(), issues]) };
}

// ---------------------------------------------------------------------------
// History reading, transcript merge/dedup & Darwin page/fragment projection
// ---------------------------------------------------------------------------

/**
 * Merge DB-decoded steps and transcript.jsonl steps, deduplicating by integer
 * `step_index` (transcript wins on matching `step_index`, DB backfills missing
 * earlier/unlogged steps) and ordering ascending by `step_index`.
 */
export function mergeAgySteps(dbSteps = [], transcriptSteps = []) {
  const byIndex = new Map();
  const unindexed = [];
  for (const step of dbSteps) {
    if (!step || typeof step !== 'object') continue;
    if (Number.isSafeInteger(step.step_index)) byIndex.set(step.step_index, step);
    else unindexed.push(step);
  }
  for (const step of transcriptSteps) {
    if (!step || typeof step !== 'object') continue;
    if (Number.isSafeInteger(step.step_index)) byIndex.set(step.step_index, step);
    else unindexed.push(step);
  }
  const ordered = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s);
  return [...ordered, ...unindexed];
}

function formatPlannerText(step) {
  const sections = [];
  if (typeof step.thinking === 'string' && step.thinking) {
    sections.push(`[thinking]\n${step.thinking}`);
  }
  if (typeof step.content === 'string' && step.content) {
    sections.push(step.content);
  }
  if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
    const calls = step.tool_calls
      .filter(c => c && typeof c.name === 'string' && c.name)
      .map(c => `${c.name}(${JSON.stringify(c.args ?? {})})`);
    if (calls.length > 0) sections.push(`[tool_calls]\n${calls.join('\n')}`);
  }
  return sections.join('\n\n');
}

function projectAgyMessage(row, position) {
  const type = typeof row.type === 'string' ? row.type : 'unknown';
  const sourceRef = `byte:${position}`;
  if (type === 'USER_INPUT') {
    return { role: 'user', type, text: typeof row.content === 'string' ? row.content : JSON.stringify(row.content ?? ''), sourceRef };
  }
  if (type === 'PLANNER_RESPONSE') {
    const text = formatPlannerText(row);
    const singleCall = Array.isArray(row.tool_calls) && row.tool_calls.length === 1 ? row.tool_calls[0] : null;
    return {
      role: 'assistant',
      type,
      text,
      sourceRef,
      ...(singleCall?.name ? { toolName: singleCall.name } : {}),
      ...(singleCall?.id ? { toolCallId: singleCall.id } : {}),
    };
  }
  if (type === 'GENERIC') {
    return { role: 'tool', type, text: typeof row.content === 'string' ? row.content : JSON.stringify(row.content ?? ''), sourceRef };
  }
  if (type === 'ERROR_MESSAGE') {
    return { role: 'system', type, text: typeof row.error === 'string' ? row.error : typeof row.content === 'string' ? row.content : JSON.stringify(row), sourceRef };
  }
  const role =
    row.source === 'USER_EXPLICIT' ? 'user' :
    row.source === 'MODEL' ? 'assistant' :
    row.source === 'SYSTEM' ? 'system' : 'event';
  const content = row.content ?? row.error ?? row.message ?? row;
  return { role, type, text: typeof content === 'string' ? content : JSON.stringify(content), sourceRef };
}

function resolveRecordSources(record) {
  const root = record?.root;
  requireValue(typeof root === 'string' && root, 'history_changed', '原历史根目录无效。');
  const dbPath = record.dbPath !== undefined
    ? record.dbPath
    : (typeof record.path === 'string' && record.path.endsWith('.db') ? record.path : null);
  const transcriptPath = record.transcriptPath !== undefined
    ? record.transcriptPath
    : (typeof record.path === 'string' && record.path.endsWith('.jsonl') ? record.path : null);
  requireValue(Boolean(dbPath || transcriptPath), 'history_changed', '原历史来源缺失。');
  return { root, dbPath, transcriptPath };
}

/**
 * Load and validate a single immutable snapshot of an AGY conversation's merged
 * steps (DB + transcript.jsonl) under strict read-only, O_NOFOLLOW, and TOCTOU
 * invariants.
 */
function loadAgyCorpus(record) {
  const { root, dbPath, transcriptPath } = resolveRecordSources(record);

  let dbOpened = null;
  let walCheck = { state: 'missing' };
  let trOpened = null;

  try {
    // If one source was absent at discovery time, verify it has not appeared since.
    if (!dbPath && AGY_UUID_RE.test(record.nativeId ?? '')) {
      const probeDb = verifyOptionalFile(root, join(root, 'conversations', `${record.nativeId}.db`));
      if (probeDb.state !== 'missing') throw new Error('changed');
    }
    if (!transcriptPath && AGY_UUID_RE.test(record.nativeId ?? '')) {
      const probeTr = verifyOptionalFile(root, join(root, 'brain', record.nativeId, '.system_generated', 'logs', 'transcript.jsonl'));
      if (probeTr.state !== 'missing') throw new Error('changed');
    }

    if (dbPath) {
      dbOpened = openReadOnlyFile(root, dbPath, MAX_CONVERSATION_DB_BYTES);
      walCheck = verifyOptionalFile(root, `${dbPath}-wal`);
      const shmCheck = verifyOptionalFile(root, `${dbPath}-shm`);
      if (walCheck.state === 'unsafe' || shmCheck.state === 'unsafe') throw new Error('unsafe');
      if (walCheck.state === 'ok' && walCheck.binding.stat.size > MAX_CONVERSATION_DB_BYTES) throw new Error('large');
    }
    if (transcriptPath) {
      trOpened = openReadOnlyFile(root, transcriptPath, MAX_TRANSCRIPT_BYTES);
    }

    const version = hash([
      'agy-v1',
      dbOpened ? stamp(dbOpened.before) : null,
      walCheck.state === 'ok' ? stamp(walCheck.binding.stat) : null,
      trOpened ? stamp(trOpened.before) : null,
    ]);
    if (record.fileVersion && version !== record.fileVersion) {
      throw new WorkbenchError('history_changed', '历史正文已变化，请重新选择。');
    }

    const dbSteps = [];
    const transcriptSteps = [];
    let invalid = false;
    let invalidEncoding = false;
    let truncated = false;

    if (dbOpened) {
      if (!hasSqliteMagic(dbOpened.fd, dbOpened.before.size)) {
        invalid = true;
      } else {
        let db = null;
        try {
          db = openSqliteReadOnly(dbOpened.binding.actual, walCheck.state === 'ok');
          const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
          if (!table) {
            invalid = true;
          } else {
            const rows = db
              .prepare('SELECT idx, step_type AS type, step_payload AS payload FROM steps ORDER BY idx LIMIT ?')
              .all(MAX_MERGED_STEPS + 1);
            if (rows.length > MAX_MERGED_STEPS) {
              truncated = true;
              rows.length = MAX_MERGED_STEPS;
            }
            for (const r of rows) {
              const stepType = Number(r.type);
              const idx = Number(r.idx);
              const buf = toBuffer(r.payload);
              if (!buf) {
                if (CHAT_STEP_TYPES.has(stepType)) invalid = true;
                continue;
              }
              if (buf.length > MAX_STEP_PAYLOAD_BYTES) {
                invalid = true;
                continue;
              }
              const fields = pbFields(buf);
              if (!fields) {
                if (CHAT_STEP_TYPES.has(stepType)) invalid = true;
                continue;
              }
              const step = stepFromFields(idx, stepType, fields);
              if (step) dbSteps.push(step);
            }
          }
        } catch {
          invalid = true;
        } finally {
          try {
            db?.close();
          } catch {
            /* ignore close failure */
          }
        }
      }
    }

    if (trOpened) {
      const size = trOpened.before.size;
      const bytes = Buffer.alloc(size);
      const n = size ? readSync(trOpened.fd, bytes, 0, size, 0) : 0;
      if (n !== size) throw new WorkbenchError('history_changed', '历史正文读取期间变化。');
      let decoded;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        invalidEncoding = true;
      }
      if (decoded !== undefined) {
        for (const line of decoded.split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              invalid = true;
              continue;
            }
            transcriptSteps.push(parsed);
          } catch {
            invalid = true;
          }
        }
      }
    }

    // Re-verify all opened files and sidecars did not change during read.
    if (dbOpened) {
      assertBindingUnchanged(root, dbPath, dbOpened.binding);
      if (!sameStamp(dbOpened.before, fstatSync(dbOpened.fd))) throw new Error('changed');
      if (walCheck.state === 'ok') {
        assertBindingUnchanged(root, `${dbPath}-wal`, walCheck.binding);
      } else if (verifyOptionalFile(root, `${dbPath}-wal`).state !== 'missing') {
        throw new Error('changed');
      }
    }
    if (trOpened) {
      assertBindingUnchanged(root, transcriptPath, trOpened.binding);
      if (!sameStamp(trOpened.before, fstatSync(trOpened.fd))) throw new Error('changed');
    }

    const merged = mergeAgySteps(dbSteps, transcriptSteps);
    const chunks = [];
    let totalBytes = 0;
    for (const step of merged) {
      const lineBuf = Buffer.from(JSON.stringify(step) + '\n', 'utf8');
      if (totalBytes + lineBuf.length > MAX_MERGED_BYTES) {
        truncated = true;
        break;
      }
      chunks.push(lineBuf);
      totalBytes += lineBuf.length;
    }
    return {
      version,
      corpus: Buffer.concat(chunks, totalBytes),
      invalid,
      invalidEncoding,
      truncated,
    };
  } catch (err) {
    if (err instanceof WorkbenchError) throw err;
    throw new WorkbenchError('history_changed', '原历史文件身份或内容已变化。');
  } finally {
    if (dbOpened) closeSync(dbOpened.fd);
    if (trOpened) closeSync(trOpened.fd);
  }
}

export function readAgyHistoryPage(record, { offset = 0, end, maxBytes = 256 * 1024 } = {}) {
  const { version, corpus, invalid, invalidEncoding, truncated } = loadAgyCorpus(record);
  const totalBytes = corpus.length;
  end ??= totalBytes;
  requireValue(
    Number.isSafeInteger(offset) && Number.isSafeInteger(end) && offset >= 0 && end >= offset && end <= totalBytes,
    'invalid_request',
    '正文范围无效。',
    400
  );

  if (invalidEncoding) {
    return {
      bodyVersion: version,
      messages: [],
      coverage: { state: 'partial', reason: 'invalid_encoding', start: offset, end: offset, totalBytes },
      nextOffset: null,
    };
  }

  const length = Math.min(end - offset, maxBytes);
  const slice = corpus.subarray(offset, offset + length);
  let consumed = length;
  if (offset + length < end) {
    const newline = slice.lastIndexOf(10);
    if (newline < 0) {
      return {
        bodyVersion: version,
        messages: [],
        coverage: { state: 'partial', reason: 'record_too_large', start: offset, end: offset, totalBytes },
        nextOffset: null,
      };
    }
    consumed = newline + 1;
  }

  const messages = [];
  let position = offset;
  let outputBytes = 2;
  let parseInvalid = invalid;
  const decoded = slice.subarray(0, consumed).toString('utf8');
  for (const line of decoded.split('\n')) {
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (line.trim()) {
      try {
        const row = JSON.parse(line);
        const message = projectAgyMessage(row, position);
        const msgBytes = Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
        if (outputBytes + msgBytes > MAX_OUTPUT_BYTES) {
          consumed = position - offset;
          break;
        }
        messages.push(message);
        outputBytes += msgBytes;
      } catch {
        parseInvalid = true;
      }
    }
    position += size;
  }

  const recordTooLarge = !consumed && length > 0;
  const paged = offset + consumed < totalBytes;
  const partial = recordTooLarge || parseInvalid || truncated || paged;
  const reason = recordTooLarge
    ? 'record_too_large'
    : parseInvalid
      ? 'invalid_record'
      : truncated
        ? 'truncated'
        : paged
          ? 'paged'
          : null;

  return {
    bodyVersion: version,
    messages,
    coverage: { state: partial ? 'partial' : 'complete', reason, start: offset, end: offset + consumed, totalBytes },
    nextOffset: consumed && offset + consumed < end ? offset + consumed : null,
  };
}

export function readAgyHistoryFragment(record, { start, end }) {
  requireValue(
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start && end - start <= MAX_FRAGMENT_BYTES,
    'invalid_request',
    '片段须为不超过32KiB的准确字节范围。',
    400
  );
  const { version, corpus } = loadAgyCorpus(record);
  requireValue(end <= corpus.length, 'history_changed', '正文版本或范围已变化。');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(corpus.subarray(start, end));
  } catch {
    throw new WorkbenchError('invalid_request', '片段边界须位于完整UTF-8字符之间。', 400);
  }
  return {
    bodyVersion: version,
    messages: [{ role: 'unknown', type: 'selected_fragment', text, sourceRef: `byte:${start}-${end}` }],
    coverage: { state: 'partial', reason: 'selected_fragment', start, end, totalBytes: corpus.length },
    nextCursor: null,
  };
}
