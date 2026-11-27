export const AGENT_BACKENDS = Object.freeze({
  codex: { id: 'codex', label: 'Codex', groupDefault: true, inspect: true, readOnly: true, managedExecution: false, sessionTable: null, idPrefix: '' },
  claude: { id: 'claude', label: 'Claude', groupDefault: false, inspect: true, readOnly: false, managedExecution: true, sessionTable: 'claude_sessions', idPrefix: 'claude:' },
  pi: { id: 'pi', label: 'pi', groupDefault: true, inspect: false, readOnly: true, managedExecution: true, sessionTable: 'pi_sessions', idPrefix: 'pi:' },
  agy: { id: 'agy', label: 'AGY', groupDefault: false, inspect: true, readOnly: false, managedExecution: true, sessionTable: 'agy_sessions', idPrefix: 'agy:' },
});

export const AGENT_IDS = Object.freeze(Object.keys(AGENT_BACKENDS));
export const GROUP_AGENT_IDS = Object.freeze(AGENT_IDS.filter(id => AGENT_BACKENDS[id].groupDefault));
export const INSPECT_AGENT_IDS = Object.freeze(AGENT_IDS.filter(id => AGENT_BACKENDS[id].inspect));
export const MANAGED_EXECUTION_AGENT_IDS = Object.freeze(AGENT_IDS.filter(id => AGENT_BACKENDS[id].managedExecution));

export const agentLabel = id => AGENT_BACKENDS[id]?.label ?? 'Agent';
export const isAgentId = id => AGENT_IDS.includes(id);
export const supportsGroupDefault = id => GROUP_AGENT_IDS.includes(id);
export const supportsInspect = id => INSPECT_AGENT_IDS.includes(id);
export const usesManagedExecution = id => MANAGED_EXECUTION_AGENT_IDS.includes(id);

export function nativeSessionTurnId(store, backend, sessionId) {
  const entry = AGENT_BACKENDS[backend];
  if (!entry?.sessionTable) return null;
  return store[`${backend}Session`](sessionId.slice(entry.idPrefix.length))?.run_id ?? null;
}
