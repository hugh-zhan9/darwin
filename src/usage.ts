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
