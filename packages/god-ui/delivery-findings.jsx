import React, { useState } from 'react';
import { api, useRefreshRead } from './api.mjs';
import { stageNames } from './stage-navigation.mjs';

const facts = {
  check_passed: '检查通过', check_failed: '检查失败', assertion_met: '符合断言', assertion_failed: '断言失败',
  review_passed: '审查通过', review_returned: '审查退回', valid_result: '有效结果', invalid_result: '结果无效',
  stage_completed: '阶段完成', stage_failed: '阶段失败', plan_accepted: '计划获采用', plan_rejected: '计划未获采用',
  task_completed: '任务完成', task_blocked: '任务受阻', integration_clean: '整合无冲突', integration_conflict: '整合冲突',
  decision_applied: '决定已采用', decision_returned: '决定退回', outcome_unverified: '结果未核实',
};
const owners = { pending: '待确认', original_delivery: '原交付', independent_repair: '独立修复' };
const steps = { attributed: '已归因', claimed: '已认领', blocked: '受阻', committed: '已提交', merged: '已合并',
  published: '已发布', installed: '已安装', deployed: '已部署', verified: '已验证', resolved: '已解决' };
const toolBlocks = {
  tool_executor_unavailable: '工具执行器部署不可用', tool_reviewer_unavailable: '独立审查器部署不可用',
  tool_preparation_failed: '未能核实工具修复的准备条件', tool_stage_failed: '工具修复阶段未通过',
  tool_run_not_submitted: '已核实本次工具修复阶段未派发',
};
const githubPushResults = {rejected:'推送被拒绝',unknown:'推送结果待核实',
  paused:'发布已暂停，未发送',authorization_changed:'发布授权已变化，未发送'};
const installationResults = {
  failed: '指定实例升级失败', unknown: '指定实例升级结果待核实',
  unverified: '实例未验证', fault_failed: '原故障验证未通过', verified: '原故障已验证',
};
function fact(value) {
  if (value.kind === 'http_status') return `HTTP ${value.value}`;
  if (value.startsWith('exit:')) return `退出码 ${value.slice(5)}`;
  return facts[value] ?? value;
}
function Observation({ row }) {
  const at = new Date(row.observedAt);
  const reason = ['blocked','committed'].includes(row.progress) && Object.hasOwn(toolBlocks,row.blockedReason) ? toolBlocks[row.blockedReason] : null;
  const pushResult = row.progress==='committed' && Object.hasOwn(githubPushResults,row.githubPushStatus) ? githubPushResults[row.githubPushStatus] : null;
  const installation = (row.githubPush || row.progress === 'published') && Object.hasOwn(installationResults,row.installationStatus) ? installationResults[row.installationStatus] : null;
  return <article className="nested-section">
    <header className="row between"><h3>{stageNames[row.stage]} · 观察 #{row.seq}</h3>
      <small>{Number.isNaN(at.getTime()) ? `${row.observedAt} ms` : <time dateTime={at.toISOString()}>{at.toLocaleString()}</time>}</small></header>
    <dl><dt>预期</dt><dd>{fact(row.expected)}</dd><dt>实际</dt><dd>{fact(row.actual)}</dd>
      <dt>证据引用</dt><dd><code>{row.evidenceRef}</code></dd></dl>
    {!row.findingId ? <p className="status">已记录，待判定</p> : <dl>
      <dt>问题编号</dt><dd><code>{row.findingId}</code></dd>
      {row.owner && <><dt>责任方</dt><dd>{owners[row.owner] ?? row.owner}</dd></>}
      {row.progress && <><dt>已核实进度</dt><dd>{row.githubPush && row.progress==='published' ? '已推送' : steps[row.progress] ?? row.progress}</dd></>}
      {reason && <><dt>受阻原因</dt><dd>{reason}</dd></>}
      {pushResult && <><dt>GitHub 推送</dt><dd>{pushResult}</dd></>}
      {row.githubPush && <><dt>已推送提交</dt><dd><code>{row.githubPush}</code></dd></>}
      {installation && <><dt>指定实例</dt><dd>{installation}</dd></>}
      {row.version && row.version!==row.githubPush && <><dt>有证据的版本</dt><dd><code>{row.version}</code></dd></>}
    </dl>}
  </article>;
}
export function DeliveryFindings({ deliveryId, refreshEpoch, cursors, setCursors }) {
  const afterSeq = cursors.at(-1);
  const [result, setResult] = useState(null);
  useRefreshRead(deliveryId, afterSeq, refreshEpoch, async () => {
    const page = await api(`/deliveries/${encodeURIComponent(deliveryId)}/findings?afterSeq=${afterSeq}&limit=50`);
    if (!Array.isArray(page?.items)) throw Error('未取得完整的问题记录。');
    return page;
  }, page => setResult({ afterSeq, page }), error => setResult({ afterSeq, error }));
  const current = result?.afterSeq === afterSeq ? result : null, page = current?.page;
  return <section className="panel" aria-label="交付问题记录">
    <h2>交付问题记录</h2>
    {current?.error ? <p className="alert" role="alert">问题记录读取失败：{current.error.message}</p>
      : !page ? <p role="status">正在读取问题记录…</p>
      : <><p className="subtle" role="status">{page.items.length ? `第 ${cursors.length} 页 · ${page.items.length} 条观察` : '本页暂无问题记录。'}</p>
        {page.items.map(row => <Observation key={row.seq} row={row}/>)}</>}
    {(cursors.length > 1 || page?.nextAfterSeq != null) && <nav className="row" aria-label="交付问题分页">
      {cursors.length > 1 && <button type="button" onClick={() => setCursors(cursors.slice(0, -1))}>上一页</button>}
      {page?.nextAfterSeq != null && <button type="button" onClick={() => setCursors([...cursors, page.nextAfterSeq])}>下一页</button>}
    </nav>}
  </section>;
}
