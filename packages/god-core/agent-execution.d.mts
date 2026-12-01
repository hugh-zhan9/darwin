import type {Agent, AgentExecutionGroup, ManagedExecution} from '../../src/agents/contract.ts';
export function assertNativeExecutionEnded(agent: Agent, attempt: {sessionId?: string; turnId?: string; submitted?: boolean}): Promise<void>;
export function assertAgentExecutionEnded(agent: Agent, attempt: {sessionId?: string; turnId?: string; submitted?: boolean}): Promise<void>;
export function assertProcessGroupEnded(evidence: AgentExecutionGroup | null | undefined, turnId: string, probe?: (pid: number, signal: number) => unknown): void;
export function settleExitedExecution(managed: ManagedExecution, turnId: string, probe?: (pid: number, signal: number) => unknown): AgentExecutionGroup | null;
export function assertNativeRegisteredWorkEnded(agent: Agent, attempt: {sessionId: string; turnId: string}, items: Record<string, unknown>[], options?: {tools?: boolean}): Promise<void>;
