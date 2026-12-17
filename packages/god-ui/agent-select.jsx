import React, {createContext, useContext} from 'react';

export const AgentCapabilitiesContext = createContext({
  backends: null,
  defaultAgent: 'codex',
  openDiagnostics: null,
  refreshAgents: null
});

const FALLBACK_LABELS = {codex: 'Codex', agy: 'AGY', pi: 'Pi', claude: 'Claude'};

const REASON_LABELS = {
  claude_unconfigured: '未配置凭据',
  agent_unavailable: '当前不可用',
  not_found: '未安装',
  entry_unavailable: '入口不可执行',
  connection_executable_unverified: '服务未就绪'
};

export function formatAgentReason(reason) {
  if (!reason) return '当前不可用';
  return REASON_LABELS[reason] ?? reason;
}

export function useAgentCapabilities() {
  return useContext(AgentCapabilitiesContext);
}

export function resolveBackendList(domain, ctxBackends, explicitBackends, fallbackOptions) {
  const source = Array.isArray(explicitBackends) && explicitBackends.length
    ? explicitBackends
    : (Array.isArray(ctxBackends) && ctxBackends.length ? ctxBackends : null);

  if (source) {
    return source
      .filter(item => !domain || item?.domains?.[domain] !== false)
      .map(item => ({
        id: item.id,
        label: item.label || FALLBACK_LABELS[item.id] || item.id,
        available: item.available !== false,
        reason: item.reason ?? null,
        authentication: item.authentication ?? 'unverified'
      }));
  }

  if (Array.isArray(fallbackOptions) && fallbackOptions.length) {
    return fallbackOptions.map(item => (typeof item === 'string'
      ? {id: item, label: FALLBACK_LABELS[item] || item, available: true, reason: null}
      : {id: item.id, label: item.label || FALLBACK_LABELS[item.id] || item.id, available: item.available !== false, reason: item.reason ?? null}));
  }

  if (domain === 'room2') {
    return [
      {id: 'codex', label: 'Codex', available: true, reason: null},
      {id: 'agy', label: 'AGY', available: true, reason: null}
    ];
  }

  return [
    {id: 'codex', label: 'Codex', available: true, reason: null},
    {id: 'agy', label: 'AGY', available: true, reason: null},
    {id: 'pi', label: 'Pi', available: true, reason: null},
    {id: 'claude', label: 'Claude', available: true, reason: null}
  ];
}

export function pickPreferredAgent(domain, preferred, ctxBackends, explicitBackends) {
  const list = resolveBackendList(domain, ctxBackends, explicitBackends);
  const available = list.filter(b => b.available);
  if (preferred && available.some(b => b.id === preferred)) return preferred;
  if (available.length) return available[0].id;
  if (preferred && list.some(b => b.id === preferred)) return preferred;
  return list[0]?.id ?? 'codex';
}

export function AgentAvailabilityWarning({agentId, domain, backends: explicitBackends, compact = false}) {
  const {backends: ctxBackends, openDiagnostics} = useAgentCapabilities();
  const list = resolveBackendList(domain, ctxBackends, explicitBackends);
  const current = agentId ? list.find(b => b.id === agentId) : null;
  if (!current || current.available) return null;
  if (compact) {
    return (
      <span className="status attention" title={formatAgentReason(current.reason)}>
        {current.label} 不可用
      </span>
    );
  }
  return (
    <span className="agent-unavail-note" role="status">
      <span>{current.label} 当前不可用（{formatAgentReason(current.reason)}）</span>
      {openDiagnostics && (
        <button type="button" className="text-button" onClick={openDiagnostics}>去诊断</button>
      )}
    </span>
  );
}

export function AgentSelect({
  domain,
  value,
  onChange,
  backends: explicitBackends,
  fallbackOptions,
  labelFormatter,
  disabled = false,
  name,
  id,
  'aria-label': ariaLabel
}) {
  const {backends: ctxBackends, openDiagnostics} = useAgentCapabilities();
  const list = resolveBackendList(domain, ctxBackends, explicitBackends, fallbackOptions);

  const visible = list.filter(item => item.available || item.id === value);
  if (value && !visible.some(item => item.id === value)) {
    visible.unshift({
      id: value,
      label: FALLBACK_LABELS[value] || value,
      available: false,
      reason: 'agent_unavailable'
    });
  }
  const options = visible.length ? visible : list;
  const selected = options.find(item => item.id === value);
  const isUnavailable = Boolean(selected && !selected.available);

  return (
    <>
      <select
        id={id}
        name={name}
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onChange={e => onChange(e.target.value)}
      >
        {options.map(item => {
          const base = labelFormatter ? labelFormatter(item) : item.label;
          return (
            <option key={item.id} value={item.id}>
              {item.available ? base : `${base}（不可用）`}
            </option>
          );
        })}
      </select>
      {isUnavailable && (
        <span className="agent-unavail-note" role="status">
          <span>{selected.label} 当前不可用（{formatAgentReason(selected.reason)}）</span>
          {openDiagnostics && (
            <button type="button" className="text-button" onClick={openDiagnostics}>去诊断</button>
          )}
        </span>
      )}
    </>
  );
}
