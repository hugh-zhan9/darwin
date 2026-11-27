import React, {useState} from 'react';
import {api, requestKey} from './api.mjs';
import {State} from './components.jsx';
import {TeamEditor} from './room-setup.jsx';

export function RoomsPage({deliveries, open, navigate}) {
  const [tab, setTab] = useState('deliveries');
  const [templates, setTemplates] = useState(null), [cursor, setCursor] = useState(null);
  const [template, setTemplate] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const busy = feedback?.kind === 'pending';
  const rooms = deliveries.filter(d => d.executionMode === 'room/v1');

  async function loadTemplates(next) {
    setFeedback({kind: 'pending', text: '正在读取团队模板…'});
    try {
      const {items, nextCursor} = await api('/room-templates' + (next ? '?cursor=' + encodeURIComponent(next) : ''));
      if (next) {
        setTemplates(rows => [...rows, ...items.filter(item => !rows.some(row => row.id === item.id))]);
      } else {
        const row = await api('/room-templates/' + items[0].id);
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
      <div><small>DARK ROOM</small><h1>小黑屋</h1><p>多 Agent 团队协作室（Codex · Claude · AGY）：查看小黑屋交付或管理团队模板。</p></div>
      <button className="primary" onClick={() => navigate('requirements')}>从需求中心发起小黑屋</button>
    </header>
    <div className="segmented" role="group" aria-label="小黑屋视图">
      <button aria-pressed={tab === 'deliveries'} onClick={() => setTab('deliveries')}>小黑屋交付</button>
      <button aria-pressed={tab === 'templates'} onClick={showTemplates}>团队模板</button>
    </div>
    {tab === 'deliveries' && <section className="section" aria-label="小黑屋交付">
      {rooms.length ? <div className="list-surface">{rooms.map(d => <div className="item-row" key={d.id}>
        <div><h3>{d.title}</h3><small>{d.project} · {d.phaseLabel || d.stage} · {d.summary || ''}</small></div>
        <div className="row"><State value={d.state}/><button onClick={() => open(d.id)}>进入小黑屋</button></div>
      </div>)}</div> : <div className="empty">
        <h2>当前还没有小黑屋交付</h2>
        <p>前往「需求中心」（飞书项目、GitHub 或本地需求），打开任意需求并在协作方式选择「小黑屋团队协作」即可启动。</p>
        <button className="primary" onClick={() => navigate('requirements')}>前往需求中心</button>{' '}
        <button onClick={showTemplates}>管理团队模板</button>
      </div>}
    </section>}
    {tab === 'templates' && <section className="panel" aria-label="团队模板管理">
      {feedback && (feedback.kind === 'error' ? <p className="alert" role="alert">{feedback.text}</p> : <p role="status">{feedback.text}</p>)}
      {template && <fieldset className="room-controls" disabled={busy}>
        <label>团队模板<select value={template.id} onChange={e => selectTemplate(e.target.value)}>
          {templates.map(t => <option key={t.id} value={t.id}>{t.name} · {t.memberCount}人</option>)}
        </select></label>
        {cursor && <button type="button" onClick={() => loadTemplates(cursor)}>更多模板</button>}
        <label>模板名称<input value={template.name} maxLength={200} onChange={e => setTemplate({...template, name: e.target.value})}/></label>
        <TeamEditor members={template.members} onChange={members => setTemplate({...template, members})}/>
        <div className="row">
          <button type="button" className="primary" disabled={!template.name.trim()} onClick={() => saveTemplate(false)}>更新模板</button>
          <button type="button" disabled={!template.name.trim()} onClick={() => saveTemplate(true)}>另存为新模板</button>
        </div>
      </fieldset>}
    </section>}
  </>;
}
