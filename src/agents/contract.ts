/** Adapter contract. IDs are backend-scoped; native protocol requests never reach Gateway. */
export type AgentInput = { type: 'text'; text: string } | { type: 'image'; url: string };
export type AgentTurn = { id: string; status: string; items: { type: 'agentMessage'; text: string }[]; error?: { message: string } };
export type AgentSession = { id: string; cwd: string; status: { type: string }; turns?: AgentTurn[]; preview?: string; name?: string; model?: string | null; reasoningEffort?: string | null; updatedAt?: number };
export type AgentEvent = { type: 'message' | 'progress' | 'completed' | 'requestResolved' | 'disconnected' | 'reconnected' | 'usage' | 'contextHealth'; contextHealth?: import('../usage.ts').ContextHealth; usage?: import('../usage.ts').Usage; sessionId?: string; runId?: string; text?: string; status?: string; error?: { message: string; code?: string }; requestId?: string | number };
export type Interaction = { isCurrent?: () => boolean; id: string | number; sessionId: string; runId?: string; kind: 'approval' | 'question'; details: unknown; questions?: { id: string; question: string }[]; canApprove: boolean };
export type Answer = { decision: 'approve' | 'deny' | 'answer'; answers?: Record<string, string[]> };
/** Host-owned durable evidence, provided on reads/recovery as well as live turns.
 * persist replaces the full record synchronously, including during stop/cleanup;
 * it is called before native spawn/acceptance and must not call back into agent.read.
 * exitedStatus is the known result while the group outlived the closure check.
 */
export type OperatorDisposition = {
  actor: string;
  reason: string;
  acknowledgedAt: number;
  processGroupId: number;
  processGroupProbe: 'ESRCH';
  unresolvedTaskIds: string[];
  unresolvedToolUseIds: string[];
  previousState: string;
  previousRunStatus: string;
  outcome: 'interrupted';
};
export type AgentExecutionGroup = { executionUnknown?:boolean; toolGroups?: {id:string;state:string;processGroupId:number|null;exitCode?:number}[]; turnId: string; processGroupId: number | null; pendingTaskIds: string[]; pendingToolUseIds: string[]; settledStatus?: 'completed' | 'failed' | 'interrupted'; exitedStatus?: 'completed' | 'failed' | 'interrupted'; taskTerminals?: Record<string, { status: 'completed' | 'failed' | 'stopped'; recordedAt: number }>; operatorDisposition?: OperatorDisposition };
/** unmanagedTurn: the current native turn started before managed execution applied. */
export type ManagedExecution = { evidence: AgentExecutionGroup | null; unmanagedTurn?: boolean; persist: (evidence: AgentExecutionGroup) => void };
export interface Agent {
  id: string;
  label: string;
  capabilities: { steer: boolean; readOnly: boolean; sharedTerminal: boolean; images: boolean; inspect?: boolean; loopxExec?: boolean; nativeExecutionEvidence?: boolean };
  available: boolean;
  context: (id: string) => { mode: string; active: boolean; queryCwd?: string; queryRoots?: string[]; executionCwd?: string; sessionCwd?: string; runId?: string; managedExecution?: ManagedExecution; acceptsRun?: (runId?: string) => Promise<boolean>; validate?: (session: AgentSession) => void; extraTools?: string[]; mcpServers?: Record<string, unknown> | unknown[]; hasTool?: (name: string) => boolean; callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown> };
  eventHandler: (event: AgentEvent) => Promise<unknown>;
  interactionHandler: (request: Interaction) => Promise<unknown>;
  create(cwd: string, mode?: string, options?: {reserveCreated?:(session:AgentSession)=>void;model?:string;taskExecution?: boolean; validateCreated?: (session: AgentSession) => void; extraTools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }): Promise<AgentSession>;
  list(cwd: string, cursor?: string): Promise<{ data: AgentSession[]; nextCursor?: string | null }>;
  read(id: string, includeTurns?: boolean, includeItems?: boolean): Promise<AgentSession>;
  executionItems?(parentId: string, turnId: string): Promise<Record<string, unknown>[]>;
  cooperativeYield?(sessionId: string, turnId: string): Promise<void>;
  assertSegmentExecutionEnded?(sessionId: string, turnId: string): Promise<void>;
  executionClosureReview?: Agent['executionReview'];
  executionReview?(parentId: string, childId: string, ancestorIds?: string[]): Promise<{ thread: Record<string, unknown>; firstTurn: Record<string, unknown> | null; turn: Record<string, unknown> | null; latestTurn: Record<string, unknown> | null; items: Record<string, unknown>[] }>;
  assertExecutionEnded?(id: string, turnId: string): Promise<void>;
  resume(id: string): Promise<AgentSession>;
  /** Validate without changing a model or starting inference. */
  resolveModel(id: string, model: string): Promise<string>;
  /** Read a concrete configured choice without starting a session/inference.
   * Explicit requests take precedence. null means the effective default/alias
   * cannot be pinned; this does not verify remote model access or availability.
   */
  configuredModel?(cwd: string, requestedModel?: string): Promise<string | null>;
  /** Report the stable run association synchronously before delivering events.
   * reserved records an ID before submission. input-accepted, or an omitted
   * phase, confirms the input. The callback may throw on persistence failure.
   * cwd-confirmed follows input-accepted only after native directory verification.
   * Callbacks must finish before start settles. Successful start returns this ID.
   */
  start(id: string, input: AgentInput[], onAccepted?: (runId: string, phase?: 'reserved' | 'input-accepted' | 'cwd-confirmed') => void, model?: string): Promise<AgentTurn>;
  steer(id: string, runId: string, input: AgentInput[], onAccepted?: (runId: string) => void): Promise<unknown>;
  interrupt(id: string, runId: string): Promise<unknown>;
  interruptAndWait(id: string, runId: string): Promise<unknown>;
  unsubscribe(id: string): Promise<unknown>;
  respond(id: string | number, answer: Answer): unknown;
  forget(id: string, runId?: string): void;
  close(): unknown;
}
