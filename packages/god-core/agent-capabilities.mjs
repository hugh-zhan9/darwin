import { AGENT_IDS, agentLabel } from '../../src/agents/registry.mjs';
import { DEFAULT_ROOM2_BACKENDS } from '../god-workflow/room2/tools.mjs';

export function agentCapabilities(gateway, discoveryRows = null) {
  const room2Enabled = gateway.workflow?.room2?.enabledBackends?.() ?? DEFAULT_ROOM2_BACKENDS;
  return {
    defaultAgent: gateway.config?.defaultAgent ?? 'codex',
    observedAt: gateway.management?.continuityManagement?.observedAt ?? null,
    backends: AGENT_IDS.map(id => {
      const available = Boolean(gateway.agents?.get(id)?.available);
      const rows = discoveryRows?.filter(row => row.backend === id) ?? [];
      const bestRow = rows.find(row => row.selected) ?? rows.find(row => row.connection === 'ready')
        ?? rows.find(row => row.installed === 'installed') ?? rows[0];
      return {
        id, label: agentLabel(id), available,
        authentication: bestRow?.authentication ?? 'unverified',
        installed: bestRow?.installed ?? (available ? 'installed' : 'unverified'),
        connection: available ? 'ready' : (bestRow?.connection ?? 'unverified'),
        version: bestRow?.version ?? null,
        reason: available ? (bestRow?.reason ?? null) : (id === 'claude' ? 'claude_unconfigured' : 'agent_unavailable'),
        domains: { room2: room2Enabled.includes(id), project: true, automation: true, bugWatch: true },
      };
    }),
  };
}
