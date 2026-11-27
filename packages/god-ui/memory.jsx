import React, {useEffect, useState} from 'react';
import {api} from './api.mjs';
import {Markdown} from './components.jsx';

const tabs = [['search', '语义检索 & Reflect'], ['browse', '记忆浏览'], ['retain', '写入与纠偏']];

export function MemoryPage({projects}) {
  const [status, setStatus] = useState(null), [error, setError] = useState(null);
  const [selection, setSelection] = useState(null), [bank, setBank] = useState(''), [tab, setTab] = useState('search');
  const projectId = selection ?? projects[0]?.id ?? '';
  const policy = status?.projects[projectId];
  const bankId = projectId ? policy?.bankId : bank;
  const scope = projectId ? {projectId} : {bankId: bank};
  useEffect(() => {
    let live = true;
    api('/memory/status').then(value => { if (live) setStatus(value); }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, []);

  return <>
    <header className="page-head"><div><small>KNOWLEDGE</small><h1>项目记忆</h1><p>查询历史上下文，记录已确认的经验与事实纠偏。</p></div></header>
    <div className="memory-layout">
      <aside className="memory-sidebar">
        <section className="panel" aria-label="Hindsight 状态">
          <div className="row between"><h2>Hindsight 状态</h2>
            {status && <span className={'status ' + (status.online ? 'success' : 'attention')}><span className={'dot-live ' + (status.online ? 'online' : 'offline')}/>{status.online ? '在线' : '离线'}</span>}
          </div>
          {error && <p role="alert" className="alert">{error.message}</p>}
          {!status && !error && <p role="status" className="subtle">正在检测服务…</p>}
          {status && <>
            <p className="subtle">服务响应 · {status.latencyMs} ms</p>
            <h3>可用 Banks</h3>
            {status.banks.length ? <ul className="bank-list">{status.banks.map(item => <li key={item.bank_id}>
              <code>{item.bank_id}</code><small>{status.bankFacts[item.bank_id] == null ? '事实数不可用' : status.bankFacts[item.bank_id] + ' 条事实'}</small>
            </li>)}</ul> : <p className="subtle">未发现可用的 Bank。</p>}
          </>}
        </section>
        <section className="panel memory-scope">
          <label>工程项目<select value={projectId} onChange={e => setSelection(e.target.value)}>
            <option value="">指定 Bank ID</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.id}</option>)}
          </select></label>
          {!projectId && <form onSubmit={e => { e.preventDefault(); setBank(e.currentTarget.elements.bank.value.trim()); }}>
            <label>Bank ID<input name="bank" list="memory-banks" required defaultValue={bank}/></label>
            <datalist id="memory-banks">{status?.banks.map(item => <option key={item.bank_id} value={item.bank_id}/>)}</datalist>
            <button>使用 Bank</button>
          </form>}
          {projectId && policy && <MemoryPolicy key={projectId} projectId={projectId} policy={policy} overrides={status.projectOverrides[projectId]}
            saved={(result, patch) => setStatus(current => ({
              ...current, projects: {...current.projects, [projectId]: result},
              projectOverrides: {...current.projectOverrides, [projectId]: {...current.projectOverrides[projectId], ...patch}}
            }))}/>}
        </section>
      </aside>
      <section className="memory-content">
        <div className="segmented" aria-label="记忆操作" role="group">
          {tabs.map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}
        </div>
        <p className="subtle memory-bank">当前 Bank · {bankId ? <code>{bankId}</code> : '未选择'}</p>
        <div key={projectId + ':' + bankId}>
          {tab === 'search' && <MemorySearch scope={scope} ready={Boolean(projectId || bankId)}/>}
          {tab === 'browse' && <MemoryBrowse bankId={bankId}/>}
          {tab === 'retain' && <MemoryRetain scope={scope} ready={Boolean(projectId || bankId)}/>}
        </div>
      </section>
    </div>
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
  return <form className="memory-policy" onSubmit={save}><h3>项目记忆策略</h3>
    <fieldset className="dialog-content" disabled={busy}>
      <label>启用状态<select name="enabled" defaultValue={String(overrides?.enabled ?? 'inherit')}>
        <option value="inherit">继承全局设置</option><option value="true">启用</option><option value="false">禁用</option>
      </select></label>
      <label>自定义 Bank ID<input name="bankId" defaultValue={overrides?.bankId ?? ''} placeholder="留空则继承"/></label>
      <p className="subtle">当前生效 · {policy.enabled ? '已启用' : '已禁用'} · <code>{policy.bankId}</code></p>
      <label className="check"><input type="checkbox" name="autoRecall" defaultChecked={policy.autoRecall}/>分析 / 设计前自动召回</label>
      <label className="check"><input type="checkbox" name="autoRetain" defaultChecked={policy.autoRetain}/>决策 / 交付后自动沉淀</label>
      <button className="primary">保存策略</button>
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
    <form className="panel memory-form" onSubmit={submit}>
      <label>查询词<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="例如：这个项目为什么这样设计？" required/></label>
      <div className="row">
        <button value="search" className="primary" disabled={!ready || !query.trim() || busy}>语义召回</button>
        <button value="reflect" disabled={!ready || !query.trim() || busy}>深度 Reflect</button>
      </div>
      <p className="subtle">历史只读参考，不构成授权。</p>
    </form>
    {busy && <p role="status">正在查询记忆…</p>}
    {error && <p className="alert" role="alert">{error.message}</p>}
    {result?.results && <MemoryRecords items={result.results}/>}
    {result?.text !== undefined && <article className="panel"><h2>Reflect 结果</h2><Markdown text={result.text}/></article>}
  </>;
}

function MemoryBrowse({bankId}) {
  const [result, setResult] = useState(null), [error, setError] = useState(null);
  useEffect(() => {
    if (!bankId) return;
    let live = true;
    api('/memory/list?' + new URLSearchParams({bankId, limit: '30'}))
      .then(value => { if (live) setResult(value); }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, [bankId]);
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
      <div className="row between"><span className="cap-chip">{documents ? '文档' : item.type}</span>{date && <time className="subtle">{new Date(date).toLocaleString('zh-CN')}</time>}</div>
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
  return <form className="panel memory-form" onSubmit={submit}>
    <fieldset className="dialog-content" disabled={busy || !ready}>
      <label>类型<select name="kind"><option value="note">经验 / 决策笔记</option><option value="correction">事实纠偏</option></select></label>
      <label>标题<input name="title" required/></label>
      <label>正文<textarea name="content" required/></label>
      <label>标签（逗号分隔）<input name="tags"/></label>
      <button className="primary">写入记忆</button>
    </fieldset>
    {notice && <p className={notice.error ? 'alert' : 'subtle'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </form>;
}
