import React, {useEffect, useState} from 'react';
import {api, peekCache} from './api.mjs';
import {formatAgentReason, useAgentCapabilities} from './agent-select.jsx';
import {ProjectSettings} from './projects.jsx';
import {ChannelsPage} from './channels.jsx';
import {MemoryPage} from './memory.jsx';
import {AgentInstances, SessionsPage} from './sessions.jsx';

const SETTINGS_TABS = [
  ['projects', '项目设置'],
  ['agents', 'Agent 状态'],
  ['channels', '消息渠道'],
  ['memory', '项目记忆'],
  ['advanced', '高级与会话']
];

const DOMAIN_LABELS = {
  room2: '小黑屋',
  project: '项目交付',
  automation: '定时任务',
  bugWatch: '缺陷哨兵'
};

function AgentDiagnosticsPanel({refreshKey = 0, onInspectHistory}) {
  const {backends: ctxBackends, refreshAgents} = useAgentCapabilities();
  const cached = peekCache('/agents/discovery');
  const [instances, setInstances] = useState(() => cached?.instances ?? []);
  const [backends, setBackends] = useState(() => cached?.backends ?? ctxBackends ?? []);
  const [observedAt, setObservedAt] = useState(() => cached?.observedAt ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (Array.isArray(ctxBackends) && ctxBackends.length && !backends.length) {
      setBackends(ctxBackends);
    }
  }, [ctxBackends]);

  useEffect(() => {
    let live = true;
    api('/agents/discovery').then(v => {
      if (!live) return;
      setInstances(v.instances ?? []);
      if (Array.isArray(v.backends)) setBackends(v.backends);
      setObservedAt(v.observedAt ?? null);
      setError(null);
    }).catch(e => {
      if (live && !cached) setError(e);
    });
    return () => { live = false; };
  }, [refreshKey]);

  async function refreshProbe() {
    setBusy(true);
    setError(null);
    try {
      const v = await api('/agents/discovery/refresh', {});
      setInstances(v.instances ?? []);
      if (Array.isArray(v.backends)) setBackends(v.backends);
      setObservedAt(v.observedAt ?? null);
      refreshAgents?.();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Agent 状态与诊断">
      <div className="page-head settings-subhead">
        <div>
          <h2>Agent 可用性与诊断</h2>
          <p className="subtle">
            全站下拉框统一读取这里的实时可用状态；不可用后端会保留已保存配置并阻止误启动。
            {observedAt ? ` · 最近探测：${new Date(observedAt).toLocaleString('zh-CN')}` : ''}
          </p>
        </div>
        <button type="button" className="primary" disabled={busy} onClick={refreshProbe}>
          {busy ? '探测中…' : '刷新探测'}
        </button>
      </div>

      {error && <p className="alert" role="alert">{error.message}</p>}

      {backends.length > 0 && (
        <div className="agent-cap-grid">
          {backends.map(item => (
            <article className={'panel agent-cap-card' + (item.available ? '' : ' is-unavailable')} key={item.id}>
              <header className="row between">
                <div className="row">
                  <h3>{item.label}</h3>
                  <code>{item.id}</code>
                </div>
                <span className={'status ' + (item.available ? 'success' : 'attention')}>
                  {item.available ? '可用' : '不可用'}
                </span>
              </header>
              <p className="subtle">
                {item.available
                  ? `连接已就绪${item.version ? `（v${item.version}）` : ''} · 认证：${item.authentication === 'verified' ? '已核实' : '未独立核实'}`
                  : `不可用原因：${formatAgentReason(item.reason)}`}
              </p>
              <div className="chips">
                {Object.entries(DOMAIN_LABELS).map(([domainKey, label]) => (
                  <span
                    key={domainKey}
                    className={'cap-chip' + (item.available && item.domains?.[domainKey] ? ' enabled' : '')}
                  >
                    {label}
                  </span>
                ))}
              </div>
            </article>
          ))}
        </div>
      )}

      <details className="subtle-details" style={{marginTop: 18}}>
        <summary>本机安装实例详情（{instances.length}）</summary>
        <div style={{marginTop: 12}}>
          <AgentInstances instances={instances} onInspect={onInspectHistory}/>
        </div>
      </details>
    </section>
  );
}

export function SettingsPage({
  activeTab = 'projects',
  onTabChange,
  initialProject,
  projects,
  defaultRoot,
  sources,
  perform,
  reload,
  refreshKey = 0
}) {
  const [tab, setTab] = useState(activeTab);

  useEffect(() => {
    setTab(activeTab);
  }, [activeTab]);

  function selectTab(next) {
    setTab(next);
    onTabChange?.(next);
  }

  return (
    <div className="settings-shell">
      <header className="page-head">
        <div>
          <h1>设置</h1>
          <p>统一管理项目配置、本机 Agent 可用性、消息渠道、项目记忆与外部会话。</p>
        </div>
      </header>
      <div className="segmented settings-tabs" role="group" aria-label="设置视图">
        {SETTINGS_TABS.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => selectTab(id)}>
            {label}
          </button>
        ))}
      </div>

      <div className="settings-body">
        {tab === 'projects' && (
          <ProjectSettings
            initialProject={initialProject}
            projects={projects}
            defaultRoot={defaultRoot}
            sources={sources}
            perform={perform}
            reload={reload}
          />
        )}
        {tab === 'agents' && (
          <AgentDiagnosticsPanel
            refreshKey={refreshKey}
            onInspectHistory={() => selectTab('advanced')}
          />
        )}
        {tab === 'channels' && <ChannelsPage refreshKey={refreshKey}/>}
        {tab === 'memory' && <MemoryPage projects={projects} refreshKey={refreshKey}/>}
        {tab === 'advanced' && <SessionsPage projects={projects} refreshKey={refreshKey}/>}
      </div>
    </div>
  );
}
