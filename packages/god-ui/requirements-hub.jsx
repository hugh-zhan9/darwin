import React, {useEffect, useState} from 'react';
import {api, requestKey} from './api.mjs';
import {Dialog, Markdown} from './components.jsx';
import {AgentPicker, DirectoryPicker} from './repositories.jsx';
import {Requirements} from './requirements.jsx';
import {RoomSetup} from './room-setup.jsx';

const tabs = [['meegle', '飞书项目'], ['github', 'GitHub'], ['local', '本地需求']];
const priorities = {high: '高', normal: '普通', low: '低'};

export function RequirementsHub({active, error, projects, open, perform, goSettings}) {
  const [tab, setTab] = useState('meegle');
  return <>
    <header className="page-head"><div><small>INTAKE</small><h1>需求中心</h1><p>从飞书项目、GitHub 或本地需求开始交付。</p></div></header>
    <div className="segmented" role="group" aria-label="需求来源">
      {tabs.map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}
    </div>
    <div hidden={tab !== 'meegle'} className="hub-source">
      <Requirements active={active && tab === 'meegle'} error={error} projects={projects} open={open} perform={perform} goSettings={goSettings}/>
    </div>
    {active && tab === 'github' && <GitHubRequirements {...{projects, open, perform, goSettings}}/>}
    {active && tab === 'local' && <LocalRequirements {...{projects, open, perform, goSettings}}/>}
  </>;
}

function GitHubRequirements({projects, open, perform, goSettings}) {
  const [sources, setSources] = useState(null), [sourceId, setSourceId] = useState('');
  const [type, setType] = useState('all'), [query, setQuery] = useState('');
  const [search, setSearch] = useState({query: ''}), [items, setItems] = useState(null);
  const [preview, setPreview] = useState(null), [error, setError] = useState(null), [viewing, setViewing] = useState(false);
  const [editing, setEditing] = useState(null), [deleting, setDeleting] = useState(false), [removing, setRemoving] = useState(false);
  const source = sources?.find(s => s.id === sourceId);
  useEffect(() => {
    let live = true;
    api('/sources/github').then(({sources}) => {
      if (!live) return;
      setSources(sources);
      setSourceId(sources[0]?.id ?? '');
    }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!sourceId) return;
    let live = true;
    setItems(null);
    setError(null);
    api('/sources/github/browse', {sourceId, type, query: search.query})
      .then(({items}) => { if (live) setItems(items); })
      .catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, [sourceId, type, search]);

  async function view(item) {
    setError(null);
    setViewing(true);
    try { setPreview(await api('/sources/github/preview', {sourceId, objectId: item.id, type: item.type})); }
    catch (e) { setError(e); }
    finally { setViewing(false); }
  }

  async function refreshSources(id) {
    const {sources} = await api('/sources/github');
    setSources(sources);
    setSourceId(id ?? sources[0]?.id ?? '');
    setSearch({query});
  }

  async function remove() {
    setRemoving(true);
    setError(null);
    try {
      await api('/sources/github/delete', {id: sourceId});
      setDeleting(false);
      await refreshSources();
    } catch (e) { setError(e); }
    finally { setRemoving(false); }
  }

  const addButton = <button className="primary" type="button" onClick={() => setEditing({})}>添加 GitHub 仓库</button>;
  return <section className="hub-source" aria-label="GitHub Issue / PR">
    {error && !deleting && <p className="alert" role="alert">{error.message}</p>}
    {!sources && !error && <p role="status">正在读取 GitHub 来源…</p>}
    {sources?.length === 0 && <div className="empty"><h2>尚未配置 GitHub 来源</h2>
      <p>先运行 <code>gh auth login --hostname github.com</code>，然后添加仓库并关联本机项目。</p>
      {addButton}
      <details className="github-config"><summary>GitHub 来源配置示例</summary>
        <p>手动配置时，将来源加入 <code>config.json</code> 的 <code>sources</code> 数组，替换项目、仓库与账号后重启 Darwin。</p>
        <p><code>cliPath</code> 使用 <code>command -v gh</code> 的结果。<code>profile</code> 填 GitHub 登录名，<code>account</code> 和 <code>trustedActors</code> 填 GitHub 用户节点 ID，可用 <code>gh api user --jq .node_id</code> 查询自己的 ID。</p>
        <pre>{`{
  "id": "github-demo", "provider": "github", "enabled": true, "manualOnly": true,
  "host": "github.com", "container": "owner/repo", "project": "demo",
  "profile": "owner", "account": "USER_NODE_ID", "cliPath": "/opt/homebrew/bin/gh",
  "types": ["issue", "pr"], "agent": "codex", "mode": "write",
  "initialSync": "baseline", "trustedActors": ["USER_NODE_ID"], "filters": { "states": ["open"] },
  "pollIntervalSeconds": 3600, "maxPages": 5, "maxItems": 500
}`}</pre>
      </details>
    </div>}
    {sources?.length > 0 && <>
      <form className="panel toolbar hub-toolbar" onSubmit={e => { e.preventDefault(); setSearch({query}); }}>
        <label>GitHub 来源<select value={sourceId} disabled={viewing} onChange={e => setSourceId(e.target.value)}>{sources.map(source => <option key={source.id} value={source.id}>{source.container} · {source.id}</option>)}</select></label>
        <label>类型<select name="type" value={type} disabled={viewing} onChange={e => setType(e.target.value)}><option value="all">全部</option><option value="issue">Issue</option><option value="pr">PR</option></select></label>
        <label className="grow">关键词<input type="search" value={query} onChange={e => setQuery(e.target.value)}/></label>
        <button>搜索</button>
        {addButton}
        <button type="button" disabled={!source || viewing} onClick={() => setEditing(source)}>编辑来源</button>
        <button className="danger" type="button" disabled={!source || viewing} onClick={() => { setError(null); setDeleting(true); }}>删除来源</button>
      </form>
      {!items && !error && <p role="status">正在检索 GitHub 需求…</p>}
      {items?.length === 0 && <p className="empty">没有匹配的 Issue 或 PR。</p>}
      {items?.length > 0 && <div className="list-surface">{items.map(item => <div className="item-row" key={item.sourceKey}>
        <div><h3>{item.title}</h3><small>{item.type === 'pr' ? 'PR' : 'Issue'} #{item.id} · {item.platformState}</small></div>
        <button disabled={viewing} onClick={() => view(item)}>查看详情</button>
      </div>)}</div>}
    </>}
    {editing && <GitHubSourceEditor source={editing} {...{projects, goSettings}} close={() => setEditing(null)}
      saved={id => { setEditing(null); refreshSources(id).catch(setError); }}/>}
    {deleting && <Dialog title="删除 GitHub 来源" close={() => setDeleting(false)} busy={removing}>
      {error && <p className="alert" role="alert">{error.message}</p>}
      <p>确定删除来源 {sourceId}？</p>
      <footer><button className="danger" onClick={remove}>确认删除</button></footer>
    </Dialog>}
    {preview && <DevelopmentDialog {...{preview, projects, open, perform, goSettings}} close={() => setPreview(null)}/>}
  </section>;
}

function GitHubSourceEditor({source, projects, goSettings, close, saved}) {
  const [identity, setIdentity] = useState({host: source.host ?? 'github.com', cliPath: source.cliPath ?? '',
    profile: source.profile ?? '', account: source.account ?? '', trustedActors: source.trustedActors?.join(', ') ?? ''});
  const [agent, setAgent] = useState(source.agent ?? 'codex');
  const [probe, setProbe] = useState(null), [probing, setProbing] = useState(false);
  const [error, setError] = useState(null), [busy, setBusy] = useState(false);

  async function probeGh(host) {
    setProbing(true);
    try {
      const result = await api('/sources/github/probe?host=' + encodeURIComponent(host));
      setProbe(result);
      if (result.profile) setIdentity(previous => ({
        ...previous, cliPath: result.cliPath, profile: result.profile,
        account: previous.account || result.account, trustedActors: previous.trustedActors || result.account
      }));
    } catch (e) { setProbe({error: e.message}); }
    finally { setProbing(false); }
  }
  useEffect(() => { void probeGh(identity.host); }, []);

  async function submit(e) {
    e.preventDefault();
    const fields = e.currentTarget.elements;
    const types = [...fields.types].filter(input => input.checked).map(input => input.value);
    if (!types.length) { setError(Error('请至少选择一种工作项类型。')); return; }
    const split = value => value.split(',').map(part => part.trim()).filter(Boolean);
    setBusy(true);
    setError(null);
    try {
      const result = await api('/sources/github/save', {
        ...(source.id ? {originalId: source.id} : {}),
        id: fields.id.value.trim(), container: fields.container.value.trim(), project: fields.project.value,
        types, agent, enabled: fields.enabled.checked, manualOnly: fields.manualOnly.checked,
        host: identity.host.trim(), cliPath: identity.cliPath.trim(), profile: identity.profile.trim(), account: identity.account.trim(),
        trustedActors: split(identity.trustedActors), states: split(fields.states.value)
      });
      saved(result.source?.id ?? result.id);
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  }

  return <Dialog title={source.id ? '编辑 GitHub 来源' : '添加 GitHub 仓库'} close={close} busy={busy}>
    {error && <p className="alert" role="alert">{error.message}</p>}
    <div className="row between probe-status"><span role="status">
      {probing ? '正在探测 gh…' : probe?.profile ? '已检测到 gh 登录：@' + probe.profile : probe?.error ?? '未检测到 gh 登录，请先运行 gh auth login。'}
    </span><button type="button" disabled={probing} onClick={() => probeGh(identity.host.trim())}>重新探测 gh</button></div>
    <form className="dialog-form" onSubmit={submit}>
      <label>GitHub 仓库（owner/repo）<input name="container" list="github-repos-list" required placeholder="owner/repo" defaultValue={source.container}/></label>
      <datalist id="github-repos-list">{probe?.repos?.map(repo => { const name = typeof repo === 'string' ? repo : repo.fullName; return <option key={name} value={name}/>; })}</datalist>
      <label>关联本机项目<select name="project" required defaultValue={source.project ?? projects[0]?.id}>
        <option value="">选择工程项目</option>{projects.map(p => <option key={p.id}>{p.id}</option>)}
      </select></label>
      {!projects.length && <p className="subtle">尚未配置本机项目。 <button type="button" onClick={() => goSettings()}>配置工程项目</button></p>}
      <fieldset><legend>工作项类型</legend><div className="row">{[['issue', 'Issue'], ['pr', 'PR']].map(([id, label]) =>
        <label className="check" key={id}><input type="checkbox" name="types" value={id} defaultChecked={source.types?.includes(id) ?? true}/>{label}</label>
      )}</div></fieldset>
      <fieldset><legend>默认 Agent</legend><AgentPicker value={agent} onChange={setAgent}/></fieldset>
      <label className="check"><input type="checkbox" name="enabled" defaultChecked={source.enabled ?? true}/>启用此来源</label>
      <label className="check"><input type="checkbox" name="manualOnly" defaultChecked={source.manualOnly ?? true}/>仅手动触发（不在后台自动轮询）</label>
      <details><summary>高级与身份设置（gh 自动探测）</summary>
        <label>来源 ID<input name="id" readOnly={!!source.id} placeholder="留空自动生成" defaultValue={source.id}/></label>
        {Object.entries({host: 'GitHub Host', cliPath: 'gh 路径 (cliPath)', profile: 'GitHub 用户名 (profile)',
          account: '用户节点 ID (account)', trustedActors: '信任操作人 (trustedActors，逗号分隔)'}).map(([name, label]) =>
          <label key={name}>{label}<input name={name} value={identity[name]} onChange={e => setIdentity({...identity, [name]: e.target.value})}/></label>
        )}
        <label>状态筛选 (states，默认 open)<input name="states" defaultValue={source.filters?.states.join(', ') ?? 'open'}/></label>
      </details>
      <footer><button className="primary" disabled={!projects.length || probing}>保存来源</button></footer>
    </form>
  </Dialog>;
}

function LocalRequirements({projects, open, perform, goSettings}) {
  const [project, setProject] = useState(''), [query, setQuery] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false), [search, setSearch] = useState({query: ''});
  const [items, setItems] = useState(null), [error, setError] = useState(null), [editing, setEditing] = useState(null), [preview, setPreview] = useState(null);
  const refresh = () => setSearch(previous => ({...previous}));
  useEffect(() => {
    let live = true;
    const filters = new URLSearchParams({query: search.query, includeArchived: includeArchived ? '1' : '0'});
    if (project) filters.set('project', project);
    setItems(null);
    setError(null);
    api('/sources/local?' + filters).then(({items}) => { if (live) setItems(items); })
      .catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, [project, includeArchived, search]);

  return <section className="hub-source" aria-label="本地需求">
    <form className="panel toolbar hub-toolbar" onSubmit={e => { e.preventDefault(); setSearch({query}); }}>
      <label>按项目筛选<select value={project} onChange={e => setProject(e.target.value)}><option value="">全部项目</option>{projects.map(p => <option key={p.id} value={p.id}>{p.id}</option>)}</select></label>
      <label className="grow">关键词<input type="search" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <button>搜索</button>
      <label className="check toolbar-check"><input type="checkbox" checked={includeArchived} onChange={e => setIncludeArchived(e.target.checked)}/>显示已归档</label>
      <button className="primary" type="button" disabled={!projects.length} onClick={() => setEditing({project: project || projects[0].id})}>新建本地需求</button>
    </form>
    {error && <p className="alert" role="alert">{error.message}</p>}
    {!items && !error && <p role="status">正在读取本地需求…</p>}
    {items?.length === 0 && <div className="empty"><h2>没有匹配的本地需求</h2>{!projects.length && <button onClick={() => goSettings()}>配置工程项目</button>}</div>}
    {items?.length > 0 && <div className="list-surface">{items.map(item => <div className="item-row" key={item.id}>
      <div><h3>{item.title}</h3><small>{item.project} · {priorities[item.priority] ?? item.priority}优先级{item.state === 'archived' && ' · 已归档'}</small>
        {item.labels.length > 0 && <div className="chips">{item.labels.map((label, i) => <span className="cap-chip" key={i}>{label}</span>)}</div>}
      </div>
      <div className="row"><button onClick={() => setEditing(item)}>编辑</button>
        <button onClick={() => perform(async () => {
          await api('/sources/local/update', {id: item.id, expectedRevision: item.revision, state: item.state === 'archived' ? 'open' : 'archived'});
          refresh();
        })}>{item.state === 'archived' ? '恢复' : '归档'}</button>
        {item.state === 'open' && <button className="primary" onClick={() => setPreview({
          projectId: item.project, sourceId: 'local-' + item.project, objectId: item.id, type: 'requirement',
          requirement: {title: item.title, body: item.body + (item.acceptance ? '\n\n## 验收标准\n' + item.acceptance : '')}
        })}>转入开发</button>}
      </div>
    </div>)}</div>}
    {editing && <LocalEditor item={editing} projects={projects} close={() => setEditing(null)} saved={() => { setEditing(null); refresh(); }}/>}
    {preview && <DevelopmentDialog {...{preview, projects, open, perform, goSettings}} close={() => setPreview(null)}/>}
  </section>;
}

function LocalEditor({item, projects, close, saved}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(null);
  const editing = Boolean(item.id);
  async function submit(e) {
    e.preventDefault();
    const {project, title, priority, labels, body, acceptance} = e.currentTarget.elements;
    setBusy(true);
    setError(null);
    try {
      const fields = {title: title.value.trim(), priority: priority.value, labels: labels.value.split(',').map(x => x.trim()).filter(Boolean), body: body.value, acceptance: acceptance.value};
      await (editing
        ? api('/sources/local/update', {...fields, id: item.id, expectedRevision: item.revision})
        : api('/sources/local', {...fields, project: project.value}));
      saved();
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  }
  return <Dialog title={editing ? '编辑本地需求' : '新建本地需求'} close={close} busy={busy}>
    {error && <p className="alert" role="alert">{error.message}</p>}
    <form className="dialog-form" onSubmit={submit}>
      <div className="form-grid">
        <label>工程项目<select name="project" defaultValue={item.project} disabled={editing} required>
          {editing ? <option>{item.project}</option> : projects.map(p => <option key={p.id}>{p.id}</option>)}
        </select></label>
        <label>优先级<select name="priority" defaultValue={item.priority ?? 'normal'}>{Object.entries(priorities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      <label>标题<input name="title" required maxLength={200} defaultValue={item.title}/></label>
      <label>标签（逗号分隔）<input name="labels" defaultValue={item.labels?.join(', ')}/></label>
      <label>需求描述<textarea name="body" defaultValue={item.body}/></label>
      <label>验收标准<textarea name="acceptance" defaultValue={item.acceptance}/></label>
      <footer><button className="primary">保存需求</button></footer>
    </form>
  </Dialog>;
}

function DevelopmentDialog({preview, projects, close, open, perform, goSettings}) {
  const project = projects.find(p => p.id === preview.projectId);
  const [projectId, setProjectId] = useState(project?.id ?? '');
  const [directory, setDirectory] = useState(project?.directory ?? project?.root ?? '');
  const [agent, setAgent] = useState(project?.executor ?? 'codex'), [notifyFeishu, setNotifyFeishu] = useState(true);
  const [collaboration, setCollaboration] = useState('single');
  const [existing, setExisting] = useState(preview.existingDeliveryId);
  const [busy, setBusy] = useState(false), [error, setError] = useState(null);
  const enter = id => { close(); open(id); };
  const start = () => perform(async () => {
    setBusy(true);
    setError(null);
    const {sourceId, objectId, type} = preview;
    try {
      const prepared = await api('/requirements/prepare', {projectId, sourceId, objectId, type, directoryMode: true, directory});
      if (prepared.existingDeliveryId) { setExisting(prepared.existingDeliveryId); return; }
      const result = await api('/deliveries', {
        projectId: prepared.projectId, sourceId: prepared.sourceId, objectId, type,
        snapshotId: prepared.snapshotId, mappingRevision: prepared.mappingRevision,
        integrationDigest: prepared.integrationDigest, prepareHash: prepared.prepareHash,
        directoryMode: true, directory: prepared.directory, agent, notifyFeishu, requestKey: requestKey()
      });
      enter(result.id);
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  }, '正在核对需求并启动分析…');

  return <Dialog title={preview.requirement.title} close={close} busy={busy}>
    {error && <p className="alert" role="alert">{error.message}</p>}
    {preview.requirement.body && <Markdown text={preview.requirement.body}/>}
    {existing ? <footer><button className="primary" onClick={() => enter(existing)}>继续开发</button></footer> : <section className="development-entry">
      <h3>转入 Darwin 开发</h3>
      <p>需求只能转入来源绑定的工程项目。确认方案后才会修改代码。</p>
      <div className="development-project-controls">
        <label>工程项目<select value={projectId} onChange={e => setProjectId(e.target.value)}><option value="">选择工程项目</option>
          {project && <option value={project.id}>{project.id}</option>}
        </select></label>
        {collaboration === 'single' && <AgentPicker value={agent} onChange={setAgent}/>}
      </div>
      <label>协作方式<select value={collaboration} onChange={e => setCollaboration(e.target.value)}><option value="single">普通交付</option><option value="room">小黑屋团队协作</option></select></label>
      {projectId && <DirectoryPicker project={project} value={directory} onChange={setDirectory}/>}
      {projectId && !globalThis.webkit?.messageHandlers?.godDirectories && <label>执行目录<input value={directory} onChange={e => setDirectory(e.target.value)}/></label>}
      {!project && <p className="alert">未找到来源绑定的项目 {preview.projectId}。</p>}
      <label className="check"><input type="checkbox" checked={notifyFeishu} onChange={e => setNotifyFeishu(e.target.checked)}/>需要处理时发飞书提醒</label>
      {collaboration === 'room' && projectId && directory.trim() && <RoomSetup key={preview.objectId + ':' + projectId + ':' + directory}
        projectId={projectId} directory={directory} requirement={preview} notifyFeishu={notifyFeishu}
        autoRelease={{enabled: false, mode: 'test_pipeline', environments: ['test']}} open={enter}/>}
      <footer><button className="text-button" onClick={() => { close(); goSettings(preview.projectId); }}>项目设置</button>
        {collaboration === 'single' && <button className="primary" disabled={!projectId || !directory.trim() || busy} onClick={start}>开始分析</button>}
      </footer>
    </section>}
  </Dialog>;
}
