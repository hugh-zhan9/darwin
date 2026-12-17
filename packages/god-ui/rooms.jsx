import React, {useState} from 'react';
import {api, requestKey} from './api.mjs';
import {State} from './components.jsx';
import {TeamEditor} from './room-setup.jsx';
import {Room2StartForm} from './room-v2.jsx';

export function RoomsPage({deliveries, projects = [], open, navigate}) {
  const [tab, setTab] = useState('deliveries');
  const [showCreate, setShowCreate] = useState(false);
  const [templates, setTemplates] = useState(null), [cursor, setCursor] = useState(null);
  const [template, setTemplate] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const busy = feedback?.kind === 'pending';
  const rooms = deliveries.filter(d => ['room/v1', 'room/v2'].includes(d.executionMode));

  async function loadTemplates(next) {
    setFeedback({kind: 'pending', text: '正在读取团队模板…'});
    try {
      const {items, nextCursor} = await api('/room-templates' + (next ? '?cursor=' + encodeURIComponent(next) : ''));
      if (next) {
        setTemplates(rows => [...rows, ...items.filter(item => !rows.some(row => row.id === item.id))]);
      } else {
        const row = items.length ? await api('/room-templates/' + items[0].id) : null;
        setTemplates(items);
        setTemplate(row);
      }
      setCursor(nextCursor);
      setFeedback(null);
    } catch (e) { setFeedback({kind: 'error', text: e.message}); }
  }

  function showTemplates() {
    setTab('templates');
    if (!templates && !busy) loadTemplates();
  }

  async function selectTemplate(id) {
    setFeedback({kind: 'pending', text: '正在读取团队模板…'});
    try {
      setTemplate(await api('/room-templates/' + id));
      setFeedback(null);
    } catch (e) { setFeedback({kind: 'error', text: e.message}); }
  }

  async function saveTemplate(asNew) {
    setFeedback({kind: 'pending', text: '正在保存团队模板…'});
    try {
      const {id, revision, name, members} = template;
      const saved = await api('/room-templates', {requestKey: requestKey(),
        ...(asNew ? {} : {id, expectedRevision: revision}), name, members});
      const item = {...saved, name, memberCount: members.length};
      setTemplates(rows => asNew ? [...rows, item] : rows.map(row => row.id === id ? item : row));
      setTemplate({...saved, name, members});
      setFeedback({kind: 'saved', text: asNew ? '已另存为新团队模板。' : '团队模板已保存。'});
    } catch (e) { setFeedback({kind: 'error', text: e.message}); }
  }

  return <>
    <header className="page-head">
      <div><h1>小黑屋</h1><p>多 Agent 团队协作室（Swarm · Codex · AGY）：一键启动或实时协作。</p></div>
      <div className="row">
        <button className="primary" onClick={() => { setTab('deliveries'); setShowCreate(v => !v); }}>
          {showCreate ? '收起发起表单' : '直接发起小黑屋'}
        </button>
        <button onClick={() => navigate('requirements')}>从需求中心发起</button>
      </div>
    </header>
    <div className="segmented" role="group" aria-label="小黑屋视图">
      <button aria-pressed={tab === 'deliveries'} onClick={() => setTab('deliveries')}>小黑屋交付</button>
      <button aria-pressed={tab === 'templates'} onClick={showTemplates}>团队模板</button>
    </div>
    {tab === 'deliveries' && <section className="section" aria-label="小黑屋交付">
      {showCreate && (
        <Room2StartForm
          projects={projects}
          onStarted={id => { setShowCreate(false); open(id); }}
          onCancel={() => setShowCreate(false)}
        />
      )}
      {rooms.length ? <div className="list-surface">{rooms.map(d => <div className="item-row" key={d.id}>
        <div>
          <div className="row room2-list-title">
            <h3>{d.title}</h3>
            {d.executionMode === 'room/v2' ? <span className="cap-chip enabled">Swarm</span> : <span className="cap-chip">旧版只读</span>}
          </div>
          <small>{d.project} · {d.phaseLabel || d.stage}{d.summary ? ' · ' + d.summary : ''}</small>
        </div>
        <div className="row"><State value={d.state}/><button onClick={() => open(d.id)}>进入小黑屋</button></div>
      </div>)}</div> : !showCreate && <div className="empty">
        <h2>当前还没有小黑屋交付</h2>
        <p>点击右上角「直接发起小黑屋」即可启动 Swarm 协作室，或前往「需求中心」从任意需求发起。</p>
      </div>}
    </section>}
    {tab === 'templates' && <section className="panel room-templates-panel" aria-label="团队模板管理">
      {feedback && (feedback.kind === 'error'
        ? <p className="alert room-tpl-alert" role="alert">{feedback.text}</p>
        : <p className={'room-tpl-status ' + (feedback.kind === 'saved' ? 'is-saved' : 'is-pending')} role="status">
            <span className="room-tpl-dot" aria-hidden="true"/>
            <span>{feedback.text}</span>
          </p>
      )}
      {template && <fieldset className="room-template-fieldset" disabled={busy}>
        <div className="room-controls room-template-shell">
          <label className="room-tpl-field">
            <span className="room-tpl-label">团队模板</span>
            <select value={template.id} onChange={e => selectTemplate(e.target.value)}>
              {templates.map(t => <option key={t.id} value={t.id}>{t.name} · {t.memberCount}人</option>)}
            </select>
          </label>
          <label className="room-tpl-field">
            <span className="room-tpl-label">模板名称</span>
            <input value={template.name} maxLength={200} placeholder="输入模板名称" onChange={e => setTemplate({...template, name: e.target.value})}/>
          </label>
          <div className="room-tpl-actions">
            {cursor && <button type="button" onClick={() => loadTemplates(cursor)}>更多模板</button>}
            <button type="button" disabled={!template.name.trim()} onClick={() => saveTemplate(true)}>另存为新模板</button>
            <button type="button" className="primary" disabled={!template.name.trim()} onClick={() => saveTemplate(false)}>更新模板</button>
          </div>
          <TeamEditor members={template.members} onChange={members => setTemplate({...template, members})}/>
        </div>
      </fieldset>}
    </section>}
  </>;
}
