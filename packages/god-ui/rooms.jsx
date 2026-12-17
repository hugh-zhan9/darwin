import React, {useEffect, useState} from 'react';
import {State} from './components.jsx';
import {Room2StartForm} from './room-v2.jsx';

export function RoomsPage({deliveries, projects = [], open, navigate, autoCreateToken = 0}) {
  const [modeFilter, setModeFilter] = useState('all');
  const [showCreate, setShowCreate] = useState(() => autoCreateToken > 0);
  const rooms = deliveries.filter(d => ['room/v1', 'room/v2'].includes(d.executionMode));
  const legacyCount = rooms.filter(d => d.executionMode === 'room/v1').length;
  const swarmCount = rooms.filter(d => d.executionMode === 'room/v2').length;
  const visibleRooms = modeFilter === 'swarm'
    ? rooms.filter(d => d.executionMode === 'room/v2')
    : modeFilter === 'legacy'
      ? rooms.filter(d => d.executionMode === 'room/v1')
      : rooms;

  useEffect(() => {
    if (autoCreateToken > 0) setShowCreate(true);
  }, [autoCreateToken]);

  return <>
    <header className="page-head">
      <div><h1>小黑屋</h1><p>多 Agent Swarm 协作室：单协调员起手，按需动态召集协作者与独立验收员。</p></div>
      <div className="row">
        <button className="primary" onClick={() => setShowCreate(v => !v)}>
          {showCreate ? '收起发起表单' : '直接发起小黑屋'}
        </button>
        <button onClick={() => navigate('requirements')}>从需求中心发起</button>
      </div>
    </header>
    {legacyCount > 0 && (
      <div className="segmented" role="group" aria-label="小黑屋类型筛选">
        <button type="button" aria-pressed={modeFilter === 'all'} onClick={() => setModeFilter('all')}>全部 ({rooms.length})</button>
        <button type="button" aria-pressed={modeFilter === 'swarm'} onClick={() => setModeFilter('swarm')}>Swarm ({swarmCount})</button>
        <button type="button" aria-pressed={modeFilter === 'legacy'} onClick={() => setModeFilter('legacy')}>旧版归档 ({legacyCount})</button>
      </div>
    )}
    <section className="section" aria-label="小黑屋交付">
      {showCreate && (
        <Room2StartForm
          projects={projects}
          onStarted={id => { setShowCreate(false); open(id); }}
          onCancel={() => setShowCreate(false)}
        />
      )}
      {visibleRooms.length ? <div className="list-surface">{visibleRooms.map(d => <div className="item-row" key={d.id}>
        <div>
          <div className="row room2-list-title">
            <h3>{d.title}</h3>
            {d.executionMode === 'room/v2' ? <span className="cap-chip enabled">Swarm</span> : <span className="cap-chip">旧版</span>}
            {d.requirementRef?.objectId && <span className="cap-chip">来源 #{d.requirementRef.objectId}</span>}
          </div>
          <small>{d.project} · {d.phaseLabel || d.stage}{d.summary ? ' · ' + d.summary : ''}</small>
        </div>
        <div className="row"><State value={d.state}/><button onClick={() => open(d.id)}>进入小黑屋</button></div>
      </div>)}</div> : !showCreate && <div className="empty">
        <h2>当前还没有小黑屋交付</h2>
        <p>点击右上角「直接发起小黑屋」即可启动 Swarm 协作室，或前往「需求中心」从任意需求发起。</p>
      </div>}
    </section>
  </>;
}
