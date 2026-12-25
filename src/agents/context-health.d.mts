import type {ContextHealth} from '../usage.ts';
import type {AgentEvent} from './contract.ts';
export const MAX_WIRE_RATIO: number;
export const MIN_ESTIMATE_FOR_WIRE_RATIO: number;
export function modelTokenizerFamily(model: string | null | undefined): string;
export function isCrossModelFamily(prevModel: string | null | undefined, nextModel: string | null | undefined): boolean;
export function wireToEstimateRatio(measuredTokens: number, estimatedTokens: number): number;
export function contextInstanceId(backend: string, identity: unknown): string | null;
export class ContextObservations {
 states: Map<string,{sequence:number;generation:number;model:string|null}>;
 transitions: Map<string,{previousModel:string|null;model:string|null;crossModelFamily:boolean;generation:number}>;
 event(agent:{id:string;discoveryIdentity():unknown},sessionId:string,turnId:string,model:string|null,values?:Partial<ContextHealth>,invalidate?:boolean):AgentEvent;
 lastTransition(sessionId: string): {previousModel:string|null;model:string|null;crossModelFamily:boolean;generation:number} | null;
}
