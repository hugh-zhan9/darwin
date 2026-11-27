import React, {useEffect, useState} from 'react';
import {api} from './api.mjs';
import {Dialog} from './components.jsx';

export function AutomationPage() {
  const [tab, setTab] = useState('tasks');
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [editing, setEditing] = useState(false);

  async function update(body, label) {
    const path = '/automation/' + tab;
    setBusy(body ? `正在${label}…` : '正在读取自动化状态…');
    setFeedback(null);
    try {
      const result = await api(body ? path + '/action' : path, body);
      setData(result);
      if (body) {
        setFeedback({text: result.message});
        if (tab === 'evolution' && body.action === 'run') setEditing(false);
      } else if (label) setFeedback({text: label});
    } catch (e) {
      setFeedback({error: true, text: e.message});
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => { void update(); }, [tab]);

  function selectTab(next) {
    if (next === tab) return;
    setData(null);
    setTab(next);
  }

  function startEvolution(e) {
    e.preventDefault();
    const {target, title, requirement} = e.currentTarget.elements;
    void update({action: 'run', target: target.value, title: title.value.trim(), requirement: requirement.value.trim()}, '发起改进');
  }

  const notice = busy ? <p className="subtle" role="status">{busy}</p> : feedback &&
    <p className={feedback.error ? 'alert' : 'subtle'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>;

  return <>
    <header className="page-head"><div><small>AUTOMATION</small><h1>自动化</h1><p>集中管理定时任务（Cron）与系统自进化，无需在聊天中手敲运维命令。</p></div></header>
    <div className="segmented" role="group" aria-label="自动化视图">
      <button aria-pressed={tab === 'tasks'} disabled={!!busy} onClick={() => selectTab('tasks')}>定时任务</button>
      <button aria-pressed={tab === 'evolution'} disabled={!!busy} onClick={() => selectTab('evolution')}>自进化</button>
    </div>
    {!editing && notice}
    {tab === 'tasks' ? <section aria-label="定时任务">
      <div className="toolbar">
        {data?.tasksDir && <small className="grow">任务目录 <code>{data.tasksDir}</code></small>}
        <button disabled={!!busy || !data?.available} onClick={() => update({action: 'validate'}, '校验配置')}>校验配置</button>
        <button disabled={!!busy || !data?.available} onClick={() => update({action: 'reload'}, '重新加载')}>重新加载</button>
        <button disabled={!!busy} onClick={() => update(undefined, '已刷新。')}>刷新</button>
      </div>
      {data && <>
        {!data.available && <p className="subtle">定时任务调度器未启用</p>}
        {data.tasks.length === 0 ? <div className="empty"><p>暂无定时任务。可在 <code>{data.tasksDir}</code> 目录添加 <code>*.mjs</code> 任务定义后点击「重新加载」。</p></div> :
          <div className="list-surface">{data.tasks.map(task => <article className="item-row" key={task.id}>
            <div>
              <div className="row"><h3>{task.id}</h3><span className={'status' + (task.blocked && !task.running ? ' attention' : '')}>{task.running ? '执行中' : task.blocked ? '已阻塞' : task.enabled ? '已启用' : '已暂停'}</span></div>
              <small>{task.agent} · {task.project} · {task.schedule}</small>
              <small>上次运行：{task.lastRunAt ? new Date(task.lastRunAt).toLocaleString('zh-CN') : '尚未运行'}{task.lastStatus && ` · ${task.lastStatus}`}</small>
              <small>下次排程：{task.nextRunAt ? new Date(task.nextRunAt).toLocaleString('zh-CN') : '—'}</small>
              {task.lastError && <small>{task.lastError}</small>}
              {task.failureReason && <small>{task.failureReason}</small>}
              {task.history.length > 0 && <details><summary>最近运行记录（{task.history.length}）</summary>
                {task.history.map(run => <small key={run.id}><code>{run.id}</code> · {new Date(run.startedAt).toLocaleString('zh-CN')} · {run.state}</small>)}
              </details>}
            </div>
            <div className="row">
              <button disabled={!!busy || task.running || task.blocked} onClick={() => update({action: 'run', id: task.id}, '立即执行')}>立即执行</button>
              <button disabled={!!busy} onClick={() => update({action: task.enabled ? 'pause' : 'resume', id: task.id}, task.enabled ? '暂停' : '恢复')}>{task.enabled ? '暂停' : '恢复'}</button>
              {task.running && <button disabled={!!busy} onClick={() => update({action: 'stop', id: task.id}, '停止')}>停止</button>}
              {task.blocked && <button disabled={!!busy} onClick={() => update({action: 'recover', id: task.id}, '核实恢复')}>核实恢复</button>}
            </div>
          </article>)}</div>}
      </>}
    </section> : <section aria-label="自进化">
      <div className="panel">
        {data && <>
          <div className="row"><h2>排程状态</h2><span className={'status ' + (data.enabled && !data.paused ? 'success' : 'neutral')}>{!data.enabled ? '未启用' : data.paused ? '已暂停' : '已启用'}</span></div>
          <p>{data.summary}</p>
          <p className="subtle">执行 Agent · {data.executor ?? '未配置'}　审查 Agent · {data.reviewer ?? '未配置'}</p>
          <div className="chips" aria-label="自进化目标">{data.targets.map(target => <span className="cap-chip" key={target.name}>{target.name}</span>)}</div>
          {!data.enabled && <p className="subtle">自进化当前未启用，可在 <code>config.json</code> 配置 <code>evolution</code>（参考 <code>examples/evolution-config.mjs</code>）后启用。</p>}
        </>}
        <div className="toolbar">
          <button disabled={!!busy || !data?.enabled} onClick={() => update({action: data.paused ? 'resume' : 'pause'}, data.paused ? '恢复排程' : '暂停排程')}>{data?.paused ? '恢复排程' : '暂停排程'}</button>
          <button className="primary" disabled={!!busy || !data?.enabled || data.targets.length === 0} onClick={() => { setFeedback(null); setEditing(true); }}>手动发起改进</button>
          <button disabled={!!busy} onClick={() => update(undefined, '已刷新。')}>刷新</button>
        </div>
      </div>
      {data && (data.records.length ? <div className="list-surface" aria-label="自进化记录">{data.records.map(record => <article className="item-row" key={record.id}>
        <div>
          <div className="row"><h3>{record.title || record.kind || '复盘'}</h3><span className="status">{record.state}</span></div>
          <small><code title={record.id}>{record.id.slice(0, 8)}</code>{record.kind && ` · ${record.kind}`}{record.project && ` · ${record.project}`}{record.commit && <> · <code title={record.commit}>{record.commit.slice(0, 8)}</code></>}</small>
          {record.error && <small>{record.error}</small>}
        </div>
        <div className="row">
          {record.state === 'unknown' && <>
            <button disabled={!!busy} onClick={() => update({action: 'recover', id: record.id}, '核实恢复')}>核实恢复</button>
            {record.kind === 'god' && record.hasRequest && !record.maintenanceReleased && <button disabled={!!busy} onClick={() => update({action: 'release', id: record.id}, '解除维护')}>解除维护</button>}
          </>}
          {['blocked', 'failed'].includes(record.state) && record.type === 'candidate' && <button disabled={!!busy} onClick={() => update({action: 'retry', id: record.id}, '重试')}>重试</button>}
        </div>
      </article>)}</div> : <div className="empty"><p>暂无自进化记录。</p></div>)}
      {editing && <Dialog title="发起自进化改进" close={() => setEditing(false)} busy={!!busy}>
        {notice}
        <form className="dialog-form" onSubmit={startEvolution}>
          <label>目标<select name="target">{data.targets.map(target => <option key={target.name} value={target.name}>{target.name}</option>)}</select></label>
          <label>标题（可选）<input name="title" maxLength={120}/></label>
          <label>改进要求<textarea name="requirement" required maxLength={4000}/></label>
          <footer><button className="primary" disabled={!!busy}>发起改进</button></footer>
        </form>
      </Dialog>}
    </section>}
  </>;
}
