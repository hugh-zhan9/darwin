/** Native usage is telemetry, never an admission or spending limit. */
export type Usage = { scope: 'turn' | 'session'; inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null; cacheWriteInputTokens: number | null; reasoningOutputTokens: number | null; totalTokens: number | null; costUsd: number | null };
export function usageSnapshot(scope: Usage['scope'], values: Partial<Usage>): Usage {
  const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const cost = values.costUsd;
  return { scope, inputTokens: tokens(values.inputTokens), outputTokens: tokens(values.outputTokens), cachedInputTokens: tokens(values.cachedInputTokens), cacheWriteInputTokens: tokens(values.cacheWriteInputTokens), reasoningOutputTokens: tokens(values.reasoningOutputTokens), totalTokens: tokens(values.totalTokens), costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null };
}
export function usageText(usage?: Partial<Record<Usage['scope'], Usage>>): string {
  const n = (value: number | null) => value === null ? '未知' : String(value);
  return (['turn', 'session'] as const).flatMap(scope => {
    const u = usage?.[scope];
    return u ? [`${scope === 'turn' ? '本轮主循环' : '会话累计'}：输入 ${n(u.inputTokens)} / 输出 ${n(u.outputTokens)} / 缓存读 ${n(u.cachedInputTokens)} / 缓存写 ${n(u.cacheWriteInputTokens)} / 总 token ${n(u.totalTokens)} / 费用估算 USD ${n(u.costUsd)}`] : [];
  }).join('\n') || '用量：未知';
}

export type ContextHealth = { sessionId: string; turnId: string; instanceId: string | null; model: string | null; usedTokens: number | null; limitTokens: number | null; quality: 'exact' | 'backend_estimate' | 'heuristic' | 'unknown'; source: 'codex_last' | 'claude_summary' | 'pi_context' | 'agy_context' | 'heuristic' | 'unknown'; observedAt: number; sequence: number; compactionGeneration: number; ratio: number | null };
export function contextHealth(values: Partial<ContextHealth>): ContextHealth {
  const token = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const usedTokens = token(values.usedTokens), limitTokens = token(values.limitTokens);
  const source = ['codex_last','claude_summary','pi_context','agy_context','heuristic'].includes(values.source ?? '') ? values.source! : 'unknown';
  const quality = source === 'unknown' ? 'unknown' : source === 'heuristic' ? 'heuristic' : ['exact','backend_estimate'].includes(values.quality ?? '') ? values.quality! : 'unknown';
  const valid = !!values.model && !!values.instanceId && usedTokens !== null && limitTokens !== null && limitTokens > 0 && quality !== 'unknown';
  return { sessionId: values.sessionId ?? '', turnId: values.turnId ?? '', instanceId: values.instanceId ?? null, model: values.model ?? null, usedTokens, limitTokens, source, quality: valid ? quality : 'unknown', ratio: valid ? usedTokens! / limitTokens! : null, observedAt: values.observedAt ?? Date.now(), sequence: token(values.sequence) ?? 0, compactionGeneration: token(values.compactionGeneration) ?? 0 };
}
