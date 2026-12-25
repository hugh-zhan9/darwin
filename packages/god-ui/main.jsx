import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {api, apiWithMeta, connect} from './api.mjs';
import {createThreadLedger, isTurnTransition} from './thread-ledger.mjs';
import {AgentCapabilitiesContext} from './agent-select.jsx';
import {RequirementsHub} from './requirements-hub.jsx';
import {RoomsPage} from './rooms.jsx';
import {SettingsPage} from './settings.jsx';
import {Delivery} from './delivery.jsx';
import {AutomationPage} from './automation.jsx';
import {State, BusyNotice, Dialog} from './components.jsx';
import './styles.css';

const navigation = [
  ['工作', [['home', '工作台'], ['requirements', '需求中心'], ['rooms', '小黑屋'], ['automation', '自动化']]],
  ['系统', [['settings', '设置']]]
];
const stageLabels = {analyze: '分析', design: '设计', develop: '开发', verify: '验证', release: '发布', acceptance: '验收'};
const themes = ['system', 'light', 'dark'];
const themeLabels = {system: '跟随系统', light: '浅色', dark: '深色'};
const attentionStates = ['waiting', 'needs_decision', 'blocked', 'unknown'];
const terminalStates = new Set(['completed', 'cancelled']);
const icons = {
  home: 'M2 2h5v5H2z M9 2h5v5H9z M2 9h5v5H2z M9 9h5v5H9z',
  requirements: 'M5 2h6l2 2v10H3V2z M6 7h4 M6 10h4',
  rooms: 'M3 14V2h10v12H3z M10 8h.1',
  automation: 'M8 2a6 6 0 1 1 0 12 6 6 0 1 1 0-12z M8 5v3l2 2',
  settings: 'M6.5 2h3l.5 1.8 1.5.9 1.8-.5 1.5 2.6-1.3 1.3v1.8l1.3 1.3-1.5 2.6-1.8-.5-1.5.9-.5 1.8h-3l-.5-1.8-1.5-.9-1.8.5-1.5-2.6 1.3-1.3V7.1L1.2 5.8l1.5-2.6 1.8.5 1.5-.9z M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  system: 'M2 3h12v8H2z M8 11v3 M5 14h6',
  light: 'M8 1v2 M8 13v2 M1 8h2 M13 8h2 M3 3l1.5 1.5 M11.5 11.5 13 13 M13 3l-1.5 1.5 M4.5 11.5 3 13 M11 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0z',
  dark: 'M14 9a6 6 0 1 1-7-7 5.5 5.5 0 0 0 7 7z',
  refresh: 'M13 6a5.3 5.3 0 0 0-9-2L2 6m0-4v4h4m-3 4a5.3 5.3 0 0 0 9 2l2-2m0 4v-4h-4',
  bell: 'M3 11h10l-1-2V6a4 4 0 1 0-8 0v3z M6 13a2 2 0 0 0 4 0',
  arrow: 'M3 8h10 M9 4l4 4-4 4'
};
function Icon({name}) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]}/></svg>;
}
function DarwinMark() {
  return <img className="brand-mark brand-finch" src="/darwin-finch.png" alt="Darwin" width="30" height="30"/>;
}

function DeliveryRow({d, open, setCancelTarget, liveActivity}) {
  const activeEntry = liveActivity ? Object.entries(liveActivity).find(([, act]) => act?.label) : null;
  return <div className="item-row">
    <div>
      <h3>{d.title}</h3>
      <small>
        {d.project}
        {d.requirementRef?.objectId ? ` · 来源 #${d.requirementRef.objectId}` : ''}
        {' · '}{d.summary || d.phaseLabel || stageLabels[d.stage] || d.stage}
      </small>
      {activeEntry && d.state === 'running' && (
        <div className="room2-live-pulse">
          <span className="room2-live-dot" aria-hidden="true"/>
          <span>@{activeEntry[0]} · {activeEntry[1].label}</span>
        </div>
      )}
    </div>
    <div className="row">
      <State value={d.state}/>
      {['room/v1', 'room/v2'].includes(d.executionMode) && (
        <span className={'cap-chip' + (d.executionMode === 'room/v2' ? ' enabled' : '')}>
          {d.executionMode === 'room/v2' ? '小黑屋 · Swarm' : '旧版小黑屋'}
        </span>
      )}
      {!terminalStates.has(d.state) && <button type="button" className="text-button" onClick={() => setCancelTarget(d)}>取消任务</button>}
      <button onClick={() => open(d.id)}>打开 <Icon name="arrow"/></button>
    </div>
  </div>;
}

function Home({deliveries, attention, roomActivities, open, navigate, quickStartRoom, perform}) {
  const [filter, setFilter] = useState(null);
  const [cancelTarget, setCancelTarget] = useState(null);
  const activeFilter = filter ?? (attention.length > 0 ? 'attention' : 'all');
  const running = deliveries.filter(d => d.state === 'running' || d.state === 'queued');
  const activeDeliveries = deliveries.filter(d => !terminalStates.has(d.state));
  const archivedDeliveries = deliveries.filter(d => terminalStates.has(d.state));
  const filters = [
    ['attention', `需要处理 (${attention.length})`],
    ['running', `进行中 (${running.length})`],
    ['all', `全部交付 (${deliveries.length})`]
  ];
  const visible = activeFilter === 'attention' ? attention : activeFilter === 'running' ? running : activeDeliveries;
  return <>
    <header className="page-head home-head">
      <div><h1>研发工作台</h1><p>先处理需要你决定的事，其余交付继续在后台推进。</p></div>
      <div className="row">
        <button type="button" className="primary" onClick={quickStartRoom}>直接开小黑屋</button>
        <button type="button" onClick={() => navigate('requirements')}>进入需求中心 <Icon name="arrow"/></button>
      </div>
    </header>
    <div className="segmented" role="group" aria-label="交付状态筛选">
      {filters.map(([key, label]) => <button type="button" key={key} aria-pressed={activeFilter === key} onClick={() => setFilter(key)}>{label}</button>)}
    </div>
    <section className="section" id="all-deliveries">
      <h2 className="section-heading">
        {activeFilter === 'attention' ? '需要处理' : activeFilter === 'running' ? '进行中' : '活跃交付'}
        {' '}<span className="count-badge">{visible.length}</span>
      </h2>
      {visible.length ? <div className="list-surface">
        {visible.map(d => <DeliveryRow key={d.id} d={d} open={open} setCancelTarget={setCancelTarget} liveActivity={roomActivities?.[d.id]}/>)}
      </div> : deliveries.length ? (
        <p className="section-empty">
          {activeFilter === 'all' ? '当前没有活跃中的交付，历史记录已收进下方归档。' : '当前筛选下没有交付记录。'}
        </p>
      ) : (
        <div className="empty">
          <h3>开始第一项交付</h3>
          <p>直接发起一个小黑屋协作，或从需求中心选择一条需求开始推进。</p>
          <div className="row" style={{justifyContent: 'center'}}>
            <button type="button" className="primary" onClick={quickStartRoom}>直接开小黑屋</button>
            <button type="button" onClick={() => navigate('requirements')}>选择需求</button>
          </div>
        </div>
      )}
      {activeFilter === 'all' && archivedDeliveries.length > 0 && (
        <details className="subtle-details home-archive" open={activeDeliveries.length === 0}>
          <summary>历史归档（已完成 / 已取消 · {archivedDeliveries.length}）</summary>
          <div className="list-surface" style={{marginTop: 10}}>
            {archivedDeliveries.map(d => <DeliveryRow key={d.id} d={d} open={open} setCancelTarget={setCancelTarget}/>)}
          </div>
        </details>
      )}
    </section>
    {cancelTarget && <Dialog title="取消研发任务" close={() => setCancelTarget(null)}>
      <p>确定要取消研发任务 <strong>{cancelTarget.title}</strong>（{cancelTarget.project}）吗？</p>
      <p className="subtle">取消后任务将标记为「已取消」并停止后续推进，已有产物和历史记录保留。</p>
      <footer>
        <button type="button" onClick={() => setCancelTarget(null)}>暂不取消</button>
        <button type="button" className="danger" onClick={() => {
          const target = cancelTarget;
          void perform(async () => {
            try { await api('/deliveries/' + target.id + '/actions', {action: 'cancel', expectedRevision: target.revision}); }
            finally { setCancelTarget(null); }
          }, '正在取消研发任务…');
        }}>确认取消任务</button>
      </footer>
    </Dialog>}
  </>;
}

export function App() {
  const [session, setSession] = useState(null), [error, setError] = useState(null), [busy, setBusy] = useState(false);
  const [page, setPage] = useState(() => new URLSearchParams(location.search).has('delivery') ? 'delivery' : 'home');
  const [settingsTab, setSettingsTab] = useState('projects');
  const [settingsProject, setSettingsProject] = useState(null);
  const [roomsAutoCreate, setRoomsAutoCreate] = useState(0);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [selected, setSelected] = useState(() => new URLSearchParams(location.search).get('delivery'));
  const [projects, setProjects] = useState([]), [sources, setSources] = useState([]), [deliveries, setDeliveries] = useState([]);
  const [roomActivities, setRoomActivities] = useState({});
  const [agentCaps, setAgentCaps] = useState({backends: null, defaultAgent: 'codex'});
  const [defaultRoot, setDefaultRoot] = useState('');
  const [detail, setDetail] = useState(null), [epoch, setEpoch] = useState(0);
  const [syncReason, setSyncReason] = useState('initial');
  const [notifications, setNotifications] = useState(false), [loaded, setLoaded] = useState(false);
  const [connected, setConnected] = useState(false);
  const [theme, setTheme] = useState(() => {
    const stored = localStorage.getItem('darwin-theme');
    return themes.includes(stored) ? stored : 'system';
  });
  const seq = useRef(0), notices = useRef(null), pending = useRef(false), lastAutoRefresh = useRef(0);
  const reconnected = useRef(false);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const ledgersRef = useRef(new Map());
  const refreshEventRef = useRef({type: 'initial', reason: 'reset'});
  const deliveriesEventRef = useRef({type: 'initial', reason: 'reset'});
  const getLedger = id => {
    if (!id) return null;
    let ledger = ledgersRef.current.get(id);
    if (!ledger) {
      ledger = createThreadLedger({
        onVanishGuard: violation => {
          console.error('[darwin:vanish-guard] healed unexpected live message drop', {
            deliveryId: id,
            lostKeys: violation.lostKeys,
            context: violation.context,
          });
        },
      });
      ledgersRef.current.set(id, ledger);
      if (ledgersRef.current.size > 50) {
        const oldest = ledgersRef.current.keys().next().value;
        if (oldest !== id) ledgersRef.current.delete(oldest);
      }
    }
    return ledger;
  };
  const desktopBridge = globalThis.webkit?.messageHandlers?.godNotifications;
  const workbenchBridge = globalThis.webkit?.messageHandlers?.godWorkbench;
  const requestDesktopReconnect = () => {
    if (!workbenchBridge || reconnected.current) return;
    reconnected.current = true;
    workbenchBridge.postMessage({kind: 'reconnect', ...(selectedRef.current ? {deliveryId: selectedRef.current} : {})});
  };
  const triggerRefresh = (reason = 'change') => {
    const normalized = reason === 'reset' ? 'reset' : 'change';
    refreshEventRef.current = {type: normalized, reason: normalized};
    setSyncReason(normalized);
    setEpoch(value => value + 1);
  };
  const refresh = () => triggerRefresh('change');
  const perform = async (fn, label = '正在处理，结果会保留在原任务中…') => {
    if (pending.current) return;
    pending.current = true;
    setBusy(label);
    setError(null);
    try { return await fn(); }
    catch (e) { setError(e); }
    finally { pending.current = false; setBusy(false); refresh(); }
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('darwin-theme', theme);
  }, [theme]);
  useEffect(() => {
    let live = true;
    connect().then(value => { if (live) setSession(value); }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (error && ['pair_required', 'pair_expired'].includes(error.code)) requestDesktopReconnect();
  }, [error]);
  useEffect(() => {
    if (!session) return;
    let live = true;
    const fetchEvent = refreshEventRef.current;
    Promise.all([
      api('/projects'),
      api('/deliveries'),
      api('/agents').catch(() => null)
    ]).then(([p, d, a]) => {
      if (live) {
        deliveriesEventRef.current = fetchEvent;
        setProjects(p.projects);
        setDefaultRoot(p.defaultRoot ?? '');
        setSources(p.sources);
        setDeliveries(prev => {
          const incoming = d.deliveries ?? [];
          if (!prev.length) return incoming;
          const prevById = new Map(prev.map(item => [item.id, item]));
          return incoming.map(item => {
            const old = prevById.get(item.id);
            if (old && typeof old.revision === 'number' && typeof item.revision === 'number' && item.revision < old.revision) {
              return old;
            }
            return item;
          });
        });
        if (a?.backends) setAgentCaps({backends: a.backends, defaultAgent: a.defaultAgent ?? 'codex'});
        setLoaded(true);
      }
    }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, [session, epoch]);
  useEffect(() => {
    if (!session || !selected) return;
    let live = true;
    const token = ++seq.current;
    const reason = refreshEventRef.current?.reason ?? 'snapshot';
    const ledger = getLedger(selected);
    apiWithMeta('/deliveries/' + selected).then(({data: d, requestedAt}) => {
      if (!live || token !== seq.current) return;
      setDetail(prev => ledger.reconcileDeliverySnapshot(prev, d, {requestedAt, reason}));
    }).catch(e => { if (live && token === seq.current) setError(e); });
    return () => { live = false; seq.current++; };
  }, [session, selected, epoch]);
  useEffect(() => {
    if (!session) return;
    let live = true;
    const events = new EventSource('/api/events?after=' + session.eventCursor);
    const connectionError = {code: 'connection_lost', message: '实时连接中断；已保存的工作保留。可以只刷新查询，或通过本机入口重新连接。'};
    let timer = null;
    let pendingReason = 'change';
    const scheduleRefresh = (reason = 'change') => {
      pendingReason = (timer && pendingReason === 'reset') || reason === 'reset' ? 'reset' : 'change';
      clearTimeout(timer);
      timer = setTimeout(() => {
        const batchReason = pendingReason;
        timer = null;
        pendingReason = 'change';
        triggerRefresh(batchReason);
      }, 100);
    };
    const changed = event => {
      let reason = 'change';
      try {
        const parsed = JSON.parse(event?.data || '{}');
        if (parsed?.reason === 'reset') reason = 'reset';
      } catch { /* ignore non-JSON change frame */ }
      scheduleRefresh(reason);
    };
    const onReset = () => {
      setRoomActivities({});
      scheduleRefresh('reset');
    };
    const onRoomActivity = event => {
      try {
        const {roomId, member, activity} = JSON.parse(event.data || '{}');
        if (!roomId || !member) return;
        setRoomActivities(prev => {
          const current = {...(prev[roomId] ?? {})};
          current[member] = activity?.label ? activity : null;
          return {...prev, [roomId]: current};
        });
      } catch { /* ignore malformed activity frame */ }
    };
    events.addEventListener('change', changed);
    events.addEventListener('reset', onReset);
    events.addEventListener('room_activity', onRoomActivity);
    events.onopen = () => { setConnected(true); setError(old => old === connectionError ? null : old); };
    events.onerror = () => {
      setConnected(false); setError(connectionError);
      if (workbenchBridge && !reconnected.current) {
        fetch('/api/session').then(response => {
          if (live && !response.ok) requestDesktopReconnect();
        }, () => {
          if (live) requestDesktopReconnect();
        });
      }
    };
    return () => { live = false; clearTimeout(timer); events.close(); };
  }, [session]);
  useEffect(() => {
    if (!session) return;
    const maybeRefresh = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastAutoRefresh.current < 5000) return;
      lastAutoRefresh.current = now;
      refresh();
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') maybeRefresh(); };
    window.addEventListener('focus', maybeRefresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', maybeRefresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [session]);
  useEffect(() => {
    if (!desktopBridge) return;
    const listener = e => setNotifications(e.detail === true);
    window.addEventListener('god-notifications', listener);
    desktopBridge.postMessage({kind: 'status'});
    return () => window.removeEventListener('god-notifications', listener);
  }, []);
  useEffect(() => {
    if (!desktopBridge || !notifications || !loaded) return;
    const current = new Map(deliveries.map(d => [d.id, JSON.stringify([d.stage, d.state, d.error, d.summary])]));
    const allowNotify = isTurnTransition(deliveriesEventRef.current);
    if (notices.current && allowNotify) for (const d of deliveries) {
      if ([...attentionStates, 'completed'].includes(d.state) && notices.current.get(d.id) !== current.get(d.id)) {
        desktopBridge.postMessage({kind: 'notify', deliveryId: d.id, title: d.title, message: d.error ?? d.summary ?? '有一项交付需要你处理。'});
      }
    }
    notices.current = current;
  }, [deliveries, notifications, loaded]);

  const open = id => {
    setSelected(id); setPage('delivery'); setDetail(null);
    history.replaceState(null, '', '/?delivery=' + encodeURIComponent(id));
    window.scrollTo(0, 0);
  };
  const navigate = (next, subtab) => {
    setPage(next);
    if (next === 'settings' && subtab) setSettingsTab(subtab);
    setSelected(null);
    history.replaceState(null, '', '/');
    window.scrollTo(0, 0);
  };
  const goSettings = (project, subtab = 'projects') => {
    setSettingsProject(project || null);
    setSettingsTab(subtab);
    navigate('settings', subtab);
  };
  const quickStartRoom = () => {
    setRoomsAutoCreate(v => v + 1);
    navigate('rooms');
  };
  const attention = deliveries.filter(d => attentionStates.includes(d.state));
  const nativeLink = 'darwin://workbench' + (selected ? '?delivery=' + encodeURIComponent(selected) : '');
  const agentContextValue = {
    backends: agentCaps.backends,
    defaultAgent: agentCaps.defaultAgent,
    openDiagnostics: () => goSettings(null, 'agents'),
    refreshAgents: refresh
  };

  return <AgentCapabilitiesContext.Provider value={agentContextValue}>
    <div className="app">
      <header className="chrome">
        <div className="brand"><DarwinMark/><span>Darwin</span><small>研发工作台</small></div>
        <span className="connection" role="status"><span className={'dot-live ' + (connected ? 'online' : session ? 'offline' : '')}/>{connected ? '实时连接' : session ? '等待实时连接' : '等待本机连接'}</span>
        <div className="chrome-actions">
          <button className="chrome-action" aria-label={'切换主题，当前' + themeLabels[theme]} title={'主题 · ' + themeLabels[theme]} onClick={() => setTheme(themes[(themes.indexOf(theme) + 1) % themes.length])}><Icon name={theme}/></button>
          <button className="chrome-action" aria-label="刷新状态" title="刷新状态" onClick={refresh}><Icon name="refresh"/></button>
          {desktopBridge && <button className="chrome-action" aria-label={notifications ? '桌面通知已开启' : '开启桌面通知'} title={notifications ? '桌面通知已开启' : '开启桌面通知'} disabled={notifications} onClick={() => desktopBridge.postMessage({kind: 'enable'})}><Icon name="bell"/></button>}
        </div>
      </header>
      <div className="shell">
        <nav className="rail" aria-label="工作台导航">
          {navigation.map(([label, links]) => <div className="rail-group" key={label}>
            <div className="rail-label">{label}</div>
            {links.map(([id, name]) => {
              const isSelected = id === page || (id === 'home' && page === 'delivery');
              return <button key={id} className={isSelected ? 'selected' : ''} aria-current={isSelected ? 'page' : undefined}
                onClick={() => { if (id === 'settings') setSettingsProject(null); navigate(id); }}>
                <Icon name={id}/><span>{name}</span>{id === 'home' && attention.length > 0 && <small className="count-badge">{attention.length}</small>}
              </button>;
            })}
          </div>)}
        </nav>
        <main>
          {error && <div className="alert" role="alert"><strong>{error.message}</strong><div className="row">
            <button onClick={() => { setError(null); refresh(); }}>只刷新查询状态</button>
            {['pair_required', 'pair_expired', 'connection_lost'].includes(error.code) && <a className="button" href={nativeLink}>重新打开 Darwin</a>}
            <button className="text-button" onClick={() => setError(null)}>收起提示</button>
          </div></div>}
          {!session ? <div className="empty connect-empty"><h1>连接本机 Darwin</h1>
            <p>从 Darwin 应用打开工作台。原任务和历史保存在本机后台。</p>
            <a className="button primary" href={nativeLink}>打开 Darwin 应用</a>
            <details><summary>开发与浏览器入口</summary><p>在终端运行 <code>darwin ui</code>。配对链接只在本机使用，请勿转发。</p></details>
          </div> : <fieldset className="work-content" disabled={!!busy}>
            {page === 'home' && <Home {...{deliveries, attention, roomActivities, open, navigate, quickStartRoom, perform}}/>}
            <div hidden={page !== 'requirements'}><RequirementsHub active={page === 'requirements'} catalogRevision={catalogRevision} {...{error, projects, open, perform}}
              goSettings={(project, tab = 'projects') => goSettings(project, tab)}/></div>
            {page === 'rooms' && <RoomsPage deliveries={deliveries} projects={projects} open={open} navigate={navigate} autoCreateToken={roomsAutoCreate}/>}
            {page === 'automation' && <AutomationPage refreshKey={epoch}/>}
            {page === 'settings' && <SettingsPage activeTab={settingsTab} onTabChange={setSettingsTab} initialProject={settingsProject} projects={projects} defaultRoot={defaultRoot} sources={sources} perform={perform} reload={refresh} onCatalogChanged={() => setCatalogRevision(v => v + 1)} refreshKey={epoch}/>}
            {page === 'delivery' && (detail ? <Delivery busy={busy} error={error} delivery={detail} ledger={getLedger(detail.id)} syncReason={syncReason} liveActivities={roomActivities[detail.id]} project={projects.find(p => p.id === detail.project)}
              perform={perform} refresh={refresh} back={() => navigate('home')}/> : <p>正在读取交付记录…</p>)}
          </fieldset>}
          {busy && <BusyNotice label={busy} refresh={refresh}/>}
        </main>
      </div>
    </div>
  </AgentCapabilitiesContext.Provider>;
}

const mountNode = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (mountNode && !globalThis.__DARWIN_NO_AUTO_MOUNT__) createRoot(mountNode).render(<App/>);
