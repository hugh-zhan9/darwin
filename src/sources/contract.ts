/** Sources own external fact conversion only. No Agent, scheduling or permission decisions. */
export type SourceConfig = {
  manualOnly?: boolean;
  id: string; provider: 'github' | 'meegle' | 'local'; enabled: boolean; operatorPaused: boolean;
  host: string; account: string; profile: string; cliPath: string; container: string; types: string[];
  project: string; agent: 'codex' | 'claude' | 'pi' | 'agy'; mode: 'write' | 'inspect';
  initialSync: 'baseline' | 'enqueue'; trustedActors: string[];
  filters: { states: string[]; labels?: string[]; assignees?: string[] };
  pollIntervalSeconds: number; maxPages: number; maxItems: number;
};
export type SourceFact = { id: string; version: string | number; actor: string; author?: string; kind: 'body' | 'comment' | 'review' | 'head'; /** Stable business content only: exclude actor/proof availability and ordering hints. */ businessKey?: string; text: string; own?: boolean };
export type RequirementContext = {
  documents: {key:string;name:string;text:string;links:string[]}[];
  descriptions: {key:string;name:string;text:string}[];
  schedules: {key:string;name:string;start:string|number|null;end:string|number|null;actualStart?:string|number|null;actualEnd?:string|number|null;state?:string;nodeId?:string;personId?:string;editable?:boolean;people:{id:string;name:string}[]}[];
};
export type SourceItem = {
  /** Optional provider-evidenced order hint. Numeric hints order occurrences; strings are opaque. Equal hints do not imply equal content. */
  id: string; type: string; version?: number | string; state: string; title: string; body: string;
  actionEvidence?: { version: string; digest: string };
  evidence?: { complete: boolean; baseSha: string; headSha: string; mergeBaseSha?: string; diagnostic?: string; reason?: string; headProof?: {actor:string;actorId?:string;repositoryId:string;repository?:string;ref:string;headSha:string;beforeSha?:string;timestamp?:string;activityId?:string;diagnostic?:string}; format?: string; files?: { path: string; before: {sha:string;mode:string;text:string} | null; after: {sha:string;mode:string;text:string} | null }[] };
  requirementContext?: RequirementContext;
  context?: {reviewLocations: {id:string;threadId:string;path:string;line:number|null;originalLine:number|null;outdated:boolean}[];reviewStates: {id:string;state:string}[]};
  facts: SourceFact[]; labels?: string[]; assignees?: string[];
};
export interface SourceProvider {
  /** Service lifecycle only: cancel owned I/O, never alter business state. */
  close?(): void | Promise<void>;
  /** Stable authenticated host and subject, never credentials or profile name alone. */
  authenticate(source: SourceConfig): Promise<{host: string; account: string}>;
  /** complete=false never advances a checkpoint or commits a partial collection. */
  scan(source: SourceConfig, checkpoint?: unknown): Promise<{ complete: boolean; items: SourceItem[]; checkpoint?: unknown }>;
  /** Optional source-specific pre-submit evidence / local context check. No scheduling or Agent access. */
  validateContext?(source: SourceConfig, item: SourceItem, cwd: string): Promise<void>;
  /** Read by ID even when an observed object has left the configured query. */
  read(source: SourceConfig, id: string, type: string, options?: { contentOnly?: boolean }): Promise<SourceItem | undefined>;
}

/** Concrete platform operation only; never a shell command, model permission or Git action. */
export type ExternalAction = {
  id: string; revision: number; draftId: string; draftRevision: number; workItemId: string;
  bindingRevision: number; policyRevision: number; authGeneration: number; sourceRevision: string;
  resultRunId: string; snapshotId: string; remoteObjectKey: string; objectId: string; objectType: string;
  kind: 'comment' | 'close' | 'reopen' | 'state-transition' | 'node-transition';
  payload?: { body?: string }; payloadHash: string; expectedRemoteState: string;
  providerData: unknown; remoteId?: string;
  state: 'pending' | 'sending' | 'delivered' | 'failed' | 'unknown' | 'state_satisfied';
};
/** Read-only observation. An absent comment is never evidence of nonexecution.
 * correlatedActionId and goal are adapter-verified domain evidence, never copied from raw remote proof flags.
 */
export type ActionObservation = { state: 'delivered' | 'unknown' | 'state_satisfied'; verified?: boolean; remoteId?: string; author?: string; payloadHash?: string; correlatedActionId?: string; goal?: {kind: string; stateKey?: string; nodeId?: string; action?: string} };
export interface ActionSourceProvider extends SourceProvider {
  availableActions(source: SourceConfig, item: SourceItem): Promise<{kind: ExternalAction['kind']; expectedRemoteState: string; [key:string]:unknown}[]>;
  performAction(source: SourceConfig, action: ExternalAction, context: { /** Trusted synchronous owner guard, required immediately before the actual writer; never supplied by a model or remote payload. */ beforeWrite: () => void }): Promise<{remoteId?: string}>;
  reconcileAction(source: SourceConfig, action: ExternalAction): Promise<ActionObservation>;
}

/** Runtime evidence minted only by a trusted adapter before entering its writer call.
 * Raw CLI/API fields (including submitted:false) never constitute this proof.
 */
const notSentErrors = new WeakSet<Error>();
export class SourceActionNotSentError extends Error {
  readonly code: string;
  readonly nonExecutionProof = 'provider_preflight_before_writer';
  constructor(cause: unknown) {
    super('平台动作尚未进入外部写调用。');
    this.code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : 'preflight_failed';
    notSentErrors.add(this);
  }
}
export const isSourceActionNotSent = (error: unknown): error is SourceActionNotSentError => error instanceof SourceActionNotSentError && notSentErrors.has(error);
