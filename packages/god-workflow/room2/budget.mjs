import { requireValue } from '../../god-core/errors.mjs';

export const DEFAULT_ROOM2_BUDGET = Object.freeze({
  maxHops: 20,
  maxTurns: 40,
  maxTokens: 500_000,
  maxCostUsd: 10
});

const BUDGET_KEYS = ['maxHops', 'maxTurns', 'maxTokens', 'maxCostUsd'];

export const BUDGET_METRIC_LABELS = Object.freeze({
  maxHops: '自动唤醒交接次数 (maxHops)',
  maxTurns: '房间总轮次 (maxTurns)',
  maxTokens: '累计 Token 消耗 (maxTokens)',
  maxCostUsd: '累计费用 USD (maxCostUsd)'
});

function validatePositiveIntOrNull(value, key) {
  if (value === null) return null;
  requireValue(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1,
    'invalid_budget',
    `预算项 ${key} 必须为正整数或 null。`,
    400
  );
  return value;
}

function validatePositiveNumberOrNull(value, key) {
  if (value === null) return null;
  requireValue(
    typeof value === 'number' && Number.isFinite(value) && value > 0,
    'invalid_budget',
    `预算项 ${key} 必须为正数或 null。`,
    400
  );
  return Math.round(value * 10000) / 10000;
}

export function defaultRoom2Budget(config = {}) {
  return {
    maxHops: config.room2MaxHops !== undefined ? validatePositiveIntOrNull(config.room2MaxHops, 'maxHops') : DEFAULT_ROOM2_BUDGET.maxHops,
    maxTurns: config.room2MaxTurns !== undefined ? validatePositiveIntOrNull(config.room2MaxTurns, 'maxTurns') : DEFAULT_ROOM2_BUDGET.maxTurns,
    maxTokens: config.room2MaxTokens !== undefined ? validatePositiveIntOrNull(config.room2MaxTokens, 'maxTokens') : DEFAULT_ROOM2_BUDGET.maxTokens,
    maxCostUsd: config.room2MaxCostUsd !== undefined ? validatePositiveNumberOrNull(config.room2MaxCostUsd, 'maxCostUsd') : DEFAULT_ROOM2_BUDGET.maxCostUsd
  };
}

export function normalizeBudget(input, config = {}, base = null) {
  const defaults = base ? { ...base } : defaultRoom2Budget(config);
  if (input === undefined) return defaults;
  requireValue(
    input && typeof input === 'object' && !Array.isArray(input) && Object.getPrototypeOf(input) === Object.prototype,
    'invalid_budget',
    '预算配置必须为普通对象。',
    400
  );
  const keys = Object.keys(input);
  requireValue(keys.every(k => BUDGET_KEYS.includes(k)), 'invalid_budget', '预算配置包含未知字段。', 400);
  const next = { ...defaults };
  if (Object.hasOwn(input, 'maxHops')) next.maxHops = validatePositiveIntOrNull(input.maxHops, 'maxHops');
  if (Object.hasOwn(input, 'maxTurns')) next.maxTurns = validatePositiveIntOrNull(input.maxTurns, 'maxTurns');
  if (Object.hasOwn(input, 'maxTokens')) next.maxTokens = validatePositiveIntOrNull(input.maxTokens, 'maxTokens');
  if (Object.hasOwn(input, 'maxCostUsd')) next.maxCostUsd = validatePositiveNumberOrNull(input.maxCostUsd, 'maxCostUsd');
  return next;
}

export function parseStoredBudget(rawJson, config = {}) {
  if (!rawJson) return defaultRoom2Budget(config);
  const parsed = JSON.parse(rawJson);
  return normalizeBudget(parsed, config);
}

function tokenCountOf(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  if (typeof snapshot.totalTokens === 'number' && Number.isSafeInteger(snapshot.totalTokens) && snapshot.totalTokens >= 0) {
    return snapshot.totalTokens;
  }
  const input = typeof snapshot.inputTokens === 'number' && Number.isSafeInteger(snapshot.inputTokens) && snapshot.inputTokens >= 0 ? snapshot.inputTokens : null;
  const output = typeof snapshot.outputTokens === 'number' && Number.isSafeInteger(snapshot.outputTokens) && snapshot.outputTokens >= 0 ? snapshot.outputTokens : null;
  if (input !== null || output !== null) return (input ?? 0) + (output ?? 0);
  return null;
}

function costOf(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return typeof snapshot.costUsd === 'number' && Number.isFinite(snapshot.costUsd) && snapshot.costUsd >= 0 ? snapshot.costUsd : null;
}

/**
 * Aggregates honest usage from persisted room2 run_records without double-counting
 * cumulative session snapshots across turns of the same session.
 */
export function measureRoomUsage(store, roomId, hopCount = 0) {
  const runs = store.runRecords().filter(run => run.source === 'workflow' && run.workflowId === roomId && run.executionMode === 'room/v2');
  let turns = 0;
  let turnTokens = 0;
  let turnCost = 0;
  const sessionFallbackTokens = new Map();
  const sessionFallbackCost = new Map();

  for (const run of runs) {
    if (run.state !== 'cancelled') turns += 1;
    const tTok = tokenCountOf(run.usage?.turn);
    if (tTok !== null) {
      turnTokens += tTok;
    } else {
      const sTok = tokenCountOf(run.usage?.session);
      if (sTok !== null && run.sessionId) {
        sessionFallbackTokens.set(run.sessionId, Math.max(sessionFallbackTokens.get(run.sessionId) ?? 0, sTok));
      }
    }
    const tCost = costOf(run.usage?.turn);
    if (tCost !== null) {
      turnCost += tCost;
    } else {
      const sCost = costOf(run.usage?.session);
      if (sCost !== null && run.sessionId) {
        sessionFallbackCost.set(run.sessionId, Math.max(sessionFallbackCost.get(run.sessionId) ?? 0, sCost));
      }
    }
  }

  let tokens = turnTokens;
  for (const value of sessionFallbackTokens.values()) tokens += value;
  let costUsd = turnCost;
  for (const value of sessionFallbackCost.values()) costUsd += value;
  costUsd = Math.round(costUsd * 10000) / 10000;

  return { hops: hopCount, turns, tokens, costUsd };
}

/**
 * Evaluates whether the room has exceeded any configured budget limit.
 * `phase` is `'hop'` | `'dispatch'` | `'after_turn'` | `'check'`.
 */
export function evaluateBudget(budget, usage, { phase = 'check' } = {}) {
  if (budget.maxHops !== null && usage.hops > budget.maxHops) {
    return { metric: 'maxHops', limit: budget.maxHops, observed: usage.hops, label: BUDGET_METRIC_LABELS.maxHops };
  }
  if (budget.maxTurns !== null) {
    const exceeded = phase === 'dispatch' ? usage.turns >= budget.maxTurns : usage.turns > budget.maxTurns;
    if (exceeded) {
      return { metric: 'maxTurns', limit: budget.maxTurns, observed: usage.turns, label: BUDGET_METRIC_LABELS.maxTurns };
    }
  }
  if (budget.maxTokens !== null && usage.tokens > budget.maxTokens) {
    return { metric: 'maxTokens', limit: budget.maxTokens, observed: usage.tokens, label: BUDGET_METRIC_LABELS.maxTokens };
  }
  if (budget.maxCostUsd !== null && usage.costUsd > budget.maxCostUsd) {
    return { metric: 'maxCostUsd', limit: budget.maxCostUsd, observed: usage.costUsd, label: BUDGET_METRIC_LABELS.maxCostUsd };
  }
  return null;
}

export function suggestedRaisedLimit(metric, limit, observed) {
  if (metric === 'maxCostUsd') {
    const base = Math.max(limit * 2, observed * 1.5, observed + 1);
    return Math.round(base * 100) / 100;
  }
  if (metric === 'maxTokens') {
    return Math.max(limit * 2, Math.ceil(observed * 1.5));
  }
  return Math.max(limit * 2, observed + Math.max(1, limit));
}

export function raiseBudgetForBreach(budget, breach, { raiseTo, budgetPatch } = {}) {
  if (budgetPatch !== undefined) {
    const next = normalizeBudget(budgetPatch, {}, budget);
    const updatedLimit = next[breach.metric];
    if (updatedLimit !== null) {
      const minRequired = breach.metric === 'maxTurns' ? breach.observed + 1 : breach.observed;
      const ok = breach.metric === 'maxTurns' ? updatedLimit >= minRequired : updatedLimit > minRequired;
      requireValue(ok, 'invalid_budget', `提高后的 ${breach.metric} 必须高于当前消耗 (${breach.observed})。`, 400);
    }
    return next;
  }
  if (raiseTo !== undefined) {
    const patch = { [breach.metric]: raiseTo };
    return raiseBudgetForBreach(budget, breach, { budgetPatch: patch });
  }
  const suggested = suggestedRaisedLimit(breach.metric, breach.limit, breach.observed);
  return { ...budget, [breach.metric]: suggested };
}

export function formatBudgetBreachDetail(breach, usage, suggestedLimit) {
  return [
    `已触发预算熔断：${breach.label} 达到 ${breach.observed}（上限 ${breach.limit}）。`,
    `当前房间累计用量：交接 ${usage.hops} 跳 · 轮次 ${usage.turns} · Tokens ${usage.tokens} · 费用 $${usage.costUsd}。`,
    `请选择提高上限（建议 ${suggestedLimit}）并继续，或立即结束房间。`
  ].join('\n');
}

export function budgetAskOptions(breach, suggestedLimit) {
  return [
    {
      id: 'raise',
      label: `提高预算并继续（→ ${suggestedLimit}）`,
      description: `将 ${breach.label} 上限提高至 ${suggestedLimit} 并恢复房间执行。`
    },
    {
      id: 'end',
      label: '结束房间',
      description: '保持暂停并立即终止当前小黑屋任务，避免继续消耗资源。'
    }
  ];
}
