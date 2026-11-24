import { randomUUID } from 'node:crypto';

const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const BAD = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const bounded = (s,n) => typeof s==='string' && !!s.trim() && Buffer.byteLength(s)<=n && !BAD.test(s);
function fail(code,message) { throw Object.assign(new Error(message), { code }); }
function shape(value, keys) {
  return value && Object.getPrototypeOf(value)===Object.prototype &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}

/** Host-only adapter, one per turn. Only propose() is suitable to wrap as a model tool.
 * The host supplies real operator I/O and fresh tracked-file verification.
 * Guard later effects at the host. This is a veto, not edit/tool authorization.
 */
export function createDarwinObjectionAction({records,sessionId,turnId,signal,confirm,currentDigest}) {
  if (!ID.test(sessionId??'') || !ID.test(turnId??'') || !signal ||
      typeof confirm!=='function' || typeof currentDigest!=='function') {
    fail('invalid_objection_context','且慢需要本地会话、轮次、证据校验和操作者入口。');
  }
  const observed=new Map();
  let gate='open', used=false;
  function assertCanContinue() {
    signal.throwIfAborted();
    if (gate!=='open') fail('objection_gate_closed','当前轮次因且慢暂停或结束。');
  }
  function observe(action, {fact,result}={}) {
    assertCanContinue();
    if (observed.size>=24 || !bounded(fact?.path,240) || !DIGEST.test(fact.digest??'')) return;
    let type,line;
    if (action==='read' && Number.isSafeInteger(fact.from) && fact.from>0 &&
        result?.path===fact.path && result.digest===fact.digest &&
        result.from===fact.from && result.totalLines>=fact.from && result.excerpt?.trim()) {
      type='tracked-read'; line=fact.from;
    } else if (action==='check' && fact.profile==='node-syntax/v1' && fact.outcome==='fail' &&
        Number.isSafeInteger(fact.line) && fact.line>0) {
      type='failed-syntax'; line=fact.line;
    } else return;
    const evidenceId=randomUUID();
    observed.set(evidenceId,{type,line,path:fact.path,digest:fact.digest});
    return evidenceId;
  }
  async function propose(input) {
    assertCanContinue();
    if (used) fail('objection_already_used','当前轮次已提出一项且慢。');
    if (!shape(input,['evidenceId','proposedAction','risk','whatWouldChange']) ||
        !bounded(input.proposedAction,600) || !bounded(input.risk,1000) || !bounded(input.whatWouldChange,600)) {
      fail('invalid_objection','且慢须绑定证据和一项明确的待决事项。');
    }
    const fact=observed.get(input.evidenceId);
    if (!fact) fail('objection_evidence_unavailable','证据未在本轮观察。');
    // Once a real observation is cited, do not fall back to ordinary tool
    // approval if that observation no longer holds.
    gate='stopped';
    if (currentDigest(fact.path)!==fact.digest)
      fail('objection_evidence_stale','且慢证据已改变或不再被跟踪；本轮未继续。');
    const decisionId=randomUUID();
    const source=JSON.stringify({format:'turn-observation/v1', sessionId,turnId,evidenceId:input.evidenceId,type:fact.type});
    const finding=JSON.stringify({path:fact.path,digest:fact.digest,line:fact.line});
    const row=records.add('objection',{decisionId, proposedAction:input.proposedAction, risk:input.risk,
      whatWouldChange:input.whatWouldChange, evidence:{source,finding}});
    used=true; gate='pending';
    let answer;
    try {
      answer=await confirm(Object.freeze({recordId:row.id,revision:row.revision,decisionId,sessionId,turnId,
        proposedAction:row.data.proposedAction,risk:row.data.risk,whatWouldChange:row.data.whatWouldChange,
        evidence:Object.freeze({...fact})}));
      signal.throwIfAborted();
      if (!shape(answer,['recordId','revision','decisionId','choice','reason']) ||
          answer.recordId!==row.id || answer.revision!==row.revision || answer.decisionId!==decisionId ||
          !['continue','stop'].includes(answer.choice) || !bounded(answer.reason,900)) {
        fail('objection_operator_required','缺少匹配这项且慢的操作者回复，当前轮次不继续。');
      }
      if (answer.choice==='continue' && currentDigest(fact.path)!==fact.digest) {
        fail('objection_evidence_unavailable','等待期间证据已改变，当前轮次不继续。');
      }
      records.resolveObjection(row.id,row.revision,{decisionId,
        disposition:answer.choice==='continue'?'proceed':'decline',reason:answer.reason});
      gate=answer.choice==='continue'?'open':'stopped';
      return {outcome:answer.choice,recordId:row.id};
    } catch (error) { gate='stopped'; throw error; }
  }
  return Object.freeze({observe,propose,assertCanContinue});
}
