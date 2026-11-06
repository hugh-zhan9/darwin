import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hash } from '../god-workflow/store.mjs';
import { cardMarkdown as md, escapeCardText as esc } from '../../src/feishu/cards.mjs';
import { requireValue } from '../god-core/errors.mjs';
const noticeKey=d=>hash([d.id,d.stage,d.state,d.snapshotId,d.activeAttemptId,d.error??'',d.summary??'',d.questions]);
const states={running:'执行中',queued:'排队中',waiting:'需要回答',needs_decision:'需要决定',blocked:'需要处理',unknown:'结果待核实',paused:'已暂停',verified:'等待发布',completed:'目标环境已完成'};
export async function openDesktop(id,execute=promisify(execFile)){
  requireValue(!id||/^[a-f0-9-]{36}$/i.test(id),'invalid_delivery','交付编号无效。');
  const url='god://workbench'+(id?'?delivery='+encodeURIComponent(id):'');
  try{await execute('/usr/bin/open',[url],{timeout:5000});}catch{throw Object.assign(new Error('本机未能打开 God 工作台，请确认已安装支持桌面界面的版本。'),{submitted:false});}
}
export async function workbenchCard(manager,scope,id){
  requireValue(scope.type==='private','private_only','研发工作台请在本人私聊打开。');const w=manager.g.workflow;
  if(!id){const rows=w.list().slice(0,8);return manager.send(scope,'研发工作台',button=>[
    md('从飞书需求开始，在同一交付中完成分析、设计、开发和验证。桌面与浏览器共用本机任务。'),
    button('在本机打开工作台','workflow_open'),
    ...rows.flatMap(d=>[md(`**${esc(d.title)}**\n${esc(d.project)} · ${states[d.state]??esc(d.state)}\n${esc(d.error??d.summary??'')}`),button('查看交付','workflow_detail',{id:d.id})]),
    ...(!rows.length?[md('尚无研发交付。打开本机工作台后，可选择真实飞书需求。')]:[]),
    button('刷新','workflow_list'),
  ]);}
  const d=w.view(id);
  return manager.send(scope,'研发交付',button=>[
    md(`**${esc(d.title)}**\n${esc(d.project)} · ${d.phaseLabel} · ${states[d.state]??esc(d.state)}\n${esc(d.error??d.queueReason??d.summary??'当前无需处理。')}`),
    button('在本机查看完整任务','workflow_open',{id}),
    ...d.availableActions.filter(a=>['pause','inspect','continue'].includes(a.id)).map(a=>button(a.label,'workflow_action',{id,action:a.id,revision:d.revision})),
    ...(d.availableActions.some(a=>['decide','adopt','answer_native','prepare_release'].includes(a.id))?[md('业务决定、原文变化和发布授权请在本机完整预览中处理，避免依据截断消息批准。')]:[]),
    button('刷新交付','workflow_detail',{id}),button('全部交付','workflow_list'),
  ]);
}
export class WorkbenchNotices {
  constructor(gateway){this.g=gateway;this.closed=false;this.listener=({deliveryId})=>{if(deliveryId)gateway.workflow.track(this.notify(deliveryId)).catch(error=>gateway.diagnostic('workbench.notice_failed',{},error));};gateway.workflow.on('changed',this.listener);}
  close(){this.closed=true;this.g.workflow.off('changed',this.listener);}
  async notify(id){
    const w=this.g.workflow,d=w.db.get('delivery',id);if(this.closed||!d||!w.project(d.project).notifyFeishu||!['waiting','needs_decision','blocked','unknown','completed'].includes(d.state))return;
    const key=noticeKey(d);
    const inserted=this.g.store.db.prepare('INSERT OR IGNORE INTO wb_notices(id,delivery_id,state,created_at) VALUES (?,?,?,?)').run(key,id,'sending',Date.now());if(!inserted.changes)return;
    const valid=()=>!this.closed&&!this.g.stopped&&w.project(d.project).notifyFeishu&&noticeKey(w.row(id))===key;
    try{await this.g.ready;if(!valid())throw new Error('通知对应的状态已经变化。');const result=await this.g.messenger.send(this.g.store.target(this.g.config.ownerOpenId),`研发交付：${d.title}\n${states[d.state]} · ${d.project}\n${d.error??d.summary??'需要你处理当前事项。'}\n在 God 桌面工作台查看完整任务；私聊工作台卡片与同一记录关联。`,valid);this.g.store.db.prepare('UPDATE wb_notices SET state=?,message_id=? WHERE id=?').run('delivered',result?.messageId??null,key);}
    catch(error){this.g.store.db.prepare('UPDATE wb_notices SET state=? WHERE id=?').run('unknown',key);throw error;}
  }
}
