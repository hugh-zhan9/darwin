export class WorkbenchError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
export function requireValue(condition, code, message, status) { if (!condition) throw new WorkbenchError(code, message, status); }
