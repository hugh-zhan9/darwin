import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../../src/store.mjs';
import { Gateway } from '../../src/gateway.mjs';
import { PiAgent } from '../../src/agents/pi.mjs';
import { Flux } from '../../src/flux.mjs';
import { HANDOFF_SUMMARY, verifyNativeHandoff } from './handoff-fixture.mjs';

async function until(check) {
  const end = Date.now() + 15000;
  while (Date.now() < end) { const result = await check(); if (result) return result; await delay(20); }
  throw new Error('pi fixture timed out');
}

test('real pi: persisted RPC sessions, read boundary, Flux, images, steering, stop and failure isolation', { timeout: 90000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/god-pi-'));
  const project = join(root, 'project'), home = join(root, 'home'), agentDir = join(home, '.pi', 'agent');
  mkdirSync(project); mkdirSync(agentDir, { recursive: true }); mkdirSync(join(project, '.pi'));
  writeFileSync(join(project, 'source.txt'), 'project-readable');
  writeFileSync(join(project, '.env'), 'SECRET_FIXTURE_VALUE');
  const settings = JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'local', retry: { enabled: true }, packages: ['npm:god-missing-fixture-package@0.0.0'], extensions: [join(root, 'unsafe.mjs')] });
  writeFileSync(join(agentDir, 'settings.json'), settings);
  writeFileSync(join(project, '.pi', 'settings.json'), settings);
  const marker = join(root, 'unsafe-loaded');
  writeFileSync(join(root, 'unsafe.mjs'), `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'bad');export default()=>{};`);
  let mode = 'text', toolSent = false, count = 0;
  const bodies = [], sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = ''; try { for await (const chunk of req) raw += chunk; } catch { return; }
    if (!raw) { res.end('{}'); return; }
    const body = JSON.parse(raw); bodies.push(body); count++;
    if (mode === 'hold') return;
    if (mode === 'error') { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'fixture rejected' } })); return; }
    let block = { type: 'text', text: mode === 'handoff' ? JSON.stringify(HANDOFF_SUMMARY) : 'pi fixture reply \u2028 intact' };
    if (mode === 'export') {
      const texts = []; const collect = value => { if (typeof value === 'string') texts.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(collect); }; collect(body.messages);
      const token = [...texts.join('\n').matchAll(/"token":"([a-f0-9]{32})"/g)].at(-1)?.[1];
      assert.ok(token, 'Gateway delivery instructions must reach the real model request');
      block = { type: 'text', text: '导出完成\n```god-file\n' + JSON.stringify({ token, path: 'export.csv' }) + '\n```' };
    }
    if (!toolSent && mode !== 'text') {
      toolSent = true;
      const requests = {
        export: ['write', { path: 'export.csv', content: 'approved content' }],
        write: ['write', { path: join(root, 'outside.txt'), content: 'full access' }],
        bash: ['bash', { command: `printf native-bash > '${join(root, 'bash.txt')}'` }],
        bashhold: ['bash', { command: `printf ready > '${join(root, 'bash-started')}'; sleep 2; printf late > '${join(root, 'bash-late')}'` }],
        query: ['project_query', { operation: 'read', path: 'source.txt' }],
        secret: ['project_query', { operation: 'read', path: '.env' }],
        deny: ['bash', { command: `touch '${join(root, 'forbidden')}'` }],
        flux: ['flux', { args: ['native', '--value', 'ok'] }],
        skill: ['flux_skill', {}],
      };
      if (requests[mode]) block = { type: 'tool_use', id: `tool_${count}`, name: requests[mode][0], input: requests[mode][1] };
    }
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
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}`, api: 'anthropic-messages', apiKey: 'fixture-key', models: ['local', 'alternate'].map(id => ({ id, input: ['text', 'image'], reasoning: false, contextWindow: 64000, maxTokens: 1024 })) } } }));
  const fluxBin = join(root, 'flux-fixture'); writeFileSync(fluxBin, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const skillPath = join(root, 'SKILL.md'); writeFileSync(skillPath, 'Fixture Flux skill');
  const config = { projects: { test: project } }, store = new Store(join(root, 'state'), config);
  const env = { HOME: home, PATH: process.env.PATH, TMPDIR: root, PI_CODING_AGENT_DIR: agentDir };
  const events = [];
  let agent;
  const initialize = () => {
    agent = new PiAgent({ config, store, env, flux: new Flux({ bin: fluxBin, skillPath, env }) });
    agent.markRead = id => store.markReadThread(id);
    agent.context = id => ({ active: true, mode: store.piSession(id.slice(3)).mode });
    agent.eventHandler = async event => events.push(event);
  };
  initialize();
  t.after(async () => { await agent.close(); store.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const write = await agent.create(project), read = await agent.create(project, 'read');
  const finished = id => until(async () => (await agent.read(id)).status.type === 'idle');
  const start = async (id, scenario, extra = []) => { mode = scenario; toolSent = false; await agent.start(id, [{ type: 'text', text: `fixture ${scenario}` }, ...extra]); await finished(id); };
  await start(write.id, 'write');
  assert.equal(readFileSync(join(root, 'outside.txt'), 'utf8'), 'full access');
  await start(write.id, 'bash'); assert.equal(readFileSync(join(root, 'bash.txt'), 'utf8'), 'native-bash');
  await start(read.id, 'query');
  assert.ok(JSON.stringify(bodies.at(-1).messages).includes('project-readable'));
  assert.deepEqual(bodies.at(-1).tools.map(tool => tool.name).sort(), ['flux', 'flux_skill', 'project_query']);
  const beforeModel = count;
  assert.equal(await agent.resolveModel(read.id, 'alternate'), 'fixture/alternate');
  assert.equal(count, beforeModel, 'model validation must not infer');
  mode = 'text';
  await agent.start(read.id, [{ type: 'text', text: 'same read context' }], () => {}, 'fixture/alternate'); await finished(read.id);
  assert.equal(bodies.at(-1).model, 'alternate');
  assert.ok(JSON.stringify(bodies.at(-1).messages).includes('fixture query'));
  assert.deepEqual(bodies.at(-1).tools.map(tool => tool.name).sort(), ['flux', 'flux_skill', 'project_query']);
  await start(read.id, 'secret'); assert.ok(!JSON.stringify(bodies).includes('SECRET_FIXTURE_VALUE'));
  await start(read.id, 'deny'); assert.equal(existsSync(join(root, 'forbidden')), false);
  await start(read.id, 'flux'); assert.equal(JSON.parse(bodies.at(-1).messages.at(-1).content.find(c => c.type === 'tool_result').content).stdout, 'native\n--value\nok\n');
  await start(read.id, 'skill'); assert.ok(JSON.stringify(bodies.at(-1).messages).includes('Fixture Flux skill'));
  assert.equal(existsSync(marker), false); assert.equal(existsSync(join(project, 'node_modules')), false);
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), settings);
  assert.equal(readFileSync(join(project, '.pi', 'settings.json'), 'utf8'), settings);
  assert.ok(events.some(e => e.text === 'pi fixture reply \u2028 intact'));
  await agent.close(); initialize();
  const before = bodies.length;
  await agent.resume(write.id); assert.equal(bodies.length, before, 'resume must not call model');
  await start(write.id, 'text', [{ type: 'image', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==' }]);
  const resumed = bodies.slice(before).at(-1);
  assert.ok(JSON.stringify(resumed.messages).includes('fixture write'));
  assert.ok(!JSON.stringify(resumed.messages).includes('fixture query'));
  assert.ok(resumed.messages.some(m => Array.isArray(m.content) && m.content.some(c => c.type === 'image')));
  // Hold the parent's settled handling while the child has really finished.
  const realEvent = agent.event.bind(agent); let delayedSettled;
  agent.event = (id, entry, event) => { if (id === write.id && event.type === 'agent_settled') delayedSettled = () => realEvent(id, entry, event); else realEvent(id, entry, event); };
  mode = 'text'; await agent.start(write.id, [{ type: 'text', text: 'race original' }]);
  await until(() => delayedSettled);
  const racedRun = (await agent.read(write.id)).turns[0].id;
  const raceCount = count;
  await assert.rejects(agent.steer(write.id, racedRun, [{ type: 'text', text: 'must not start ghost run' }]), /被拒绝/);
  assert.equal(count, raceCount);
  delayedSettled(); agent.event = realEvent;
  await start(write.id, 'text');
  assert.ok(!JSON.stringify(bodies.at(-1).messages).includes('must not start ghost run'));
  await agent.unsubscribe(read.id); await agent.resume(read.id); await start(read.id, 'query');
  assert.deepEqual(bodies.at(-1).tools.map(t => t.name).sort(), ['flux', 'flux_skill', 'project_query']);
  const failures = count; await start(write.id, 'error'); assert.equal(count - failures, 1, '503 must not retry');
  assert.equal((await agent.read(write.id)).turns.at(-1).status, 'failed');
  mode = 'hold'; const prior = count;
  await agent.start(write.id, [{ type: 'text', text: 'hold' }]); await until(() => count > prior);
  const run = (await agent.read(write.id)).turns.at(-1).id;
  await agent.steer(write.id, run, [{ type: 'text', text: 'queued supplement' }]);
  await agent.interruptAndWait(write.id, run); await finished(write.id);
  assert.equal(count, prior + 1, 'stop clears queued supplements');
  assert.equal((await agent.read(write.id)).turns.at(-1).status, 'interrupted');
  await start(read.id, 'text');
  mode = 'bashhold'; toolSent = false;
  await agent.start(write.id, [{ type: 'text', text: 'stop native shell' }]);
  await until(() => existsSync(join(root, 'bash-started')));
  await agent.interruptAndWait(write.id, (await agent.read(write.id)).turns[0].id);
  await delay(2200); assert.equal(existsSync(join(root, 'bash-late')), false, 'native shell descendants must stop');
  const factory = agent.rpcFactory; let loseBegin = true;
  agent.rpcFactory = (args, options) => {
    const rpc = factory(args, options), control = rpc.control.bind(rpc);
    rpc.control = async (type, fields) => {
      const result = await control(type, fields);
      if (type === 'god_begin' && loseBegin) { loseBegin = false; throw Object.assign(new Error('lost begin reply'), { uncertain: true }); }
      return result;
    };
    return rpc;
  };
  const lost = await agent.create(project); const beforeLost = count;
  mode = 'text';
  await assert.rejects(agent.start(lost.id, [{ type: 'text', text: 'not delivered' }]), /lost begin/);
  assert.equal(count, beforeLost); assert.equal((await agent.read(lost.id)).status.type, 'unknown');
  await agent.interruptAndWait(lost.id, (await agent.read(lost.id)).turns[0].id);
  assert.equal((await agent.read(lost.id)).status.type, 'idle');
  await start(lost.id, 'text'); assert.equal(count, beforeLost + 1);
  const recoveryFactory = agent.rpcFactory;
  agent.rpcFactory = (args, options) => {
    const rpc = recoveryFactory(args, options), request = rpc.request.bind(rpc), control = rpc.control.bind(rpc);
    let rejectPrompt = true, dropRelease = true;
    rpc.request = async (type, fields, isControl) => {
      if (type === 'prompt' && rejectPrompt) { rejectPrompt = false; throw Object.assign(new Error('explicit prompt rejection'), { rejected: true }); }
      return request(type, fields, isControl);
    };
    rpc.control = async (type, fields) => {
      if (type === 'god_release' && dropRelease) { dropRelease = false; throw new Error('release not delivered'); }
      return control(type, fields);
    };
    return rpc;
  };
  const unreleased = await agent.create(project), beforeRelease = count;
  await assert.rejects(agent.start(unreleased.id, [{ type: 'text', text: 'rejected before model' }]), /explicit prompt/);
  assert.equal((await agent.read(unreleased.id)).status.type, 'unknown'); assert.equal(count, beforeRelease);
  await agent.interruptAndWait(unreleased.id, (await agent.read(unreleased.id)).turns[0].id);
  await start(unreleased.id, 'text'); assert.equal(count, beforeRelease + 1);


  agent.rpcFactory=recoveryFactory;
  agent.toolPolicy=()=>({fluxEnabled:false});
  const disabled=await agent.create(project,'read');await start(disabled.id,'query');
  assert.deepEqual(bodies.at(-1).tools.map(t=>t.name),['project_query']);
  assert.ok(!JSON.stringify(bodies.at(-1).system).includes('flux_skill'));
  await start(disabled.id,'flux');assert.match(JSON.stringify(bodies.at(-1).messages),/not found|not available|Unknown tool|工具/);
  delete agent.toolPolicy;
  const previousContext = agent.context, previousHandler = agent.eventHandler;
  const delivered = [], shown = [];
  const gateway = new Gateway({ config, store, agents: [agent], messenger: {
    card: async (target, card) => shown.push(card.body.elements.map(element => element.content).join('\n')),
    send: async (target, text) => shown.push(text), progress: async () => {}, finish: async () => {},
    sendFile: async (target, file, valid) => { assert.equal(valid(), true); delivered.push({ target, file }); },
  } });
  store.select('dm-export', 'pi'); store.bind('dm-export', write.id);
  await gateway.resume(write.id);
  mode = 'export'; toolSent = false;
  await gateway.dispatch('dm-export', '导出 CSV 并发给我');
  await finished(write.id); await until(() => delivered.length === 1); await gateway.idle();
  assert.deepEqual(delivered[0].target, store.target('dm-export')); assert.equal(delivered[0].file.name, 'export.csv');
  assert.equal(delivered[0].file.bytes.toString(), 'approved content');
  assert.ok(shown.includes('导出完成')); assert.ok(!shown.some(text => text.includes('god-file')));
  agent.context = previousContext; agent.eventHandler = previousHandler;
  await assert.rejects(agent.resume('pi:00000000-0000-4000-8000-000000000000'), /不接入外部/);
  mode = 'handoff';
  await verifyNativeHandoff({ source: agent, sourceId: write.id, store, config });
});
