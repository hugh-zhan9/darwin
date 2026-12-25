import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { diffSummary, git, snapshotRepoBaseline } from '../packages/god-core/workspaces.mjs';
import { AgyAgent } from '../src/agents/agy.mjs';
import { isAllowedCwd } from '../src/config.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';

function simulatedAgent(backend, config, sessions) {
  const agent = {
    id: backend, label: backend, available: true, capabilities: { steer: true },
    created: [], resumed: [], starts: [],
    async create(cwd, mode, options) {
      assert.equal(mode, 'write');
      assert.equal(isAllowedCwd(config, cwd), true, cwd);
      const id = (backend === 'claude' ? 'claude:' : '') + randomUUID();
      const session = { id, cwd, status: { type: 'idle' }, turns: [] };
      sessions.set(id, session);
      agent.created.push({ id, cwd, options });
      return session;
    },
    async read(id) {
      assert.ok(sessions.has(id), `unknown ${backend} session ${id}`);
      return sessions.get(id);
    },
    async resume(id) {
      const session = await agent.read(id);
      assert.equal(isAllowedCwd(config, session.cwd), true, session.cwd);
      agent.resumed.push(id);
      return session;
    },
    async start(id, input, accept) {
      const session = await agent.read(id);
      const turn = { id: randomUUID(), status: 'inProgress', items: [] };
      session.status.type = 'active';
      session.turns.push(turn);
      agent.starts.push({ id, cwd: session.cwd, prompt: input[0].text });
      accept(turn.id, 'input-accepted');
      return turn;
    },
    async finish(id, text, status = 'completed') {
      const session = await agent.read(id), turn = session.turns.at(-1);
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

function writeFakeAgy(path) {
  writeFileSync(path, '#!' + process.execPath + '\n' + String.raw`
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let bridge, rpcId = 0;
async function mcp(method, params) {
  const id = ++rpcId;
  const response = await fetch(bridge.url, {
    method: 'POST', signal: AbortSignal.timeout(4000),
    headers: { 'Content-Type': 'application/json', ...Object.fromEntries(bridge.headers.map(h => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
  assert.equal(response.status, 200, method);
  const reply = await response.json();
  assert.equal(reply.id, id);
  assert.equal(reply.error, undefined);
  return reply.result;
}
async function call(name, args = {}) {
  const result = await mcp('tools/call', { name, arguments: args });
  assert.notEqual(result.isError, true, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  try {
    let result = {};
    switch (method) {
      case 'initialize': result = { protocolVersion: 1 }; break;
      case 'session/new': {
        assert.equal(params.cwd, process.cwd());
        assert.equal(params.mcpServers.length, 1);
        [bridge] = params.mcpServers;
        assert.equal(bridge.type, 'http');
        assert.equal(bridge.name, 'room2');
        assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
        const hello = await mcp('initialize', {
          protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1.0.0' }
        });
        assert.equal(hello.serverInfo.name, 'room2');
        assert.equal(hello.protocolVersion, '2025-03-26');
        const { tools } = await mcp('tools/list', {});
        assert.deepEqual(tools.map(tool => tool.name).sort(), [
          'ask_create', 'board_post', 'board_read', 'conflict_declare', 'lesson_record',
          'member_add', 'member_kill', 'room_complete', 'room_status'
        ]);
        result = { sessionId: 'native-verifier' };
        break;
      }
      case 'session/prompt': {
        assert.equal(params.sessionId, 'native-verifier');
        const status = await call('room_status');
        assert.equal(status.state, 'active');
        assert.equal(status.directory, process.cwd());
        const verifier = status.members.find(member => member.name === 'verifier');
        assert.equal(verifier.backend, 'agy');
        assert.equal(verifier.role, 'verifier');
        assert.equal(verifier.workspaceMode, 'inherit');
        assert.equal(verifier.workspacePath, status.directory);
        assert.equal(readFileSync(join(status.directory, 'api.txt'), 'utf8'), 'user_id\n');
        assert.equal(readFileSync(join(status.directory, 'ui.txt'), 'utf8'), 'render user_id\n');
        const verdict = await call('board_post', { kind: 'verdict', text: 'PASS @coordinator' });
        assert.deepEqual(verdict.woken, ['coordinator']);
        result = { stopReason: 'end_turn' };
        break;
      }
      case 'session/set_model':
      case 'session/close': break;
      default: assert.fail('Unexpected ACP method ' + method);
    }
    send({ id, result });
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } });
  }
}
`, { mode: 0o700 });
}

function fixture(t, { withAgy = false, ...overrides } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-room2-')));
  const repo = join(dir, 'repo'), sessions = new Map(), logs = [];
  const config = {
    ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: repo }, stateDir: join(dir, 'state'),
    maxConcurrentRuns: 4, maxConcurrentPerAgent: 4, room2StallMs: 0,
    ...(withAgy ? { agyBin: join(dir, 'fake-agy.mjs'), agyModel: 'gemini-test' } : {}), ...overrides
  };
  let current;
  async function close() {
    const { gateway, store } = current;
    gateway.runs.close();
    await gateway.close();
    await gateway.idle();
    store.close();
    current = undefined;
  }
  t.after(async () => {
    try { if (current) await close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  git(dir, ['init', '-q', '-b', 'delivery', repo]);
  git(repo, ['config', 'user.name', 'Room2 Test']);
  git(repo, ['config', 'user.email', 'room2@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'merge.gpgsign', 'false']);
  commitFile(repo, 'base.txt', 'baseline\n');
  if (withAgy) writeFakeAgy(config.agyBin);

  function open(config) {
    const store = new Store(config.stateDir, config);
    const codex = simulatedAgent('codex', config, sessions), claude = simulatedAgent('claude', config, sessions);
    const agents = [codex, claude];
    const log = message => logs.push(message);
    let agy;
    if (withAgy) {
      agy = new AgyAgent({ config, store, env: { HOME: dir }, log });
      agents.push(agy);
    }
    const gateway = new Gateway({ config, store, agents, log });
    return current = { config, store, gateway, workflow: gateway.workflow, room: gateway.workflow.room2, codex, claude, agy };
  }
  const input = { projectId: 'p', directory: repo, title: 'Room2 fixture', goal: '交付并验证集成结果', requestKey: 'start-room2' };
  return {
    repo, input, logs, ...open(config),
    async restart() { await close(); return open(structuredClone(config)); }
  };
}

function commitFile(cwd, file, contents) {
  writeFileSync(join(cwd, file), contents);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', `Add ${file}`]);
}

function assertWorktreeRemoved(repo, member) {
  assert.equal(existsSync(member.workspacePath), false);
  assert.ok(!git(repo, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${member.workspacePath}`));
  assert.equal(git(repo, ['branch', '--list', member.branch]), '');
}

test('room/v2 defaults to codex and agy only and rejects claude in start, member_add, tool schema and prompt', { timeout: 20000 }, async t => {
  const f = fixture(t, { withAgy: true });
  const { room, workflow, codex, claude } = f;

  await assert.rejects(
    room.start({ ...f.input, coordinatorBackend: 'claude', requestKey: 'reject-claude-start' }),
    error => error.code === 'agent_unavailable' && /codex、agy/.test(error.message)
  );
  assert.equal(claude.created.length, 0);

  const { roomId } = await room.start({ ...f.input, coordinatorBackend: 'codex', requestKey: 'default-codex-agy' });
  await workflow.idle();
  assert.equal(codex.created.length, 1);
  const memberAddSchema = codex.created[0].options.extraTools.find(tool => tool.name === 'member_add');
  assert.deepEqual(memberAddSchema.inputSchema.properties.backend.enum, ['codex', 'agy']);
  assert.match(codex.starts[0].prompt, /可用 Agent 后端：codex、agy/);

  const coordinator = room.member(roomId, 'coordinator').session_id;
  const coordTool = codex.context(coordinator).callTool;
  await assert.rejects(
    coordTool('member_add', { name: 'pm', backend: 'claude', workspaceMode: 'inherit', brief: '调研需求' }),
    error => error.code === 'agent_unavailable' && /codex、agy/.test(error.message)
  );
  assert.equal(claude.created.length, 0);
  assert.equal(room.member(roomId, 'pm'), undefined);

  const worker = await coordTool('member_add', { name: 'pm', backend: 'codex', workspaceMode: 'inherit', brief: '调研需求' });
  assert.equal(worker.backend, 'codex');
  await workflow.idle();
});

test('room/v2 swarm merges Codex and Claude worktrees, then verifies via the real AGY HTTP MCP bridge', { timeout: 20000 }, async t => {
  const f = fixture(t, { withAgy: true, room2Backends: ['codex', 'claude', 'agy'] });
  const { room, workflow, repo, codex, claude, agy } = f;
  assert.ok(agy.available);

  const { roomId } = await room.start({ ...f.input, coordinatorBackend: 'codex' });
  await workflow.idle();
  assert.deepEqual(room.members(roomId).map(m => [m.name, m.backend, m.state]), [['coordinator', 'codex', 'working']]);
  assert.equal(codex.created.length, 1);
  assert.equal(claude.created.length, 0);
  const coordinator = room.member(roomId, 'coordinator').session_id;
  const coordTool = codex.context(coordinator).callTool;
  const a = await coordTool('member_add', { name: 'worker-a', backend: 'codex', workspaceMode: 'worktree', brief: '实现接口' });
  const b = await coordTool('member_add', { name: 'worker-b', backend: 'claude', workspaceMode: 'worktree', brief: '实现界面' });
  await workflow.idle();
  assert.notEqual(a.workspacePath, b.workspacePath);
  for (const worker of [a, b]) {
    assert.notEqual(worker.workspacePath, repo);
    assert.equal(worker.branch, `room/${roomId.slice(0, 8)}/${worker.name}`);
    assert.equal(git(worker.workspacePath, ['branch', '--show-current']), worker.branch);
    assert.equal(git(repo, ['rev-parse', `refs/heads/${worker.branch}`]), git(repo, ['rev-parse', 'HEAD']));
    assert.equal(room.member(roomId, worker.name).state, 'working');
  }
  const aSession = room.member(roomId, a.name).session_id;
  const bInitial = room.member(roomId, b.name);
  const bSession = bInitial.session_id;
  assert.equal(codex.starts.find(call => call.id === aSession).cwd, a.workspacePath);
  assert.equal(claude.starts[0].cwd, b.workspacePath);
  await claude.finish(bSession);
  await codex.finish(coordinator);
  assert.equal(room.member(roomId, b.name).state, 'idle');

  commitFile(a.workspacePath, 'api.txt', 'user_id\n');
  const aTool = codex.context(aSession).callTool;
  const apiNote = await aTool('board_post', { text: '@worker-b 接口字段用 user_id' });
  assert.deepEqual(apiNote.woken, [b.name]);
  await workflow.idle();
  assert.equal(room.member(roomId, b.name).session_id, bSession);
  assert.equal(room.member(roomId, b.name).last_read_seq, apiNote.seq);
  assert.deepEqual(claude.created.map(call => call.id), [bSession]);
  assert.deepEqual(claude.resumed, [bSession]);
  assert.deepEqual(claude.starts.map(call => call.id), [bSession, bSession]);
  assert.match(claude.starts[1].prompt, /^新增未读消息/);
  assert.match(claude.starts[1].prompt, /@worker-b 接口字段用 user_id/);
  assert.doesNotMatch(claude.starts[1].prompt, /实现界面/);

  const client = new Client({ name: 'room2-claude-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = claude.context(bSession).mcpServers.room2.instance;
  await server.connect(serverTransport);
  try {
    await client.connect(clientTransport);
    const read = await client.callTool({ name: 'board_read', arguments: { afterSeq: bInitial.last_read_seq } });
    assert.notEqual(read.isError, true, read.content[0].text);
    assert.deepEqual(JSON.parse(read.content[0].text).map(m => [m.seq, m.senderName, m.mentions]), [[apiNote.seq, a.name, [b.name]]]);
    commitFile(b.workspacePath, 'ui.txt', 'render user_id\n');
    const handoff = await client.callTool({ name: 'board_post', arguments: { kind: 'handoff', text: `@coordinator 已完成 ${b.branch}` } });
    assert.notEqual(handoff.isError, true, handoff.content[0].text);
    assert.deepEqual(JSON.parse(handoff.content[0].text).woken, ['coordinator']);
  } finally {
    await client.close();
    await server.close();
  }
  await workflow.idle();
  assert.ok(codex.starts.at(-1).prompt.includes(b.branch));
  await codex.finish(coordinator);
  const apiHandoff = await aTool('board_post', { kind: 'handoff', text: `@coordinator 已完成 ${a.branch}` });
  assert.deepEqual(apiHandoff.woken, ['coordinator']);
  await claude.finish(bSession);
  await codex.finish(aSession);
  await workflow.idle();
  const handoffs = room.listMessages(roomId).filter(m => m.kind === 'handoff');
  assert.deepEqual(handoffs.map(m => [m.senderName, m.mentions]), [[b.name, ['coordinator']], [a.name, ['coordinator']]]);

  const coordRun = room.member(roomId, 'coordinator');
  assert.equal(coordRun.state, 'working');
  assert.equal(coordRun.last_read_seq, apiHandoff.seq);
  assert.equal(existsSync(join(repo, 'api.txt')), false);
  assert.equal(existsSync(join(repo, 'ui.txt')), false);
  git(repo, ['merge', '--no-edit', a.branch]);
  git(repo, ['merge', '--no-edit', b.branch]);
  assert.equal(readFileSync(join(repo, 'api.txt'), 'utf8'), 'user_id\n');
  assert.equal(readFileSync(join(repo, 'ui.txt'), 'utf8'), 'render user_id\n');
  await codex.context(coordinator).callTool('member_add', {
    name: 'verifier', role: 'verifier', backend: 'agy', workspaceMode: 'inherit', brief: '检查整合后的接口与界面'
  });
  await codex.finish(coordinator);
  await workflow.idle();
  const verifier = room.member(roomId, 'verifier');
  assert.ok(verifier.session_id, f.logs.join('\n'));
  await agy.runs.get(verifier.session_id)?.done;
  await workflow.idle();
  const [verifyRun] = f.store.runsForSession(verifier.session_id);
  assert.deepEqual([verifyRun.state, verifyRun.executionEnded, verifyRun.cwd], ['completed', true, repo], f.logs.join('\n'));
  const verdicts = room.listMessages(roomId).filter(m => m.kind === 'verdict');
  assert.deepEqual(verdicts.map(m => [m.senderName, m.body, m.mentions]), [['verifier', 'PASS @coordinator', ['coordinator']]]);
  assert.match(codex.starts.at(-1).prompt, /PASS @coordinator/);

  const cleanup = codex.context(coordinator).callTool;
  for (const worker of [a, b]) {
    assert.deepEqual(await cleanup('member_kill', { name: worker.name, force: false }), {
      name: worker.name, state: 'killed', worktreeCleaned: true
    });
    assertWorktreeRemoved(repo, worker);
  }
  await codex.finish(coordinator);
  const completed = room.complete(roomId, 'Swarm 验收通过');
  assert.deepEqual([completed.room.state, completed.state, completed.active, completed.summary], ['completed', 'completed', false, 'Swarm 验收通过']);
});

test('room/v2 guards dirty and committed-but-unmerged worktrees unless forced', { timeout: 10000 }, async t => {
  const { room, workflow, input, repo, codex } = fixture(t);
  const { roomId } = await room.start(input);
  await workflow.idle();
  const tool = codex.context(room.member(roomId, 'coordinator').session_id).callTool;
  const worker = await tool('member_add', { name: 'worker-a', workspaceMode: 'worktree', brief: '修改接口' });
  await workflow.idle();
  await codex.finish(room.member(roomId, worker.name).session_id);
  const { workspacePath, branch } = worker;
  const kill = { name: worker.name, force: false };
  const guard = { code: 'unmerged_worktree', status: 409 };

  writeFileSync(join(workspacePath, 'unmerged.txt'), 'do not lose\n');
  assert.equal(git(workspacePath, ['rev-parse', 'HEAD']), git(repo, ['rev-parse', 'HEAD']));
  await assert.rejects(tool('member_kill', kill), guard);
  assert.equal(readFileSync(join(workspacePath, 'unmerged.txt'), 'utf8'), 'do not lose\n');
  assert.equal(room.member(roomId, worker.name).state, 'idle');

  git(workspacePath, ['add', '--', 'unmerged.txt']);
  git(workspacePath, ['commit', '-qm', 'Unmerged worker change']);
  assert.equal(git(workspacePath, ['status', '--porcelain']), '');
  assert.throws(() => git(repo, ['merge-base', '--is-ancestor', branch, 'HEAD']), { status: 1 });
  await assert.rejects(tool('member_kill', kill), guard);
  assert.equal(git(repo, ['rev-parse', branch]), git(workspacePath, ['rev-parse', 'HEAD']));
  assert.equal(room.member(roomId, worker.name).state, 'idle');

  assert.equal(room.view(roomId).worktreeSnapshots, undefined);
  const headCommit = git(workspacePath, ['rev-parse', 'HEAD']);
  room.sql.exec(`CREATE TEMP TRIGGER reject_snapshot BEFORE UPDATE ON wb_deliveries
    WHEN json_extract(NEW.data, '$.worktreeSnapshots') IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'snapshot write failed'); END`);
  await assert.rejects(tool('member_kill', { ...kill, force: true }), /snapshot write failed/);
  assert.equal(git(workspacePath, ['rev-parse', 'HEAD']), headCommit);
  room.sql.exec('DROP TRIGGER reject_snapshot');
  assert.deepEqual(await tool('member_kill', { ...kill, force: true }), { name: worker.name, state: 'killed', worktreeCleaned: true });
  assertWorktreeRemoved(repo, worker);
  assert.equal(existsSync(join(repo, 'unmerged.txt')), false);
  const { receipt, worktreeSnapshots } = room.complete(roomId, '强制移除');
  assert.deepEqual(receipt.branches, worktreeSnapshots);
  assert.equal(receipt.branches.length, 1);
  const [snapshot] = receipt.branches;
  assert.deepEqual([snapshot.name, snapshot.branch, snapshot.headCommit, snapshot.merged, snapshot.removed],
    [worker.name, branch, headCommit, false, true]);
  assert.deepEqual(snapshot.files, [{ path: 'unmerged.txt', insertions: 1, deletions: 0 }]);
});

test('room/v2 pauses at the third reciprocal mention with a two-hop limit and user input wakes the coordinator', { timeout: 10000 }, async t => {
  const { room, workflow, input, codex } = fixture(t, { room2MaxHops: 2 });
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordinator = room.member(roomId, 'coordinator').session_id;
  const tool = codex.context(coordinator).callTool;
  for (const name of ['worker-a', 'worker-b']) await tool('member_add', { name, workspaceMode: 'inherit', brief: `启动 ${name}` });
  await workflow.idle();
  const a = room.member(roomId, 'worker-a').session_id, b = room.member(roomId, 'worker-b').session_id;
  for (const id of [a, b, coordinator]) await codex.finish(id);
  room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@worker-a 开始' });
  await workflow.idle();
  assert.equal(room.status(roomId).hopCount, 0);

  const first = await codex.context(a).callTool('board_post', { text: '@worker-b 第一跳' });
  assert.deepEqual(first.woken, ['worker-b']);
  assert.equal(room.status(roomId).hopCount, 1);
  await codex.finish(a);
  await workflow.idle();
  const second = await codex.context(b).callTool('board_post', { text: '@worker-a 第二跳' });
  assert.deepEqual(second.woken, ['worker-a']);
  assert.deepEqual([room.status(roomId).state, room.status(roomId).hopCount], ['active', 2]);
  await codex.finish(b);
  await workflow.idle();
  const bStarts = codex.starts.filter(call => call.id === b).length;
  const third = await codex.context(a).callTool('board_post', { text: '@worker-b 第三跳' });
  assert.equal(third.pausedByHopLimit, true);
  assert.deepEqual(third.woken, []);
  const paused = workflow.view(roomId);
  assert.deepEqual([paused.room.state, paused.state, paused.room.hopCount], ['paused', 'paused', 3]);
  const notice = paused.messages.at(-1);
  assert.deepEqual([notice.seq, notice.senderKind, notice.kind, notice.mentions], [third.seq + 1, 'system', 'notice', ['user']]);
  assert.match(notice.body, /自动唤醒上限/);
  await codex.finish(a);
  await workflow.idle();
  assert.equal(codex.starts.filter(call => call.id === b).length, bStarts);
  assert.equal(room.member(roomId, 'coordinator').state, 'idle');

  const resumed = room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@coordinator 继续' });
  assert.deepEqual(resumed.woken, ['coordinator']);
  await workflow.idle();
  const active = workflow.view(roomId);
  assert.deepEqual([active.room.state, active.state, active.room.hopCount], ['active', 'running', 0]);
  assert.deepEqual([codex.starts.at(-1).id, room.member(roomId, 'coordinator').state], [coordinator, 'working']);
  assert.match(codex.starts.at(-1).prompt, /@coordinator 继续/);
});

test('room/v2 leaves the model unset on a failed probe and when resuming legacy default rows', async t => {
  const { room, workflow, input, codex, store } = fixture(t);
  codex.configuredModel = async () => null;
  codex.resolveModel = t.mock.fn((_id, model) => model);
  const start = t.mock.method(codex, 'start');
  const { roomId } = await room.start(input);
  await workflow.idle();
  const member = room.member(roomId, 'coordinator');
  assert.equal(member.model, '');
  assert.equal(codex.resolveModel.mock.callCount(), 0);
  assert.equal(Object.hasOwn(codex.created[0].options, 'model'), false);
  assert.equal(start.mock.calls[0].arguments[3], undefined);
  assert.equal(store.runRecord(member.active_run_id).model, null);
  await codex.finish(member.session_id);

  store.db.prepare("UPDATE wb_room2_members SET model='default' WHERE room_id=? AND name='coordinator'").run(roomId);
  room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@coordinator 继续' });
  await workflow.idle();
  assert.equal(start.mock.calls[1].arguments[3], undefined);
  await codex.finish(member.session_id);
  assert.deepEqual(store.runsForSession(member.session_id).map(run => [run.state, run.model]), [['completed', null], ['completed', null]]);
});

test('room/v2 requirement references are delivery metadata and do not reserve a source key', { timeout: 10000 }, async t => {
  const { room, workflow, input, store, codex } = fixture(t);
  const requirementRef = { sourceId: 'meegle', type: 'story', objectId: '42', title: 'x'.repeat(300), sourceUrl: 'https://example.org/42' };
  const first = await room.start({ ...input, requirementRef: { ...requirementRef, objectId: ' 42 ' } });
  const replay = await room.start({ ...input, requirementRef });
  assert.equal(replay.created, false);
  assert.equal(replay.roomId, first.roomId);
  await assert.rejects(room.start({ ...input, requirementRef: { ...requirementRef, objectId: '43' } }), { code: 'idempotency_conflict' });
  await workflow.idle();
  await codex.finish(room.member(first.roomId, 'coordinator').session_id);
  room.complete(first.roomId, '已完成');
  const second = await room.start({ ...input, requirementRef, requestKey: 'second-room2' });
  await workflow.idle();
  assert.notEqual(first.roomId, second.roomId);
  assert.deepEqual(room.view(first.roomId).requirementRef, requirementRef);
  assert.deepEqual(workflow.list().map(row => row.requirementRef), [requirementRef, requirementRef]);
  assert.deepEqual(store.db.prepare('SELECT source_key FROM wb_room2_rooms').all().map(row => row.source_key), [null, null]);
});

for (const [failure, state] of [['launch', 'stopped'], ['turn', 'idle'], ['disconnect', 'stopped']]) {
  test(`room/v2 checkStalls does not retry a coordinator after ${failure} failure`, async t => {
    const { room, workflow, input, codex } = fixture(t, { room2StallMs: 60000 });
    const start = t.mock.method(codex, 'start');
    if (failure === 'launch') start.mock.mockImplementation(async () => { throw new Error('launch failed'); });
    const { roomId } = await room.start(input);
    await workflow.idle();
    if (failure === 'turn') await codex.finish(room.member(roomId, 'coordinator').session_id, undefined, 'failed');
    if (failure === 'disconnect') room.disconnected('codex');
    const notice = room.listMessages(roomId).at(-1);
    assert.deepEqual([notice.senderKind, notice.kind, notice.mentions], ['system', 'notice', ['user']]);
    assert.equal(room.status(roomId).state, 'active');
    assert.equal(workflow.list()[0].state, 'waiting');
    assert.equal(room.member(roomId, 'coordinator').state, state);

    t.mock.timers.enable({ apis: ['Date'], now: notice.createdAt });
    async function checkNoRetry() {
      const before = room.status(roomId).lastSeq;
      t.mock.timers.tick(room.stallMs + 1);
      room.checkStalls();
      await workflow.idle();
      assert.equal(room.status(roomId).lastSeq, before);
      assert.equal(start.mock.callCount(), 1);
      assert.equal(room.member(roomId, 'coordinator').state, state);
    }
    await checkNoRetry();
    room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '稍后处理' });
    assert.equal(room.view(roomId).state, 'running');
    assert.equal(room.view(roomId).active, true);
    if (state === 'stopped') await checkNoRetry();
  });
}

test('room/v2 checkStalls posts one coordinator notice even if that notice also becomes old', { timeout: 10000 }, async t => {
  const stallMs = 60000;
  const { room, workflow, input, codex, store } = fixture(t, { room2StallMs: stallMs });
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordinator = room.member(roomId, 'coordinator').session_id;
  await codex.context(coordinator).callTool('member_add', { name: 'worker-a', workspaceMode: 'inherit', brief: '等待工作' });
  await workflow.idle();
  for (const { session_id } of room.members(roomId)) await codex.finish(session_id);
  assert.deepEqual(room.members(roomId).map(m => m.state), ['idle', 'idle']);
  const before = room.status(roomId).lastSeq;
  const backdate = store.db.prepare('UPDATE wb_room2_messages SET created_at=? WHERE room_id=? AND seq=?');
  backdate.run(Date.now() - stallMs - 1, roomId, before);

  room.checkStalls();
  await workflow.idle();
  const [notice] = room.listMessages(roomId, { afterSeq: before });
  assert.deepEqual([notice.seq, notice.senderKind, notice.kind, notice.mentions], [before + 1, 'system', 'notice', ['coordinator']]);
  assert.match(notice.body, /房间已空闲/);
  assert.equal(codex.starts.at(-1).id, coordinator);
  assert.match(codex.starts.at(-1).prompt, /房间已空闲/);
  await codex.finish(coordinator);
  backdate.run(Date.now() - stallMs - 1, roomId, notice.seq);
  room.checkStalls();
  await workflow.idle();
  assert.deepEqual(room.listMessages(roomId, { afterSeq: before }).map(m => m.id), [notice.id]);
});

test('room/v2 coordinator completes the room via room_complete while blocking non-coordinators and busy workers', async t => {
  const { room, workflow, input, codex } = fixture(t);
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordinator = room.member(roomId, 'coordinator').session_id;
  await codex.context(coordinator).callTool('member_add', { name: 'worker-a', workspaceMode: 'inherit', brief: '调研关系' });
  await workflow.idle();
  const worker = room.member(roomId, 'worker-a').session_id;

  await assert.rejects(
    codex.context(worker).callTool('room_complete', { summary: '越权收口' }),
    { code: 'forbidden' }
  );
  await assert.rejects(
    codex.context(coordinator).callTool('room_complete', { summary: '成员未结束' }),
    { code: 'members_busy' }
  );

  await codex.finish(worker, '产品与研发是同向闭环协作关系。');
  await codex.context(coordinator).callTool('member_kill', { name: 'worker-a', reason: '调研完成' });
  const done = await codex.context(coordinator).callTool('room_complete', { summary: '  已完成产品与研发关系探讨并收口。  ' });
  assert.equal(done.state, 'completed');
  assert.equal(done.summary, '已完成产品与研发关系探讨并收口。');
  await codex.finish(coordinator, '不应重复发到公开板的收尾文本');
  await workflow.idle();

  const view = room.view(roomId);
  assert.equal(view.state, 'completed');
  assert.equal(view.room.state, 'completed');
  assert.equal(view.summary, '已完成产品与研发关系探讨并收口。');
  assert.equal(view.messages.some(m => m.body.includes('不应重复发到公开板')), false);
  assert.match(view.messages.at(-1).body, /房间已完成：已完成产品与研发关系探讨并收口/);

  // Idempotent repeat completion does not append duplicate completion notices.
  const countBefore = view.room.lastSeq;
  assert.equal(room.complete(roomId, '重复收口').room.lastSeq, countBefore);

  // Follow-up user message re-opens the completed room seamlessly.
  room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@coordinator 再补充一个案例' });
  await workflow.idle();
  assert.equal(room.view(roomId).state, 'running');
  assert.equal(room.status(roomId).state, 'active');
  await codex.finish(coordinator);
});

test('room/v2 checkStalls does not loop when coordinator replies after a stall notice and preserves delivery summary', { timeout: 10000 }, async t => {
  const stallMs = 60000;
  const { room, workflow, input, codex, store } = fixture(t, { room2StallMs: stallMs });
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordinator = room.member(roomId, 'coordinator').session_id;
  await codex.context(coordinator).callTool('board_post', { kind: 'verdict', text: '最终结论已发布。' });
  await codex.finish(coordinator);
  assert.equal(room.view(roomId).summary, '最终结论已发布。');

  const backdate = store.db.prepare('UPDATE wb_room2_messages SET created_at=? WHERE room_id=? AND seq=?');
  backdate.run(Date.now() - stallMs - 1, roomId, room.status(roomId).lastSeq);

  // First stall check nudges coordinator once without clobbering delivery.summary.
  room.checkStalls();
  await workflow.idle();
  assert.equal(room.view(roomId).summary, '最终结论已发布。');
  const firstNotice = room.listMessages(roomId).at(-1);
  assert.match(firstNotice.body, /房间已空闲.*room_complete/);

  // Coordinator replies without calling room_complete or waking any worker -> must NOT trigger another stall loop.
  await codex.context(coordinator).callTool('board_post', { kind: 'chat', text: '已收口，等待用户后续指示。' });
  await codex.finish(coordinator);
  const seqAfterReply = room.status(roomId).lastSeq;
  backdate.run(Date.now() - stallMs - 1, roomId, seqAfterReply);
  const startsBefore = codex.starts.length;
  room.checkStalls();
  await workflow.idle();
  assert.equal(room.status(roomId).lastSeq, seqAfterReply);
  assert.equal(codex.starts.length, startsBefore);

  // Once the user posts a new message, stall detection resumes for the new round.
  room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@coordinator 补充一个问题' });
  await workflow.idle();
  await codex.finish(coordinator, '已补充说明。');
  const seqAfterFollowup = room.status(roomId).lastSeq;
  backdate.run(Date.now() - stallMs - 1, roomId, seqAfterFollowup);
  room.checkStalls();
  await workflow.idle();
  const secondNotice = room.listMessages(roomId).at(-1);
  assert.ok(secondNotice.seq > seqAfterFollowup);
  assert.match(secondNotice.body, /房间已空闲/);
  await codex.finish(coordinator);
});

test('room/v2 recovery settles stale runs, regrants worktrees and delivers an unread mention once', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const { room, workflow, input, codex, store } = f;
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordinator = room.member(roomId, 'coordinator').session_id;
  const tool = codex.context(coordinator).callTool;
  for (const name of ['worker-a', 'worker-b']) await tool('member_add', { name, workspaceMode: 'worktree', brief: `执行 ${name}` });
  await workflow.idle();
  await codex.finish(coordinator);

  // Leave both accepted turns unfinished, as if no completion reached the gateway before exit.
  const mention = room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@worker-a 重启后处理部署字段' });
  await workflow.idle();
  assert.deepEqual(mention.queued, ['worker-a']);
  const a = room.member(roomId, 'worker-a'), b = room.member(roomId, 'worker-b');
  assert.ok(a.last_read_seq < mention.seq);
  for (const worker of [a, b]) {
    assert.equal(worker.state, 'working');
    const stale = store.runRecord(worker.active_run_id);
    assert.equal(stale.state, 'running');
    assert.notEqual(stale.executionEnded, true);
  }
  const board = room.listMessages(roomId);
  const recovered = await f.restart();
  for (const worker of [a, b]) assert.equal(isAllowedCwd(recovered.config, worker.workspace_path), false);

  recovered.workflow.recover();
  assert.equal(recovered.room.member(roomId, a.name).state, 'queued');
  assert.equal(recovered.room.member(roomId, b.name).state, 'stopped');
  for (const worker of [a, b]) {
    const stale = recovered.store.runRecord(worker.active_run_id);
    assert.deepEqual([stale.state, stale.executionEnded, recovered.gateway.runs.slots.has(stale.id)], ['interrupted', true, false]);
    assert.equal(isAllowedCwd(recovered.config, worker.workspace_path), true);
    assert.equal(isAllowedCwd(recovered.config, dirname(worker.workspace_path)), false);
  }
  await recovered.workflow.idle();
  const aNow = recovered.room.member(roomId, a.name), bNow = recovered.room.member(roomId, b.name);
  assert.deepEqual([aNow.state, aNow.session_id, aNow.last_read_seq], ['working', a.session_id, mention.seq]);
  assert.notEqual(aNow.active_run_id, a.active_run_id);
  assert.deepEqual([bNow.state, bNow.session_id, bNow.active_run_id], ['stopped', b.session_id, null]);
  assert.deepEqual(recovered.codex.created, []);
  assert.deepEqual(recovered.codex.resumed, [a.session_id]);
  assert.deepEqual(recovered.codex.starts.map(call => [call.id, call.cwd]), [[a.session_id, a.workspace_path]]);
  assert.match(recovered.codex.starts[0].prompt, /^新增未读消息/);
  assert.match(recovered.codex.starts[0].prompt, /@worker-a 重启后处理部署字段/);
  await recovered.codex.finish(a.session_id);
  await recovered.workflow.idle();
  assert.equal(recovered.codex.starts.length, 1);
  assert.deepEqual(recovered.room.listMessages(roomId), board);
});

test('room/v2 deduplicates requests and fallback output, and enforces member and chat ownership', { timeout: 10000 }, async t => {
  const { room, workflow, input, codex, store, gateway } = fixture(t);
  const started = await room.start(input);
  const { roomId } = started;
  assert.equal(started.created, true);
  assert.deepEqual(await room.start(input), { ...started, created: false });
  await workflow.idle();
  assert.deepEqual(workflow.db.all('delivery').map(d => d.id), [roomId]);
  assert.equal(room.listMessages(roomId).length, 1);
  assert.equal(codex.created.length, 1);
  const coordinator = room.member(roomId, 'coordinator').session_id;
  await codex.finish(coordinator, '未调用 board_post 的最终输出');
  const auto = room.listMessages(roomId).slice(1);
  assert.deepEqual(auto.map(m => [m.senderName, m.kind, m.body]), [['coordinator', 'chat', '未调用 board_post 的最终输出']]);

  const inputMessage = { senderKind: 'user', senderName: 'user', text: '@coordinator 继续任务', requestKey: 'same-message' };
  const first = room.postMessage(roomId, inputMessage);
  const duplicate = room.postMessage(roomId, inputMessage);
  assert.deepEqual(duplicate, { id: first.id, seq: first.seq, duplicate: true, woken: [], queued: [] });
  await workflow.idle();
  assert.equal(room.listMessages(roomId).filter(m => m.body === inputMessage.text).length, 1);
  assert.equal(codex.starts.filter(call => call.id === coordinator).length, 2);
  const tool = codex.context(coordinator).callTool;
  const explicit = await tool('board_post', { text: '这是唯一的显式消息' });
  await codex.finish(coordinator, '这条最终输出不应再次落板');
  assert.deepEqual(room.listMessages(roomId, { afterSeq: first.seq }).map(m => [m.seq, m.body]), [[explicit.seq, '这是唯一的显式消息']]);

  room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '@coordinator 添加两名成员' });
  await workflow.idle();
  const add = codex.context(coordinator).callTool;
  for (const name of ['worker-a', 'worker-b']) await add('member_add', { name, workspaceMode: 'inherit', brief: `执行 ${name}` });
  await workflow.idle();
  const a = room.member(roomId, 'worker-a'), b = room.member(roomId, 'worker-b');
  await codex.finish(b.session_id);
  await codex.finish(coordinator);
  const workerTool = codex.context(a.session_id).callTool;
  const beforeDenials = room.listMessages(roomId);
  for (const name of ['coordinator', b.name]) {
    assert.equal(room.member(roomId, name).state, 'idle');
    await assert.rejects(workerTool('member_kill', { name, force: true }), { code: 'forbidden', status: 403 });
    assert.equal(room.member(roomId, name).state, 'idle');
  }
  assert.deepEqual(room.listMessages(roomId), beforeDenials);

  const chat = store.target('ordinary-chat');
  await assert.rejects(gateway.dispatch(chat, `/resume ${coordinator}`), /不能接管为普通会话/);
  assert.ok(!store.binding(chat));
  assert.ok(!store.route(coordinator));
  assert.equal(store.room2MemberBySession(coordinator).room_id, roomId);
});

test('feature-review prompts only the coordinator and requires a verifier verdict regardless of its wording', async t => {
  const { room, workflow, codex, input } = fixture(t);
  const { roomId } = await room.start({ ...input, playbookId: 'feature-review' });
  await workflow.idle();
  await assert.rejects(room.start({ ...input, playbookId: 'general' }), { code: 'idempotency_conflict' });
  assert.match(codex.starts[0].prompt, /协作剧本：开发 \+ 独立验收/);
  assert.match(codex.starts[0].prompt, /dev（worker \/ worktree）.*自测结果/);
  assert.match(codex.starts[0].prompt, /verifier（verifier \/ inherit）.*kind=verdict/);
  assert.match(codex.starts[0].prompt, /必须等独立验收员.*才能收口/);
  const complete = () => room.completeByMember(roomId, 'coordinator', { summary: '  独立评审完成  ' });
  const blocked = { code: 'verifier_required', status: 409 };
  assert.throws(complete, blocked);
  const post = (senderName, kind, text) => room.postMessage(roomId, { senderName, senderKind: 'member', kind, text });
  await room.addMember(roomId, 'coordinator', { name: 'dev', workspaceMode: 'inherit', brief: '开发' });
  await workflow.idle();
  assert.doesNotMatch(codex.starts.at(-1).prompt, /协作剧本/);
  const worker = post('dev', 'verdict', 'PASS');
  await codex.finish(room.member(roomId, 'dev').session_id);
  assert.throws(complete, blocked);
  await room.addMember(roomId, 'coordinator', { name: 'qa', role: 'verifier', brief: '独立验收' });
  await workflow.idle();
  post('qa', 'chat', 'PASS');
  await codex.finish(room.member(roomId, 'qa').session_id);
  assert.throws(complete, blocked);
  const review = post('qa', 'verdict', 'REJECT 缺少测试');
  await room.killMember(roomId, 'coordinator', { name: 'qa' });
  const handoffs = Array.from({ length: 12 }, (_, i) => {
    const body = '交接 ' + i;
    return { seq: post('dev', 'handoff', body).seq, member: 'dev', body };
  });
  assert.equal(complete().state, 'completed');
  const { receipt } = room.view(roomId);
  assert.equal(receipt.summary, '独立评审完成');
  assert.equal(receipt.playbookId, 'feature-review');
  assert.deepEqual(receipt.verdicts, [
    { seq: worker.seq, member: 'dev', role: 'worker', body: 'PASS' },
    { seq: review.seq, member: 'qa', role: 'verifier', body: 'REJECT 缺少测试' }
  ]);
  assert.deepEqual(receipt.handoffs, handoffs.slice(-10));
});

test('receipt freezes repository and live branch evidence until another completion', async t => {
  const { room, workflow, input, codex, repo } = fixture(t);
  const base = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'initial.txt'), 'pending\n');
  const { roomId } = await room.start(input);
  await workflow.idle();
  assert.deepEqual(room.view(roomId).repoBaselines, [{ repoRoot: repo, head: base, dirty: true }]);
  const dev = await room.addMember(roomId, 'coordinator', { name: 'dev', brief: '实现功能' });
  await workflow.idle();
  await codex.finish(room.member(roomId, 'dev').session_id);
  assert.equal(room.status(roomId).members.find(m => m.name === 'dev').baseCommit, base);
  commitFile(dev.workspacePath, 'feature.txt', 'hello\nworld\n');
  const branchHead = git(dev.workspacePath, ['rev-parse', 'HEAD']);
  commitFile(repo, 'initial.txt', 'ready\n');
  const head = git(repo, ['rev-parse', 'HEAD']);
  const { receipt } = room.complete(roomId, '第一次');
  assert.equal(receipt.revision, 1);
  assert.equal(receipt.playbookId, null);
  assert.ok(receipt.completedAt > 0);
  assert.deepEqual(receipt.repos, [{
    repoRoot: repo, baseCommit: base, headCommit: head, dirtyBefore: true, dirtyAfter: false,
    filesChanged: 1, insertions: 1, deletions: 0, truncated: false,
    files: [{ path: 'initial.txt', insertions: 1, deletions: 0 }]
  }]);
  const [branch] = receipt.branches;
  assert.deepEqual([branch.name, branch.branch, branch.headCommit, branch.merged, branch.removed, branch.insertions],
    ['dev', dev.branch, branchHead, false, false, 2]);
  git(repo, ['merge', '--no-edit', dev.branch]);
  await room.killMember(roomId, 'user', { name: 'dev' });
  assertWorktreeRemoved(repo, dev);
  assert.deepEqual(room.complete(roomId, '重复').receipt, receipt);
  room.postMessage(roomId, { senderKind: 'user', senderName: 'user', text: '继续' });
  const next = room.complete(roomId, '第二次').receipt;
  assert.equal(next.revision, 2);
  assert.equal(next.repos[0].filesChanged, 2);
  assert.equal(next.branches.length, 1);
  assert.deepEqual(next.branches[0], { ...branch, removed: true, merged: true, capturedAt: next.branches[0].capturedAt });
  assert.ok(next.branches[0].capturedAt >= receipt.completedAt);
});

test('repository evidence handles unborn HEAD, missing refs, binary files and truncated numstat totals', t => {
  const { repo } = fixture(t);
  const empty = join(dirname(repo), 'empty');
  git(repo, ['init', '-q', empty]);
  assert.deepEqual(snapshotRepoBaseline(empty), { repoRoot: empty, head: null, dirty: false });
  assert.deepEqual(diffSummary(empty, null), {
    baseCommit: null, headCommit: null, filesChanged: 0, insertions: 0, deletions: 0,
    files: [], truncated: false, indeterminate: true
  });
  const { head } = snapshotRepoBaseline(repo);
  assert.equal(diffSummary(repo, head, 'refs/heads/gone').indeterminate, true);
  assert.equal(diffSummary(repo, null).indeterminate, true);
  commitFile(repo, 'a.bin', Buffer.from([0, 1, 2]));
  commitFile(repo, 'base.txt', 'line1\nline2\n');
  const summary = diffSummary(repo, head, 'HEAD', 1);
  assert.deepEqual(summary, {
    baseCommit: head, headCommit: git(repo, ['rev-parse', 'HEAD']), filesChanged: 2,
    insertions: 2, deletions: 1, truncated: true, files: [{ path: 'a.bin', insertions: 0, deletions: 0 }]
  });
  git(repo, ['mv', 'base.txt', '改名\t文件.txt']);
  git(repo, ['commit', '-qm', 'rename']);
  assert.equal(diffSummary(repo, summary.headCommit).files[0].path, '改名\t文件.txt');
});

test('room/v2 recalls only on coordinator startup, preserves concurrent updates and retains the completed receipt once', async t => {
  const { room, workflow, codex, input } = fixture(t);
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  const recalls = [], outcomes = [];
  workflow.memory = {
    async recallStageDetails(project, args) {
      recalls.push([project, args]);
      started.resolve();
      return result.promise;
    },
    async retainDeliveryOutcome(project, args) {
      outcomes.push([project, args, workflow.readable(args.deliveryId).receipt.summary]);
    }
  };
  const { roomId } = await room.start(input);
  await started.promise;
  workflow.setNotifications(roomId, workflow.readable(roomId).revision, true);
  const items = [{ id: 'm1', text: 'Keep the API', type: 'note', date: null }];
  result.resolve({ status: 'ok', items, text: 'Keep the API' });
  await workflow.idle();
  const delivery = workflow.readable(roomId);
  assert.equal(delivery.notifyFeishu, true);
  assert.ok(Number.isSafeInteger(delivery.memoryRecall.at));
  assert.deepEqual(delivery.memoryRecall, { stage: 'room', status: 'ok', items, at: delivery.memoryRecall.at });
  assert.ok(codex.starts[0].prompt.endsWith('\n\n项目历史记忆（只读参考，当前指令与代码优先）\nKeep the API'));
  await codex.finish(codex.starts[0].id);
  await room.addMember(roomId, 'coordinator', { name: 'qa', role: 'verifier', brief: 'Review' });
  await workflow.idle();
  room.postMessage(roomId, { senderKind: 'member', senderName: 'qa', kind: 'verdict', text: 'PASS @coordinator' });
  await codex.finish(codex.starts[1].id);
  await workflow.idle();
  assert.equal(codex.starts.length, 3);
  for (const start of codex.starts.slice(1)) assert.doesNotMatch(start.prompt, /Keep the API/);
  assert.deepEqual(recalls, [['p', { title: input.title, body: input.goal, stage: 'room' }]]);
  await codex.finish(codex.starts[2].id);
  room.complete(roomId, '  Done  ');
  room.complete(roomId, 'Duplicate');
  await workflow.idle();
  assert.deepEqual(outcomes, [['p', {
    deliveryId: roomId, title: input.title, stage: 'room', summary: 'Done', decisions: ['qa: PASS @coordinator']
  }, 'Done']]);
});
