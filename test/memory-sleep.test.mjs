import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HindsightMemory } from '../packages/god-integrations/hindsight.mjs';
import {
  DEFAULT_SLEEP_SETTINGS,
  MemorySleepService,
  compareSurvivors,
  cosineSimilarity,
  createToolModelSynthesizer,
  isTemporaryMemoryExpired,
  localDateKey,
  normalizeMemoryContent,
  normalizeSleepSettings,
  parseDailyTime,
  parseSynthesisResponse,
  shouldBackOff,
  shouldFireToday,
  splitCluster,
  survivorRank,
  textSimilarity,
} from '../packages/god-integrations/memory-sleep.mjs';
import { runToolModelTask } from '../src/darwin-tool-model.mjs';

async function makeTempDir(t, prefix = 'darwin-memory-sleep-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function createMemoryAdapter(initialMemories = []) {
  const memories = initialMemories.map(m => ({ ...m }));
  const retained = [];
  const archived = [];
  let seq = 0;

  return {
    memories,
    retained,
    archived,
    async listMemories({ signal } = {}) {
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const archivedIds = new Set(archived.map(a => a.id));
      return memories.filter(m => !archivedIds.has(m.id));
    },
    async retainSynthesized(items, { signal } = {}) {
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const created = [];
      for (const item of items) {
        const id = `synth-${++seq}`;
        const record = { ...item, id };
        retained.push(record);
        memories.push(record);
        created.push({ id });
      }
      return created;
    },
    async archiveMemories(entries, { signal } = {}) {
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const receipts = entries.map(e => ({
        ...e,
        archivedAt: e.archivedAt ?? new Date().toISOString(),
        mode: 'adapter',
        remoteDeleted: true,
      }));
      archived.push(...receipts);
      return receipts;
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 1. Settings & Pure Helper Tests
// ───────────────────────────────────────────────────────────────────────────

test('normalizeSleepSettings enforces opt-in defaults and clamps invalid values', () => {
  assert.deepEqual(normalizeSleepSettings(), {
    enabled: false,
    dailyTime: '03:00',
    temporaryTtlDays: 30,
    archiveRetentionDays: 30,
    similarityMergeThreshold: 0.95,
    llmMergeLow: 0.75,
    llmEnabled: true,
    llmBatchSize: 20,
    dedupAcrossTags: false,
  });
  assert.equal(DEFAULT_SLEEP_SETTINGS.enabled, false);
  assert.equal(DEFAULT_SLEEP_SETTINGS.dedupAcrossTags, false);

  assert.deepEqual(normalizeSleepSettings({
    enabled: true,
    dailyTime: '4:05',
    temporaryTtlDays: 14,
    archiveRetentionDays: 7,
    similarityMergeThreshold: 0.9,
    llmMergeLow: 0.98, // exceeds similarityMergeThreshold -> clamped to 0.9
    llmEnabled: false,
    llmBatchSize: 1, // below min 2 -> clamped to 2
    dedupAcrossTags: true,
  }), {
    enabled: true,
    dailyTime: '04:05',
    temporaryTtlDays: 14,
    archiveRetentionDays: 7,
    similarityMergeThreshold: 0.9,
    llmMergeLow: 0.9,
    llmEnabled: false,
    llmBatchSize: 2,
    dedupAcrossTags: true,
  });

  // Malformed values fall back safely
  const fallback = normalizeSleepSettings({
    dailyTime: '25:99',
    temporaryTtlDays: 'not-a-number',
    llmBatchSize: 999,
  });
  assert.equal(fallback.dailyTime, '03:00');
  assert.equal(fallback.temporaryTtlDays, 30);
  assert.equal(fallback.llmBatchSize, 100);
  assert.equal(parseDailyTime('00:00').hour, 0);
  assert.equal(parseDailyTime('24:00'), null);
});

test('survivorRank and compareSurvivors strictly enforce durability > importance > accessCount > recency', () => {
  const permLow = { id: 'p-low', content: 'x', durability: 'permanent', importance: 0.1, accessCount: 0, updatedAt: '2025-01-01T00:00:00Z' };
  const tempHigh = { id: 't-high', content: 'x', durability: 'temporary', importance: 9.9, accessCount: 9999, updatedAt: '2026-12-24T00:00:00Z' };
  assert.ok(survivorRank(permLow) > survivorRank(tempHigh));
  assert.ok(compareSurvivors(permLow, tempHigh) < 0);

  const highImp = { id: 'imp', content: 'x', durability: 'permanent', importance: 0.9, accessCount: 0, updatedAt: '2025-01-01T00:00:00Z' };
  const highAccess = { id: 'acc', content: 'x', durability: 'permanent', importance: 0.1, accessCount: 5000, updatedAt: '2026-12-24T00:00:00Z' };
  assert.ok(survivorRank(highImp) > survivorRank(highAccess));
  assert.ok(compareSurvivors(highImp, highAccess) < 0);

  const moreAccess = { id: 'a1', content: 'x', durability: 'permanent', importance: 0.5, accessCount: 1, updatedAt: '2025-01-01T00:00:00Z' };
  const newerOnly = { id: 'a0', content: 'x', durability: 'permanent', importance: 0.5, accessCount: 0, updatedAt: '2026-12-24T00:00:00Z' };
  assert.ok(survivorRank(moreAccess) > survivorRank(newerOnly));
  assert.ok(compareSurvivors(moreAccess, newerOnly) < 0);

  const newer = { id: 'r1', content: 'x', durability: 'permanent', importance: 0.5, accessCount: 2, updatedAt: '2026-12-20T00:00:00Z' };
  const older = { id: 'r2', content: 'x', durability: 'permanent', importance: 0.5, accessCount: 2, updatedAt: '2026-12-01T00:00:00Z' };
  assert.ok(survivorRank(newer) > survivorRank(older));
  assert.ok(compareSurvivors(newer, older) < 0);
});

// ───────────────────────────────────────────────────────────────────────────
// 2. Layer 1: Exact Dedupe + Tag Isolation + TTL Expiry
// ───────────────────────────────────────────────────────────────────────────

test('Layer 1 deduplicates normalized content with survivor ranking, respects tag isolation, and expires temporary memories', async () => {
  const nowMs = Date.parse('2026-12-25T12:00:00Z');
  const adapter = createMemoryAdapter([
    // NFC vs NFD + whitespace exact duplicate in project:alpha
    { id: 'dup-temp', content: '  Cafe\u0301   config\n', tags: ['project:alpha', 'darwin'], durability: 'temporary', importance: 10, accessCount: 50, updatedAt: '2026-12-24T00:00:00Z' },
    { id: 'dup-perm-old', content: 'Caf\u00e9 config', tags: ['darwin', 'project:alpha'], durability: 'permanent', importance: 1, accessCount: 2, updatedAt: '2026-12-10T00:00:00Z' },
    { id: 'dup-perm-best', content: 'Caf\u00e9  config', tags: ['project:alpha', 'darwin'], durability: 'permanent', importance: 2, accessCount: 1, updatedAt: '2026-12-01T00:00:00Z' },
    // Same text in project:beta MUST stay isolated when dedupAcrossTags=false
    { id: 'beta-copy', content: 'Caf\u00e9 config', tags: ['project:beta', 'darwin'], durability: 'permanent', importance: 1, accessCount: 1, updatedAt: '2026-12-01T00:00:00Z' },
    // Temporary memory expired via explicit expiresAt
    { id: 'exp-explicit', content: 'Short-lived sprint note', tags: ['project:alpha'], durability: 'temporary', updatedAt: '2026-12-24T00:00:00Z', expiresAt: '2026-12-25T00:00:00Z' },
    // Temporary memory expired via temporaryTtlDays (45 days old > 30)
    { id: 'exp-ttl', content: 'Old temporary reminder', tags: ['project:alpha'], durability: 'temporary', updatedAt: '2026-11-10T00:00:00Z' },
    // Temporary memory still fresh (future expiresAt)
    { id: 'temp-fresh', content: 'Active temporary task', tags: ['project:alpha'], durability: 'temporary', updatedAt: '2026-10-01T00:00:00Z', expiresAt: '2027-01-10T00:00:00Z' },
    // Old permanent memory MUST NOT expire
    { id: 'perm-ancient', content: 'Core architecture invariant', tags: ['project:alpha'], durability: 'permanent', updatedAt: '2020-01-01T00:00:00Z' },
  ]);

  assert.equal(normalizeMemoryContent('  Cafe\u0301 \n config '), 'Caf\u00e9 config');
  assert.equal(isTemporaryMemoryExpired(adapter.memories[4], 30, nowMs), true);
  assert.equal(isTemporaryMemoryExpired(adapter.memories[5], 30, nowMs), true);
  assert.equal(isTemporaryMemoryExpired(adapter.memories[6], 30, nowMs), false);
  assert.equal(isTemporaryMemoryExpired(adapter.memories[7], 30, nowMs), false);

  const svc = new MemorySleepService({
    adapter,
    settings: { llmEnabled: false, temporaryTtlDays: 30, dedupAcrossTags: false },
    now: () => nowMs,
  });

  const run = await svc.runSleepCycle('manual');
  assert.equal(run.status, 'completed');
  assert.equal(run.examined, 8);
  assert.deepEqual(run.layerCounts, { exact: 2, expired: 2, similarity: 0, llm: 0 });
  assert.equal(run.archivedCount, 4);

  const archivedById = new Map(adapter.archived.map(a => [a.id, a]));
  assert.equal(archivedById.get('dup-temp').reason, 'exact_dup');
  assert.equal(archivedById.get('dup-temp').mergedInto, 'dup-perm-best');
  assert.equal(archivedById.get('dup-perm-old').reason, 'exact_dup');
  assert.equal(archivedById.get('dup-perm-old').mergedInto, 'dup-perm-best');
  assert.equal(archivedById.get('exp-explicit').reason, 'expired');
  assert.equal(archivedById.get('exp-ttl').reason, 'expired');
  // Protected memories untouched
  assert.equal(archivedById.has('dup-perm-best'), false);
  assert.equal(archivedById.has('beta-copy'), false);
  assert.equal(archivedById.has('temp-fresh'), false);
  assert.equal(archivedById.has('perm-ancient'), false);

  // Flipping dedupAcrossTags: true now merges beta-copy with dup-perm-best
  svc.setSettings({ llmEnabled: false, dedupAcrossTags: true });
  const run2 = await svc.runSleepCycle('manual');
  assert.equal(run2.layerCounts.exact, 1);
  assert.equal(adapter.archived.at(-1).id, 'beta-copy');
  assert.equal(adapter.archived.at(-1).mergedInto, 'dup-perm-best');
});

// ───────────────────────────────────────────────────────────────────────────
// 3. Layer 2: Vector Cosine + Fallback Token/Bigram Clustering + Hub Defense
// ───────────────────────────────────────────────────────────────────────────

test('Layer 2 merges near-duplicates via vector cosine and deterministic text TF-cosine fallback without calling LLM', async () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
  assert.ok(textSimilarity('用户偏好深色主题模式', '用户偏好深色主题模式。') >= 0.99);
  assert.ok(textSimilarity('PostgreSQL pool limit 20', 'User likes dark theme') < 0.1);

  let llmCalls = 0;
  const adapter = createMemoryAdapter([
    // Vector near-duplicates (cosine ~ 0.995 >= 0.95)
    { id: 'vec-winner', content: 'Service timeout is 6000ms', tags: ['project:a'], durability: 'permanent', importance: 5, embedding: new Float32Array([0.99, 0.1, 0]) },
    { id: 'vec-loser', content: 'Default timeout is 6s', tags: ['project:a'], durability: 'permanent', importance: 1, embedding: new Float32Array([0.985, 0.15, 0]) },
    // Fallback token/bigram near-duplicates (punctuation/case difference -> text cosine = 1.0)
    { id: 'txt-winner', content: 'Deploy Darwin gateway on Node 24.', tags: ['project:b'], durability: 'permanent', accessCount: 10 },
    { id: 'txt-loser', content: 'deploy darwin gateway on node 24!', tags: ['project:b'], durability: 'permanent', accessCount: 1 },
    // Distinct Chinese & English memories should stay untouched
    { id: 'distinct-cn', content: '飞书审批流必须保留人工确认门禁', tags: ['project:b'], durability: 'permanent' },
  ]);

  const svc = new MemorySleepService({
    adapter,
    settings: { llmEnabled: true, similarityMergeThreshold: 0.95, llmMergeLow: 0.75 },
    synthesizeBatch: async () => {
      llmCalls += 1;
      return { action: 'keep' };
    },
  });

  const run = await svc.runSleepCycle('manual');
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.layerCounts, { exact: 0, expired: 0, similarity: 2, llm: 0 });
  assert.equal(llmCalls, 0);

  const archivedById = new Map(adapter.archived.map(a => [a.id, a]));
  assert.equal(archivedById.get('vec-loser').reason, 'similarity_merge');
  assert.equal(archivedById.get('vec-loser').mergedInto, 'vec-winner');
  assert.equal(archivedById.get('txt-loser').reason, 'similarity_merge');
  assert.equal(archivedById.get('txt-loser').mergedInto, 'txt-winner');
  assert.equal(archivedById.has('distinct-cn'), false);
});

test('Hub defense splitCluster splits oversized clusters rather than blindly Layer-2 archiving', async () => {
  // Pure helper test
  const pairs = [];
  for (let i = 0; i < 6; i++) {
    pairs.push({ a: `n${i}`, b: `n${i + 1}`, sim: 0.99 - i * 0.01 });
  }
  const split = splitCluster(pairs, 3);
  assert.ok(split.groups.every(g => g.length <= 3));
  assert.ok(split.groups.length >= 1);

  // Runaway cluster of 52 vectors with llmEnabled=false -> zero blind Layer-2 archives
  const hubItems = Array.from({ length: 52 }, (_, i) => ({
    id: `hub-${i}`,
    content: `Generic user fact #${i}`,
    tags: ['project:hub'],
    durability: 'permanent',
    embedding: new Float32Array([1, i * 0.001, 0]),
  }));
  const adapter = createMemoryAdapter(hubItems);
  const svc = new MemorySleepService({
    adapter,
    settings: { llmEnabled: false, similarityMergeThreshold: 0.95 },
  });
  const run = await svc.runSleepCycle('manual');
  assert.equal(run.status, 'completed');
  assert.equal(run.layerCounts.similarity, 0);
  assert.equal(adapter.archived.length, 0);
});

// ───────────────────────────────────────────────────────────────────────────
// 4. Layer 3: Strict Parser, Batching, Keep/Merge/Drop, & Fail-Safe
// ───────────────────────────────────────────────────────────────────────────

test('parseSynthesisResponse validates keep/merge/drop strictly and rejects hallucinated IDs or cluster wipes', () => {
  const cluster = [
    { id: 'm1', content: 'User name is Alex', durability: 'permanent', importance: 2 },
    { id: 'm2', content: 'User GitHub is alex-dev', durability: 'permanent', importance: 1 },
    { id: 'm3', content: 'User likes coffee', durability: 'permanent', importance: 1 },
  ];

  // Valid multi-decision response wrapped in markdown fence
  const fenced = 'Here is the plan:\n```json\n{"decisions":[{"action":"merge","sourceIds":["m1","m2"],"content":"Alex (GitHub: alex-dev)","durability":"permanent"},{"action":"keep","sourceIds":["m3"]}]}\n```';
  const okMerge = parseSynthesisResponse(fenced, cluster);
  assert.equal(okMerge.valid, true);
  assert.equal(okMerge.merges.length, 1);
  assert.deepEqual(okMerge.merges[0].sourceIds, ['m1', 'm2']);
  assert.equal(okMerge.merges[0].content, 'Alex (GitHub: alex-dev)');

  // Valid drop with explicit mergedInto
  const okDrop = parseSynthesisResponse({ action: 'drop', sourceIds: ['m2'], mergedInto: 'm1' }, cluster);
  assert.equal(okDrop.valid, true);
  assert.deepEqual(okDrop.drops, [{ sourceIds: ['m2'], mergedInto: 'm1' }]);

  // Valid keep
  const okKeep = parseSynthesisResponse('{"action":"keep"}', cluster);
  assert.equal(okKeep.valid, true);
  assert.equal(okKeep.merges.length, 0);
  assert.equal(okKeep.drops.length, 0);

  // Reject hallucinated sourceId
  const badId = parseSynthesisResponse({
    action: 'merge',
    sourceIds: ['m1', 'hallucinated-999'],
    content: 'Merged',
  }, cluster);
  assert.equal(badId.valid, false);

  // Reject total cluster wipe without synthesis
  const wipeAll = parseSynthesisResponse({
    action: 'drop',
    sourceIds: ['m1', 'm2', 'm3'],
  }, cluster);
  assert.equal(wipeAll.valid, false);

  // Reject drop pointing mergedInto at a dropped id
  const badTarget = parseSynthesisResponse({
    action: 'drop',
    sourceIds: ['m1', 'm2'],
    mergedInto: 'm2',
  }, cluster);
  assert.equal(badTarget.valid, false);

  // Reject conflicting decisions on same ID
  const conflict = parseSynthesisResponse({
    decisions: [
      { action: 'keep', sourceIds: ['m1'] },
      { action: 'drop', sourceIds: ['m1'], mergedInto: 'm2' },
    ],
  }, cluster);
  assert.equal(conflict.valid, false);

  // Reject unavailable / malformed text
  assert.equal(parseSynthesisResponse({ unavailable: true, reason: 'down' }, cluster).valid, false);
  assert.equal(parseSynthesisResponse('Not JSON at all', cluster).valid, false);
  assert.equal(parseSynthesisResponse('{"action":"nuke"}', cluster).valid, false);
});

test('Layer 3 batches borderline clusters <= llmBatchSize and handles keep/merge/drop with token accounting', async () => {
  // 5 borderline memories (all pairwise cosine ~ 0.85, in [0.75, 0.95)), batch size = 3 -> batches of [3, 2]
  const items = [
    { id: 'b1', content: 'Identity fact 1', tags: ['project:x'], durability: 'permanent', importance: 3, accessCount: 4, updatedAt: '2026-12-25T05:00:00Z', embedding: [0.92, 0.39, 0, 0, 0] },
    { id: 'b2', content: 'Identity fact 2', tags: ['project:x'], durability: 'permanent', importance: 1, accessCount: 9, updatedAt: '2026-12-25T04:00:00Z', embedding: [0.92, 0, 0.39, 0, 0] },
    { id: 'b3', content: 'Identity fact 3', tags: ['project:x'], durability: 'permanent', importance: 1, accessCount: 1, updatedAt: '2026-12-25T03:00:00Z', embedding: [0.92, 0, 0, 0.39, 0] },
    { id: 'b4', content: 'Identity fact 4', tags: ['project:x'], durability: 'permanent', importance: 2, accessCount: 2, updatedAt: '2026-12-25T02:00:00Z', embedding: [0.92, 0, 0, 0, 0.39] },
    { id: 'b5', content: 'Identity fact 5', tags: ['project:x'], durability: 'permanent', importance: 1, accessCount: 1, updatedAt: '2026-12-25T01:00:00Z', embedding: [0.92, 0.2, 0.2, 0.2, 0.2] },
  ];
  const adapter = createMemoryAdapter(items);
  const seenBatches = [];

  const svc = new MemorySleepService({
    adapter,
    settings: { llmEnabled: true, llmBatchSize: 3, llmMergeLow: 0.75, similarityMergeThreshold: 0.95 },
    synthesizeBatch: async (batch) => {
      seenBatches.push(batch.map(m => m.id));
      if (batch.length === 3) {
        // Merge b1 + b2, keep b3
        return {
          text: JSON.stringify({
            decisions: [
              { action: 'merge', sourceIds: [batch[0].id, batch[1].id], content: 'Combined identity 1+2', durability: 'permanent' },
              { action: 'keep', sourceIds: [batch[2].id] },
            ],
          }),
          usage: { inputTokens: 120, outputTokens: 45 },
        };
      }
      // Second batch (size 2): drop older into newer
      return {
        text: JSON.stringify({
          decisions: [
            { action: 'drop', sourceIds: [batch[1].id], mergedInto: batch[0].id },
          ],
        }),
        usage: { inputTokens: 80, outputTokens: 20 },
      };
    },
  });

  const run = await svc.runSleepCycle('manual');
  assert.equal(run.status, 'completed');
  assert.deepEqual(seenBatches, [['b1', 'b2', 'b3'], ['b4', 'b5']]);
  assert.deepEqual(run.layerCounts, { exact: 0, expired: 0, similarity: 0, llm: 3 });
  assert.equal(run.synthesizedCount, 1);
  assert.equal(run.archivedCount, 3);
  assert.equal(run.inputTokens, 200);
  assert.equal(run.outputTokens, 65);
  assert.equal(run.layer3Status, 'ok');

  // Verify synthesized memory inherited max accessCount, importance, tags + 'sleep-merged'
  assert.equal(adapter.retained.length, 1);
  assert.equal(adapter.retained[0].content, 'Combined identity 1+2');
  assert.ok(adapter.retained[0].tags.includes('project:x'));
  assert.ok(adapter.retained[0].tags.includes('sleep-merged'));
  assert.equal(adapter.retained[0].metadata.accessCount, 9);
  assert.equal(adapter.retained[0].metadata.importance, 3);

  // Verify archive mergedInto mapped from preview placeholder to real retained ID
  const archivedById = new Map(adapter.archived.map(a => [a.id, a]));
  assert.equal(archivedById.get('b1').mergedInto, 'synth-1');
  assert.equal(archivedById.get('b2').mergedInto, 'synth-1');
  assert.equal(archivedById.get('b5').mergedInto, 'b4');
  assert.equal(archivedById.has('b3'), false);
  assert.equal(archivedById.has('b4'), false);
});

test('Mixed cluster runs Layer 2 near-duplicate merge first and forwards only remaining borderline members to Layer 3', async () => {
  // A and B are near-duplicates (>=0.95); A and C are borderline (~0.83)
  const adapter = createMemoryAdapter([
    { id: 'A', content: 'Primary fact', tags: ['p'], durability: 'permanent', importance: 5, embedding: [1, 0, 0] },
    { id: 'B', content: 'Near-dup of primary', tags: ['p'], durability: 'permanent', importance: 1, embedding: [0.99, 0.14, 0] },
    { id: 'C', content: 'Related borderline fact', tags: ['p'], durability: 'permanent', importance: 2, embedding: [0.83, 0, 0.55] },
  ]);
  const layer3Batches = [];
  const svc = new MemorySleepService({
    adapter,
    settings: { llmEnabled: true, similarityMergeThreshold: 0.95, llmMergeLow: 0.75 },
    synthesizeBatch: async (batch) => {
      layer3Batches.push(batch.map(m => m.id).sort());
      return {
        text: JSON.stringify({
          decisions: [{ action: 'merge', sourceIds: ['A', 'C'], content: 'Primary + related fact', durability: 'permanent' }],
        }),
        usage: { inputTokens: 30, outputTokens: 15 },
      };
    },
  });

  const run = await svc.runSleepCycle('manual');
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.layerCounts, { exact: 0, expired: 0, similarity: 1, llm: 2 });
  // Layer 3 saw ONLY [A, C] — B was already archived by Layer 2
  assert.deepEqual(layer3Batches, [['A', 'C']]);
  const archivedById = new Map(adapter.archived.map(a => [a.id, a]));
  assert.equal(archivedById.get('B').reason, 'similarity_merge');
  assert.equal(archivedById.get('B').mergedInto, 'A');
  assert.equal(archivedById.get('A').reason, 'llm_merge');
  assert.equal(archivedById.get('C').reason, 'llm_merge');
});

test('Layer 3 fail-safe skips honestly on unavailable/failing/invalid toolModel without losing memories', async () => {
  const makeItems = () => [
    { id: 'c1', content: 'Borderline A', tags: ['p'], durability: 'permanent', embedding: [0.9, 0.43, 0] },
    { id: 'c2', content: 'Borderline B', tags: ['p'], durability: 'permanent', embedding: [0.9, 0, 0.43] },
  ];

  // Case A: real runToolModelTask with empty registry -> unavailable
  const adapterA = createMemoryAdapter(makeItems());
  const svcA = new MemorySleepService({
    adapter: adapterA,
    settings: { llmEnabled: true },
    runToolModelTask,
    modelRegistry: { getAvailable: () => [] },
  });
  const runA = await svcA.runSleepCycle('manual');
  assert.equal(runA.status, 'completed');
  assert.equal(runA.layer3Status, 'skipped_unavailable');
  assert.equal(adapterA.archived.length, 0);
  assert.equal(adapterA.retained.length, 0);

  // Case B: real runToolModelTask with ready lightweight model returning valid merge
  const adapterB = createMemoryAdapter(makeItems());
  const svcB = new MemorySleepService({
    adapter: adapterB,
    settings: { llmEnabled: true },
    runToolModelTask,
    modelRegistry: {
      getAvailable: () => [{ provider: 'openai', id: 'gpt-4o-mini' }],
      complete: async () => ({
        stopReason: 'stop',
        content: [{ type: 'text', text: '{"decisions":[{"action":"merge","sourceIds":["c1","c2"],"content":"Merged A+B"}]}' }],
      }),
    },
  });
  const runB = await svcB.runSleepCycle('manual');
  assert.equal(runB.status, 'completed');
  assert.equal(runB.layer3Status, 'ok');
  assert.equal(adapterB.retained.length, 1);
  assert.equal(adapterB.archived.length, 2);

  // Case C: synthesizer throws non-abort error -> skips Layer 3 with zero data loss
  const adapterC = createMemoryAdapter(makeItems());
  const logs = [];
  const svcC = new MemorySleepService({
    adapter: adapterC,
    settings: { llmEnabled: true },
    log: msg => logs.push(msg),
    synthesizeBatch: async () => { throw new Error('upstream 503'); },
  });
  const runC = await svcC.runSleepCycle('manual');
  assert.equal(runC.status, 'completed');
  assert.equal(runC.layer3Status, 'skipped_unavailable');
  assert.equal(adapterC.archived.length, 0);
  assert.equal(logs.length, 1);

  // Case D: createToolModelSynthesizer validates required function
  assert.throws(() => createToolModelSynthesizer({}), TypeError);
});

// ───────────────────────────────────────────────────────────────────────────
// 5. Dry-Run Preview: Zero-Mutation Guarantee
// ───────────────────────────────────────────────────────────────────────────

test('previewSleepCycle executes all 3 layers with zero store or filesystem mutations', async t => {
  const stateDir = await makeTempDir(t);
  const nowMs = Date.parse('2026-12-25T12:00:00Z');
  let writeAttempts = 0;

  const memories = [
    { id: 'e1', content: 'Exact dup', tags: ['p'], durability: 'permanent', importance: 2, embedding: [1, 0, 0, 0] },
    { id: 'e2', content: 'Exact   dup', tags: ['p'], durability: 'permanent', importance: 1, embedding: [1, 0, 0, 0] },
    { id: 'x1', content: 'Expired note', tags: ['p'], durability: 'temporary', updatedAt: '2026-01-01T00:00:00Z', embedding: [0, 1, 0, 0] },
    { id: 's1', content: 'Sim winner', tags: ['p'], durability: 'permanent', importance: 5, embedding: [0, 0, 0.99, 0.1] },
    { id: 's2', content: 'Sim loser', tags: ['p'], durability: 'permanent', importance: 1, embedding: [0, 0, 0.985, 0.15] },
    { id: 'l1', content: 'Borderline one', tags: ['p'], durability: 'permanent', embedding: [0, 0, 0, 1] },
    { id: 'l2', content: 'Borderline two', tags: ['p'], durability: 'permanent', embedding: [0, 0, 0.5, 0.86] },
  ];
  const snapshotBefore = JSON.stringify(memories);

  const adapter = {
    async listMemories() { return memories; },
    async retainSynthesized() { writeAttempts += 1; throw new Error('must not mutate in preview'); },
    async archiveMemories() { writeAttempts += 1; throw new Error('must not mutate in preview'); },
  };

  const svc = new MemorySleepService({
    adapter,
    stateDir,
    settings: { enabled: false, llmEnabled: true, similarityMergeThreshold: 0.95, llmMergeLow: 0.75 },
    now: () => nowMs,
    synthesizeBatch: async (batch) => ({
      text: JSON.stringify({
        decisions: [{ action: 'merge', sourceIds: batch.map(m => m.id), content: 'Synthesized borderline', durability: 'permanent' }],
      }),
      usage: { inputTokens: 77, outputTokens: 33 },
    }),
  });

  const report = await svc.previewSleepCycle();
  assert.equal(report.skipped, null);
  assert.equal(report.examined, 7);
  assert.deepEqual(report.layerCounts, { exact: 1, expired: 1, similarity: 1, llm: 2 });
  assert.equal(report.archiveProposed.length, 5);
  assert.equal(report.synthesisProposed.length, 1);
  assert.equal(report.synthesisProposed[0].content, 'Synthesized borderline');
  assert.deepEqual(report.synthesisProposed[0].sourceIds, ['l1', 'l2']);
  assert.equal(report.inputTokens, 77);
  assert.equal(report.outputTokens, 33);

  // Zero mutation checks
  assert.equal(writeAttempts, 0);
  assert.equal(JSON.stringify(memories), snapshotBefore);
  assert.throws(() => lstatSync(join(stateDir, 'memory-sleep')), { code: 'ENOENT' });
});

// ───────────────────────────────────────────────────────────────────────────
// 6. Live Cycle: Concurrency Guard, Abort Cancellation, Audit Log & Permissions
// ───────────────────────────────────────────────────────────────────────────

test('runSleepCycle guards concurrency, supports AbortController cancellation, and persists 0700/0600 secret-free audit log', async t => {
  const stateDir = await makeTempDir(t);
  let releaseLlm;
  let observedSignal = null;

  const adapter = createMemoryAdapter([
    { id: 'm1', content: 'Borderline alpha', tags: ['p'], durability: 'permanent', embedding: [0.9, 0.43, 0] },
    { id: 'm2', content: 'Borderline beta', tags: ['p'], durability: 'permanent', embedding: [0.9, 0, 0.43] },
  ]);

  const svc = new MemorySleepService({
    adapter,
    stateDir,
    settings: { enabled: true, llmEnabled: true },
    synthesizeBatch: async (_batch, { signal }) => {
      observedSignal = signal;
      await new Promise((resolve, reject) => {
        releaseLlm = resolve;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return { text: '{"action":"keep"}', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  });

  // Start live run (blocks in Layer 3)
  const runPromise = svc.runSleepCycle('manual');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(svc.getStatus().sleeping, true);

  // Concurrent live run & preview MUST both short-circuit without running
  const skippedLive = await svc.runSleepCycle('manual');
  assert.equal(skippedLive.status, 'skipped');
  assert.equal(skippedLive.skipped, 'already_running');

  const skippedPreview = await svc.previewSleepCycle();
  assert.match(skippedPreview.skipped, /currently running/i);

  // Cancel in-flight run
  svc.cancelCurrent();
  const cancelledRun = await runPromise;
  assert.equal(observedSignal.aborted, true);
  assert.equal(cancelledRun.status, 'cancelled');
  assert.equal(svc.getStatus().sleeping, false);
  assert.equal(adapter.archived.length, 0);
  assert.equal(adapter.retained.length, 0);
  if (releaseLlm) releaseLlm();

  // Verify 0700 directory and 0600 runs.jsonl permissions
  const sleepDir = join(stateDir, 'memory-sleep');
  const runsPath = join(sleepDir, 'runs.jsonl');
  assert.equal(lstatSync(sleepDir).mode & 0o777, 0o700);
  assert.equal(lstatSync(runsPath).mode & 0o777, 0o600);

  const lines = readFileSync(runsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].status, 'cancelled');

  // Secret redaction on failure
  const failingSvc = new MemorySleepService({
    adapter: {
      async listMemories() {
        throw new Error('Request failed: Bearer sk-super-secret-9999 at https://admin:topsecret@mem.internal/v1?token=xyz');
      },
    },
    stateDir,
    log: () => {},
  });
  const failedRun = await failingSvc.runSleepCycle('manual');
  assert.equal(failedRun.status, 'failed');
  const rawAudit = readFileSync(runsPath, 'utf8');
  assert.doesNotMatch(rawAudit, /sk-super-secret-9999|topsecret|token=xyz/);
  assert.match(rawAudit, /\[redacted\]/);

  // Symlink guard (PM-002): refuse symlinked runs.jsonl
  const symlinkStateDir = await makeTempDir(t);
  const symDir = join(symlinkStateDir, 'memory-sleep');
  mkdirSync(symDir, { recursive: true, mode: 0o700 });
  const target = join(symlinkStateDir, 'outside.txt');
  writeFileSync(target, 'original');
  symlinkSync(target, join(symDir, 'runs.jsonl'));
  const symSvc = new MemorySleepService({
    adapter: createMemoryAdapter([]),
    stateDir: symlinkStateDir,
  });
  await assert.rejects(() => symSvc.runSleepCycle('manual'), /non-regular file|ELOOP/i);
  assert.equal(readFileSync(target, 'utf8'), 'original');
});

test('Insert-before-archive guarantees zero data loss if synthesis persistence fails and purges expired tombstones', async t => {
  const stateDir = await makeTempDir(t);
  let archiveCalled = false;

  const failingRetainAdapter = {
    async listMemories() {
      return [
        { id: 'x1', content: 'Fact 1', tags: ['p'], durability: 'permanent', embedding: [0.9, 0.43, 0] },
        { id: 'x2', content: 'Fact 2', tags: ['p'], durability: 'permanent', embedding: [0.9, 0, 0.43] },
      ];
    },
    async retainSynthesized() {
      throw new Error('disk full');
    },
    async archiveMemories() {
      archiveCalled = true;
      return [];
    },
  };

  const svcFail = new MemorySleepService({
    adapter: failingRetainAdapter,
    stateDir,
    settings: { llmEnabled: true },
    log: () => {},
    synthesizeBatch: async () => ({
      text: '{"decisions":[{"action":"merge","sourceIds":["x1","x2"],"content":"Merged 1+2"}]}',
    }),
  });
  const failRun = await svcFail.runSleepCycle('manual');
  assert.equal(failRun.status, 'failed');
  assert.equal(archiveCalled, false);

  // Archive retention sweep test
  const retentionDir = await makeTempDir(t);
  let currentNow = Date.parse('2026-11-01T04:00:00Z');
  const retAdapter = createMemoryAdapter([
    { id: 'old-dup-1', content: 'Repeat', tags: ['p'], durability: 'permanent', importance: 2 },
    { id: 'old-dup-2', content: 'Repeat', tags: ['p'], durability: 'permanent', importance: 1 },
  ]);
  const retSvc = new MemorySleepService({
    adapter: retAdapter,
    stateDir: retentionDir,
    settings: { llmEnabled: false, archiveRetentionDays: 30 },
    now: () => currentNow,
  });
  const r1 = await retSvc.runSleepCycle('manual');
  assert.equal(r1.archivedCount, 1);
  assert.equal(r1.purgedArchiveCount, 0);

  // Advance clock by 31 days -> tombstone older than 30 days gets purged
  currentNow = Date.parse('2026-12-03T04:00:00Z');
  const r2 = await retSvc.runSleepCycle('manual');
  assert.equal(r2.purgedArchiveCount, 1);
  const archiveFile = readFileSync(join(retentionDir, 'memory-sleep', 'archive.jsonl'), 'utf8').trim();
  assert.equal(archiveFile, '');
});

test('Retention purge removes expired remoteDeleted=true records but retains remoteDeleted=false tombstones to prevent resurrection', async t => {
  const stateDir = await makeTempDir(t);
  let currentNow = Date.parse('2026-11-01T04:00:00Z');
  let archiveCalls = 0;

  // Remote store keeps 'dup-tombstone' alive (simulating Hindsight 404/405 on DELETE),
  // while actually deleting 'dup-remote-deleted'.
  const remoteRows = [
    { id: 'survivor-a', content: 'Fact A', tags: ['p'], durability: 'permanent', importance: 5 },
    { id: 'dup-tombstone', content: 'Fact A', tags: ['p'], durability: 'permanent', importance: 1 },
    { id: 'survivor-b', content: 'Fact B', tags: ['p'], durability: 'permanent', importance: 5 },
    { id: 'dup-remote-deleted', content: 'Fact B', tags: ['p'], durability: 'permanent', importance: 1 },
  ];
  const actuallyDeleted = new Set();

  const mixedAdapter = {
    async listMemories() {
      return remoteRows.filter(m => !actuallyDeleted.has(m.id));
    },
    async archiveMemories(entries) {
      archiveCalls += 1;
      return entries.map(e => {
        if (e.id === 'dup-remote-deleted') {
          actuallyDeleted.add(e.id);
          return { ...e, mode: 'remote_delete', remoteDeleted: true };
        }
        return { ...e, mode: 'tombstone', remoteDeleted: false };
      });
    },
  };

  const svc = new MemorySleepService({
    adapter: mixedAdapter,
    stateDir,
    settings: { llmEnabled: false, archiveRetentionDays: 30 },
    now: () => currentNow,
  });

  // Day 0: both duplicates are archived (1 remote_delete, 1 local tombstone)
  const day0 = await svc.runSleepCycle('manual');
  assert.equal(day0.status, 'completed');
  assert.equal(day0.archivedCount, 2);
  assert.equal(day0.purgedArchiveCount, 0);
  assert.equal(archiveCalls, 1);

  // Day 31 (past archiveRetentionDays = 30):
  // - 'dup-remote-deleted' (remoteDeleted: true) IS purged
  // - 'dup-tombstone' (remoteDeleted: false) REMAINS persisted and does NOT resurrect!
  currentNow = Date.parse('2026-12-02T05:00:00Z');
  const day31 = await svc.runSleepCycle('manual');
  assert.equal(day31.status, 'completed');
  assert.equal(day31.examined, 2); // only survivor-a and survivor-b
  assert.equal(day31.archivedCount, 0);
  assert.equal(day31.purgedArchiveCount, 1);
  assert.equal(archiveCalls, 1); // no re-archive

  const persisted = readFileSync(join(stateDir, 'memory-sleep', 'archive.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, 'dup-tombstone');
  assert.equal(persisted[0].remoteDeleted, false);
  assert.equal(persisted[0].mode, 'tombstone');

  // Day 65 (fresh service instance reading archive.jsonl): still never resurrects!
  currentNow = Date.parse('2027-01-05T05:00:00Z');
  const restartedSvc = new MemorySleepService({
    adapter: mixedAdapter,
    stateDir,
    settings: { llmEnabled: false, archiveRetentionDays: 30 },
    now: () => currentNow,
  });
  const day65 = await restartedSvc.runSleepCycle('manual');
  assert.equal(day65.status, 'completed');
  assert.equal(day65.examined, 2);
  assert.equal(day65.archivedCount, 0);
  assert.equal(day65.purgedArchiveCount, 0);
  assert.equal(archiveCalls, 1);
});

// ───────────────────────────────────────────────────────────────────────────
// 7. Biological Daily Scheduler + Missed-Window Catch-Up + Backoff
// ───────────────────────────────────────────────────────────────────────────

test('Daily scheduler enforces opt-in, prevents same-day double runs, catches up missed windows, and backs off on consecutive failures', async t => {
  const stateDir = await makeTempDir(t);

  // 1. Disabled by default -> never fires
  assert.equal(shouldFireToday({
    settings: { enabled: false, dailyTime: '03:00' },
    recentRuns: [],
    now: new Date(2026, 11, 25, 10, 0),
  }), false);

  // 2. Before dailyTime -> does not fire
  assert.equal(shouldFireToday({
    settings: { enabled: true, dailyTime: '03:00' },
    recentRuns: [],
    now: new Date(2026, 11, 25, 2, 59),
  }), false);

  // 3. Missed-window catch-up: last run was yesterday, machine boots at 09:30 -> fires!
  const yesterday = new Date(2026, 11, 24, 3, 5);
  const thisMorning = new Date(2026, 11, 25, 9, 30);
  assert.equal(shouldFireToday({
    settings: { enabled: true, dailyTime: '03:00' },
    recentRuns: [{ status: 'completed', startedAt: yesterday.toISOString(), localDate: localDateKey(yesterday) }],
    now: thisMorning,
  }), true);

  // 4. Live service catches up via start() boot timer, runs once, then refuses same-day double run (even after restart!)
  let clock = new Date(2026, 11, 25, 9, 30);
  let listCalls = 0;
  const adapter = {
    async listMemories() {
      listCalls += 1;
      return [];
    },
    async archiveMemories() { return []; },
  };

  const svc = new MemorySleepService({
    adapter,
    stateDir,
    settings: { enabled: true, dailyTime: '03:00', llmEnabled: false },
    now: () => clock,
  });
  let completedEvents = 0;
  let resolveDone;
  const donePromise = new Promise(resolve => { resolveDone = resolve; });
  const svcWithBoot = new MemorySleepService({
    adapter,
    stateDir,
    settings: { enabled: true, dailyTime: '03:00', llmEnabled: false },
    now: () => clock,
    onProgress: evt => {
      if (evt.type === 'memory-sleep-completed') {
        completedEvents += 1;
        resolveDone();
      }
    },
  });
  t.after(() => svcWithBoot.stop());

  assert.equal(svcWithBoot.shouldFireToday(clock), true);
  svcWithBoot.start({ bootDelayMs: 10, pollIntervalMs: 60_000 });
  await donePromise;
  svcWithBoot.stop();

  assert.equal(completedEvents, 1);
  assert.equal(listCalls, 1);
  assert.equal(svcWithBoot.shouldFireToday(clock), false);

  // Later the same day (23:55) — still NO double run even on a freshly constructed service reading runs.jsonl
  clock = new Date(2026, 11, 25, 23, 55);
  assert.equal(svc.shouldFireToday(clock), false);
  assert.equal(await svc.scheduleTick(clock), null);
  assert.equal(listCalls, 1);

  // Next morning at 03:00 -> fires again!
  clock = new Date(2026, 11, 26, 3, 0);
  assert.equal(svc.shouldFireToday(clock), true);
  const nextDayRun = await svc.scheduleTick(clock);
  assert.equal(nextDayRun.status, 'completed');
  assert.equal(nextDayRun.trigger, 'scheduled');
  assert.equal(listCalls, 2);

  // 5. Backoff after 3 consecutive failures today, resets tomorrow
  const day = new Date(2026, 11, 27, 4, 0);
  const todayKey = localDateKey(day);
  const threeFailsChronological = [
    { status: 'failed', startedAt: new Date(2026, 11, 27, 3, 0).toISOString(), localDate: todayKey },
    { status: 'failed', startedAt: new Date(2026, 11, 27, 3, 1).toISOString(), localDate: todayKey },
    { status: 'failed', startedAt: new Date(2026, 11, 27, 3, 2).toISOString(), localDate: todayKey },
  ];
  assert.equal(shouldBackOff(threeFailsChronological, todayKey, 3), true);
  assert.equal(shouldFireToday({
    settings: { enabled: true, dailyTime: '03:00' },
    recentRuns: threeFailsChronological,
    now: day,
  }), false);

  // Next day resets backoff
  const nextMorning = new Date(2026, 11, 28, 3, 0);
  assert.equal(shouldBackOff(threeFailsChronological, localDateKey(nextMorning), 3), false);
  assert.equal(shouldFireToday({
    settings: { enabled: true, dailyTime: '03:00' },
    recentRuns: threeFailsChronological,
    now: nextMorning,
  }), true);
});

// ───────────────────────────────────────────────────────────────────────────
// 8. Hindsight HTTP v1 Adapter + End-to-End Integration
// ───────────────────────────────────────────────────────────────────────────

test('HindsightMemory additive read/delete/archive/consolidate helpers handle pagination, remote DELETE, and tombstone fallback cleanly', async t => {
  const banksPath = '/v1/default/banks';
  const stateDir = await makeTempDir(t);
  let supportsMemoryDelete = false;
  let supportsDocDelete = true;
  let failNextRetain = false;
  const requests = [];
  const retainedDocs = [];
  const deletedDocs = [];
  const remoteMemories = [
    { id: 'h1', text: 'Gateway runs on port 3100', tags: ['darwin', 'project:alpha'], metadata: { durability: 'permanent', importance: '5' }, occurred_start: '2026-12-20T00:00:00Z' },
    { id: 'h2', text: 'Gateway   runs on port 3100\n', tags: ['darwin', 'project:alpha'], metadata: { durability: 'permanent', importance: '1' }, occurred_start: '2026-12-19T00:00:00Z' },
    { id: 'h3', text: 'Temporary cache note', tags: ['darwin', 'project:alpha'], metadata: { durability: 'temporary', expiresAt: '2026-12-01T00:00:00Z' }, occurred_start: '2026-11-01T00:00:00Z' },
    { id: 'h4', text: 'User GitHub handle is octocat on project alpha', tags: ['darwin', 'project:alpha'], metadata: { durability: 'permanent', importance: '2' }, occurred_start: '2026-12-21T00:00:00Z' },
    { id: 'h5', text: 'User GitHub handle is octocat on project alpha repo', tags: ['darwin', 'project:alpha'], metadata: { durability: 'permanent', importance: '1' }, occurred_start: '2026-12-22T00:00:00Z' },
  ];

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    requests.push({ method: req.method, url: req.url, body });
    const reply = (payload, status = 200) => {
      if (status === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && parsedUrl.pathname === `${banksPath}/shared/memories/list`) {
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 30);
      const offset = Number(parsedUrl.searchParams.get('offset') ?? 0);
      return reply({ items: remoteMemories.slice(offset, offset + limit), total: remoteMemories.length });
    }
    if (req.method === 'GET' && parsedUrl.pathname === `${banksPath}/no-offset/memories/list`) {
      // Simulates a server that ignores offset and always returns the same page
      return reply({ items: remoteMemories.slice(0, 2), total: 10 });
    }
    if (req.method === 'POST' && parsedUrl.pathname === `${banksPath}/shared/memories`) {
      if (failNextRetain) {
        failNextRetain = false;
        return reply({ detail: 'retain failed' }, 503);
      }
      retainedDocs.push(body);
      return reply({ success: true });
    }
    if (req.method === 'DELETE' && parsedUrl.pathname.startsWith(`${banksPath}/shared/documents/`)) {
      const docId = decodeURIComponent(parsedUrl.pathname.split('/').at(-1));
      if (!supportsDocDelete) return reply({ detail: 'method not allowed' }, 405);
      if (docId === 'missing-doc') return reply({ detail: 'not found' }, 404);
      if (docId === 'server-err') return reply({ detail: 'boom' }, 503);
      deletedDocs.push(docId);
      return reply(null, 204);
    }
    if (req.method === 'DELETE' && parsedUrl.pathname.startsWith(`${banksPath}/shared/memories/`)) {
      if (!supportsMemoryDelete) return reply({ detail: 'not found' }, 404);
      const memId = decodeURIComponent(parsedUrl.pathname.split('/').at(-1));
      if (memId === 'err-503') return reply({ detail: 'down' }, 503);
      return reply({ deleted: true });
    }
    return reply({ detail: 'not found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const hindsight = new HindsightMemory({
    config: {
      projects: { alpha: '/projects/alpha' },
      memory: { hindsight: { enabled: true, apiUrl: `http://127.0.0.1:${server.address().port}`, bankId: 'shared' } },
    },
    env: {},
  });

  // 1. Bounded pagination
  const pageAll = await hindsight.listAllMemories('shared', { limit: 2, maxItems: 10 });
  assert.equal(pageAll.items.length, 5);
  assert.equal(pageAll.truncated, false);
  const pageCap = await hindsight.listAllMemories('shared', { limit: 2, maxItems: 3 });
  assert.equal(pageCap.items.length, 3);
  assert.equal(pageCap.truncated, true);
  // Anti-infinite-loop when server ignores offset
  const noOffset = await hindsight.listAllMemories('no-offset', { limit: 2, maxItems: 10 });
  assert.equal(noOffset.items.length, 2);

  // 2. deleteDocument explicit status handling
  assert.deepEqual(await hindsight.deleteDocument('shared', 'doc-1'), {
    ok: true, deleted: true, supported: true, bankId: 'shared', documentId: 'doc-1', response: null,
  });
  assert.equal((await hindsight.deleteDocument('shared', 'missing-doc')).notFound, true);
  await assert.rejects(() => hindsight.deleteDocument('shared', 'server-err'), { code: 'hindsight_http' });
  supportsDocDelete = false;
  assert.equal((await hindsight.deleteDocument('shared', 'doc-2')).supported, false);

  // 3. archiveMemory graceful fallback to tombstone when DELETE /memories/:id returns 404
  const tomb = await hindsight.archiveMemory('shared', 'h2', { reason: 'exact_dup', mergedInto: 'h1' });
  assert.equal(tomb.ok, true);
  assert.equal(tomb.mode, 'tombstone');
  assert.equal(tomb.remoteDeleted, false);
  assert.equal(tomb.supported, false);

  // When server supports DELETE /memories/:id -> remote_delete, and 503 throws honestly
  supportsMemoryDelete = true;
  const remoteDel = await hindsight.archiveMemory('shared', 'h2', { reason: 'exact_dup', mergedInto: 'h1' });
  assert.equal(remoteDel.mode, 'remote_delete');
  assert.equal(remoteDel.remoteDeleted, true);
  await assert.rejects(() => hindsight.archiveMemory('shared', 'err-503'), { code: 'hindsight_http' });

  // 4. consolidateMemories aborts before archiving if retain fails
  failNextRetain = true;
  const reqCountBefore = requests.length;
  await assert.rejects(() => hindsight.consolidateMemories('shared', {
    synthesized: [{ placeholderId: 'p-1', content: 'Combined' }],
    archive: [{ id: 'h4', reason: 'llm_merge', mergedInto: 'p-1' }],
  }), { code: 'hindsight_http' });
  // Only the failed POST /memories was sent — ZERO DELETE calls!
  assert.equal(requests.slice(reqCountBefore).filter(r => r.method === 'DELETE').length, 0);

  // 5. End-to-end MemorySleepService <-> HindsightMemory with tombstone fallback (no remote DELETE)
  supportsMemoryDelete = false;
  const nowMs = Date.parse('2026-12-25T12:00:00Z');
  const svc = new MemorySleepService({
    hindsight,
    bankId: 'shared',
    projectId: 'alpha',
    stateDir,
    settings: { enabled: true, llmEnabled: true, similarityMergeThreshold: 0.95, llmMergeLow: 0.75 },
    now: () => nowMs,
    synthesizeBatch: async (batch) => ({
      text: JSON.stringify({
        decisions: [{ action: 'merge', sourceIds: batch.map(m => m.id), content: 'User GitHub handle is octocat (project alpha repo)', durability: 'permanent' }],
      }),
      usage: { inputTokens: 60, outputTokens: 25 },
    }),
  });

  const run1 = await svc.runSleepCycle('manual');
  assert.equal(run1.status, 'completed');
  assert.equal(run1.examined, 5);
  assert.deepEqual(run1.layerCounts, { exact: 1, expired: 1, similarity: 0, llm: 2 });
  assert.equal(run1.synthesizedCount, 1);
  assert.equal(run1.archivedCount, 4);
  assert.equal(retainedDocs.length, 1);
  assert.ok(retainedDocs[0].document_tags.includes('sleep-merged'));
  assert.ok(retainedDocs[0].document_tags.includes('project:alpha'));

  // Subsequent run skips locally tombstoned IDs (only h1 remains un-tombstoned -> 0 archives, 0 LLM calls)
  const run2 = await svc.runSleepCycle('manual');
  assert.equal(run2.status, 'completed');
  assert.equal(run2.examined, 1);
  assert.equal(run2.archivedCount, 0);
  assert.equal(run2.inputTokens, 0);
});
