// Multimodal vision proxy ("eye" model) that converts images into factual text
// for primary models that cannot read images directly.

export const VISION_MODES = ['auto', 'always'];
export const DEFAULT_VISION_MODE = 'auto';

export function normalizeVisionModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    if (provider && id && !/\s/.test(provider) && !/\s/.test(id)) return `${provider}/${id}`;
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || ['off', 'none', 'clear', 'disabled', 'false', '关闭', '禁用', '无'].includes(trimmed.toLowerCase())) {
    return null;
  }
  if (/^[^/\s]+\/\S+$/.test(trimmed)) return trimmed;
  return undefined;
}

export function normalizeVisionMode(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (['auto', 'fallback', '自动', '按需'].includes(key)) return 'auto';
  if (['always', 'force', 'all', '始终', '强制'].includes(key)) return 'always';
  return null;
}

export function normalizeNonVisionModels(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const spec = normalizeVisionModel(item);
    if (spec && !out.includes(spec)) out.push(spec);
  }
  return out;
}

export function shortModelName(spec) {
  if (typeof spec !== 'string') return '';
  const trimmed = spec.trim();
  if (!trimmed) return '';
  const parts = trimmed.split('/').filter(Boolean);
  return parts.at(-1) ?? trimmed;
}

export function modelSupportsImages(model, nonVisionModels = []) {
  if (!model) return false;
  const spec = `${model.provider}/${model.id}`;
  if (Array.isArray(nonVisionModels) && nonVisionModels.includes(spec)) return false;
  return Array.isArray(model.input) && model.input.includes('image');
}

export function shouldProxyVision(activeModel, visionConfig) {
  if (!activeModel || !visionConfig) return false;
  const visionModelSpec = typeof visionConfig === 'string' ? visionConfig : visionConfig.visionModel;
  if (!visionModelSpec) return false;
  const activeSpec = `${activeModel.provider}/${activeModel.id}`;
  if (activeSpec === visionModelSpec) return false;
  const visionMode = typeof visionConfig === 'string'
    ? DEFAULT_VISION_MODE
    : (normalizeVisionMode(visionConfig.visionMode) ?? DEFAULT_VISION_MODE);
  if (visionMode === 'always') return true;
  const nonVisionModels = typeof visionConfig === 'string' ? [] : (visionConfig.nonVisionModels ?? []);
  return !modelSupportsImages(activeModel, nonVisionModels);
}

export function isImageUnsupportedError(errorOrMessage) {
  const text = typeof errorOrMessage === 'string'
    ? errorOrMessage
    : String(errorOrMessage?.message ?? errorOrMessage ?? '');
  if (!text) return false;
  return /(?:does not support|doesn't support|not support(?:ed)?|unsupported|cannot (?:read|process|accept|handle|view)|invalid content type|multi.?modal not supported|vision (?:is )?(?:not|un)supported)[^\n]{0,80}(?:image|vision|multimodal|media|image_url)/i.test(text)
    || /(?:image_url|image input|images?|vision|multimodal)[^\n]{0,80}(?:not support(?:ed)?|unsupported|disabled|not allowed|invalid|rejected|cannot be processed)/i.test(text)
    || /(?:不支持|无法(?:读取|识别|处理|查看)|未开启)[^\n]{0,20}(?:图片|图像|视觉|多模态)/i.test(text);
}

export function stripImageBlocksFromMessages(messages) {
  if (!Array.isArray(messages)) return { messages, changed: false };
  let changed = false;
  const next = messages.map(msg => {
    if (!msg || !Array.isArray(msg.content) || !msg.content.some(part => part?.type === 'image')) return msg;
    changed = true;
    const kept = msg.content.filter(part => part?.type !== 'image');
    const content = kept.length ? kept : [{ type: 'text', text: '[Image omitted for non-vision model]' }];
    return { ...msg, content };
  });
  return { messages: changed ? next : messages, changed };
}

export function resolveVisionModel(modelRegistry, spec) {
  const models = modelRegistry?.getAvailable?.() ?? [];
  const exact = models.find(model => `${model.provider}/${model.id}` === spec);
  if (!exact) {
    throw new Error(`Vision model ${spec} is unavailable. Configure an available model via /setting vision.`);
  }
  const input = Array.isArray(exact.input) ? exact.input : ['text'];
  // Ensure Pi's provider layer never strips image blocks when calling an explicitly configured vision model.
  return input.includes('image') ? exact : { ...exact, input: [...input, 'image'] };
}

export function matchAvailableModel(models, query) {
  const target = String(query ?? '').trim();
  if (!target) return { model: null, matches: [] };
  const exact = models.find(model => `${model.provider}/${model.id}` === target);
  if (exact) return { model: exact, matches: [exact] };
  const lower = target.toLowerCase();
  const ciExact = models.filter(model => `${model.provider}/${model.id}`.toLowerCase() === lower || model.id.toLowerCase() === lower);
  if (ciExact.length === 1) return { model: ciExact[0], matches: ciExact };
  const partial = models.filter(model => `${model.provider}/${model.id}`.toLowerCase().includes(lower));
  return { model: partial.length === 1 ? partial[0] : null, matches: partial };
}

const VISION_SYSTEM_PROMPT = [
  'You are the visual reader ("eyes") for another coding and reasoning assistant that cannot view images directly.',
  'Your job is ONLY to accurately inspect the attached image(s) and convert all visual information into clear, structured, factual text so the primary assistant can do the reasoning, diagnosis, and coding.',
  'Rules:',
  '- Transcribe all visible text verbatim where possible: code, terminal output, commands, stack traces, error messages, URLs, file paths, UI labels, numbers, and timestamps.',
  '- Describe visual layout, UI states, highlighted regions, boxes/arrows, status badges/colors, and charts/diagrams accurately.',
  '- Prioritize details relevant to the user question when one is provided, while still capturing key surrounding context.',
  '- Preserve the original language of any text appearing inside the image(s).',
  '- Never fabricate unreadable text; mark unclear text as [unreadable].',
  '- Do not attempt to solve the full downstream engineering task; focus strictly on faithful visual extraction.',
].join('\n');

export function formatVisionContextBlock({ visionModelSpec, names = [], description }) {
  const label = names.length ? ` (${names.join(', ')})` : '';
  return [
    `[Image content extracted by vision model ${visionModelSpec}${label}]`,
    String(description ?? '').trim(),
    '[/Image content]',
  ].join('\n');
}

export async function describeImagesWithVision({
  modelRegistry,
  visionModelSpec,
  images,
  names = [],
  userPrompt = '',
  signal,
  trace,
}) {
  if (!Array.isArray(images) || !images.length) return null;
  const startedAt = Date.now();
  const model = resolveVisionModel(modelRegistry, visionModelSpec);
  const clippedPrompt = String(userPrompt ?? '').trim().slice(0, 2000);
  const fileList = names.length
    ? `Attached image${names.length > 1 ? 's' : ''}: ${names.map((name, i) => `Image ${i + 1} (${name})`).join(', ')}.`
    : `Attached ${images.length} image${images.length > 1 ? 's' : ''}.`;
  const instruction = clippedPrompt
    ? `${fileList}\nUser request for context (extract visual facts relevant to this, do not solve the task):\n${clippedPrompt}`
    : `${fileList}\nExtract all visible text and relevant visual details accurately.`;

  const content = [
    { type: 'text', text: instruction },
    ...images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
  ];

  const response = await modelRegistry.complete(
    model,
    {
      systemPrompt: VISION_SYSTEM_PROMPT,
      messages: [{ role: 'user', content, timestamp: Date.now() }],
    },
    signal ? { signal } : undefined,
  );

  if (signal?.aborted || response?.stopReason === 'aborted') {
    const err = new Error('Vision analysis aborted.');
    err.name = 'AbortError';
    throw err;
  }
  if (response?.stopReason === 'error') {
    throw new Error(response.errorMessage || `Vision model ${visionModelSpec} failed.`);
  }
  const description = (response?.content ?? [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim();
  if (!description) {
    throw new Error(`Vision model ${visionModelSpec} returned an empty description.`);
  }
  const durationMs = Math.max(0, Date.now() - startedAt);
  trace?.record?.({
    type: 'vision_proxy',
    view: 'main',
    visionModel: visionModelSpec,
    imageCount: images.length,
    names,
    durationMs,
    outputChars: description.length,
  });
  return { description, model: visionModelSpec, durationMs };
}
