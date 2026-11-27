import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgyAgent } from '../src/agents/agy.mjs';
import { supportsInspect } from '../src/agents/registry.mjs';
import { defaultMembers, resolveTeam, validateMembers } from '../packages/god-workflow/room/team.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

function fixture(t) {
  const f = workbenchFixture(t), agyBin = join(f.dir, 'agy'), spawns = [];
  Object.assign(f.config, { defaultAgent: 'agy', agyBin });
  writeFileSync(agyBin, '#!' + process.execPath + '\n' + `
const { createInterface } = require('node:readline');
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  if (method === 'initialize') result = { protocolVersion: 1 };
  else if (method === 'session/new') result = { sessionId: 'native-agy', models: { currentModelId: 'gemini-default' } };
  else if (method === 'session/prompt') {
    const plan = JSON.parse(params.prompt[0].text.split('\\n').find(line => line.startsWith('{"protocol":"room-plan/v1"')));
    plan.summary = '已完成首轮分析';
    plan.commands = [{ type: 'ask_owner', question: '请确认分析范围', evidenceIds: [], affectedTaskIds: [] }];
    send({ method: 'session/update', params: { sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(plan) } } } });
    result = { stopReason: 'end_turn' };
  }
  send({ id, result });
});
`, { mode: 0o700 });
  const agent = new AgyAgent({ config: f.config, store: f.store, env: { HOME: f.dir }, log: f.gateway.log,
    spawnFn: (file, args, options) => { spawns.push(args); return spawn(file, args, options); } });
  f.gateway.agents.set(agent.id, agent);
  agent.context = id => f.w.context(id);
  agent.eventHandler = event => f.w.track(f.w.event(agent, event));
  return { ...f, agent, spawns };
}

test('AGY is an inspect-capable room member and the configured default template resolves its native model', async t => {
  const f = fixture(t);
  const mixed = defaultMembers().map(m => m.profile === 'coordinator' ? { ...m, backend: 'agy' } : m);
  assert.deepEqual(validateMembers(mixed).map(m => m.backend), ['agy', 'codex', 'codex']);
  assert.equal(supportsInspect('agy'), true);
  const { members } = f.w.rooms.templates.get('default');
  assert.deepEqual(members.map(m => m.backend), ['agy', 'agy', 'agy']);
  const resolved = await resolveTeam(members, f.gateway.agents, f.repo);
  assert.deepEqual(resolved.missing, []);
  assert.deepEqual(resolved.members.map(m => m.model), ['gemini-default', 'gemini-default', 'gemini-default']);
  assert.deepEqual(f.spawns, [['acp', '--stdio']]);
});

for (const provider of ['local', 'github']) {
  test(`a ${provider} requirement starts a room and completes one AGY coordinator analysis turn`, { timeout: 10000 }, async t => {
    const f = fixture(t), sourceId = `${provider}-p`, title = `${provider} requirement`;
    let objectId, type;
    if (provider === 'local') {
      objectId = f.w.localSources.create({ project: 'p', title }).id;
      type = 'requirement';
      assert.equal(f.store.sourceBinding(sourceId), undefined);
    } else {
      const source = { ...f.source, id: sourceId, provider, host: 'github.com', container: 'owner/repo', types: ['issue'], cliPath: '/fake/gh' };
      f.config.sources.push(source);
      f.gateway.workitems.configure(f.config.sources);
      objectId = '42';
      type = 'issue';
      f.gateway.workitems.providers.github = {
        authenticate: async () => ({ host: source.host, account: source.account }),
        read: async (_source, id, kind) => id === objectId && kind === type ? { ...f.fact(), id, type: kind, title } : undefined,
      };
    }
    const input = { projectId: 'p', sourceId, objectId, type, templateId: 'default', templateRevision: 0 };
    const prepared = await f.w.rooms.prepare(input);
    assert.equal(prepared.canStart, true);
    assert.equal(prepared.sourceId, sourceId);
    assert.equal(prepared.requirement.title, title);

    const started = await f.w.rooms.start({ ...input, prepareHash: prepared.prepareHash, integrationDigest: prepared.integrationDigest, requestKey: `${provider}-room-start` });
    assert.equal(started.created, true);
    await f.w.idle();
    const attempts = () => f.w.db.all('attempt').filter(a => a.deliveryId === started.deliveryId);
    const [attempt] = attempts();
    assert.ok(attempt?.sessionId, JSON.stringify(f.w.readable(started.deliveryId)));
    await f.agent.runs.get(attempt.sessionId)?.done;
    await f.w.idle();

    assert.equal(attempts().length, 1, JSON.stringify(attempts().map(a => a.error)));
    const [completed] = attempts();
    assert.deepEqual([completed.backend, completed.memberId, completed.stage, completed.mode, completed.state], ['agy', 'coordinator', 'analyze', 'inspect', 'completed'], completed.error);
    assert.equal(completed.executionEvidence.settledStatus, 'completed');
    assert.equal(f.store.runRecord(completed.runId).executionEnded, true);
    const room = f.w.roomRunner.row(started.deliveryId);
    assert.equal(room.sourceId, sourceId);
    assert.equal(room.state, 'needs_decision');
    assert.equal(room.summary, '已完成首轮分析');
    assert.deepEqual(room.questions, ['请确认分析范围']);
    assert.deepEqual(f.spawns, [['acp', '--stdio'], ['acp', '--stdio']]);
  });
}

test('room execution evidence uses the latest AGY continuity summary turn', async t => {
  const f = fixture(t);
  const { id: sessionId } = await f.agent.create(f.repo, 'inspect');
  const turnId = 'agy-summary-turn';
  const evidence = { turnId, settledStatus: 'completed', processGroupId: 100, pendingTaskIds: [], pendingToolUseIds: [] };
  f.store.createRun({ id: 'agy-summary-run', source: 'workflow', executionMode: 'room/v1', purpose: 'continuity-summary', backend: 'agy', sessionId, turnId, executionGroup: evidence });
  f.store.saveAgy({ id: sessionId.slice(4), run_id: turnId });
  assert.deepEqual(f.w.roomRunner.executionEvidence({ backend: 'agy', sessionId, executionEvidence: { turnId: 'older-turn' } }), evidence);
});
