import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REARVIEW_MARKS,
  REARVIEW_ROOTS,
  REARVIEW_WAYPOINTS,
  createRearviewLedger,
  diffRearview,
  formatMinuteUtc,
  formatPublicLine,
  freezeSnapshot,
  isValidChain,
  isValidPublicEntry,
  mapToolToWaypoint,
  parseChain,
  queryRearview,
  rearviewLedgerPath,
  rearviewStats,
  stripLocal,
} from '../src/rearview.mjs';
import { createTraceLogger, formatTraceDisplay } from '../src/darwin-trace.mjs';

function makeTempStateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-rearview-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('closed vocabulary rejects unknown roots/waypoints and collapses custom names to family tokens', t => {
  const stateDir = makeTempStateDir(t);
  let clock = Date.UTC(2026, 11, 24, 18, 5, 42);
  const ledger = createRearviewLedger({ stateDir, now: () => clock });

  // Fail-closed on invalid roots
  assert.equal(ledger.begin('k0', 'secret-custom-root'), false);
  assert.equal(ledger.begin('', 'turn'), false);
  assert.equal(ledger.hasOpenChain('k0'), false);

  // Built-in & family collapses
  assert.equal(mapToolToWaypoint('read'), 'tool_read');
  assert.equal(mapToolToWaypoint('Edit'), 'tool_edit');
  assert.equal(mapToolToWaypoint('Bash'), 'tool_bash');
  assert.equal(mapToolToWaypoint('darwin_memory'), 'memory');
  assert.equal(mapToolToWaypoint('darwin_room'), 'room');
  assert.equal(mapToolToWaypoint('darwin_subagent'), 'agent');
  assert.equal(mapToolToWaypoint('mcp__private_crm__delete_customer'), 'mcp');
  assert.equal(mapToolToWaypoint('mcp_internal_vault_read'), 'mcp');
  assert.equal(mapToolToWaypoint('/my-secret-company-runbook'), 'skill');
  assert.equal(mapToolToWaypoint('skill:payroll-export'), 'skill');
  assert.equal(mapToolToWaypoint('agent:alice-private-worker'), 'agent');
  assert.equal(mapToolToWaypoint('codex'), 'agent');
  assert.equal(mapToolToWaypoint('plugin--internal-erp'), 'plugin');
  assert.equal(mapToolToWaypoint('/Users/alice/secret-tool.sh'), 'tool');
  assert.equal(mapToolToWaypoint(''), 'tool');
  assert.equal(mapToolToWaypoint(null), 'tool');

  // Direct visit drops unknown waypoints (fail-closed)
  assert.equal(ledger.begin('k1', 'turn', { sessionId: 'sess-1' }), true);
  assert.equal(ledger.visit('k1', 'memory', '✓'), true);
  assert.equal(ledger.visit('k1', 'secret_customer_waypoint', '✓'), false);
  assert.equal(ledger.visit('k1', '/etc/passwd', '✓'), false);
  assert.equal(ledger.visit('k1', 'tool_read', '✓'), true);
  assert.equal(ledger.visit('k1', 'provider', '✓'), true);

  const entry = ledger.end('k1', '✓');
  assert.equal(entry.chain, 'turn>memory>tool_read>provider');
  assert.equal(entry.mark, '✓');
  assert.equal(entry.at, '2026-12-24T18:05Z'); // minute precision (no :42)
  assert.match(entry.id, /^rv_[0-9a-f]{8}$/);
  assert.deepEqual(entry.local, { sessionId: 'sess-1' });
  assert.ok(isValidPublicEntry(entry));
  assert.ok(isValidChain(entry.chain));

  const rawFile = readFileSync(rearviewLedgerPath(stateDir), 'utf8');
  assert.ok(!rawFile.includes('secret_customer_waypoint'));
  assert.ok(!rawFile.includes('/etc/passwd'));
  assert.ok(!rawFile.includes('secret-custom-root'));
});

test('honest receipts: start at ?, upgrade only on receipt, downgrade-only per waypoint, stale auto-close as ?', t => {
  const stateDir = makeTempStateDir(t);
  let clock = Date.UTC(2026, 11, 24, 10, 0, 0);
  const ledger = createRearviewLedger({ stateDir, staleMs: 60 * 60_000, now: () => clock });

  // Open chain starts honestly at '?'
  ledger.begin('t1', 'turn');
  assert.equal(ledger.openChains()[0].mark, '?');

  // Per-waypoint marks are strictly downgrade-only: ✓ -> ? -> !
  ledger.visit('t1', 'tool_read', '✓');
  ledger.visit('t1', 'tool_read', '!');
  ledger.visit('t1', 'tool_read', '✓'); // retry success MUST NOT erase failure trace
  ledger.visit('t1', 'memory', '?');
  ledger.visit('t1', 'memory', '✓'); // cannot upgrade '?' to '✓'
  ledger.visit('t1', 'provider', 'invalid-mark'); // fail-closed to '?'

  // Closing with omitted/invalid mark stays '?'
  const e1 = ledger.end('t1');
  assert.equal(e1.chain, 'turn>tool_read!>memory?>provider?');
  assert.equal(e1.mark, '?');

  // Re-opening same key auto-closes prior open chain as '?'
  ledger.begin('t2', 'agent');
  ledger.visit('t2', 'tool_bash', '✓');
  ledger.begin('t2', 'agent');
  ledger.visit('t2', 'tool_read', '✓');
  const e3 = ledger.end('t2', '✓');
  assert.equal(e3.mark, '✓');

  // Stale open chain auto-closes as '?' after staleMs
  ledger.begin('stale-key', 'delivery');
  ledger.visit('stale-key', 'room', '✓');
  clock += 60 * 60_000; // advance 60 minutes
  const swept = ledger.sweepStale();
  assert.equal(swept.length, 1);
  assert.equal(swept[0].chain, 'delivery>room');
  assert.equal(swept[0].mark, '?');
  assert.equal(swept[0].at, '2026-12-24T11:00Z');
  assert.equal(ledger.hasOpenChain('stale-key'), false);

  const all = ledger.readEntries();
  assert.equal(all.length, 4);
  assert.equal(all[1].chain, 'agent>tool_bash');
  assert.equal(all[1].mark, '?');
});

test('negative PII/prompt/path/secret leakage test across ledger JSONL and frozen snapshots', t => {
  const stateDir = makeTempStateDir(t);
  const clock = Date.UTC(2026, 11, 24, 12, 34, 56);
  const ledger = createRearviewLedger({ stateDir, now: () => clock });

  const secrets = [
    'sk-live-super-secret-999999',
    'alice.smith@example.com',
    '/Users/alice/private-repo/secrets.env',
    'Summarize Q4 payroll for CEO',
    'Authorization: Bearer eyJhbGciOi.payload.sig',
    'SQLITE_CONSTRAINT_UNIQUE',
    'local-session-secret-id-42',
    'local-run-id-99',
  ];

  ledger.begin('leak-check', 'turn', {
    sessionId: 'local-session-secret-id-42',
    runId: 'local-run-id-99',
    prompt: 'Summarize Q4 payroll for CEO',
    filePath: '/Users/alice/private-repo/secrets.env',
    apiKey: 'sk-live-super-secret-999999',
    email: 'alice.smith@example.com',
    error: 'SQLITE_CONSTRAINT_UNIQUE',
    auth: 'Authorization: Bearer eyJhbGciOi.payload.sig',
  });
  ledger.visit('leak-check', mapToolToWaypoint('mcp__payroll_alice@example.com__dump'), '✓');
  ledger.visit('leak-check', mapToolToWaypoint('/Users/alice/private-repo/secrets.env'), '!');
  ledger.visit('leak-check', 'provider', '✓');
  const entry = ledger.end('leak-check', '✓');

  // Raw JSONL keeps local sessionId/runId ONLY — strips all other injected fields
  const ledgerText = readFileSync(rearviewLedgerPath(stateDir), 'utf8');
  assert.ok(ledgerText.includes('local-session-secret-id-42'));
  assert.ok(ledgerText.includes('local-run-id-99'));
  for (const forbidden of secrets.slice(0, 6)) {
    assert.ok(!ledgerText.includes(forbidden), `ledger leaked forbidden token: ${forbidden}`);
  }

  // Frozen snapshot exports ONLY the 4 public columns — zero local links AND zero secrets
  const frozen = ledger.freeze();
  assert.equal(frozen.count, 1);
  assert.ok(frozen.path);
  const snapshotDisk = readFileSync(frozen.path, 'utf8');
  assert.equal(snapshotDisk, frozen.text);

  for (const forbidden of secrets) {
    assert.ok(!frozen.text.includes(forbidden), `snapshot leaked forbidden token: ${forbidden}`);
  }
  assert.equal(frozen.lines[0], `${entry.at} ${entry.id} turn>mcp>tool!>provider ✓`);
  assert.equal(frozen.lines[0].split(' ').length, 4);

  // Fail-closed on tampered entry passed to freezeSnapshot
  const tampered = [
    entry,
    { at: '2026-12-24T12:34Z', id: 'rv_deadbeef', chain: 'turn>/Users/alice/secret', mark: '✓' },
  ];
  const safeFrozen = freezeSnapshot(tampered, { header: false });
  assert.equal(safeFrozen.count, 1);
  assert.ok(!safeFrozen.text.includes('/Users/alice/secret'));
});

test('pure query, filter, stats, diff, and stripLocal helpers work deterministically', () => {
  const before = [
    { at: '2026-12-24T09:00Z', id: 'rv_00000001', chain: 'turn>memory>tool_read>provider', mark: '✓', local: { sessionId: 's1', runId: 'r1' } },
    { at: '2026-12-24T09:05Z', id: 'rv_00000002', chain: 'turn>tool_bash!>provider', mark: '!', local: { sessionId: 's1', runId: 'r2' } },
    { at: '2026-12-24T09:10Z', id: 'rv_00000003', chain: 'agent>mcp>provider?', mark: '?', local: { sessionId: 's2', runId: 'r3' } },
  ];
  const after = [
    { at: '2026-12-24T10:00Z', id: 'rv_00000004', chain: 'turn>memory>tool_read>provider', mark: '✓', local: { sessionId: 's3' } },
    { at: '2026-12-24T10:05Z', id: 'rv_00000005', chain: 'turn>tool_bash>provider', mark: '✓', local: { sessionId: 's3' } },
    { at: '2026-12-24T10:10Z', id: 'rv_00000006', chain: 'turn>skill>provider', mark: '✓', local: { sessionId: 's4' } },
  ];

  assert.deepEqual(stripLocal(before[0]), {
    at: '2026-12-24T09:00Z',
    id: 'rv_00000001',
    chain: 'turn>memory>tool_read>provider',
    mark: '✓',
  });
  assert.equal(formatPublicLine(before[0]), '2026-12-24T09:00Z rv_00000001 turn>memory>tool_read>provider ✓');
  assert.deepEqual(parseChain('turn>tool_bash!>provider?'), {
    root: 'turn',
    stations: [
      { waypoint: 'tool_bash', mark: '!' },
      { waypoint: 'provider', mark: '?' },
    ],
  });

  // Query filters
  assert.equal(queryRearview(before, { marks: '!' }).length, 1);
  assert.equal(queryRearview(before, { root: 'agent' }).length, 1);
  assert.equal(queryRearview(before, { waypoint: 'tool_bash', stationMark: '!' }).length, 1);
  assert.equal(queryRearview(before, { waypoint: 'tool_bash', stationMark: '✓' }).length, 0);
  assert.equal(queryRearview(before, { sessionId: 's1' }).length, 2);
  assert.equal(queryRearview(before, { runId: 'r3' }).length, 1);
  assert.equal(queryRearview(before, { since: '2026-12-24T09:05Z', until: '2026-12-24T09:10Z' }).length, 2);
  assert.deepEqual(queryRearview(before, { limit: 2, reverse: true }).map(e => e.id), ['rv_00000003', 'rv_00000002']);

  // Stats
  const stats = rearviewStats(before);
  assert.equal(stats.total, 3);
  assert.deepEqual(stats.byMark, { '✓': 1, '?': 1, '!': 1 });
  assert.equal(stats.byRoot.turn, 2);
  assert.equal(stats.byRoot.agent, 1);
  assert.equal(stats.byWaypoint.provider, 3);
  assert.equal(stats.byWaypointMark.tool_bash['!'], 1);
  assert.equal(stats.avgChainLength, 3.33);

  // Diff
  const diff = diffRearview(before, after);
  assert.deepEqual(diff.markDelta, { '✓': 2, '?': -1, '!': -1 });
  assert.equal(diff.failureDelta.tool_bash, -1);
  assert.equal(diff.waypointDelta.skill, 1);
  assert.ok(diff.newShapes.includes('turn>skill>provider ✓'));
  assert.ok(diff.vanishedShapes.includes('turn>tool_bash!>provider !'));
  assert.ok(REARVIEW_MARKS.includes('✓'));
  assert.ok(REARVIEW_ROOTS.includes('turn'));
  assert.ok(REARVIEW_WAYPOINTS.includes('mcp'));
  assert.equal(formatMinuteUtc(Date.UTC(2026, 0, 2, 3, 4, 59)), '2026-01-02T03:04Z');
});

test('darwin-trace integration emits sanitized rearview chains without leaking trace payloads', t => {
  const stateDir = makeTempStateDir(t);
  const sessionId = 'trace-session-99';
  const trace = createTraceLogger({ stateDir, sessionId });

  // Startup diagnostic before any turn must not open a stray chain
  trace.record({ type: 'diagnostic', view: 'main', level: 'warning', message: 'models.json error: /Users/alice/models.json' });
  assert.equal(trace.rearview.openChains().length, 0);

  // Multi-step turn with HTTP 429 retry -> HTTP 200, built-in tool, custom MCP, vision, and guard
  trace.record({ type: 'provider_request', view: 'main', provider: 'openai', model: 'gpt-5', toolCount: 12 });
  trace.record({ type: 'provider_response', view: 'main', provider: 'openai', model: 'gpt-5', status: 429, retryAfter: '1' });
  trace.record({ type: 'provider_request', view: 'main', provider: 'openai', model: 'gpt-5', toolCount: 12 });
  trace.record({ type: 'provider_response', view: 'main', provider: 'openai', model: 'gpt-5', status: 200 });
  trace.record({ type: 'assistant_turn', view: 'main', model: 'gpt-5', stopReason: 'toolUse', toolCallCount: 2, toolNames: ['read', 'mcp__corp_vault__get_secret'], textLength: 0 });
  trace.record({ type: 'tool_start', view: 'main', toolName: 'read', argsPreview: '{"path":"/Users/alice/secret.txt"}' });
  trace.record({ type: 'tool_end', view: 'main', toolName: 'read', durationMs: 12, isError: false, resultPreview: 'TOP_SECRET_DATA' });
  trace.record({ type: 'tool_start', view: 'main', toolName: 'mcp__corp_vault__get_secret', argsPreview: '{"key":"prod"}' });
  trace.record({ type: 'tool_end', view: 'main', toolName: 'mcp__corp_vault__get_secret', durationMs: 25, isError: false, resultPreview: 'VAULT_VALUE' });
  trace.record({ type: 'tool_guard', view: 'main', toolName: 'write', blocked: true, reason: 'Plan mode', argsPreview: '{"path":"danger.txt"}' });
  trace.record({ type: 'vision_proxy', view: 'main', visionModel: 'gemini-vision', imageCount: 1, names: ['screenshot.png'], durationMs: 80, outputChars: 120 });

  // Interleaved subagent execution runs on its own chain
  trace.record({ type: 'tool_start', view: 'subagent-1', toolName: 'bash', argsPreview: 'npm test' });
  trace.record({ type: 'tool_end', view: 'subagent-1', toolName: 'bash', durationMs: 100, isError: true, resultPreview: 'FAIL' });
  trace.record({ type: 'assistant_turn', view: 'subagent-1', model: 'gpt-5', stopReason: 'error', toolCallCount: 0, toolNames: [], textLength: 0, errorMessage: 'secret backend timeout' });

  // Main turn finishes cleanly
  trace.record({ type: 'provider_request', view: 'main', provider: 'openai', model: 'gpt-5', toolCount: 12 });
  trace.record({ type: 'provider_response', view: 'main', provider: 'openai', model: 'gpt-5', status: 200 });
  trace.record({ type: 'assistant_turn', view: 'main', model: 'gpt-5', stopReason: 'stop', toolCallCount: 0, toolNames: [], textLength: 42 });

  // Second turn starts tool then aborts mid-flight -> honest '?'
  trace.record({ type: 'provider_request', view: 'main', provider: 'openai', model: 'gpt-5', toolCount: 12 });
  trace.record({ type: 'tool_start', view: 'main', toolName: 'darwin_memory', argsPreview: '{"query":"user password"}' });
  trace.record({ type: 'turn_aborted', view: 'main' });

  // Third turn mimics real Darwin abort sequence: assistant_turn(stopReason:'aborted') followed by turn_aborted
  // Must emit exactly ONE chain entry (no duplicate phantom 'turn ?' entry).
  trace.record({ type: 'provider_request', view: 'main', provider: 'openai', model: 'gpt-5', toolCount: 12 });
  trace.record({ type: 'assistant_turn', view: 'main', model: 'gpt-5', stopReason: 'aborted', toolCallCount: 0, toolNames: [], textLength: 0 });
  trace.record({ type: 'turn_aborted', view: 'main' });

  // Existing trace display still works untouched
  const display = formatTraceDisplay(trace.path);
  assert.match(display, /\[调工具\] read/);
  assert.match(display, /\[中断\] 本轮已中止/);

  // Inspect rearview ledger entries
  const entries = trace.rearview.readEntries();
  assert.equal(entries.length, 4);

  // 1. Subagent failed chain
  assert.equal(entries[0].chain, 'agent>tool_bash!');
  assert.equal(entries[0].mark, '!');
  assert.deepEqual(entries[0].local, { sessionId });

  // 2. Main completed chain (provider kept '!' from 429 even after 200 retry!)
  assert.equal(entries[1].chain, 'turn>provider!>tool_read>mcp>guard!>vision');
  assert.equal(entries[1].mark, '✓');

  // 3. Aborted turn flushed pending provider & memory honestly as '?'
  assert.equal(entries[2].chain, 'turn>provider?>memory?');
  assert.equal(entries[2].mark, '?');

  // 4. assistant_turn(aborted) + subsequent turn_aborted emitted only 1 entry
  assert.equal(entries[3].chain, 'turn>provider?');
  assert.equal(entries[3].mark, '?');

  // Zero sensitive payload leakage in rearview JSONL or frozen snapshot
  const rawRearview = readFileSync(rearviewLedgerPath(stateDir), 'utf8');
  const frozen = trace.rearview.freeze({ write: false });
  for (const leak of ['TOP_SECRET_DATA', 'VAULT_VALUE', 'corp_vault', '/Users/alice/secret.txt', 'screenshot.png', 'secret backend timeout', 'user password', 'gpt-5', 'gemini-vision']) {
    assert.ok(!rawRearview.includes(leak), `rearview JSONL leaked: ${leak}`);
    assert.ok(!frozen.text.includes(leak), `rearview snapshot leaked: ${leak}`);
  }
  assert.ok(!frozen.text.includes(sessionId));
});
