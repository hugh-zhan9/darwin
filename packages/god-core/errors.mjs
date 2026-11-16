export class WorkbenchError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = ({invalid_integrations:400,invalid_runner:400,integration_disabled:409,integration_snapshot_changed:409,integration_dependency_changed:409,integration_dependency_missing:503,release_report_invalid:502,release_identity:502})[code] ?? status; }
}
export function requireValue(condition, code, message, status) { if (!condition) throw new WorkbenchError(code, message, status); }
