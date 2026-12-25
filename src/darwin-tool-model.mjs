// Configurable lightweight Tool Model routing for side tasks (classification,
// summarization, goal/completion verification) with explicit `unavailable`
// verdicts so missing or failing tool models never masquerade as negative verdicts.

export const TOOL_MODEL_OFF = 'off';

/** Preferred fast/cheap model IDs ordered by preference per vendor family. */
export const PREFERRED_TOOL_MODELS = Object.freeze({
  openai: ['gpt-5-nano', 'gpt-5-mini', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o-mini', 'gpt-4o-mini-2024-07-18', 'gpt-4o', 'gpt-4o-2024-11-20'],
  anthropic: ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-3-5-haiku-20241022', 'claude-3-5-haiku-latest', 'claude-3-5-haiku', 'claude-3-haiku-20240307'],
  google: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.0-flash-exp', 'gemini-1.5-flash'],
  deepseek: ['deepseek-chat'],
  qwen: ['qwen-turbo', 'qwen-plus', 'qwen3-32b', 'qwen2.5-7b-instruct'],
  glm: ['glm-4-flash', 'glm-4.5-air'],
});

export const PROVIDER_PRIORITY = Object.freeze([
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'magpie',
  'deepseek',
  'qwen',
  'zhipu',
  'glm',
  'custom',
]);

const ORDERED_PREFERRED_IDS = Object.freeze([
  ...PREFERRED_TOOL_MODELS.openai,
  ...PREFERRED_TOOL_MODELS.anthropic,
  ...PREFERRED_TOOL_MODELS.google,
  ...PREFERRED_TOOL_MODELS.deepseek,
  ...PREFERRED_TOOL_MODELS.qwen,
  ...PREFERRED_TOOL_MODELS.glm,
]);

const LIGHTWEIGHT_ID_PATTERN = /(?:^|[/-])(?:mini|haiku|flash|nano|lite|turbo)(?:$|[/-]|\d)/i;

/**
 * Explicit unavailable verdict: the tool model gave no verdict (disabled,
 * missing, errored, or unparseable output). Never treat this as `met: false`.
 */
export const UNAVAILABLE_VERDICT = Object.freeze({
  met: false,
  unavailable: true,
  reason: 'Tool model evaluator unavailable.',
});

export const MAX_EVAL_RETRIES = 3;

/** Exponential backoff for retrying an unavailable evaluator: 30s, 2m, 8m. */
export function evalRetryDelayMs(attempt) {
  return 30_000 * 4 ** Math.max(0, Math.min(attempt, MAX_EVAL_RETRIES) - 1);
}

/**
 * Normalize a toolModel setting value:
 * - null / undefined / '' / 'auto' / 'default' -> null (auto-detect fast/cheap)
 * - 'off' / 'none' / 'disabled' / 'false' -> 'off' (explicitly disabled)
 * - 'provider/id' or { provider, id } -> 'provider/id'
 * - invalid -> undefined
 */
export function normalizeToolModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    if (provider && id && !/\s/.test(provider) && !/\s/.test(id)) return `${provider}/${id}`;
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const key = trimmed.toLowerCase();
  if (!trimmed || ['auto', 'default', '自动', '默认'].includes(key)) return null;
  if (['off', 'none', 'clear', 'disabled', 'false', '关闭', '禁用', '无'].includes(key)) return TOOL_MODEL_OFF;
  if (/^[^/\s]+\/\S+$/.test(trimmed)) return trimmed;
  return undefined;
}

function modelLeafId(model) {
  const id = String(model?.id ?? '').trim().toLowerCase();
  const idx = id.lastIndexOf('/');
  return idx >= 0 ? id.slice(idx + 1) : id;
}

function providerRank(provider) {
  const idx = PROVIDER_PRIORITY.indexOf(String(provider ?? '').toLowerCase());
  return idx >= 0 ? idx : PROVIDER_PRIORITY.length;
}

function isAcpModel(model) {
  return String(model?.provider ?? '').toLowerCase() === 'acp'
    || String(model?.type ?? '').toLowerCase() === 'acp';
}

function preferredIdRank(model) {
  const leaf = modelLeafId(model);
  if (!leaf) return -1;
  return ORDERED_PREFERRED_IDS.indexOf(leaf);
}

/** True when a model is recognized as a fast/cheap lightweight tool model candidate. */
export function isPreferredToolModel(model) {
  if (!model || isAcpModel(model)) return false;
  if (preferredIdRank(model) >= 0) return true;
  return LIGHTWEIGHT_ID_PATTERN.test(modelLeafId(model));
}

/**
 * Auto-detect the best fast/cheap tool model strictly from actually available models.
 * Never fabricates model IDs for third-party/custom providers, skips ACP providers,
 * and returns null when no lightweight candidate exists.
 */
export function detectAutoToolModel(availableModels) {
  if (!Array.isArray(availableModels) || !availableModels.length) return null;
  const eligible = availableModels.filter(m => m && typeof m.provider === 'string' && typeof m.id === 'string' && !isAcpModel(m));
  if (!eligible.length) return null;

  // Tier 1: exact match against preferred fast/cheap model IDs, sorted by provider priority then preference rank.
  const exactMatches = eligible
    .map(model => ({ model, pRank: providerRank(model.provider), idRank: preferredIdRank(model) }))
    .filter(item => item.idRank >= 0)
    .sort((a, b) => (a.pRank !== b.pRank ? a.pRank - b.pRank : a.idRank - b.idRank));
  if (exactMatches.length) return exactMatches[0].model;

  // Tier 2: lightweight model tier token (mini/haiku/flash/nano/lite/turbo) on available providers.
  const lightweightMatches = eligible
    .filter(model => LIGHTWEIGHT_ID_PATTERN.test(modelLeafId(model)))
    .sort((a, b) => providerRank(a.provider) - providerRank(b.provider));
  return lightweightMatches[0] ?? null;
}

function listAvailableModels(modelRegistryOrModels) {
  if (Array.isArray(modelRegistryOrModels)) return modelRegistryOrModels;
  const list = modelRegistryOrModels?.getAvailable?.();
  return Array.isArray(list) ? list : [];
}

/**
 * Resolve the effective tool model (explicit config, auto-detected, disabled, or unavailable).
 * An explicit configured model that is missing NEVER silently falls back to auto-detection.
 */
export function resolveEffectiveToolModel(modelRegistryOrModels, toolModelSetting = null) {
  const normalized = normalizeToolModel(toolModelSetting);
  if (normalized === undefined) {
    return {
      model: null,
      spec: null,
      isAutoDetected: false,
      status: 'unavailable',
      reason: `Invalid toolModel setting: ${String(toolModelSetting)}.`,
    };
  }
  if (normalized === TOOL_MODEL_OFF) {
    return {
      model: null,
      spec: null,
      isAutoDetected: false,
      status: 'disabled',
      reason: 'Tool model is disabled.',
    };
  }
  const available = listAvailableModels(modelRegistryOrModels);
  if (normalized !== null) {
    const exact = available.find(model => `${model.provider}/${model.id}` === normalized);
    if (!exact) {
      return {
        model: null,
        spec: normalized,
        isAutoDetected: false,
        status: 'unavailable',
        reason: `Tool model ${normalized} is unavailable. Configure an available model via /setting tool.`,
      };
    }
    return {
      model: exact,
      spec: normalized,
      isAutoDetected: false,
      status: 'ready',
    };
  }

  const detected = detectAutoToolModel(available);
  if (!detected) {
    return {
      model: null,
      spec: null,
      isAutoDetected: true,
      status: 'unavailable',
      reason: 'No fast/cheap tool model available for auto-detection.',
    };
  }
  return {
    model: detected,
    spec: `${detected.provider}/${detected.id}`,
    isAutoDetected: true,
    status: 'ready',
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
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

/**
 * Parse a JSON verdict `{"met": boolean, "reason": "..."}` from a tool model response.
 * Any missing, malformed, or non-boolean response yields `unavailable: true` rather than
 * masquerading as a genuine negative verdict.
 */
export function parseToolModelVerdict(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  for (const candidate of extractJsonObjects(text)) {
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed?.met === 'boolean') {
        const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : parsed.met ? 'Condition met.' : 'Not met yet.';
        return { met: parsed.met, unavailable: false, reason: reason.slice(0, 200) };
      }
    } catch {
      // Try next balanced object candidate, or fall through to unavailable below.
    }
  }
  return {
    met: false,
    unavailable: true,
    reason: `Tool model gave no usable verdict (${text.slice(0, 80) || 'empty'}).`,
  };
}

export function isVerdictUnavailable(verdict) {
  return Boolean(!verdict || verdict.unavailable === true || typeof verdict.met !== 'boolean');
}

/**
 * Execute a lightweight side task on the resolved tool model.
 * Never silently falls back to a different model; surfaces `unavailable: true` on missing/failing calls.
 */
export async function runToolModelTask({
  modelRegistry,
  toolModelSpec = null,
  systemPrompt = '',
  prompt,
  signal,
  trace,
  taskName = 'tool_task',
}) {
  const resolved = resolveEffectiveToolModel(modelRegistry, toolModelSpec);
  if (resolved.status !== 'ready' || !resolved.model) {
    return {
      ok: false,
      unavailable: true,
      status: resolved.status,
      model: resolved.spec,
      isAutoDetected: resolved.isAutoDetected,
      text: '',
      reason: resolved.reason,
    };
  }

  const startedAt = Date.now();
  let response;
  try {
    response = await modelRegistry.complete(
      resolved.model,
      {
        ...(systemPrompt ? { systemPrompt } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }], timestamp: Date.now() }],
      },
      signal ? { signal } : undefined,
    );
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    return {
      ok: false,
      unavailable: true,
      status: 'error',
      model: resolved.spec,
      isAutoDetected: resolved.isAutoDetected,
      text: '',
      reason: error?.message || `Tool model ${resolved.spec} call failed.`,
    };
  }

  if (signal?.aborted || response?.stopReason === 'aborted') {
    const err = new Error('Tool model task aborted.');
    err.name = 'AbortError';
    throw err;
  }
  if (response?.stopReason === 'error') {
    return {
      ok: false,
      unavailable: true,
      status: 'error',
      model: resolved.spec,
      isAutoDetected: resolved.isAutoDetected,
      text: '',
      reason: response.errorMessage || `Tool model ${resolved.spec} failed.`,
    };
  }

  const text = (response?.content ?? [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim();
  if (!text) {
    return {
      ok: false,
      unavailable: true,
      status: 'error',
      model: resolved.spec,
      isAutoDetected: resolved.isAutoDetected,
      text: '',
      reason: `Tool model ${resolved.spec} returned an empty response.`,
    };
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  trace?.record?.({
    type: 'tool_model_call',
    view: 'main',
    taskName,
    toolModel: resolved.spec,
    isAutoDetected: resolved.isAutoDetected,
    durationMs,
    outputChars: text.length,
  });

  return {
    ok: true,
    unavailable: false,
    status: 'ready',
    model: resolved.spec,
    isAutoDetected: resolved.isAutoDetected,
    text,
    durationMs,
  };
}

/**
 * Evaluate a boolean condition using the resolved tool model.
 * Guarantees missing, disabled, failing, or malformed evaluations return
 * `{ met: false, unavailable: true, ... }` and never pose as a negative verdict.
 */
export async function evaluateWithToolModel({
  modelRegistry,
  toolModelSpec = null,
  systemPrompt = '',
  prompt,
  signal,
  trace,
  taskName = 'evaluate',
}) {
  const result = await runToolModelTask({
    modelRegistry,
    toolModelSpec,
    systemPrompt,
    prompt,
    signal,
    trace,
    taskName,
  });
  if (!result.ok || result.unavailable) {
    return {
      met: false,
      unavailable: true,
      status: result.status,
      model: result.model,
      isAutoDetected: result.isAutoDetected,
      reason: result.reason || UNAVAILABLE_VERDICT.reason,
    };
  }
  const verdict = parseToolModelVerdict(result.text);
  return {
    ...verdict,
    status: verdict.unavailable ? 'invalid_response' : 'ready',
    model: result.model,
    isAutoDetected: result.isAutoDetected,
    durationMs: result.durationMs,
  };
}
