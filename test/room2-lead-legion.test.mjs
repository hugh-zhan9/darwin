import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { assertStateReadable, runtimeCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { git } from '../packages/god-core/workspaces.mjs';
import { evaluateCoordinatorShell, evaluateCoordinatorTool } from '../packages/god-workflow/room2/coordinator-gate.mjs';
import { answerAsk } from '../packages/god-workflow/room2/asks.mjs';
import { Gateway } from '../src/gateway.mjs';
import { Store } from '../src/store.mjs';

const nativeFetch = globalThis.fetch;

function simulatedAgent(backend, config, sessions) {
  const agent = {
    id: backend, label: backend, available: true, capabilities: { steer: true },
    created: [], resumed: [], starts: [],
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
    async start(id, input, accept) {
      const session = await agent.read(id);
      const turn = { id: randomUUID(), status: 'inProgress', items: [] };
      session.status.type = 'active';
      session.turns.push(turn);
      agent.starts.push({ id, cwd: session.cwd, prompt: input[0].text, turnId: turn.id });
      accept(turn.id, 'input-accepted');
      return turn;
    },
    async interrupt(id, turnId) {
      const session = await agent.read(id);
      const turn = session.turns.find(t => t.id === turnId) ?? session.turns.at(-1);
      if (turn) turn.status = 'interrupted';
      session.status.type = 'idle';
    },
    async emitUsage(id, usage) {
      const session = await agent.read(id);
      const turn = session.turns.at(-1);
      await agent.eventHandler({ type: 'usage', sessionId: id, runId: turn.id, usage });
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

function commitFile(cwd, file, contents) {
  writeFileSync(join(cwd, file), contents);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', `Add ${file}`]);
}

function fixture(t, overrides = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-room2-lead-')));
  const repo = join(dir, 'repo'), sessions = new Map();
  const config = {
    ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: repo }, stateDir: join(dir, 'state'),
    maxConcurrentRuns: 4, maxConcurrentPerAgent: 4, room2StallMs: 0,
    room2Backends: ['codex', 'claude', 'agy'],
    ...overrides
  };
  git(dir, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.name', 'Room2 Lead Test']);
  git(repo, ['config', 'user.email', 'room2-lead@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'merge.gpgsign', 'false']);
  commitFile(repo, 'base.txt', 'baseline\n');

  const store = new Store(config.stateDir, config);
  const codex = simulatedAgent('codex', config, sessions);
  const claude = simulatedAgent('claude', config, sessions);
  const gateway = new Gateway({ config, store, agents: [codex, claude], log() {} });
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
    projectId: 'p', directory: repo, title: 'Lead & Legion test', goal: '验证 Room2 增强护栏',
    coordinatorBackend: 'codex', requestKey: randomUUID()
  };
  return { dir, repo, config, store, gateway, workflow: gateway.workflow, room: gateway.workflow.room2, codex, claude, input };
}

async function paired(t, gateway) {
  const server = new WorkbenchServer({ gateway });
  const origin = await server.start();
  t.after(() => server.close());
  const ticketRes = await nativeFetch(origin + '/api/tickets', {
    method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap }
  });
  const ticket = new URLSearchParams(new URL((await ticketRes.json()).url).hash.slice(1)).get('ticket');
  const pairRes = await nativeFetch(origin + '/api/pair', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket })
  });
  const cookie = pairRes.headers.get('set-cookie').split(';')[0], { csrf } = await pairRes.json();
  return {
    origin, csrf, server,
    fetch(path, options) {
      return nativeFetch(origin + path, { ...options, headers: { ...options?.headers, Origin: origin, Cookie: cookie } });
    },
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
      const res = await nativeFetch(origin + path, { headers: { Origin: origin, Cookie: cookie } });
      const data = await res.json();
      assert.equal(res.status, expectedStatus, `${path}: ${JSON.stringify(data)}`);
      return data;
    }
  };
}

test('versioned Ask inbox enforces expectedVersion (409 stale), valid options (400), and forbids agent answers (403)', { timeout: 15000 }, async t => {
  const { gateway, workflow, room, codex, input } = fixture(t);
  const client = await paired(t, gateway);
  const { roomId } = await room.start(input);
  await workflow.idle();

  const coordSession = room.member(roomId, 'coordinator').session_id;
  const coordTool = codex.context(coordSession).callTool;

  // Agents cannot forge budget/conflict kinds through ask_create.
  await assert.rejects(
    coordTool('ask_create', { kind: 'budget', title: '伪造预算请求' }),
    { code: 'invalid_ask_kind', status: 400 }
  );

  // Create structured question Ask.
  const ask = await coordTool('ask_create', {
    kind: 'question',
    title: '选择缓存失效策略',
    detail: '写后立即删缓存还是延迟双删？',
    options: [
      { id: 'delete_now', label: '立即删除', description: '简单直接' },
      { id: 'delayed_double', label: '延迟双删', description: '容忍主从延迟' }
    ],
    allowCustom: false
  });
  assert.equal(ask.kind, 'question');
  assert.equal(ask.status, 'open');
  assert.equal(ask.version, 1);
  assert.equal(ask.revision, 1);
  assert.equal(room.view(roomId).state, 'waiting');
  await codex.finish(coordSession);

  // Agents are strictly forbidden from answering asks (MCP tool, runner API, and low-level helper).
  await assert.rejects(
    coordTool('ask_answer', { askId: ask.askId, expectedVersion: 1, choice: 'delete_now' }),
    { code: 'ask_answer_forbidden', status: 403 }
  );
  await assert.rejects(
    room.answerAsk(roomId, { askId: ask.askId, expectedVersion: 1, choice: 'delete_now' }, { actorKind: 'member' }),
    { code: 'ask_answer_forbidden', status: 403 }
  );
  assert.throws(
    () => answerAsk(room.sql, roomId, { askId: ask.askId, expectedVersion: 1, actorKind: 'agent', choice: 'delete_now' }),
    { code: 'ask_answer_forbidden', status: 403 }
  );

  const answerPath = `/api/deliveries/${roomId}/room2/asks/${ask.askId}/answer`;
  // Missing version -> 400.
  assert.equal((await client.post(answerPath, { choice: 'delete_now' }, 400)).error.code, 'invalid_ask_version');
  // Wrong version -> 409 stale.
  assert.equal((await client.post(answerPath, { expectedVersion: 99, choice: 'delete_now' }, 409)).error.code, 'ask_stale');
  // Unknown option -> 400.
  assert.equal((await client.post(answerPath, { expectedVersion: 1, choice: 'unknown_opt' }, 400)).error.code, 'invalid_ask_answer');
  // Free text when allowCustom=false -> 400.
  assert.equal((await client.post(answerPath, { expectedVersion: 1, text: '自定义' }, 400)).error.code, 'invalid_ask_answer');

  // Open asks visible via HTTP GET.
  const listed = await client.get(`/api/deliveries/${roomId}/room2/asks?status=open`);
  assert.equal(listed.asks.length, 1);
  assert.equal(listed.asks[0].askId, ask.askId);

  // Human answers with matching version -> 200, version bumps to 2, coordinator wakes.
  const answered = await client.post(answerPath, { expectedVersion: 1, choice: 'delete_now' }, 200);
  assert.equal(answered.ask.status, 'answered');
  assert.equal(answered.ask.version, 2);
  assert.equal(answered.ask.answeredBy, 'user');
  assert.deepEqual(answered.ask.answer, { choice: 'delete_now' });
  assert.equal(answered.delivery.state, 'running');
  await workflow.idle();
  assert.match(codex.starts.at(-1).prompt, /立即删除/);

  // Re-answering with either old version 1 or new version 2 fails closed with 409 stale.
  assert.equal((await client.post(answerPath, { expectedVersion: 1, choice: 'delayed_double' }, 409)).error.code, 'ask_stale');
  assert.equal((await client.post(answerPath, { expectedVersion: 2, choice: 'delayed_double' }, 409)).error.code, 'ask_stale');

  // Cancelling a room marks remaining open asks as cancelled.
  const secondAsk = await coordTool('ask_create', { kind: 'approval', title: '确认数据库索引变更', options: [{ id: 'approve', label: '批准' }] });
  assert.equal(secondAsk.status, 'open');
  await room.cancel(roomId);
  const afterCancel = room.listAsks(roomId).find(a => a.askId === secondAsk.askId);
  assert.equal(afterCancel.status, 'cancelled');
  assert.equal(afterCancel.version, 2);
});

test('race playbook requires independent verifier, supports conflict resolution choices, and carries forward rework lessons', { timeout: 15000 }, async t => {
  const { gateway, workflow, room, codex, claude, input } = fixture(t);
  const client = await paired(t, gateway);
  const { roomId } = await room.start({ ...input, playbookId: 'race' });
  await workflow.idle();

  assert.match(codex.starts[0].prompt, /协作剧本：竞速择优（Race）/);
  assert.match(codex.starts[0].prompt, /racer-a（worker \/ worktree）/);
  assert.match(codex.starts[0].prompt, /racer-b（worker \/ worktree）/);
  assert.match(codex.starts[0].prompt, /必须等独立验收员（verifier）发布 kind=verdict/);

  const coordSession = room.member(roomId, 'coordinator').session_id;
  const coordTool = codex.context(coordSession).callTool;
  const a = await coordTool('member_add', { name: 'racer-a', backend: 'codex', workspaceMode: 'worktree', brief: '方案 A 实现' });
  const b = await coordTool('member_add', { name: 'racer-b', backend: 'claude', workspaceMode: 'worktree', brief: '方案 B 实现' });
  await workflow.idle();
  assert.notEqual(a.workspacePath, b.workspacePath);
  const aSession = room.member(roomId, 'racer-a').session_id;
  const bSession = room.member(roomId, 'racer-b').session_id;

  // Reject path traversal & single-member conflict declarations.
  await assert.rejects(
    coordTool('conflict_declare', { path: '../outside.mjs', members: ['racer-a', 'racer-b'] }),
    { code: 'invalid_conflict', status: 400 }
  );
  await assert.rejects(
    coordTool('conflict_declare', { path: 'src/shared.mjs', members: ['racer-a', 'racer-a'] }),
    { code: 'invalid_conflict', status: 400 }
  );

  // Declare a shared-file conflict via room tool -> opens versioned conflict Ask.
  const declared = await coordTool('conflict_declare', {
    path: 'packages/shared/schema.mjs',
    members: ['racer-a', 'racer-b'],
    detail: '两位竞速成员都需要改动 schema 定义'
  });
  assert.equal(declared.conflict.path, 'packages/shared/schema.mjs');
  assert.deepEqual(declared.conflict.members, ['racer-a', 'racer-b']);
  assert.equal(declared.ask.kind, 'conflict');
  assert.deepEqual(declared.ask.options.map(o => o.id), ['owner:racer-a', 'first:racer-a', 'owner:racer-b', 'first:racer-b', 'ignore']);

  await codex.finish(coordSession);
  await codex.finish(aSession);
  await claude.finish(bSession);

  // Unknown conflict choice -> 400, stale version -> 409, agent answer -> 403.
  const resolvePath = `/api/deliveries/${roomId}/room2/conflicts/resolve`;
  assert.equal((await client.post(resolvePath, { conflictId: declared.conflict.conflictId, choice: 'merge_both', expectedVersion: 1 }, 400)).error.code, 'invalid_conflict_choice');
  assert.equal((await client.post(resolvePath, { conflictId: declared.conflict.conflictId, choice: 'owner:unknown', expectedVersion: 1 }, 400)).error.code, 'invalid_conflict_choice');
  assert.equal((await client.post(resolvePath, { conflictId: declared.conflict.conflictId, choice: 'owner:racer-a', expectedVersion: 2 }, 409)).error.code, 'ask_stale');
  await assert.rejects(
    room.resolveConflict(roomId, { conflictId: declared.conflict.conflictId, choice: 'owner:racer-a', expectedVersion: 1 }, { actorKind: 'member' }),
    { code: 'ask_answer_forbidden', status: 403 }
  );

  // Valid human resolution -> updates conflict + linked ask + wakes participants with conflict constraint in prompt.
  const resolved = await client.post(resolvePath, { conflictId: declared.conflict.conflictId, choice: 'first:racer-a', expectedVersion: 1 }, 200);
  assert.equal(resolved.conflict.choice, 'first:racer-a');
  assert.equal(resolved.ask.status, 'answered');
  assert.equal(resolved.ask.version, 2);
  await workflow.idle();
  assert.match(codex.starts.filter(s => s.id === aSession).at(-1).prompt, /packages\/shared\/schema\.mjs.*first:racer-a/);

  // Re-resolving same conflict -> 409 conflict_stale.
  assert.equal((await client.post(resolvePath, { conflictId: declared.conflict.conflictId, choice: 'ignore' }, 409)).error.code, 'conflict_stale');

  // Regular worker cannot call lesson_record (403).
  await assert.rejects(
    codex.context(aSession).callTool('lesson_record', { targetMember: 'racer-a', text: '越权写经验' }),
    { code: 'forbidden', status: 403 }
  );

  await codex.finish(coordSession);
  await codex.finish(aSession);
  await claude.finish(bSession);

  // Cannot complete race playbook without independent verifier verdict.
  assert.throws(
    () => room.completeByMember(roomId, 'coordinator', { summary: '跳过验收' }),
    { code: 'verifier_required', status: 409 }
  );

  // Verifier rejects racer-a -> automatically captures carry-forward lesson for racer-a.
  await room.addMember(roomId, 'coordinator', { name: 'verifier', role: 'verifier', backend: 'codex', workspaceMode: 'inherit', brief: '对比两分支择优' });
  await workflow.idle();
  const vSession = room.member(roomId, 'verifier').session_id;
  await codex.context(vSession).callTool('board_post', {
    kind: 'verdict',
    text: 'REJECT @racer-a 缺少 409 并发测试；@coordinator 请安排返工'
  });
  await codex.finish(vSession);
  await workflow.idle();

  const lessons = room.status(roomId).lessons;
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].memberName, 'racer-a');
  assert.equal(lessons[0].authorName, 'verifier');
  assert.match(lessons[0].text, /缺少 409 并发测试/);

  // Rework wakeup prompt for racer-a automatically carries forward the lesson!
  const reworkPrompt = codex.starts.filter(s => s.id === aSession).at(-1).prompt;
  assert.match(reworkPrompt, /返工经验（Lessons/);
  assert.match(reworkPrompt, /缺少 409 并发测试/);

  // After verifier passes, coordinator can complete cleanly.
  await codex.finish(coordSession);
  await codex.finish(aSession);
  room.postMessage(roomId, { senderKind: 'member', senderName: 'verifier', kind: 'verdict', text: 'PASS 选择 racer-a 分支 @coordinator' });
  await workflow.idle();
  const done = room.completeByMember(roomId, 'coordinator', { summary: 'Race 择优完成并验收通过' });
  assert.equal(done.state, 'completed');
});

test('coordinator execution guard enforces orchestrate_only across tools, shell commands, HTTP gate, and live PreToolUse hook', { timeout: 15000 }, async t => {
  // Pure evaluator tests: read-only vs edit/write/shell commands.
  const strict = { role: 'coordinator', policy: { mode: 'orchestrate_only', allowGitMerge: false } };
  const allowMerge = { role: 'coordinator', policy: { mode: 'orchestrate_only', allowGitMerge: true } };

  for (const allowed of [
    { tool_name: 'Read', tool_input: { file_path: 'src/store.mjs' } },
    { tool_name: 'Grep', tool_input: { pattern: 'room2' } },
    { tool_name: 'Glob', tool_input: { pattern: '**/*.mjs' } },
    { tool_name: 'read_file', tool_input: { Path: 'src/store.mjs' } },
    { tool_name: 'mcp__room2__board_post', tool_input: { text: 'hi' } },
    { tool_name: 'member_add', tool_input: { name: 'dev', brief: 'code' } },
    { tool_name: 'Bash', tool_input: { command: 'git status --short' } },
    { tool_name: 'Bash', tool_input: { command: 'git diff main...HEAD | head -n 50' } },
    { tool_name: 'Bash', tool_input: { command: 'git branch --show-current' } },
    { tool_name: 'Bash', tool_input: { command: 'git worktree list' } },
    { tool_name: 'Bash', tool_input: { command: 'rg "a > b" packages/god-workflow/room2 2>/dev/null' } },
    { tool_name: 'Bash', tool_input: { command: 'rg "<<" packages/god-workflow/room2' } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '1,20p' package.json" } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '/name/p' package.json" } },
    { tool_name: 'Bash', tool_input: { command: 'echo $(git rev-parse HEAD)' } },
    { toolName: 'exec_command', toolInput: { cmd: ['bash', '-lc', 'git log -n 5 --oneline'] } }
  ]) {
    const res = evaluateCoordinatorTool(allowed, strict);
    assert.equal(res.decision, 'allow', `expected allow for ${JSON.stringify(allowed)}, got ${res.reason}`);
  }

  for (const denied of [
    { tool_name: 'Edit', tool_input: { file_path: 'src/store.mjs' } },
    { tool_name: 'Write', tool_input: { file_path: 'src/new.mjs', content: 'x' } },
    { tool_name: 'apply_patch', tool_input: { patch: '***' } },
    { tool_name: 'write_to_file', tool_input: { TargetFile: 'src/new.mjs' } },
    { tool_name: 'replace_file_content', tool_input: { TargetFile: 'src/store.mjs' } },
    { tool_name: 'AskUserQuestion', tool_input: { questions: [] } },
    { tool_name: 'ask_answer', tool_input: { askId: '1', choice: 'a' } },
    { tool_name: 'mcp__github__merge_pr', tool_input: {} },
    { tool_name: '', tool_input: {} },
    { tool_name: 'Bash', tool_input: { command: 'echo hack > src/store.mjs' } },
    { tool_name: 'Bash', tool_input: { command: 'cat package.json >/dev/null.txt' } },
    { tool_name: 'Bash', tool_input: { command: 'echo "<<EOF"\nrm -rf packages\nEOF' } },
    { tool_name: 'Bash', tool_input: { command: 'cat <<EOF\n$(rm -rf /tmp/x)\nEOF' } },
    { tool_name: 'Bash', tool_input: { command: "cat <<'EOF'\nhello\nEOF" } },
    { tool_name: 'Bash', tool_input: { command: 'rm -rf packages' } },
    { tool_name: 'Bash', tool_input: { command: "sed -i '' 's/a/b/' file.mjs" } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '1w hacked.txt' package.json" } },
    { tool_name: 'Bash', tool_input: { command: "sed -n 's/a/b/w hacked.txt' package.json" } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '1e id' package.json" } },
    { tool_name: 'Bash', tool_input: { command: 'sed -n -f script.sed package.json' } },
    { tool_name: 'Bash', tool_input: { command: "sed -n '1,5p' -i package.json" } },
    { tool_name: 'Bash', tool_input: { command: 'sort -o hacked.txt package.json' } },
    { tool_name: 'Bash', tool_input: { command: 'rg --pre sh foo src/' } },
    { tool_name: 'Bash', tool_input: { command: 'find . -delete' } },
    { tool_name: 'Bash', tool_input: { command: 'git commit -m "sneaky"' } },
    { tool_name: 'Bash', tool_input: { command: 'git push origin main' } },
    { tool_name: 'Bash', tool_input: { command: 'git -c core.pager=sh diff' } },
    { tool_name: 'Bash', tool_input: { command: 'git diff --output=leak.txt' } },
    { tool_name: 'Bash', tool_input: { command: 'git branch -D feature' } },
    { tool_name: 'Bash', tool_input: { command: 'git merge room/123/dev' } },
    { tool_name: 'Bash', tool_input: { command: 'node -e "process.exit(0)"' } },
    { tool_name: 'Bash', tool_input: { command: 'echo `id`' } },
    { tool_name: 'Bash', tool_input: { command: 'echo $(rm -rf /tmp/x)' } },
    { tool_name: 'Bash', tool_input: { command: 'cat <(id)' } },
    { tool_name: 'Bash', tool_input: { command: 'git status "unclosed' } },
    { toolName: 'shell', toolInput: { cmd: ['bash', '-lc', 'echo x > y.txt'] } }
  ]) {
    const res = evaluateCoordinatorTool(denied, strict);
    assert.equal(res.decision, 'deny', `expected deny for ${JSON.stringify(denied)}`);
  }

  // allowGitMerge permits non-destructive git merge but still denies edits and git push.
  assert.equal(evaluateCoordinatorShell('git merge --no-edit room/abc/dev', allowMerge.policy), null);
  assert.ok(evaluateCoordinatorShell('git push origin main', allowMerge.policy));
  assert.equal(evaluateCoordinatorTool({ tool_name: 'Edit' }, allowMerge).decision, 'deny');

  // Workers and standard-mode coordinators are not blocked.
  assert.equal(evaluateCoordinatorTool({ tool_name: 'Edit' }, { role: 'worker', policy: strict.policy }).decision, 'allow');
  assert.equal(evaluateCoordinatorTool({ tool_name: 'Edit' }, { role: 'coordinator', policy: { mode: 'standard', allowGitMerge: true } }).decision, 'allow');

  // Runner context, HTTP gate route, and real child-process PreToolUse hook execution.
  const { dir, gateway, workflow, room, codex, input } = fixture(t);
  const client = await paired(t, gateway);
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordSession = room.member(roomId, 'coordinator').session_id;
  await room.addMember(roomId, 'coordinator', { name: 'dev', workspaceMode: 'inherit', brief: '实现代码' });
  await workflow.idle();

  assert.match(codex.starts[0].prompt, /协调员执行边界（Orchestration-Only）/);
  assert.equal(codex.context(coordSession).coordinatorGate({ tool_name: 'Edit' }).decision, 'deny');
  assert.equal(codex.context(coordSession).coordinatorGate({ tool_name: 'Read' }).decision, 'allow');

  // Workbench HTTP /gate route checks role & policy.
  assert.equal((await client.post(`/api/deliveries/${roomId}/room2/gate`, { memberName: 'coordinator', tool_name: 'Write' })).decision, 'deny');
  assert.equal((await client.post(`/api/deliveries/${roomId}/room2/gate`, { memberName: 'dev', tool_name: 'Write' })).decision, 'allow');

  // Execute the generated PreToolUse hook script against the live Room2McpBridge /gate endpoint.
  const hook = await room.createCoordinatorHook(roomId, 'coordinator');
  const hookFile = join(dir, 'coordinator-gate.sh');
  writeFileSync(hookFile, hook.script, { mode: 0o700 });
  chmodSync(hookFile, 0o700);

  const runHook = inputText => new Promise((resolveRun, rejectRun) => {
    const child = spawn(hookFile, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', status => resolveRun({ status, stdout, stderr }));
    child.stdin.end(inputText);
  });

  const allowRun = await runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }));
  assert.equal(allowRun.status, 0, allowRun.stderr);

  const denyRun = await runHook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/store.mjs' } }));
  assert.equal(denyRun.status, 2);
  assert.match(denyRun.stderr, /orchestrate_only/);

  const badJsonRun = await runHook('{not json');
  assert.equal(badJsonRun.status, 2);
  assert.match(badJsonRun.stderr, /fail-closed/);

  // Revoking bridge token causes hook to fail closed (HTTP 401 -> exit 2).
  room.bridge.revoke(roomId, 'coordinator');
  const revokedRun = await runHook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'README.md' } }));
  assert.equal(revokedRun.status, 2);
  assert.match(revokedRun.stderr, /HTTP 401/);
});

test('room budget circuit-breaker pauses on maxTurns, maxTokens, maxCostUsd and supports raise/end resume via Ask', { timeout: 15000 }, async t => {
  const { gateway, workflow, room, codex, input } = fixture(t);
  const client = await paired(t, gateway);

  // Invalid budget config fails closed with 400.
  await assert.rejects(
    room.start({ ...input, budget: { maxTurns: 0 }, requestKey: randomUUID() }),
    { code: 'invalid_budget', status: 400 }
  );
  await assert.rejects(
    room.start({ ...input, budget: { maxCostUsd: -1 }, requestKey: randomUUID() }),
    { code: 'invalid_budget', status: 400 }
  );

  // 1) maxTurns circuit-breaker + raise resume.
  const { roomId: turnsRoomId } = await room.start({ ...input, budget: { maxTurns: 2 }, requestKey: randomUUID() });
  await workflow.idle();
  const c1 = room.member(turnsRoomId, 'coordinator').session_id;
  await room.addMember(turnsRoomId, 'coordinator', { name: 'dev', workspaceMode: 'inherit', brief: '写代码' });
  await workflow.idle();
  const d1 = room.member(turnsRoomId, 'dev').session_id;
  await codex.finish(c1);
  // Turn 2 finishes and mentions coordinator -> trying to dispatch Turn 3 must trip maxTurns=2!
  await codex.context(d1).callTool('board_post', { kind: 'handoff', text: '@coordinator 完工' });
  await codex.finish(d1);
  await workflow.idle();

  assert.equal(room.status(turnsRoomId).state, 'paused');
  assert.equal(room.status(turnsRoomId).usage.turns, 2);
  assert.equal(codex.starts.filter(s => s.id === c1).length, 1); // Turn 3 never launched!
  const turnsAsk = room.listAsks(turnsRoomId, { status: 'open', kind: 'budget' })[0];
  assert.ok(turnsAsk);
  assert.deepEqual(turnsAsk.options.map(o => o.id), ['raise', 'end']);

  // Direct resume without raising budget is blocked (409 budget_exceeded).
  assert.throws(() => room.resume(turnsRoomId), { code: 'budget_exceeded', status: 409 });

  // Invalid raiseTo <= observed fails with 400 and does NOT consume the ask!
  await assert.rejects(
    room.answerAsk(turnsRoomId, { askId: turnsAsk.askId, expectedVersion: 1, choice: 'raise', raiseTo: 2 }, { actorKind: 'user' }),
    { code: 'invalid_budget', status: 400 }
  );
  assert.equal(room.listAsks(turnsRoomId, { status: 'open', kind: 'budget' }).length, 1);

  // Answering 'raise' raises maxTurns and resumes execution of Turn 3!
  const raised = await client.post(`/api/deliveries/${turnsRoomId}/room2/asks/${turnsAsk.askId}/answer`, {
    expectedVersion: 1, choice: 'raise', raiseTo: 5
  });
  assert.equal(raised.ask.status, 'answered');
  assert.equal(raised.delivery.budget.maxTurns, 5);
  assert.equal(raised.delivery.room.state, 'active');
  await workflow.idle();
  assert.equal(codex.starts.filter(s => s.id === c1).length, 2);
  await codex.finish(c1);

  // 2) maxTokens circuit-breaker + end termination.
  const { roomId: tokRoomId } = await room.start({ ...input, budget: { maxTokens: 1000 }, requestKey: randomUUID() });
  await workflow.idle();
  const c2 = room.member(tokRoomId, 'coordinator').session_id;
  await codex.emitUsage(c2, { scope: 'turn', inputTokens: 800, outputTokens: 450, totalTokens: 1250, costUsd: 0.05 });
  await codex.finish(c2, '首轮完成');
  await workflow.idle();

  assert.equal(room.status(tokRoomId).state, 'paused');
  assert.equal(room.status(tokRoomId).usage.tokens, 1250);
  const tokAsk = room.listAsks(tokRoomId, { status: 'open', kind: 'budget' })[0];
  assert.ok(tokAsk);
  assert.equal(tokAsk.meta.metric, 'maxTokens');

  const ended = await client.post(`/api/deliveries/${tokRoomId}/room2/asks/${tokAsk.askId}/answer`, {
    expectedVersion: tokAsk.version, choice: 'end'
  });
  assert.equal(ended.delivery.state, 'cancelled');
  assert.equal(ended.delivery.room.state, 'cancelled');
  assert.equal((await client.post(`/api/deliveries/${tokRoomId}/room2/asks/${tokAsk.askId}/answer`, {
    expectedVersion: tokAsk.version, choice: 'raise'
  }, 409)).error.code, 'room_cancelled');

  // 3) maxCostUsd circuit-breaker + raise with custom limit.
  const { roomId: costRoomId } = await room.start({ ...input, budget: { maxCostUsd: 0.5 }, requestKey: randomUUID() });
  await workflow.idle();
  const c3 = room.member(costRoomId, 'coordinator').session_id;
  await codex.emitUsage(c3, { scope: 'session', inputTokens: 200, outputTokens: 100, totalTokens: 300, costUsd: 0.75 });
  await codex.finish(c3, '高成本轮次');
  await workflow.idle();

  assert.equal(room.status(costRoomId).state, 'paused');
  assert.equal(room.status(costRoomId).usage.costUsd, 0.75);
  const costAsk = room.listAsks(costRoomId, { status: 'open', kind: 'budget' })[0];
  assert.equal(costAsk.meta.metric, 'maxCostUsd');
  const raisedCost = await room.answerAsk(costRoomId, { askId: costAsk.askId, expectedVersion: costAsk.version, choice: 'raise', raiseTo: 2.5 });
  assert.equal(raisedCost.view.room.state, 'active');
  assert.equal(raisedCost.view.budget.maxCostUsd, 2.5);
  await workflow.idle();
  await codex.finish(c3);

  // 4) maxHops circuit-breaker opens a budget Ask and answering 'raise' raises maxHops and resumes.
  const { roomId: hopRoomId } = await room.start({ ...input, budget: { maxHops: 1 }, requestKey: randomUUID() });
  await workflow.idle();
  const c4 = room.member(hopRoomId, 'coordinator').session_id;
  await room.addMember(hopRoomId, 'coordinator', { name: 'helper', workspaceMode: 'inherit', brief: '协助' });
  await workflow.idle();
  const h4 = room.member(hopRoomId, 'helper').session_id;
  await codex.finish(c4);
  await codex.finish(h4);
  room.postMessage(hopRoomId, { senderKind: 'user', senderName: 'user', text: '@coordinator 开始' });
  await workflow.idle();
  await codex.context(c4).callTool('board_post', { text: '@helper 第一跳' });
  await codex.finish(c4);
  await workflow.idle();
  const hop2 = await codex.context(h4).callTool('board_post', { text: '@coordinator 第二跳' });
  assert.equal(hop2.pausedByHopLimit, true);
  assert.equal(hop2.pausedByBudget, true);
  await codex.finish(h4);
  const hopAsk = room.listAsks(hopRoomId, { status: 'open', kind: 'budget' })[0];
  assert.ok(hopAsk);
  assert.equal(hopAsk.meta.metric, 'maxHops');
  const raisedHop = await room.answerAsk(hopRoomId, { askId: hopAsk.askId, expectedVersion: hopAsk.version, choice: 'raise' });
  assert.equal(raisedHop.view.room.state, 'active');
  assert.ok(raisedHop.view.budget.maxHops > 2);
  await workflow.idle();
  await codex.finish(c4);

  // 5) Parallel queued racers respect maxTurns without overshoot, and concurrent schedule() never double-dispatches.
  const { roomId: raceRoomId } = await room.start({ ...input, budget: { maxTurns: 2 }, requestKey: randomUUID() });
  await workflow.idle();
  const c5 = room.member(raceRoomId, 'coordinator').session_id;
  await codex.finish(c5); // Turn 1 complete (usage.turns === 1).

  // Insert two queued racers simultaneously (simulating parallel wakeup of two racers at turns=1, maxTurns=2).
  const now = Date.now();
  for (const name of ['racer-a', 'racer-b']) {
    room.sql.prepare(`INSERT INTO wb_room2_members
      (room_id, name, role, backend, model, workspace_mode, workspace_path, state, added_by, created_at, updated_at)
      VALUES (?, ?, 'worker', 'codex', '', 'inherit', ?, 'idle', 'coordinator', ?, ?)`)
      .run(raceRoomId, name, room.room(raceRoomId).directory, now, now);
  }
  const seqBefore = room.lastMessage(raceRoomId).seq;
  room.insertMessage(raceRoomId, {
    seq: seqBefore + 1, senderKind: 'member', senderName: 'coordinator', kind: 'brief',
    text: '@racer-a @racer-b 并行竞速', mentions: ['racer-a', 'racer-b']
  });
  room.setMemberState(raceRoomId, 'racer-a', 'queued');
  room.setMemberState(raceRoomId, 'racer-b', 'queued');

  // Invoke schedule() concurrently twice: must NOT double-dispatch racer-a AND must NOT overshoot maxTurns=2!
  await Promise.all([room.schedule(raceRoomId), room.schedule(raceRoomId)]);
  await workflow.idle();

  assert.equal(room.status(raceRoomId).usage.turns, 2);
  const ra = room.member(raceRoomId, 'racer-a');
  const rb = room.member(raceRoomId, 'racer-b');
  assert.equal(ra.state, 'working');
  assert.equal(codex.starts.filter(s => s.id === ra.session_id).length, 1);
  assert.equal(rb.session_id, null); // Turn 3 was strictly prevented!

  // Once racer-a finishes Turn 2, deferred racer-b triggers clean budget pause with Ask (observed=2, limit=2).
  await codex.finish(ra.session_id, 'racer-a 完工');
  await workflow.idle();
  assert.equal(room.status(raceRoomId).state, 'paused');
  assert.equal(room.status(raceRoomId).usage.turns, 2);
  const raceAsk = room.listAsks(raceRoomId, { status: 'open', kind: 'budget' })[0];
  assert.ok(raceAsk);
  assert.equal(raceAsk.meta.metric, 'maxTurns');
  assert.equal(raceAsk.meta.observed, 2);

  // Raising budget wakes racer-b to execute Turn 3!
  await room.answerAsk(raceRoomId, { askId: raceAsk.askId, expectedVersion: raceAsk.version, choice: 'raise', raiseTo: 4 });
  await workflow.idle();
  const rbAfter = room.member(raceRoomId, 'racer-b');
  assert.equal(rbAfter.state, 'working');
  assert.equal(room.status(raceRoomId).usage.turns, 3);
  await codex.finish(rbAfter.session_id, 'racer-b 完工');
});

test('additive SQLite migration upgrades pre-Track-2 room2 databases cleanly without breaking runtime-compat', { timeout: 10000 }, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'darwin-room2-migrate-')));
  const repo = join(dir, 'repo'), stateDir = join(dir, 'state');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.name', 'Migrate']);
  git(repo, ['config', 'user.email', 'migrate@example.invalid']);
  commitFile(repo, 'a.txt', 'v1\n');

  const config = { ownerOpenId: 'owner', botOpenId: 'bot', projects: { p: repo }, stateDir, room2StallMs: 0 };
  // Create a store first, then simulate an older DB missing the new tables & columns.
  const initial = new Store(stateDir, config);
  const roomId = randomUUID();
  const now = Date.now();
  initial.db.prepare('INSERT INTO wb_deliveries (id, revision, data) VALUES (?, 0, ?)').run(roomId, JSON.stringify({
    executionMode: 'room/v2', minReader: 4, roomId, project: 'p', title: 'Legacy Room', stage: 'room',
    state: 'running', active: true, directory: repo, repositories: [repo], createdAt: now
  }));
  initial.db.exec(`
    DROP TABLE wb_room2_asks;
    DROP TABLE wb_room2_conflicts;
    DROP TABLE wb_room2_lessons;
    DROP TABLE wb_room2_rooms;
    CREATE TABLE wb_room2_rooms (
      id TEXT PRIMARY KEY,
      source_key TEXT UNIQUE,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      project TEXT NOT NULL,
      repo_roots_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','paused','verifying','completed','cancelled')),
      hop_count INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  initial.db.prepare(`INSERT INTO wb_room2_rooms
    (id, source_key, title, goal, project, repo_roots_json, state, hop_count, revision, created_at, updated_at)
    VALUES (?, NULL, 'Legacy Room', 'Old goal', 'p', ?, 'active', 0, 1, ?, ?)`)
    .run(roomId, JSON.stringify([repo]), now, now);
  initial.db.prepare(`INSERT INTO wb_room2_members
    (room_id, name, role, backend, model, workspace_mode, workspace_path, state, added_by, created_at, updated_at)
    VALUES (?, 'coordinator', 'coordinator', 'codex', '', 'inherit', ?, 'idle', 'user', ?, ?)`)
    .run(roomId, repo, now, now);
  initial.db.prepare(`INSERT INTO wb_room2_messages
    (room_id, seq, id, request_key, sender_kind, sender_name, mentions_json, kind, body, created_at)
    VALUES (?, 1, ?, 'req-1', 'user', 'user', '["coordinator"]', 'brief', 'Old goal', ?)`)
    .run(roomId, randomUUID(), now);
  initial.close();

  // Reopen with upgraded Store: must migrate additively and keep readerVersion <= 4.
  const upgraded = new Store(stateDir, config);
  const compat = assertStateReadable(stateDir, runtimeCompatibility);
  assert.ok(compat.minReader <= 4);
  const cols = upgraded.db.prepare('PRAGMA table_info(wb_room2_rooms)').all().map(c => c.name);
  assert.ok(cols.includes('budget_json'));
  assert.ok(cols.includes('budget_state_json'));
  assert.ok(cols.includes('coordinator_policy_json'));

  const sessions = new Map();
  const codex = simulatedAgent('codex', config, sessions);
  const gateway = new Gateway({ config, store: upgraded, agents: [codex], log() {} });
  const status = gateway.workflow.room2.status(roomId);
  assert.equal(status.title, 'Legacy Room');
  assert.equal(status.budget.maxHops, 20);
  assert.equal(status.coordinatorPolicy.mode, 'orchestrate_only');
  assert.deepEqual(status.asks, []);
  const ask = gateway.workflow.room2.createAskByMember(roomId, 'coordinator', { kind: 'question', title: '升级后提问' });
  assert.equal(ask.version, 1);
  gateway.runs.close();
  await gateway.close();
  upgraded.close();
});

test('JSDOM room-v2 UI renders open versioned Ask and submits answer with expectedVersion', { timeout: 15000 }, async t => {
  const { dir, gateway, workflow, room, codex, input } = fixture(t);
  const client = await paired(t, gateway);
  const { roomId } = await room.start(input);
  await workflow.idle();
  const coordSession = room.member(roomId, 'coordinator').session_id;
  const declared = await codex.context(coordSession).callTool('conflict_declare', {
    path: 'src/shared.mjs',
    members: ['racer-a', 'racer-b'],
    detail: '两人同时改共享文件'
  });
  await codex.finish(coordSession);

  const dom = new JSDOM('<div id="root"></div>', { url: client.origin, pretendToBeVisual: true });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    DOMParser: dom.window.DOMParser, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window)
  });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.querySelector('#root'));
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); });

  const bundle = join(dir, 'room2-ask-ui.mjs');
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  buildSync({
    stdin: {
      contents: [
        "export { Room2Delivery } from './packages/god-ui/room-v2.jsx';",
        "export { connect } from './packages/god-ui/api.mjs';"
      ].join('\n'),
      resolveDir: resolve('.')
    },
    outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external'
  });
  const { Room2Delivery, connect } = await import(pathToFileURL(bundle));

  const pending = [], writes = [];
  t.mock.method(globalThis, 'fetch', (path, options) => {
    const result = client.fetch(path, options).then(async response => {
      const data = await response.json();
      if (options?.method === 'POST') writes.push({ path, body: JSON.parse(options.body), status: response.status });
      return { ok: response.ok, status: response.status, json: async () => data };
    });
    pending.push(result);
    return result;
  });
  await connect();
  const settle = async () => {
    while (pending.length) {
      const reqs = pending.splice(0);
      await act(async () => { await Promise.all(reqs); });
    }
  };
  const delivery = await client.get(`/api/deliveries/${roomId}`);
  await act(async () => root.render(React.createElement(Room2Delivery, {
    delivery, refresh() {}, back() {}, perform: fn => fn()
  })));
  await settle();

  const askSection = document.querySelector('[aria-label="待你决策"]');
  assert.ok(askSection);
  assert.match(askSection.textContent, /路径冲突：src\/shared\.mjs/);
  const btn = [...askSection.querySelectorAll('button')].find(b => b.textContent === '仅由 @racer-a 修改');
  assert.ok(btn);
  await act(async () => btn.click());
  await settle();

  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, `/api/deliveries/${roomId}/room2/asks/${declared.ask.askId}/answer`);
  assert.deepEqual(writes[0].body, { expectedVersion: 1, choice: 'owner:racer-a' });
  assert.equal(writes[0].status, 200);
  assert.equal(room.status(roomId).conflicts[0].choice, 'owner:racer-a');
});
