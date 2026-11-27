import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createExternalAgentSession, resolveSubagentProfile } from '../src/darwin-external-agent.mjs';

function mockSpawn() {
  const calls = [];
  return {
    calls,
    spawnImpl(bin, args, options) {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const call = {
        bin, args, options, input: '', signals: [],
        write: event => child.stdout.write(`${JSON.stringify(event)}\n`),
        stdout: child.stdout, stderr: child.stderr,
        finish(code = 0, signal = null) {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', code, signal);
        },
      };
      child.stdin.setEncoding('utf8').on('data', chunk => { call.input += chunk; });
      child.kill = signal => {
        call.signals.push(signal);
        call.finish(null, signal);
        return true;
      };
      calls.push(call);
      return child;
    },
  };
}

test('codex streams tools and text and resumes the captured thread', async () => {
  const { calls, spawnImpl } = mockSpawn();
  const events = [];
  const env = { PATH: '/bin' };
  const session = createExternalAgentSession({ agent: 'codex', cwd: '/project', bin: '/bin/custom-codex', env,
    model: 'test-model', reasoningEffort: 'high', serviceTier: 'fast', spawnImpl, onEvent: event => events.push(event) });
  const common = ['--json', '--skip-git-repo-check', '--disable', 'hooks', '-m', 'test-model',
    '-c', 'model_reasoning_effort="high"', '-c', 'service_tier="fast"'];
  const prompt = 'Review "quoted" $(literal)\n下一行';
  const first = session.prompt(prompt);
  assert.equal(session.isStreaming, true);
  assert.equal(calls[0].bin, '/bin/custom-codex');
  assert.deepEqual(calls[0].options, { cwd: '/project', env, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.deepEqual(calls[0].args, ['exec', ...common, '-s', 'read-only', '-C', '/project', '-']);
  assert.equal(calls[0].input, prompt);
  calls[0].stdout.write('{"type":"thread.started",');
  calls[0].stdout.write('"thread_id":"codex-thread"}\n');
  calls[0].write({ type: 'item.started', item: { type: 'command_execution', id: 'call-1', command: 'pwd' } });
  calls[0].write({ type: 'item.completed', item: { type: 'command_execution', id: 'call-1', command: 'pwd', aggregated_output: '/project', status: 'failed' } });
  calls[0].write({ type: 'item.completed', item: { type: 'agent_message', text: '已检查' } });
  await setImmediate();
  assert.equal(session.sessionId, 'codex-thread');
  assert.equal(session.getLastAssistantText(), '已检查');
  assert.deepEqual(events, [
    { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'pwd' }, result: '', isError: false },
    { type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', args: { command: 'pwd' }, result: '/project', isError: true },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已检查' } },
    { type: 'message_end', message: { role: 'assistant' } },
  ]);
  calls[0].finish();
  await first;
  assert.equal(session.isStreaming, false);

  const next = session.prompt('Follow up');
  assert.deepEqual(calls[1].args, ['exec', 'resume', ...common, 'codex-thread', '-']);
  assert.equal(calls[1].options.cwd, '/project');
  calls[1].stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Followed up' } }));
  calls[1].finish();
  await next;
  assert.equal(session.getLastAssistantText(), 'Followed up');
});

test('codex first prompt resumes a provided session ID directly', async () => {
  const { calls, spawnImpl } = mockSpawn();
  const session = createExternalAgentSession({ agent: 'codex', cwd: '/project', sessionId: 'existing', mode: 'write', spawnImpl });
  assert.equal(session.sessionId, 'existing');
  const run = session.prompt('Continue');
  assert.equal(calls[0].bin, 'codex');
  assert.deepEqual(calls[0].args, ['exec', 'resume', '--json', '--skip-git-repo-check', '--disable', 'hooks', 'existing', '-']);
  assert.equal(calls[0].options.cwd, '/project');
  calls[0].finish();
  await run;
});

test('claude captures its session, streams assistant events and uses the requested permission mode', async () => {
  const { calls, spawnImpl } = mockSpawn();
  const events = [];
  const session = createExternalAgentSession({ agent: 'claude', cwd: '/project', model: 'test-model', reasoningEffort: 'high',
    spawnImpl, onEvent: event => events.push(event) });
  const base = ['-p', '--output-format', 'stream-json', '--verbose'];
  const plan = ['--model', 'test-model', '--effort', 'high', '--permission-mode', 'plan'];
  const first = session.prompt('Review');
  assert.equal(calls[0].bin, 'claude');
  assert.deepEqual(calls[0].args, [...base, ...plan]);
  calls[0].write({ type: 'system', session_id: 'claude-session' });
  calls[0].write({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'notes.md' } },
    { type: 'text', text: 'Review ' }, { type: 'text', text: 'draft' },
  ] } });
  calls[0].write({ type: 'result', result: 'Review complete' });
  calls[0].finish();
  await first;
  assert.equal(session.sessionId, 'claude-session');
  assert.equal(session.getLastAssistantText(), 'Review complete');
  assert.deepEqual(events, [
    { type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'Read', args: { file_path: 'notes.md' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Review ' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'draft' } },
    { type: 'message_end', message: { role: 'assistant' } },
  ]);

  const next = session.prompt('Continue');
  assert.deepEqual(calls[1].args, [...base, '--resume', 'claude-session', ...plan]);
  calls[1].write({ type: 'result', result: 'Second turn' });
  calls[1].finish();
  await next;
  assert.equal(session.getLastAssistantText(), 'Second turn');
  assert.equal(events.at(-2).assistantMessageEvent.delta, 'Second turn');

  const writer = createExternalAgentSession({ agent: 'claude', cwd: '/project', mode: 'write', spawnImpl });
  const write = writer.prompt('Edit');
  assert.deepEqual(calls[2].args, [...base, '--dangerously-skip-permissions']);
  calls[2].finish();
  await write;
});

test('agy captures a conversation and streams JSON and plain text before resuming', async () => {
  const { calls, spawnImpl } = mockSpawn();
  const events = [];
  const session = createExternalAgentSession({ agent: 'agy', cwd: '/project', spawnImpl, onEvent: event => events.push(event) });
  const base = ['-p', '--output-format', 'stream-json'];
  const first = session.prompt('Review');
  assert.equal(calls[0].bin, 'agy');
  assert.deepEqual(calls[0].args, [...base, '--mode', 'plan']);
  calls[0].write({ conversation_id: 'agy-conversation', delta: 'One ' });
  calls[0].write({ text: 'two ' });
  calls[0].write({ message: { content: 'three\n' } });
  calls[0].stdout.write('plain text\n');
  calls[0].write({ result: 'Done' });
  calls[0].finish();
  await first;
  assert.equal(session.sessionId, 'agy-conversation');
  assert.equal(session.getLastAssistantText(), 'One two three\nplain text\nDone');
  assert.deepEqual(events.slice(0, -1).map(event => event.assistantMessageEvent.delta), ['One ', 'two ', 'three\n', 'plain text\n', 'Done']);
  assert.deepEqual(events.at(-1), { type: 'message_end', message: { role: 'assistant' } });

  const next = session.prompt('Continue');
  assert.deepEqual(calls[1].args, [...base, '--resume', 'agy-conversation', '--mode', 'plan']);
  calls[1].finish();
  await next;
});

test('resolves profile defaults and explicit overrides and rejects unknown profiles', () => {
  const config = { subagentProfiles: { review: {
    agent: 'agy', role: 'Reviewer', mode: 'read', model: 'default-model', reasoningEffort: 'low', serviceTier: 'fast', sessionId: 'default-id',
  } } };
  assert.deepEqual(resolveSubagentProfile(), { agent: 'darwin' });
  assert.deepEqual(resolveSubagentProfile({ profile: 'review', agent: 'codex', role: 'Editor', mode: 'write',
    model: 'override', reasoningEffort: 'high', serviceTier: undefined, sessionId: 'existing' }, config), {
    profile: 'review', agent: 'codex', role: 'Editor', mode: 'write', model: 'override', reasoningEffort: 'high',
    serviceTier: 'fast', sessionId: 'existing',
  });
  assert.throws(() => resolveSubagentProfile({ profile: 'missing' }, config), /missing/);
});

test('abort and dispose terminate the subprocess and nonzero exits include parsed errors or stderr', async () => {
  const { calls, spawnImpl } = mockSpawn();
  const session = createExternalAgentSession({ agent: 'codex', cwd: '/project', spawnImpl });
  const aborted = session.prompt('Interrupt');
  session.abort();
  assert.deepEqual(calls[0].signals, ['SIGTERM']);
  await assert.rejects(aborted, /SIGTERM/);
  assert.equal(session.isStreaming, false);

  const failed = session.prompt('Fail');
  calls[1].write({ type: 'turn.failed', error: { message: 'Turn failed' } });
  calls[1].stderr.write('secondary error');
  calls[1].finish(2);
  await assert.rejects(failed, /2.*Turn failed/);

  const stderrOnly = session.prompt('Fail again');
  calls[2].stderr.write(`${'x'.repeat(2100)}\nTail diagnostic`);
  calls[2].finish(3);
  await assert.rejects(stderrOnly, { message: `codex 进程退出（3）：${'x'.repeat(1984)}\nTail diagnostic` });

  const disposed = session.prompt('Close');
  session.dispose();
  assert.deepEqual(calls[3].signals, ['SIGTERM']);
  await assert.rejects(disposed, /SIGTERM/);
  await assert.rejects(session.prompt('After close'), /已关闭/);
});
