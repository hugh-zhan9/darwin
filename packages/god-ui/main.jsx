import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {api, connect} from './api.mjs';
import {RequirementsHub} from './requirements-hub.jsx';
import {RoomsPage} from './rooms.jsx';
import {MemoryPage} from './memory.jsx';
import {ChannelsPage} from './channels.jsx';
import {ProjectSettings} from './projects.jsx';
import {Delivery} from './delivery.jsx';
import {SessionsPage} from './sessions.jsx';
import {AutomationPage} from './automation.jsx';
import {State, BusyNotice} from './components.jsx';
import './styles.css';

const navigation = [
  ['交付', [['home', '工作台'], ['requirements', '需求中心'], ['rooms', '小黑屋']]],
  ['能力', [['memory', '项目记忆'], ['channels', '多渠道'], ['sessions', 'Agent 与会话'], ['automation', '自动化']]],
  ['系统', [['projects', '项目与连接']]]
];
const themes = ['system', 'light', 'dark'];
const themeLabels = {system: '跟随系统', light: '浅色', dark: '深色'};
const attentionStates = ['waiting', 'needs_decision', 'blocked', 'unknown'];
const icons = {
  home: 'M2 2h5v5H2z M9 2h5v5H9z M2 9h5v5H2z M9 9h5v5H9z',
  requirements: 'M5 2h6l2 2v10H3V2z M6 7h4 M6 10h4',
  rooms: 'M3 14V2h10v12H3z M10 8h.1',
  memory: 'M2 4c0-2.7 12-2.7 12 0s-12 2.7-12 0v8c0 2.7 12 2.7 12 0V4 M2 8c0 2.7 12 2.7 12 0',
  channels: 'M2 3h12v8H7l-4 3 1-3H2z M5 7h6',
  sessions: 'M2 3h12v10H2z M5 6l2 2-2 2 M8 10h3',
  automation: 'M8 2a6 6 0 1 1 0 12 6 6 0 1 1 0-12z M8 5v3l2 2',
  projects: 'M2 5V3h5l2 2h5v8H2z',
  system: 'M2 3h12v8H2z M8 11v3 M5 14h6',
  light: 'M8 1v2 M8 13v2 M1 8h2 M13 8h2 M3 3l1.5 1.5 M11.5 11.5 13 13 M13 3l-1.5 1.5 M4.5 11.5 3 13 M11 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0z',
  dark: 'M14 9a6 6 0 1 1-7-7 5.5 5.5 0 0 0 7 7z',
  refresh: 'M13 6a5.3 5.3 0 0 0-9-2L2 6m0-4v4h4m-3 4a5.3 5.3 0 0 0 9 2l2-2m0 4v-4h-4',
  bell: 'M3 11h10l-1-2V6a4 4 0 1 0-8 0v3z M6 13a2 2 0 0 0 4 0',
  arrow: 'M3 8h10 M9 4l4 4-4 4',
  attention: 'M8 2l6 6-6 6-6-6z M8 5.5v2.7 M8 10.5v.1',
  running: 'M1 8h3l2-5 3 10 2-5h4'
};
function Icon({name}) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]}/></svg>;
}
function DarwinMark() {
  return <svg className="brand-mark" aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="none">
    <rect x="0.5" y="0.5" width="31" height="31" rx="8" fill="currentColor"/>
    <path d="M9 22V10h6a6 6 0 0 1 0 12H9Zm5-8 3 2-3 2" stroke="white" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M24 8v4m-2-2h4" stroke="#c7d2fe" strokeWidth="1.35" strokeLinecap="round"/>
  </svg>;
}

function Home({projects, deliveries, attention, open, navigate}) {
  const running = deliveries.filter(d => d.state === 'running' || d.state === 'queued').length;
  const completed = deliveries.filter(d => d.state === 'completed').length;
  const cards = [
    ['attention', '需要你处理', attention.length, '待决定、待回答或待核实', () => document.getElementById('needs-attention').scrollIntoView()],
    ['running', '进行中交付', running, '执行中或排队中', () => document.getElementById('all-deliveries').scrollIntoView()],
    ['requirements', '全部交付', deliveries.length, '已完成 ' + completed + ' 项', () => document.getElementById('all-deliveries').scrollIntoView()],
    ['projects', '本机工程项目', projects.length, '查看项目与连接', () => navigate('projects')]
  ];
  return <>
    <header className="page-head home-head"><div><small>WORKSPACE / OVERVIEW</small><h1>研发工作台</h1><p>先处理需要你决定的事，其余交付继续在后台推进。</p></div>
      <button className="primary" onClick={() => navigate('requirements')}>进入需求中心 <Icon name="arrow"/></button>
    </header>
    <section className="kpi-grid" aria-label="交付概览">
      {cards.map(([icon, label, value, note, action]) => <button className="kpi-card" key={label} onClick={action}>
        <span className="kpi-label"><span className={'kpi-icon ' + icon}><Icon name={icon}/></span>{label}<span className="kpi-arrow"><Icon name="arrow"/></span></span>
        <strong>{value}</strong><small>{note}</small>
      </button>)}
    </section>
    <section className="section" id="needs-attention">
      <h2 className="section-heading">需要你处理 <span className="count-badge">{attention.length}</span></h2>
      {attention.length ? <div className="focus-grid">{attention.map(d => <article className="focus-card" key={d.id}>
        <div className="row between"><div className="row"><State value={d.state}/>{d.executionMode === 'room/v1' && <span className="cap-chip enabled">小黑屋</span>}</div><small>{d.project}</small></div>
        <h3>{d.title}</h3><p>{d.error || d.summary || '查看当前任务与下一步。'}</p>
        <button onClick={() => open(d.id)}>查看并处理 <Icon name="arrow"/></button>
      </article>)}</div> : <p className="section-empty">当前没有需要你处理的事项。</p>}
    </section>
    <section className="section" id="all-deliveries">
      <h2 className="section-heading">全部交付 <span className="count-badge">{deliveries.length}</span></h2>
      {deliveries.length ? <div className="list-surface">{deliveries.map(d => <div className="item-row" key={d.id}>
        <div><h3>{d.title}</h3><small>{d.project} · {d.summary || d.phaseLabel || d.stage}</small></div>
        <div className="row"><State value={d.state}/>{d.executionMode === 'room/v1' && <span className="cap-chip enabled">小黑屋</span>}<button onClick={() => open(d.id)}>打开 <Icon name="arrow"/></button></div>
      </div>)}</div> : <div className="empty"><h3>开始第一项交付</h3><p>从现有需求来源选择一项工作，或创建一条本地需求。</p><button onClick={() => navigate('requirements')}>选择需求</button></div>}
    </section>
  </>;
}

function App() {
  const [session, setSession] = useState(null), [error, setError] = useState(null), [busy, setBusy] = useState(false);
  const [page, setPage] = useState(() => new URLSearchParams(location.search).has('delivery') ? 'delivery' : 'home');
  const [settingsProject, setSettingsProject] = useState(null);
  const [selected, setSelected] = useState(() => new URLSearchParams(location.search).get('delivery'));
  const [projects, setProjects] = useState([]), [sources, setSources] = useState([]), [deliveries, setDeliveries] = useState([]);
  const [defaultRoot, setDefaultRoot] = useState('');
  const [detail, setDetail] = useState(null), [epoch, setEpoch] = useState(0);
  const [notifications, setNotifications] = useState(false), [loaded, setLoaded] = useState(false);
  const [connected, setConnected] = useState(false);
  const [theme, setTheme] = useState(() => {
    const stored = localStorage.getItem('darwin-theme');
    return themes.includes(stored) ? stored : 'system';
  });
  const seq = useRef(0), notices = useRef(null), pending = useRef(false);
  const desktopBridge = globalThis.webkit?.messageHandlers?.godNotifications;
  const refresh = () => setEpoch(value => value + 1);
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
    if (!session) return;
    let live = true;
    Promise.all([api('/projects'), api('/deliveries')]).then(([p, d]) => {
      if (live) { setProjects(p.projects); setDefaultRoot(p.defaultRoot ?? ''); setSources(p.sources); setDeliveries(d.deliveries); setLoaded(true); }
    }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, [session, epoch]);
  useEffect(() => {
    if (!session || !selected) return;
    const token = ++seq.current;
    api('/deliveries/' + selected).then(d => { if (token === seq.current) setDetail(d); })
      .catch(e => { if (token === seq.current) setError(e); });
    return () => { seq.current++; };
  }, [session, selected, epoch]);
  useEffect(() => {
    if (!session) return;
    const events = new EventSource('/api/events?after=' + session.eventCursor);
    const connectionError = {code: 'connection_lost', message: '实时连接中断；已保存的工作保留。可以只刷新查询，或通过本机入口重新连接。'};
    let timer;
    const changed = () => { clearTimeout(timer); timer = setTimeout(refresh, 100); };
    events.addEventListener('change', changed);
    events.addEventListener('reset', changed);
    events.onopen = () => { setConnected(true); setError(old => old === connectionError ? null : old); };
    events.onerror = () => { setConnected(false); setError(connectionError); };
    return () => { clearTimeout(timer); events.close(); };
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
    if (notices.current) for (const d of deliveries) {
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
  const navigate = next => {
    setPage(next);
    setSelected(null);
    history.replaceState(null, '', '/');
    window.scrollTo(0, 0);
  };
  const attention = deliveries.filter(d => attentionStates.includes(d.state));
  const nativeLink = 'darwin://workbench' + (selected ? '?delivery=' + encodeURIComponent(selected) : '');

  return <div className="app">
    <header className="chrome">
      <div className="brand"><DarwinMark/><span>Darwin</span><small>研发工作台</small></div>
      <span className="connection" role="status"><span className={'dot-live ' + (connected ? 'online' : session ? 'offline' : '')}/>{connected ? '实时连接' : session ? '等待实时连接' : '等待本机连接'}</span>
      <div className="chrome-actions">
        <button className="chrome-action" aria-label={'切换主题，当前' + themeLabels[theme]} title={'主题 · ' + themeLabels[theme]} onClick={() => setTheme(themes[(themes.indexOf(theme) + 1) % themes.length])}><Icon name={theme}/></button>
        <button className="chrome-action" aria-label="刷新状态" title="刷新状态" onClick={refresh}><Icon name="refresh"/></button>
        <button className="chrome-action" aria-label={notifications ? '桌面通知已开启' : '开启桌面通知'} title={!desktopBridge ? '仅桌面应用支持通知' : notifications ? '桌面通知已开启' : '开启桌面通知'} disabled={!desktopBridge || notifications} onClick={() => desktopBridge.postMessage({kind: 'enable'})}><Icon name="bell"/></button>
      </div>
    </header>
    <div className="shell">
      <nav className="rail" aria-label="工作台导航">
        {navigation.map(([label, links]) => <div className="rail-group" key={label}>
          <div className="rail-label">{label}</div>
          {links.map(([id, name]) => {
            const selected = id === page || (id === 'home' && page === 'delivery');
            return <button key={id} className={selected ? 'selected' : ''} aria-current={selected ? 'page' : undefined}
              onClick={() => { if (id === 'projects') setSettingsProject(null); navigate(id); }}>
              <Icon name={id}/><span>{name}</span>{id === 'home' && attention.length > 0 && <small className="count-badge">{attention.length}</small>}
            </button>;
          })}
        </div>)}
        <footer><strong>本机工作区</strong><br/>任务在后台执行，关窗不丢失工作。</footer>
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
          {page === 'home' && <Home {...{projects, deliveries, attention, open, navigate}}/>}
          <div hidden={page !== 'requirements'}><RequirementsHub active={page === 'requirements'} {...{error, projects, open, perform}}
            goSettings={project => { setSettingsProject(project || null); navigate('projects'); }}/></div>
          {page === 'rooms' && <RoomsPage deliveries={deliveries} open={open} navigate={navigate}/>}
          {page === 'memory' && <MemoryPage projects={projects}/>}
          {page === 'channels' && <ChannelsPage refreshKey={epoch}/>}
          {page === 'sessions' && <SessionsPage projects={projects}/>}
          {page === 'automation' && <AutomationPage/>}
          {page === 'projects' && <ProjectSettings initialProject={settingsProject} projects={projects} defaultRoot={defaultRoot} sources={sources} perform={perform} reload={refresh}/>}
          {page === 'delivery' && (detail ? <Delivery busy={busy} error={error} delivery={detail} project={projects.find(p => p.id === detail.project)}
            perform={perform} refresh={refresh} back={() => navigate('home')}/> : <p>正在读取交付记录…</p>)}
        </fieldset>}
        {busy && <BusyNotice label={busy} refresh={refresh}/>}
      </main>
    </div>
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
