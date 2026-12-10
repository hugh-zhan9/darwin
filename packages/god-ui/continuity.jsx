import React, {useEffect, useRef, useState} from 'react';
import {api, requestKey} from './api.mjs';

const actionLabels = {
  configure: '保存续接策略',
  prepare: '准备续接',
  continue: '继续原续接',
  inspect: '核实原操作',
  cancel: '取消未发送续接'
};
const ownerKindLabels = {
  room: '小黑屋',
  workflow: '研发交付',
  delivery: '研发交付',
  session: '私聊会话',
  chat: '私聊会话'
};
const stageLabels = {
  analyze: '分析',
  design: '设计',
  develop: '开发',
  verify: '验证',
  release: '发布',
  acceptance: '验收'
};
const modeLabels = {
  read: '只读',
  write: '可写',
  edit: '可写',
  full: '完全权限',
  plan: '仅规划',
  default: '默认',
  auto: '自动'
};
const policyModeLabels = {
  auto: '自动续接',
  notify: '仅提醒',
  off: '关闭'
};
const qualityLabels = {
  exact: '精确统计',
  backend_estimate: '模型估算',
  heuristic: '本地估算',
  unknown: '未知'
};
const stateLabels = {
  idle: '空闲',
  pending: '准备中',
  prepared: '已准备',
  running: '执行中',
  active: '运行中',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
  unknown: '待核实',
  deferred: '等待安全边界'
};
const segmentStateLabels = {
  active: '当前段',
  ended: '已结束',
  failed: '已失败',
  unknown: '未知'
};
const reasonLabels = {
  creation_unknown: '创建结果尚未确认',
  deferred: '等待当前步骤到达安全交接点',
  not_enabled: '尚未启用续接'
};

function labelOwner(owner) {
  if (!owner) return '未知任务';
  const kind = ownerKindLabels[owner.kind] ?? owner.kind ?? '任务';
  const scope = stageLabels[owner.stage] ?? owner.stage ?? owner.project ?? '';
  const member = owner.memberId ? ` · ${owner.memberId}` : '';
  return `${kind}${scope ? ` · ${scope}` : ''}${member}`;
}

export function PolicyFields({value, onChange}) {
  return <div className="toolbar">
    <label>续接策略
      <select aria-label="续接策略" value={value.mode} onChange={e => onChange({...value, mode: e.target.value})}>
        <option value="auto">自动</option>
        <option value="notify">仅提示</option>
        <option value="off">关闭后续触发</option>
      </select>
    </label>
    <label>阈值（50–95%）
      <input aria-label="续接阈值" type="number" min="50" max="95" value={value.thresholdPercent}
        onChange={e => onChange({...value, thresholdPercent: Number(e.target.value)})}/>
    </label>
  </div>;
}

export function ContextHealth({value}) {
  const known = value && ['exact', 'backend_estimate', 'heuristic'].includes(value.quality) && Number.isFinite(value.ratio);
  return <p>当前上下文占用：{known ? `${(value.ratio * 100).toFixed(1)}%` : '未知'}
    {known && value?.usedTokens != null && value?.limitTokens != null ? `（${value.usedTokens} / ${value.limitTokens} tokens）` : ''}
  </p>;
}

export function ContinuityDetail({entry, onChange = () => {}}) {
  const [row, setRow] = useState(entry);
  const [policy, setPolicy] = useState(entry.policy ?? {mode: 'auto', thresholdPercent: 80});
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef(null), working = useRef(false), epoch = useRef(0);

  useEffect(() => {
    epoch.current++;
    setRow(entry);
    setPolicy(entry.policy ?? {mode: 'auto', thresholdPercent: 80});
    setError(null);
  }, [entry]);

  const query = async () => {
    if (!row.logicalId) return;
    const version = epoch.current;
    try {
      const value = await api('/continuity/' + encodeURIComponent(row.logicalId));
      if (version === epoch.current) { setRow(value); setError(null); }
    } catch (e) { if (version === epoch.current) setError(e); }
  };

  const send = async (action, reconcile = false) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    const version = epoch.current;
    if (!reconcile) {
      const path = action === 'enable' ? '/continuity/enable' : '/continuity/' + encodeURIComponent(row.logicalId) + '/actions';
      const body = {expectedRevision: row.revision, ...(action === 'enable' ? {ownerRef: row.ownerRef, policy} : {action, ...(action === 'configure' ? {policy} : {})})};
      const signature = JSON.stringify([path, body]);
      if (pending.current?.signature !== signature) pending.current = {path, body: {...body, requestKey: requestKey()}, signature};
    }
    const request = pending.current;
    try {
      const value = await api(request.path, request.body);
      if (version === epoch.current) {
        setRow({...value, ...(!value.logicalId ? {ownerRef: row.ownerRef} : {})});
        setUncertain(false);
        pending.current = null;
        onChange(value);
      }
    } catch (e) {
      if (version === epoch.current) {
        setError(e);
        setUncertain(['connection_lost', 'operation_unconfirmed', 'invalid_response'].includes(e.code));
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const allowed = row.allowedActions ?? [];
  const rawStatus = row.operation?.state ?? row.state;
  const rawReason = row.operation?.reason ?? row.reason;
  const statusText = rawStatus ? (stateLabels[rawStatus] ?? rawStatus) : '无进行中的接棒';
  const reasonText = rawReason ? (reasonLabels[rawReason] ?? rawReason) : '';

  return <section className="continuity-detail" aria-label="连续性详情">
    <h3>{labelOwner(row.owner)}</h3>
    <p className="subtle">{row.owner?.backend ?? '未知'} · 模型 {row.owner?.model ?? '未知'} · 权限 {modeLabels[row.owner?.mode] ?? row.owner?.mode ?? '未知'}</p>
    <ContextHealth value={row.contextHealth}/>
    <p>续接策略：{policyModeLabels[row.policy?.mode ?? 'notify'] ?? row.policy?.mode}（阈值 {row.policy?.thresholdPercent ?? 80}%）</p>
    <p>接棒状态：{statusText}{reasonText ? ` · ${reasonText}` : ''}{row.deferred ? '（待到达安全边界后生效）' : ''}</p>
    {error && <p className="alert" role="alert">{error.message}</p>}
    {uncertain && <div className="alert">上次请求结果未确认，请核实状态以免重复提交。<button type="button" disabled={busy} onClick={() => send(null, true)}>核实同一请求</button></div>}
    <fieldset disabled={busy || uncertain}>
      {(allowed.includes('configure') || allowed.includes('enable')) && <>
        <PolicyFields value={policy} onChange={setPolicy}/>
        <button type="button" onClick={() => send(allowed.includes('enable') ? 'enable' : 'configure')}>
          {allowed.includes('enable') ? '显式启用此历史任务' : actionLabels.configure}
        </button>
      </>}
      <div className="row" style={{marginTop: 10}}>
        {allowed.filter(a => actionLabels[a] && a !== 'configure').map(a =>
          <button type="button" key={a} onClick={() => send(a)}>{actionLabels[a]}</button>)}
        {row.logicalId && <button type="button" disabled={busy} onClick={query}>刷新状态</button>}
      </div>
    </fieldset>
    <details className="subtle-details">
      <summary>技术详情</summary>
      <p>逻辑会话：<code>{row.logicalId ?? '历史任务尚未启用'}</code></p>
      <p>上下文统计：{qualityLabels[row.contextHealth?.quality] ?? row.contextHealth?.quality ?? '未知'} · 用量 {row.contextHealth?.usedTokens ?? '未知'} / {row.contextHealth?.limitTokens ?? '未知'} tokens · 来源 {row.contextHealth?.source ?? '未报告'}</p>
      {(rawReason || error?.code) && <p>{rawReason ? <>原因码：<code>{rawReason}</code> </> : null}{error?.code ? <>错误码：<code>{error.code}</code></> : null}</p>}
      <div>
        <strong>原生分段历史（{row.segments?.length ?? 0}）</strong>
        {(row.segments ?? []).length ? (row.segments ?? []).map(s => <div className="session-record" key={s.epoch}>
          <p>段 {s.epoch} · {segmentStateLabels[s.state] ?? s.state} · 前段 {s.previousEpoch ?? '无'}{s.materialState ? ` · 上下文交接 ${s.materialState}` : ''}</p>
          <code>{s.nativeSessionId}</code>
          <p className="subtle">{s.model ?? '模型未知'} · 权限 {modeLabels[s.mode] ?? s.mode ?? '未知'}</p>
        </div>) : <p className="subtle">暂无分段记录。</p>}
      </div>
    </details>
  </section>;
}

export function ContinuityPanel({deliveryId, revision}) {
  const [rows, setRows] = useState([]);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [version, setVersion] = useState(0);
  const epoch = useRef(0);
  const path = deliveryId ? '/deliveries/' + encodeURIComponent(deliveryId) + '/continuity' : '/sessions/continuity';

  useEffect(() => {
    let live = true;
    const e = ++epoch.current;
    setLoading(true);
    api(path).then(v => {
      if (live && e === epoch.current) { setRows(v.entries); setError(null); }
    }).catch(err => {
      if (live) setError(err);
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; epoch.current++; };
  }, [path, revision, version]);

  useEffect(() => setSelected(null), [path]);

  const open = async row => {
    const e = ++epoch.current;
    try {
      const value = row.logicalId ? await api('/continuity/' + encodeURIComponent(row.logicalId)) : row;
      if (e === epoch.current) { setSelected(value); setError(null); }
    } catch (err) { if (e === epoch.current) setError(err); }
  };

  return <section className="panel continuity-panel">
    <div className="row between">
      <h2>上下文与会话续接</h2>
      <button type="button" onClick={() => setVersion(v => v + 1)}>刷新续接列表</button>
    </div>
    {error && <p className="alert" role="alert">{error.message}</p>}
    {loading ? <p className="subtle">正在读取续接状态…</p> : !rows.length ? <p className="subtle">暂无可管理的会话。</p> :
      <div className="list-surface">{rows.map((row, i) => <div className="item-row" key={row.logicalId ?? row.ownerRef ?? i}>
        <div>
          <strong>{labelOwner(row.owner)}</strong>
          <small>{row.owner?.backend ?? '未知'} · {policyModeLabels[row.policy?.mode ?? 'notify'] ?? row.policy?.mode} · {stateLabels[row.operation?.state] ?? reasonLabels[row.reason] ?? (row.logicalId ? '当前段运行中' : '未启用')}</small>
        </div>
        <button type="button" onClick={() => open(row)}>查看策略与分段</button>
      </div>)}</div>}
    {selected && <ContinuityDetail key={selected.logicalId ?? selected.ownerRef} entry={selected}/>}
  </section>;
}
