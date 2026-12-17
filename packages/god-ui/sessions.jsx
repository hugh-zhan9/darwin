import React, {useEffect, useRef, useState} from 'react';
import {api, peekCache, requestKey} from './api.mjs';
import {ContinuityPanel} from './continuity.jsx';

const capabilityNames = {
  discovery: '安装发现',
  history: '读取历史',
  execution: '运行任务',
  context: '上下文监控',
  resume: '原生恢复',
  yield: '协作让出'
};
const statusNames = {supported: '支持', unsupported: '不支持', unverified: '未核实'};
const backendNames = {codex: 'Codex', claude: 'Claude Code', pi: 'Pi', agy: 'Antigravity (AGY)'};
const kindNames = {cli: '命令行', sdk: '内置 SDK', connection: '本地连接'};
const sourceNames = {configured: '手动配置', installed: '本机安装', bundled: '内置随附'};
const installNames = {installed: '已安装', missing: '未安装', unavailable: '不可用', unverified: '未核实'};
const connNames = {ready: '已就绪', unverified: '未连接'};
const authNames = {verified: '已认证', unverified: '未核实'};
const roleNames = {user: '用户', assistant: '助手', system: '系统', tool: '工具'};
const coverageNames = {complete: '完整', partial: '部分', truncated: '已截断'};
const runStateNames = {running: '分析中', completed: '已完成', failed: '分析失败', unknown: '结果待确认', queued: '排队中'};

const reasonLabels = {
  local_metadata: '基于本地记录',
  not_probed: '尚未探测',
  wrapper_profile_unverified: '通过脚本启动，配置文件路径未确认',
  version_unverified: '未获取到版本号',
  version_reported: '已获取版本号',
  version_unavailable: '无法查询版本号',
  not_found: '未找到可执行文件',
  entry_unavailable: '入口文件不可执行',
  configured_entry_unavailable: '配置的入口路径不可用',
  sdk_installed: '内置 SDK 已就绪',
  sdk_unavailable: '未找到内置 SDK',
  connection_executable_unverified: '本地连接服务尚未运行',
  unsupported_history_format: '暂不支持读取该历史格式',
  metadata_only_reader: '支持读取历史元数据',
  managed_adapter: '支持通过工作台调度执行',
  external_state_unverified: '外部会话状态未同步',
  metadata_unreadable: '部分历史索引无法读取',
  duplicate_identity: '存在重复会话标识',
  paged: '分页读取'
};

function translateReason(reason) {
  if (!reason) return '暂无说明';
  return reasonLabels[reason] ?? reason;
}

function instanceStatus(row) {
  if (row.connection === 'ready') return {label: '可用', cls: 'status success'};
  if (row.installed === 'installed') return {label: '已安装', cls: 'status'};
  return {label: '未安装', cls: 'status neutral'};
}

function instanceSummary(row) {
  const versionText = row.version ? `（v${row.version}）` : '';
  if (row.connection === 'ready') return `已连接就绪${versionText}，可直接用于执行任务和读取历史。`;
  if (row.installed === 'installed') return `本机已安装${versionText}，${translateReason(row.reason)}。`;
  return `${translateReason(row.reason)}。`;
}

function instancePriority(row) {
  if (row.selected === true) return 0;
  if (row.connection === 'ready') return 1;
  if (row.installed === 'installed') return 2;
  return 3;
}

function groupInstances(instances) {
  const groups = new Map();
  for (const row of instances) {
    const list = groups.get(row.backend);
    if (list) list.push(row);
    else groups.set(row.backend, [row]);
  }
  return [...groups.values()].map(rows => {
    const sorted = [...rows].sort((a, b) => instancePriority(a) - instancePriority(b));
    return {primary: sorted[0], extras: sorted.slice(1)};
  });
}

function pickDefaultInstanceId(instances) {
  const grouped = groupInstances(instances);
  const selected = instances.find(i => i.selected);
  return selected?.id ?? grouped[0]?.primary?.id ?? '';
}

function formatInstanceOption(row, duplicateBackend) {
  const base = `${backendNames[row.backend] ?? row.backend} · ${kindNames[row.kind] ?? row.kind}`;
  if (!duplicateBackend) return base + (row.selected ? '（当前默认）' : '');
  const detail = [
    sourceNames[row.source] ?? row.source,
    row.version ? `v${row.version}` : (installNames[row.installed] ?? row.installed),
    row.id.slice(0, 6)
  ].filter(Boolean).join(' · ');
  return `${base}（${detail}）${row.selected ? '（当前默认）' : ''}`;
}

function InstanceDiagnostics({row}) {
  return <>
    <p className="subtle">
      版本：{row.version ?? '未知'} · 来源：{sourceNames[row.source] ?? row.source} · 安装：{installNames[row.installed] ?? row.installed} · 连通：{connNames[row.connection] ?? row.connection} · 认证：{authNames[row.authentication] ?? row.authentication}
    </p>
    <p className="subtle">状态说明：{translateReason(row.reason)}</p>
    <dl>{Object.entries(capabilityNames).map(([key, name]) => <React.Fragment key={key}>
      <dt>{name}</dt>
      <dd>{statusNames[row.capabilities?.[key]?.status] ?? '未核实'} · {translateReason(row.capabilities?.[key]?.reason)}</dd>
    </React.Fragment>)}</dl>
  </>;
}

export function AgentInstances({instances, onInspect}) {
  if (!instances.length) return <p className="section-empty">暂未检测到本机 Agent 实例，请点击右上角「刷新安装状态」。</p>;
  const groups = groupInstances(instances);
  return <div className="channel-grid">
    {groups.map(({primary: row, extras}) => {
      const badge = instanceStatus(row);
      const canInspect = row.connection === 'ready' || row.installed === 'installed';
      return <article className="panel" style={{margin: 0}} key={row.id}>
        <header className="row between">
          <div className="row">
            <h3>{backendNames[row.backend] ?? row.backend} · {kindNames[row.kind] ?? row.kind}</h3>
            {row.selected && <span className="cap-chip enabled">当前默认</span>}
          </div>
          <span className={badge.cls}>{badge.label}</span>
        </header>
        <p className="subtle">{instanceSummary(row)}</p>
        {onInspect && canInspect && <div className="row">
          <button type="button" onClick={() => onInspect(row)}>{row.selected ? '查看历史' : '选用并查历史'}</button>
        </div>}
        <details className="subtle-details">
          <summary>能力与连接诊断</summary>
          <InstanceDiagnostics row={row}/>
        </details>
        {extras.length > 0 && <details className="subtle-details">
          <summary>其他检测路径（{extras.length}）</summary>
          <div className="list-surface">
            {extras.map(extra => {
              const extraBadge = instanceStatus(extra);
              const extraInspect = extra.connection === 'ready' || extra.installed === 'installed';
              return <div className="item-row" key={extra.id}>
                <div>
                  <div className="row">
                    <strong>{kindNames[extra.kind] ?? extra.kind}</strong>
                    <span className={extraBadge.cls}>{extraBadge.label}</span>
                    {extra.version && <small>v{extra.version}</small>}
                  </div>
                  <p className="subtle">{instanceSummary(extra)}</p>
                  <details className="subtle-details">
                    <summary>状态与诊断 · {sourceNames[extra.source] ?? extra.source} · {extra.id.slice(0, 8)}</summary>
                    <InstanceDiagnostics row={extra}/>
                  </details>
                </div>
                {onInspect && extraInspect && <button type="button" onClick={() => onInspect(extra)}>选用并查历史</button>}
              </div>;
            })}
          </div>
        </details>}
      </article>;
    })}
  </div>;
}

export function HistoryBody({page, fragment, onFragmentChange, onReadFragment}) {
  return <section className="nested-section" aria-label="选中历史正文">
    <div className="row between">
      <h3>会话正文</h3>
      <span className="subtle">共 {page.messages.length} 条 · 已读取 {page.coverage.start}–{page.coverage.end} / {page.coverage.totalBytes} 字节</span>
    </div>
    {page.messages.map((m, i) => <article className="history-message" key={m.sourceRef + ':' + i}>
      <small>{roleNames[m.role] ?? m.role}{m.type && m.type !== 'message' ? ` · ${m.type}` : ''}</small>
      <pre>{m.text}</pre>
    </article>)}
    <details className="subtle-details">
      <summary>高级范围与技术信息</summary>
      <p className="subtle">正文版本：<code>{page.bodyVersion}</code> · 覆盖：{coverageNames[page.coverage.state] ?? page.coverage.state}{page.coverage.reason ? ` · ${translateReason(page.coverage.reason)}` : ''}</p>
      {onReadFragment && <div className="toolbar">
        <label>起点（字节）<input aria-label="片段起点" type="number" min="0" value={fragment.start} onChange={e => onFragmentChange({...fragment, start: Number(e.target.value)})}/></label>
        <label>终点（字节）<input aria-label="片段终点" type="number" min="1" value={fragment.end} onChange={e => onFragmentChange({...fragment, end: Number(e.target.value)})}/></label>
        <button type="button" onClick={onReadFragment}>读取所选字节片段</button>
      </div>}
      <div>
        <strong>消息位置引用</strong>
        {page.messages.map((m, i) => <p className="subtle" key={m.sourceRef + ':ref:' + i}>#{i + 1} {roleNames[m.role] ?? m.role}：<code>{m.sourceRef}</code></p>)}
      </div>
    </details>
  </section>;
}

export function HistoryAnalysis({run, onRefresh}) {
  const sections = {goals: '目标', decisions: '决定', progress: '进展', changes: '变更', checks: '证据', openQuestions: '遗留问题', nextSteps: '后续建议'};
  return <section className="nested-section" aria-label="历史分析结果">
    <div className="row between">
      <h3>内容分析结果</h3>
      <span className="status">{runStateNames[run.state] ?? run.state}</span>
    </div>
    {run.error && <p className="alert" role="alert">{run.error}</p>}
    {run.result ? Object.entries(sections).map(([key, name]) => {
      const items = run.result[key] ?? [];
      if (!items.length) return null;
      return <div className="nested-section" key={key}>
        <h4>{name}</h4>
        {items.map((item, i) => <p key={i}>{item.kind === 'fact' ? '事实' : '推断'}：{item.text}</p>)}
      </div>;
    }) : <p className="subtle">分析尚未完成或暂无结果，可刷新查看最新状态。</p>}
    {onRefresh && <div className="row" style={{marginTop: 10}}>
      <button type="button" onClick={onRefresh}>刷新分析结果</button>
    </div>}
    <details className="subtle-details">
      <summary>高级范围与技术信息</summary>
      <p className="subtle">运行 ID：<code>{run.runId}</code> · 正文版本：<code>{run.bodyVersion}</code></p>
      {run.coverage && <p className="subtle">分析范围：{run.coverage.start}–{run.coverage.end} / {run.coverage.totalBytes} 字节</p>}
      {run.result && Object.entries(sections).map(([key, name]) => {
        const items = run.result[key] ?? [];
        if (!items.length) return null;
        return <div key={key}>
          <small>{name}引用：{items.flatMap(item => item.sourceRefs ?? []).join('、') || '无'}</small>
        </div>;
      })}
    </details>
  </section>;
}

export function SessionsPage({projects, refreshKey = 0}) {
  const cachedDiscovery = peekCache('/agents/discovery');
  const cachedEntries = peekCache('/sessions/entries');
  const [tab, setTab] = useState('history');
  const [instances, setInstances] = useState(() => cachedDiscovery?.instances ?? []);
  const [observedAt, setObservedAt] = useState(() => cachedDiscovery?.observedAt ?? null);
  const [project, setProject] = useState(projects[0]?.id ?? '');
  const [instance, setInstance] = useState(() => pickDefaultInstanceId(cachedDiscovery?.instances ?? []));
  const [list, setList] = useState(null);
  const [selected, setSelected] = useState(null);
  const [page, setPage] = useState(null);
  const [entries, setEntries] = useState(() => cachedEntries?.entries ?? []);
  const [entry, setEntry] = useState(() => cachedEntries?.entries?.[0]?.entryRef ?? '');
  const [run, setRun] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [pendingRequest, setPendingRequest] = useState(null);
  const [fragment, setFragment] = useState({start: 0, end: 0});
  const working = useRef(false), sequence = useRef(0), discoverSeq = useRef(0), loadedCatalogKey = useRef(null), request = useRef(null);

  const perform = async fn => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try { return await fn(); }
    catch (e) { setError(e); }
    finally { working.current = false; setBusy(false); }
  };

  useEffect(() => () => { sequence.current++; discoverSeq.current++; }, []);

  useEffect(() => {
    let live = true;
    api('/agents/discovery').then(v => {
      if (!live) return;
      setInstances(v.instances);
      setObservedAt(v.observedAt);
      setInstance(current => v.instances.some(i => i.id === current) ? current : pickDefaultInstanceId(v.instances));
    }).catch(e => { if (live && refreshKey === 0 && !peekCache('/agents/discovery')) setError(e); });
    api('/sessions/entries').then(v => {
      if (!live) return;
      setEntries(v.entries);
      setEntry(current => v.entries.some(e => e.entryRef === current) ? current : (v.entries[0]?.entryRef ?? ''));
    }).catch(e => { if (live && refreshKey === 0 && !peekCache('/sessions/entries')) setError(e); });
    return () => { live = false; };
  }, [refreshKey]);

  const loadCatalog = async (targetProject, targetInstance, cursor) => {
    const seq = ++discoverSeq.current;
    setDiscovering(true);
    setError(null);
    try {
      const v = await api('/sessions/discover', {projectId: targetProject, instanceId: targetInstance, ...(cursor ? {cursor} : {})});
      if (seq !== discoverSeq.current) return;
      loadedCatalogKey.current = targetProject + '\0' + targetInstance;
      setList(v);
      setSelected(null);
      setPage(null);
      setRun(null);
    } catch (e) {
      if (seq === discoverSeq.current) setError(e);
    } finally {
      if (seq === discoverSeq.current) setDiscovering(false);
    }
  };

  useEffect(() => {
    if (tab !== 'history' || !project || !instance) return;
    const key = project + '\0' + instance;
    if (loadedCatalogKey.current === key) return;
    loadedCatalogKey.current = key;
    void loadCatalog(project, instance);
  }, [tab, project, instance]);

  const reset = () => { sequence.current++; discoverSeq.current++; loadedCatalogKey.current = null; setList(null); setSelected(null); setPage(null); setRun(null); };
  const refresh = () => perform(async () => {
    reset();
    const v = await api('/agents/discovery/refresh', {});
    setInstances(v.instances);
    setObservedAt(v.observedAt);
    setInstance(current => v.instances.some(i => i.id === current) ? current : pickDefaultInstanceId(v.instances));
  });
  const discover = cursor => perform(async () => {
    await loadCatalog(project, instance, cursor);
  });
  const read = (row, cursor, range) => perform(async () => {
    const version = ++sequence.current;
    const p = await api('/sessions/read', {
      sessionRef: row.sessionRef,
      ...(page && selected?.sessionRef === row.sessionRef ? {expectedVersion: page.bodyVersion} : {}),
      ...(cursor ? {cursor} : {}),
      ...(range ? {range} : {})
    });
    if (version !== sequence.current) return;
    setSelected(row);
    setPage(p);
    setRun(null);
    setFragment({start: p.coverage.start, end: p.coverage.end});
  });

  const submit = async (kind, reconcile = false) => perform(async () => {
    if (!reconcile) {
      const input = kind === 'analyze'
        ? {sessionRef: selected.sessionRef, bodyVersion: page.bodyVersion, range: {start: page.coverage.start, end: page.coverage.end, ...(page.messages[0]?.type === 'selected_fragment' ? {fragment: true} : {})}}
        : {sessionRef: selected.sessionRef, bodyVersion: page.bodyVersion, entryRef: entry, expectedBindingRevision: entries.find(e => e.entryRef === entry)?.expectedBindingRevision};
      request.current = {kind, path: '/sessions/' + kind, input: {...input, requestKey: requestKey()}};
    }
    const current = request.current;
    try {
      const result = await api(current.path, current.input);
      setPendingRequest(null);
      if (current.kind === 'analyze') setRun(result);
      else setError({message: '原生恢复状态：' + (runStateNames[result.state] ?? result.state), code: result.state});
      request.current = null;
    } catch (e) {
      if (['connection_lost', 'operation_unconfirmed', 'invalid_response'].includes(e.code)) setPendingRequest(current);
      throw e;
    }
  });

  const groupedInstances = groupInstances(instances);
  const backendCounts = new Map(groupedInstances.map(g => [g.primary.backend, 1 + g.extras.length]));
  const orderedInstances = [...groupedInstances.map(g => g.primary), ...groupedInstances.flatMap(g => g.extras)];

  return <>
    <header className="page-head">
      <div><h1>Agent 与会话</h1><p>查看外部 Agent 历史记录、本机安装状态与上下文续接。</p></div>
      <button type="button" disabled={busy || !!pendingRequest} onClick={refresh}>刷新安装状态</button>
    </header>
    {error && <div className="alert" role="alert">
      <strong>{error.message}</strong>
      {error.code && <details className="subtle-details"><summary>高级范围与技术信息</summary><code>{error.code}</code></details>}
    </div>}
    {pendingRequest && <div className="alert">
      原{pendingRequest.kind === 'analyze' ? '分析' : '恢复'}请求结果未确认，请核实以免重复提交。
      <div className="row"><button type="button" disabled={busy} onClick={() => submit(null, true)}>核实同一历史请求</button></div>
    </div>}
    <div className="segmented" role="group" aria-label="Agent 与会话视图" style={{marginBottom: 16}}>
      <button type="button" aria-pressed={tab === 'history'} onClick={() => setTab('history')}>外部历史会话</button>
      <button type="button" aria-pressed={tab === 'agents'} onClick={() => setTab('agents')}>本机 Agent 状态</button>
      <button type="button" aria-pressed={tab === 'continuity'} onClick={() => setTab('continuity')}>上下文续接</button>
    </div>

    {tab === 'history' && <section className="panel">
      <h2>外部历史会话</h2>
      <fieldset disabled={busy || !!pendingRequest}>
        <div className="toolbar">
          <label>项目
            <select aria-label="历史项目" value={project} onChange={e => { setProject(e.target.value); reset(); }}>
              <option value="">请选择项目</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.id}</option>)}
            </select>
          </label>
          <label className="toolbar-wide">Agent 实例
            <select aria-label="历史实例" value={instance} onChange={e => { setInstance(e.target.value); reset(); }}>
              <option value="">请选择实例</option>
              {orderedInstances.map(i => <option key={i.id} value={i.id}>
                {formatInstanceOption(i, (backendCounts.get(i.backend) ?? 1) > 1)}
              </option>)}
            </select>
          </label>
          <button type="button" className="primary" disabled={!project || !instance || discovering} onClick={() => discover()}>{discovering ? '读取中…' : '刷新目录'}</button>
        </div>
        {discovering && !list && <p className="subtle" role="status">正在读取历史目录…</p>}
        {list && <>
          <p className="subtle">{list.complete ? '已列出全部历史会话' : '部分历史目录可用'}{list.issues?.length ? ' · ' + list.issues.map(translateReason).join('、') : ''}</p>
          {!list.data.length ? <p className="subtle">当前项目下没有可读取的外部历史记录。</p> : <div className="list-surface">
            {list.data.map(row => <div className="item-row" key={row.sessionRef}>
              <div>
                <h3>{row.title}</h3>
                <small>{kindNames[row.source] ?? row.source} · {row.updatedAt ? new Date(row.updatedAt).toLocaleString() : '时间未知'}</small>
                <p className="subtle">{row.readable ? '可读取' : '暂不可读'} · {row.resumable ? '支持原生恢复' : '仅支持查看分析'}{row.reason && row.reason !== 'external_state_unverified' ? ` · ${translateReason(row.reason)}` : ''}</p>
              </div>
              <button type="button" disabled={!row.readable} onClick={() => read(row)}>读取正文</button>
            </div>)}
          </div>}
          {list.nextCursor && <div className="row" style={{marginTop: 12}}><button type="button" onClick={() => discover(list.nextCursor)}>下一页历史目录</button></div>}
        </>}
        {page && <>
          <HistoryBody page={page} fragment={fragment} onFragmentChange={setFragment} onReadFragment={() => read(selected, null, {...fragment, fragment: true})}/>
          <div className="row" style={{marginTop: 12}}>
            {page.nextCursor && <button type="button" onClick={() => read(selected, page.nextCursor)}>下一页正文</button>}
            <button type="button" className="primary" disabled={!page.messages.length || page.coverage.end <= page.coverage.start} onClick={() => submit('analyze')}>分析选中内容</button>
          </div>
          {selected?.resumable && <div className="nested-section">
            <h3>恢复到私聊会话</h3>
            <div className="toolbar">
              <label className="toolbar-wide">私聊入口
                <select aria-label="恢复入口" value={entry} onChange={e => setEntry(e.target.value)}>
                  {entries.map(item => <option key={item.entryRef} value={item.entryRef}>{item.label}</option>)}
                </select>
              </label>
              <button type="button" disabled={!entry} onClick={() => submit('resume')}>恢复到所选私聊</button>
            </div>
          </div>}
        </>}
      </fieldset>
      {run && <HistoryAnalysis run={run} onRefresh={() => perform(async () => setRun(await api('/runs/' + encodeURIComponent(run.runId))))}/>}
    </section>}

    {tab === 'agents' && <section>
      {observedAt && <p className="subtle">最近检查：{new Date(observedAt).toLocaleString()}</p>}
      <AgentInstances instances={instances} onInspect={row => { setInstance(row.id); reset(); setTab('history'); }}/>
    </section>}

    {tab === 'continuity' && <ContinuityPanel/>}
  </>;
}
