import React, {useEffect, useRef, useState} from 'react';
import {api, peekCache} from './api.mjs';
import {preferenceWriter} from './catalog.mjs';
import {formatAgentReason, useAgentCapabilities} from './agent-select.jsx';
import {ProjectSettings} from './projects.jsx';
import {ChannelsPage} from './channels.jsx';
import {MemoryPage} from './memory.jsx';
import {AgentInstances, SessionsPage} from './sessions.jsx';

const SETTINGS_TABS = [
  ['projects', '项目设置'],
  ['sources', '需求来源'],
  ['agents', 'Agent 状态'],
  ['channels', '消息渠道'],
  ['memory', '项目记忆'],
  ['advanced', '高级与会话']
];

const VISIBLE_MEEGLE_TYPE_IDS = new Set(['story', 'issue']);
const VISIBLE_MEEGLE_TYPE_NAMES = new Set(['需求', '缺陷']);
const visibleMeegleTypes = list => {
  const filtered = list.filter(t => VISIBLE_MEEGLE_TYPE_IDS.has(t.id) || VISIBLE_MEEGLE_TYPE_NAMES.has(t.name));
  return filtered.length ? filtered : list;
};

function RequirementSourceSettings({onChanged}) {
  const [scope, setScope] = useState(null);
  const [profileDraft, setProfileDraft] = useState('default');
  const [catalog, setCatalog] = useState(null);
  const [types, setTypes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [savedNote, setSavedNote] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const forcedRefresh = useRef(false);
  const writer = useRef(null);
  const genRef = useRef(0);

  useEffect(() => {
    let live = true;
    api('/catalog/preferences').then(p => {
      if (!live) return;
      writer.current = preferenceWriter(api, p);
      setScope(p);
      setProfileDraft(p.profile);
    }).catch(e => {
      if (live) { setError(e); setLoading(false); }
    });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!scope) return;
    const gen = ++genRef.current;
    const isRefresh = forcedRefresh.current;
    forcedRefresh.current = false;
    setLoading(true);
    setError(null);
    (async () => {
      const spacesReq = api('/catalog/spaces', {profile: scope.profile, cached: true, refresh: isRefresh});
      const [spaces, found] = scope.space
        ? await Promise.all([spacesReq, api('/catalog/types', {profile: scope.profile, space: scope.space, cached: true, refresh: isRefresh})])
        : [await spacesReq, []];
      if (gen !== genRef.current) return;
      setCatalog(spaces);
      setTypes(scope.space ? visibleMeegleTypes(found) : []);
    })().catch(e => {
      if (gen === genRef.current) setError(e);
    }).finally(() => {
      if (gen === genRef.current) setLoading(false);
    });
  }, [scope?.profile, scope?.space, refreshTick]);

  const saveScope = next => {
    setScope(next);
    setSaveError(null);
    setSavedNote('');
    writer.current.save(next).then(saved => {
      if (!saved) return;
      setSavedNote('来源设置已保存，返回「需求中心」即可生效。');
      onChanged?.();
    }).catch(e => {
      setSaveError(e);
      setScope(writer.current.current);
      setProfileDraft(writer.current.current.profile);
    });
  };

  return (
    <section aria-label="需求来源设置">
      <div className="page-head settings-subhead">
        <div>
          <h2>飞书项目（Meegle）来源设置</h2>
          <p className="subtle">选择默认同步的飞书空间、工作项类型与本机 Meegle 账号配置；同步后的需求缓存在本地数据库。</p>
        </div>
        <button type="button" disabled={loading || !scope} onClick={() => { forcedRefresh.current = true; setRefreshTick(v => v + 1); }}>
          {loading ? '正在读取…' : '刷新空间列表'}
        </button>
      </div>
      {saveError && <p className="alert" role="alert">选择未能保存：{saveError.message}</p>}
      {error && <p className="alert" role="alert">{error.message}</p>}
      {savedNote && <p className="subtle" role="status">{savedNote}</p>}
      <section className="panel">
        <div className="form-grid">
          <label>
            飞书空间
            <select
              value={scope?.space ?? ''}
              disabled={loading || !catalog}
              onChange={e => saveScope({...scope, space: e.target.value, types: []})}
            >
              <option value="">{loading ? '正在读取空间…' : '选择空间'}</option>
              {(catalog?.spaces ?? []).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
        </div>
        {types.length > 0 && (
          <fieldset className="requirement-types" style={{marginTop: 14}} disabled={loading}>
            <legend>默认同步的工作项类型</legend>
            <div className="row">
              {types.map(t => (
                <label className="check" key={t.id}>
                  <input
                    type="checkbox"
                    checked={scope.types.includes(t.id)}
                    onChange={e => saveScope({
                      ...scope,
                      types: e.target.checked ? [...scope.types, t.id] : scope.types.filter(v => v !== t.id)
                    })}
                  />
                  {t.name}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <details className="subtle-details" style={{marginTop: 14}}>
          <summary>多账号配置（默认无需修改）</summary>
          <div className="toolbar" style={{marginTop: 10}}>
            <label>
              本机 Meegle 配置
              <input value={profileDraft} onChange={e => setProfileDraft(e.target.value)}/>
            </label>
            <button
              type="button"
              disabled={!scope || !profileDraft.trim() || profileDraft.trim() === scope.profile}
              onClick={() => {
                setCatalog(null);
                setTypes([]);
                saveScope({...scope, profile: profileDraft.trim(), space: '', types: []});
              }}
            >
              使用此配置
            </button>
          </div>
        </details>
      </section>
    </section>
  );
}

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
  onCatalogChanged,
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
          <p>统一管理项目配置、需求来源、本机 Agent 可用性、消息渠道、项目记忆与外部会话。</p>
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
        {tab === 'sources' && <RequirementSourceSettings onChanged={onCatalogChanged}/>}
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
