import type {ContextHealth} from '../usage.ts';
import type {AgentEvent} from './contract.ts';
export function contextInstanceId(backend: string, identity: unknown): string | null;
export class ContextObservations {
 states: Map<string,{sequence:number;generation:number;model:string|null}>;
 event(agent:{id:string;discoveryIdentity():unknown},sessionId:string,turnId:string,model:string|null,values?:Partial<ContextHealth>,invalidate?:boolean):AgentEvent;
}
