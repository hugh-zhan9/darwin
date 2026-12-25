import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { safeError } from '../../src/diagnostics.mjs';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CONSECUTIVE_FAIL_BACKOFF = 3;
const MAX_CLUSTER_SIZE = 50;
const PAIRWISE_YIELD_EVERY = 64;
const SLEEP_MERGED_TAG = 'sleep-merged';

export const DEFAULT_SLEEP_SETTINGS = Object.freeze({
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

export const LAYER3_MERGE_SYSTEM_PROMPT = `You are a memory consolidation assistant working on a cluster of related memories. Compress redundant or fragmented memories WITHOUT losing any distinct information.

You may choose three actions per subset of memories:
- "keep": keep memories untouched.
- "merge": synthesize 2+ related memories ("sourceIds") into ONE concise memory ("content", "durability": "permanent" | "temporary") containing EVERY distinct fact from those sources.
- "drop": archive strictly redundant memory IDs ("sourceIds") whose information is already fully contained in another kept memory ("mergedInto").

Hard constraints:
- ZERO information loss. Every distinct fact MUST survive either in a kept memory or in a merged memory.
- NEVER empty the cluster: at least one original or merged memory MUST remain.
- EVERY id in "sourceIds" and "mergedInto" MUST appear verbatim in the input cluster. Never invent IDs.
- Preserve the original language of the memories (e.g. Chinese stays Chinese). Keep identifiers, code, file paths, and names verbatim.
- Do not merge unrelated subjects. When in doubt, respond with {"decisions":[{"action":"keep"}]}.

Respond with ONLY a JSON object:
{
  "decisions": [
    { "action": "merge", "sourceIds": ["id1", "id2"], "content": "merged fact text", "durability": "permanent" },
    { "action": "drop", "sourceIds": ["id3"], "mergedInto": "id4" },
    { "action": "keep", "sourceIds": ["id4"] }
  ]
}`;

// ───────────────────────────────────────────────────────────────────────────
// Pure Date / Settings Helpers
// ───────────────────────────────────────────────────────────────────────────

export function localDateKey(date = new Date()) {
  const d = toDate(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseDailyTime(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function formatDailyTime(hour, minute) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function finiteNumber(value, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(max, Math.max(min, num));
  return integer ? Math.trunc(clamped) : clamped;
}

export function normalizeSleepSettings(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const parsedTime = parseDailyTime(raw.dailyTime) ?? parseDailyTime(DEFAULT_SLEEP_SETTINGS.dailyTime);
  const similarityMergeThreshold = finiteNumber(
    raw.similarityMergeThreshold,
    DEFAULT_SLEEP_SETTINGS.similarityMergeThreshold,
    { min: 0.05, max: 1 }
  );
  const rawLlmLow = finiteNumber(raw.llmMergeLow, DEFAULT_SLEEP_SETTINGS.llmMergeLow, { min: 0.05, max: 1 });
  const llmMergeLow = Math.min(rawLlmLow, similarityMergeThreshold);

  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SLEEP_SETTINGS.enabled,
    dailyTime: formatDailyTime(parsedTime.hour, parsedTime.minute),
    temporaryTtlDays: finiteNumber(raw.temporaryTtlDays, DEFAULT_SLEEP_SETTINGS.temporaryTtlDays, { min: 0.001, max: 3650 }),
    archiveRetentionDays: finiteNumber(raw.archiveRetentionDays, DEFAULT_SLEEP_SETTINGS.archiveRetentionDays, { min: 0.001, max: 3650 }),
    similarityMergeThreshold,
    llmMergeLow,
    llmEnabled: typeof raw.llmEnabled === 'boolean' ? raw.llmEnabled : DEFAULT_SLEEP_SETTINGS.llmEnabled,
    llmBatchSize: finiteNumber(raw.llmBatchSize, DEFAULT_SLEEP_SETTINGS.llmBatchSize, { min: 2, max: 100, integer: true }),
    dedupAcrossTags: typeof raw.dedupAcrossTags === 'boolean' ? raw.dedupAcrossTags : DEFAULT_SLEEP_SETTINGS.dedupAcrossTags,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Pure Memory Normalization, Ranking, & Layer 1 Helpers
// ───────────────────────────────────────────────────────────────────────────

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? new Date() : value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed);
  }
  return new Date();
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseNumericField(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function normalizeMemoryContent(text) {
  return String(text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function normalizeMemoryItem(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const meta = item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata) ? item.metadata : {};

  const rawDurability = item.durability ?? meta.durability ?? (item.context === 'temporary' ? 'temporary' : 'permanent');
  const durability = rawDurability === 'temporary' ? 'temporary' : 'permanent';

  const rawTags = Array.isArray(item.tags)
    ? item.tags
    : (Array.isArray(meta.tags) ? meta.tags : []);
  const tags = [...new Set(rawTags.filter(t => typeof t === 'string').map(t => t.trim()).filter(Boolean))];
  if (!tags.length && typeof item.projectId === 'string' && item.projectId.trim()) {
    tags.push(`project:${item.projectId.trim()}`);
  }

  const importance = Math.max(0, parseNumericField(item.importance ?? meta.importance, 0));
  const accessCount = Math.max(0, parseNumericField(item.accessCount ?? meta.accessCount ?? item.access_count, 0));
  const createdAt = item.createdAt ?? item.created_at ?? item.occurred_start ?? item.date ?? meta.createdAt ?? null;
  const updatedAt = item.updatedAt ?? item.updated_at ?? item.mentioned_at ?? createdAt ?? null;
  const expiresAt = item.expiresAt ?? item.expires_at ?? meta.expiresAt ?? meta.expires_at ?? null;

  let embedding = null;
  if ((item.embedding instanceof Float32Array || item.embedding instanceof Float64Array) && item.embedding.length > 0) {
    embedding = item.embedding;
  } else if (Array.isArray(item.embedding) && item.embedding.length > 0 && item.embedding.every(v => typeof v === 'number' && Number.isFinite(v))) {
    embedding = item.embedding;
  }

  return {
    id: String(item.id ?? '').trim(),
    content: String(item.content ?? item.text ?? ''),
    tags,
    durability,
    importance,
    accessCount,
    createdAt,
    updatedAt,
    expiresAt,
    embedding,
    documentId: item.documentId ?? item.document_id ?? null,
    type: item.type ?? null,
    context: item.context ?? null,
    metadata: meta,
  };
}

export function tagScopeKey(memory, dedupAcrossTags = false) {
  if (dedupAcrossTags) return '*';
  const m = normalizeMemoryItem(memory);
  const scopeTags = m.tags.filter(t => t !== SLEEP_MERGED_TAG).sort();
  return scopeTags.join('\0');
}

export function survivorRank(memory) {
  const m = normalizeMemoryItem(memory);
  const permanentBonus = m.durability === 'permanent' ? 1_000_000_000 : 0;
  const importanceScore = Math.max(0, Math.min(m.importance, 100)) * 1_000_000;
  const accessScore = Math.max(0, Math.min(m.accessCount, 10_000)) * 10;
  const recencyMs = parseTimestampMs(m.updatedAt) ?? parseTimestampMs(m.createdAt) ?? 0;
  const recencyScore = Math.max(0, Math.min(recencyMs / 1e12, 9.999999));
  return permanentBonus + importanceScore + accessScore + recencyScore;
}

/**
 * Exact comparator ordering highest-ranked survivor FIRST:
 * durability (permanent > temporary) > importance > accessCount > recency > id.
 */
export function compareSurvivors(a, b) {
  const ma = normalizeMemoryItem(a);
  const mb = normalizeMemoryItem(b);
  const durDiff = (mb.durability === 'permanent' ? 1 : 0) - (ma.durability === 'permanent' ? 1 : 0);
  if (durDiff !== 0) return durDiff;
  if (mb.importance !== ma.importance) return mb.importance - ma.importance;
  if (mb.accessCount !== ma.accessCount) return mb.accessCount - ma.accessCount;
  const recA = parseTimestampMs(ma.updatedAt) ?? parseTimestampMs(ma.createdAt) ?? 0;
  const recB = parseTimestampMs(mb.updatedAt) ?? parseTimestampMs(mb.createdAt) ?? 0;
  if (recB !== recA) return recB - recA;
  return ma.id.localeCompare(mb.id);
}

export function pickRepresentative(cluster) {
  if (!Array.isArray(cluster) || cluster.length === 0) return null;
  return [...cluster].sort(compareSurvivors)[0];
}

export function isTemporaryMemoryExpired(memory, ttlDays, nowMs = Date.now()) {
  const m = normalizeMemoryItem(memory);
  if (m.durability !== 'temporary') return false;

  const expiresMs = parseTimestampMs(m.expiresAt);
  if (expiresMs !== null) {
    return expiresMs <= nowMs;
  }

  const refMs = parseTimestampMs(m.updatedAt) ?? parseTimestampMs(m.createdAt);
  if (refMs === null) return false;
  return (nowMs - refMs) >= ttlDays * MS_PER_DAY;
}

// ───────────────────────────────────────────────────────────────────────────
// Layer 2: Cosine Similarity (Vectors + Deterministic Token/Bigram Fallback)
// ───────────────────────────────────────────────────────────────────────────

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na === 0 || nb === 0) return 0;
  return Math.max(-1, Math.min(1, dot / Math.sqrt(na * nb)));
}

const CJK_RUN_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
const TOKEN_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}]+/gu;

export function buildTextVector(text) {
  const normalized = normalizeMemoryContent(text).toLowerCase();
  const tf = new Map();
  if (!normalized) return { tf, norm: 0 };

  const add = (feature, weight = 1) => {
    tf.set(feature, (tf.get(feature) ?? 0) + weight);
  };

  const runs = normalized.match(TOKEN_RUN_RE) ?? [];
  const wordTokens = [];
  for (const run of runs) {
    if (CJK_RUN_RE.test(run)) {
      const chars = Array.from(run);
      for (let i = 0; i < chars.length; i++) {
        add(`c:${chars[i]}`, 1);
        if (i + 1 < chars.length) {
          add(`cb:${chars[i]}${chars[i + 1]}`, 1);
        }
      }
    } else {
      wordTokens.push(run);
      add(`w:${run}`, 1);
    }
  }
  for (let i = 0; i + 1 < wordTokens.length; i++) {
    add(`wb:${wordTokens[i]}_${wordTokens[i + 1]}`, 1);
  }

  let normSq = 0;
  for (const val of tf.values()) normSq += val * val;
  return { tf, norm: Math.sqrt(normSq) };
}

function sparseCosine(va, vb) {
  if (!va || !vb || va.norm === 0 || vb.norm === 0) return 0;
  const [small, large] = va.tf.size <= vb.tf.size ? [va.tf, vb.tf] : [vb.tf, va.tf];
  let dot = 0;
  for (const [key, weight] of small) {
    const other = large.get(key);
    if (other !== undefined) dot += weight * other;
  }
  if (dot === 0) return 0;
  return Math.max(0, Math.min(1, dot / (va.norm * vb.norm)));
}

export function textSimilarity(a, b) {
  const va = typeof a === 'string' ? buildTextVector(a) : a;
  const vb = typeof b === 'string' ? buildTextVector(b) : b;
  return sparseCosine(va, vb);
}

export function memorySimilarity(a, b, textVecCache = null) {
  const ma = normalizeMemoryItem(a);
  const mb = normalizeMemoryItem(b);
  if (ma.embedding && mb.embedding) {
    return cosineSimilarity(ma.embedding, mb.embedding);
  }
  const getVec = item => {
    if (!textVecCache) return buildTextVector(item.content);
    let vec = textVecCache.get(item.id);
    if (!vec) {
      vec = buildTextVector(item.content);
      textVecCache.set(item.id, vec);
    }
    return vec;
  };
  return sparseCosine(getVec(ma), getVec(mb));
}

export function nearDuplicates(cluster, isDup) {
  const ranked = [...cluster].sort(compareSurvivors);
  const gone = new Set();
  const merges = [];
  for (let i = 0; i < ranked.length; i++) {
    const keep = ranked[i];
    if (gone.has(keep.id)) continue;
    const losers = [];
    for (let j = i + 1; j < ranked.length; j++) {
      const candidate = ranked[j];
      if (!gone.has(candidate.id) && isDup(keep.id, candidate.id)) {
        losers.push(candidate);
      }
    }
    if (!losers.length) continue;
    for (const loser of losers) gone.add(loser.id);
    merges.push({ keep, losers });
  }
  return { merges, rest: cluster.filter(m => !gone.has(m.id)) };
}

export function splitCluster(pairs, limit) {
  const sorted = [...pairs].sort((x, y) => y.sim - x.sim);
  const parent = new Map();
  const size = new Map();
  const find = x => {
    if (!parent.has(x)) {
      parent.set(x, x);
      size.set(x, 1);
    }
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };

  const joined = new Set();
  let bound = 0;
  for (const pair of sorted) {
    const ra = find(pair.a);
    const rb = find(pair.b);
    if (ra !== rb) {
      const total = size.get(ra) + size.get(rb);
      if (total > limit) break;
      parent.set(ra, rb);
      size.set(rb, total);
    }
    bound = pair.sim;
    joined.add(pair.a).add(pair.b);
  }

  const groups = new Map();
  for (const id of joined) {
    const root = find(id);
    const list = groups.get(root);
    if (list) list.push(id);
    else groups.set(root, [id]);
  }
  return { groups: [...groups.values()], bound };
}

// ───────────────────────────────────────────────────────────────────────────
// Layer 3: Prompting, Strict Response Parsing, & Tool-Model Adapter
// ───────────────────────────────────────────────────────────────────────────

export function buildLayer3Prompt(cluster) {
  const lines = cluster.map(item => {
    const m = normalizeMemoryItem(item);
    const metaParts = [`durability=${m.durability}`];
    if (m.updatedAt) metaParts.push(`updatedAt=${m.updatedAt}`);
    if (m.tags.length) metaParts.push(`tags=${JSON.stringify(m.tags)}`);
    return `- id: ${JSON.stringify(m.id)}, content: ${JSON.stringify(m.content)} (${metaParts.join(', ')})`;
  });
  return `Cluster of related memories:\n${lines.join('\n')}`;
}

export function buildSynthesisMetadata(cluster, representative, durability = 'permanent') {
  const rep = normalizeMemoryItem(representative ?? cluster[0]);
  const tagSet = new Set([SLEEP_MERGED_TAG]);
  let maxAccess = 0;
  let maxImportance = rep.importance;
  for (const raw of cluster) {
    const m = normalizeMemoryItem(raw);
    for (const t of m.tags) tagSet.add(t);
    if (m.accessCount > maxAccess) maxAccess = m.accessCount;
    if (m.importance > maxImportance) maxImportance = m.importance;
  }
  return {
    durability: durability === 'temporary' ? 'temporary' : 'permanent',
    tags: [...tagSet],
    importance: maxImportance,
    accessCount: maxAccess,
    sleepMerged: true,
    sourceIds: cluster.map(m => normalizeMemoryItem(m).id),
  };
}

function extractJsonObjects(text) {
  const results = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

function invalidResponse(reason, unavailable = true) {
  return {
    valid: false,
    unavailable,
    reason,
    merges: [],
    drops: [],
    keepIds: [],
    deleteIds: [],
    synthesize: [],
  };
}

function validateIdList(ids, validIds, { minLength = 1, requireUnique = true } = {}) {
  if (!Array.isArray(ids) || ids.length < minLength) return null;
  const seen = new Set();
  const clean = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !validIds.has(id)) return null;
    if (requireUnique && seen.has(id)) return null;
    seen.add(id);
    clean.push(id);
  }
  return clean;
}

function parseDurabilityStrict(value) {
  if (value === undefined || value === null) return 'permanent';
  if (value === 'permanent' || value === 'temporary') return value;
  return null;
}

function validateStructuredPayload(obj, cluster, validIds) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return invalidResponse('Response payload is not a JSON object.');
  }

  // Shape A: { decisions: [...] } or single { action: 'keep' | 'merge' | 'drop', ... }
  if (Array.isArray(obj.decisions) || typeof obj.action === 'string') {
    const rawDecisions = Array.isArray(obj.decisions) ? obj.decisions : [obj];
    const claimedIds = new Set();
    const removedIds = new Set();
    const keepIds = [];
    const merges = [];
    const drops = [];

    for (const decision of rawDecisions) {
      if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
        return invalidResponse('Malformed decision entry in Layer 3 response.');
      }
      const action = decision.action;
      if (action === 'keep') {
        if (decision.sourceIds !== undefined) {
          const ids = validateIdList(decision.sourceIds, validIds, { minLength: 0 });
          if (!ids) return invalidResponse('Invalid sourceIds in keep decision.');
          for (const id of ids) {
            if (claimedIds.has(id)) return invalidResponse(`Conflicting decision for sourceId "${id}".`);
            claimedIds.add(id);
            keepIds.push(id);
          }
        }
        continue;
      }

      if (action === 'merge') {
        const content = typeof decision.content === 'string' ? decision.content.trim() : '';
        if (!content) return invalidResponse('Merge decision missing non-empty content.');
        const durability = parseDurabilityStrict(decision.durability);
        if (!durability) return invalidResponse('Merge decision has invalid durability.');
        const sourceIds = validateIdList(decision.sourceIds, validIds, { minLength: 2 });
        if (!sourceIds) return invalidResponse('Merge decision has invalid or insufficient sourceIds.');
        for (const id of sourceIds) {
          if (claimedIds.has(id)) return invalidResponse(`Conflicting decision for sourceId "${id}".`);
        }
        for (const id of sourceIds) {
          claimedIds.add(id);
          removedIds.add(id);
        }
        merges.push({ content, durability, sourceIds, archiveIds: [...sourceIds] });
        continue;
      }

      if (action === 'drop') {
        const rawIds = decision.sourceIds ?? decision.dropIds ?? (typeof decision.id === 'string' ? [decision.id] : null);
        const sourceIds = validateIdList(rawIds, validIds, { minLength: 1 });
        if (!sourceIds) return invalidResponse('Drop decision has invalid sourceIds.');
        if (decision.keepIds !== undefined) {
          const explicitKeeps = validateIdList(decision.keepIds, validIds, { minLength: 0 });
          if (!explicitKeeps) return invalidResponse('Drop decision has invalid keepIds.');
          for (const kid of explicitKeeps) {
            if (sourceIds.includes(kid) || claimedIds.has(kid)) {
              return invalidResponse(`Conflicting keep/drop for sourceId "${kid}".`);
            }
            claimedIds.add(kid);
            keepIds.push(kid);
          }
        }
        for (const id of sourceIds) {
          if (claimedIds.has(id)) return invalidResponse(`Conflicting decision for sourceId "${id}".`);
        }
        let mergedInto = null;
        if (decision.mergedInto !== undefined && decision.mergedInto !== null) {
          if (typeof decision.mergedInto !== 'string' || !validIds.has(decision.mergedInto) || sourceIds.includes(decision.mergedInto)) {
            return invalidResponse('Drop decision has invalid mergedInto target.');
          }
          mergedInto = decision.mergedInto;
        }
        for (const id of sourceIds) {
          claimedIds.add(id);
          removedIds.add(id);
        }
        drops.push({ sourceIds, mergedInto });
        continue;
      }

      return invalidResponse(`Unknown Layer 3 action: ${String(action)}.`);
    }

    // Ensure no drop points mergedInto at a removed ID.
    for (const drop of drops) {
      if (drop.mergedInto && removedIds.has(drop.mergedInto)) {
        return invalidResponse(`Drop mergedInto "${drop.mergedInto}" was also removed.`);
      }
    }

    // Hard no-vanish invariant: cluster must not become empty.
    const remaining = cluster.filter(m => !removedIds.has(m.id));
    if (remaining.length === 0 && merges.length === 0) {
      return invalidResponse('Layer 3 response would delete entire cluster without synthesis.');
    }

    const defaultSurvivorId = remaining.length > 0 ? pickRepresentative(remaining).id : null;
    const resolvedDrops = drops.map(d => ({
      sourceIds: d.sourceIds,
      mergedInto: d.mergedInto ?? defaultSurvivorId,
    }));

    return {
      valid: true,
      unavailable: false,
      reason: null,
      merges,
      drops: resolvedDrops,
      keepIds,
      deleteIds: [...removedIds],
      synthesize: merges.map(m => ({ content: m.content, durability: m.durability, sourceIds: m.sourceIds })),
    };
  }

  // Shape B: Alma-compatible { delete: [...], synthesize: [...] }
  if (Array.isArray(obj.delete) || Array.isArray(obj.synthesize)) {
    const rawDelete = obj.delete === undefined ? [] : obj.delete;
    const rawSynth = obj.synthesize === undefined ? [] : obj.synthesize;
    if (!Array.isArray(rawDelete) || !Array.isArray(rawSynth)) {
      return invalidResponse('Malformed delete/synthesize fields.');
    }
    const deleteIds = validateIdList(rawDelete, validIds, { minLength: 0 });
    if (!deleteIds) return invalidResponse('delete contains invalid or unknown sourceIds.');

    const deleteSet = new Set(deleteIds);
    const merges = [];
    for (const entry of rawSynth) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return invalidResponse('Malformed synthesize entry.');
      }
      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!content) return invalidResponse('Synthesize entry missing non-empty content.');
      const durability = parseDurabilityStrict(entry.durability);
      if (!durability) return invalidResponse('Synthesize entry has invalid durability.');
      let sourceIds;
      if (entry.sourceIds !== undefined) {
        sourceIds = validateIdList(entry.sourceIds, validIds, { minLength: 1 });
        if (!sourceIds) return invalidResponse('Synthesize entry has invalid sourceIds.');
      } else {
        sourceIds = deleteIds.length > 0 ? [...deleteIds] : cluster.map(m => m.id);
      }
      merges.push({
        content,
        durability,
        sourceIds,
        archiveIds: sourceIds.filter(id => deleteSet.has(id)),
      });
    }

    const remaining = cluster.filter(m => !deleteSet.has(m.id));
    if (remaining.length === 0 && merges.length === 0) {
      return invalidResponse('Layer 3 response would delete entire cluster without synthesis.');
    }

    const mergedArchiveSet = new Set(merges.flatMap(m => m.archiveIds));
    const pureDropIds = deleteIds.filter(id => !mergedArchiveSet.has(id));
    const defaultSurvivorId = remaining.length > 0 ? pickRepresentative(remaining).id : null;
    const drops = pureDropIds.length > 0 ? [{ sourceIds: pureDropIds, mergedInto: defaultSurvivorId }] : [];

    return {
      valid: true,
      unavailable: false,
      reason: null,
      merges,
      drops,
      keepIds: remaining.map(m => m.id),
      deleteIds,
      synthesize: merges.map(m => ({ content: m.content, durability: m.durability, sourceIds: m.sourceIds })),
    };
  }

  return invalidResponse('Layer 3 JSON lacks recognized decisions/action/delete fields.');
}

export function parseSynthesisResponse(raw, cluster) {
  const normalizedCluster = (Array.isArray(cluster) ? cluster : []).map(normalizeMemoryItem).filter(m => m.id);
  const validIds = new Set(normalizedCluster.map(m => m.id));
  if (validIds.size === 0) return invalidResponse('Empty cluster.');

  if (raw === null || raw === undefined) return invalidResponse('No Layer 3 response.');

  if (typeof raw === 'object') {
    if (raw.unavailable === true || raw.ok === false) {
      return invalidResponse(typeof raw.reason === 'string' && raw.reason ? raw.reason : 'Tool model unavailable.');
    }
    if (typeof raw.text === 'string') {
      return parseSynthesisResponse(raw.text, normalizedCluster);
    }
    return validateStructuredPayload(raw, normalizedCluster, validIds);
  }

  if (typeof raw !== 'string' || !raw.trim()) {
    return invalidResponse('Empty Layer 3 response text.');
  }

  const candidates = extractJsonObjects(raw);
  if (!candidates.length) {
    return invalidResponse('No JSON object found in Layer 3 response.');
  }
  let lastError = 'Unparseable JSON in Layer 3 response.';
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const validated = validateStructuredPayload(parsed, normalizedCluster, validIds);
    if (validated.valid) return validated;
    lastError = validated.reason ?? lastError;
  }
  return invalidResponse(lastError);
}

function extractUsage(response) {
  const src = response && typeof response === 'object'
    ? (response.usage && typeof response.usage === 'object' ? response.usage : response)
    : null;
  if (!src) return { inputTokens: 0, outputTokens: 0 };
  const input = src.inputTokens ?? src.input_tokens ?? src.promptTokens ?? src.prompt_tokens ?? 0;
  const output = src.outputTokens ?? src.output_tokens ?? src.completionTokens ?? src.completion_tokens ?? 0;
  return {
    inputTokens: typeof input === 'number' && Number.isFinite(input) && input > 0 ? input : 0,
    outputTokens: typeof output === 'number' && Number.isFinite(output) && output > 0 ? output : 0,
  };
}

/**
 * Wraps a `runToolModelTask`-compatible function (such as from `src/darwin-tool-model.mjs`)
 * into an injectable `synthesizeBatch(cluster, { signal, systemPrompt, prompt })` adapter
 * without hard-coupling to the Darwin runtime.
 */
export function createToolModelSynthesizer({
  runToolModelTask,
  modelRegistry,
  toolModelSpec = null,
  trace = null,
  taskName = 'memory_sleep_merge',
} = {}) {
  if (typeof runToolModelTask !== 'function') {
    throw new TypeError('createToolModelSynthesizer requires a runToolModelTask function.');
  }
  return async function synthesizeBatch(cluster, { signal, systemPrompt = LAYER3_MERGE_SYSTEM_PROMPT, prompt } = {}) {
    const userPrompt = prompt ?? buildLayer3Prompt(cluster);
    const result = await runToolModelTask({
      modelRegistry,
      toolModelSpec,
      systemPrompt,
      prompt: userPrompt,
      signal,
      trace,
      taskName,
    });
    if (!result || result.unavailable === true || result.ok === false) {
      return {
        unavailable: true,
        text: '',
        reason: result?.reason || 'Tool model unavailable.',
        usage: extractUsage(result),
      };
    }
    return {
      unavailable: false,
      text: typeof result.text === 'string' ? result.text : '',
      model: result.model ?? null,
      usage: extractUsage(result),
    };
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Scheduler Helpers (Daily Slot + Missed-Window Catch-Up + Failure Backoff)
// ───────────────────────────────────────────────────────────────────────────

export function shouldBackOff(recentRuns = [], today, threshold = CONSECUTIVE_FAIL_BACKOFF) {
  if (!Array.isArray(recentRuns) || recentRuns.length === 0) return false;
  const ordered = [...recentRuns].sort((a, b) => (parseTimestampMs(b?.startedAt) ?? 0) - (parseTimestampMs(a?.startedAt) ?? 0));
  let consecutiveFailedToday = 0;
  for (const run of ordered) {
    if (run?.status !== 'failed') break;
    const runDate = typeof run.localDate === 'string' && run.localDate ? run.localDate : localDateKey(toDate(run.startedAt));
    if (runDate !== today) break;
    consecutiveFailedToday += 1;
    if (consecutiveFailedToday >= threshold) return true;
  }
  return false;
}

export function shouldFireToday({
  settings,
  recentRuns = [],
  now = new Date(),
  backoffThreshold = CONSECUTIVE_FAIL_BACKOFF,
} = {}) {
  const normalized = normalizeSleepSettings(settings);
  if (!normalized.enabled) return false;

  const parsedTime = parseDailyTime(normalized.dailyTime);
  if (!parsedTime) return false;

  const nowDate = toDate(now);
  const dailyMinutes = parsedTime.hour * 60 + parsedTime.minute;
  const nowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (nowMinutes < dailyMinutes) return false;

  const today = localDateKey(nowDate);
  const completedToday = (Array.isArray(recentRuns) ? recentRuns : []).some(run => {
    if (run?.status !== 'completed') return false;
    const runDate = typeof run.localDate === 'string' && run.localDate ? run.localDate : localDateKey(toDate(run.startedAt));
    return runDate === today;
  });
  if (completedToday) return false;

  if (shouldBackOff(recentRuns, today, backoffThreshold)) return false;
  return true;
}

function computeNextRunDate(settings, recentRuns, nowDate) {
  const normalized = normalizeSleepSettings(settings);
  const parsedTime = parseDailyTime(normalized.dailyTime) ?? { hour: 3, minute: 0 };
  const today = localDateKey(nowDate);
  const dailyMinutes = parsedTime.hour * 60 + parsedTime.minute;
  const nowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();

  const alreadyCompletedToday = (Array.isArray(recentRuns) ? recentRuns : []).some(run => {
    if (run?.status !== 'completed') return false;
    const runDate = typeof run.localDate === 'string' && run.localDate ? run.localDate : localDateKey(toDate(run.startedAt));
    return runDate === today;
  });

  if (!alreadyCompletedToday && nowMinutes < dailyMinutes) return today;
  const tomorrow = new Date(nowDate.getTime());
  tomorrow.setDate(tomorrow.getDate() + 1);
  return localDateKey(tomorrow);
}

// ───────────────────────────────────────────────────────────────────────────
// Symlink-Safe, 0700/0600 JSONL Audit & Tombstone Storage
// ───────────────────────────────────────────────────────────────────────────

function ensureSecureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const info = lstatSync(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Invalid memory-sleep directory: ${dirPath}`);
  }
  chmodSync(dirPath, 0o700);
}

function rejectIfSymlink(filePath) {
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Refusing non-regular file: ${filePath}`);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
}

function appendJsonlSecure(filePath, record) {
  ensureSecureDir(dirname(filePath));
  rejectIfSymlink(filePath);
  const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    fchmodSync(fd, 0o600);
    writeSync(fd, `${JSON.stringify(record)}\n`, undefined, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function rewriteJsonlSecure(filePath, records) {
  ensureSecureDir(dirname(filePath));
  rejectIfSymlink(filePath);
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const payload = records.map(r => `${JSON.stringify(r)}\n`).join('');
  let fd;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    if (payload) writeSync(fd, payload, undefined, 'utf8');
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
}

function readJsonlSecure(filePath) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    const content = readFileSync(fd, 'utf8');
    const rows = [];
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed));
      } catch {
        // Ignore truncated/corrupt line rather than crashing startup history reads.
      }
    }
    return rows;
  } finally {
    closeSync(fd);
  }
}

function makeAbortError(message = 'Memory sleep cycle cancelled.') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
}

// ───────────────────────────────────────────────────────────────────────────
// MemorySleepService
// ───────────────────────────────────────────────────────────────────────────

export class MemorySleepService {
  #hindsight;
  #adapter;
  #bankId;
  #projectId;
  #stateDir;
  #settingsSource;
  #synthesizeBatch;
  #now;
  #log;
  #onProgress;
  #maxListItems;
  #deleteRemote;
  #sleeping = false;
  #currentRunId = null;
  #abortController = null;
  #scheduleTimer = null;
  #bootTimer = null;
  #memoryRuns = [];
  #memoryTombstones = [];

  constructor({
    hindsight = null,
    adapter = null,
    bankId = null,
    projectId = undefined,
    stateDir = null,
    settings = null,
    synthesizeBatch = null,
    runToolModelTask = null,
    modelRegistry = null,
    toolModelSpec = null,
    trace = null,
    now = () => new Date(),
    log = console.error,
    onProgress = null,
    maxListItems = 1000,
    deleteRemote = true,
  } = {}) {
    this.#hindsight = hindsight;
    this.#adapter = adapter;
    this.#bankId = bankId;
    this.#projectId = projectId;
    this.#stateDir = typeof stateDir === 'string' && stateDir.trim() ? stateDir.trim() : null;
    this.#settingsSource = settings;
    this.#synthesizeBatch = typeof synthesizeBatch === 'function'
      ? synthesizeBatch
      : (typeof runToolModelTask === 'function'
        ? createToolModelSynthesizer({ runToolModelTask, modelRegistry, toolModelSpec, trace })
        : null);
    this.#now = now;
    this.#log = log;
    this.#onProgress = onProgress;
    this.#maxListItems = maxListItems;
    this.#deleteRemote = deleteRemote;
  }

  #nowDate() {
    return toDate(this.#now());
  }

  #runsPath() {
    return this.#stateDir ? join(this.#stateDir, 'memory-sleep', 'runs.jsonl') : null;
  }

  #archivePath() {
    return this.#stateDir ? join(this.#stateDir, 'memory-sleep', 'archive.jsonl') : null;
  }

  #resolvedBankId() {
    if (this.#bankId) return this.#bankId;
    if (this.#hindsight) {
      return this.#projectId !== undefined
        ? this.#hindsight.bankForProject(this.#projectId).bankId
        : this.#hindsight.bankId;
    }
    return null;
  }

  #emit(type, data) {
    try {
      this.#onProgress?.({ type, data });
    } catch (error) {
      this.#log(`[MemorySleep] progress callback failed: ${safeError(error)}`);
    }
  }

  getSettings() {
    const raw = typeof this.#settingsSource === 'function' ? this.#settingsSource() : this.#settingsSource;
    return normalizeSleepSettings(raw);
  }

  setSettings(settings) {
    this.#settingsSource = settings;
    return this.getSettings();
  }

  getRecentRuns(limit = 20) {
    const runsPath = this.#runsPath();
    const all = runsPath ? readJsonlSecure(runsPath) : [...this.#memoryRuns];
    const sorted = all.sort((a, b) => (parseTimestampMs(b?.startedAt) ?? 0) - (parseTimestampMs(a?.startedAt) ?? 0));
    return sorted.slice(0, Math.max(0, limit));
  }

  #readTombstones(bankId) {
    const archivePath = this.#archivePath();
    const rows = archivePath ? readJsonlSecure(archivePath) : [...this.#memoryTombstones];
    const ids = new Set();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id) continue;
      if (bankId && row.bankId && row.bankId !== bankId) continue;
      ids.add(row.id);
    }
    return ids;
  }

  #recordRun(record) {
    this.#memoryRuns.push(record);
    const runsPath = this.#runsPath();
    if (runsPath) appendJsonlSecure(runsPath, record);
  }

  #recordTombstones(entries) {
    if (!entries.length) return;
    const archivePath = this.#archivePath();
    for (const entry of entries) {
      const sanitized = {
        id: entry.id,
        bankId: entry.bankId ?? null,
        reason: entry.reason ?? 'archived',
        mergedInto: entry.mergedInto ?? null,
        runId: entry.runId ?? null,
        archivedAt: entry.archivedAt ?? this.#nowDate().toISOString(),
        mode: entry.mode ?? 'tombstone',
        remoteDeleted: Boolean(entry.remoteDeleted),
      };
      this.#memoryTombstones.push(sanitized);
      if (archivePath) appendJsonlSecure(archivePath, sanitized);
    }
  }

  #purgeExpiredTombstones(retentionDays, nowMs) {
    const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
    const shouldKeep = row => {
      // Never purge active local fallback tombstones: the remote store still holds
      // those records, so dropping their tombstone would resurrect them on later cycles.
      if (row?.remoteDeleted === false || row?.mode === 'tombstone') return true;
      const ts = parseTimestampMs(row?.archivedAt);
      return ts === null || ts > cutoffMs;
    };

    const archivePath = this.#archivePath();
    if (archivePath) {
      const rows = readJsonlSecure(archivePath);
      if (!rows.length) return 0;
      const kept = rows.filter(shouldKeep);
      const purged = rows.length - kept.length;
      if (purged > 0) {
        rewriteJsonlSecure(archivePath, kept);
        this.#memoryTombstones = kept;
      }
      return purged;
    }

    const before = this.#memoryTombstones.length;
    this.#memoryTombstones = this.#memoryTombstones.filter(shouldKeep);
    return before - this.#memoryTombstones.length;
  }

  getStatus() {
    const settings = this.getSettings();
    const recent = this.getRecentRuns(10);
    return {
      sleeping: this.#sleeping,
      currentRunId: this.#currentRunId,
      lastRun: recent[0] ?? null,
      nextRunDate: computeNextRunDate(settings, recent, this.#nowDate()),
      enabled: settings.enabled,
      dailyTime: settings.dailyTime,
    };
  }

  shouldFireToday(now = this.#nowDate()) {
    return shouldFireToday({
      settings: this.getSettings(),
      recentRuns: this.getRecentRuns(20),
      now,
    });
  }

  start({ pollIntervalMs = 60_000, bootDelayMs = 5_000 } = {}) {
    if (this.#scheduleTimer || this.#bootTimer) return;
    this.#scheduleTimer = setInterval(() => {
      void this.scheduleTick();
    }, pollIntervalMs);
    this.#scheduleTimer.unref?.();

    this.#bootTimer = setTimeout(() => {
      this.#bootTimer = null;
      void this.scheduleTick();
    }, bootDelayMs);
    this.#bootTimer.unref?.();
  }

  stop() {
    if (this.#scheduleTimer) {
      clearInterval(this.#scheduleTimer);
      this.#scheduleTimer = null;
    }
    if (this.#bootTimer) {
      clearTimeout(this.#bootTimer);
      this.#bootTimer = null;
    }
  }

  async scheduleTick(now = this.#nowDate()) {
    if (this.#sleeping) return null;
    if (!this.shouldFireToday(now)) return null;
    try {
      return await this.runSleepCycle('scheduled');
    } catch (error) {
      this.#log(`[MemorySleep] scheduled run failed: ${safeError(error)}`);
      return null;
    }
  }

  cancelCurrent() {
    if (this.#abortController && !this.#abortController.signal.aborted) {
      this.#abortController.abort(makeAbortError());
    }
  }

  async #listActiveMemories(bankId, signal) {
    let rawItems;
    if (this.#adapter && typeof this.#adapter.listMemories === 'function') {
      const res = await this.#adapter.listMemories({ bankId, projectId: this.#projectId, signal });
      rawItems = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
    } else if (this.#hindsight) {
      const res = await this.#hindsight.listAllMemories(bankId, { maxItems: this.#maxListItems, signal });
      rawItems = Array.isArray(res?.items) ? res.items : [];
    } else {
      throw new Error('MemorySleepService requires either hindsight or adapter.listMemories.');
    }

    const tombstones = this.#readTombstones(bankId);
    const active = [];
    const seen = new Set();
    for (const raw of rawItems) {
      const normalized = normalizeMemoryItem(raw);
      if (!normalized.id || seen.has(normalized.id) || tombstones.has(normalized.id)) continue;
      seen.add(normalized.id);
      active.push(normalized);
    }
    return active;
  }

  async #planCycle({ bankId, settings, runId, signal, progress }) {
    const nowMs = this.#nowDate().getTime();
    const active = await this.#listActiveMemories(bankId, signal);
    if (progress) progress.examined = active.length;
    if (signal.aborted) throw makeAbortError();

    const examined = active.length;
    const removedIds = new Set();
    const archiveProposed = [];
    const synthesisProposed = [];
    const layerCounts = { exact: 0, expired: 0, similarity: 0, llm: 0 };
    let inputTokens = 0;
    let outputTokens = 0;
    let previewCounter = 0;
    let layer3Candidates = 0;
    let layer3Unavailable = false;
    let layer3Succeeded = 0;

    // ── Layer 1a: Exact normalized content duplicates ──────────────────
    const exactGroups = new Map();
    for (const mem of active) {
      const normalizedText = normalizeMemoryContent(mem.content);
      if (!normalizedText) continue;
      const key = `${tagScopeKey(mem, settings.dedupAcrossTags)}\u0000${normalizedText}`;
      const list = exactGroups.get(key);
      if (list) list.push(mem);
      else exactGroups.set(key, [mem]);
    }
    for (const group of exactGroups.values()) {
      if (group.length < 2) continue;
      const ranked = [...group].sort(compareSurvivors);
      const survivor = ranked[0];
      for (let i = 1; i < ranked.length; i++) {
        const dup = ranked[i];
        removedIds.add(dup.id);
        archiveProposed.push({
          id: dup.id,
          content: dup.content,
          reason: 'exact_dup',
          mergedInto: survivor.id,
        });
        layerCounts.exact += 1;
      }
    }
    this.#emit('memory-sleep-progress', { runId, stage: 'exact', archived: layerCounts.exact });
    if (signal.aborted) throw makeAbortError();

    // ── Layer 1b: Expired temporary memories ───────────────────────────
    for (const mem of active) {
      if (removedIds.has(mem.id)) continue;
      if (isTemporaryMemoryExpired(mem, settings.temporaryTtlDays, nowMs)) {
        removedIds.add(mem.id);
        archiveProposed.push({
          id: mem.id,
          content: mem.content,
          reason: 'expired',
        });
        layerCounts.expired += 1;
      }
    }
    this.#emit('memory-sleep-progress', { runId, stage: 'expired', archived: layerCounts.expired });
    if (signal.aborted) throw makeAbortError();

    // ── Layer 2 & Layer 3: Similarity clustering per tag scope ─────────
    const scopes = new Map();
    for (const mem of active) {
      if (removedIds.has(mem.id)) continue;
      const scope = tagScopeKey(mem, settings.dedupAcrossTags);
      const list = scopes.get(scope);
      if (list) list.push(mem);
      else scopes.set(scope, [mem]);
    }

    const pairMinThreshold = settings.llmEnabled
      ? Math.min(settings.llmMergeLow, settings.similarityMergeThreshold)
      : settings.similarityMergeThreshold;

    const runLayer3Batch = async batch => {
      if (signal.aborted) throw makeAbortError();
      if (batch.length < 2) return;
      layer3Candidates += 1;
      if (!this.#synthesizeBatch) {
        layer3Unavailable = true;
        return;
      }

      const prompt = buildLayer3Prompt(batch);
      let rawResponse;
      try {
        rawResponse = await this.#synthesizeBatch(batch, {
          signal,
          systemPrompt: LAYER3_MERGE_SYSTEM_PROMPT,
          prompt,
        });
      } catch (error) {
        if (isAbortError(error, signal)) throw makeAbortError();
        this.#log(`[MemorySleep] Layer 3 batch skipped after error: ${safeError(error)}`);
        layer3Unavailable = true;
        return;
      }
      if (signal.aborted) throw makeAbortError();

      const usage = extractUsage(rawResponse);
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      if (progress) {
        progress.inputTokens = inputTokens;
        progress.outputTokens = outputTokens;
      }

      const parsed = parseSynthesisResponse(rawResponse, batch);
      if (!parsed.valid) {
        layer3Unavailable = true;
        return;
      }
      layer3Succeeded += 1;

      const byId = new Map(batch.map(m => [m.id, m]));
      let firstSynthId = null;

      for (const merge of parsed.merges) {
        const placeholderId = `preview-${++previewCounter}`;
        if (!firstSynthId) firstSynthId = placeholderId;
        const sourceMems = merge.sourceIds.map(id => byId.get(id)).filter(Boolean);
        const rep = pickRepresentative(sourceMems);
        const synthMeta = buildSynthesisMetadata(sourceMems, rep, merge.durability);
        synthesisProposed.push({
          id: placeholderId,
          content: merge.content,
          durability: merge.durability,
          sourceIds: [...merge.sourceIds],
          tags: synthMeta.tags,
          metadata: synthMeta,
        });
        for (const sourceId of (merge.archiveIds ?? merge.sourceIds)) {
          if (removedIds.has(sourceId)) continue;
          removedIds.add(sourceId);
          archiveProposed.push({
            id: sourceId,
            content: byId.get(sourceId)?.content ?? '',
            reason: 'llm_merge',
            mergedInto: placeholderId,
          });
          layerCounts.llm += 1;
        }
      }

      for (const drop of parsed.drops) {
        const targetId = drop.mergedInto ?? firstSynthId;
        for (const sourceId of drop.sourceIds) {
          if (removedIds.has(sourceId)) continue;
          removedIds.add(sourceId);
          archiveProposed.push({
            id: sourceId,
            content: byId.get(sourceId)?.content ?? '',
            reason: 'llm_merge',
            ...(targetId ? { mergedInto: targetId } : {}),
          });
          layerCounts.llm += 1;
        }
      }
    };

    const runLayer3Cluster = async cluster => {
      if (cluster.length <= settings.llmBatchSize) {
        await runLayer3Batch(cluster);
        return;
      }
      const sorted = [...cluster].sort((a, b) => {
        const tsDiff = (parseTimestampMs(b.updatedAt) ?? 0) - (parseTimestampMs(a.updatedAt) ?? 0);
        return tsDiff !== 0 ? tsDiff : a.id.localeCompare(b.id);
      });
      for (let i = 0; i < sorted.length; i += settings.llmBatchSize) {
        if (signal.aborted) throw makeAbortError();
        const batch = sorted.slice(i, i + settings.llmBatchSize);
        if (batch.length >= 2) await runLayer3Batch(batch);
      }
    };

    for (const scopeMems of scopes.values()) {
      if (signal.aborted) throw makeAbortError();
      if (scopeMems.length < 2) continue;

      const byId = new Map(scopeMems.map(m => [m.id, m]));
      const textVecCache = new Map();
      const parent = new Map();
      const find = x => {
        let p = parent.get(x) ?? x;
        while (p !== (parent.get(p) ?? p)) p = parent.get(p) ?? p;
        parent.set(x, p);
        return p;
      };
      const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(ra, rb);
      };

      const pairs = [];
      for (let i = 0; i < scopeMems.length; i++) {
        for (let j = i + 1; j < scopeMems.length; j++) {
          const sim = memorySimilarity(scopeMems[i], scopeMems[j], textVecCache);
          if (sim < pairMinThreshold) continue;
          pairs.push({ a: scopeMems[i].id, b: scopeMems[j].id, sim });
          union(scopeMems[i].id, scopeMems[j].id);
        }
        if (i % PAIRWISE_YIELD_EVERY === PAIRWISE_YIELD_EVERY - 1) {
          if (signal.aborted) throw makeAbortError();
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      if (!pairs.length) continue;

      const clusterIds = new Map();
      const clusterPairs = new Map();
      for (const pair of pairs) {
        const root = find(pair.a);
        let set = clusterIds.get(root);
        if (!set) {
          set = new Set();
          clusterIds.set(root, set);
          clusterPairs.set(root, []);
        }
        set.add(pair.a);
        set.add(pair.b);
        clusterPairs.get(root).push(pair);
      }

      for (const [root, ids] of clusterIds) {
        if (signal.aborted) throw makeAbortError();
        const memsInCluster = [...ids].map(id => byId.get(id)).filter(Boolean);
        if (memsInCluster.length < 2) continue;
        const joinedPairs = clusterPairs.get(root) ?? [];

        // Hub defense: split runaway transitive clusters instead of blindly Layer-2 archiving.
        if (memsInCluster.length > MAX_CLUSTER_SIZE) {
          if (!settings.llmEnabled) continue;
          const { groups } = splitCluster(joinedPairs, MAX_CLUSTER_SIZE);
          for (const group of groups) {
            if (signal.aborted) throw makeAbortError();
            const groupMems = group.map(id => byId.get(id)).filter(Boolean);
            if (groupMems.length >= 2) await runLayer3Cluster(groupMems);
          }
          continue;
        }

        // Layer 2: pairs >= similarityMergeThreshold
        const dupEdges = new Set();
        for (const pair of joinedPairs) {
          if (pair.sim >= settings.similarityMergeThreshold) {
            dupEdges.add(`${pair.a}\n${pair.b}`);
            dupEdges.add(`${pair.b}\n${pair.a}`);
          }
        }
        const { merges, rest } = nearDuplicates(memsInCluster, (a, b) => dupEdges.has(`${a}\n${b}`));
        for (const { keep, losers } of merges) {
          for (const loser of losers) {
            if (removedIds.has(loser.id)) continue;
            removedIds.add(loser.id);
            archiveProposed.push({
              id: loser.id,
              content: loser.content,
              reason: 'similarity_merge',
              mergedInto: keep.id,
            });
            layerCounts.similarity += 1;
          }
        }

        // Layer 3: borderline clusters in [llmMergeLow, similarityMergeThreshold)
        if (settings.llmEnabled && rest.length >= 2) {
          await runLayer3Cluster(rest);
        }
      }
    }

    this.#emit('memory-sleep-progress', {
      runId,
      stage: 'similarity',
      examined,
      archivedSimilarity: layerCounts.similarity,
      archivedLlm: layerCounts.llm,
    });

    const layer3Status = !settings.llmEnabled
      ? 'disabled'
      : (layer3Candidates === 0
        ? 'no_candidates'
        : (layer3Unavailable ? (layer3Succeeded > 0 ? 'partial' : 'skipped_unavailable') : 'ok'));

    return {
      examined,
      archiveProposed,
      synthesisProposed,
      layerCounts,
      inputTokens,
      outputTokens,
      layer3Status,
    };
  }

  async #commitPlan(plan, { bankId, runId, signal }) {
    if (signal.aborted) throw makeAbortError();
    if (!plan.synthesisProposed.length && !plan.archiveProposed.length) {
      return { retainedCount: 0, archivedCount: 0, archivedReceipts: [] };
    }

    if (this.#adapter) {
      if (typeof this.#adapter.consolidate === 'function') {
        const res = await this.#adapter.consolidate({
          bankId,
          projectId: this.#projectId,
          runId,
          synthesized: plan.synthesisProposed.map(s => ({
            placeholderId: s.id,
            content: s.content,
            durability: s.durability,
            sourceIds: s.sourceIds,
            tags: s.tags,
            metadata: s.metadata,
          })),
          archive: plan.archiveProposed.map(a => ({
            id: a.id,
            reason: a.reason,
            mergedInto: a.mergedInto ?? null,
          })),
          signal,
        });
        const receipts = Array.isArray(res?.archived)
          ? res.archived
          : plan.archiveProposed.map(a => ({
            id: a.id,
            bankId,
            reason: a.reason,
            mergedInto: a.mergedInto ?? null,
            runId,
            archivedAt: this.#nowDate().toISOString(),
            mode: 'adapter',
            remoteDeleted: true,
          }));
        this.#recordTombstones(receipts);
        return {
          retainedCount: Array.isArray(res?.retained) ? res.retained.length : plan.synthesisProposed.length,
          archivedCount: receipts.length,
          archivedReceipts: receipts,
        };
      }

      // Insert-before-archive: retain synthesized memories BEFORE archiving originals.
      const placeholderMap = new Map();
      let retainedCount = 0;
      if (plan.synthesisProposed.length) {
        if (typeof this.#adapter.retainSynthesized === 'function') {
          const retained = await this.#adapter.retainSynthesized(plan.synthesisProposed, { bankId, projectId: this.#projectId, runId, signal });
          if (!Array.isArray(retained) || retained.length !== plan.synthesisProposed.length) {
            throw new Error('Adapter retainSynthesized did not return matching IDs for synthesized memories.');
          }
          for (let i = 0; i < plan.synthesisProposed.length; i++) {
            const createdId = typeof retained[i] === 'string' ? retained[i] : retained[i]?.id;
            if (!createdId) throw new Error('Adapter retainSynthesized returned an empty memory ID.');
            placeholderMap.set(plan.synthesisProposed[i].id, createdId);
            retainedCount += 1;
          }
        } else if (typeof this.#adapter.addMemory === 'function') {
          for (const synth of plan.synthesisProposed) {
            if (signal.aborted) throw makeAbortError();
            const created = await this.#adapter.addMemory(synth, { bankId, projectId: this.#projectId, runId, signal });
            const createdId = typeof created === 'string' ? created : created?.id;
            if (!createdId) throw new Error('Adapter addMemory returned an empty memory ID.');
            placeholderMap.set(synth.id, createdId);
            retainedCount += 1;
          }
        } else {
          throw new Error('Adapter cannot persist synthesized memories (missing retainSynthesized/addMemory).');
        }
      }

      const nowIso = this.#nowDate().toISOString();
      const mappedArchives = plan.archiveProposed.map(a => ({
        id: a.id,
        reason: a.reason,
        mergedInto: a.mergedInto && placeholderMap.has(a.mergedInto)
          ? placeholderMap.get(a.mergedInto)
          : (a.mergedInto ?? null),
        runId,
        archivedAt: nowIso,
      }));
      let receipts = [];
      if (mappedArchives.length) {
        if (typeof this.#adapter.archiveMemories === 'function') {
          const res = await this.#adapter.archiveMemories(mappedArchives, { bankId, projectId: this.#projectId, runId, signal });
          receipts = Array.isArray(res)
            ? res
            : mappedArchives.map(a => ({
              ...a,
              bankId,
              mode: 'adapter',
              remoteDeleted: true,
            }));
        } else if (typeof this.#adapter.archiveMemory === 'function') {
          for (const entry of mappedArchives) {
            if (signal.aborted) throw makeAbortError();
            const r = await this.#adapter.archiveMemory(entry, { bankId, projectId: this.#projectId, runId, signal });
            receipts.push(r && typeof r === 'object' ? r : {
              ...entry,
              bankId,
              mode: 'adapter',
              remoteDeleted: true,
            });
          }
        } else {
          throw new Error('Adapter missing archiveMemories/archiveMemory.');
        }
      }
      this.#recordTombstones(receipts);
      return { retainedCount, archivedCount: receipts.length, archivedReceipts: receipts };
    }

    if (this.#hindsight) {
      const res = await this.#hindsight.consolidateMemories(bankId, {
        projectId: this.#projectId,
        runId,
        deleteRemote: this.#deleteRemote,
        synthesized: plan.synthesisProposed.map(s => ({
          placeholderId: s.id,
          content: s.content,
          durability: s.durability,
          sourceIds: s.sourceIds,
          tags: s.tags,
          metadata: s.metadata,
        })),
        archive: plan.archiveProposed.map(a => ({
          id: a.id,
          reason: a.reason,
          mergedInto: a.mergedInto ?? null,
        })),
        signal,
      });
      const nowIso = this.#nowDate().toISOString();
      const receipts = (res.archived ?? []).map(r => ({ ...r, archivedAt: nowIso }));
      this.#recordTombstones(receipts);
      return {
        retainedCount: res.retained?.length ?? 0,
        archivedCount: receipts.length,
        archivedReceipts: receipts,
      };
    }

    throw new Error('MemorySleepService has no configured backend.');
  }

  async previewSleepCycle({ requireEnabled = false } = {}) {
    const empty = skipped => ({
      archiveProposed: [],
      synthesisProposed: [],
      examined: 0,
      layerCounts: { exact: 0, expired: 0, similarity: 0, llm: 0 },
      inputTokens: 0,
      outputTokens: 0,
      layer3Status: 'no_candidates',
      skipped,
    });

    if (this.#sleeping) {
      return empty('A sleep cycle is currently running; preview deferred.');
    }
    const settings = this.getSettings();
    if (requireEnabled && !settings.enabled) {
      return empty('Memory sleep is disabled in settings.');
    }

    this.#sleeping = true;
    this.#currentRunId = 'preview';
    this.#abortController = new AbortController();
    const signal = this.#abortController.signal;
    const progress = { examined: 0, inputTokens: 0, outputTokens: 0 };

    try {
      const plan = await this.#planCycle({
        bankId: this.#resolvedBankId(),
        settings,
        runId: 'preview',
        signal,
        progress,
      });
      return {
        archiveProposed: plan.archiveProposed,
        synthesisProposed: plan.synthesisProposed.map(({ id, content, durability, sourceIds, tags }) => ({
          id,
          content,
          durability,
          sourceIds,
          tags,
        })),
        examined: plan.examined,
        layerCounts: plan.layerCounts,
        inputTokens: plan.inputTokens,
        outputTokens: plan.outputTokens,
        layer3Status: plan.layer3Status,
        skipped: null,
      };
    } catch (error) {
      const base = empty(isAbortError(error, signal) ? 'Cancelled by user.' : `Preview failed: ${safeError(error)}`);
      return { ...base, examined: progress.examined, inputTokens: progress.inputTokens, outputTokens: progress.outputTokens };
    } finally {
      this.#sleeping = false;
      this.#currentRunId = null;
      this.#abortController = null;
    }
  }

  async runSleepCycle(trigger = 'manual') {
    if (this.#sleeping) {
      return {
        id: this.#currentRunId,
        trigger,
        status: 'skipped',
        skipped: 'already_running',
        examined: 0,
        layerCounts: { exact: 0, expired: 0, similarity: 0, llm: 0 },
        archivedCount: 0,
        synthesizedCount: 0,
        purgedArchiveCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        error: null,
      };
    }

    this.#sleeping = true;
    const runId = randomUUID();
    this.#currentRunId = runId;
    this.#abortController = new AbortController();
    const signal = this.#abortController.signal;

    const settings = this.getSettings();
    const bankId = this.#resolvedBankId();
    const startedDate = this.#nowDate();
    const startedAt = startedDate.toISOString();
    const localDate = localDateKey(startedDate);

    this.#emit('memory-sleep-started', { runId, trigger, bankId });

    let status = 'completed';
    let examined = 0;
    let layerCounts = { exact: 0, expired: 0, similarity: 0, llm: 0 };
    let archivedCount = 0;
    let synthesizedCount = 0;
    let purgedArchiveCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let layer3Status = settings.llmEnabled ? 'no_candidates' : 'disabled';
    let error = null;

    const progress = { examined: 0, inputTokens: 0, outputTokens: 0 };

    try {
      const plan = await this.#planCycle({ bankId, settings, runId, signal, progress });
      examined = plan.examined;
      layerCounts = plan.layerCounts;
      inputTokens = plan.inputTokens;
      outputTokens = plan.outputTokens;
      layer3Status = plan.layer3Status;

      const committed = await this.#commitPlan(plan, { bankId, runId, signal });
      archivedCount = committed.archivedCount;
      synthesizedCount = committed.retainedCount;

      purgedArchiveCount = this.#purgeExpiredTombstones(settings.archiveRetentionDays, this.#nowDate().getTime());
      if (purgedArchiveCount > 0) {
        this.#emit('memory-sleep-progress', { runId, stage: 'purge', purged: purgedArchiveCount });
      }
    } catch (err) {
      examined = progress.examined;
      inputTokens = progress.inputTokens;
      outputTokens = progress.outputTokens;
      if (isAbortError(err, signal)) {
        status = 'cancelled';
        error = null;
      } else {
        status = 'failed';
        error = safeError(err);
        this.#log(`[MemorySleep] run failed: ${error}`);
      }
    } finally {
      this.#sleeping = false;
      this.#currentRunId = null;
      this.#abortController = null;
    }

    const record = {
      id: runId,
      trigger,
      status,
      startedAt,
      endedAt: this.#nowDate().toISOString(),
      localDate,
      bankId,
      examined,
      layerCounts,
      archivedCount,
      synthesizedCount,
      purgedArchiveCount,
      inputTokens,
      outputTokens,
      layer3Status,
      error,
    };

    this.#recordRun(record);
    this.#emit('memory-sleep-completed', record);
    return record;
  }
}
