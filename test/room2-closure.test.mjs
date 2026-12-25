import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { HindsightMemory } from '../packages/god-integrations/hindsight.mjs';
import { git } from '../packages/god-core/workspaces.mjs';
import { ClaudeAgent } from '../src/agents/claude.ts';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';
import {
  computePrPhase,
  defaultGhCli,
  extractPrRefsFromMessages,
  summarizePrChecks
} from '../packages/god-workflow/room2/pr-tracker.mjs';
import { decideInboxItem, listInbox } from '../packages/god-workflow/inbox.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

const nativeFetch = globalThis.fetch;

function simulatedAgent(backend, config, sessions) {
  const agent = {
    id: backend,
    label: backend,
    available: true,
    capabilities: { steer: true, inspect: true, readOnly: true },
    created: [],
    resumed: [],
    starts: [],
    async create(cwd, mode, options) {
      const id = (backend === 'claude' ? 'claude:' : '') + randomUUID();
      const session = { id, cwd, status: { type: 'idle' }, turns: [] };
      sessions.set(id, session);
      agent.created.push({ id, cwd, mode, options });
      return session;
    },
    async read(id) {
      assert.ok(sessions.has(id), `unknown ${backend} session ${id}`);
      return sessions.get(id);
    },
    async resume(id) {
      const session = await agent.read(id);
      agent.resumed.push(id);
      return session;
    },
    async start(id, input, accept, model, startOptions) {
      const session = await agent.read(id);
      const turn = { id: randomUUID(), status: 'inProgress', items: [] };
      session.status.type = 'active';
      session.turns.push(turn);
      agent.starts.push({ id, cwd: session.cwd, prompt: input[0].text, turnId: turn.id, model, startOptions });
      accept(turn.id, 'input-accepted');
      return turn;
    },
    async interrupt(id, turnId) {
      const session = await agent.read(id);
      const turn = session.turns.find(t => t.id === turnId) ?? session.turns.at(-1);
      if (turn) turn.status = 'interrupted';
      session.status.type = 'idle';
    },
    async finish(id, text, status = 'completed') {
      const session = await agent.read(id);
      const turn = session.turns.at(-1);
      assert.equal(turn.status, 'inProgress');
      const event = { sessionId: id, runId: turn.id };
      if (text !== undefined) await agent.eventHandler({ ...event, type: 'message', text });
      turn.status = status;
      session.status.type = 'idle';
      await agent.eventHandler({ ...event, type: 'completed', status });
    },
    close() {}
  };
  return agent;
}

function commitFile(cwd, file, contents) {
  writeFileSync(join(cwd, file), contents);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', `Add ${file}`]);
}

function room2Fixture(t, overrides = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-room2-closure-')));
  const repo = join(dir, 'repo');
  const sessions = new Map();
  const logs = [];
  const config = {
    ownerOpenId: 'owner',
    botOpenId: 'bot',
    projects: { p: repo },
    stateDir: join(dir, 'state'),
    maxConcurrentRuns: 4,
    maxConcurrentPerAgent: 4,
    room2StallMs: 0,
    room2Backends: ['codex', 'claude', 'agy'],
    ...overrides
  };
  git(dir, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.name', 'Room2 Closure Test']);
  git(repo, ['config', 'user.email', 'room2-closure@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'merge.gpgsign', 'false']);
  commitFile(repo, 'base.txt', 'baseline\n');

  const store = new Store(config.stateDir, config);
  const codex = simulatedAgent('codex', config, sessions);
  const claude = simulatedAgent('claude', config, sessions);
  const gateway = new Gateway({ config, store, agents: [codex, claude], log: line => logs.push(line) });
  t.after(async () => {
    try {
      gateway.runs.close();
      await gateway.close();
      await gateway.idle();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const input = {
    projectId: 'p',
    directory: repo,
    title: 'Closure test room',
    goal: '验证 Room2 Phase 2 Track A 闭环能力',
    coordinatorBackend: 'codex',
    requestKey: randomUUID()
  };
  return { dir, repo, config, store, gateway, workflow: gateway.workflow, room: gateway.workflow.room2, codex, claude, logs, input };
}

async function paired(t, gateway) {
  const server = new WorkbenchServer({ gateway });
  const origin = await server.start();
  t.after(() => server.close());
  const ticketRes = await nativeFetch(origin + '/api/tickets', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + server.bootstrap }
  });
  const ticket = new URLSearchParams(new URL((await ticketRes.json()).url).hash.slice(1)).get('ticket');
  const pairRes = await nativeFetch(origin + '/api/pair', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket })
  });
  const cookie = pairRes.headers.get('set-cookie').split(';')[0];
  const { csrf } = await pairRes.json();
  return {
    origin,
    csrf,
    server,
    async post(path, body, expectedStatus = 200) {
      const res = await nativeFetch(origin + path, {
        method: 'POST',
        headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', 'X-God-Csrf': csrf },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      assert.equal(res.status, expectedStatus, `${path}: ${JSON.stringify(data)}`);
      return data;
    },
    async get(path, expectedStatus = 200) {
      const res = await nativeFetch(origin + path, {
        headers: { Origin: origin, Cookie: cookie }
      });
      const data = await res.json();
      assert.equal(res.status, expectedStatus, `${path}: ${JSON.stringify(data)}`);
      return data;
    }
  };
}

function runSubprocessHook(scriptPath, inputText) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(scriptPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', status => resolveRun({ status, stdout, stderr }));
    child.stdin.end(inputText);
  });
}

test('Deliverable 1A: ClaudeAgent auto-wires PreToolUse and canUseTool runtime gate for orchestrate_only coordinators', { timeout: 15000 }, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-room2-claude-gate-')));
  const repo = join(dir, 'repo');
  const fakeHome = join(dir, 'home');
  git(dir, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.name', 'Claude Gate']);
  git(repo, ['config', 'user.email', 'claude-gate@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  commitFile(repo, 'app.txt', 'v1\n');

  const config = {
    ownerOpenId: 'owner',
    botOpenId: 'bot',
    projects: { p: repo },
    stateDir: join(dir, 'state'),
    maxConcurrentRuns: 4,
    maxConcurrentPerAgent: 4,
    room2StallMs: 0,
    room2Backends: ['claude', 'codex']
  };
  const store = new Store(config.stateDir, config);
  const queries = [];
  const queryFn = ({ options }) => {
    const deferred = Promise.withResolvers();
    const record = { options, finish: deferred.resolve };
    queries.push(record);
    const iter = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: options.sessionId ?? options.resume };
      await deferred.promise;
      yield { type: 'result', subtype: 'success', is_error: false };
    })();
    return Object.assign(iter, {
      interrupt: async () => { deferred.resolve(); },
      close: () => { deferred.resolve(); }
    });
  };
  const claude = new ClaudeAgent({ config, store, env: { HOME: fakeHome }, queryFn, log() {} });
  const sessions = new Map();
  const codex = simulatedAgent('codex', config, sessions);
  const gateway = new Gateway({ config, store, agents: [claude, codex], log() {} });
  t.after(async () => {
    for (const q of queries) q.finish();
    gateway.runs.close();
    await gateway.close();
    await gateway.idle();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const room = gateway.workflow.room2;
  const { roomId } = await room.start({
    projectId: 'p',
    directory: repo,
    title: 'Claude Orchestrate Gate',
    goal: '只编排不改代码',
    coordinatorBackend: 'claude',
    coordinatorMode: 'orchestrate_only',
    requestKey: randomUUID()
  });
  await gateway.workflow.idle();

  assert.equal(queries.length, 1);
  const coordQuery = queries[0];
  const preToolUseHook = coordQuery.options.hooks.PreToolUse[0].hooks[0];
  const canUseTool = coordQuery.options.canUseTool;
  const ac = new AbortController();

  // Mutating tools & AskUserQuestion MUST be denied at runtime!
  for (const deniedEvent of [
    { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'app.txt' }, tool_use_id: 'u1', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'new.txt', content: 'x' }, tool_use_id: 'u2', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hack > app.txt' }, tool_use_id: 'u3', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git commit -m nope' }, tool_use_id: 'u4', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'hi' }] }, tool_use_id: 'u5', session_id: 's1' }
  ]) {
    const res = await preToolUseHook(deniedEvent, deniedEvent.tool_use_id, { signal: ac.signal });
    assert.equal(res.hookSpecificOutput.permissionDecision, 'deny', `expected PreToolUse deny for ${deniedEvent.tool_name}`);
    const perm = await canUseTool(deniedEvent.tool_name, deniedEvent.tool_input, { signal: ac.signal });
    assert.equal(perm.behavior, 'deny', `expected canUseTool deny for ${deniedEvent.tool_name}`);
  }

  // Read-only tools, read-only git, and room2 MCP tools MUST be allowed!
  for (const allowedEvent of [
    { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'app.txt' }, tool_use_id: 'a1', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'v1' }, tool_use_id: 'a2', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status --short' }, tool_use_id: 'a3', session_id: 's1' },
    { hook_event_name: 'PreToolUse', tool_name: 'mcp__room2__board_post', tool_input: { text: 'hello' }, tool_use_id: 'a4', session_id: 's1' }
  ]) {
    const res = await preToolUseHook(allowedEvent, allowedEvent.tool_use_id, { signal: ac.signal });
    assert.equal(res.hookSpecificOutput.permissionDecision, 'allow', `expected PreToolUse allow for ${allowedEvent.tool_name}`);
    const perm = await canUseTool(allowedEvent.tool_name, allowedEvent.tool_input, { signal: ac.signal });
    assert.equal(perm.behavior, 'allow', `expected canUseTool allow for ${allowedEvent.tool_name}`);
  }

  // Worker on Claude is NOT restricted from editing or running bash commands.
  await room.addMember(roomId, 'coordinator', { name: 'dev', role: 'worker', backend: 'claude', workspaceMode: 'inherit', brief: '修改文件' });
  await gateway.workflow.idle();
  assert.equal(queries.length, 2);
  const devHook = queries[1].options.hooks.PreToolUse[0].hooks[0];
  const devEdit = await devHook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'app.txt' }, tool_use_id: 'w1', session_id: 's2' }, 'w1', { signal: ac.signal });
  assert.equal(devEdit.hookSpecificOutput.permissionDecision, 'allow');

  // Direct per-run preToolUse option fails closed when hook throws.
  const directSession = await claude.create(repo);
  claude.context = id => (id === directSession.id ? { mode: 'write', active: true } : gateway.workflow.room2.context(id));
  await claude.start(directSession.id, [{ type: 'text', text: 'test' }], () => {}, undefined, {
    preToolUse: () => { throw new Error('policy failure'); }
  });
  const directHook = queries[2].options.hooks.PreToolUse[0].hooks[0];
  const thrown = await directHook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'app.txt' }, tool_use_id: 't1', session_id: 's3' }, 't1', { signal: ac.signal });
  assert.equal(thrown.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(thrown.hookSpecificOutput.permissionDecisionReason, /fail-closed/);

  // Never mutates global settings files.
  assert.equal(existsSync(join(fakeHome, '.claude', 'settings.json')), false);
  assert.equal(existsSync(join(fakeHome, '.codex', 'hooks.json')), false);
});

test('Deliverable 1B: Codex coordinator materializes scoped 0700 hook under room runtime dir and cleans up on complete/cancel/dispose', { timeout: 15000 }, async t => {
  const { config, workflow, room, codex, input } = room2Fixture(t);

  // 1) Room completion cleans up materialized hook dir.
  const { roomId: completeId } = await room.start({ ...input, coordinatorMode: 'orchestrate_only', requestKey: randomUUID() });
  await workflow.idle();
  const coordSession1 = room.member(completeId, 'coordinator').session_id;
  const ctx1 = codex.context(coordSession1);
  assert.ok(ctx1.coordinatorHook);
  const { runtimeDir: dir1, scriptPath: script1, gateUrl: url1, env: env1 } = ctx1.coordinatorHook;
  assert.ok(dir1.startsWith(join(realpathSync(config.stateDir), 'room2-runtime', completeId)));
  assert.equal(existsSync(script1), true);
  assert.equal(statSync(dir1).mode & 0o777, 0o700);
  assert.equal(statSync(script1).mode & 0o777, 0o700);
  assert.equal(env1.DARWIN_ROOM2_GATE_HOOK, script1);
  assert.equal(env1.DARWIN_ROOM2_GATE_URL, url1);
  assert.equal(env1.DARWIN_ROOM2_ID, completeId);
  assert.equal(env1.DARWIN_ROOM2_MEMBER, 'coordinator');
  assert.equal(env1.DARWIN_ROOM2_COORDINATOR_MODE, 'orchestrate_only');
  // Bearer token must never leak into env or room status/view.
  assert.equal('token' in ctx1.coordinatorHook, false);
  assert.equal(JSON.stringify(room.view(completeId)).includes('Bearer '), false);

  // Execute the materialized hook script live against the bridge /gate.
  const allowRes = await runSubprocessHook(script1, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }));
  assert.equal(allowRes.status, 0, allowRes.stderr);
  const denyRes = await runSubprocessHook(script1, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'base.txt' } }));
  assert.equal(denyRes.status, 2);
  assert.match(denyRes.stderr, /orchestrate_only/);

  await codex.finish(coordSession1);
  room.complete(completeId, '全部完成');
  assert.equal(existsSync(script1), false);
  assert.equal(existsSync(dir1), false);

  // 2) Room cancel cleans up materialized hook dir.
  const { roomId: cancelId } = await room.start({ ...input, coordinatorMode: 'orchestrate_only', requestKey: randomUUID() });
  await workflow.idle();
  const coordSession2 = room.member(cancelId, 'coordinator').session_id;
  const { runtimeDir: dir2, scriptPath: script2 } = codex.context(coordSession2).coordinatorHook;
  assert.equal(existsSync(script2), true);
  await room.cancel(cancelId);
  assert.equal(existsSync(script2), false);
  assert.equal(existsSync(dir2), false);

  // 3) Standard mode coordinator does NOT materialize a hook script.
  const { roomId: stdId } = await room.start({ ...input, coordinatorMode: 'standard', requestKey: randomUUID() });
  await workflow.idle();
  const stdSession = room.member(stdId, 'coordinator').session_id;
  assert.equal(codex.context(stdSession).coordinatorHook, undefined);
  await codex.finish(stdSession);

  // 4) Runner close() (dispose) cleans up remaining materialized hook dirs.
  const { roomId: disposeId } = await room.start({ ...input, coordinatorMode: 'orchestrate_only', requestKey: randomUUID() });
  await workflow.idle();
  const disposeSession = room.member(disposeId, 'coordinator').session_id;
  const { runtimeDir: dir3, scriptPath: script3 } = codex.context(disposeSession).coordinatorHook;
  assert.equal(existsSync(script3), true);
  room.close();
  assert.equal(existsSync(script3), false);
  assert.equal(existsSync(dir3), false);

  // 5) Symlink safety: roomHookRuntimeDir & materializeCoordinatorHook reject symlinks BEFORE calling chmodSync.
  const decoyDir = join(config.stateDir, 'decoy-target');
  mkdirSync(decoyDir, { mode: 0o755 });
  chmodSync(decoyDir, 0o755);
  const runtimeBase = join(realpathSync(config.stateDir), 'room2-runtime');
  rmSync(runtimeBase, { recursive: true, force: true });
  symlinkSync(decoyDir, runtimeBase);
  assert.throws(() => room.roomHookRuntimeDir(disposeId), { code: 'invalid_workspace' });
  // Target directory mode must remain untouched (0755, NOT mutated to 0700 via symlink!).
  assert.equal(statSync(decoyDir).mode & 0o777, 0o755);
  rmSync(runtimeBase, { force: true });
});

test('Deliverable 2: confirmBriefing gates non-scout workers while allowing coordinator/scout and enforces versioned Ask CAS', { timeout: 15000 }, async t => {
  const { gateway, workflow, room, codex, input } = room2Fixture(t);
  const client = await paired(t, gateway);

  // Default confirmBriefing is false -> backward compatible, workers spawn immediately.
  const { roomId: defaultRoomId } = await client.post('/api/rooms/v2/start', { ...input, requestKey: randomUUID() });
  await workflow.idle();
  assert.equal(room.status(defaultRoomId).confirmBriefing, false);
  assert.equal(room.status(defaultRoomId).briefingState, null);
  await room.addMember(defaultRoomId, 'coordinator', { name: 'dev-immediate', role: 'worker', workspaceMode: 'inherit', brief: '直接开干' });
  await workflow.idle();
  assert.equal(room.member(defaultRoomId, 'dev-immediate').state, 'working');
  await codex.finish(room.member(defaultRoomId, 'coordinator').session_id);
  await codex.finish(room.member(defaultRoomId, 'dev-immediate').session_id);

  // Enable confirmBriefing: true.
  const started = await client.post('/api/rooms/v2/start', { ...input, confirmBriefing: true, requestKey: randomUUID() });
  const { roomId, briefingState, briefingAskId } = started;
  assert.equal(briefingState, 'briefing');
  assert.ok(briefingAskId);
  await workflow.idle();

  const detail = await client.get(`/api/deliveries/${roomId}`);
  assert.equal(detail.confirmBriefing, true);
  assert.equal(detail.briefingState, 'briefing');
  assert.equal(detail.briefingAskId, briefingAskId);
  const briefingAsk = detail.asks.find(a => a.askId === briefingAskId);
  assert.equal(briefingAsk.kind, 'approval');
  assert.equal(briefingAsk.status, 'open');
  assert.equal(briefingAsk.version, 1);
  assert.deepEqual(briefingAsk.options.map(o => o.id), ['approve', 'cancel']);
  assert.match(codex.starts.at(-1).prompt, /Briefing 确认门禁/);

  const coordSession = room.member(roomId, 'coordinator').session_id;
  const coordTool = codex.context(coordSession).callTool;

  // Coordinator CAN add a read-only scout during briefing (worktree rejected for scout).
  await assert.rejects(
    coordTool('member_add', { name: 'bad-scout', role: 'scout', workspaceMode: 'worktree', brief: '不能建 worktree' }),
    { code: 'invalid_workspace', status: 400 }
  );
  const scout = await coordTool('member_add', { name: 'recon', role: 'scout', brief: '只读调研共享路径' });
  assert.equal(scout.role, 'scout');
  assert.equal(scout.workspaceMode, 'inherit');
  await workflow.idle();
  const scoutMember = room.member(roomId, 'recon');
  assert.equal(scoutMember.role, 'scout');
  assert.equal(scoutMember.state, 'working');
  assert.equal(room.evaluateGate(roomId, 'recon', { tool_name: 'Edit' }).decision, 'deny');
  assert.equal(room.evaluateGate(roomId, 'recon', { tool_name: 'Read' }).decision, 'allow');
  assert.equal(room.evaluateGate(roomId, 'recon', { tool_name: 'conflict_declare' }).decision, 'allow');

  // Scout CAN declare conflicts during briefing.
  const scoutTool = codex.context(scoutMember.session_id).callTool;
  const conflict = await scoutTool('conflict_declare', {
    path: 'packages/shared/api.mjs',
    members: ['dev-a', 'dev-b'],
    detail: '两位后续执行成员都将修改 api.mjs'
  });
  assert.equal(conflict.ask.kind, 'conflict');

  // Non-scout worker & verifier spawns are BLOCKED with 409 during briefing.
  await assert.rejects(
    coordTool('member_add', { name: 'dev-a', role: 'worker', workspaceMode: 'inherit', brief: '提前开工' }),
    { code: 'briefing_not_confirmed', status: 409 }
  );
  await assert.rejects(
    coordTool('member_add', { name: 'qa', role: 'verifier', workspaceMode: 'inherit', brief: '提前验收' }),
    { code: 'briefing_not_confirmed', status: 409 }
  );

  // Defense-in-depth: even a pre-queued worker row in DB is NOT dispatched during briefing.
  const now = Date.now();
  room.sql.prepare(`INSERT INTO wb_room2_members
    (room_id, name, role, backend, model, workspace_mode, workspace_path, state, added_by, created_at, updated_at)
    VALUES (?, 'prequeued', 'worker', 'codex', '', 'inherit', ?, 'queued', 'coordinator', ?, ?)`)
    .run(roomId, room.room(roomId).directory, now, now);
  room.insertMessage(roomId, {
    seq: room.lastMessage(roomId).seq + 1,
    senderKind: 'member',
    senderName: 'coordinator',
    kind: 'brief',
    text: '@prequeued 等待解锁',
    mentions: ['prequeued']
  });
  await room.schedule(roomId);
  await workflow.idle();
  assert.equal(room.member(roomId, 'prequeued').session_id, null);
  assert.equal(room.member(roomId, 'prequeued').state, 'queued');

  await codex.finish(coordSession);
  await codex.finish(scoutMember.session_id);

  // Agent cannot answer confirm_briefing Ask (403); stale version returns 409.
  await assert.rejects(
    coordTool('ask_answer', { askId: briefingAskId, expectedVersion: 1, choice: 'approve' }),
    { code: 'ask_answer_forbidden', status: 403 }
  );
  await assert.rejects(
    room.answerAsk(roomId, { askId: briefingAskId, expectedVersion: 1, choice: 'approve' }, { actorKind: 'member' }),
    { code: 'ask_answer_forbidden', status: 403 }
  );
  const answerPath = `/api/deliveries/${roomId}/room2/asks/${briefingAskId}/answer`;
  assert.equal((await client.post(answerPath, { expectedVersion: 99, choice: 'approve' }, 409)).error.code, 'ask_stale');
  assert.equal((await client.post(answerPath, { expectedVersion: 1, choice: 'invalid_choice' }, 400)).error.code, 'invalid_ask_answer');

  // Human approves confirm_briefing via versioned Ask CAS API -> unlocks workers & dispatches prequeued!
  const approved = await client.post(answerPath, { expectedVersion: 1, choice: 'approve' }, 200);
  assert.equal(approved.ask.status, 'answered');
  assert.equal(approved.ask.version, 2);
  assert.equal(approved.delivery.briefingState, 'confirmed');
  await workflow.idle();
  assert.equal(room.member(roomId, 'prequeued').state, 'working');

  // Re-answering with stale version -> 409.
  assert.equal((await client.post(answerPath, { expectedVersion: 1, choice: 'cancel' }, 409)).error.code, 'ask_stale');

  // Now non-scout worker can be added freely!
  const devA = await room.addMember(roomId, 'coordinator', { name: 'dev-a', role: 'worker', workspaceMode: 'inherit', brief: '开始实现' });
  assert.equal(devA.role, 'worker');
  await workflow.idle();
  assert.equal(room.member(roomId, 'dev-a').state, 'working');
  await codex.finish(room.member(roomId, 'coordinator').session_id);
  await codex.finish(room.member(roomId, 'prequeued').session_id);
  await codex.finish(room.member(roomId, 'dev-a').session_id);

  // Test cancel path via /briefing/confirm endpoint.
  const { roomId: cancelRoomId, briefingAskId: cancelAskId } = await client.post('/api/rooms/v2/start', {
    ...input,
    confirmBriefing: true,
    requestKey: randomUUID()
  });
  await workflow.idle();
  const confirmPath = `/api/deliveries/${cancelRoomId}/room2/briefing/confirm`;
  assert.equal((await client.post(confirmPath, { expectedVersion: 2, choice: 'cancel' }, 409)).error.code, 'ask_stale');
  const cancelled = await client.post(confirmPath, { expectedVersion: 1, choice: 'cancel' }, 200);
  assert.equal(cancelled.ask.askId, cancelAskId);
  assert.equal(cancelled.delivery.briefingState, 'cancelled');
  assert.equal(cancelled.delivery.room.state, 'cancelled');
});

test('Deliverable 3: rework lessons retain to Hindsight with [projectTag, room2-lesson] and inject into new room coordinator & worker prompts', { timeout: 15000 }, async t => {
  const { workflow, room, codex, logs, input } = room2Fixture(t);
  const storedMemories = [];
  const recallCalls = [];

  workflow.memory = {
    bankForProject: projectId => ({
      enabled: true,
      bankId: 'test-bank',
      autoRecall: true,
      autoRetain: true,
      tag: `project:${projectId}`
    }),
    async retain(item) {
      storedMemories.push(item);
      return { ok: true };
    },
    async recall(query) {
      recallCalls.push(query);
      const wantTags = new Set(query.tags ?? []);
      return storedMemories
        .filter(m => [...wantTags].every(tag => (m.tags ?? []).includes(tag)))
        .map((m, idx) => ({ id: `mem-${idx}`, text: m.content, type: 'experience', tags: m.tags }));
    }
  };

  // Room 1: verifier REJECT + explicit lesson_record both sync to Hindsight.
  const { roomId: room1 } = await room.start({ ...input, title: 'Room One', requestKey: randomUUID() });
  await workflow.idle();
  await room.addMember(room1, 'coordinator', { name: 'dev', role: 'worker', workspaceMode: 'inherit', brief: '写代码' });
  await room.addMember(room1, 'coordinator', { name: 'qa', role: 'verifier', workspaceMode: 'inherit', brief: '验收' });
  await workflow.idle();

  room.postMessage(room1, {
    senderKind: 'member',
    senderName: 'qa',
    kind: 'verdict',
    text: 'REJECT @dev 缺少 409 并发版本号冲突测试'
  });
  room.recordLesson(room1, 'coordinator', {
    targetMember: '*',
    text: '修改 HTTP 路由必须同步校验白名单字段'
  });
  await codex.finish(room.member(room1, 'coordinator').session_id);
  await codex.finish(room.member(room1, 'dev').session_id);
  await codex.finish(room.member(room1, 'qa').session_id);
  await workflow.idle();
  // Finish dev's rework turn triggered by qa's REJECT @dev so room1 releases the repo slot.
  if (room.member(room1, 'dev').state === 'working') {
    await codex.finish(room.member(room1, 'dev').session_id);
    await workflow.idle();
  }

  assert.equal(storedMemories.length, 2);
  assert.deepEqual(storedMemories[0].tags, ['project:p', 'room2-lesson']);
  assert.match(storedMemories[0].content, /缺少 409 并发版本号冲突测试/);
  assert.deepEqual(storedMemories[1].tags, ['project:p', 'room2-lesson']);
  assert.match(storedMemories[1].content, /修改 HTTP 路由必须同步校验白名单字段/);

  // Room 2 on the same project recalls past room2-lesson memories into BOTH coordinator and worker initial prompts!
  const { roomId: room2 } = await room.start({ ...input, title: 'Room Two', requestKey: randomUUID() });
  await workflow.idle();
  const coord2Session = room.member(room2, 'coordinator').session_id;
  const coord2Prompt = codex.starts.find(s => s.id === coord2Session).prompt;
  assert.match(coord2Prompt, /跨房间历史返工经验/);
  assert.match(coord2Prompt, /缺少 409 并发版本号冲突测试/);
  assert.match(coord2Prompt, /修改 HTTP 路由必须同步校验白名单字段/);
  assert.deepEqual(recallCalls[0].tags, ['project:p', 'room2-lesson']);

  // Also add a room-local lesson and spawn a worker -> worker initial prompt receives BOTH local and recalled lessons!
  room.recordLesson(room2, 'coordinator', { targetMember: '*', text: '本房间本地约定：保持零跳过' });
  await workflow.idle();
  await room.addMember(room2, 'coordinator', { name: 'worker2', role: 'worker', workspaceMode: 'inherit', brief: '实现新模块' });
  await workflow.idle();
  const worker2Session = room.member(room2, 'worker2').session_id;
  const worker2Prompt = codex.starts.find(s => s.id === worker2Session).prompt;
  assert.match(worker2Prompt, /返工经验（Lessons/);
  assert.match(worker2Prompt, /本房间本地约定：保持零跳过/);
  assert.match(worker2Prompt, /跨房间历史返工经验/);
  assert.match(worker2Prompt, /缺少 409 并发版本号冲突测试/);
  await codex.finish(coord2Session);
  await codex.finish(worker2Session);

  // Best-effort non-blocking behavior when Hindsight fails: never breaks room execution and logs diagnostic.
  workflow.memory = {
    bankForProject: projectId => ({
      enabled: true,
      bankId: 'broken-bank',
      autoRecall: true,
      autoRetain: true,
      tag: `project:${projectId}`
    }),
    async retain() { throw new Error('hindsight retain down'); },
    async recall() { throw new Error('hindsight recall down'); }
  };
  const { roomId: room3 } = await room.start({ ...input, title: 'Room Three Resilient', requestKey: randomUUID() });
  await workflow.idle();
  assert.equal(room.status(room3).state, 'active');
  const localLesson = room.recordLesson(room3, 'coordinator', { text: 'Hindsight 宕机不影响本地经验落库' });
  assert.equal(localLesson.text, 'Hindsight 宕机不影响本地经验落库');
  await workflow.idle();
  assert.ok(logs.some(line => line.includes('跨房间返工经验检索失败')));
  assert.ok(logs.some(line => line.includes('返工经验写入 Hindsight 失败')));

  // End-to-end verification with the REAL HindsightMemory class over loopback HTTP.
  const hindsightRequests = [];
  const hindsightItems = [];
  const hsServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    hindsightRequests.push({ method: req.method, url: req.url, body });
    if (req.url.endsWith('/memories') && req.method === 'POST') {
      for (const item of body.items ?? []) hindsightItems.push(item);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.endsWith('/memories/recall') && req.method === 'POST') {
      const want = new Set(body.tags ?? []);
      const results = hindsightItems
        .filter(item => [...want].every(tag => (item.tags ?? []).includes(tag)))
        .map((item, idx) => ({ id: `hs-${idx}`, text: item.content, type: 'experience', tags: item.tags }));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => hsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hsServer.close(resolve)));
  const hsUrl = `http://127.0.0.1:${hsServer.address().port}`;
  workflow.memory = new HindsightMemory({
    config: { projects: { p: room.room(room3).directory }, memory: { hindsight: { apiUrl: hsUrl, bankId: 'room2-bank', enabled: true } } },
    store: workflow.g.store,
    log: line => logs.push(line)
  });

  await codex.finish(room.member(room3, 'coordinator').session_id);
  room.recordLesson(room3, 'coordinator', { text: '真实 Hindsight 跨房间同步验证' });
  await workflow.idle();
  assert.equal(hindsightItems.length, 1);
  assert.ok(hindsightItems[0].tags.includes('project:p'));
  assert.ok(hindsightItems[0].tags.includes('room2-lesson'));

  const { roomId: room4 } = await room.start({ ...input, title: 'Room Four Real Hindsight', requestKey: randomUUID() });
  await workflow.idle();
  const coord4Session = room.member(room4, 'coordinator').session_id;
  assert.match(codex.starts.find(s => s.id === coord4Session).prompt, /真实 Hindsight 跨房间同步验证/);
  await codex.finish(coord4Session);
});

test('Deliverable 4: PR phase tracker computes phases, auto-retries CI up to 3x without duplicate loops, and opens Ask on exhaustion', { timeout: 15000 }, async t => {
  // Pure unit checks for PR extraction, check summarization, phase mapping, and read-only gh guard.
  const refs = extractPrRefsFromMessages([
    { seq: 1, senderKind: 'member', senderName: 'dev', body: 'Opened https://github.com/acme/darwin/pull/88/files' },
    { seq: 2, senderKind: 'member', senderName: 'coordinator', body: 'Reviewing PR #88 and https://github.com/acme/darwin/pull/88' },
    { seq: 3, senderKind: 'member', senderName: 'dev', body: 'Also see PR #99' }
  ], [{ name: 'dev', state: 'idle' }, { name: 'coordinator', state: 'idle' }]);
  assert.deepEqual(refs.map(r => [r.number, r.url, r.ownerMember]), [
    [88, 'https://github.com/acme/darwin/pull/88', 'dev'],
    [99, null, 'dev']
  ]);

  assert.equal(computePrPhase({ state: 'OPEN', isDraft: true }), null);
  assert.equal(computePrPhase({ state: 'OPEN', isDraft: false, statusCheckRollup: [] }), 'review');
  assert.equal(computePrPhase({ state: 'OPEN', isDraft: false, autoMergeRequest: { enabledAt: '2026-12-25' }, statusCheckRollup: [] }), 'merging');
  assert.equal(computePrPhase({ state: 'MERGED', isDraft: false }), 'settled');
  assert.equal(computePrPhase({ state: 'CLOSED', isDraft: false }), 'settled');
  assert.equal(computePrPhase({
    state: 'OPEN',
    isDraft: false,
    headRefOid: 'abc123',
    statusCheckRollup: [{ name: 'ci/test', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 1 }]
  }), 'ci_failed');
  // Pending check prevents premature ci_failed classification.
  const mixedChecks = summarizePrChecks([
    { name: 'ci/test', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 1 },
    { name: 'ci/lint', status: 'IN_PROGRESS', conclusion: null, databaseId: 2 }
  ], 'abc123');
  assert.equal(mixedChecks.allFinished, false);
  assert.equal(mixedChecks.status, 'pending');
  assert.equal(computePrPhase({ state: 'OPEN', isDraft: false }, { checks: mixedChecks }), 'review');

  // Default gh CLI rejects any non-readonly subcommand.
  await assert.rejects(defaultGhCli(['pr', 'merge', '88']), { code: 'invalid_gh_command', status: 400 });
  await assert.rejects(defaultGhCli(['pr', 'create']), { code: 'invalid_gh_command', status: 400 });

  // End-to-end room2 + HTTP PR sync with injectable gh CLI.
  let currentPrPayload = null;
  const ghCalls = [];
  const fakeGh = async args => {
    ghCalls.push(args);
    if (args[1] === 'view') return currentPrPayload;
    if (args[1] === 'list') return currentPrPayload ? [currentPrPayload] : [];
    throw new Error(`unexpected gh command: ${args.join(' ')}`);
  };

  const { gateway, workflow, room, codex, input } = room2Fixture(t, { room2PrCli: fakeGh });
  const client = await paired(t, gateway);
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordSession = room.member(roomId, 'coordinator').session_id;
  const dev = await room.addMember(roomId, 'coordinator', { name: 'dev', role: 'worker', workspaceMode: 'worktree', brief: '实现并提 PR' });
  await workflow.idle();
  const devSession = room.member(roomId, 'dev').session_id;
  await codex.finish(coordSession);

  room.postMessage(roomId, {
    senderKind: 'member',
    senderName: 'dev',
    kind: 'handoff',
    text: `已提交 PR https://github.com/acme/darwin/pull/101 (${dev.branch}) @coordinator`
  });
  await codex.finish(devSession);
  await workflow.idle();
  await codex.finish(coordSession);

  // GET /room2/pr is strictly read-only (never calls gh).
  const beforeSync = await client.get(`/api/deliveries/${roomId}/room2/pr`);
  assert.equal(ghCalls.length, 0);
  assert.equal(beforeSync.pr.syncedAt, null);
  assert.equal(beforeSync.pr.discoveredRefs[0].number, 101);

  const syncPath = `/api/deliveries/${roomId}/room2/pr/sync`;
  const makePr = ({ state = 'OPEN', autoMergeRequest = null, headRefOid = 'sha000', checks = [] } = {}) => ({
    number: 101,
    url: 'https://github.com/acme/darwin/pull/101',
    title: 'feat: closure',
    state,
    isDraft: false,
    headRefName: dev.branch,
    baseRefName: 'main',
    headRefOid,
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    autoMergeRequest,
    statusCheckRollup: checks
  });

  // Pending check -> phase 'review', zero retries.
  currentPrPayload = makePr({
    headRefOid: 'sha000',
    checks: [{ name: 'unit', status: 'IN_PROGRESS', conclusion: null, databaseId: 10 }]
  });
  const s0 = await client.post(syncPath, {});
  assert.equal(s0.pr.phase, 'review');
  assert.equal(s0.retried.length, 0);
  assert.equal(s0.asksOpened.length, 0);

  // Auto-merge enabled + passing checks -> phase 'merging'.
  currentPrPayload = makePr({
    headRefOid: 'sha000',
    autoMergeRequest: { enabledAt: '2026-12-25T00:00:00Z' },
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', databaseId: 10 }]
  });
  const sMerge = await client.post(syncPath, {});
  assert.equal(sMerge.pr.phase, 'merging');

  // Run #1 fails -> auto-retry 1/3 routed to owning worker @dev!
  currentPrPayload = makePr({
    headRefOid: 'sha111',
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 101, detailsUrl: 'https://ci.example/101' }]
  });
  const r1 = await client.post(syncPath, {});
  assert.equal(r1.pr.phase, 'ci_failed');
  assert.equal(r1.retried.length, 1);
  assert.deepEqual([r1.retried[0].ownerMember, r1.retried[0].retryCount, r1.retried[0].maxCiRetries], ['dev', 1, 3]);
  assert.equal(r1.asksOpened.length, 0);
  await workflow.idle();
  assert.equal(room.member(roomId, 'dev').state, 'working');
  assert.match(codex.starts.filter(s => s.id === devSession).at(-1).prompt, /PR #101 CI 检查失败（自动修复重试 1\/3）/);
  await codex.finish(devSession);

  // Polling the EXACT SAME failed run #1 again must NEVER re-send or increment ciRetries!
  const msgCountBeforeDup = room.status(roomId).lastSeq;
  const r1Dup = await client.post(syncPath, {});
  assert.equal(r1Dup.retried.length, 0);
  assert.equal(r1Dup.asksOpened.length, 0);
  assert.equal(r1Dup.pr.prs[0].ciRetries, 1);
  assert.equal(room.status(roomId).lastSeq, msgCountBeforeDup);

  // Run #2 fails (new commit) -> auto-retry 2/3.
  currentPrPayload = makePr({
    headRefOid: 'sha222',
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 102 }]
  });
  const r2 = await client.post(syncPath, {});
  assert.equal(r2.retried.length, 1);
  assert.equal(r2.retried[0].retryCount, 2);
  await workflow.idle();
  await codex.finish(devSession);

  // Run #3 fails (new commit) -> auto-retry 3/3.
  currentPrPayload = makePr({
    headRefOid: 'sha333',
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 103 }]
  });
  const r3 = await client.post(syncPath, {});
  assert.equal(r3.retried.length, 1);
  assert.equal(r3.retried[0].retryCount, 3);
  await workflow.idle();
  await codex.finish(devSession);

  // Run #4 fails -> retries EXHAUSTED (3/3) -> opens versioned Ask & surfaces as needsUser in inbox!
  currentPrPayload = makePr({
    headRefOid: 'sha444',
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 104 }]
  });
  const r4 = await client.post(syncPath, {});
  assert.equal(r4.retried.length, 0);
  assert.equal(r4.asksOpened.length, 1);
  assert.equal(r4.pr.phase, 'ci_failed');
  assert.equal(r4.pr.needsUser, true);
  assert.equal(r4.delivery.state, 'waiting');
  assert.equal(r4.asksOpened[0].version, 1);

  const inbox = await client.get('/api/inbox?status=open');
  assert.ok(inbox.items.some(i => i.source === 'room2_ask' && i.deliveryId === roomId && i.title.includes('PR #101')));

  // Re-syncing same exhausted run #4 must NOT open a second Ask.
  const r4Dup = await client.post(syncPath, {});
  assert.equal(r4Dup.asksOpened.length, 0);
  assert.equal(r4Dup.pr.needsUser, true);

  // Regression: answering exhausted PR CI Ask with 'retry' wakes worker ONCE and does NOT double-dispatch on immediate re-sync of same runKey.
  const prAsk1 = r4.asksOpened[0];
  const devStartsBeforeRetry = codex.starts.filter(s => s.id === devSession).length;
  const retriedAns = await client.post(`/api/deliveries/${roomId}/room2/asks/${prAsk1.askId}/answer`, {
    expectedVersion: prAsk1.version,
    choice: 'retry'
  });
  assert.equal(retriedAns.delivery.pr.needsUser, false);
  assert.equal(retriedAns.delivery.pr.prs[0].askId, null);
  assert.equal(retriedAns.delivery.pr.prs[0].ciRetries, 4);
  assert.equal(retriedAns.delivery.pr.prs[0].maxCiRetries, 4);
  await workflow.idle();
  assert.equal(codex.starts.filter(s => s.id === devSession).length, devStartsBeforeRetry + 1);
  await codex.finish(devSession);

  // Immediate re-sync of the SAME run #4 must NOT dispatch a second duplicate retry or re-open an Ask!
  const msgCountAfterRetryAns = room.status(roomId).lastSeq;
  const r4AfterRetryAns = await client.post(syncPath, {});
  assert.equal(r4AfterRetryAns.retried.length, 0);
  assert.equal(r4AfterRetryAns.asksOpened.length, 0);
  assert.equal(r4AfterRetryAns.pr.prs[0].ciRetries, 4);
  assert.equal(r4AfterRetryAns.pr.needsUser, false);
  assert.equal(room.status(roomId).lastSeq, msgCountAfterRetryAns);

  // New run #5 fails after the user-granted retry -> opens a fresh Ask; answering 'takeover' clears askId & needsUser across re-syncs of run #5!
  currentPrPayload = makePr({
    headRefOid: 'sha455',
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 105 }]
  });
  const r5 = await client.post(syncPath, {});
  assert.equal(r5.retried.length, 0);
  assert.equal(r5.asksOpened.length, 1);
  assert.equal(r5.pr.needsUser, true);

  const prAsk2 = r5.asksOpened[0];
  const takeoverAns = await client.post(`/api/deliveries/${roomId}/room2/asks/${prAsk2.askId}/answer`, {
    expectedVersion: prAsk2.version,
    choice: 'takeover'
  });
  assert.equal(takeoverAns.delivery.pr.prs[0].askId, null);
  assert.equal(takeoverAns.delivery.pr.needsUser, false);
  await workflow.idle();
  if (room.member(roomId, 'coordinator').state === 'working') await codex.finish(coordSession);

  // Re-syncing same run #5 after 'takeover' keeps askId null, opens no new Ask, and keeps needsUser false!
  const r5AfterTakeover = await client.post(syncPath, {});
  assert.equal(r5AfterTakeover.asksOpened.length, 0);
  assert.equal(r5AfterTakeover.pr.prs[0].askId, null);
  assert.equal(r5AfterTakeover.pr.needsUser, false);

  // New run #6 fails -> opens fresh Ask; answering 'ignore' also clears askId & needsUser across re-syncs!
  currentPrPayload = makePr({
    headRefOid: 'sha466',
    checks: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', databaseId: 106 }]
  });
  const r6 = await client.post(syncPath, {});
  assert.equal(r6.asksOpened.length, 1);
  assert.equal(r6.pr.needsUser, true);
  const prAsk3 = r6.asksOpened[0];
  const ignoreAns = await client.post(`/api/deliveries/${roomId}/room2/asks/${prAsk3.askId}/answer`, {
    expectedVersion: prAsk3.version,
    choice: 'ignore'
  });
  assert.equal(ignoreAns.delivery.pr.prs[0].askId, null);
  assert.equal(ignoreAns.delivery.pr.needsUser, false);
  await workflow.idle();
  if (room.member(roomId, 'coordinator').state === 'working') await codex.finish(coordSession);
  const r6AfterIgnore = await client.post(syncPath, {});
  assert.equal(r6AfterIgnore.asksOpened.length, 0);
  assert.equal(r6AfterIgnore.pr.prs[0].askId, null);
  assert.equal(r6AfterIgnore.pr.needsUser, false);

  // GET /room2/pr returns persisted state without calling gh again.
  const callsBeforeGet = ghCalls.length;
  const readBack = await client.get(`/api/deliveries/${roomId}/room2/pr`);
  assert.equal(ghCalls.length, callsBeforeGet);
  assert.equal(readBack.pr.phase, 'ci_failed');
  assert.equal(readBack.pr.prs[0].ciRetries, 4);

  // Once PR is merged -> phase becomes 'settled', needsUser becomes false.
  currentPrPayload = makePr({ state: 'MERGED', headRefOid: 'sha555', checks: [] });
  const settled = await client.post(syncPath, {});
  assert.equal(settled.pr.phase, 'settled');
  assert.equal(settled.pr.needsUser, false);
});

test('Deliverable 5: Global Unified Inbox aggregates all 4 sources read-only and delegates decisions with strict CAS', { timeout: 20000 }, async t => {
  const f = workbenchFixture(t);
  f.config.maxConcurrentRuns = 8;
  f.config.maxConcurrentPerAgent = 8;
  f.w.room2.config.room2Backends = ['codex', 'claude', 'agy'];
  f.git(['config', 'user.name', 'Inbox Fixture']);
  f.git(['config', 'user.email', 'inbox@example.invalid']);
  const client = await paired(t, f.gateway);

  // 1) Source: room2_ask (from confirmBriefing Room2).
  const { roomId, briefingAskId } = await client.post('/api/rooms/v2/start', {
    projectId: 'p',
    directory: f.repo,
    title: 'Inbox Room2',
    goal: '测试统一收件箱聚合',
    coordinatorBackend: 'codex',
    confirmBriefing: true,
    requestKey: randomUUID()
  });
  await f.w.idle();
  // Finish room2 coordinator turn cleanly so it is idle waiting on confirm_briefing.
  const coordMember = f.w.room2.member(roomId, 'coordinator');
  const coordThread = f.threads.get(coordMember.session_id);
  coordThread.status.type = 'idle';
  coordThread.turns.at(-1).status = 'completed';
  await f.gateway.agents.get('codex').eventHandler({
    type: 'completed',
    sessionId: coordThread.id,
    runId: coordThread.turns.at(-1).id,
    status: 'completed'
  });
  await f.w.idle();

  // 2) Source: delivery_question (ordinary delivery with structured questions).
  const dQuestion = await f.start();
  await f.finish(dQuestion.id, { questions: [{ id: 'scope', text: '选择实现方案', options: ['方案 A', '方案 B'] }] });

  // 3) Source: delivery_question (nativeQuestion on a second ordinary delivery).
  f.setFact({ id: '43', type: 'story', title: 'Native 问答需求', body: 'native', version: 1, state: 'open', facts: [{ id: 'body', kind: 'body', text: 'native', actor: 'owner-key', version: 1 }] });
  const pNative = await f.w.prepare('p', '43', 'story');
  const dNative = await f.w.start({ projectId: 'p', objectId: '43', type: 'story', snapshotId: pNative.snapshotId, mappingRevision: pNative.mappingRevision, requestKey: randomUUID() });
  await f.w.idle();
  const aNative = f.w.db.get('attempt', f.w.row(dNative.id).activeAttemptId);
  await f.gateway.agents.get(aNative.backend).interactionHandler({
    id: 'nat-1',
    kind: 'question',
    sessionId: aNative.sessionId,
    runId: aNative.turnId,
    questions: [{ id: 'q1', question: '确认是否启用缓存？' }]
  });

  // 4) Source: delivery_approval (ordinary delivery in design approvalReady).
  f.setFact({ id: '44', type: 'story', title: '待批设计方案', body: 'design approval', version: 1, state: 'open', facts: [{ id: 'body', kind: 'body', text: 'design approval', actor: 'owner-key', version: 1 }] });
  const pApprove = await f.w.prepare('p', '44', 'story');
  let dApprove = await f.w.start({ projectId: 'p', objectId: '44', type: 'story', snapshotId: pApprove.snapshotId, mappingRevision: pApprove.mappingRevision, requestKey: randomUUID() });
  await f.w.idle();
  dApprove = await f.finish(dApprove.id);
  dApprove = await f.finish(dApprove.id);
  assert.equal(dApprove.approvalReady, true);

  // 5) Source: release_approval (prepared deploy release + platform approval_required step).
  f.setFact({ id: '45', type: 'story', title: '待确认发布', body: 'release approval', version: 1, state: 'open', facts: [{ id: 'body', kind: 'body', text: 'release approval', actor: 'owner-key', version: 1 }] });
  const proj = f.w.project('p');
  f.w.saveProject('p', proj.revision, {
    ...proj,
    environments: [{
      id: 'qa',
      host: 'console.nexita.net',
      tenant: 'youfi',
      environment: 'qa',
      job: 'account',
      repoIndex: 0,
      healthCommands: [[process.execPath, '-e', 'process.stdout.write("ok")']],
      rollback: 'rollback to previous tag'
    }]
  });
  let deployCount = 0;
  let approvedExecCount = 0;
  f.w.releases.adapter = {
    target: async env => ({ host: env.host, tenant: env.tenant, environment: 'full-qa', job: env.job, serviceId: 'svc-1' }),
    deploy: async () => {
      deployCount += 1;
      return { state: 'approval_required', requestId: 'req-99', approval: { canExecute: true } };
    },
    executeApproved: async () => {
      approvedExecCount += 1;
      return { state: 'deployed', receipt: { status: 'done' } };
    },
    inspect: async () => ({ state: 'unknown' }),
    close() {}
  };
  const pRel = await f.w.prepare('p', '45', 'story');
  let dRel = await f.w.start({ projectId: 'p', objectId: '45', type: 'story', snapshotId: pRel.snapshotId, mappingRevision: pRel.mappingRevision, requestKey: randomUUID() });
  await f.w.idle();
  dRel = await f.finish(dRel.id);
  dRel = await f.finish(dRel.id);
  await f.w.decide(dRel.id, { expectedRevision: dRel.revision, approveImplementation: true, note: '同意开发', requestKey: randomUUID() });
  await f.w.idle();
  dRel = f.w.view(dRel.id);
  writeFileSync(join(dRel.workspaces[0].path, 'main.txt'), 'release-change\n');
  dRel = await f.finish(dRel.id);
  dRel = await f.finish(dRel.id);
  const gitPreview = f.w.gitChanges.prepare(dRel.id, { expectedRevision: dRel.revision, message: 'commit for release', push: false });
  await f.w.gitChanges.confirm(gitPreview.id, { expectedRevision: gitPreview.revision, payloadHash: gitPreview.payloadHash });
  const relPrepared = await f.w.releases.prepare(dRel.id, {
    expectedRevision: f.w.row(dRel.id).revision,
    environmentIds: ['qa'],
    changeContent: '上线账户服务变更'
  });

  // GET /api/inbox?status=open must aggregate ALL 4 sources with consistent schema and NEVER mutate/approve anything!
  const openInbox = await client.get('/api/inbox?status=open');
  assert.equal(deployCount, 0);
  assert.equal(approvedExecCount, 0);
  assert.equal(openInbox.counts.bySource.room2_ask, 1);
  assert.equal(openInbox.counts.bySource.delivery_question, 2);
  assert.equal(openInbox.counts.bySource.delivery_approval, 1);
  assert.equal(openInbox.counts.bySource.release_approval, 1);
  for (const item of openInbox.items) {
    for (const key of ['id', 'source', 'deliveryId', 'project', 'title', 'detail', 'kind', 'version', 'status', 'options', 'createdAt']) {
      assert.ok(Object.hasOwn(item, key), `missing field ${key} on ${item.id}`);
    }
    assert.equal(item.status, 'open');
  }

  // Invalid query params rejected with 400.
  assert.equal((await client.get('/api/inbox?status=invalid', 400)).error.code, 'invalid_inbox_status');
  assert.equal((await client.get('/api/inbox?foo=bar', 400)).error.code, 'invalid_request');

  // Non-human actor forbidden (403).
  const room2Item = openInbox.items.find(i => i.source === 'room2_ask');
  await assert.rejects(
    decideInboxItem(f.w, room2Item.id, { expectedVersion: room2Item.version, choice: 'approve' }, { actorKind: 'agent' }),
    { code: 'inbox_decide_forbidden', status: 403 }
  );

  // 1) Decide room2_ask: missing version -> 400, stale -> 409, invalid choice -> 400, valid -> 200!
  const decideUrl = id => `/api/inbox/${encodeURIComponent(id)}/decide`;
  assert.equal((await client.post(decideUrl(room2Item.id), { choice: 'approve' }, 400)).error.code, 'invalid_version');
  assert.equal((await client.post(decideUrl(room2Item.id), { expectedVersion: 99, choice: 'approve' }, 409)).error.code, 'ask_stale');
  assert.equal((await client.post(decideUrl(room2Item.id), { expectedVersion: room2Item.version, choice: 'nope' }, 400)).error.code, 'invalid_ask_answer');
  const room2Decided = await client.post(decideUrl(room2Item.id), { expectedVersion: room2Item.version, choice: 'approve' }, 200);
  assert.equal(room2Decided.ask.askId, briefingAskId);
  assert.equal(room2Decided.delivery.briefingState, 'confirmed');
  // Re-submitting fails with 409.
  assert.equal((await client.post(decideUrl(room2Item.id), { expectedVersion: room2Item.version, choice: 'approve' }, 409)).error.code, 'ask_stale');

  // 2) Decide delivery_question (structured questions) & nativeQuestion with strict CAS.
  const qItem = openInbox.items.find(i => i.id === `delivery_question:${dQuestion.id}`);
  assert.equal((await client.post(decideUrl(qItem.id), { expectedVersion: qItem.version + 5, text: '方案 A' }, 409)).error.code, 'stale_action');
  assert.equal((await client.post(decideUrl(qItem.id), { expectedVersion: qItem.version, text: '   ' }, 400)).error.code, 'answer_required');
  const qDecided = await client.post(decideUrl(qItem.id), { expectedVersion: qItem.version, choice: '方案 A' }, 200);
  assert.equal(qDecided.source, 'delivery_question');
  assert.equal(f.w.row(dQuestion.id).decisions.at(-1).text, '方案 A');

  const natItem = openInbox.items.find(i => i.kind === 'native_question');
  assert.equal((await client.post(decideUrl(natItem.id), { expectedVersion: natItem.version + 1, text: '启用' }, 409)).error.code, 'stale_action');
  const natDecided = await client.post(decideUrl(natItem.id), { expectedVersion: natItem.version, text: '启用' }, 200);
  assert.equal(natDecided.source, 'delivery_question');
  assert.equal(f.w.row(dNative.id).state, 'running');

  // 3) Decide delivery_approval (design approvalReady) with strict CAS.
  const appItem = openInbox.items.find(i => i.source === 'delivery_approval');
  assert.equal((await client.post(decideUrl(appItem.id), { expectedVersion: appItem.version, choice: 'invalid' }, 400)).error.code, 'invalid_decision');
  assert.equal((await client.post(decideUrl(appItem.id), { expectedVersion: appItem.version + 3, choice: 'approve' }, 409)).error.code, 'stale_action');
  const appDecided = await client.post(decideUrl(appItem.id), { expectedVersion: appItem.version, choice: 'approve' }, 200);
  await f.w.idle();
  assert.equal(appDecided.source, 'delivery_approval');
  assert.equal(f.w.row(dApprove.id).stage, 'develop');

  // 4) Decide release_approval (prepared -> confirm -> approval_required -> executeApproval) with strict CAS!
  const relItem = openInbox.items.find(i => i.id === `release_approval:${relPrepared.id}:confirm`);
  assert.equal((await client.post(decideUrl(relItem.id), { expectedVersion: relItem.version, choice: 'bad' }, 400)).error.code, 'invalid_decision');
  assert.equal((await client.post(decideUrl(relItem.id), { expectedVersion: relItem.version + 1, choice: 'confirm' }, 409)).error.code, 'stale_action');
  // Mismatched payloadHash is NOT bypassed!
  assert.equal((await client.post(decideUrl(relItem.id), { expectedVersion: relItem.version, choice: 'confirm', payloadHash: 'tampered' }, 409)).error.code, 'stale_action');
  assert.equal(deployCount, 0);

  const relConfirmed = await client.post(decideUrl(relItem.id), { expectedVersion: relItem.version, choice: 'confirm' }, 200);
  await f.w.idle();
  assert.equal(relConfirmed.source, 'release_approval');
  assert.equal(deployCount, 1);

  // Now the release step is in `approval_required` and surfaces as a new open release_approval item!
  const afterConfirmInbox = await client.get('/api/inbox?status=open');
  const stepItem = afterConfirmInbox.items.find(i => i.id === `release_approval:${relPrepared.id}:step:0`);
  assert.ok(stepItem);
  assert.equal(stepItem.source, 'release_approval');
  assert.equal(stepItem.kind, 'release_step_approval');
  assert.equal((await client.post(decideUrl(stepItem.id), { expectedVersion: stepItem.version + 1, choice: 'execute' }, 409)).error.code, 'stale_action');
  await client.post(decideUrl(stepItem.id), { expectedVersion: stepItem.version, choice: 'execute' }, 200);
  await f.w.idle();
  assert.equal(approvedExecCount, 1);
  assert.equal(f.w.releases.row(relPrepared.id).state, 'verified');

  // All open items are now cleared; status=all includes historical resolved entries!
  const finalOpen = await client.get('/api/inbox?status=open');
  assert.equal(finalOpen.counts.open, 0);
  const allHistory = listInbox(f.w, { status: 'all' });
  assert.ok(allHistory.items.some(i => i.source === 'room2_ask' && i.status === 'resolved'));
  assert.ok(allHistory.items.some(i => i.source === 'delivery_approval' && i.status === 'resolved'));
  assert.ok(allHistory.items.some(i => i.source === 'release_approval' && i.status === 'resolved'));
});
