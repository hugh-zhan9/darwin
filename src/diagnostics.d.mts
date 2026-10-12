export function safeError(error: unknown, secrets?: (string | undefined)[]): string;
export function agentError(error: unknown, backend: string, secrets?: (string | undefined)[]): string;
export function logEvent(log: (line: string) => void, event: string, context?: Record<string, unknown>, error?: unknown, secrets?: (string | undefined)[]): void;
