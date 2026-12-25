// Persistent Goal loop state machine and SessionManager persistence helper.
//
// Invariants:
// - The worker model NEVER evaluates its own completion. Evaluation always runs
//   through `evaluateWithToolModel` (`src/darwin-tool-model.mjs`).
// - `verdict.unavailable === true` is NEVER treated as `met: false`. It retries
//   the evaluator only (up to MAX_EVAL_RETRIES with 30s / 2m / 8m backoff) with
//   zero worker turns started, then pauses the goal honestly.
// - `pauseGoal` preserves condition, turnsEvaluated, lastReason, and tokensSpent;
//   `resumeGoal` resumes cleanly; `clearGoal` removes the goal.

import {
  evalRetryDelayMs,
  evaluateWithToolModel,
  isVerdictUnavailable,
  MAX_EVAL_RETRIES,
  UNAVAILABLE_VERDICT,
} from './darwin-tool-model.mjs';

export const GOAL_CUSTOM_ENTRY_TYPE = 'darwin_goal';
export const MAX_CONDITION_LENGTH = 4000;
export const MAX_GOAL_TURNS = 50;
export const DEFAULT_TRANSCRIPT_BUDGET = 12_000;

export { evalRetryDelayMs, MAX_EVAL_RETRIES, UNAVAILABLE_VERDICT };

function positiveInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function createGoal(condition, { now = Date.now() } = {}) {
  const trimmed = String(condition ?? '').trim();
  if (!trimmed) throw new Error('A goal needs a condition.');
  return {
    condition: trimmed.slice(0, MAX_CONDITION_LENGTH),
    setAt: Number.isFinite(now) ? now : Date.now(),
    turnsEvaluated: 0,
  };
}

/** True while the goal has neither been achieved nor exhausted its turn ceiling. */
export function isGoalActive(goal) {
  return Boolean(
    goal
    && typeof goal === 'object'
    && typeof goal.condition === 'string'
    && goal.condition.trim()
    && !goal.achievedAt
    && !goal.exhaustedAt,
  );
}

/** True when the goal is active and not paused, so turn-end evaluation may spend turns. */
export function isGoalRunning(goal) {
  return isGoalActive(goal) && !goal.pausedAt;
}

export function goalStatus(goal) {
  if (!goal || typeof goal !== 'object' || typeof goal.condition !== 'string' || !goal.condition.trim()) return 'none';
  if (goal.achievedAt) return 'achieved';
  if (goal.exhaustedAt) return 'exhausted';
  if (goal.pausedAt) return 'paused';
  return 'running';
}

/**
 * Pause an active goal, preserving condition, turnsEvaluated, lastReason, and tokensSpent.
 */
export function pauseGoal(goal, { now = Date.now(), reason } = {}) {
  if (!isGoalActive(goal)) return goal ? normalizeGoalState(goal) : null;
  const next = {
    ...goal,
    pausedAt: positiveInt(goal.pausedAt) ?? (Number.isFinite(now) ? now : Date.now()),
  };
  if (typeof reason === 'string' && reason.trim()) next.lastReason = reason.trim();
  delete next.evalFailures;
  return next;
}

/**
 * Resume a paused active goal, clearing pausedAt and transient evalFailures
 * while preserving condition, turnsEvaluated, lastReason, and tokensSpent.
 */
export function resumeGoal(goal) {
  if (!isGoalActive(goal)) return goal ? normalizeGoalState(goal) : null;
  const next = { ...goal };
  delete next.pausedAt;
  delete next.evalFailures;
  return next;
}

/** Clear the goal completely. */
export function clearGoal() {
  return null;
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.text === 'string') return message.text.trim();
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === 'toolCall' && typeof block.name === 'string') {
      const argSummary = block.arguments && typeof block.arguments === 'object'
        ? JSON.stringify(block.arguments).slice(0, 160)
        : '';
      parts.push(`[toolCall ${block.name}${argSummary ? ` ${argSummary}` : ''}]`);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Build a tail-budgeted transcript excerpt from either Pi session messages
 * (`user`, `assistant`, `toolResult`) or simple `{ role, text }` records.
 */
export function buildGoalTranscript(messages, budget = DEFAULT_TRANSCRIPT_BUDGET) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const maxChars = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : DEFAULT_TRANSCRIPT_BUDGET;
  const lines = [];
  let used = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    let roleLabel = String(msg.role ?? 'message');
    if (msg.role === 'toolResult') {
      const name = typeof msg.toolName === 'string' && msg.toolName ? msg.toolName : 'tool';
      roleLabel = msg.isError ? `tool(${name}, error)` : `tool(${name})`;
    }
    const line = `${roleLabel}: ${text}`;
    const sep = lines.length ? 2 : 0;
    if (used + sep + line.length > maxChars) {
      if (lines.length === 0) {
        // Keep the newest message's tail if a single message exceeds the budget.
        const prefix = `${roleLabel}: [truncated] `;
        const keep = Math.max(0, maxChars - prefix.length);
        lines.unshift(keep > 0 ? `${prefix}${text.slice(-keep)}` : line.slice(0, maxChars));
      } else {
        lines.unshift('[earlier turns omitted]');
      }
      break;
    }
    lines.unshift(line);
    used += sep + line.length;
  }

  return lines.join('\n\n');
}

/**
 * Build the independent evaluator prompt. The evaluator sees ONLY the stated
 * condition and transcript excerpt and must reply with strict JSON.
 */
export function buildGoalEvaluatorPrompt(goal, transcriptExcerpt) {
  const condition = typeof goal === 'string' ? goal.trim() : String(goal?.condition ?? '').trim();
  const transcript = typeof transcriptExcerpt === 'string' && transcriptExcerpt.trim()
    ? transcriptExcerpt.trim()
    : '(no transcript yet)';
  return [
    'You are judging whether a stated condition has been met, based ONLY on the transcript below.',
    'You cannot run commands, read files, or check anything yourself. If the transcript does not',
    'demonstrate the condition, the answer is no — even if it seems likely to be true.',
    '',
    `CONDITION: ${condition}`,
    '',
    'TRANSCRIPT:',
    transcript,
    '',
    'Answer with a single line of JSON and nothing else:',
    '{"met": true|false, "reason": "<one sentence, max 200 chars>"}',
    '',
    'If met is false, the reason is read as guidance for the next turn, so say what is still missing.',
  ].join('\n');
}

/**
 * Decide the next action for a goal after an independent evaluator verdict.
 * Returns `{ action: 'continue' | 'achieved' | 'exhausted' | 'retry' | 'paused' | 'none', ... }`.
 */
export function decideNextGoalAction(goal, verdict) {
  if (!isGoalRunning(goal)) return { action: 'none' };

  if (isVerdictUnavailable(verdict)) {
    const reason = typeof verdict?.reason === 'string' && verdict.reason.trim()
      ? verdict.reason.trim()
      : UNAVAILABLE_VERDICT.reason;
    const attempt = (nonNegativeInt(goal.evalFailures) ?? 0) + 1;
    if (attempt > MAX_EVAL_RETRIES) {
      return {
        action: 'paused',
        reason: `Paused: the evaluator could not judge the goal after ${MAX_EVAL_RETRIES} retries (${reason}). Resume the goal to check again.`,
      };
    }
    return {
      action: 'retry',
      reason,
      attempt,
      delayMs: evalRetryDelayMs(attempt),
    };
  }

  const reason = typeof verdict.reason === 'string' && verdict.reason.trim()
    ? verdict.reason.trim()
    : verdict.met ? 'Condition met.' : 'Not met yet.';

  if (verdict.met) {
    return { action: 'achieved', reason };
  }

  const evaluated = nonNegativeInt(goal.turnsEvaluated) ?? 0;
  if (evaluated + 1 >= MAX_GOAL_TURNS) {
    return {
      action: 'exhausted',
      reason: `Stopped after ${MAX_GOAL_TURNS} goal turns without meeting the condition. Last check: ${reason}`,
    };
  }

  return {
    action: 'continue',
    reason,
    nextTurnGuidance: [
      '<system-reminder>',
      `You are working toward this goal: ${goal.condition}`,
      `A separate evaluator judged the goal not yet met: ${reason}`,
      'Continue from where you left off. Do not repeat work already done, and make the evidence for the',
      'condition visible in your output so it can be judged.',
      '</system-reminder>',
    ].join('\n'),
  };
}

/** Fold a `decideNextGoalAction` decision back into an immutable `GoalState`. */
export function applyGoalDecision(goal, decision, { tokensThisTurn = 0, now = Date.now() } = {}) {
  if (!goal || typeof goal !== 'object') return null;
  if (!decision || decision.action === 'none') return { ...goal };

  const timestamp = Number.isFinite(now) ? now : Date.now();
  const addedTokens = Number.isFinite(tokensThisTurn) && tokensThisTurn > 0 ? Math.floor(tokensThisTurn) : 0;

  if (decision.action === 'retry') {
    // Evaluator-only retry: no worker turn was judged or spent.
    return {
      ...goal,
      evalFailures: decision.attempt,
      lastReason: decision.reason,
    };
  }

  if (decision.action === 'paused') {
    const paused = {
      ...goal,
      pausedAt: timestamp,
      lastReason: decision.reason,
    };
    delete paused.evalFailures;
    return paused;
  }

  const next = {
    ...goal,
    turnsEvaluated: (nonNegativeInt(goal.turnsEvaluated) ?? 0) + 1,
    tokensSpent: (nonNegativeInt(goal.tokensSpent) ?? 0) + addedTokens,
    lastReason: decision.reason,
  };
  delete next.evalFailures;
  delete next.pausedAt;

  if (decision.action === 'achieved') {
    next.achievedAt = timestamp;
    delete next.exhaustedAt;
  } else if (decision.action === 'exhausted') {
    next.exhaustedAt = timestamp;
    delete next.achievedAt;
  }
  return next;
}

/**
 * Evaluate a goal strictly through the independent toolModel evaluator
 * (`evaluateWithToolModel` or caller-bound `evaluateVerdict` wrapping it).
 */
export async function evaluateGoalWithToolModel({
  goal,
  messages,
  transcript,
  modelRegistry,
  toolModelSpec = null,
  evaluateVerdict,
  signal,
  trace,
  budget = DEFAULT_TRANSCRIPT_BUDGET,
}) {
  const excerpt = typeof transcript === 'string' ? transcript : buildGoalTranscript(messages, budget);
  const prompt = buildGoalEvaluatorPrompt(goal, excerpt);
  if (typeof evaluateVerdict === 'function') {
    return evaluateVerdict({ prompt, signal, taskName: 'goal_evaluate' });
  }
  return evaluateWithToolModel({
    modelRegistry,
    toolModelSpec,
    prompt,
    signal,
    trace,
    taskName: 'goal_evaluate',
  });
}

/** Normalize a persisted/untrusted goal object, returning null if cleared or invalid. */
export function normalizeGoalState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const condition = typeof raw.condition === 'string' ? raw.condition.trim().slice(0, MAX_CONDITION_LENGTH) : '';
  if (!condition) return null;
  const out = {
    condition,
    setAt: positiveInt(raw.setAt) ?? Date.now(),
    turnsEvaluated: nonNegativeInt(raw.turnsEvaluated) ?? 0,
  };
  if (typeof raw.lastReason === 'string' && raw.lastReason.trim()) out.lastReason = raw.lastReason.trim();
  const tokensSpent = nonNegativeInt(raw.tokensSpent);
  if (tokensSpent !== undefined) out.tokensSpent = tokensSpent;
  const achievedAt = positiveInt(raw.achievedAt);
  if (achievedAt !== undefined) out.achievedAt = achievedAt;
  const exhaustedAt = positiveInt(raw.exhaustedAt);
  if (exhaustedAt !== undefined && achievedAt === undefined) out.exhaustedAt = exhaustedAt;
  const pausedAt = positiveInt(raw.pausedAt);
  if (pausedAt !== undefined && achievedAt === undefined && exhaustedAt === undefined) out.pausedAt = pausedAt;
  const evalFailures = positiveInt(raw.evalFailures);
  if (evalFailures !== undefined && achievedAt === undefined && exhaustedAt === undefined && pausedAt === undefined) {
    out.evalFailures = evalFailures;
  }
  return out;
}

/** Persist goal state (or cleared null) to the session log via SessionManager.appendCustomEntry. */
export function persistGoalEntry(sessionManager, goal) {
  if (typeof sessionManager?.appendCustomEntry !== 'function') return null;
  const normalized = normalizeGoalState(goal);
  sessionManager.appendCustomEntry(GOAL_CUSTOM_ENTRY_TYPE, { goal: normalized });
  return normalized;
}

/** Restore the latest persisted goal state from a SessionManager branch. */
export function restoreGoalFromSessionManager(sessionManager) {
  const entries = sessionManager?.getBranch?.();
  if (!Array.isArray(entries)) return null;
  let restored = null;
  for (const entry of entries) {
    if (entry?.type !== 'custom' || entry.customType !== GOAL_CUSTOM_ENTRY_TYPE) continue;
    const data = entry.data;
    if (data && typeof data === 'object' && Object.hasOwn(data, 'goal')) {
      restored = normalizeGoalState(data.goal);
    } else {
      restored = normalizeGoalState(data);
    }
  }
  return restored;
}
