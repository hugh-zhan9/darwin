import {decisionButtons} from './workbench-decisions.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hash } from '../god-workflow/store.mjs';
import { cardForm, cardInput, cardMarkdown as md, escapeCardText as esc } from '../../src/feishu/cards.mjs';
import { requireValue } from '../god-core/errors.mjs';
export function attention(w,d){
  if(d.executionMode==='room/v2'){
    const room=w.room2.status(d.id),last=w.room2.lastMessage(d.id);
    if(room.state==='completed'){
      let files=0,ins=0,del=0;
      for(const repo of d.receipt?.repos??[]){
        files+=repo.filesChanged;
        ins+=repo.insertions;
        del+=repo.deletions;
      }
      const count=d.receipt?.verdicts.filter(v=>v.role==='verifier').length??0;
      const stats=[];
      if(files)stats.push(`改动 ${files} 文件 +${ins}/-${del}`);
      if(count)stats.push(`独立验收 ${count} 条`);
      const reason=(d.summary||'小黑屋协作已完成。')+(stats.length?`（${stats.join('，')}）`:'');
      return {kind:'room2_completed',seq:last?.seq??0,reason};
    }
    if(room.state==='paused'&&last?.sender_kind==='system'&&JSON.parse(last.mentions_json).includes('user'))return {kind:'room2_hop_paused',seq:last.seq,reason:last.body};
    if(last&&last.sender_kind!=='user'&&JSON.parse(last.mentions_json).includes('user'))return {kind:'room2_mention_user',seq:last.seq,reason:`${last.sender_name}：${last.body}`};
    return null;
  }
  if(d.executionMode==='room/v1'&&d.roomAttention)return {kind:'room_repair_attention',reason:d.roomAttention.reason,groupId:d.roomAttention.groupId};
  const questions=d.state==='waiting'?(d.nativeQuestion?.questions??[]).map(q=>q.question??q.text??'').filter(Boolean):(d.questions??[]).map(q=>typeof q==='string'?q:q.text).filter(Boolean);
  let kind=d.state,reason;
  if(['waiting','needs_decision','blocked','unknown','completed'].includes(d.state))reason=questions.length&&['waiting','needs_decision'].includes(d.state)?questions.join('\n'):d.error??(d.approvalReady?'方案已准备，请确认范围后开始开发。':d.summary??'当前事项需要你处理。');
  else if(d.autoRelease?.enabled&&d.autoRelease.status==='needs_inspection'){kind='auto_inspection';reason=d.autoRelease.error??'请核实并继续原自动发布。';}
  else{
    const pending=w.db.all('release').filter(r=>r.deliveryId===d.id&&['unknown','approval_required'].includes(r.state)).at(-1);
    if(pending){kind='release_attention';reason=pending.state==='unknown'?'原代码或发布操作结果未知，需要核实。':(pending.steps??[]).some(s=>s.approval?.canExecute)?'平台审批已通过，需要你确认执行原发布。':'发布等待平台审批，请处理原审批申请。';return{kind,reason,operationId:pending.id,operationState:pending.state,approval:(pending.steps??[]).map(s=>[s.state,s.approval?.canExecute??false])};}
    if(d.stage==='release'&&d.state==='verified'&&!d.autoRelease?.enabled){kind='publish_decision';reason='代码检查与审查已完成，请选择本次发布目标。';}
    else if(d.state==='published'){kind='acceptance';reason='平台发布完成，请处理后续业务验收。';}else return null;
  }
  return{kind,reason,nativeQuestion: d.state==='waiting'?d.nativeQuestion?.token??null:null,questions,automatic:kind==='auto_inspection'?[d.autoRelease.gitId??null,d.autoRelease.releaseId??null]:null};
}
const noticeKey=(d,need)=>hash(['interactive-v2',d.id,d.stage,d.snapshotId,d.activeAttemptId??null,need]);
const states={ready:'准备中',running:'执行中',queued:'排队中',waiting:'需要回答',needs_decision:'需要决定',blocked:'需要处理',unknown:'结果待核实',paused:'已暂停',verified:'等待发布',completed:'目标环境已完成'};
export async function openDesktop(id,execute=promisify(execFile)){
  requireValue(!id||/^[a-f0-9-]{36}$/i.test(id),'invalid_delivery','交付编号无效。');
  const url='darwin://workbench'+(id?'?delivery='+encodeURIComponent(id):'');
  try{await execute('/usr/bin/open',[url],{timeout:5000});}catch{throw Object.assign(new Error('本机未能打开 Darwin 工作台，请确认已安装支持桌面界面的版本。'),{submitted:false});}
}
export async function workbenchCard(manager,scope,id){
  requireValue(scope.type==='private','private_only','研发工作台请在本人私聊打开。');const w=manager.g.workflow;
  if(!id){const rows=w.list().slice(0,8);return manager.send(scope,'研发工作台',button=>[
    md('从飞书需求开始，在同一交付中完成分析、设计、开发、代码审查与业务验证。桌面与浏览器共用本机任务。'),
    button('在本机打开工作台','workflow_open'),
    ...rows.flatMap(d=>[md(`**${esc(d.title)}**\n${esc(d.project)} · ${states[d.state]??esc(d.state)}\n${esc(d.error??d.summary??'')}`),button('查看交付','workflow_detail',{id:d.id})]),
    ...(!rows.length?[md('尚无研发交付。打开本机工作台后，可选择真实飞书需求。')]:[]),
    button('刷新','workflow_list'),
  ]);}
  const d=w.view(id);
  if(d.executionMode==='room/v2')return manager.send(scope,'小黑屋',button=>[
    md(`**${esc(d.title)}**\n${esc(d.project)} · ${esc(d.room.state)}\n成员：${d.members.map(m=>`${esc(m.name)}(${esc(m.state)})`).join(' · ')}`),
    md('**最近的公开板消息**'),
    ...d.messages.slice(-3).map(m=>md(`**${esc(m.senderName)}**：${esc(m.body.slice(0,300))}`)),
    ...(d.room?.state!=='cancelled'?[cardForm('room2_reply',[
      cardInput('text','发送消息到小黑屋（默认 @coordinator，可手动 @成员名）','',{max:5000,multiline:true,required:true}),
      button('发送到小黑屋','room2_message',{id:d.id},{name:'room2_submit',submit:true,primary:true}),
    ])]:[]),
    ...decisionButtons(button,d),
    button('在本机查看完整任务','workflow_open',{id}),
    button('刷新交付','workflow_detail',{id}),button('全部交付','workflow_list'),
  ]);
  return manager.send(scope,'研发交付',button=>[
    md(`**${esc(d.title)}**\n${esc(d.project)} · ${d.phaseLabel} · ${states[d.state]??esc(d.state)}\n${esc(d.error??d.queueReason??d.summary??'当前无需处理。')}`),
    button('在本机查看完整任务','workflow_open',{id}),
    ...decisionButtons(button,d),
    ...(d.availableActions.some(a=>['adopt','prepare_release'].includes(a.id))?[md('来源版本选择和新的发布目标请使用完整工作台预览；问答与设计决定可在本卡片完成。')]:[]),
    button('刷新交付','workflow_detail',{id}),button('全部交付','workflow_list'),
  ]);
}
export class WorkbenchNotices {
  constructor(gateway){this.g=gateway;this.closed=false;this.listener=({deliveryId})=>{if(deliveryId)gateway.workflow.track(this.notify(deliveryId)).catch(error=>gateway.diagnostic('workbench.notice_failed',{},error));};gateway.workflow.on('changed',this.listener);}
  close(){this.closed=true;this.g.workflow.off('changed',this.listener);}
  async notify(id){
    const w=this.g.workflow,d=w.db.get('delivery',id);if(this.closed||!d||!w.notificationsEnabled(d))return;
    const need=attention(w,d);if(!need)return;const key=noticeKey(d,need);
    const inserted=this.g.store.db.prepare("INSERT INTO wb_notices(id,delivery_id,state,created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET state='sending',created_at=excluded.created_at,message_id=NULL WHERE wb_notices.state='cancelled'").run(key,id,'sending',Date.now());if(!inserted.changes)return;
    const valid=()=>{if(this.closed||this.g.stopped)return false;const current=d.executionMode==='room/v2'?w.readable(id):w.executionRow(id),now=attention(w,current);return w.notificationsEnabled(current)&&now&&noticeKey(current,now)===key;};
    let sendStarted=false;
    try{
      await this.g.ready;if(!valid())throw new Error('通知对应的事项已变化。');
      const scope=this.g.management.scope(this.g.store.target(this.g.config.ownerOpenId),{senderId:this.g.config.ownerOpenId,chatType:'p2p'});
      const phase={analyze:'分析',design:'设计',develop:'开发',verify:'代码审查',release:'发布',acceptance:'业务验证',room:'小黑屋'}[d.stage]??d.stage;
      sendStarted=true;const result=await this.g.management.send(scope,'研发交付 · '+phase,button=>[
        md(`**${esc(d.title)}**\n${esc(d.project)} · ${esc(phase)}阶段\n${esc(need.reason.slice(0,3500))}`),
        ...decisionButtons(button,w.view(id)),button('查看任务状态','workflow_detail',{id}),button('在本机打开任务','workflow_open',{id}),md('可在飞书直接处理当前决定。卡片失效时发送 /workbench 重新打开。'),
      ],valid);
      this.g.store.db.prepare('UPDATE wb_notices SET state=?,message_id=? WHERE id=?').run('delivered',result?.messageId??null,key);
    }catch(error){this.g.store.db.prepare('UPDATE wb_notices SET state=? WHERE id=?').run(sendStarted?'unknown':'cancelled',key);throw error;}
  }
}
