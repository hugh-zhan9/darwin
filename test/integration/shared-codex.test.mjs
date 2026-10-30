import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexRpc } from '../../src/rpc.mjs';
import { Gateway } from '../../src/gateway.mjs';
import { Store } from '../../src/store.mjs';
import { HANDOFF_SUMMARY, verifyNativeHandoff } from './handoff-fixture.mjs';

async function until(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(50); }
  throw new Error('timed out waiting for Codex test condition');
}

test('real Codex: CLI history and live controls, plus concurrent project-group topics', { timeout: 60000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-live-'));
  // macOS Unix-domain sockets have a short path limit.
  const socketPath = join(root, 'c.sock');
  const home = join(root, 'codex-home');
  const project = join(root, 'project');
  mkdirSync(home); mkdirSync(project);
  let hold = false;
  let handoffMode = false;
  let inferenceRequests = 0, commandPending = false;
  const requestedModels = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    if (req.url === '/health') { res.end('full-access-network'); return; }
    let raw = '';
    try {
      for await (const chunk of req) raw += chunk;
    } catch (error) {
      // The interrupt/teardown cases can cancel an in-flight image body.
      if (req.aborted && error.code === 'ECONNRESET') return;
      throw error;
    }
    inferenceRequests++; requestedModels.push(JSON.parse(raw).model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    const item = { id: 'msg_test', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: handoffMode ? JSON.stringify(HANDOFF_SUMMARY) : 'local fixture reply', annotations: [] }] };
    emit({ type: 'response.created', response: { id: 'resp_test', status: 'in_progress', output: [] } });
    if (hold) return; // Remain active until another client interrupts the turn.
    if (commandPending) {
      commandPending = false;
      const body = JSON.parse(raw), names = body.tools.map(tool => tool.name);
      const name = ['exec_command', 'shell_command', 'shell'].find(name => names.includes(name));
      assert.ok(name, JSON.stringify(names));
      const command = `curl -fsS --max-time 3 http://127.0.0.1:${server.address().port}/health > ${root}/full-access.txt`;
      const args = name === 'shell' ? { command: ['/bin/sh', '-c', command], workdir: project } : name === 'shell_command' ? { command, workdir: project } : { cmd: command, workdir: project };
      const call = { id: `fc_${inferenceRequests}`, type: 'function_call', name, call_id: `call_${inferenceRequests}`, arguments: JSON.stringify(args) };
      emit({ type: 'response.output_item.done', output_index: 0, item: call });
      emit({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [call], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end(); return;
    }
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
    emit({ type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    emit({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
    emit({ type: 'response.output_item.done', output_index: 0, item });
    emit({ type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  writeFileSync(join(home, 'config.toml'), `model = "fixture-model"\nmodel_provider = "fixture"\napproval_policy = "never"\nsandbox_mode = "read-only"\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`);
  const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: home, TMPDIR: tmpdir(), NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', RUST_LOG: 'error' };
  const backend = spawn('codex', ['app-server', '--listen', `unix://${socketPath}`], { env, detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let diagnostics = '';
  backend.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-4000); });
  let terminal, gatewayRpc, store, cli;
  let cliExited;
  t.after(async () => {
    if (diagnostics) console.error('isolated backend diagnostics:', diagnostics);
    cli?.stdin.end();
    if (cliExited) await cliExited;
    terminal?.close(); gatewayRpc?.close(); store?.close();
    const exited = new Promise(resolve => backend.once('exit', resolve));
    process.kill(-backend.pid, 'SIGTERM');
    await Promise.race([exited, delay(1000)]);
    try { process.kill(-backend.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    rmSync(socketPath, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  await until(() => { if (backend.exitCode !== null) throw new Error(diagnostics); return existsSync(socketPath); });
  terminal = new CodexRpc({ socketPath, env });
  gatewayRpc = new CodexRpc({ socketPath, env });
  terminal.socket.on('error', error => console.error('test transport:', error.message));
  await terminal.initialize(); await gatewayRpc.initialize();
  const config = { maxConcurrentRuns: 20, maxConcurrentPerAgent: 20, projects: { test: project }, ownerOpenId: 'fixture', botOpenId: 'bot', allowedGroupIds: [] };
  store = new Store(join(root, 'state'), config);
  const replies = [], acknowledgements = [], approvals = [];
  gatewayRpc.on('request', request => approvals.push(request.method));
  let topicSequence = 0;
  const messenger = { acknowledge: async messageId => acknowledgements.push(messageId), downloadImages: async () => ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg=='], openTopic: async (chatId, rootMessageId) => ({ ...(typeof chatId === 'object' ? chatId : {}), chatId: typeof chatId === 'string' ? chatId : chatId.chatId, rootMessageId, topicId: `omt_fixture_${++topicSequence}` }), approval: async target => ({ messageId: 'card1', receiptTarget: store.target(target) }), send: async (chat, text) => replies.push({ chat, text }), progress: async () => {}, finish: async () => {} };
  messenger.card = async (target, card) => messenger.send(target, card.body.elements.map(element => element.content).join('\n'));
  let gateway = new Gateway({ config, rpc: gatewayRpc, store, messenger });
  await gateway.dispatch('dm', '/new test');
  let threadId = store.binding('dm');
  assert.ok(threadId);
  await gateway.dispatch('dm', '/model fixture-chosen', { senderId: 'fixture', chatType: 'p2p' });
  assert.equal(inferenceRequests, 0);
  assert.equal(store.binding('dm'), threadId);
  commandPending = true;
  await gateway.dispatch('dm', 'hello fixture');
  // A turn/start acknowledgement can precede rollout persistence. Verify the completed
  // fixture result before testing cross-client history resume; active controls are exercised below.
  await until(() => replies.some(reply => reply.text === 'local fixture reply'));
  await until(async () => (await terminal.request('thread/read', { threadId, includeTurns: true })).thread.status.type === 'idle');
  const resumed = await terminal.request('thread/resume', { threadId });
  assert.equal(resumed.thread.id, threadId);
  assert.ok(requestedModels.every(model => model === 'fixture-chosen'));
  assert.equal(resumed.model, 'fixture-chosen');
  assert.equal(resumed.approvalPolicy, 'never');
  assert.equal(resumed.sandbox.type, 'dangerFullAccess');
  await until(() => replies.some(reply => reply.text === 'local fixture reply'));
  await until(async () => (await terminal.request('thread/read', { threadId, includeTurns: true })).thread.status.type === 'idle');
  assert.equal(readFileSync(join(root, 'full-access.txt'), 'utf8'), 'full-access-network');
  assert.deepEqual(approvals, []);
  await gateway.dispatch('dm', '/death');
  await gateway.dispatch('dm', `/resume ${threadId}`);
  const resumedFull = await terminal.request('thread/resume', { threadId });
  assert.equal(resumedFull.approvalPolicy, 'never'); assert.equal(resumedFull.sandbox.type, 'dangerFullAccess');
  rmSync(join(root, 'full-access.txt')); commandPending = true;
  await gateway.dispatch('dm', 'network after resume');
  await until(() => existsSync(join(root, 'full-access.txt')));
  await until(async () => (await terminal.request('thread/read', { threadId, includeTurns: true })).thread.status.type === 'idle');
  assert.equal(readFileSync(join(root, 'full-access.txt'), 'utf8'), 'full-access-network'); assert.deepEqual(approvals, []);
  await gateway.dispatch('dm', '/death');
  // Save a historical session in a separate CLI process, then resume it here.
  const historical = spawn('codex', ['exec', '--json', '--skip-git-repo-check', '-C', project, 'saved history fixture'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let historyOutput = '', historyError = '';
  historical.stdout.on('data', data => { historyOutput += data; });
  historical.stderr.on('data', data => { historyError += data; });
  const historyExit = await new Promise((resolve, reject) => { historical.once('error', reject); historical.once('exit', resolve); });
  assert.equal(historyExit, 0, historyError);
  const historyStarted = historyOutput.trim().split('\n').map(line => JSON.parse(line)).find(event => event.type === 'thread.started');
  assert.ok(historyStarted?.thread_id);
  assert.notEqual(historyStarted.thread_id, threadId);
  threadId = historyStarted.thread_id;
  // 模拟重启后的停放绑定：Codex 历史未加载，当前选择 Claude 且已解绑。
  assert.equal((await gatewayRpc.request('thread/read', { threadId, includeTurns: false })).thread.status.type, 'notLoaded');
  store.bind('dm', threadId);
  store.select('dm', 'claude');
  await gateway.dispatch('dm', '/death');
  const beforeSwitch = inferenceRequests;
  await gateway.dispatch('dm', '/cc codex', { senderId: 'fixture', chatType: 'p2p' });
  assert.equal(store.selected('dm'), 'codex');
  assert.equal(store.binding('dm'), threadId);
  assert.equal(inferenceRequests, beforeSwitch, 'switch only resumes history; it must not submit a model request');
  await gateway.dispatch('dm', '/status');
  assert.match(replies.at(-1).text, /local fixture reply/);
  const external = await terminal.request('thread/resume', { threadId });
  assert.equal(external.sandbox.type, 'readOnly', 'external history is not silently upgraded');
  const beforeLocal = replies.length;
  const local = await terminal.request('turn/start', { threadId, input: [{ type: 'text', text: 'terminal-only task' }] });
  await until(async () => (await terminal.request('thread/read', { threadId, includeTurns: true })).thread.turns.some(turn => turn.id === local.turn.id && turn.status === 'completed'));
  await gateway.idle();
  assert.equal(replies.length, beforeLocal, 'a bound terminal task must stay silent by default');
  await gateway.dispatch('dm', '/sync on');
  const beforeSync = replies.length;
  await terminal.request('turn/start', { threadId, input: [{ type: 'text', text: 'explicitly synced terminal task' }] });
  await until(() => replies.slice(beforeSync).some(reply => reply.text === 'local fixture reply'));
  await until(async () => (await terminal.request('thread/read', { threadId, includeTurns: false })).thread.status.type === 'idle');
  await gateway.dispatch('dm', '/sync off');
  // A real TUI also connects with --remote and displays this thread's history.
  hold = true;
  cli = spawn('python3', ['test/integration/terminal.py', `unix://${socketPath}`, threadId, 'wait for more instructions'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let cliOutput = '', cliError = '';
  cli.stdout.on('data', data => { cliOutput += data; });
  cli.stderr.on('data', data => { cliError += data; });
  cliExited = new Promise((resolve, reject) => { cli.once('error', reject); cli.once('exit', resolve); });
  await until(() => { if (cli.exitCode !== null) throw new Error(cliError); return cliOutput.includes('CLI_SHARED_HISTORY_VISIBLE'); });
  const started = await until(async () => {
    const thread = (await terminal.request('thread/read', { threadId, includeTurns: true })).thread;
    const turn = thread.turns.find(turn => turn.status === 'inProgress');
    return turn && { turn };
  });
  await until(async () => (await gatewayRpc.request('thread/read', { threadId, includeTurns: true })).thread.turns.some(turn => turn.id === started.turn.id && turn.status === 'inProgress'));
  await gateway.dispatch('dm', 'new guidance from Feishu');
  assert.match(replies.at(-1).text, /补充要求/);
  await gateway.dispatch('dm', '/stop');
  const final = await until(async () => {
    const thread = (await terminal.request('thread/read', { threadId, includeTurns: true })).thread;
    return thread.turns.find(turn => turn.id === started.turn.id && turn.status === 'interrupted');
  });
  assert.equal(final.id, started.turn.id);
  cli.stdin.end();
  assert.equal(await cliExited, 0, cliError);
  assert.ok(inferenceRequests >= 1);

  let messageSequence = 0;
  const groupMessage = (text, topicId) => gateway.receive({ sender: { sender_type: 'user', sender_id: { open_id: 'fixture' } }, message: {
    message_id: `group-${++messageSequence}`, chat_id: 'group', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text }),
    mentions: topicId ? [] : [{ id: { open_id: 'bot' } }], thread_id: topicId,
  } });
  groupMessage('/bind test'); await gateway.idle();
  groupMessage('/new'); groupMessage('/new'); await gateway.idle();
  let topics = store.bindings().filter(row => row.topic_id);
  assert.equal(topics.length, 2);
  assert.notEqual(topics[0].thread_id, topics[1].thread_id);
  const emptyId = topics[0].thread_id;
  groupMessage(`/death ${emptyId}`); await gateway.idle();
  groupMessage(`/resume ${emptyId}`); await gateway.idle();
  assert.ok(store.route(emptyId));
  // Reconnect as a new client before the first turn. Empty loaded threads have
  // no persisted rollout, so ordinary thread/resume alone cannot restore them.
  gateway.stopped = true; gatewayRpc.close();
  gatewayRpc = new CodexRpc({ socketPath }); await gatewayRpc.initialize();
  gateway = new Gateway({ config, rpc: gatewayRpc, store, messenger });
  await gateway.restore();
  topics = store.bindings().filter(row => row.topic_id);
  for (const row of topics) {
    groupMessage('/status', row.topic_id); await gateway.idle();
    assert.match(replies.at(-1).text, /暂无回复/);
  }
  for (const row of topics) assert.equal((await terminal.request('thread/read', { threadId: row.thread_id, includeTurns: false })).thread.cwd, project);
  groupMessage('active A', topics[0].topic_id); groupMessage('active B', topics[1].topic_id); await gateway.idle();
  for (const row of topics) await until(async () => (await terminal.request('thread/read', { threadId: row.thread_id, includeTurns: true })).thread.status.type === 'active');
  groupMessage('more guidance for A', topics[0].topic_id); await gateway.idle();
  await gateway.dispatch(topics[0].target, 'also see this screenshot', { messageId: 'om_picture', imageKeys: ['img_fixture'] });
  groupMessage('/stop', topics[0].topic_id); await gateway.idle();
  await until(async () => (await terminal.request('thread/read', { threadId: topics[0].thread_id, includeTurns: true })).thread.status.type === 'idle');
  assert.equal((await terminal.request('thread/read', { threadId: topics[1].thread_id, includeTurns: true })).thread.status.type, 'active');
  groupMessage('/stop', topics[1].topic_id); await gateway.idle();
  await until(async () => (await terminal.request('thread/read', { threadId: topics[1].thread_id, includeTurns: true })).thread.status.type === 'idle');
  // Turn completion and the public idle status are separate backend notifications.
  // Await the persisted last-turn view as well before requesting the next turn.
  for (const row of topics) await until(async () => !gateway.activeTurn(await gateway.read(row.thread_id)));
  hold = false;
  for (const row of topics) groupMessage('reply in this topic', row.topic_id);
  await gateway.idle();
  for (const row of topics) await until(() => replies.some(reply => reply.text === 'local fixture reply' && reply.chat.topicId === row.topic_id));
  assert.ok(acknowledgements.length >= 4);
  assert.equal(replies.some(reply => reply.text?.startsWith('任务已开始：')), false);
  assert.equal(replies.some(reply => reply.chat === 'group' && reply.text === 'local fixture reply'), false);
  for (const row of topics) await until(async () => (await gateway.read(row.thread_id)).status.type === 'idle');
  // death composes stop and detach against the real shared backend.
  hold = true;
  groupMessage('wait until death', topics[0].topic_id); await gateway.idle();
  await until(async () => (await terminal.request('thread/read', { threadId: topics[0].thread_id, includeTurns: false })).thread.status.type === 'active');
  groupMessage(`/death ${topics[0].thread_id}`); await gateway.idle();
  assert.equal(store.route(topics[0].thread_id), undefined);
  assert.ok(store.route(topics[1].thread_id));
  assert.equal((await terminal.request('thread/read', { threadId: topics[0].thread_id, includeTurns: false })).thread.status.type, 'idle');
  await gateway.dispatch('dm', 'wait for private death');
  await until(async () => gateway.activeTurn(await gateway.current('dm')));
  await gateway.dispatch('dm', '/death');
  assert.equal(store.binding('dm'), undefined);
  assert.equal((await terminal.request('thread/read', { threadId, includeTurns: false })).thread.status.type, 'idle');
  hold = false; handoffMode = true;
  await verifyNativeHandoff({ source: gateway.agents.get('codex'), sourceId: threadId, store, config });
});
