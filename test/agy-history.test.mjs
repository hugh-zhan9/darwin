import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  agyHistoryStep,
  discoverAgyMetadata,
  inspectAgyPresenceLocks,
  mergeAgySteps,
  parseAgyTime,
  parseLsofPresence,
  parsePresenceLockContent,
  parseTrajectoryWorkspaces,
  pbFields,
  presenceConversation,
} from '../src/agents/agy-history.mjs';
import { AgentDiscovery } from '../src/agents/discovery.mjs';
import { historyMetadata } from '../src/agents/history-metadata.mjs';
import { readHistoryFragment, readHistoryPage } from '../src/agents/history-reader.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

// ---------------------------------------------------------------------------
// Minimal protobuf wire encoder for constructing realistic test payloads
// ---------------------------------------------------------------------------

function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function pbTag(field, wire) {
  return encodeVarint((BigInt(field) << 3n) | BigInt(wire));
}

function pbVarint(field, value) {
  return Buffer.concat([pbTag(field, 0), encodeVarint(value)]);
}

function pbBytes(field, payload) {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  return Buffer.concat([pbTag(field, 2), encodeVarint(buf.length), buf]);
}

function pbTimestamp(secs) {
  return pbBytes(5, pbBytes(1, pbVarint(1, secs)));
}

function encodeUserInputStep(text, secs = 1797213895, { useItems = false } = {}) {
  const inner = useItems
    ? (Array.isArray(text) ? Buffer.concat(text.map(chunk => pbBytes(3, pbBytes(1, chunk)))) : pbBytes(3, pbBytes(1, text)))
    : pbBytes(2, text);
  return Buffer.concat([pbTimestamp(secs), pbBytes(19, inner)]);
}

function encodePlannerStep({ content, modifiedContent, thinking, toolCalls = [], secs = 1797213897 } = {}) {
  const parts = [];
  if (content) parts.push(pbBytes(1, content));
  if (thinking) parts.push(pbBytes(3, thinking));
  if (modifiedContent) parts.push(pbBytes(8, modifiedContent));
  for (const call of toolCalls) {
    const callParts = [];
    if (call.id) callParts.push(pbBytes(1, call.id));
    if (call.name) callParts.push(pbBytes(2, call.name));
    if (call.args !== undefined) {
      callParts.push(pbBytes(3, typeof call.args === 'string' ? call.args : JSON.stringify(call.args)));
    }
    parts.push(pbBytes(7, Buffer.concat(callParts)));
  }
  return Buffer.concat([pbTimestamp(secs), pbBytes(20, Buffer.concat(parts))]);
}

function encodeGenericStep(content, secs = 1797213914) {
  return Buffer.concat([pbTimestamp(secs), pbBytes(140, pbBytes(2, pbBytes(1, content)))]);
}

function encodeErrorStep(errorText, secs = 1797213920) {
  return Buffer.concat([pbTimestamp(secs), pbBytes(24, pbBytes(3, pbBytes(1, errorText)))]);
}

function encodeTrajectoryMetadata(workspaceUris, { useField7 = true, useField1 = false } = {}) {
  const parts = [];
  if (useField7) {
    for (const uri of workspaceUris) parts.push(pbBytes(7, uri));
  }
  if (useField1) {
    for (const uri of workspaceUris) parts.push(pbBytes(1, pbBytes(1, uri)));
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeTempFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/darwin-agy-history-'));
  const project = join(root, 'project');
  const otherProject = join(root, 'other-project');
  const profile = join(root, 'profile');
  fs.mkdirSync(project);
  fs.mkdirSync(otherProject);
  fs.mkdirSync(profile);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, project, otherProject, profile };
}

function writeSummariesDb(profile, rows) {
  const dbPath = join(profile, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL
    )
  `);
  const insert = db.prepare(
    'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const row of rows) {
    insert.run(
      row.id,
      row.title ?? '',
      row.preview ?? '',
      row.stepCount ?? 1,
      row.updatedAt ?? '2026-12-22 15:24:09.214373+00:00',
      typeof row.workspaceUris === 'string'
        ? row.workspaceUris
        : JSON.stringify((row.workspaces ?? []).map(p => pathToFileURL(p).href))
    );
  }
  db.close();
  return dbPath;
}

function writeConversationDb(profile, id, steps, { workspaces, walMode = false, keepOpen = false } = {}) {
  const convDir = join(profile, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${id}.db`);
  const db = new DatabaseSync(dbPath);
  if (walMode) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      step_payload BLOB
    );
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (
      id TEXT PRIMARY KEY,
      data BLOB
    );
  `);
  const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  for (const s of steps) ins.run(s.idx, s.type, s.payload);
  if (workspaces) {
    const uris = workspaces.map(p => pathToFileURL(p).href);
    db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      encodeTrajectoryMetadata(uris, { useField7: true, useField1: true })
    );
  }
  if (keepOpen) return { dbPath, db };
  db.close();
  return { dbPath, db: null };
}

function writeTranscript(profile, id, lines) {
  const dir = join(profile, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript.jsonl');
  const content = lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (lines.length ? '\n' : '');
  fs.writeFileSync(file, content);
  return file;
}

const ID_A = '11111111-2222-3333-4444-555555555555';
const ID_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ID_C = '99999999-8888-7777-6666-555555555555';

// ---------------------------------------------------------------------------
// 1. Protobuf wire parsing
// ---------------------------------------------------------------------------

test('pbFields and agyHistoryStep decode USER_INPUT, PLANNER_RESPONSE, GENERIC and ERROR_MESSAGE', () => {
  const userDirect = agyHistoryStep(0, 14, encodeUserInputStep('hello world', 1797213895));
  assert.deepEqual(userDirect, {
    step_index: 0,
    status: 'DONE',
    created_at: '2026-12-14T02:04:55Z',
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: 'hello world',
  });

  const userItems = agyHistoryStep(1, 14, encodeUserInputStep(['part A ', 'part B'], 1797213896, { useItems: true }));
  assert.equal(userItems.content, 'part A part B');

  const planner = agyHistoryStep(
    2,
    15,
    encodePlannerStep({
      content: 'Final reply',
      thinking: 'Inspecting files first',
      toolCalls: [
        { id: 'call_1', name: 'read_file', args: { Path: '/tmp/a.js', StartLine: 1 } },
        { name: 'bad_args_tool', args: '{not valid json' },
        { name: '', args: {} },
      ],
      secs: 1797213897,
    })
  );
  assert.deepEqual(planner, {
    step_index: 2,
    status: 'DONE',
    created_at: '2026-12-14T02:04:57Z',
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    content: 'Final reply',
    thinking: 'Inspecting files first',
    tool_calls: [
      { id: 'call_1', name: 'read_file', args: { Path: '"/tmp/a.js"', StartLine: '1' } },
      { name: 'bad_args_tool', args: {} },
    ],
  });

  const plannerModified = agyHistoryStep(3, 15, encodePlannerStep({ modifiedContent: 'Modified reply' }));
  assert.equal(plannerModified.content, 'Modified reply');

  const generic = agyHistoryStep(4, 132, encodeGenericStep('Command exited with code 0.'));
  assert.deepEqual(generic, {
    step_index: 4,
    status: 'DONE',
    created_at: '2026-12-14T02:05:14Z',
    source: 'MODEL',
    type: 'GENERIC',
    content: 'Command exited with code 0.',
  });

  const errStep = agyHistoryStep(5, 17, encodeErrorStep('Quota reached'));
  assert.deepEqual(errStep, {
    step_index: 5,
    status: 'ERROR',
    created_at: '2026-12-14T02:05:20Z',
    source: 'SYSTEM',
    type: 'ERROR_MESSAGE',
    error: 'Quota reached',
  });

  // Unsupported/internal step types return null.
  assert.equal(agyHistoryStep(6, 101, encodeUserInputStep('ignored')), null);
  assert.equal(agyHistoryStep(7, 23, Buffer.alloc(0)), null);
});

test('pbFields skips fixed64/fixed32 wire types and rejects malformed/truncated payloads', () => {
  // Valid payload containing fixed64 (wire 1), fixed32 (wire 5), varint (wire 0), bytes (wire 2).
  const valid = Buffer.concat([
    pbTag(1, 1),
    Buffer.alloc(8, 0xaa),
    pbTag(2, 5),
    Buffer.alloc(4, 0xbb),
    pbVarint(3, 42),
    pbBytes(4, 'ok'),
  ]);
  const decoded = pbFields(valid);
  assert.ok(decoded);
  assert.equal(decoded.get(3)[0], 42);
  assert.equal(decoded.get(4)[0].toString('utf8'), 'ok');

  // Invalid wire types (3, 4, 6, 7), field 0, truncated varint, truncated bytes, overlong varint.
  assert.equal(pbFields(Buffer.from([0x0b])), null); // field 1 wire 3
  assert.equal(pbFields(Buffer.from([0x0c])), null); // field 1 wire 4
  assert.equal(pbFields(Buffer.from([0x00, 0x01])), null); // field 0
  assert.equal(pbFields(Buffer.from([0x80])), null); // truncated varint
  assert.equal(pbFields(Buffer.from([0x12, 0x05, 0x61, 0x62])), null); // length 5 but 2 bytes
  assert.equal(pbFields(Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02])), null); // 10th byte > 1
  assert.equal(agyHistoryStep(0, 14, Buffer.from([0x12, 0x05, 0x61])), null);

  // parseTrajectoryWorkspaces & parseAgyTime
  const wsBlob = encodeTrajectoryMetadata(['file:///tmp/ws-a', 'file:///tmp/ws-b'], { useField7: true, useField1: true });
  assert.deepEqual(parseTrajectoryWorkspaces(wsBlob), ['/tmp/ws-a', '/tmp/ws-b']);
  assert.deepEqual(parseTrajectoryWorkspaces(Buffer.from([0x0b])), []);
  assert.equal(parseAgyTime('2026-12-22 15:24:09.214373+00:00'), Date.parse('2026-12-22T15:24:09.214+00:00'));
  assert.equal(parseAgyTime('not-a-timestamp'), null);
});

// ---------------------------------------------------------------------------
// 2. Transcript merge & deduplication + WAL reading
// ---------------------------------------------------------------------------

test('mergeAgySteps and readHistoryPage combine SQLite DB steps and transcript.jsonl with deduplication', t => {
  // Unit check of pure mergeAgySteps
  const merged = mergeAgySteps(
    [
      { step_index: 0, type: 'USER_INPUT', content: 'from-db-0' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'from-db-1' },
      { step_index: 2, type: 'GENERIC', content: 'from-db-2' },
    ],
    [
      { step_index: 2, type: 'GENERIC', content: 'from-transcript-2', exit_code: 0 },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'from-transcript-3' },
    ]
  );
  assert.deepEqual(
    merged.map(s => [s.step_index, s.content]),
    [
      [0, 'from-db-0'],
      [1, 'from-db-1'],
      [2, 'from-transcript-2'],
      [3, 'from-transcript-3'],
    ]
  );

  // Full integration through historyMetadata + readHistoryPage
  const f = makeTempFixture(t);
  writeSummariesDb(f.profile, [{ id: ID_A, title: 'Merged Session', workspaces: [f.project], stepCount: 4 }]);
  writeConversationDb(f.profile, ID_A, [
    { idx: 0, type: 14, payload: encodeUserInputStep('Initial question from desktop app') },
    {
      idx: 1,
      type: 15,
      payload: encodePlannerStep({
        thinking: 'Checking workspace',
        content: 'Running command',
        toolCalls: [{ id: 'call_42', name: 'run_command', args: { CommandLine: 'ls' } }],
      }),
    },
    { idx: 2, type: 132, payload: encodeGenericStep('db tool output (superseded)') },
  ]);
  writeTranscript(f.profile, ID_A, [
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'transcript tool output' },
    { step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'ERROR', error: 'Transient error' },
  ]);

  const meta = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
  assert.deepEqual(meta.issues, []);
  assert.equal(meta.rows.length, 1);
  assert.equal(meta.rows[0].title, 'Merged Session');

  const page = readHistoryPage(meta.rows[0]);
  assert.equal(page.coverage.state, 'complete');
  assert.equal(page.coverage.reason, null);
  assert.equal(page.nextOffset, null);
  assert.equal(page.messages.length, 4);
  assert.equal(page.messages[0].role, 'user');
  assert.equal(page.messages[0].text, 'Initial question from desktop app');
  assert.equal(page.messages[1].role, 'assistant');
  assert.equal(page.messages[1].toolName, 'run_command');
  assert.equal(page.messages[1].toolCallId, 'call_42');
  assert.match(page.messages[1].text, /\[thinking\]\nChecking workspace/);
  assert.match(page.messages[1].text, /Running command/);
  assert.match(page.messages[1].text, /run_command/);
  assert.equal(page.messages[2].role, 'tool');
  assert.equal(page.messages[2].text, 'transcript tool output');
  assert.equal(page.messages[3].role, 'system');
  assert.equal(page.messages[3].text, 'Transient error');
});

test('WAL-mode conversation DB reads uncommitted WAL rows and invalidates fileVersion when WAL changes', t => {
  const f = makeTempFixture(t);
  writeSummariesDb(f.profile, [{ id: ID_A, workspaces: [f.project], stepCount: 1 }]);
  const { db } = writeConversationDb(
    f.profile,
    ID_A,
    [{ idx: 0, type: 14, payload: encodeUserInputStep('committed turn') }],
    { walMode: true, keepOpen: true }
  );
  t.after(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  });
  db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
    1,
    15,
    encodePlannerStep({ content: 'in-wal turn' })
  );

  const meta = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
  assert.equal(meta.rows.length, 1);
  const page = readHistoryPage(meta.rows[0]);
  assert.equal(page.coverage.state, 'complete');
  assert.deepEqual(
    page.messages.map(m => m.text),
    ['committed turn', 'in-wal turn']
  );

  // Writing another WAL frame must invalidate the previously captured fileVersion.
  db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
    2,
    14,
    encodeUserInputStep('new wal frame')
  );
  assert.throws(() => readHistoryPage(meta.rows[0]), err => err.code === 'history_changed');
});

// ---------------------------------------------------------------------------
// 3. Presence lock parsing & activity inspection
// ---------------------------------------------------------------------------

test('presence lock parsers handle valid formats and enforce profile directory scoping', () => {
  assert.equal(presenceConversation(`/tmp/profile/presence/${ID_A.toUpperCase()}.lock`), ID_A);
  assert.equal(presenceConversation('/tmp/profile/presence/not-a-uuid.lock'), null);
  assert.equal(presenceConversation(`/tmp/profile/other/${ID_A}.lock`), null);

  assert.deepEqual(parsePresenceLockContent('12345\n'), { pid: 12345 });
  assert.deepEqual(parsePresenceLockContent('pid=6789'), { pid: 6789 });
  assert.deepEqual(parsePresenceLockContent('PID: 42'), { pid: 42 });
  assert.deepEqual(parsePresenceLockContent('{"pid":999,"state":"running"}'), { pid: 999 });
  assert.equal(parsePresenceLockContent('{"pid":0}'), null);
  assert.equal(parsePresenceLockContent('{"pid":-5}'), null);
  assert.equal(parsePresenceLockContent('garbage'), null);
  assert.equal(parsePresenceLockContent(''), null);

  const lsofOut = [
    'p31677',
    'f267',
    `n/profile-a/presence/${ID_A}.lock`,
    'p44444',
    `n/profile-b/presence/${ID_B}.lock`,
  ].join('\n');
  const scoped = parseLsofPresence(lsofOut, '/profile-a/presence');
  assert.deepEqual(scoped.get(ID_A), [31677]);
  assert.equal(scoped.has(ID_B), false);
});

test('inspectAgyPresenceLocks handles active, stale, absent, corrupt, unsafe and cross-platform locks', async t => {
  const f = makeTempFixture(t);
  const presDir = join(f.profile, 'presence');
  fs.mkdirSync(presDir);
  const idLiveEmpty = ID_A;
  const idStaleEmpty = ID_B;
  const idJsonLive = '22222222-2222-3333-4444-555555555555';
  const idJsonDead = '33333333-2222-3333-4444-555555555555';
  const idCorrupt = '44444444-2222-3333-4444-555555555555';
  const idSymlink = '55555555-2222-3333-4444-555555555555';
  const idAbsent = ID_C;

  fs.writeFileSync(join(presDir, `${idLiveEmpty}.lock`), '');
  fs.writeFileSync(join(presDir, `${idStaleEmpty}.lock`), '');
  fs.writeFileSync(join(presDir, `${idJsonLive}.lock`), JSON.stringify({ pid: 4242 }));
  fs.writeFileSync(join(presDir, `${idJsonDead}.lock`), JSON.stringify({ pid: 9898 }));
  fs.writeFileSync(join(presDir, `${idCorrupt}.lock`), 'not-valid-lock-data');
  const outsideLock = join(f.root, 'outside.lock');
  fs.writeFileSync(outsideLock, JSON.stringify({ pid: 4242 }));
  fs.symlinkSync(outsideLock, join(presDir, `${idSymlink}.lock`));

  const rows = [idLiveEmpty, idStaleEmpty, idJsonLive, idJsonDead, idCorrupt, idSymlink, idAbsent].map(nativeId => ({
    nativeId,
  }));

  // Simulate macOS lsof exiting 1 (partial match: idLiveEmpty held, idStaleEmpty unheld).
  const darwinRes = await inspectAgyPresenceLocks(f.profile, rows, {
    platform: 'darwin',
    isPidAlive: pid => (pid === 4242 ? 'alive' : 'dead'),
    runCmd: async () => {
      const err = new Error('lsof partial exit');
      err.code = 1;
      err.stdout = `p31677\nf20\nn${join(presDir, `${idLiveEmpty}.lock`)}\n`;
      throw err;
    },
  });
  assert.equal(darwinRes.byId.get(idLiveEmpty).state, 'active');
  assert.equal(darwinRes.byId.get(idLiveEmpty).activity, 'active');
  assert.deepEqual(darwinRes.byId.get(idLiveEmpty).pids, [31677]);
  assert.equal(darwinRes.byId.get(idStaleEmpty).state, 'stale');
  assert.equal(darwinRes.byId.get(idStaleEmpty).activity, 'unknown');
  assert.equal(darwinRes.byId.get(idJsonLive).state, 'active');
  assert.equal(darwinRes.byId.get(idJsonLive).activity, 'active');
  assert.equal(darwinRes.byId.get(idJsonDead).state, 'stale');
  assert.equal(darwinRes.byId.get(idJsonDead).activity, 'unknown');
  assert.equal(darwinRes.byId.get(idCorrupt).state, 'corrupt');
  assert.equal(darwinRes.byId.get(idCorrupt).activity, 'unknown');
  assert.equal(darwinRes.byId.get(idSymlink).state, 'unsafe');
  assert.equal(darwinRes.byId.get(idSymlink).activity, 'unknown');
  assert.equal(darwinRes.byId.get(idAbsent).state, 'absent');
  assert.equal(darwinRes.byId.get(idAbsent).activity, 'unknown');
  assert.ok(darwinRes.issues.includes('unsafe_path'));
  assert.ok(darwinRes.issues.includes('presence_unverified'));

  // When lsof fails to execute (ENOENT), 0-byte locks fail closed to unverified/unknown.
  const failedProbe = await inspectAgyPresenceLocks(f.profile, [{ nativeId: idLiveEmpty }], {
    platform: 'darwin',
    runCmd: async () => {
      const err = new Error('spawn lsof ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(failedProbe.byId.get(idLiveEmpty).state, 'unverified');
  assert.equal(failedProbe.byId.get(idLiveEmpty).activity, 'unknown');

  // Linux /proc path inspection.
  const linuxRes = await inspectAgyPresenceLocks(
    f.profile,
    [{ nativeId: idLiveEmpty }, { nativeId: idStaleEmpty }],
    {
      platform: 'linux',
      readProc: () => ({ ok: true, holders: new Map([[idLiveEmpty, [777]]]) }),
    }
  );
  assert.equal(linuxRes.byId.get(idLiveEmpty).activity, 'active');
  assert.equal(linuxRes.byId.get(idStaleEmpty).state, 'stale');
  assert.equal(linuxRes.byId.get(idStaleEmpty).activity, 'unknown');
});

// ---------------------------------------------------------------------------
// 4. Discovery ownership filtering, metadata privacy & fail-closed security
// ---------------------------------------------------------------------------

test('agy discovery filters by project ownership without reading step/transcript bodies or preview', t => {
  const f = makeTempFixture(t);
  writeSummariesDb(f.profile, [
    { id: ID_A, title: 'Project Match', preview: 'BODY_SENTINEL_PREVIEW', workspaces: [f.project], stepCount: 2 },
    { id: ID_B, title: 'Other Project', preview: 'OTHER_BODY', workspaces: [f.otherProject], stepCount: 2 },
  ]);
  writeConversationDb(f.profile, ID_A, [
    { idx: 0, type: 14, payload: encodeUserInputStep('BODY_SENTINEL_DB') },
  ]);
  const trPath = writeTranscript(f.profile, ID_A, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'BODY_SENTINEL_TRANSCRIPT' },
  ]);
  writeConversationDb(f.profile, ID_B, [
    { idx: 0, type: 14, payload: encodeUserInputStep('OTHER_PROJECT_BODY') },
  ]);

  // Verify historyMetadata never opens transcript.jsonl during discovery.
  const originalOpen = fs.default.openSync;
  fs.default.openSync = (p, ...args) => {
    assert.notEqual(p, trPath, 'discovery must not open transcript body');
    return originalOpen(p, ...args);
  };
  syncBuiltinESMExports();
  try {
    const res = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
    assert.deepEqual(res.issues, []);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0].nativeId, ID_A);
    assert.equal(res.rows[0].title, 'Project Match');
    assert.doesNotMatch(JSON.stringify(res), /BODY_SENTINEL|OTHER_PROJECT/);
  } finally {
    fs.default.openSync = originalOpen;
    syncBuiltinESMExports();
  }
});

test('agy discovery supports cache/conversation_metadata.json and standalone DB trajectory_metadata_blob', t => {
  const f = makeTempFixture(t);
  // Session A only in cache/conversation_metadata.json + transcript.jsonl (no summaries.db, no conv .db)
  fs.mkdirSync(join(f.profile, 'cache'), { recursive: true });
  fs.writeFileSync(
    join(f.profile, 'cache', 'conversation_metadata.json'),
    JSON.stringify({
      conversations: {
        [ID_A]: {
          summary: {
            Title: 'Cached Title',
            Preview: 'BODY_SENTINEL_CACHE',
            NumSteps: 1,
            UpdatedAt: '2026-12-23T10:00:00Z',
            WorkspaceURIs: [pathToFileURL(f.project).href],
          },
        },
      },
    })
  );
  writeTranscript(f.profile, ID_A, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'transcript only turn' },
  ]);

  // Session B only in standalone conversations/<id>.db with trajectory_metadata_blob
  writeConversationDb(
    f.profile,
    ID_B,
    [{ idx: 0, type: 14, payload: encodeUserInputStep('standalone db turn') }],
    { workspaces: [f.project] }
  );

  const res = discoverAgyMetadata(f.profile, f.project);
  assert.deepEqual(res.issues, []);
  assert.equal(res.rows.length, 2);
  const byId = new Map(res.rows.map(r => [r.nativeId, r]));
  assert.equal(byId.get(ID_A).title, 'Cached Title');
  assert.equal(byId.get(ID_A).dbPath, null);
  assert.ok(byId.get(ID_A).transcriptPath);
  assert.equal(byId.get(ID_B).title, undefined);
  assert.ok(byId.get(ID_B).dbPath);
  assert.doesNotMatch(JSON.stringify(res), /BODY_SENTINEL_CACHE/);

  assert.equal(readHistoryPage(byId.get(ID_A)).messages[0].text, 'transcript only turn');
  assert.equal(readHistoryPage(byId.get(ID_B)).messages[0].text, 'standalone db turn');
});

test('agy discovery fails closed on unverified ownership, encrypted .pb, corrupt files and symlinks', t => {
  // 1. Bare transcript without any index/db -> metadata_unavailable, 0 rows
  const f1 = makeTempFixture(t);
  writeTranscript(f1.profile, ID_A, [{ step_index: 0, type: 'USER_INPUT', content: 'unverified owner' }]);
  const r1 = historyMetadata({ backend: 'agy', profileRoot: f1.profile, profileVerified: true }, f1.project);
  assert.deepEqual(r1.rows, []);
  assert.deepEqual(r1.issues, ['metadata_unavailable']);

  // 2. Encrypted .pb, corrupt .db, unresolvable workspace, symlink escapes
  const f2 = makeTempFixture(t);
  writeSummariesDb(f2.profile, [
    { id: ID_A, workspaces: [f2.project], stepCount: 1 }, // backed by corrupt non-sqlite .db
    { id: ID_B, workspaces: [join(f2.root, 'deleted-dir')], stepCount: 1 }, // unresolvable ownership
    { id: ID_C, workspaces: [f2.project], stepCount: 1 }, // backed by symlinked .db
  ]);
  fs.mkdirSync(join(f2.profile, 'conversations'), { recursive: true });
  fs.writeFileSync(join(f2.profile, 'conversations', `${ID_A}.db`), Buffer.from('not-a-sqlite-database'));
  fs.writeFileSync(
    join(f2.profile, 'conversations', '66666666-2222-3333-4444-555555555555.pb'),
    Buffer.from([0xef, 0x50, 0xf6, 0x18, 0x77, 0x09, 0xec, 0x4b])
  );
  const outsideDbDir = join(f2.root, 'outside');
  fs.mkdirSync(outsideDbDir);
  const { dbPath: outsideDb } = writeConversationDb(outsideDbDir, ID_C, [
    { idx: 0, type: 14, payload: encodeUserInputStep('SECRET_OUTSIDE') },
  ]);
  fs.symlinkSync(outsideDb, join(f2.profile, 'conversations', `${ID_C}.db`));

  const r2 = historyMetadata({ backend: 'agy', profileRoot: f2.profile, profileVerified: true }, f2.project);
  assert.equal(r2.rows.length, 0);
  assert.ok(r2.issues.includes('metadata_unverified'));
  assert.ok(r2.issues.includes('ownership_unverified'));
  assert.ok(r2.issues.includes('unsafe_path'));
  assert.ok(r2.issues.includes('encrypted_history_unreadable'));
  assert.doesNotMatch(JSON.stringify(r2), /SECRET_OUTSIDE/);

  // 3. Corrupt conversation_summaries.db & corrupt cache/conversation_metadata.json never crash
  const f3 = makeTempFixture(t);
  fs.writeFileSync(join(f3.profile, 'conversation_summaries.db'), Buffer.from('corrupt-bytes'));
  fs.mkdirSync(join(f3.profile, 'cache'), { recursive: true });
  fs.writeFileSync(join(f3.profile, 'cache', 'conversation_metadata.json'), '{bad json');
  const r3 = historyMetadata({ backend: 'agy', profileRoot: f3.profile, profileVerified: true }, f3.project);
  assert.deepEqual(r3.rows, []);
  assert.deepEqual(r3.issues, ['metadata_unverified']);

  // 4. Empty profile dir is clean empty success; missing / unverified remain distinct
  const f4 = makeTempFixture(t);
  assert.deepEqual(historyMetadata({ backend: 'agy', profileRoot: f4.profile, profileVerified: true }, f4.project).issues, []);
  assert.deepEqual(historyMetadata({ backend: 'agy', profileRoot: f4.profile, profileVerified: false }, f4.project).issues, ['profile_unverified']);
  assert.deepEqual(
    historyMetadata({ backend: 'agy', profileRoot: join(f4.root, 'does-not-exist'), profileVerified: true }, f4.project).issues,
    ['profile_unavailable']
  );
});

test('agy symlinked -wal sidecar and ancestor swap TOCTOU fail closed', t => {
  const f = makeTempFixture(t);
  writeSummariesDb(f.profile, [{ id: ID_A, workspaces: [f.project], stepCount: 1 }]);
  const { dbPath } = writeConversationDb(f.profile, ID_A, [
    { idx: 0, type: 14, payload: encodeUserInputStep('hello') },
  ]);
  const outsideWal = join(f.root, 'evil.wal');
  fs.writeFileSync(outsideWal, 'evil');
  fs.symlinkSync(outsideWal, `${dbPath}-wal`);

  const res = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
  assert.equal(res.rows.length, 0);
  assert.ok(res.issues.includes('unsafe_path'));
  fs.unlinkSync(`${dbPath}-wal`);

  // Ancestor swap TOCTOU on cache/conversation_metadata.json during openSync
  const cacheDir = join(f.profile, 'cache');
  const outside = join(f.root, 'outside-cache');
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(outside);
  const cacheFile = join(cacheDir, 'conversation_metadata.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ conversations: {} }));
  fs.writeFileSync(
    join(outside, 'conversation_metadata.json'),
    JSON.stringify({ conversations: { [ID_B]: { summary: { Title: 'OUTSIDE_SECRET', WorkspaceURIs: [pathToFileURL(f.project).href] } } } })
  );

  const originalOpen = fs.default.openSync;
  let swapped = false;
  fs.default.openSync = (name, ...args) => {
    if (name === cacheFile && !swapped) {
      swapped = true;
      fs.renameSync(cacheDir, `${cacheDir}-saved`);
      fs.symlinkSync(outside, cacheDir);
    }
    return originalOpen(name, ...args);
  };
  syncBuiltinESMExports();
  try {
    const r = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
    assert.equal(swapped, true);
    assert.ok(r.issues.includes('metadata_unverified') || r.issues.includes('unsafe_path'));
    assert.doesNotMatch(JSON.stringify(r), /OUTSIDE_SECRET/);
  } finally {
    fs.default.openSync = originalOpen;
    syncBuiltinESMExports();
  }
});

test('corrupt protobuf step payload and invalid UTF-8 transcript remain partial and never report complete', t => {
  const f = makeTempFixture(t);
  writeSummariesDb(f.profile, [
    { id: ID_A, workspaces: [f.project], stepCount: 2 },
    { id: ID_B, workspaces: [f.project], stepCount: 1 },
  ]);
  // ID_A: one valid step + one corrupt protobuf payload in steps table
  writeConversationDb(f.profile, ID_A, [
    { idx: 0, type: 14, payload: encodeUserInputStep('valid step') },
    { idx: 1, type: 15, payload: Buffer.from([0x12, 0x7f, 0x01]) }, // truncated length-delimited
  ]);
  // ID_B: invalid UTF-8 bytes in transcript.jsonl
  const trDir = join(f.profile, 'brain', ID_B, '.system_generated', 'logs');
  fs.mkdirSync(trDir, { recursive: true });
  fs.writeFileSync(
    join(trDir, 'transcript.jsonl'),
    Buffer.concat([Buffer.from('{"step_index":0,"type":"USER_INPUT","content":"'), Buffer.from([0xff]), Buffer.from('"}\n')])
  );

  const meta = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
  const byId = new Map(meta.rows.map(r => [r.nativeId, r]));

  const pageA = readHistoryPage(byId.get(ID_A));
  assert.equal(pageA.coverage.state, 'partial');
  assert.equal(pageA.coverage.reason, 'invalid_record');
  assert.equal(pageA.messages.length, 1);
  assert.equal(pageA.messages[0].text, 'valid step');

  const pageB = readHistoryPage(byId.get(ID_B));
  assert.equal(pageB.coverage.state, 'partial');
  assert.equal(pageB.coverage.reason, 'invalid_encoding');
  assert.equal(pageB.messages.length, 0);
});

// ---------------------------------------------------------------------------
// 5. End-to-end integration through AgentDiscovery + history-reader + SelectedHistory
// ---------------------------------------------------------------------------

test('AgentDiscovery and SelectedHistory discover, paginate, read fragments, detect activity and refuse external resume for AGY', async t => {
  const f = workbenchFixture(t);
  const profile = join(f.dir, 'agy-profile');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(join(profile, 'presence'), { recursive: true });

  // Build two sessions: ID_A (active via 0-byte presence lock, large enough to paginate), ID_B (no lock, small)
  const manySteps = Array.from({ length: 1200 }, (_, i) => ({
    idx: i,
    type: i % 2 === 0 ? 14 : 15,
    payload:
      i % 2 === 0
        ? encodeUserInputStep(`SOURCE_TURN_${i} ` + 'a'.repeat(180))
        : encodePlannerStep({ content: `REPLY_TURN_${i} ` + 'b'.repeat(180) }),
  }));
  writeSummariesDb(profile, [
    { id: ID_A, title: 'Active AGY Session', workspaces: [f.repo], stepCount: manySteps.length, updatedAt: '2026-12-24 12:00:00+00:00' },
    { id: ID_B, title: 'Inactive AGY Session', workspaces: [f.repo], stepCount: 2, updatedAt: '2026-12-23 12:00:00+00:00' },
  ]);
  writeConversationDb(profile, ID_A, manySteps);
  writeConversationDb(profile, ID_B, [
    { idx: 0, type: 14, payload: encodeUserInputStep('hello agy') },
    { idx: 1, type: 15, payload: encodePlannerStep({ content: 'hello user' }) },
  ]);
  const activeLock = join(profile, 'presence', `${ID_A}.lock`);
  fs.writeFileSync(activeLock, '');

  const discovery = f.gateway.management.sessions.discovery;
  discovery.presenceProbe = async () => ({ stdout: `p51515\nf12\nn${activeLock}\n` });
  discovery.instances.set('agy-instance', {
    id: 'agy-instance',
    backend: 'agy',
    kind: 'cli',
    profileRoot: profile,
    profileVerified: true,
  });

  const scope = { type: 'private', target: f.store.target('owner') };
  const listed = await f.gateway.management.sessions.discover(scope, { projectId: 'p', instanceId: 'agy-instance' });
  assert.equal(listed.complete, true);
  assert.deepEqual(listed.issues, []);
  assert.equal(listed.data.length, 2);
  assert.doesNotMatch(JSON.stringify(listed), /SOURCE_TURN|REPLY_TURN|agy-profile|nativeId/);

  const activeRow = listed.data.find(row => row.title === 'Active AGY Session');
  const inactiveRow = listed.data.find(row => row.title === 'Inactive AGY Session');
  assert.equal(activeRow.activity, 'active');
  assert.equal(activeRow.readable, true);
  assert.equal(activeRow.resumable, false);
  assert.equal(activeRow.reason, 'presence_lock_active');
  assert.equal(inactiveRow.activity, 'unknown');
  assert.equal(inactiveRow.readable, true);
  assert.equal(inactiveRow.resumable, false);
  assert.equal(inactiveRow.reason, 'external_state_unverified');

  // Paginated reading through SelectedHistory
  const history = f.gateway.management.history;
  const page1 = history.read(scope, { sessionRef: activeRow.sessionRef });
  assert.equal(page1.coverage.state, 'partial');
  assert.equal(page1.coverage.reason, 'paged');
  assert.ok(page1.nextCursor);
  assert.ok(Buffer.byteLength(JSON.stringify(page1)) <= 256 * 1024);
  assert.match(page1.messages[0].text, /SOURCE_TURN_0/);
  assert.ok(page1.messages.every(m => m.sourceRef.startsWith('byte:')));

  const page2 = history.read(scope, {
    sessionRef: activeRow.sessionRef,
    bodyVersion: page1.bodyVersion,
    cursor: page1.nextCursor,
  });
  assert.equal(page2.coverage.start, page1.coverage.end);
  assert.equal(page2.bodyVersion, page1.bodyVersion);
  assert.notEqual(page2.messages[0].sourceRef, page1.messages[0].sourceRef);

  // Explicit byte fragment read
  const fragment = history.read(scope, {
    sessionRef: inactiveRow.sessionRef,
    range: { start: 0, end: 40 },
  });
  assert.equal(fragment.coverage.state, 'partial');
  assert.equal(fragment.coverage.reason, 'selected_fragment');
  assert.equal(fragment.messages[0].sourceRef, 'byte:0-40');
  assert.equal(fragment.messages[0].text.length, 40);

  // SelectedHistory.analyze works on valid AGY history without mutating external files
  const smallPage = history.read(scope, { sessionRef: inactiveRow.sessionRef });
  assert.equal(smallPage.coverage.state, 'complete');
  const analysis = history.analyze(scope, {
    sessionRef: inactiveRow.sessionRef,
    bodyVersion: smallPage.bodyVersion,
    range: { start: 0, end: smallPage.coverage.end },
    requestKey: 'agy-analysis-key-1',
  });
  await f.gateway.idle();
  assert.ok(analysis.runId);
  const run = f.store.runRecord(analysis.runId);
  assert.equal(run.access, 'inspect');
  assert.equal(run.historySourceSessionId, `agy:${ID_B}`);

  // External AGY resume must remain denied (never resumes or creates substitute)
  const managed = await f.agents[0].create(f.repo, 'write');
  f.store.bind(scope.target, managed.id);
  const entry = history.entry(scope);
  const beforeCalls = f.calls.length;
  await assert.rejects(
    history.resume(scope, {
      ...entry,
      sessionRef: inactiveRow.sessionRef,
      bodyVersion: smallPage.bodyVersion,
      requestKey: 'agy-resume-denied-1',
    }),
    err => err.code === 'external_resume_unverified'
  );
  assert.equal(f.calls.length, beforeCalls);

  // Appending a transcript file after discovery invalidates the old sessionRef/bodyVersion
  writeTranscript(profile, ID_B, [{ step_index: 2, type: 'USER_INPUT', content: 'late turn' }]);
  assert.throws(
    () => history.read(scope, { sessionRef: inactiveRow.sessionRef, bodyVersion: smallPage.bodyVersion }),
    err => err.code === 'history_changed'
  );

  // Direct readHistoryFragment rejects oversized range
  const refRecord = { backend: 'agy', root: profile, path: join(profile, 'conversations', `${ID_A}.db`) };
  assert.throws(() => readHistoryFragment(refRecord, { start: 0, end: 40 * 1024 }), err => err.code === 'invalid_request');
});

test('agy intermediate symlinked transcript parent, symlinked presence dir and oversized single record fail closed', async t => {
  const f = makeTempFixture(t);
  writeSummariesDb(f.profile, [
    { id: ID_A, workspaces: [f.project], stepCount: 1 },
    { id: ID_B, workspaces: [f.project], stepCount: 1 },
  ]);
  // ID_A: valid DB, but brain/<id>/.system_generated is a symlink to outside dir
  writeConversationDb(f.profile, ID_A, [{ idx: 0, type: 14, payload: encodeUserInputStep('hello') }]);
  const outsideSys = join(f.root, 'outside-sys');
  fs.mkdirSync(join(outsideSys, 'logs'), { recursive: true });
  fs.writeFileSync(join(outsideSys, 'logs', 'transcript.jsonl'), '{"step_index":0,"type":"USER_INPUT","content":"OUTSIDE"}\n');
  fs.mkdirSync(join(f.profile, 'brain', ID_A), { recursive: true });
  fs.symlinkSync(outsideSys, join(f.profile, 'brain', ID_A, '.system_generated'));

  // ID_B: single oversized step (>256 KiB) stays partial record_too_large on page read
  writeConversationDb(f.profile, ID_B, [{ idx: 0, type: 14, payload: encodeUserInputStep('x'.repeat(300_000)) }]);

  // Symlinked presence directory fails closed with unsafe_path
  const outsidePres = join(f.root, 'outside-presence');
  fs.mkdirSync(outsidePres);
  fs.writeFileSync(join(outsidePres, `${ID_B}.lock`), JSON.stringify({ pid: process.pid }));
  fs.symlinkSync(outsidePres, join(f.profile, 'presence'));

  const meta = historyMetadata({ backend: 'agy', profileRoot: f.profile, profileVerified: true }, f.project);
  assert.ok(meta.issues.includes('unsafe_path'));
  assert.deepEqual(meta.rows.map(r => r.nativeId), [ID_B]);

  const pres = await inspectAgyPresenceLocks(f.profile, meta.rows);
  assert.ok(pres.issues.includes('unsafe_path'));
  assert.equal(pres.byId.get(ID_B).state, 'unsafe');
  assert.equal(pres.byId.get(ID_B).activity, 'unknown');

  const page = readHistoryPage(meta.rows[0]);
  assert.equal(page.coverage.state, 'partial');
  assert.equal(page.coverage.reason, 'record_too_large');
  assert.equal(page.messages.length, 0);
  assert.equal(page.nextOffset, null);

  // Explicit byte fragment still reads safely within 32 KiB
  const frag = readHistoryFragment(meta.rows[0], { start: 0, end: 128 });
  assert.equal(frag.coverage.state, 'partial');
  assert.equal(frag.coverage.reason, 'selected_fragment');
  assert.equal(frag.messages[0].text.length, 128);
});

test('AgentDiscovery.refresh discovers separate standard and ANTIGRAVITY_APP_DATA_DIR profiles with supported history capability', async t => {
  const f = makeTempFixture(t);
  const binDir = join(f.root, 'bin');
  const customAppData = join(f.root, 'custom-agy-data');
  fs.mkdirSync(binDir);
  fs.mkdirSync(customAppData);
  const fakeAgy = join(binDir, 'agy');
  fs.writeFileSync(fakeAgy, 'binary-placeholder', { mode: 0o700 });

  const discovery = new AgentDiscovery({
    config: { projects: { p: f.project }, agyBin: fakeAgy },
    env: { HOME: f.root, PATH: binDir, ANTIGRAVITY_APP_DATA_DIR: customAppData },
    probe: async () => ({ stdout: 'agy 2.1.0' }),
  });
  const rows = (await discovery.refresh()).filter(r => r.backend === 'agy');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(row.capabilities.history, { status: 'supported', reason: 'metadata_only_reader' });
  }
});
