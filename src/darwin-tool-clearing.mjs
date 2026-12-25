// Prompt-cache-preserving old tool output clearing for long tool-heavy sessions.
// Modeled on Alma's tool-output-clearing: protects the newest KEEP_LAST_RESULTS
// outputs and up to toolOutputProtectTokens(targetLimit) of recent output tokens,
// skips short or media-bearing outputs, and advances a single monotonic boundary
// (`toolOutputsClearedThrough`) only when incremental savings >= MIN_SAVED_TOKENS.

export const TOOL_OUTPUTS_CLEARED_KEY = 'toolOutputsClearedThrough';

/** Outputs shorter than this stay whole: replacing them saves next to nothing. */
export const CLEAR_MIN_CHARS = 600;
/** The newest tool outputs always stay whole, regardless of size. */
export const KEEP_LAST_RESULTS = 3;
/** Minimum token savings required to justify moving the boundary (and prompt cache). */
export const MIN_SAVED_TOKENS = 8_000;
/** Upper cap on the protected recent tool output budget. */
export const MAX_PROTECT_TOKENS = 40_000;
/** Estimated token cost of the replacement note itself. */
export const CLEARED_NOTE_OVERHEAD_TOKENS = 60;
/** Upper-bound token estimate for one native image block (never base64 length / 4). */
export const NATIVE_IMAGE_TOKEN_ESTIMATE = 1_600;

export const CLEARED_NOTE_PREFIX = '[Output cleared to save context:';

const CHARS_PER_TOKEN_NON_CJK = 4;
const CHARS_PER_TOKEN_CJK = 2;
const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;
const IMAGE_TOKEN_PLACEHOLDER = 'I'.repeat(NATIVE_IMAGE_TOKEN_ESTIMATE * CHARS_PER_TOKEN_NON_CJK);
const DATA_URL_BASE64_REGEX = /data:([a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+)(?:;[a-zA-Z0-9.+=_-]+)*;base64,([A-Za-z0-9+/=\-_]+)/gi;
const JSON_BINARY_FIELD_REGEX = /"(image_base64|audio_base64|file_base64|blob|binary|data|b64_json|thumbBase64|image|screenshot)"[ \t\r\n]*:[ \t\r\n]*"([A-Za-z0-9+/=\-_]+)"/g;
const JSON_IMAGE_CACHE_FIELD_REGEX = /"image_cache_file"[ \t\r\n]*:[ \t\r\n]*"([^"]+)"/g;

export function isClearedToolOutputNote(value) {
  return typeof value === 'string' && value.startsWith(CLEARED_NOTE_PREFIX);
}

export function clearedToolOutputNote(chars, toolCallId, { archiveRef } = {}) {
  const location = typeof archiveRef === 'string' && archiveRef.trim()
    ? `Full output archived in ${archiveRef.trim()}; search by ${toolCallId}`
    : `Full output kept in compaction archive; search by ${toolCallId}`;
  return `${CLEARED_NOTE_PREFIX} ${chars} chars. ${location} or re-run the tool for a current result.]`;
}

/** How many recent tool output tokens stay whole (min(40k, 25% of target), floor 1). */
export function toolOutputProtectTokens(targetTokenLimit) {
  if (!Number.isFinite(targetTokenLimit) || targetTokenLimit <= 0) return Infinity;
  return Math.max(1, Math.min(MAX_PROTECT_TOKENS, Math.floor(targetTokenLimit * 0.25)));
}

function sanitizeForTokenEstimate(text) {
  if (!text) return '';
  let out = /;base64,/i.test(text)
    ? text.replace(DATA_URL_BASE64_REGEX, (match, mime, payload) => {
      const isImage = mime.toLowerCase().startsWith('image/');
      return (isImage ? payload.length >= 16 : payload.length > 4_000) ? IMAGE_TOKEN_PLACEHOLDER : match;
    })
    : text;
  if (out.includes('"')) {
    if (out.includes('"image_cache_file"')) {
      out = out.replace(JSON_IMAGE_CACHE_FIELD_REGEX, `"image_cache_file":"${IMAGE_TOKEN_PLACEHOLDER}"`);
    }
    if (out.length > 32) {
      out = out.replace(JSON_BINARY_FIELD_REGEX, (match, key, payload) => {
        return (key === 'image_base64' ? payload.length >= 16 : payload.length > 4_000)
          ? `"${key}":"${IMAGE_TOKEN_PLACEHOLDER}"`
          : match;
      });
    }
  }
  return out;
}

export function estimateTokensFromText(text) {
  if (typeof text !== 'string' || !text) return 0;
  const normalized = sanitizeForTokenEstimate(text);
  const cjkMatches = normalized.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = normalized.length - cjkCount;
  return Math.ceil(cjkCount / CHARS_PER_TOKEN_CJK) + Math.ceil(nonCjkCount / CHARS_PER_TOKEN_NON_CJK);
}

function hasMediaBlock(items) {
  return items.some(item => {
    if (!item || typeof item !== 'object') return true;
    if (item.type !== 'text') return true;
    if (typeof item.image_base64 === 'string') return true;
    if (typeof item.image_cache_file === 'string' && item.image_cache_file.length > 0) return true;
    return false;
  });
}

export function hasToolOutputMedia(output) {
  if (!output || typeof output !== 'object') return false;
  if (Array.isArray(output)) return hasMediaBlock(output);
  if (typeof output.image_base64 === 'string') return true;
  if (typeof output.image_cache_file === 'string' && output.image_cache_file.length > 0) return true;
  const items = output.type === 'content' && Array.isArray(output.value)
    ? output.value
    : Array.isArray(output.content)
      ? output.content
      : null;
  return items ? hasMediaBlock(items) : false;
}

function serializedOutputText(output) {
  if (typeof output === 'string') return output;
  if (output === undefined) return '';
  const json = JSON.stringify(output);
  return typeof json === 'string' ? json : '';
}

function piContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function piContentTokens(content) {
  if (typeof content === 'string') return estimateTokensFromText(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      total += estimateTokensFromText(part.text);
    } else if (part && typeof part === 'object') {
      total += NATIVE_IMAGE_TOKEN_ESTIMATE;
    }
  }
  return total;
}

function modelOutputValue(part) {
  const output = part.output ?? part.result;
  return output && typeof output === 'object' && !Array.isArray(output) && 'value' in output && Object.keys(output).length <= 3
    ? output.value
    : output;
}

function isPiToolResultMessage(msg) {
  return Boolean(msg && typeof msg === 'object' && msg.role === 'toolResult' && typeof msg.toolCallId === 'string' && msg.toolCallId);
}

function isModelToolResultPart(part) {
  return Boolean(part && typeof part === 'object' && part.type === 'tool-result' && typeof part.toolCallId === 'string' && part.toolCallId);
}

function isUIToolPart(part) {
  return Boolean(
    part
    && typeof part === 'object'
    && typeof part.type === 'string'
    && (part.type.startsWith('tool-') || part.type === 'dynamic-tool')
    && part.state === 'output-available'
    && typeof part.toolCallId === 'string'
    && part.toolCallId,
  );
}

/** Returns `{ toolCallId, chars }` when a Pi toolResult, model tool-result, or UI tool part may be cleared; else null. */
export function clearableToolOutput(item) {
  if (isPiToolResultMessage(item)) {
    if (hasToolOutputMedia(item.content)) return null;
    const text = piContentText(item.content);
    if (isClearedToolOutputNote(text)) return null;
    return text.length >= CLEAR_MIN_CHARS ? { toolCallId: item.toolCallId, chars: text.length } : null;
  }
  if (isModelToolResultPart(item)) {
    const output = item.output ?? item.result;
    if (hasToolOutputMedia(output)) return null;
    const value = modelOutputValue(item);
    if (isClearedToolOutputNote(value)) return null;
    const text = serializedOutputText(value);
    return text.length >= CLEAR_MIN_CHARS ? { toolCallId: item.toolCallId, chars: text.length } : null;
  }
  if (isUIToolPart(item)) {
    if (hasToolOutputMedia(item.output)) return null;
    if (isClearedToolOutputNote(item.output)) return null;
    const text = serializedOutputText(item.output);
    return text.length >= CLEAR_MIN_CHARS ? { toolCallId: item.toolCallId, chars: text.length } : null;
  }
  return null;
}

/**
 * Pure clearing planner over oldest-first tool output entries:
 * `entries: Array<{ toolCallId: string, tokens: number, chars: number | null }>`.
 *
 * Enforces:
 * - Protects newest `keepLastResults` outputs and up to `protectTokens`.
 * - Monotonic boundary: if `previousThrough` is present in `entries`, never retreats
 *   and only advances when newly clearable entries after `previousThrough` save >= `minSavedTokens`.
 */
export function planToolOutputClearing(
  entries,
  protectTokens,
  { previousThrough = null, keepLastResults = KEEP_LAST_RESULTS, minSavedTokens = MIN_SAVED_TOKENS } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  let kept = 0;
  let keptTokens = 0;
  let boundary = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (kept < keepLastResults || keptTokens + e.tokens <= protectTokens) {
      kept++;
      keptTokens += e.tokens;
      continue;
    }
    boundary = i;
    break;
  }
  if (boundary < 0) return null;

  const prevIndex = typeof previousThrough === 'string' && previousThrough
    ? entries.findIndex(e => e?.toolCallId === previousThrough)
    : -1;
  if (prevIndex >= 0 && boundary <= prevIndex) return null;

  let through = null;
  const cleared = new Set();
  const newlyCleared = new Set();
  let savedTokens = 0;
  for (let i = boundary; i >= 0; i--) {
    const e = entries[i];
    if (e.chars === null) continue;
    cleared.add(e.toolCallId);
    if (i > prevIndex) {
      through ??= e.toolCallId;
      newlyCleared.add(e.toolCallId);
      savedTokens += Math.max(0, e.tokens - CLEARED_NOTE_OVERHEAD_TOKENS);
    }
  }
  if (!through || savedTokens < minSavedTokens) return null;
  return { through, cleared, newlyCleared, savedTokens };
}

function collectToolEntries(messages) {
  const entries = [];
  for (const m of messages) {
    if (isPiToolResultMessage(m)) {
      entries.push({
        toolCallId: m.toolCallId,
        tokens: piContentTokens(m.content),
        chars: clearableToolOutput(m)?.chars ?? null,
      });
      continue;
    }
    if (m?.role === 'tool' && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!isModelToolResultPart(part)) continue;
        const output = part.output ?? part.result;
        const tokens = hasToolOutputMedia(output)
          ? NATIVE_IMAGE_TOKEN_ESTIMATE
          : estimateTokensFromText(serializedOutputText(output));
        entries.push({
          toolCallId: part.toolCallId,
          tokens,
          chars: clearableToolOutput(part)?.chars ?? null,
        });
      }
      continue;
    }
    if (Array.isArray(m?.parts)) {
      for (const part of m.parts) {
        if (!isUIToolPart(part)) continue;
        const tokens = hasToolOutputMedia(part.output)
          ? NATIVE_IMAGE_TOKEN_ESTIMATE
          : estimateTokensFromText(serializedOutputText(part.output));
        entries.push({
          toolCallId: part.toolCallId,
          tokens,
          chars: clearableToolOutput(part)?.chars ?? null,
        });
      }
    }
  }
  return entries;
}

/**
 * Plan and apply old tool output clearing on Pi `toolResult`, model `tool`, or UI messages.
 * Returns `{ messages, through, originals, savedTokens, changed }`.
 */
export function clearOldToolOutputs(messages, protectTokens, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: messages ?? [], through: null, originals: [], savedTokens: 0, changed: false };
  }
  const entries = collectToolEntries(messages);
  const plan = planToolOutputClearing(entries, protectTokens, options);
  if (!plan) {
    return { messages, through: null, originals: [], savedTokens: 0, changed: false };
  }

  const originals = [];
  let anyChanged = false;
  const out = messages.map(m => {
    if (isPiToolResultMessage(m)) {
      const c = plan.cleared.has(m.toolCallId) ? clearableToolOutput(m) : null;
      if (!c) return m;
      anyChanged = true;
      if (plan.newlyCleared.has(m.toolCallId)) originals.push(m);
      const note = clearedToolOutputNote(c.chars, c.toolCallId, options);
      return { ...m, content: [{ type: 'text', text: note }] };
    }
    if (m?.role === 'tool' && Array.isArray(m.content)) {
      const kept = [];
      let changed = false;
      const content = m.content.map(part => {
        const c = plan.cleared.has(part?.toolCallId) ? clearableToolOutput(part) : null;
        if (!c) return part;
        changed = true;
        if (plan.newlyCleared.has(part.toolCallId)) kept.push(part);
        const { result: _result, ...rest } = part;
        return { ...rest, output: { type: 'text', value: clearedToolOutputNote(c.chars, c.toolCallId, options) } };
      });
      if (!changed) return m;
      anyChanged = true;
      if (kept.length) originals.push({ ...m, content: kept });
      return { ...m, content };
    }
    if (Array.isArray(m?.parts)) {
      const kept = [];
      let changed = false;
      const parts = m.parts.map(part => {
        const c = plan.cleared.has(part?.toolCallId) ? clearableToolOutput(part) : null;
        if (!c) return part;
        changed = true;
        if (plan.newlyCleared.has(part.toolCallId)) kept.push(part);
        return { ...part, output: clearedToolOutputNote(c.chars, c.toolCallId, options) };
      });
      if (!changed) return m;
      anyChanged = true;
      if (kept.length) originals.push({ ...m, parts: kept });
      return { ...m, parts };
    }
    return m;
  });

  return {
    messages: anyChanged ? out : messages,
    through: plan.through,
    originals,
    savedTokens: plan.savedTokens,
    changed: anyChanged,
  };
}

function messagesContainToolCallId(messages, toolCallId) {
  return messages.some(m => {
    if (isPiToolResultMessage(m)) return m.toolCallId === toolCallId;
    if (m?.role === 'tool' && Array.isArray(m.content)) {
      return m.content.some(p => isModelToolResultPart(p) && p.toolCallId === toolCallId);
    }
    if (Array.isArray(m?.parts)) {
      return m.parts.some(p => isUIToolPart(p) && p.toolCallId === toolCallId);
    }
    return false;
  });
}

/**
 * Apply a persisted `toolOutputsClearedThrough` boundary deterministically to a message list.
 * Every clearable output up to and including `through` reads as its one-line note so every
 * request sends byte-identical prefix content and preserves prompt cache hits.
 * Returns the original `messages` array reference when nothing changes.
 */
export function applyToolOutputsCleared(messages, through, options = {}) {
  if (!through || !Array.isArray(messages) || messages.length === 0) return messages;
  if (!messagesContainToolCallId(messages, through)) return messages;

  let done = false;
  let anyChanged = false;
  const out = messages.map(m => {
    if (done) return m;
    if (isPiToolResultMessage(m)) {
      if (m.toolCallId === through) done = true;
      const c = clearableToolOutput(m);
      if (!c) return m;
      anyChanged = true;
      return { ...m, content: [{ type: 'text', text: clearedToolOutputNote(c.chars, c.toolCallId, options) }] };
    }
    if (m?.role === 'tool' && Array.isArray(m.content)) {
      let changed = false;
      const content = m.content.map(part => {
        if (done) return part;
        if (isModelToolResultPart(part) && part.toolCallId === through) done = true;
        const c = clearableToolOutput(part);
        if (!c) return part;
        changed = true;
        const { result: _result, ...rest } = part;
        return { ...rest, output: { type: 'text', value: clearedToolOutputNote(c.chars, c.toolCallId, options) } };
      });
      if (!changed) return m;
      anyChanged = true;
      return { ...m, content };
    }
    if (Array.isArray(m?.parts)) {
      let changed = false;
      const parts = m.parts.map(part => {
        if (done) return part;
        if (isUIToolPart(part) && part.toolCallId === through) done = true;
        const c = clearableToolOutput(part);
        if (!c) return part;
        changed = true;
        return { ...part, output: clearedToolOutputNote(c.chars, c.toolCallId, options) };
      });
      if (!changed) return m;
      anyChanged = true;
      return { ...m, parts };
    }
    return m;
  });

  return anyChanged ? out : messages;
}
