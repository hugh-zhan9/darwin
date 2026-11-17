import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runs } from '../src/runs.mjs';
import { CodexAgent } from '../src/agents/codex.mjs';
import { ClaudeAgent } from '../src/agents/claude.ts';
import { usageSnapshot, usageText } from '../src/usage.ts';

function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/god-usage-')), config = { projects: { p: dir } }, store = new Store(join(dir, 'state'), config);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, config, runs: new Runs({ store, config, messenger: {}, log() {} }) };
}
test('usage snapshots preserve unknowns and zero without inventing totals or quota gates', () => {
  const usage = usageSnapshot('turn', { inputTokens: 0, outputTokens: -1, totalTokens: NaN, costUsd: Infinity });
  assert.equal(usage.inputTokens, 0); assert.equal(usage.outputTokens, null); assert.equal(usage.totalTokens, null); assert.equal(usage.costUsd, null);
  assert.match(usageText({ turn: usage }), /输入 0/); assert.match(usageText({}), /未知/);
});
test('run usage replaces repeated snapshots and cannot be attributed to a different backend or turn', t => {
  const f = fixture(t), run = f.runs.create({ backend: 'codex', sessionId: 's', turnId: 't' });
  const event = { type: 'usage', sessionId: 's', runId: 't', usage: usageSnapshot('session', { totalTokens: 1000000000 }) };
  f.runs.recordUsage('claude', event); assert.equal(f.store.runRecord(run.id).usage, undefined);
  f.runs.recordUsage('codex', { ...event, runId: 'other' }); assert.equal(f.store.runRecord(run.id).usage, undefined);
  f.runs.recordUsage('codex', event); f.runs.recordUsage('codex', event);
  assert.equal(f.store.runRecord(run.id).usage.session.totalTokens, 1000000000);
  assert.equal(f.store.runRecord(run.id).state, 'starting');
  f.runs.recordUsage('codex', { ...event, usage: usageSnapshot('session', { totalTokens: 3 }) });
  assert.equal(f.store.runRecord(run.id).usage.session.totalTokens, 3); // native reset, not monotonic max
});
test('Codex records thread totals, never adds last-call context or repeated notifications', async () => {
  const rpc = new EventEmitter(); rpc.closed = false;
  const agent = new CodexAgent({ rpc, config: {} }), events = []; agent.context = () => ({ active: true }); agent.eventHandler = async e => events.push(e);
  const params = { threadId: 's', turnId: 't', tokenUsage: { total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningOutputTokens: 7, totalTokens: 120 }, last: { totalTokens: 999 } } };
  await agent.notification({ method: 'thread/tokenUsage/updated', params });
  assert.equal(events[0].type, 'usage'); assert.equal(events[0].usage.scope, 'session'); assert.equal(events[0].usage.totalTokens, 120); assert.equal(events[0].usage.costUsd, null);
  assert.equal(events[0].usage.reasoningOutputTokens, 7);
  agent.context = () => ({ active: false });
  await agent.notification({ method: 'thread/tokenUsage/updated', params });
  assert.equal(events.filter(e=>e.type==='usage').length, 2); // final telemetry may arrive after completed/unbound
  await agent.notification({ method: 'item/completed', params: { threadId: 's', turnId: 't', item: { type: 'agentMessage', text: 'late text' } } });
  assert.equal(events.filter(e=>e.type==='usage').length, 2); // UI events still require active ownership
});
test('Claude separates per-turn main-loop tokens from resumed cumulative cost estimates', async t => {
  const f = fixture(t), events = [];
  const queryFn = () => Object.assign((async function* () {
    yield { type: 'system', subtype: 'init' };
    yield { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }, total_cost_usd: 12.5, modelUsage: { main: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, thinkingTokens: 5 }, subagent: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, thinkingTokens: 1 } } };
  })(), { close() {} });
  const agent = new ClaudeAgent({ config: f.config, store: f.store, queryFn }); agent.eventHandler = async e => events.push(e);
  const session = await agent.create(f.dir); await agent.start(session.id, [{ type: 'text', text: 'hello' }]);
  await agent.runs.get(session.id)?.done;
  const usage = events.filter(e => e.type === 'usage'); assert.equal(usage.length, 2);
  assert.equal(usage[0].usage.scope, 'turn'); assert.equal(usage[0].usage.totalTokens, 19); assert.equal(usage[0].usage.costUsd, null);
  assert.equal(usage[1].usage.scope, 'session'); assert.equal(usage[1].usage.costUsd, 12.5); assert.equal(usage[1].usage.totalTokens, 209); assert.equal(usage[1].usage.reasoningOutputTokens, 6);
  await agent.close();
});
