import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { RoomPreparation } from '../packages/god-workflow/room/prepare.mjs';
import { validatePlan } from '../packages/god-workflow/room/protocol.mjs';
import { workbenchCwdAllowed } from '../packages/god-core/workspaces.mjs';
import { Channels } from '../src/channels/index.mjs';
import { roomFixture } from './fixtures/dark-room.mjs';
import { writeFixture } from './fixtures/dark-room-write.mjs';
import { reviewing, verified } from './fixtures/dark-room-review.mjs';
import { managementFixture } from './fixtures/management.mjs';

test('pausing removes a known unsent room run from the Runs queue', async t => {
  const f = await roomFixture(t), runs = f.gateway.runs;
  const blocker = runs.create({ source: 'task', project: 'p', backend: 'codex', access: 'inspect', cwd: f.repo });
  await runs.schedule(blocker, async () => {}).done;
  await f.w.schedule(f.id);
  const [attempt] = f.active();
  assert.deepEqual(runs.queue.map(job => job.row.id), [attempt.runId]);

  await f.w.pause(f.id, f.row().revision);
  assert.equal(runs.queue.length, 0);
  assert.deepEqual([...runs.slots], [blocker.id]);
  assert.equal(f.w.db.get('attempt', attempt.id).state, 'cancelled');
  assert.equal(f.store.runRecord(attempt.runId).executionEnded, true);
  runs.finish(blocker.id, 'completed');
  await f.w.idle();
  assert.equal(runs.slots.size, 0);
  assert.equal(f.calls.length, 0);
});

test('write tasks can be planned only for develop', async t => {
  const f = await roomFixture(t), attempt = { basis: f.basis(), maxSeq: 0, expectedPlanVersion: 0 };
  const parse = (kind, stage) => validatePlan(JSON.stringify(f.plan([
    f.task('write-task', { kind, stage, expectedArtifacts: ['report'] }),
  ], attempt)), { delivery: f.row(), attempt, tasks: [], artifacts: [], messages: [] });
  for (const kind of ['implementation', 'repair', 'test']) {
    for (const stage of ['analyze', 'design', 'verify']) assert.throws(() => parse(kind, stage), { code: 'invalid_protocol' });
    assert.equal(parse(kind, 'develop').commands[0].kind, kind);
  }
});

test('legacy room preparation reports Flux and loopx enabled', () => {
  const preparation = new RoomPreparation({ db: { all: () => [] } });
  const view = preparation.view({ team: { members: [], missing: [] } });
  assert.deepEqual(view.integrations, { flux: { enabled: true }, loopx: { enabled: true }, origin: 'legacy' });
});

test('pause during native creation cancels the preparing attempt as stale, not unavailable', async t => {
  const f = await roomFixture(t), agent = f.agents[0], create = agent.create;
  agent.create = async (...args) => {
    await f.w.pause(f.id, f.row().revision);
    return create(...args);
  };
  const fail = f.r.fail.bind(f.r);
  let failure;
  f.r.fail = (id, error) => {
    failure = { code: error.code, state: f.w.db.get('attempt', id).state };
    return fail(id, error);
  };

  await f.start();
  const [attempt] = f.attempts();
  assert.deepEqual(failure, { code: 'stale_action', state: 'preparing' });
  assert.ok(attempt.sessionId);
  assert.equal(attempt.state, 'cancelled');
  assert.equal(f.row().state, 'paused');
  assert.equal(f.store.runRecord(attempt.runId).executionEnded, true);
  assert.equal(f.gateway.runs.slots.size, 0);
  assert.equal(f.calls.filter(call => call.method === 'start').length, 0);
});

test('develop recovery authorizes original analyze and design repository sessions', async t => {
  const f = await writeFixture(t, { setup(f) {
    const other = join(f.dir, 'other');
    cpSync(f.repo, other, { recursive: true });
    f.config.projects.p = f.dir;
    f.r.update(f.id, { repositories: [f.repo, other] });
  } });
  assert.equal(f.row().stage, 'develop');
  assert.equal(f.row().workspaces.length, 2);
  const historical = f.attempts().filter(a => ['analyze', 'design'].includes(a.stage) && a.sessionId);
  assert.deepEqual(new Set(historical.map(a => a.stage)), new Set(['analyze', 'design']));
  // A new service configuration has no in-memory grants from these sessions.
  f.w.config = { ...f.config };
  assert.equal(workbenchCwdAllowed(f.w.config, f.repo), false);
  for (const attempt of historical) assert.equal(f.r.authorizeAttempt(attempt), f.repo);
  assert.equal(workbenchCwdAllowed(f.w.config, f.repo), true);
});

test('paused manual release resumes to verified only with valid verification and no active release', async t => {
  const f = await verified(await reviewing(t));
  const receipt = f.w.db.get('artifact', f.row().roomReceipts.verify);
  await f.w.pause(f.id, f.row().revision);
  assert.equal(f.row().state, 'paused');
  f.w.db.update('artifact', receipt.id, receipt.revision, { valid: false });
  await assert.rejects(f.w.continue(f.id, f.row().revision), { code: 'receipt_invalid' });
  assert.equal(f.row().state, 'paused');
  f.w.db.update('artifact', receipt.id, f.w.db.get('artifact', receipt.id).revision, { valid: true });

  const running = f.w.db.create('release', { deliveryId: f.id, kind: 'deploy', state: 'running' });
  await f.w.continue(f.id, f.row().revision);
  await f.w.idle();
  assert.equal(f.row().state, 'paused');
  f.w.db.update('release', running.id, running.revision, { state: 'failed' });

  await f.w.continue(f.id, f.row().revision);
  await f.w.idle();
  assert.equal(f.row().state, 'verified');
  assert.ok(f.w.view(f.id).availableActions.some(a => a.id === 'prepare_release'));
});

test('adopting a new requirement in directory mode clears old scope, workspaces and stop/approval flags', async t => {
  const f = await roomFixture(t, { directory: true });
  f.r.update(f.id, { stage: 'design', state: 'needs_decision', approvalReady: true, scopeSelected: true, repositories: [f.repo], workspaces: [{ root: f.repo }] });
  await f.w.pause(f.id, f.row().revision);
  assert.equal(f.row().stopRequested, true);
  f.setFact({ ...f.fact(), body: '新的需求内容' });
  const changed = await f.w.refreshSource(f.id);

  f.w.adopt(f.id, changed.revision, changed.newSnapshotId);
  await f.w.idle();
  assert.equal(f.row().stopRequested, false);
  assert.equal(f.row().approvalReady, false);
  assert.equal(f.row().scopeSelected, false);
  assert.deepEqual(f.row().repositories, []);
  assert.deepEqual(f.row().workspaces, []);
  assert.equal(f.active()[0]?.stage, 'analyze');
  assert.equal(f.active()[0]?.cwd, f.repo);
});

test('room view reports an active attempt and offers source reauthorization only after it ends', async t => {
  const f = await roomFixture(t), attempt = await f.start();
  const source = f.store.sourceBinding(f.row().sourceId);
  f.gateway.workitems.updateSource(source.id, { authGeneration: source.authGeneration + 1 });
  assert.equal(f.w.view(f.id).attempt?.id, attempt.id);
  assert.ok(!f.w.view(f.id).availableActions.some(a => a.id === 'reauthorize_source'));
  f.gateway.workitems.updateSource(source.id, { authGeneration: source.authGeneration });
  await f.finish(attempt, f.plan([]));
  assert.equal(f.w.view(f.id).attempt, null);
  assert.ok(!f.w.view(f.id).availableActions.some(a => a.id === 'reauthorize_source'));
  f.gateway.workitems.updateSource(source.id, { bindingRevision: source.bindingRevision + 1 });
  const view = f.w.view(f.id);
  assert.deepEqual(view.availableActions[0], { id: 'reauthorize_source', label: '核实原需求连接', expectedRevision: view.revision });
});

test('collaboration on a channel without topics creates neither a message nor a record', async t => {
  const f = managementFixture(t, { channels: { telegram: { ownerChatId: '123' } } });
  const channel = { channel: 'telegram', accountId: 'fixture' };
  f.gateway.channels = new Channels([{ ...channel, capabilities: { topics: false } }], f.store.identity);
  const target = { ...channel, scope: 'private', chatId: '123' };
  await assert.rejects(f.gateway.collaborations.command(target, '/collab p 讨论需求', { senderId: 'owner', chatType: 'p2p' }), {
    message: '协作仅配置的本人可操作。',
  });
  await assert.rejects(f.gateway.collaborations.command(target, '/collab p 讨论需求', { senderId: '123', chatType: 'p2p' }), {
    message: '当前渠道不支持话题协作，请在飞书群或私聊中使用。',
  });
  assert.deepEqual(f.output, []);
  assert.deepEqual(f.store.collaborationRecords(), []);
});

test('unconfirmed room message retries the original payload after refresh or discards without resending', async t => {
  const dir = mkdtempSync('/tmp/darwin-room-retry-ui-');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    rmSync(dir, { recursive: true, force: true });
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  const entry = join(dir, 'room.mjs');
  buildSync({ entryPoints: ['packages/god-ui/room.jsx'], outfile: entry, bundle: true, platform: 'node', format: 'esm', packages: 'external' });
  const { RoomPanel } = await import(pathToFileURL(entry));
  let revision = 8;
  const writes = [];
  const members = [{ memberId: 'coordinator', profile: 'coordinator', name: '协调员', execution: [], questions: [] }];
  const clarification = { id: 'clarification', senderId: 'host', text: '需要补充', classification: 'needs_clarification' };
  const ok = data => ({ ok: true, json: async () => data });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options?.body) {
      writes.push(JSON.parse(options.body));
      if (writes.length !== 2) throw Error('offline');
      return ok({ messageId: 'saved', seq: 2, state: 'saved' });
    }
    if (url.endsWith('/room')) return ok({ revision, members });
    if (url.includes('/tasks')) return ok({ tasks: [], nextCursor: null });
    return ok({ messages: [clarification], nextCursor: null });
  });
  const click = label => act(async () => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent === label);
    assert.ok(button, label);
    button.click();
  });
  const draft = value => act(async () => {
    const textarea = document.querySelector('textarea');
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, value);
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => root.render(React.createElement(RoomPanel, { delivery: { id: 'd', revision, artifacts: [] }, refresh() {} })));
  await click('回答这条澄清');
  await draft('原始正文');
  await click('发送给协调员');
  assert.equal(writes.length, 1);
  revision = 9;
  await click('刷新协作记录');
  await click('用原请求键重试');
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual(writes[1], { requestKey: writes[0].requestKey, expectedRevision: 8, recipientId: 'coordinator', text: '原始正文', replyToMessageId: 'clarification' });
  assert.match(document.body.textContent, /消息已保存（序号 2）/);

  await draft('放弃这条');
  await click('发送给协调员');
  assert.equal(writes[2].expectedRevision, 9);
  assert.notEqual(writes[2].requestKey, writes[0].requestKey);
  await click('放弃草稿');
  assert.equal(writes.length, 3);
  assert.equal(document.querySelector('textarea').value, '');
  assert.equal(document.querySelector('textarea').disabled, false);
  assert.doesNotMatch(document.body.textContent, /原消息提交结果尚未确认/);
});
