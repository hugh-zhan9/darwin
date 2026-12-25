import {createHash} from 'node:crypto';
import {contextHealth} from '../usage.ts';

export const MAX_WIRE_RATIO = 3;
export const MIN_ESTIMATE_FOR_WIRE_RATIO = 8_000;

/**
 * Coarse tokenizer family for a model identifier so cross-family switches
 * (e.g. Gemini -> Claude on CJK/logs) never reuse stale stored token counts
 * or wire/estimate ratios.
 */
export function modelTokenizerFamily(model) {
  const raw = typeof model === 'string' ? model.trim() : '';
  if (!raw) return '';
  const afterColon = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw;
  const firstSlash = afterColon.indexOf('/');
  const modelPart = firstSlash >= 0 ? afterColon.slice(firstSlash + 1) : afterColon;
  const lastSlash = modelPart.lastIndexOf('/');
  const leaf = (lastSlash >= 0 ? modelPart.slice(lastSlash + 1) : modelPart).toLowerCase();
  const fullModel = modelPart.toLowerCase();
  const classify = (s, allowShortOpenAi) => {
    if (!s) return '';
    if (s.includes('claude')) return 'claude';
    if (s.includes('gemini')) return 'gemini';
    if (s.includes('deepseek')) return 'deepseek';
    if (s.includes('qwen')) return 'qwen';
    if (s.includes('glm')) return 'glm';
    if (s.includes('gpt-') || s.includes('codex') || (allowShortOpenAi && /^o[134](?:$|[._-])/.test(s))) return 'openai';
    return '';
  };
  return classify(leaf, true) || (fullModel !== leaf ? classify(fullModel, false) : '');
}

export function isCrossModelFamily(prevModel, nextModel) {
  const pf = modelTokenizerFamily(prevModel);
  const nf = modelTokenizerFamily(nextModel);
  return pf !== '' && nf !== '' && pf !== nf;
}

/**
 * Clamped provider-wire to heuristic-estimate ratio (>= 1, capped at MAX_WIRE_RATIO).
 * Returns 1 when below MIN_ESTIMATE_FOR_WIRE_RATIO to ignore short-turn noise.
 */
export function wireToEstimateRatio(measuredTokens, estimatedTokens) {
  if (!Number.isFinite(measuredTokens) || measuredTokens <= 0) return 1;
  if (!Number.isFinite(estimatedTokens) || estimatedTokens < MIN_ESTIMATE_FOR_WIRE_RATIO) return 1;
  const ratio = measuredTokens / estimatedTokens;
  return Number.isFinite(ratio) && ratio > 1 ? Math.min(ratio, MAX_WIRE_RATIO) : 1;
}

export function contextInstanceId(backend,identity) {
  if(!identity)return null;
  const key=identity.kind==='connection'?[backend,'connection',identity.socketPath]:[backend,identity.kind,identity.executable,identity.profileRoot];
  return key.every(x=>typeof x==='string'&&x)?createHash('sha256').update(JSON.stringify(key)).digest('hex'):null;
}
// Each adapter serializes observations in its native event order. A generation
// invalidation is emitted immediately, before an asynchronous statistics request.
export class ContextObservations {
  states=new Map();
  transitions=new Map();
  event(agent,sessionId,turnId,model,values={},invalidate=false) {
    const old=this.states.get(sessionId)??{sequence:0,generation:0,model};
    const crossModelFamily=old.model!==model&&isCrossModelFamily(old.model,model);
    const generation=old.generation+(invalidate||old.model!==model?1:0);
    const next={sequence:old.sequence+1,generation,model};this.states.set(sessionId,next);
    this.transitions.set(sessionId,{previousModel:old.model,model,crossModelFamily,generation});
    if(this.states.size>2000){
      const evicted=this.states.keys().next().value;
      this.states.delete(evicted);
      this.transitions.delete(evicted);
    }
    return {type:'contextHealth',sessionId,runId:turnId,contextHealth:contextHealth({...values,sessionId,turnId,model,instanceId:contextInstanceId(agent.id,agent.discoveryIdentity()),sequence:next.sequence,compactionGeneration:generation})};
  }
  lastTransition(sessionId) {
    return this.transitions.get(sessionId)??null;
  }
}
