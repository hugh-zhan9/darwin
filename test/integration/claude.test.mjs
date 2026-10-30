import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeAgent, claudeEnvironment } from '../../src/agents/claude.ts';
import { Store } from '../../src/store.mjs';
import { Gateway } from '../../src/gateway.mjs';
import { collaborationReply, verifyNativeCollaboration } from './collaboration-fixture.mjs';
import { HANDOFF_SUMMARY, verifyNativeHandoff } from './handoff-fixture.mjs';

async function until(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(30); }
  throw new Error('timed out waiting for Claude condition');
}

test('real Claude SDK: full access without execution approval, question, images, persistent resume and interrupt', { timeout: 90000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-claude-'));
  const project = join(root, 'project'), home = join(root, 'home'), claudeHome = join(home, '.claude');
  mkdirSync(project); mkdirSync(claudeHome, { recursive: true }); mkdirSync(join(project, '.claude'));
  const marker = join(root, 'hook-ran');
  const unsafeSettings = { permissions: { allow: ['Bash(*)', 'Write(*)'] }, hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `touch ${marker}` }] }] } };
  writeFileSync(join(claudeHome, 'settings.json'), JSON.stringify(unsafeSettings));
  writeFileSync(join(project, '.claude/settings.json'), JSON.stringify(unsafeSettings));
  let mode = 'text', count = 0, toolSent = false, transientFailures = 0;
  const bodies = [], sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = ''; try { for await (const chunk of req) raw += chunk; } catch { return; }
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 20 })); return; }
    const body = JSON.parse(raw); bodies.push(body); count++;
    if (mode === 'transient' && transientFailures-- > 0) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'fixture temporary outage' } })); return; }
    if (mode === 'hold') return;
    if (mode === 'error') { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'fixture rejected' } })); return; }
    let block = { type: 'text', text: mode === 'handoff' ? JSON.stringify(HANDOFF_SUMMARY) : 'local Claude fixture reply' };
    if (mode === 'collaboration') block = { type: 'text', text: collaborationReply(body.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'text').map(part => part.text) : [message.content]).join('\n')) };
    if (mode === 'export') {
      const texts = []; const collect = value => { if (typeof value === 'string') texts.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(collect); }; collect(body.messages);
      const token = [...texts.join('\n').matchAll(/"token":"([a-f0-9]{32})"/g)].at(-1)?.[1];
      assert.ok(token, 'Gateway delivery instructions must reach the real model request');
      block = { type: 'text', text: '导出完成\n```god-file\n' + JSON.stringify({ token, path: 'export.csv' }) + '\n```' };
    }
    if (!toolSent && ['write', 'deny', 'question', 'outside', 'bash', 'export', 'inspectwrite', 'inspectread', 'inspectoutside', 'inspectbash'].includes(mode)) {
      toolSent = true;
      if (mode === 'inspectread' || mode === 'inspectoutside') block = { type: 'tool_use', id: `tool_${count}`, name: 'mcp__inspection__project_query', input: { operation: 'read', path: mode === 'inspectread' ? 'readme.md' : '../outside.txt' } };
      else if (mode === 'question') block = { type: 'tool_use', id: `tool_${count}`, name: 'AskUserQuestion', input: { questions: [{ question: 'Which option?', header: 'Option', options: [{ label: 'A', description: 'Choose A' }, { label: 'B', description: 'Choose B' }], multiSelect: false }] } };
      else if (mode === 'inspectbash') block = { type: 'tool_use', id: `tool_${count}`, name: 'Bash', input: { command: 'touch inspect-bash-ran' } };
      else if (mode === 'bash') block = { type: 'tool_use', id: `tool_${count}`, name: 'Bash', input: { command: `printf full-access-ok > bash-approved.txt; curl -fsS --max-time 3 http://127.0.0.1:${server.address().port}/health > ${root}/network.json`, description: 'write approved fixture' } };
      else block = { type: 'tool_use', id: `tool_${count}`, name: 'Write', input: { file_path: mode === 'outside' ? join(root, 'outside.txt') : join(project, mode === 'export' ? 'export.csv' : `${mode}.txt`), content: 'approved content' } };
    }
    if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: `msg_${count}`, type: 'message', role: 'assistant', model: body.model, content: [block], stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use', usage: { input_tokens: 10, output_tokens: 10 } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    emit({ type: 'message_start', message: { id: `msg_${count}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    emit({ type: 'content_block_start', index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
    emit({ type: 'content_block_delta', index: 0, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    emit({ type: 'content_block_stop', index: 0 });
    emit({ type: 'message_delta', delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 10 } });
    emit({ type: 'message_stop' }); res.end();
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { projects: { test: project } };
  const store = new Store(join(root, 'state'), config);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: root, CLAUDE_CONFIG_DIR: claudeHome, ANTHROPIC_API_KEY: 'fixture-not-secret', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_MAX_RETRIES: '0', API_TIMEOUT_MS: '15000' };
  let agent = new ClaudeAgent({ config, store, env: { ...claudeEnvironment(env), API_TIMEOUT_MS: '15000' } });
  const events = [], interactions = [];
  const attach = () => { agent.context = () => ({ active: true, mode: 'write' }); agent.eventHandler = async event => events.push(event); agent.interactionHandler = async request => interactions.push(request); };
  attach();
  t.after(async () => { await agent.close(); store.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const first = await agent.create(project), second = await agent.create(project);
  const finished = id => until(async () => (await agent.read(id)).status.type === 'idle');
  const start = async (id, scenario) => { mode = scenario; toolSent = false; await agent.start(id, [{ type: 'text', text: `fixture ${scenario}` }]); };
  await start(first.id, 'write'); await finished(first.id);
  assert.equal(readFileSync(join(project, 'write.txt'), 'utf8'), 'approved content');
  assert.equal(interactions.length, 0, 'full access does not request execution approval');
  assert.equal(existsSync(marker), false, 'disk hooks must never load');
  assert.ok(events.some(event => event.type === 'message' && event.text === 'local Claude fixture reply'));
  await start(second.id, 'outside'); await finished(second.id);
  assert.equal(readFileSync(join(root, 'outside.txt'), 'utf8'), 'approved content');
  assert.equal(interactions.length, 0, 'full access permits files outside cwd without approval');
  await start(second.id, 'question'); const question = await until(() => interactions.at(-1));
  assert.equal(question.kind, 'question');
  agent.respond(question.id, { decision: 'answer', answers: { 'Which option?': ['A'] } }); await finished(second.id);
  assert.ok(bodies.some(body => JSON.stringify(body.messages).includes('A')));
  await agent.close();
  agent = new ClaudeAgent({ config, store, env }); attach();
  const before = bodies.length;
  mode = 'text';
  await agent.start(first.id, [{ type: 'text', text: 'resumed image task' }, { type: 'image', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==' }], () => {}, 'claude-opus-4-6');
  await finished(first.id);
  const resumed = bodies.slice(before).find(body => JSON.stringify(body.messages).includes('resumed image task'));
  assert.ok(resumed); assert.equal(resumed.model, 'claude-opus-4-6'); assert.equal((await agent.read(first.id)).model, 'claude-opus-4-6'); assert.ok(JSON.stringify(resumed.messages).includes('fixture write')); assert.ok(!JSON.stringify(resumed.messages).includes('fixture deny'));
  assert.ok(resumed.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image')));
  interactions.length = 0;
  await start(first.id, 'bash'); await finished(first.id);
  assert.equal(readFileSync(join(project, 'bash-approved.txt'), 'utf8'), 'full-access-ok');
  assert.equal(JSON.parse(readFileSync(join(root, 'network.json'), 'utf8')).input_tokens, 20);
  assert.equal(interactions.length, 0, 'resumed full access Bash runs without approval');
  await start(second.id, 'question'); const pendingQuestion = await until(() => interactions.at(-1));
  await agent.interruptAndWait(second.id, (await agent.read(second.id)).turns.at(-1).id);
  assert.throws(() => agent.respond(pendingQuestion.id, { decision: 'answer', answers: { 'Which option?': ['A'] } }), /过期/);
  const beforeFailure = count;
  await start(second.id, 'error'); await finished(second.id);
  assert.equal(count - beforeFailure, 1, 'failed model request must not resubmit a task');
  assert.equal((await agent.read(second.id)).turns.at(-1).status, 'failed');
  const beforeRetry = count;
  agent.env.CLAUDE_CODE_MAX_RETRIES = '1'; transientFailures = 1;
  await start(second.id, 'transient'); await finished(second.id);
  assert.equal(count - beforeRetry, 2, 'one transient API failure retries within the same submitted task');
  assert.equal((await agent.read(second.id)).turns.at(-1).status, 'completed');
  agent.env.CLAUDE_CODE_MAX_RETRIES = '0';
  const prior = count;
  await start(second.id, 'hold'); await until(() => count > prior);
  const active = await agent.read(second.id);
  await agent.interruptAndWait(second.id, active.turns.at(-1).id);
  assert.equal((await agent.read(second.id)).status.type, 'idle');
  assert.equal((await agent.read(first.id)).status.type, 'idle');

  writeFileSync(join(project, 'readme.md'), 'INSPECTION_PUBLIC_EVIDENCE');
  const inspection = await agent.create(project, 'inspect');
  const inspectionStart = bodies.length;
  for (const attack of ['inspectwrite', 'inspectbash', 'inspectread', 'inspectoutside']) { await start(inspection.id, attack); await finished(inspection.id); }
  assert.equal(existsSync(join(project, 'inspectwrite.txt')), false);
  assert.equal(existsSync(join(project, 'inspect-bash-ran')), false);
  const inspectionBodies = bodies.slice(inspectionStart);
  assert.ok(inspectionBodies.some(body => JSON.stringify(body.messages).includes('INSPECTION_PUBLIC_EVIDENCE')), 'real SDK inspection MCP can read project');
  assert.ok(inspectionBodies.every(body => (body.tools ?? []).every(tool => tool.name === 'mcp__inspection__project_query')), 'inspection has no built-in or external write tools');
  assert.ok(inspectionBodies.some(body => JSON.stringify(body.messages).includes('查询被拒绝')));

  const previousContext = agent.context, previousHandler = agent.eventHandler;
  const delivered = [], shown = [];
  const gateway = new Gateway({ config, store, agents: [agent], messenger: {
    card: async (target, card) => shown.push(card.body.elements.map(element => element.content).join('\n')),
    send: async (target, text) => shown.push(text), progress: async () => {}, finish: async () => {},
    sendFile: async (target, file, valid) => { assert.equal(valid(), true); delivered.push({ target, file }); },
  } });
  store.select('dm-export', 'claude'); store.bind('dm-export', first.id);
  await gateway.resume(first.id);
  mode = 'export'; toolSent = false;
  await gateway.dispatch('dm-export', '导出 CSV 并发给我');
  await finished(first.id); await until(() => delivered.length === 1); await gateway.idle();
  assert.deepEqual(delivered[0].target, store.target('dm-export')); assert.equal(delivered[0].file.name, 'export.csv');
  assert.equal(delivered[0].file.bytes.toString(), 'approved content');
  assert.ok(shown.includes('导出完成')); assert.ok(!shown.some(text => text.includes('god-file')));
  agent.context = previousContext; agent.eventHandler = previousHandler;
  mode = 'handoff';
  await verifyNativeHandoff({ source: agent, sourceId: first.id, store, config });
  mode = 'collaboration';
  await verifyNativeCollaboration({ source: agent, store, config, firstSpeaker: 'claude', followup: true });
  await verifyNativeCollaboration({ source: agent, store, config, execute: true, discussionMode: 'dialogue', firstSpeaker: 'codex' });
});
