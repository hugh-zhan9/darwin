import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { attention, workbenchCard } from '../packages/god-feishu/workbench.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

const startInput = repo => ({
  projectId: 'p', directory: repo, title: 'Swarm 联调', goal: '交付并验证接口',
  coordinatorBackend: 'codex', coordinatorModel: 'test-model', notifyFeishu: false, requestKey: randomUUID()
});
const nativeFetch = globalThis.fetch;

async function finishMember({ gateway, w, threads }, roomId, name) {
  const member = w.room2.member(roomId, name), thread = threads.get(member.session_id), turn = thread.turns.at(-1);
  assert.equal(member.state, 'working');
  thread.status.type = 'idle';
  turn.status = 'completed';
  await gateway.agents.get(member.backend).eventHandler({ type: 'completed', sessionId: thread.id, runId: turn.id, status: 'completed' });
  await w.idle();
}

async function paired(t, gateway) {
  const server = new WorkbenchServer({ gateway });
  const origin = await server.start();
  t.after(() => server.close());
  const ticketResponse = await nativeFetch(origin + '/api/tickets', {
    method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap }
  });
  assert.equal(ticketResponse.status, 200);
  const ticket = new URLSearchParams(new URL((await ticketResponse.json()).url).hash.slice(1)).get('ticket');
  assert.ok(ticket);
  const pair = await nativeFetch(origin + '/api/pair', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket })
  });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get('set-cookie').split(';')[0], { csrf } = await pair.json();
  assert.match(cookie, /^god_workbench=.+$/);
  assert.ok(csrf);
  return {
    origin, csrf, server,
    fetch(path, options) {
      return nativeFetch(origin + path, {
        ...options, headers: { ...options?.headers, Origin: origin, Cookie: cookie }
      });
    }
  };
}

test('room_activity SSE sanitizes agent events without writing or advancing the change stream', { timeout: 10000 }, async t => {
  const fixture = workbenchFixture(t), { gateway, w, threads, store, repo } = fixture;
  const client = await paired(t, gateway);
  const { roomId } = await w.room2.start(startInput(repo));
  await w.idle();
  const member = w.room2.member(roomId, 'coordinator');
  const sessionId = member.session_id, runId = threads.get(sessionId).turns.at(-1).id;
  const send = event => gateway.agents.get(member.backend).eventHandler({ sessionId, runId, ...event });
  const count = () => store.db.prepare('SELECT COUNT(*) AS n FROM wb_events').get().n;
  const before = count(), cursor = client.server.cursor();
  const response = await client.fetch('/api/events?after=' + cursor);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function frame() {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      buffer += value;
    }
    const end = buffer.indexOf('\n\n'), block = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return block;
  }
  const expected = activity => 'event: room_activity\ndata: ' + JSON.stringify({ roomId, member: 'coordinator', activity });
  assert.equal(await frame(), 'event: ready\ndata: {}');
  const raw = 'curl --token sk-secret /Users/private/secret.txt';
  for (const [event, kind, label] of [
    [{ type: 'progress', text: '正在处理：commandExecution\n' + raw }, 'command', '正在执行命令'],
    [{ type: 'tool_progress', tool_name: 'Read', args: raw }, 'read', '正在查阅代码'],
    [{ type: 'item', item: { type: 'fileChange', path: raw } }, 'edit', '正在编辑文件'],
    [{ type: 'progress', text: 'Claude 正在执行：mcp__room2__board_post' }, 'room', '正在同步小黑屋'],
    [{ type: 'tool', name: raw }, 'tool', '正在调用工具'],
    [{ type: 'delta', text: raw }, 'writing', '正在撰写回复'],
    [{ type: 'thinking', text: raw }, 'thinking', '正在思考分析']
  ]) {
    await send(event);
    const { activity } = w.room2.status(roomId).members[0];
    assert.ok(Number.isSafeInteger(activity.since));
    assert.deepEqual(activity, { kind, label, since: activity.since });
    assert.equal(await frame(), expected(activity));
    await send(event); // Same category is throttled, the next category must still arrive immediately.
  }
  await send({ type: 'unknown', text: raw });
  w.room2.config.room2ActivityThrottleMs = 0;
  await send({ type: 'thinking', text: raw });
  assert.equal(await frame(), expected(w.room2.status(roomId).members[0].activity));
  assert.equal(count(), before);
  assert.equal([...client.server.streams][0].cursor, cursor);
  await finishMember(fixture, roomId, 'coordinator');
  assert.equal(await frame(), expected(null));
  assert.equal(w.room2.status(roomId).members[0].activity, null);
  assert.match(await frame(), new RegExp('^id: ' + (cursor + 1) + '\\nevent: change'));
  await reader.cancel();
});

test('room/v2 clears member activity on stop and backend disconnect', async t => {
  const { gateway, w, threads, repo } = workbenchFixture(t);
  const events = [];
  w.on('room_activity', payload => events.push(payload));
  for (const action of ['pause', 'disconnect']) {
    const { roomId } = await w.room2.start(startInput(repo));
    await w.idle();
    const { session_id: sessionId } = w.room2.member(roomId, 'coordinator');
    const agent = gateway.agents.get('codex');
    await agent.eventHandler({ sessionId, runId: threads.get(sessionId).turns.at(-1).id, type: 'tool', name: 'Bash' });
    assert.equal(events.at(-1).activity.kind, 'command');
    if (action === 'pause') await w.room2.pause(roomId);
    else await agent.eventHandler({ type: 'disconnected' });
    assert.deepEqual(events.at(-1), { roomId, member: 'coordinator', activity: null });
    assert.equal(w.room2.status(roomId).members[0].activity, null);
  }
});

test('Workbench exposes stage recall errors and forwards only valid correction document IDs', async t => {
  const { gateway, w, start } = workbenchFixture(t);
  const client = await paired(t, gateway);
  const retained = [];
  w.memory = {
    async recallStageDetails() { return { status: 'error', items: [], text: null, error: 'Unavailable' }; },
    async retain(input) { retained.push(input); return { success: true }; }
  };
  const delivery = await start();
  const { memoryRecall } = await (await client.fetch('/api/deliveries/' + delivery.id)).json();
  assert.ok(Number.isSafeInteger(memoryRecall.at));
  assert.deepEqual(memoryRecall, { stage: 'analyze', status: 'error', items: [], error: 'Unavailable', at: memoryRecall.at });
  const retain = documentId => client.fetch('/api/memory/retain', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-God-Csrf': client.csrf },
    body: JSON.stringify({ title: 'Fact', content: 'Corrected', kind: 'correction', documentId })
  });
  for (const id of ['', ' ', 1, 'x'.repeat(201)]) assert.equal((await retain(id)).status, 400);
  for (const id of [' correction:1 ', 'correction:1', 'x'.repeat(200), null]) assert.equal((await retain(id)).status, 200);
  assert.deepEqual(retained.map(r => r.documentId), ['correction:1', 'correction:1', 'x'.repeat(200), undefined]);
  assert.ok(!Object.hasOwn(retained.at(-1), 'documentId'));
});

test('paired Workbench HTTP serves room/v2 detail, board pagination, notifications, and lifecycle actions', { timeout: 10000 }, async t => {
  const fixture = workbenchFixture(t), { gateway, w, repo, git } = fixture;
  w.room2.config.room2Backends = ['codex', 'claude', 'agy'];
  const client = await paired(t, gateway);
  const request = async (path, body, status = 200) => {
    const response = await client.fetch(path, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-God-Csrf': client.csrf }, body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const { playbooks } = await request('/api/rooms/v2/playbooks');
  assert.deepEqual(playbooks.map(p => [p.id, p.name, p.completionPolicy.requireVerifier]), [
    ['general', '通用协作', false], ['investigate', '只读排查', false],
    ['feature-review', '开发 + 独立验收', true], ['compare-review', '双视角评审', false],
    ['race', '竞速择优（Race）', true]
  ]);
  assert.deepEqual(playbooks.map(p => p.suggestedRoster.map(m => [m.name, m.role, m.workspaceMode])), [
    [], [['analyst', 'worker', 'inherit']], [['dev', 'worker', 'worktree'], ['verifier', 'verifier', 'inherit']],
    [['impl-a', 'worker', 'inherit'], ['impl-b', 'worker', 'inherit']],
    [['racer-a', 'worker', 'worktree'], ['racer-b', 'worker', 'worktree'], ['verifier', 'verifier', 'inherit']]
  ]);
  const input = { ...startInput(repo), playbookId: 'feature-review', requirementRef: { objectId: ' 42 ', title: ' 需求 ' } };
  const startPath = '/api/rooms/v2/start';
  assert.equal((await request(startPath, { ...input, playbookId: 'unknown' }, 400)).error.code, 'invalid_playbook');
  assert.equal((await request(startPath, { ...input, unexpected: true }, 400)).error.code, 'invalid_request');
  for (const requirementRef of [null, [], '42', {}, { unknown: '42' }, { objectId: 42 }, { title: ' ' }, { sourceUrl: 'x'.repeat(301) }]) {
    assert.equal((await request(startPath, { ...input, requirementRef }, 400)).error.code, 'invalid_request');
  }
  assert.equal(w.list().length, 0);
  const { deliveryId, roomId, state, created } = await request(startPath, input);
  assert.ok(deliveryId);
  assert.deepEqual([roomId, state, created], [deliveryId, 'active', true]);
  await w.idle();

  const deliveryPath = '/api/deliveries/' + deliveryId;
  const roomPath = deliveryPath + '/room2', messagesPath = roomPath + '/messages', actionsPath = roomPath + '/actions';
  const delivery = await request(deliveryPath);
  assert.equal(delivery.playbookId, input.playbookId);
  assert.deepEqual(delivery.completionPolicy, { requireVerifier: true });
  assert.deepEqual(delivery.requirementRef, { objectId: '42', title: '需求' });
  assert.deepEqual((await request('/api/deliveries')).deliveries[0].requirementRef, delivery.requirementRef);
  assert.deepEqual([delivery.executionMode, delivery.phaseLabel, delivery.notifyFeishu], ['room/v2', '小黑屋', false]);
  assert.deepEqual(await request(roomPath), delivery.room);
  assert.deepEqual([delivery.room.roomId, delivery.room.goal, delivery.room.directory, delivery.room.state], [roomId, input.goal, repo, 'active']);
  assert.deepEqual(delivery.members, delivery.room.members);
  assert.deepEqual(delivery.members.map(m => [m.name, m.role, m.backend, m.model, m.state]), [
    ['coordinator', 'coordinator', 'codex', 'test-model', 'working']
  ]);
  assert.deepEqual(delivery.messages.map(m => [m.seq, m.senderKind, m.kind, m.body, m.mentions]), [
    [1, 'user', 'brief', input.goal, ['coordinator']]
  ]);
  assert.deepEqual(delivery.availableActions, [
    { id: 'pause', label: '暂停', expectedRevision: delivery.revision },
    { id: 'cancel', label: '取消任务', expectedRevision: delivery.revision },
  ]);

  const text = '请检查 @coordinator';
  const { id: messageId, ...receipt } = await request(messagesPath, { text, requestKey: randomUUID() });
  assert.match(messageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(receipt, { seq: 2, woken: [], queued: ['coordinator'] });
  const first = await request(messagesPath + '?afterSeq=0&limit=1');
  assert.deepEqual(first, { messages: delivery.messages, nextCursor: 1 });
  const second = await request(messagesPath + '?afterSeq=' + first.nextCursor + '&limit=1');
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.messages.map(m => [m.id, m.seq, m.senderName, m.body, m.mentions]), [
    [messageId, 2, 'user', text, ['coordinator']]
  ]);

  const notified = await request(deliveryPath + '/actions', { action: 'notifications', expectedRevision: delivery.revision, enabled: true });
  assert.equal(notified.notifyFeishu, true);
  assert.equal((await request(deliveryPath)).notifyFeishu, true);
  assert.equal((await request(actionsPath, { action: 'unexpected' }, 400)).error.code, 'invalid_action');

  const worker = await w.room2.addMember(roomId, 'coordinator', {
    name: 'worker-a', backend: 'claude', workspaceMode: 'worktree', brief: '实现接口'
  });
  await w.idle();
  writeFileSync(join(worker.workspacePath, 'unmerged.txt'), 'worker changes\n');
  const paused = await request(actionsPath, { action: 'pause' });
  assert.deepEqual([paused.state, paused.room.state], ['paused', 'paused']);
  const kill = { action: 'kill_member', name: worker.name };
  assert.equal((await request(actionsPath, kill, 409)).error.code, 'unmerged_worktree');
  assert.equal(readFileSync(join(worker.workspacePath, 'unmerged.txt'), 'utf8'), 'worker changes\n');
  assert.notEqual((await request(roomPath)).members.find(m => m.name === worker.name).state, 'killed');
  assert.deepEqual(await request(actionsPath, { ...kill, force: true }), {
    name: worker.name, state: 'killed', worktreeCleaned: true
  });
  assert.equal(existsSync(worker.workspacePath), false);
  assert.equal(git(['branch', '--list', worker.branch]), '');
  assert.equal((await request(roomPath)).members.find(m => m.name === worker.name).state, 'killed');

  const resumed = await request(actionsPath, { action: 'resume' });
  assert.deepEqual([resumed.state, resumed.room.state], ['running', 'active']);
  await w.idle();
  await finishMember(fixture, roomId, 'coordinator');
  const summary = '接口联调完成';
  const completed = await request(actionsPath, { action: 'complete', summary });
  assert.deepEqual([completed.state, completed.room.state, completed.summary], ['completed', 'completed', summary]);
  const detail = await request(deliveryPath);
  assert.equal(detail.state, 'completed');
  assert.deepEqual(detail.receipt, completed.receipt);
  assert.equal(detail.receipt.playbookId, 'feature-review');
  assert.deepEqual(detail.receipt.verdicts, []);
  assert.equal(detail.receipt.branches[0].removed, true);
  assert.equal(detail.receipt.branches[0].baseCommit, detail.members.find(m => m.name === worker.name).baseCommit);

  const cancelledId = (await request(startPath, { ...input, requestKey: randomUUID() })).deliveryId;
  assert.notEqual(cancelledId, deliveryId);
  await w.idle();
  const cancelled = await request(`/api/deliveries/${cancelledId}/room2/actions`, { action: 'cancel' });
  assert.deepEqual([cancelled.state, cancelled.room.state], ['cancelled', 'cancelled']);
  assert.equal(cancelled.messages[0].body, input.goal);
});

test('Feishu completion counts repository changes once and only verifier verdicts', () => {
  const w = { room2: { status: () => ({ state: 'completed' }), lastMessage: () => ({ seq: 10 }) } };
  const receipt = { repos: [], branches: [{ filesChanged: 5 }], verdicts: [{ role: 'worker', body: 'PASS' }] };
  const d = { executionMode: 'room/v2', summary: '已完成', receipt };
  assert.equal(attention(w, d).reason, d.summary);
  receipt.verdicts.push({ role: 'verifier', body: '需要修改' });
  assert.equal(attention(w, d).reason, '已完成（独立验收 1 条）');
  receipt.repos.push({ filesChanged: 2, insertions: 4, deletions: 1 }, { filesChanged: 1, insertions: 3, deletions: 0 });
  assert.equal(attention(w, d).reason, '已完成（改动 3 文件 +7/-1，独立验收 1 条）');
});

test('room/v2 sends deduplicated Feishu attention cards and accepts replies from delivered cards', { timeout: 10000 }, async t => {
  const fixture = workbenchFixture(t), { gateway, w, store, repo } = fixture;
  const { management, workbenchNotices } = gateway, room = w.room2;
  room.config.room2MaxHops = 2;
  room.config.room2Backends = ['codex', 'claude', 'agy'];
  const cards = [];
  t.mock.method(gateway.messenger, 'card', async (target, card, valid) => {
    if (valid) assert.equal(valid(), true);
    const receipt = { messageId: randomUUID(), receiptTarget: store.target(target) };
    cards.push({ ...receipt, card });
    return receipt;
  });
  const { roomId } = await room.start(startInput(repo));
  await w.idle();
  await room.addMember(roomId, 'coordinator', { name: 'worker-a', backend: 'claude', workspaceMode: 'inherit', brief: '实现接口' });
  await w.idle();
  await finishMember(fixture, roomId, 'coordinator');
  await finishMember(fixture, roomId, 'worker-a');

  const currentAttention = () => attention(w, w.view(roomId));
  const post = (senderName, text) => room.postMessage(roomId, { senderKind: 'member', senderName, text });
  const internal = post('coordinator', '@worker-a 核对接口');
  assert.deepEqual(internal.woken, ['worker-a']);
  assert.equal(currentAttention(), null);
  await w.idle();
  await finishMember(fixture, roomId, 'worker-a');

  const mention = post('coordinator', '@user 请确认接口范围');
  assert.deepEqual(currentAttention(), { kind: 'room2_mention_user', seq: mention.seq, reason: 'coordinator：@user 请确认接口范围' });
  await workbenchNotices.notify(roomId);
  assert.equal(cards.length, 0);
  w.setNotifications(roomId, w.view(roomId).revision, true);
  await Promise.all([workbenchNotices.notify(roomId), workbenchNotices.notify(roomId)]);
  await w.idle();
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].receiptTarget, store.target('owner'));
  assert.equal(cards[0].receiptTarget.channel, 'feishu');
  assert.equal(cards[0].card.header.title.content, '研发交付 · 小黑屋');
  assert.match(cards[0].card.body.elements[0].content, /coordinator：@user 请确认接口范围/);
  assert.deepEqual(store.db.prepare('SELECT state, message_id FROM wb_notices WHERE delivery_id=?').all(roomId)
    .map(row => [row.state, row.message_id]), [['delivered', cards[0].messageId]]);
  w.setNotifications(roomId, w.view(roomId).revision, false);

  const scope = management.scope(store.target('owner'), { senderId: 'owner', chatType: 'p2p' });
  await workbenchCard(management, scope, roomId);
  const detail = cards.at(-1), elements = detail.card.body.elements;
  assert.equal(detail.card.header.title.content, '小黑屋');
  assert.match(elements[0].content, /成员：coordinator\(idle\) · worker-a\(idle\)/);
  assert.equal(elements[1].content, '**最近的公开板消息**');
  assert.deepEqual(elements.slice(2).filter(e => e.tag === 'markdown').map(e => e.content), [
    '**coordinator**：实现接口', '**coordinator**：@worker-a 核对接口', '**coordinator**：@user 请确认接口范围'
  ]);
  const form = elements.find(e => e.tag === 'form' && e.name === 'room2_reply');
  assert.ok(form);
  assert.ok(form.elements.some(e => e.tag === 'input' && e.name === 'text' && e.required));
  const submitButton = card => card.body.elements.find(e => e.name === 'room2_reply').elements.find(e => e.name === 'room2_submit');
  assert.equal(submitButton(detail.card).form_action_type, 'submit');

  const callback = async ({ receiptTarget, messageId }, button, formValue) => {
    await gateway.receiveCard({
      operator: { open_id: 'owner' }, context: { open_chat_id: receiptTarget.chatId, open_message_id: messageId },
      action: { value: button.behaviors[0].value, form_value: formValue }
    });
    await gateway.idle();
  };
  await callback(detail, submitButton(detail.card), { text: ' 请继续 ' });
  let latest = w.view(roomId);
  assert.deepEqual([latest.messages.at(-1).body, latest.messages.at(-1).mentions], ['请继续', ['coordinator']]);
  assert.deepEqual(latest.members.map(m => [m.name, m.state]), [['coordinator', 'working'], ['worker-a', 'idle']]);

  const replyCard = cards.at(-1);
  assert.notEqual(replyCard.messageId, detail.messageId);
  await callback(replyCard, submitButton(replyCard.card), { text: '@worker-a 请更新进度' });
  latest = w.view(roomId);
  assert.deepEqual([latest.messages.at(-1).body, latest.messages.at(-1).mentions], ['@worker-a 请更新进度', ['worker-a']]);
  assert.equal(latest.members.find(m => m.name === 'worker-a').state, 'working');

  const openCard = cards.at(-1);
  const openButton = openCard.card.body.elements.find(e => e.tag === 'button' && e.text.content === '在本机查看完整任务');
  assert.ok(openButton);
  const opened = [];
  const originalExecFile = childProcess.execFile;
  const captureOpen = (file, args, options, done) => {
    opened.push([file, args, options]);
    queueMicrotask(() => done(null, '', ''));
  };
  childProcess.execFile = captureOpen;
  syncBuiltinESMExports();
  try {
    assert.equal(execFile, captureOpen);
    await callback(openCard, openButton, {});
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
  }
  assert.deepEqual(opened, [['/usr/bin/open', ['darwin://workbench?delivery=' + roomId], { timeout: 5000 }]]);
  assert.match(cards.at(-1).card.body.elements[0].content, /已请求在运行 Darwin 的本机打开工作台/);

  assert.equal(post('coordinator', '@worker-a 第一跳').pausedByHopLimit, undefined);
  assert.equal(post('worker-a', '@coordinator 第二跳').pausedByHopLimit, undefined);
  const hop = post('coordinator', '@worker-a 第三跳');
  assert.equal(hop.pausedByHopLimit, true);
  assert.deepEqual(currentAttention(), {
    kind: 'room2_hop_paused', seq: hop.seq + 1, reason: '已达到自动唤醒上限，房间暂停。请继续房间或在公开板发言。'
  });
  const completed = room.complete(roomId, '已验收');
  assert.deepEqual(currentAttention(), { kind: 'room2_completed', seq: completed.room.lastSeq, reason: '已验收' });
});

test('JSDOM starts a Swarm, posts a member mention, and confirms force removal after the real HTTP conflict', { timeout: 10000 }, async t => {
  const fixture = workbenchFixture(t), { gateway, w, repo, dir } = fixture;
  w.room2.config.room2Backends = ['codex', 'claude', 'agy'];
  const client = await paired(t, gateway);
  const dom = new JSDOM('<div id="root"></div>', { url: client.origin, pretendToBeVisual: true });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    DOMParser: dom.window.DOMParser, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window)
  });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.querySelector('#root'));
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); });
  const bundle = join(dir, 'room2-ui.mjs');
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  buildSync({
    stdin: {
      contents: [
        "export { Delivery } from './packages/god-ui/delivery.jsx';",
        "export { Room2StartForm } from './packages/god-ui/room-v2.jsx';",
        "export { connect } from './packages/god-ui/api.mjs';",
      ].join('\n'),
      resolveDir: resolve('.')
    },
    outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external'
  });
  const { Delivery, Room2StartForm, connect } = await import(pathToFileURL(bundle));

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
      const requests = pending.splice(0);
      await act(async () => { await Promise.all(requests); });
    }
  };
  const click = async (label, parent = document) => {
    const button = [...parent.querySelectorAll('button')].find(b => b.textContent === label);
    assert.ok(button, label);
    assert.equal(button.disabled, false, label);
    await act(async () => button.click());
    await settle();
  };
  const type = (field, value) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  let roomId;
  await act(async () => root.render(React.createElement(Room2StartForm, {
    projects: [{ id: 'p', root: repo, executor: 'codex' }], notifyFeishu: false, onStarted: id => { roomId = id; }
  })));
  const backendOptions = [...document.querySelectorAll('.room2-start select option')].map(o => o.value).filter(v => ['codex', 'claude', 'agy'].includes(v));
  assert.deepEqual(backendOptions, ['codex', 'agy']);
  await type(document.querySelector('.room2-start input[maxlength="200"]'), 'Swarm 联调');
  await type(document.querySelector('.room2-start textarea'), '交付并验证接口');
  await click('启动小黑屋');
  assert.match(roomId, /^[0-9a-f-]{36}$/);
  assert.equal(writes.length, 1);
  const { body: { requestKey: startKey, ...start }, ...startResponse } = writes.shift();
  assert.match(startKey, /^[0-9a-f-]{36}$/);
  assert.deepEqual(startResponse, { path: '/api/rooms/v2/start', status: 200 });
  assert.deepEqual(start, {
    projectId: 'p', directory: repo, title: 'Swarm 联调', goal: '交付并验证接口', coordinatorBackend: 'codex', notifyFeishu: false
  });

  await w.idle();
  const worker = await w.room2.addMember(roomId, 'coordinator', {
    name: 'worker-a', backend: 'claude', workspaceMode: 'worktree', brief: '请实现接口'
  });
  await w.idle();
  await finishMember(fixture, roomId, worker.name);
  writeFileSync(join(worker.workspacePath, 'unmerged.txt'), 'worker changes\n');
  const deliveryPath = '/api/deliveries/' + roomId;
  const room2Delivery = await (await client.fetch(deliveryPath)).json();
  await act(async () => root.render(React.createElement(Delivery, {
    delivery: room2Delivery, refresh() {}, back() {}, perform: fn => fn()
  })));
  await settle();

  const workerCard = [...document.querySelectorAll('.room2-member-card')].find(card => card.querySelector('strong').textContent === '@worker-a');
  assert.ok(workerCard);
  assert.equal(workerCard.querySelector('.room2-state-pill').textContent, '休眠中');
  assert.equal(workerCard.querySelector('.room2-branch-pill').textContent, worker.branch);
  assert.match(document.querySelector('.room2-members-grid').textContent, /@coordinator.*工作中/);
  const board = document.querySelector('[aria-label="公开消息板"]');
  assert.match(board.textContent, /公开协作板.*交付并验证接口.*请实现接口/s);
  const briefMsg = [...board.querySelectorAll('.room2-msg')].find(el => el.textContent.includes('请实现接口'));
  assert.ok(briefMsg);
  assert.match(briefMsg.querySelector('.room2-backend-pill')?.textContent ?? '', /Codex/);

  await click('@worker-a', board);
  const composer = board.querySelector('textarea');
  assert.equal(composer.value, '@worker-a ');
  await type(composer, '@worker-a 请更新进度');
  await click('发送到公开板', board);
  assert.equal(writes.length, 1);
  const { body: { requestKey, ...post }, ...message } = writes[0];
  assert.match(requestKey, /^[0-9a-f-]{36}$/);
  assert.deepEqual(message, { path: deliveryPath + '/room2/messages', status: 200 });
  assert.deepEqual(post, { text: '@worker-a 请更新进度', kind: 'chat', mentions: ['worker-a'] });
  assert.match(board.querySelector('.room2-send-status').textContent, /已发布 #3 · 已唤醒 @worker-a/);
  assert.match(board.querySelector('.room2-board-stream').textContent, /请更新进度/);
  assert.equal(composer.value, '');

  w.room2.postMessage(roomId, { senderKind: 'member', senderName: 'worker-a', kind: 'notice', text: '核验结论已整理' });
  const updatedDelivery = await (await client.fetch(deliveryPath)).json();
  await act(async () => root.render(React.createElement(Delivery, {
    delivery: updatedDelivery, refresh() {}, back() {}, perform: fn => fn()
  })));
  await settle();
  const memberNoticeMsg = [...board.querySelectorAll('.room2-msg')].find(el => el.textContent.includes('核验结论已整理'));
  assert.ok(memberNoticeMsg);
  assert.match(memberNoticeMsg.querySelector('.room2-backend-pill')?.textContent ?? '', /Claude/);
  assert.equal(memberNoticeMsg.querySelector('.room2-kind-chip')?.textContent, '进展同步');
  assert.equal(memberNoticeMsg.classList.contains('is-system-notice'), false);

  await w.idle();
  await finishMember(fixture, roomId, worker.name);
  await click('移除', workerCard);
  const kill = { action: 'kill_member', name: 'worker-a' }, path = deliveryPath + '/room2/actions';
  assert.deepEqual(writes.slice(1), [{ path, body: kill, status: 409 }]);
  assert.equal(existsSync(worker.workspacePath), true);
  const dialog = document.querySelector('[role="dialog"][aria-label="工作区存在未合并改动"]');
  assert.ok(dialog);
  assert.match(dialog.textContent, /@worker-a.*普通移除已中止/);
  assert.ok(dialog.textContent.includes(worker.branch));
  await click('仍强制移除（丢弃 worktree 改动）', dialog);
  assert.deepEqual(writes.slice(2), [{ path, body: { ...kill, force: true }, status: 200 }]);
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(workerCard.querySelector('.room2-state-pill').textContent, '已移除');
  assert.equal(existsSync(worker.workspacePath), false);
});
