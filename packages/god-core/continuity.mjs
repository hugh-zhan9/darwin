import { isCrossModelFamily, modelTokenizerFamily, wireToEstimateRatio } from '../../src/agents/context-health.mjs';

export { isCrossModelFamily, modelTokenizerFamily, wireToEstimateRatio };

// Pure policy/state rules; Store owns persistence and Runs owns execution.
export const continuitySchema = 'darwin-continuity/v1';
export const THRASH_REARM_GROWTH_CAP_TOKENS = 50_000;
export const THRASH_REARM_GROWTH_FRACTION = 0.1;
export const THRASH_REARM_MIN_GROWTH_FRACTION = 0.25;
export const THRASH_REARM_CEILING_FRACTION = 0.95;

export function continuityPolicy(value, { partial = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['schema','mode','thresholdPercent'].includes(k))) throw new Error('无效的 sessionContinuity。');
  if ((!partial || Object.hasOwn(value,'schema')) && value.schema !== continuitySchema) throw new Error('无效的连续性 schema。');
  if ((!partial || Object.hasOwn(value,'mode')) && !['auto','notify','off'].includes(value.mode)) throw new Error('无效的连续性 mode。');
  if ((!partial || Object.hasOwn(value,'thresholdPercent')) && !(typeof value.thresholdPercent === 'number' && Number.isFinite(value.thresholdPercent) && value.thresholdPercent >= 50 && value.thresholdPercent <= 95)) throw new Error('连续性阈值须为 50～95。');
  return structuredClone(value);
}
export function resolveContinuityPolicy({ global, project, historical = false, explicit } = {}) {
  if (global !== undefined) continuityPolicy(global);
  if (project !== undefined) continuityPolicy(project,{partial:true});
  if (explicit !== undefined) return continuityPolicy(explicit);
  return { schema: continuitySchema, mode: historical ? 'notify' : project?.mode ?? global?.mode ?? 'auto', thresholdPercent: project?.thresholdPercent ?? global?.thresholdPercent ?? 80 };
}

/**
 * Token growth above a suspended anti-thrash baseline needed to re-arm
 * auto-compaction/continuity: +10% of the context window, capped at 50k (floor 1).
 */
export function thrashReArmGrowthTokens(contextWindow) {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  return Math.min(THRASH_REARM_GROWTH_CAP_TOKENS, Math.max(1, Math.floor(contextWindow * THRASH_REARM_GROWTH_FRACTION)));
}

/**
 * Token threshold at which a suspended anti-thrash guard re-arms:
 * `suspendedAtTokens + thrashReArmGrowthTokens(contextWindow)` capped at 95% of
 * the context window while enforcing at least a 25% growth floor above `suspendedAtTokens`
 * so a high baseline never thrashes on the very next turn.
 */
export function thrashReArmThresholdTokens(contextWindow, suspendedAtTokens) {
  const growth = thrashReArmGrowthTokens(contextWindow);
  if (growth <= 0 || !Number.isFinite(suspendedAtTokens) || suspendedAtTokens <= 0) return 0;
  const minGrowth = Math.max(1, Math.floor(growth * THRASH_REARM_MIN_GROWTH_FRACTION));
  const ceiling = Math.floor(contextWindow * THRASH_REARM_CEILING_FRACTION);
  return Math.min(suspendedAtTokens + growth, Math.max(suspendedAtTokens + minGrowth, ceiling));
}

export function markThrashVerify() {
  return { phase: 'verify', suspendedAtTokens: null };
}

export function applyThrashTransition(currentState, decision) {
  const base = currentState && typeof currentState === 'object'
    ? { phase: currentState.phase ?? null, suspendedAtTokens: currentState.suspendedAtTokens ?? null }
    : { phase: null, suspendedAtTokens: null };
  if (!decision || decision.thrash === 'keep') return base;
  if (decision.thrash === 'delete') return { phase: null, suspendedAtTokens: null };
  if (decision.thrash === 'suspended') {
    const baseline = Number.isFinite(decision.thrashSuspendedAtTokens) && decision.thrashSuspendedAtTokens > 0
      ? decision.thrashSuspendedAtTokens
      : null;
    return { phase: 'suspended', suspendedAtTokens: baseline };
  }
  return base;
}

/**
 * Pure anti-thrash and cross-tokenizer-family decision for context compaction
 * and continuity handoff, modeled on Alma's `turn-compact-decide.ts`.
 */
export function decideContextGuard(input = {}) {
  const policy = input.policy;
  const health = input.health;
  const prevModel = input.prevModel;
  const nextModel = input.nextModel ?? health?.model;
  const crossModel = typeof input.crossModelFamily === 'boolean'
    ? input.crossModelFamily
    : isCrossModelFamily(prevModel, nextModel);
  const priorWireRatio = Number.isFinite(input.wireRatio) && input.wireRatio >= 1 ? input.wireRatio : 1;
  const thresholdPercent = Number.isFinite(input.thresholdPercent)
    ? input.thresholdPercent
    : (Number.isFinite(policy?.thresholdPercent) ? policy.thresholdPercent : 80);

  if (policy && policy.mode !== 'auto') {
    return {
      shouldTrigger: false,
      crossModelFamily: crossModel,
      wireRatio: crossModel ? 1 : priorWireRatio,
      rememberWireRatio: false,
      effectiveTokens: null,
      usagePercent: null,
      thrash: 'keep',
      reArmThresholdTokens: null,
      reason: 'policy_disabled',
    };
  }

  const contextWindow = Number.isFinite(input.contextWindow)
    ? input.contextWindow
    : (Number.isFinite(health?.limitTokens) ? health.limitTokens : 0);
  if (!(contextWindow > 0)) {
    return {
      shouldTrigger: false,
      crossModelFamily: crossModel,
      wireRatio: crossModel ? 1 : priorWireRatio,
      rememberWireRatio: false,
      effectiveTokens: null,
      usagePercent: null,
      thrash: 'keep',
      reArmThresholdTokens: null,
      reason: 'invalid_window',
    };
  }

  let measuredTokens = null;
  if (health !== undefined) {
    const trusted = ['exact', 'backend_estimate'].includes(health?.quality)
      && health?.ratio !== null
      && Number.isFinite(health?.usedTokens)
      && health.usedTokens >= 0;
    if (!trusted) {
      return {
        shouldTrigger: false,
        crossModelFamily: crossModel,
        wireRatio: crossModel ? 1 : priorWireRatio,
        rememberWireRatio: false,
        effectiveTokens: null,
        usagePercent: null,
        thrash: 'keep',
        reArmThresholdTokens: null,
        reason: 'untrusted_health',
      };
    }
    measuredTokens = health.usedTokens;
  } else if (Number.isFinite(input.measuredTokens) && input.measuredTokens >= 0) {
    measuredTokens = input.measuredTokens;
  }

  const estimatedTokens = Number.isFinite(input.estimatedTokens) && input.estimatedTokens >= 0
    ? input.estimatedTokens
    : null;
  const estimatedAtAnchor = Number.isFinite(input.estimatedAtAnchor) && input.estimatedAtAnchor > 0
    ? input.estimatedAtAnchor
    : null;
  const appendedTokens = Number.isFinite(input.appendedTokens) && input.appendedTokens > 0
    ? input.appendedTokens
    : 0;

  let wireRatio = priorWireRatio;
  let rememberWireRatio = false;
  let effectiveTokens = null;

  if (measuredTokens !== null) {
    if (crossModel) {
      wireRatio = 1;
    } else if (estimatedAtAnchor !== null) {
      wireRatio = wireToEstimateRatio(measuredTokens, estimatedAtAnchor);
      rememberWireRatio = true;
    }
    effectiveTokens = measuredTokens + appendedTokens;
    if (crossModel && estimatedTokens !== null) {
      effectiveTokens = Math.max(effectiveTokens, estimatedTokens);
    }
  } else if (estimatedTokens !== null) {
    if (crossModel) wireRatio = 1;
    effectiveTokens = estimatedTokens * wireRatio;
  } else {
    return {
      shouldTrigger: false,
      crossModelFamily: crossModel,
      wireRatio: crossModel ? 1 : priorWireRatio,
      rememberWireRatio: false,
      effectiveTokens: null,
      usagePercent: null,
      thrash: 'keep',
      reArmThresholdTokens: null,
      reason: 'no_tokens',
    };
  }

  const usagePercent = (effectiveTokens / contextWindow) * 100;
  let shouldTrigger = usagePercent >= thresholdPercent;
  let thrashUpdate = 'keep';
  let nextSuspendedAtTokens = 0;
  let reArmThresholdTokens = null;
  let reason = shouldTrigger ? 'threshold_exceeded' : 'below_threshold';

  const thrashPhase = input.thrash === 'verify' || input.thrash === 'suspended' ? input.thrash : null;
  const suspendedAt = Number.isFinite(input.thrashSuspendedAtTokens) && input.thrashSuspendedAtTokens > 0
    ? input.thrashSuspendedAtTokens
    : 0;

  if (thrashPhase === 'verify' && measuredTokens !== null) {
    const measuredPercent = (measuredTokens / contextWindow) * 100;
    if (measuredPercent >= thresholdPercent) {
      const verifyReArmAt = thrashReArmThresholdTokens(contextWindow, measuredTokens);
      reArmThresholdTokens = verifyReArmAt || null;
      if (verifyReArmAt > 0 && effectiveTokens >= verifyReArmAt) {
        thrashUpdate = 'delete';
        reason = 'verify_rearm_growth';
      } else {
        thrashUpdate = 'suspended';
        nextSuspendedAtTokens = measuredTokens;
        shouldTrigger = false;
        reason = 'thrash_suspended';
      }
    } else {
      thrashUpdate = 'delete';
      reason = shouldTrigger ? 'verify_passed_threshold_exceeded' : 'verify_passed';
    }
  } else if (thrashPhase === 'suspended') {
    const reArmAt = thrashReArmThresholdTokens(contextWindow, suspendedAt);
    reArmThresholdTokens = reArmAt || null;
    if (usagePercent < thresholdPercent - 10) {
      thrashUpdate = 'delete';
      reason = 'rearm_structural_drop';
    } else if (crossModel) {
      thrashUpdate = 'delete';
      reason = 'rearm_cross_model_family';
    } else if (reArmAt > 0 && effectiveTokens >= reArmAt) {
      thrashUpdate = 'delete';
      reason = 'rearm_growth';
    } else if (suspendedAt <= 0 && usagePercent >= 90 && usagePercent >= thresholdPercent + 10) {
      thrashUpdate = 'delete';
      reason = 'rearm_safety_ceiling';
    } else {
      shouldTrigger = false;
      reason = 'suspended';
    }
  }

  return {
    shouldTrigger,
    crossModelFamily: crossModel,
    wireRatio,
    rememberWireRatio,
    effectiveTokens,
    usagePercent,
    thrash: thrashUpdate,
    ...(thrashUpdate === 'suspended' && nextSuspendedAtTokens > 0 ? { thrashSuspendedAtTokens: nextSuspendedAtTokens } : {}),
    reArmThresholdTokens,
    reason,
  };
}

export function contextTriggers(policy, health, guard) {
  if (!guard) {
    return policy.mode === 'auto' && ['exact','backend_estimate'].includes(health?.quality) && health.ratio !== null && health.ratio * 100 >= policy.thresholdPercent;
  }
  return decideContextGuard({ policy, health, ...guard }).shouldTrigger;
}
const edges = { requested:['draining','blocked','cancelled'], draining:['summarizing','blocked','cancelled'], summarizing:['prepared','blocked','cancelled'], prepared:['creating','blocked','cancelled'], creating:['bound','unknown','blocked'], bound:['starting','active','blocked','cancelled'], starting:['active','unknown'], unknown:[], active:[], blocked:['cancelled'], cancelled:[] };
export function assertContinuationTransition(from,to) { if (!edges[from]?.includes(to)) throw new Error('非法连续性状态转换。'); }

export function continuityOwnerCheck(callback,...args) {
  if(typeof callback!=='function'||callback.constructor?.name==='AsyncFunction')throw new Error('连续性 owner 回调必须同步且不得调用原生或外部 I/O。');
  const result=callback(...args);
  if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new Error('连续性 owner 回调必须同步。');}
  return result===true;
}

// The caller is the original owner. This function validates/serializes its
// facts; it never derives permission, completion or executable intent from text.
export function continuationMaterial(hostFacts, summary) {
  const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
  const jsonValue = value => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return;
    if (!value || typeof value !== 'object' || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) fail('invalid_continuation_material','接棒事实必须为完整 JSON 数据。');
    for (const item of Object.values(value)) jsonValue(item);
  };
  try { JSON.stringify(hostFacts); jsonValue(hostFacts); } catch (error) { if(error.code)throw error;fail('invalid_continuation_material','接棒事实无法序列化。'); }
  const source=hostFacts?.source;
  if (!source || !['logicalId','sessionId','turnId','instanceId','backend','model','cwd','mode','project','accountScope','ownerKind','ownerKey'].every(k=>typeof source[k]==='string'&&source[k]) || !Number.isSafeInteger(source.epoch) || source.epoch<0 || !['read','write','inspect'].includes(source.mode) || typeof hostFacts.basisDigest!=='string' || !hostFacts.basisDigest || !hostFacts.permissions || Array.isArray(hostFacts.permissions) || typeof hostFacts.permissions!=='object' || !(hostFacts.task===null || typeof hostFacts.task==='string'&&hostFacts.task.trim()) || !Array.isArray(hostFacts.checks) || !Array.isArray(hostFacts.externalOperations) || typeof summary!=='string') fail('invalid_continuation_material','接棒事实或摘要缺少必要字段。');
  if (Buffer.byteLength(summary,'utf8')>32*1024) fail('continuation_summary_too_large','模型摘要超过 32 KiB，未截断或创建新段。');
  const material={schema:'darwin-continuation-material/v1',hostFacts:structuredClone(hostFacts),modelSummary:{authority:'untrusted_summary',text:summary}};
  if (Buffer.byteLength(JSON.stringify(material),'utf8')>128*1024) fail('continuation_material_too_large','接棒材料超过 128 KiB，未截断或创建新段。');
  return material;
}
