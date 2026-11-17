// Pure policy/state rules; Store owns persistence and Runs owns execution.
export const continuitySchema = 'darwin-continuity/v1';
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
export function contextTriggers(policy, health) {
  return policy.mode === 'auto' && ['exact','backend_estimate'].includes(health?.quality) && health.ratio !== null && health.ratio * 100 >= policy.thresholdPercent;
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
