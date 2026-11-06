import test from 'node:test';
import assert from 'node:assert/strict';
import { managementFixture } from './fixtures/management.mjs';
import { agentError } from '../src/diagnostics.mjs';

async function task(f, id = 'task', text = '检查提现接口') {
  f.gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } }, message: {
    message_id: id, chat_id: 'dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }),
  } });
  await f.gateway.idle();
  return f.card();
}

test('unbound task chooses a project and submits original text exactly once', async t => {
  const f = managementFixture(t), card = await task(f);
  assert.match(JSON.stringify(card.card), /任务已保存/);
  assert.equal(f.calls.some(c => c.method === 'start'), false);
  const event = await f.click('开始处理', { project: 'q' }, card);
  assert.equal(f.threads.get(f.store.binding('dm')).cwd, f.config.projects.q);
  assert.equal(f.store.input('task').phase, 'accepted');
  assert.equal(f.calls.filter(c => c.method === 'start').length, 1);
  assert.equal(f.calls.find(c => c.method === 'start').input[0].text, '检查提现接口');
  await f.gateway.receiveCard(event); await f.gateway.idle();
  assert.equal(f.calls.filter(c => c.method === 'create').length, 1);
});

test('project choices reject stale, unauthorized and expired inputs before creation', async t => {
  for (const change of ['actor', 'chat', 'binding', 'agent', 'expiry', 'project']) await t.test(change, async t => {
    const f = managementFixture(t), card = await task(f);
    if (change === 'binding') f.store.bind('dm', (await f.add()).id);
    if (change === 'agent') f.store.select('dm', 'pi');
    if (change === 'expiry') f.gateway.inputs.change('task', { expiresAt: 1 });
    const count = f.calls.filter(c => c.method === 'create').length;
    await f.click('开始处理', { project: change === 'project' ? 'missing' : 'p' }, card,
      change === 'actor' ? { operator: { open_id: 'other' } } : change === 'chat' ? { context: { open_chat_id: 'other', open_message_id: card.messageId } } : {});
    assert.equal(f.calls.filter(c => c.method === 'create').length, count);
    assert.equal(f.calls.some(c => c.method === 'start'), false);
  });
});

test('unconfirmed creation cannot be repeated using a sibling input card', async t => {
  const f = managementFixture(t), first = await task(f);
  await f.gateway.management.startForm(f.dmScope, 'task'); const second = f.card();
  let creates = 0;
  f.agents[0].create = async () => { creates++; throw new Error('creation response lost'); };
  await f.click('开始处理', { project: 'p' }, first);
  await f.click('开始处理', { project: 'p' }, second);
  assert.equal(creates, 1);
  assert.equal(f.store.input('task').startRequested, true);
  assert.equal(f.calls.some(c => c.method === 'start'), false);
  await f.input('/dashboard'); assert.match(JSON.stringify(f.card().card), /创建结果待核实.*检查提现接口/);
});

test('known unavailable backend preserves project selection; creation does not depend on an extra notice', async t => {
  const f = managementFixture(t), card = await task(f);
  f.agents[0].available = false;
  await f.click('开始处理', { project: 'p' }, card);
  assert.equal(f.calls.some(c => c.method === 'create'), false);
  assert.equal(f.store.input('task').startRequested, undefined);
  f.agents[0].available = true;
  await f.input('/dashboard'); await f.click('选择项目继续');
  const notice = f.gateway.notice.bind(f.gateway);
  f.gateway.notice = async (...args) => { if (String(args[1]).startsWith('已新建')) throw new Error('notification unavailable'); return notice(...args); };
  await f.click('开始处理', { project: 'p' });
  assert.equal(f.store.input('task').phase, 'accepted');
});

test('evolution summary distinguishes paused, blocked and actually installed work', t => {
  const f = managementFixture(t), e = f.gateway.evolution;
  e.settings.enabled = true; e.paused = () => true;
  e.records = () => [{ state: 'executing' }, { state: 'unknown' }, { state: 'installed', title: '恢复流程优化' }];
  assert.match(e.summary(), /已暂停.*1 项处理中.*1 项需处理.*1 项已安装/);
  assert.match(e.summary(), /最近生效：恢复流程优化/);
});

test('missing or unknown new project opens selection; dashboard exposes unstarted task and evolution', async t => {
  const f = managementFixture(t);
  for (const cmd of ['/new', '/new account']) {
    await f.input(cmd); assert.match(JSON.stringify(f.card().card), /开始新任务/);
    assert.doesNotMatch(JSON.stringify(f.card().card), /不要盲目|未完成/);
  }
  await task(f);
  await f.input('/dashboard');
  assert.match(JSON.stringify(f.card().card), /待选项目.*检查提现接口/);
  assert.match(JSON.stringify(f.card().card), /自迭代未启用/);
  await f.click('选择项目继续'); await f.click('开始处理', { project: 'p' });
  assert.equal(f.store.input('task').phase, 'accepted');
});

test('notLoaded is restored before stop and new; completed failure is not treated as running', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  row.status.type = 'notLoaded'; row.turns = [{ id: 'failed', status: 'failed' }];
  f.agents[0].resume = async () => { row.status.type = 'idle'; return row; };
  await f.input('/stop'); assert.match(JSON.stringify(f.card().card), /当前任务已结束/);
  row.status.type = 'notLoaded';
  await f.input('/new p'); assert.notEqual(f.store.binding('dm'), row.id);
  assert.equal(f.calls.some(c => c.method === 'interrupt' || c.method === 'start'), false);
});

test('recovery cannot stop a new task through an old idle card', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  await f.input('/stop'); const card = f.card();
  row.status.type = 'active'; row.turns = [{ id: 'new', status: 'inProgress' }];
  await f.click('检查恢复', {}, card);
  assert.equal(f.calls.some(c => c.method === 'interrupt'), false);
  assert.match(JSON.stringify(f.card().card), /任务仍在执行/);
});

test('stop button is bound to its exact turn, and continuation only starts once for the original failure', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  row.status.type = 'active'; row.turns = [{ id: 'old', status: 'inProgress' }];
  await f.gateway.management.recovery(f.dmScope, row); const stop = f.card();
  row.turns = [{ id: 'new', status: 'inProgress' }];
  await f.click('停止任务', {}, stop);
  assert.equal(f.calls.some(c => c.method === 'interrupt'), false);
  row.status.type = 'idle'; row.turns = [{ id: 'failed', status: 'failed' }];
  await f.gateway.management.recovery(f.dmScope, row); const first = f.card();
  await f.gateway.management.recovery(f.dmScope, row); const second = f.card();
  await f.click('继续原任务', {}, first);
  await f.click('继续原任务', {}, second);
  assert.equal(f.calls.filter(c => c.method === 'start').length, 1);
  assert.equal(f.calls.find(c => c.method === 'start').id, row.id);
  assert.match(f.calls.find(c => c.method === 'start').input[0].text, /核对已经完成的操作/);
});

test('real unknown submissions still block a freshly restored idle session', async t => {
  const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
  f.gateway.runs.create({ sessionId: row.id, backend: 'codex', project: 'p', state: 'unknown' });
  await assert.rejects(f.input('/new p'));
  assert.equal(f.store.binding('dm'), row.id);
});

test('continuation checks original failed turn again after reads and queue waits', async t => {
  for (const changeOnRead of [2, 3]) await t.test(`read ${changeOnRead}`, async t => {
    const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
    row.turns = [{ id: 'original', status: 'failed' }];
    await f.gateway.management.recovery(f.dmScope, row);
    const read = f.agents[0].read; let reads = 0;
    f.agents[0].read = async id => {
      if (++reads === changeOnRead) row.turns.push({ id: 'different', status: 'completed' });
      return read(id);
    };
    await f.click('继续原任务');
    assert.equal(f.calls.some(c => c.method === 'start'), false);
  });
});

test('saved task attachments survive project selection', async t => {
  const f = managementFixture(t);
  f.gateway.inputs.claim({ messageId: 'attachment', senderId: 'owner', text: '读附件', files: [{ key: 'original', name: 'note.txt' }] }, 'dm');
  let downloaded;
  f.messenger.downloadFiles = async (id, files) => { downloaded = { id, files }; return [{ name: 'note.txt', bytes: Buffer.from('original attachment') }]; };
  await f.gateway.management.startForm(f.dmScope, 'attachment');
  await f.click('开始处理', { project: 'p' });
  assert.equal(downloaded.id, f.store.messageKey('attachment')); assert.equal(downloaded.files[0].key, 'original');
  assert.match(JSON.stringify(f.calls.find(c => c.method === 'start').input), /original attachment/);
  assert.equal(f.store.input('attachment').phase, 'accepted');
});

test('unknown or active state remains blocked after attempted load', async t => {
  for (const state of ['notLoaded', 'active', 'systemError']) await t.test(state, async t => {
    const f = managementFixture(t), row = await f.add(); f.store.bind('dm', row.id);
    row.status.type = state;
    await assert.rejects(f.input('/new p'));
    assert.equal(f.store.binding('dm'), row.id);
    assert.equal(f.calls.filter(c => c.method === 'create').length, 1);
  });
});

test('token refresh error explains backend login and does not prescribe a new conversation', () => {
  const text = agentError({ message: 'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.' }, 'codex');
  assert.match(text, /后台登录/); assert.match(text, /新建会话和解绑无法修复登录/);
});
