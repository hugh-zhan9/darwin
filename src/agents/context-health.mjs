import {createHash} from 'node:crypto';
import {contextHealth} from '../usage.ts';
export function contextInstanceId(backend,identity) {
  if(!identity)return null;
  const key=identity.kind==='connection'?[backend,'connection',identity.socketPath]:[backend,identity.kind,identity.executable,identity.profileRoot];
  return key.every(x=>typeof x==='string'&&x)?createHash('sha256').update(JSON.stringify(key)).digest('hex'):null;
}
// Each adapter serializes observations in its native event order. A generation
// invalidation is emitted immediately, before an asynchronous statistics request.
export class ContextObservations {
  states=new Map();
  event(agent,sessionId,turnId,model,values={},invalidate=false) {
    const old=this.states.get(sessionId)??{sequence:0,generation:0,model};
    const generation=old.generation+(invalidate||old.model!==model?1:0);
    const next={sequence:old.sequence+1,generation,model};this.states.set(sessionId,next);
    if(this.states.size>2000)this.states.delete(this.states.keys().next().value);
    return {type:'contextHealth',sessionId,runId:turnId,contextHealth:contextHealth({...values,sessionId,turnId,model,instanceId:contextInstanceId(agent.id,agent.discoveryIdentity()),sequence:next.sequence,compactionGeneration:generation})};
  }
}
