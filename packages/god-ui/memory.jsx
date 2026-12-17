import React, {useEffect, useState} from 'react';
import {api, peekCache} from './api.mjs';
import {Markdown} from './components.jsx';

const tabs = [['search', '智能检索'], ['browse', '近期记录'], ['retain', '记录经验']];

const MEMORY_TYPE_LABELS = {
  world: '事实',
  experience: '经验',
  observation: '观察',
  opinion: '观点',
  note: '笔记'
};

function formatMemoryType(type) {
  if (!type) return '记录';
  return MEMORY_TYPE_LABELS[String(type).toLowerCase()] ?? type;
}

export function MemoryPage({projects, refreshKey = 0}) {
  const [status, setStatus] = useState(() => peekCache('/memory/status') ?? null), [error, setError] = useState(null);
  const [selection, setSelection] = useState(null), [bank, setBank] = useState(''), [tab, setTab] = useState('search');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const projectId = selection ?? projects[0]?.id ?? '';
  const policy = status?.projects[projectId];
  const bankId = projectId ? policy?.bankId : bank;
  const scope = projectId ? {projectId} : {bankId: bank};
  useEffect(() => {
    let live = true;
    const cached = peekCache('/memory/status');
    if (cached) setStatus(cached);
    api('/memory/status').then(value => { if (live) { setStatus(value); setError(null); } }).catch(e => { if (live && !cached) setError(e); });
    return () => { live = false; };
  }, [refreshKey]);

  return <>
    <header className="page-head"><div><h1>项目记忆</h1><p>查询历史上下文，记录已确认的经验与事实纠偏。</p></div></header>
    <div className="toolbar memory-topbar">
      <label className="memory-project-field">
        <span className="memory-field-label">工程项目</span>
        <select value={projectId} onChange={e => {
          const val = e.target.value;
          setSelection(val);
          if (!val) setSettingsOpen(true);
        }}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.id}</option>)}
          <option value="">指定 Bank ID</option>
        </select>
      </label>
      <div className="memory-topbar-meta">
        {status ? (
          <span className={'status ' + (status.online ? 'success' : 'attention')}>
            <span className={'dot-live ' + (status.online ? 'online' : 'offline')}/>
            {status.online ? '记忆服务在线' : '记忆服务离线'}
          </span>
        ) : !error ? (
          <span className="status neutral" role="status">正在检测服务…</span>
        ) : null}
        <button type="button" aria-expanded={settingsOpen} aria-pressed={settingsOpen} onClick={() => setSettingsOpen(open => !open)}>
          记忆设置
        </button>
      </div>
    </div>
    {error && <p role="alert" className="alert">{error.message}</p>}
    {settingsOpen && (
      <section className="panel memory-settings-panel" aria-label="记忆设置">
        {projectId && policy && <MemoryPolicy key={projectId} projectId={projectId} policy={policy} overrides={status.projectOverrides[projectId]}
          saved={(result, patch) => setStatus(current => ({
            ...current, projects: {...current.projects, [projectId]: result},
            projectOverrides: {...current.projectOverrides, [projectId]: {...current.projectOverrides[projectId], ...patch}}
          }))}/>}
        <details className="task-advanced subtle-details" open={!projectId}>
          <summary>高级诊断</summary>
          {status && (
            <>
              <p className="subtle">服务响应延迟 · {status.latencyMs} ms</p>
              <h3>可用 Banks</h3>
              {status.banks.length ? <ul className="bank-list">{status.banks.map(item => <li key={item.bank_id}>
                <code>{item.bank_id}</code><small>{status.bankFacts[item.bank_id] == null ? '事实数不可用' : status.bankFacts[item.bank_id] + ' 条事实'}</small>
              </li>)}</ul> : <p className="subtle">未发现可用的 Bank。</p>}
            </>
          )}
          <form className="memory-policy memory-bank-picker" onSubmit={e => { e.preventDefault(); setSelection(''); setBank(e.currentTarget.elements.bank.value.trim()); }}>
            <label>
              <span className="memory-field-label">指定 Bank ID</span>
              <input name="bank" list="memory-banks" required defaultValue={bank} placeholder="输入自定义 Bank ID"/>
            </label>
            <datalist id="memory-banks">{status?.banks.map(item => <option key={item.bank_id} value={item.bank_id}/>)}</datalist>
            <button>使用 Bank</button>
          </form>
        </details>
      </section>
    )}
    <section className="memory-content">
      <div className="memory-nav-row">
        <div className="segmented" aria-label="记忆操作" role="group">
          {tabs.map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}
        </div>
        <p className="subtle memory-bank">当前记忆库 · {bankId ? <code>{bankId}</code> : '未选择'}</p>
      </div>
      <div key={projectId + ':' + bankId}>
        {tab === 'search' && <MemorySearch scope={scope} ready={Boolean(projectId || bankId)}/>}
        {tab === 'browse' && <MemoryBrowse bankId={bankId} refreshKey={refreshKey}/>}
        {tab === 'retain' && <MemoryRetain scope={scope} ready={Boolean(projectId || bankId)}/>}
      </div>
    </section>
  </>;
}

function MemoryPolicy({projectId, policy, overrides, saved}) {
  const [notice, setNotice] = useState(null), [busy, setBusy] = useState(false);
  async function save(e) {
    e.preventDefault();
    const fields = e.currentTarget.elements;
    const {value} = fields.enabled;
    const patch = {enabled: value === 'inherit' ? 'inherit' : value === 'true', bankId: fields.bankId.value.trim() || null};
    for (const key of ['autoRecall', 'autoRetain']) if (fields[key].checked !== policy[key]) patch[key] = fields[key].checked;
    setBusy(true);
    setNotice(null);
    try {
      const result = await api('/memory/config', {projectId, ...patch});
      saved(result, patch);
      setNotice({text: '已保存项目策略。'});
    } catch (e) { setNotice({error: true, text: e.message}); }
    finally { setBusy(false); }
  }
  return <form className="memory-policy-form" onSubmit={save}>
    <div className="memory-policy-head">
      <h3>项目记忆策略</h3>
      <span className="subtle">当前生效 · {policy.enabled ? '已启用' : '已禁用'} · <code>{policy.bankId}</code></span>
    </div>
    <fieldset className="memory-fieldset" disabled={busy}>
      <div className="memory-policy-grid">
        <label>
          <span className="memory-field-label">启用状态</span>
          <select name="enabled" defaultValue={String(overrides?.enabled ?? 'inherit')}>
            <option value="inherit">继承全局设置</option><option value="true">启用</option><option value="false">禁用</option>
          </select>
        </label>
        <label>
          <span className="memory-field-label">自定义 Bank ID</span>
          <input name="bankId" defaultValue={overrides?.bankId ?? ''} placeholder="留空则继承"/>
        </label>
        <button className="primary">保存策略</button>
      </div>
      <div className="memory-policy-checks">
        <label className="check"><input type="checkbox" name="autoRecall" defaultChecked={policy.autoRecall}/>分析 / 设计前自动召回</label>
        <label className="check"><input type="checkbox" name="autoRetain" defaultChecked={policy.autoRetain}/>决策 / 交付后自动沉淀</label>
      </div>
    </fieldset>
    {notice && <p className={notice.error ? 'alert' : 'subtle'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </form>;
}

function MemorySearch({scope, ready}) {
  const [query, setQuery] = useState(''), [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(null);
  async function submit(e) {
    e.preventDefault();
    const action = e.nativeEvent.submitter?.value ?? 'search';
    setBusy(true);
    setError(null);
    setResult(null);
    try { setResult(await api('/memory/' + action, {...scope, query: query.trim()})); }
    catch (e) { setError(e); }
    finally { setBusy(false); }
  }
  return <>
    <form className="panel memory-form memory-search-form" onSubmit={submit}>
      <div className="memory-search-row">
        <label className="memory-search-field">
          <span className="memory-field-label">查询词</span>
          <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="例如：这个项目为什么这样设计？" required/>
        </label>
        <div className="row memory-search-actions">
          <button value="search" className="primary" disabled={!ready || !query.trim() || busy}>语义搜索</button>
          <button value="reflect" disabled={!ready || !query.trim() || busy}>深度总结</button>
        </div>
      </div>
    </form>
    {busy && <p role="status">正在查询记忆…</p>}
    {error && <p className="alert" role="alert">{error.message}</p>}
    {result?.results && <MemoryRecords items={result.results}/>}
    {result?.text !== undefined && <article className="panel memory-reflect"><h2>深度总结</h2><Markdown text={result.text}/></article>}
  </>;
}

function MemoryBrowse({bankId, refreshKey = 0}) {
  const path = bankId ? '/memory/list?' + new URLSearchParams({bankId, limit: '30'}) : null;
  const [result, setResult] = useState(() => path ? (peekCache(path) ?? null) : null), [error, setError] = useState(null);
  useEffect(() => {
    if (!path) { setResult(null); return; }
    const cached = peekCache(path);
    if (cached) setResult(cached);
    let live = true;
    api(path)
      .then(value => { if (live) { setResult(value); setError(null); } })
      .catch(e => { if (live && !cached) setError(e); });
    return () => { live = false; };
  }, [path, refreshKey]);
  return <>
    {!bankId && <p className="empty">先选择工程项目或指定 Bank ID。</p>}
    {bankId && !result && !error && <p role="status">正在读取近期记忆和文档…</p>}
    {error && <p className="alert" role="alert">{error.message}</p>}
    {result && <>
      <section className="section"><h2>最近记忆</h2><MemoryRecords items={result.memories.items}/></section>
      <section className="section"><h2>文档记录</h2><MemoryRecords items={result.documents.items} documents/></section>
    </>}
  </>;
}

function MemoryRecords({items, documents = false}) {
  return items.length ? <div className="memory-records">{items.map(item => {
    const date = item.date ?? item.occurred_start ?? item.mentioned_at ?? item.created_at;
    return <article className="panel memory-record" key={item.id}>
      <div className="row between"><span className="cap-chip">{documents ? '文档' : formatMemoryType(item.type)}</span>{date && <time className="subtle">{new Date(date).toLocaleString('zh-CN')}</time>}</div>
      {documents ? <h3>{item.metadata?.title ?? item.id}</h3> : <p>{item.text}</p>}
      {item.tags?.length > 0 && <div className="chips">{item.tags.map((tag, i) => <span className="cap-chip" key={i}>{tag}</span>)}</div>}
    </article>;
  })}</div> : <p className="empty">暂无记录。</p>;
}

function MemoryRetain({scope, ready}) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(null);
  async function submit(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const {kind, title, content, tags} = form.elements;
    setBusy(true);
    setNotice(null);
    try {
      await api('/memory/retain', {...scope, kind: kind.value, title: title.value.trim(), content: content.value, tags: tags.value.split(',').map(tag => tag.trim()).filter(Boolean)});
      form.reset();
      setNotice({text: '已写入项目记忆。'});
    } catch (e) { setNotice({error: true, text: e.message}); }
    finally { setBusy(false); }
  }
  return <form className="panel memory-form memory-retain-form" onSubmit={submit}>
    <fieldset className="memory-fieldset" disabled={busy || !ready}>
      <div className="memory-retain-top">
        <label>
          <span className="memory-field-label">类型</span>
          <select name="kind"><option value="note">经验 / 决策笔记</option><option value="correction">事实纠偏</option></select>
        </label>
        <label>
          <span className="memory-field-label">标题</span>
          <input name="title" placeholder="简洁概括一条经验或纠偏结论" required/>
        </label>
      </div>
      <label>
        <span className="memory-field-label">正文</span>
        <textarea name="content" placeholder="写明背景、根因、决策或需要遵守的约定" required/>
      </label>
      <div className="memory-retain-foot">
        <label className="memory-tags-field">
          <span className="memory-field-label">标签（逗号分隔）</span>
          <input name="tags" placeholder="例如：architecture, room2"/>
        </label>
        <button className="primary">写入记忆</button>
      </div>
    </fieldset>
    {notice && <p className={notice.error ? 'alert' : 'subtle'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </form>;
}
