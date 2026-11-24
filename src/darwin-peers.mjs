import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const projectName = /^[\w-]{1,128}$/;
const states = new Set(['queued','claimed','received','replied','refused','uncertain']);
const maxOutstanding = 40;
const maxRecords = 500;
const maxJournalBytes = 256 * 1024;
const unsupported = () => new Error('未找到同一项目的已登记 Darwin 主会话。');
const unavailable = () => new Error('同侪操作状态不相符；不会重新投递。');
const stamp = s => [s.dev, s.ino].join(':');
const digest = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();

function id(value) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new Error('同侪会话或请求 ID 无效。');
  return value;
}

export function assertPeerText(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 4096 ||
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value)) {
    throw new Error('同侪消息必须是 4 KiB 以内的普通文本。');
  }
  return value;
}

function ownedPrivate(path, directory, create = false) {
  if (create) try { fs.mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(path);
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid() || stat.mode & 0o077) throw unavailable();
  return path;
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../');
}

function nativeBinding(stateDir, sessionId, project, rootIdentity) {
  try {
    const base = ownedPrivate(join(stateDir, 'agent-chat-v1'), true);
    const folder = ownedPrivate(join(base, sessionId), true);
    const file = ownedPrivate(join(folder, 'session.json'), false);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077 ||
          stat.size > maxJournalBytes) throw unsupported();
      const bytes = Buffer.alloc(stat.size + 1);
      const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (n !== stat.size) throw unsupported();
      const record = JSON.parse(bytes.subarray(0, n).toString('utf8'));
      if (![1,2].includes(record.version) || record.id !== sessionId || record.project !== project ||
          record.rootIdentity !== rootIdentity || !Array.isArray(record.turns)) throw unsupported();
      return record;
    } finally { fs.closeSync(fd); }
  } catch { throw unsupported(); }
}

const schema = `
CREATE TABLE IF NOT EXISTS session (
 id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS message (
 id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES session(id), receiver TEXT NOT NULL REFERENCES session(id),
 body TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('queued','claimed','received','replied','refused','uncertain')),
 claim_hash TEXT, checkpoint TEXT, reply TEXT, at TEXT NOT NULL, changed TEXT NOT NULL,
 CHECK(sender<>receiver), UNIQUE(receiver,checkpoint)
) STRICT;
CREATE INDEX IF NOT EXISTS recipient_queue ON message(receiver, phase, at, id);
CREATE INDEX IF NOT EXISTS sender_history ON message(sender, changed, id);
PRAGMA user_version=1;`;

function view(row, includeBody = false) {
  if (!row || !states.has(row.phase)) throw unavailable();
  const delivery = row.checkpoint ? 'received' : row.phase === 'claimed' || row.phase === 'uncertain' ? 'unconfirmed' : 'not_received';
  return {
    requestId: row.id, from: row.sender, to: row.receiver, phase: row.phase, delivery,
    at: row.at, changedAt: row.changed, ...(row.checkpoint ? { checkpointId: row.checkpoint } : {}),
    ...(row.reply !== null ? { response: row.reply, responseAuthority: 'peer-data-only' } : {}),
    ...(includeBody ? { body: row.body, bodyAuthority: 'peer-data-only' } : {}),
  };
}

// Journal only this marker, never persist the bearer claim token in a chat
// checkpoint. The expected body digest binds the user-accepted input bytes.
export function peerReceiptMarker(claim, checkpointId) {
  if (claim?.phase !== 'claimed' || claim.bodyAuthority !== 'peer-data-only') throw unavailable();
  return {
    requestId: id(claim.requestId), from: id(claim.from), to: id(claim.to),
    checkpointId: id(checkpointId), bodyDigest: digest(assertPeerText(claim.body)),
  };
}

function verifyMarker(record, request, checkpointId) {
  const matches = Array.isArray(record.peerReceipts) ? record.peerReceipts.filter(marker =>
    marker?.requestId === request.id && marker?.to === request.receiver) : [];
  const same = matches.length === 1 && matches[0]?.from === request.sender &&
    matches[0]?.checkpointId === checkpointId && matches[0]?.bodyDigest === digest(request.body);
  if (!same) throw new Error('未核实接收方保存的准确回执；不会启动或重放。');
}

/** Trusted main-chat entrypoint. Model input must never select this binding.
 * Fresh reads reconcile exact request IDs; claiming is never implicit in inspect.
 * The receiver must durably commit the exact input in its own journal before
 * markReceived, and must not run the model on a claimed/unknown request after restart.
 */
export function openPeerMailbox({ stateDir, projectRoot, project, sessionId }) {
  id(sessionId);
  if (typeof project !== 'string' || !projectName.test(project)) throw unsupported();
  const state = fs.realpathSync(stateDir), root = fs.realpathSync(projectRoot);
  const stateStat = fs.statSync(state, { bigint: true }), rootStat = fs.statSync(root, { bigint: true });
  if (!stateStat.isDirectory() || stateStat.uid !== BigInt(process.getuid()) || !rootStat.isDirectory() || within(root, state))
    throw unsupported();
  const rootIdentity = stamp(rootStat);
  function assertProject() {
    if (fs.realpathSync(root) !== root || stamp(fs.lstatSync(root, { bigint: true })) !== rootIdentity) throw unsupported();
    if (fs.realpathSync(state) !== state || stamp(fs.lstatSync(state, { bigint: true })) !== stamp(stateStat)) throw unsupported();
  }
  const key = digest(JSON.stringify([process.getuid(), project, root, rootIdentity]));
  const base = join(state, 'agent-peers-v1');
  const folder = join(base, key);
  const path = join(folder, 'mailbox.sqlite');
  const enabled = (db, member) => db.prepare('SELECT enabled FROM session WHERE id=?').get(member)?.enabled === 1;
  const row = (db, requestId) => db.prepare('SELECT * FROM message WHERE id=?').get(requestId);
  const own = (db, requestId) => {
    const found = row(db, id(requestId));
    if (!found || !(found.sender === sessionId || found.receiver === sessionId)) throw unsupported();
    return found;
  };
  function access(write, action, empty) {
    assertProject();
    nativeBinding(state, sessionId, project, rootIdentity);
    if (!write && !fs.existsSync(path)) return empty;
    ownedPrivate(base, true, write);
    ownedPrivate(folder, true, write);
    if (write) {
      try {
        const fd = fs.openSync(path, 'wx', 0o600);
        fs.closeSync(fd);
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    ownedPrivate(path, false);
    const db = new DatabaseSync(path, { readOnly: !write });
    let transaction = false;
    try {
      db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
      if (write) { db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE'); transaction = true; }
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (write && version === 0) db.exec(schema);
      else if (version === 0) return empty;
      else if (version !== 1) throw unavailable();
      assertProject();
      const actor = nativeBinding(state, sessionId, project, rootIdentity);
      const result = action(db, actor);
      if (transaction) { db.exec('COMMIT'); transaction = false; }
      return result;
    } finally {
      if (transaction) try { db.exec('ROLLBACK'); } catch { /* no partial operation */ }
      db.close();
    }
  }
  return {
    setEnabled(value) {
      if (typeof value !== 'boolean') throw unavailable();
      return access(true, db => {
        db.prepare('INSERT INTO session VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, at=excluded.at')
          .run(sessionId, value ? 1 : 0, now());
        return { sessionId, enabled: value };
      });
    },
    isEnabled() { return access(false, db => enabled(db, sessionId), false); },
    peers() {
      return access(false, db => {
        if (!enabled(db, sessionId)) return [];
        return db.prepare('SELECT id FROM session WHERE enabled=1 AND id<>? ORDER BY id LIMIT 100').all(sessionId)
          .filter(row => { try { nativeBinding(state, row.id, project, rootIdentity); return true; } catch { return false; } })
          .map(row => ({ sessionId: row.id, available: 'registered' }));
      }, []);
    },
    send({ requestId, to, body }) {
      id(requestId); id(to); assertPeerText(body);
      if (to === sessionId) throw unsupported();
      return access(true, db => {
        const previous = row(db, requestId);
        if (previous) {
          if (previous.sender !== sessionId || previous.receiver !== to || previous.body !== body) throw unavailable();
          return view(previous);
        }
        if (!enabled(db, sessionId) || !enabled(db, to)) throw unsupported();
        nativeBinding(state, to, project, rootIdentity);
        const count = db.prepare(`SELECT count(*) n FROM message WHERE receiver=? AND phase IN ('queued','claimed','received','uncertain')`).get(to).n;
        if (count >= maxOutstanding || db.prepare('SELECT count(*) n FROM message').get().n >= maxRecords) throw unavailable();
        const t = now();
        db.prepare("INSERT INTO message(id,sender,receiver,body,phase,at,changed) VALUES (?,?,?,?,'queued',?,?)")
          .run(requestId, sessionId, to, body, t, t);
        return view(row(db, requestId));
      });
    },
    inspect(requestId) {
      id(requestId);
      const result = access(false, db => view(own(db, requestId)), null);
      if (!result) throw unsupported();
      return result;
    },
    pending() {
      return access(false, db => {
        if (!enabled(db, sessionId)) return [];
        return db.prepare("SELECT * FROM message WHERE receiver=? AND phase='queued' ORDER BY at,id LIMIT ?")
          .all(sessionId, maxOutstanding).map(r => view(r));
      }, []);
    },
    // Explicit owner redisplay after confirmed delivery; never a claim,
    // transcript injection, or model run.
    readReceived(requestId) {
      const found=access(false, (db, actor) => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId || !selected.checkpoint) throw unavailable();
        verifyMarker(actor, selected, selected.checkpoint);
        return view(selected,true);
      }, null);
      if (!found) throw unavailable();
      return found;
    },
    // Reply import is for the original request's sender only. A refusal reason
    // or a not-yet-replied receipt is never treated as the peer's reply.
    readReply(requestId) {
      const found=access(false, db => {
        const selected=own(db,requestId);
        if(selected.sender!==sessionId||!enabled(db,sessionId)||selected.phase!=='replied'||!selected.checkpoint)
          throw unavailable();
        const receiver=nativeBinding(state,selected.receiver,project,rootIdentity);
        verifyMarker(receiver,selected,selected.checkpoint);
        return {requestId:id(selected.id),from:id(selected.receiver),checkpointId:id(selected.checkpoint),body:assertPeerText(selected.reply)};
      },null);
      if(!found)throw unavailable();
      return found;
    },
    claim(requestId) {
      id(requestId);
      return access(true, db => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId || !enabled(db, sessionId)) throw unsupported();
        if (selected.phase !== 'queued') return null;
        const claimToken = randomUUID();
        db.prepare("UPDATE message SET phase='claimed',claim_hash=?,changed=? WHERE id=?")
          .run(digest(claimToken), now(), requestId);
        return { ...view(row(db, requestId), true), claimToken };
      });
    },
    markReceived({ requestId, claimToken, checkpointId }) {
      id(claimToken); id(checkpointId);
      return access(true, (db, actor) => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId || selected.claim_hash !== digest(claimToken)) throw unavailable();
        if (selected.checkpoint === checkpointId && ['received','replied','refused'].includes(selected.phase)) return view(selected);
        if (!enabled(db, sessionId) || selected.phase !== 'claimed') throw unavailable();
        verifyMarker(actor, selected, checkpointId);
        db.prepare("UPDATE message SET phase='received',checkpoint=?,changed=? WHERE id=?").run(checkpointId, now(), requestId);
        return view(row(db, requestId));
      });
    },
    reply({ requestId, claimToken, checkpointId, body }) {
      id(claimToken); id(checkpointId); assertPeerText(body);
      return access(true, db => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId || selected.claim_hash !== digest(claimToken) || selected.checkpoint !== checkpointId)
          throw unavailable();
        if (selected.phase === 'replied' && selected.reply === body) return view(selected);
        if (selected.phase !== 'received' || !enabled(db, sessionId)) throw unavailable();
        db.prepare("UPDATE message SET phase='replied',reply=?,changed=? WHERE id=?").run(body, now(), requestId);
        return view(row(db, requestId));
      });
    },
    refuse({ requestId, claimToken, reason }) {
      if (claimToken !== undefined) id(claimToken);
      assertPeerText(reason);
      return access(true, db => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId || (selected.claim_hash === null ? claimToken !== undefined : !claimToken ||
            selected.claim_hash !== digest(claimToken))) throw unavailable();
        if (selected.phase === 'refused' && selected.reply === reason) return view(selected);
        if (!['queued','claimed','received'].includes(selected.phase)) throw unavailable();
        db.prepare("UPDATE message SET phase='refused',reply=?,changed=? WHERE id=?").run(reason, now(), requestId);
        return view(row(db, requestId));
      });
    },
    // CLI owner replies in a later process. Authority comes from the verified
    // native receiver binding plus its exact durable checkpoint, not a bearer
    // token, peer message, alias, or model result.
    respondAsOwner({ requestId, body, refuse = false, expectedSender, expectedCheckpoint }) {
      assertPeerText(body);
      if (typeof refuse !== 'boolean') throw unavailable();
      return access(true, (db, actor) => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId ||
            expectedSender !== undefined && id(expectedSender) !== selected.sender ||
            expectedCheckpoint !== undefined && id(expectedCheckpoint) !== selected.checkpoint) throw unavailable();
        const phase = refuse ? 'refused' : 'replied';
        if (selected.checkpoint) verifyMarker(actor, selected, selected.checkpoint);
        if (selected.phase === phase && selected.reply === body) return view(selected);
        if (!(selected.phase === 'received' && selected.checkpoint && enabled(db, sessionId)) &&
            !(refuse && selected.phase === 'queued')) throw unavailable();
        db.prepare('UPDATE message SET phase=?,reply=?,changed=? WHERE id=?').run(phase, body, now(), requestId);
        return view(row(db, requestId));
      });
    },
    markUncertain({ requestId, claimToken }) {
      id(claimToken);
      return access(true, db => {
        const selected = own(db, requestId);
        if (selected.receiver !== sessionId || selected.claim_hash !== digest(claimToken)) throw unavailable();
        if (selected.phase === 'uncertain') return view(selected);
        if (!['claimed','received'].includes(selected.phase)) throw unavailable();
        db.prepare("UPDATE message SET phase='uncertain',changed=? WHERE id=?").run(now(), requestId);
        return view(row(db, requestId));
      });
    },
  };
}
