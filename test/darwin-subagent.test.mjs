import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { normalizeSubagentTasks, runSubagents, SubagentManager } from '../src/darwin-subagent.mjs';

test('normalizes a task list and a single task', () => {
  assert.deepEqual(normalizeSubagentTasks({ tasks: [
    { task: 'Review files' }, { role: 'Editor', task: 'Fix docs', mode: 'write', model: 'test-model' },
  ] }), [
    { role: '子代理 #1', task: 'Review files', mode: 'read', model: undefined, agent: 'darwin' },
    { role: 'Editor', task: 'Fix docs', mode: 'write', model: 'test-model', agent: 'darwin' },
  ]);
  assert.deepEqual(normalizeSubagentTasks({ task: 'Review files' }), [
    { role: '子代理 #1', task: 'Review files', mode: 'read', model: undefined, agent: 'darwin' },
  ]);
});

test('rejects invalid counts, tasks, modes and models', () => {
  assert.throws(() => normalizeSubagentTasks({ tasks: [] }), /1 至 6/);
  assert.throws(() => normalizeSubagentTasks({ tasks: Array(7).fill({ task: 'Review files' }) }), /1 至 6/);
  assert.throws(() => normalizeSubagentTasks({ task: '  ' }), /任务不能为空/);
  assert.throws(() => normalizeSubagentTasks({ task: 1 }), /任务不能为空/);
  assert.throws(() => normalizeSubagentTasks({ task: 'Review files', mode: 'edit' }), /mode/);
  assert.throws(() => normalizeSubagentTasks({ task: 'Review files', model: 1 }), /model/);
});

test('runs up to the concurrency limit and keeps results in input order', async () => {
  const tasks = [{ task: 'First' }, { task: 'Second' }, { task: 'Third' }];
  const gates = tasks.map(() => Promise.withResolvers());
  const started = [];
  const finished = [];
  let active = 0;
  let peak = 0;
  const run = runSubagents({
    tasks, maxConcurrency: 2,
    async runTask({ task }, { index }) {
      started.push(index);
      peak = Math.max(peak, ++active);
      await gates[index].promise;
      active--;
      finished.push(index);
      return task;
    },
  });

  assert.deepEqual(started, [0, 1]);
  gates[1].resolve();
  await setImmediate();
  assert.deepEqual(started, [0, 1, 2]);
  gates[2].resolve();
  gates[0].resolve();
  const { results } = await run;
  assert.equal(peak, 2);
  assert.deepEqual(finished, [1, 2, 0]);
  assert.deepEqual(results.map(result => result.output), ['First', 'Second', 'Third']);
});

test('isolates a task failure and reports progress and Markdown', async () => {
  const progress = [];
  const { results, markdown } = await runSubagents({
    tasks: [{ role: 'Editor', task: 'Edit', mode: 'write' }, { task: 'Review' }],
    async runTask({ task }, { index }) {
      if (index === 0) throw new Error('edit failed');
      return task;
    },
    onProgress: event => progress.push(event),
  });

  assert.deepEqual(results.map(({ durationMs, ...result }) => {
    assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
    return result;
  }), [
    { role: 'Editor', mode: 'write', status: 'error', output: '', error: 'edit failed' },
    { role: '子代理 #2', mode: 'read', status: 'done', output: 'Review' },
  ]);
  assert.deepEqual(progress.filter(event => event.index === 0), [
    { index: 0, role: 'Editor', mode: 'write', status: 'running' },
    { index: 0, role: 'Editor', mode: 'write', status: 'error', error: 'edit failed' },
  ]);
  assert.deepEqual(progress.filter(event => event.index === 1), [
    { index: 1, role: '子代理 #2', mode: 'read', status: 'running' },
    { index: 1, role: '子代理 #2', mode: 'read', status: 'done', error: undefined },
  ]);
  assert.equal(markdown, '### Editor（可写 · 失败）\n\n错误：edit failed\n\n### 子代理 #2（只读 · 完成）\n\nReview');
});

test('passes session options and awaits disposal after success and failure', async () => {
  const sessions = [];
  const { results } = await runSubagents({
    cwd: '/project',
    tasks: [{ task: 'Review', model: 'review-model' }, { role: 'Editor', task: 'Edit', mode: 'write' }],
    async createSession(options) {
      const calls = [];
      sessions.push({ options, calls });
      return {
        async prompt(task) {
          calls.push(task);
          if (task === 'Edit') throw new Error('prompt failed');
        },
        getLastAssistantText() {
          calls.push('getLastAssistantText');
          return 'Review result';
        },
        async dispose() {
          await setImmediate();
          calls.push('dispose');
        },
      };
    },
  });

  assert.deepEqual(sessions.map(({ options: { systemPrompt, ...options }, calls }) => ({ options, calls })), [
    { options: { cwd: '/project', readOnly: true, modelSpec: 'review-model' }, calls: ['Review', 'getLastAssistantText', 'dispose'] },
    { options: { cwd: '/project', readOnly: false, modelSpec: undefined }, calls: ['Edit', 'dispose'] },
  ]);
  assert.match(sessions[0].options.systemPrompt, /角色：子代理 #1，模式：只读调研/);
  assert.match(sessions[1].options.systemPrompt, /角色：Editor，模式：可写执行/);
  assert.equal(results[0].output, 'Review result');
  assert.equal(results[1].error, 'prompt failed');
});

test('rejects an already aborted signal before starting tasks', async () => {
  const reason = new Error('cancelled');
  const opts = { tasks: [{ task: 'Review' }], runTask: () => assert.fail('task started'), onProgress: () => assert.fail('progress emitted') };
  await assert.rejects(runSubagents({ ...opts, signal: AbortSignal.abort(reason) }), error => error === reason);
  await assert.rejects(runSubagents({ ...opts, signal: { aborted: true } }), /已取消/);
});

test('passes the live signal to an injected task', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled during task');
  const { results } = await runSubagents({
    tasks: [{ task: 'Review' }], signal: controller.signal,
    runTask(spec, { signal }) {
      assert.equal(signal, controller.signal);
      controller.abort(reason);
      signal.throwIfAborted();
    },
  });
  assert.equal(results[0].error, reason.message);
});

test('foreground spawn retains the session for follow-up turns', async () => {
  const created = [];
  const prompts = [];
  let disposed = 0;
  const manager = new SubagentManager({
    cwd: '/project',
    createSession(options) {
      created.push(options);
      return {
        prompt: text => prompts.push(text),
        getLastAssistantText: () => `Reply ${prompts.length}`,
        dispose: () => disposed++,
      };
    },
  });

  const { agents: [agent], results: [result], markdown } = await manager.spawn(
    { role: 'Editor', task: 'Edit', mode: 'write', model: 'test-model' }, { cwd: '/override' },
  );
  assert.equal(agent.id, 'sub-1');
  assert.equal(agent.status, 'idle');
  assert.deepEqual(result, { id: 'sub-1', role: 'Editor', mode: 'write', status: 'done', output: 'Reply 1', durationMs: agent.durationMs });
  assert.match(markdown, /### Editor（可写 · 完成）[\s\S]*sub-1[\s\S]*Reply 1/);
  assert.deepEqual(manager.list(), [agent]);

  const next = await manager.send(agent.id, 'Continue', { wait: true });
  assert.equal(next.lastOutput, 'Reply 2');
  assert.deepEqual(manager.get(agent.id), next);
  assert.equal(agent.lastOutput, 'Reply 1');
  assert.deepEqual(prompts, ['Edit', 'Continue']);
  assert.equal(created.length, 1);
  const { cwd, id, role, mode, readOnly, modelSpec, systemPrompt } = created[0];
  assert.deepEqual({ cwd, id, role, mode, readOnly, modelSpec }, {
    cwd: '/override', id: 'sub-1', role: 'Editor', mode: 'write', readOnly: false, modelSpec: 'test-model',
  });
  assert.match(systemPrompt, /ID：sub-1，角色：Editor，模式：可写执行/);
  assert.equal(disposed, 0);
  await manager.close(agent.id);
  assert.equal(disposed, 1);
  assert.equal(manager.get(agent.id), undefined);
});

test('background spawn returns before completion and wait can collect or cancel independently', async () => {
  const gate = Promise.withResolvers();
  const complete = [];
  const manager = new SubagentManager({
    onComplete: snapshot => complete.push(snapshot),
    createSession: async ({ readOnly }) => {
      assert.equal(readOnly, true);
      return { prompt: () => gate.promise, getLastAssistantText: () => 'Reviewed', dispose() {} };
    },
  });

  const { agents: [agent], markdown } = await manager.spawn({ task: 'Review' }, { background: true });
  assert.equal(agent.status, 'running');
  assert.match(markdown, /sub-1.*子代理 #1/);
  assert.deepEqual(complete, []);
  const collecting = manager.wait();
  const controller = new AbortController();
  const cancelled = manager.wait([agent.id], { signal: controller.signal });
  const reason = new Error('cancel wait');
  controller.abort(reason);
  await assert.rejects(cancelled, error => error === reason);
  assert.equal(manager.get(agent.id).status, 'running');

  gate.resolve();
  const summary = await collecting;
  assert.deepEqual(complete, [manager.get(agent.id)]);
  assert.equal(summary.results[0].output, 'Reviewed');
  assert.match(summary.markdown, /### 子代理 #1（只读 · 完成）/);
  assert.deepEqual(await manager.wait([agent.id]), summary);
});

test('send steers a streaming turn and notifyMain forwards progress', async () => {
  const gate = Promise.withResolvers();
  const events = [];
  const notifications = [];
  const manager = new SubagentManager({
    onEvent: (...args) => events.push(args),
    onNotifyMain: event => notifications.push(event),
    createSession({ onEvent, notifyMain }) {
      return {
        isStreaming: true,
        prompt() {
          onEvent({ type: 'session_progress' });
          return gate.promise;
        },
        steer(message) {
          assert.equal(message, 'Prioritize tests');
          assert.throws(() => notifyMain(' '), /消息不能为空/);
          notifyMain('Tests found');
        },
        getLastAssistantText: () => 'Done',
        dispose() {},
      };
    },
  });

  await manager.spawn({ role: 'Reviewer', task: 'Review' }, { background: true });
  const agent = await manager.send('Reviewer', 'Prioritize tests');
  assert.equal(agent.status, 'running');
  assert.deepEqual(notifications, [{ agentId: agent.id, role: 'Reviewer', message: 'Tests found' }]);
  assert.deepEqual(events, [
    [agent.id, { type: 'user_message', text: 'Review' }],
    [agent.id, { type: 'session_progress' }],
    [agent.id, { type: 'user_message', text: 'Prioritize tests' }],
    [agent.id, { type: 'notify_main', message: 'Tests found' }],
  ]);
  gate.resolve();
  assert.equal((await manager.wait([agent.id])).results[0].output, 'Done');
});

test('shares the concurrency limit across spawns and queues a non-steerable follow-up', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const prompts = [];
  const manager = new SubagentManager({
    maxConcurrency: 1,
    createSession() {
      let output;
      return {
        async prompt(text) {
          prompts.push(text);
          if (text === 'first') await first.promise;
          if (text === 'second') await second.promise;
          output = text;
        },
        getLastAssistantText: () => output,
        dispose() {},
      };
    },
  });

  await manager.spawn({ task: 'first' }, { background: true });
  const batch = manager.spawn({ task: 'second' });
  const followUp = manager.send('sub-1', 'follow-up', { wait: true });
  assert.deepEqual(prompts, ['first']);
  first.resolve();
  await setImmediate();
  assert.deepEqual(prompts, ['first', 'second']);
  assert.equal(manager.get('sub-1').status, 'running');
  second.resolve();
  assert.equal((await batch).results[0].output, 'second');
  assert.equal((await followUp).lastOutput, 'follow-up');
  assert.deepEqual(prompts, ['first', 'second', 'follow-up']);
});

test('concurrent disposeAll calls release each session once and cancel queued work', async () => {
  const gate = Promise.withResolvers();
  const disposed = [];
  const started = [];
  const manager = new SubagentManager({
    maxConcurrency: 1,
    createSession({ id }) {
      started.push(id);
      return {
        prompt: text => text === 'active' ? gate.promise : undefined,
        abort: () => gate.resolve(),
        getLastAssistantText: () => 'Done',
        async dispose() {
          await setImmediate();
          disposed.push(id);
        },
      };
    },
  });

  await manager.spawn({ task: 'idle' });
  await manager.spawn({ tasks: [{ task: 'active' }, { task: 'queued' }] }, { background: true });
  await Promise.all([manager.disposeAll(), manager.disposeAll()]);
  assert.deepEqual(started, ['sub-1', 'sub-2']);
  assert.deepEqual(disposed.sort(), ['sub-1', 'sub-2']);
  assert.deepEqual(manager.list(), []);
  assert.equal(manager.get('sub-2'), undefined);
});

test('validates optional external agent fields and forwards them to createSession', async () => {
  for (const [name, value] of Object.entries({ agent: 'unknown', profile: ' ', reasoningEffort: 1, serviceTier: true, sessionId: '' })) {
    assert.throws(() => normalizeSubagentTasks({ task: 'Review', [name]: value }), new RegExp(name));
  }

  const options = { agent: 'codex', profile: 'review', reasoningEffort: 'high', serviceTier: 'fast', sessionId: 'previous-thread' };
  let created;
  const manager = new SubagentManager({
    createSession(args) {
      created = args;
      return { prompt() {}, sessionId: 'reported-thread', getLastAssistantText: () => 'Reviewed', dispose() {} };
    },
  });
  const { agents: [agent], markdown } = await manager.spawn({ task: 'Review', ...options });
  for (const [field, value] of Object.entries(options)) assert.equal(created[field], value);
  assert.equal(agent.agent, 'codex');
  assert.equal(agent.externalSessionId, 'reported-thread');
  assert.match(markdown, /外部会话 ID：`reported-thread`/);
});

test('attaches an existing external session without prompting and sends a follow-up', async () => {
  const prompts = [];
  let changes = 0;
  let created = 0;
  const manager = new SubagentManager({
    cwd: '/default',
    onChange: () => changes++,
    async createSession({ id, agent, sessionId, cwd }) {
      created++;
      assert.deepEqual({ id, agent, sessionId, cwd }, { id: 'sub-1', agent: 'claude', sessionId: 'existing', cwd: '/attached' });
      return {
        sessionFile: '/attached/existing.jsonl',
        get sessionId() { return prompts.length ? 'existing' : undefined; },
        prompt: text => prompts.push(text),
        getLastAssistantText: () => 'Continued',
        dispose() {},
      };
    },
  });
  const attached = await manager.attach({ agent: 'claude', sessionId: 'existing' }, { cwd: '/attached' });
  assert.equal(attached.status, 'idle');
  assert.equal(attached.agent, 'claude');
  assert.equal(attached.externalSessionId, 'existing');
  assert.equal(attached.sessionFile, '/attached/existing.jsonl');
  assert.equal(attached.cwd, '/attached');
  assert.deepEqual(prompts, []);
  assert.deepEqual(manager.list(), [attached]);
  assert.equal(changes, 1);

  const response = await manager.send(attached.id, 'Continue', { wait: true });
  assert.equal(created, 1);
  assert.deepEqual(prompts, ['Continue']);
  assert.equal(response.lastOutput, 'Continued');
  assert.equal(response.externalSessionId, 'existing');
  assert.match((await manager.wait([attached.id])).markdown, /外部会话 ID：`existing`/);
});

test('exports JSON records with the session location and launch options', async () => {
  const session = {
    sessionFile: '/sessions/review.jsonl', sessionId: 'opened-thread',
    prompt() {}, getLastAssistantText: () => 'Finished', dispose() {},
  };
  const manager = new SubagentManager({ cwd: '/default', createSession: () => session });
  const { agents: [agent] } = await manager.spawn({
    role: 'Reviewer', task: 'Review', mode: 'write', model: 'test-model', agent: 'codex', profile: 'review',
    reasoningEffort: 'high', serviceTier: 'fast', sessionId: 'initial-thread',
  }, { cwd: '/review' });
  assert.equal(agent.sessionFile, '/sessions/review.jsonl');
  assert.equal(agent.cwd, '/review');
  const records = JSON.parse(JSON.stringify(manager.exportRecords()));
  assert.deepEqual(records, [{
    id: agent.id, role: 'Reviewer', mode: 'write', model: 'test-model', agent: 'codex', profile: 'review',
    reasoningEffort: 'high', serviceTier: 'fast', cwd: '/review', sessionFile: '/sessions/review.jsonl',
    externalSessionId: 'opened-thread', status: 'idle', startedAt: agent.startedAt, finishedAt: agent.finishedAt, lastOutput: 'Finished',
  }]);
  session.sessionFile = undefined;
  session.sessionId = undefined;
  assert.deepEqual(JSON.parse(JSON.stringify(manager.exportRecords())), records);
  const closing = manager.close(agent.id);
  assert.deepEqual(manager.exportRecords(), []);
  await closing;
});

test('restores visible records without opening sessions and normalizes statuses', async () => {
  let changes = 0;
  const manager = new SubagentManager({ onChange: () => changes++, createSession: () => assert.fail('opened a session') });
  const running = { id: 'sub-4', role: 'Reviewer', status: 'running', startedAt: 10, lastOutput: 'Progress' };
  const errored = { id: 'sub-7', role: 'Editor', mode: 'write', agent: 'claude', status: 'error', error: 'Stopped',
    sessionId: 'legacy-thread', startedAt: 20, finishedAt: 30 };
  manager.restore({});
  manager.restore([null, 'invalid', { role: 'No ID' }, { id: 'sub-90', role: 'Invalid', agent: 'unsupported' },
    running, errored, { ...running, role: 'Duplicate' }]);
  manager.restore([errored]);
  assert.equal(changes, 1);
  assert.deepEqual(manager.list().map(({ id, role, mode, agent, externalSessionId, status, finishedAt, lastOutput, error }) =>
    ({ id, role, mode, agent, externalSessionId, status, finishedAt, lastOutput, error })), [
    { id: 'sub-4', role: 'Reviewer', mode: 'read', agent: 'darwin', externalSessionId: undefined,
      status: 'idle', finishedAt: 10, lastOutput: 'Progress', error: undefined },
    { id: 'sub-7', role: 'Editor', mode: 'write', agent: 'claude', externalSessionId: 'legacy-thread',
      status: 'error', finishedAt: 30, lastOutput: '', error: 'Stopped' },
  ]);
  const { results } = await manager.wait(['sub-4', 'sub-7']);
  assert.deepEqual(results.map(({ status, output, error }) => [status, output, error]),
    [['done', 'Progress', undefined], ['error', '', 'Stopped']]);
});

test('lazily reconnects a restored session once and advances the spawn ID', async () => {
  const opened = [];
  const manager = new SubagentManager({
    cwd: '/current',
    async createSession({ id, cwd, sessionFile, sessionId }) {
      opened.push({ id, cwd, sessionFile, sessionId });
      let output = '';
      return { prompt: text => { output = `Reply to ${text}`; }, getLastAssistantText: () => output, dispose() {} };
    },
  });
  manager.restore([{ id: 'sub-9', role: 'Reviewer', agent: 'codex', cwd: '/original', sessionFile: '/sessions/review.jsonl',
    externalSessionId: 'original-thread', status: 'idle' }]);
  assert.deepEqual(opened, []);

  const first = manager.send('sub-9', 'Continue', { wait: true });
  const second = manager.send('sub-9', 'Confirm', { wait: true });
  assert.equal((await first).lastOutput, 'Reply to Continue');
  const resumed = await second;
  assert.equal(resumed.lastOutput, 'Reply to Confirm');
  assert.equal(resumed.externalSessionId, 'original-thread');
  assert.equal(resumed.sessionFile, '/sessions/review.jsonl');
  assert.deepEqual(opened, [{ id: 'sub-9', cwd: '/original', sessionFile: '/sessions/review.jsonl', sessionId: 'original-thread' }]);

  const { agents: [spawned] } = await manager.spawn({ task: 'New task' });
  assert.equal(spawned.id, 'sub-10');
  assert.equal(spawned.role, '子代理 #10');
  assert.equal(spawned.cwd, '/current');
});
