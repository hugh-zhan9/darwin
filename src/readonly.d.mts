export const QUERY_TOOL: { name: string; description: string; inputSchema: { type: 'object'; [key: string]: unknown } };
export function projectQuery(cwd: string, args: unknown): unknown;
export function projectQueryRoots(cwd: string, args: unknown, roots?: string[]): unknown;
