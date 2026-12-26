import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../../src/store.mjs';
import { Scheduler, validateTask } from '../../src/scheduler.mjs';
import { PiAgent } from '../../src/agents/pi.mjs';
import { PiRpc } from '../../src/agents/pi-rpc.mjs';

test('real scheduler/pi: removed models reach the live default without poisoning bootstrap or replaying model requests', { timeout: 60000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/darwin-task-default-'));
  const agentDir = join(root, 'agent'); mkdirSync(agentDir);
  const requests = [], sockets = new Set(), boots = [], cards = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw); requests.push(body);
    assert.equal(req.headers.authorization, 'Bearer fixture-key');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    emit({ role: 'assistant', content: 'default fallback succeeded' });
    emit({}, 'stop'); res.end('data: [DONE]\n\n');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const settingsPath = join(agentDir, 'settings.json');
  const settings = JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'local' });
  writeFileSync(settingsPath, settings);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
    models: ['local', 'new-default'].map(id => ({ id, input: ['text'], reasoning: false, contextWindow: 64000, maxTokens: 1024 })),
  } } }));
  const config = { projects: { demo: root }, stateDir: join(root, 'state'), ownerOpenId: 'fixture-owner' };
  const store = new Store(config.stateDir, config);
  const scheduler = new Scheduler({ config, store, messenger: { async card(target, card) { cards.push(card); } }, log() {},
    createAgent: () => new PiAgent({ config, store,
      env: { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
      rpcFactory: (args, options) => {
        boots.push(JSON.parse(args[1]));
        return new PiRpc(process.execPath, args, options);
      },
    }),
  });
  t.after(async () => {
    await scheduler.close(); store.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true });
  });
  const definition = { id: 'demo', agent: 'pi', project: 'demo', schedule: '0 7 * * *',
    piProvider: 'fixture', piModel: 'removed', piModelFallbacks: ['fixture/also-removed'], prompt: () => 'fixture report' };
  scheduler.tasks.set('demo', validateTask(definition, config));
  await scheduler.runNow('demo');
  const record = () => store.runRecord(scheduler.state.demo.activeRunId);
  assert.equal(record().state, 'completed'); assert.equal(record().model, 'fixture/local');
  assert.deepEqual(boots.map(o => `${o.provider}/${o.model}`), ['fixture/removed', 'fixture/also-removed', 'fixture/local']);
  assert.equal(new Set(boots.map(o => o.id)).size, 3);
  assert.equal(record().modelAttempts.length, 2);
  assert.ok(record().modelAttempts.every(a => a.turnId === null && a.toolCalls === 0 && a.failureCode === 'preparation_failed'));
  assert.equal(requests.length, 1); assert.equal(requests[0].model, 'local'); assert.equal(cards.length, 1);
  assert.equal(readFileSync(settingsPath, 'utf8'), settings);

  // A changed user default is read on the next run, not copied into task config.
  writeFileSync(settingsPath, JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'new-default' }));
  await scheduler.runNow('demo');
  assert.equal(record().model, 'fixture/new-default');
  assert.equal(requests.length, 2); assert.equal(requests.at(-1).model, 'new-default');

  // An unavailable default is attempted once and fails closed, never loops.
  writeFileSync(settingsPath, JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'gone-default' }));
  const before = boots.length;
  await scheduler.runNow('demo');
  assert.equal(record().state, 'failed'); assert.equal(record().failureCode, 'preparation_failed');
  assert.equal(boots.length - before, 3); assert.equal(requests.length, 2);
  assert.equal(scheduler.running.size, 0);
});
