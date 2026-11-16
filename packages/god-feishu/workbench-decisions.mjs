import {randomUUID} from 'node:crypto';
import {hash} from '../god-workflow/store.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {cardMarkdown as md,escapeCardText as esc,cardForm,cardInput,cardSelect} from '../../src/feishu/cards.mjs';
const signature=d=>hash([d.revision,d.stage,d.state,d.snapshotId,d.materialDigest??null,d.questions,d.nativeQuestion,d.approvalReady,d.autoRelease,d.artifacts.filter(a=>a.valid&&a.stage==='design').map(a=>[a.id,a.text])]);
const choices=q=>(q.options??[]).map(o=>typeof o==='string'?{value:o,text:o}:{value:o.label,text:o.label+(o.description?'：'+o.description:'')});
function branchScope(d){
 const proof=d.autoRelease.authorization?.testPipeline,allowed=ref=>['refs/heads/test','refs/heads/release/test'].includes(ref);
 if(proof?.targetRef!==undefined)requireValue(allowed(proof.targetRef),'invalid_ref','原阶段分支授权无效，请核实后确认。');
 const remotes=proof?.remotes??[];
 if(remotes.length||proof?.targetRef){const rows=d.repositories.map((repository,repoIndex)=>{const matches=remotes.filter(r=>r.repoIndex===repoIndex),ref=matches[0]?.targetRef??proof.targetRef;requireValue(matches.length<=1&&allowed(ref)&&(!proof.targetRef||proof.targetRef===ref),'invalid_ref','已冻结阶段分支与原授权不一致。');return `${esc(repository)} → ${esc(ref)}`;});return `仅采用已冻结的远端分支：${rows.join('；')}，不创建新的阶段分支。`;}
 return '仅合并已有 refs/heads/test 或 refs/heads/release/test；唯一候选自动采用，存在歧义时先选择，不创建新的阶段分支。';
}
function approvalScope(d){
 if(!d.autoRelease?.enabled)return '自动发布未开启。';
 if(d.autoRelease.mode==='test_pipeline')return `同时授权自动交付到 test：提交并推送本需求来源分支 ${esc(d.branchName)}；在本任务隔离工作区合并或快进远端阶段分支。${branchScope(d)}核实合并结果后正常推送；发布到 test，调用真实接口并核对业务断言。仅使用本次 test 隔离数据，数据保留、不自动清理。不包含 main、生产环境或飞书回写。仓库 ${esc(d.repositories.join('、'))}。`;
 return `同时沿用已选择的自动发布：${esc(d.autoRelease.environments.join(' / '))}；分支 ${esc(d.branchName)}；仓库 ${esc(d.repositories.join('、'))}。`;
}
const title=q=>q.text??q.question??'';
const pages=text=>{const chars=[...text],out=[];for(let n=0;n<chars.length;n+=2000)out.push(chars.slice(n,n+2000).join(''));return out.length?out:['（无正文）'];};
function current(manager,scope,data){
 requireValue(scope.type==='private','private_only','任务决定仅支持本人私聊。');const d=manager.g.workflow.view(data.id);
 if(data.signature)requireValue(signature(d)===data.signature,'stale_action','问题、方案或任务版本已变化，请重新发送 /workbench 打开当前任务。');
 return d;
}
export function decisionButtons(button,d){
 const action=d.availableActions?.[0]?.id;
 if(action==='decide')return[button(d.approvalReady?'查看设计并决定':'回答当前问题','workflow_remote_begin',{id:d.id},{primary:true}),...(d.approvalReady?[button('填写修改意见','workflow_remote_begin',{id:d.id,mode:'revise'})]:[])];
 if(action==='answer_native')return[button('回答运行中的问题','workflow_remote_begin',{id:d.id},{primary:true})];
 return d.availableActions.filter(a=>['pause','continue','inspect'].includes(a.id)).map(a=>button(a.label,'workflow_action',{id:d.id,action:a.id,revision:d.revision}));
}
async function sendPage(manager,scope,data){
 const d=current(manager,scope,data),questions=data.native?d.nativeQuestion.questions:d.questions??[];
 let text;
 if(data.kind==='question'){const q=questions[data.index];requireValue(q,'invalid_question','当前问题不存在。');text=title(q)+'\n\n'+choices(q).map((o,i)=>`${i+1}. ${o.text}`).join('\n\n');}
 else if(data.kind==='design'){const rows=d.artifacts.filter(a=>a.stage==='design'&&a.valid);requireValue(rows.length,'design_missing','缺少完整设计产物，不能批准。');text=rows.map(a=>`${Number.isInteger(a.repoIndex)?'仓库 '+(a.repoIndex+1):'完整设计'}\n${a.text}`).join('\n\n');}
 else text=data.note;
 const parts=pages(text),page=data.page??0;requireValue(Number.isInteger(page)&&page>=0&&page<parts.length,'invalid_page','页码无效。');const last=page===parts.length-1;
 return manager.send(scope,data.kind==='design'?'完整设计方案':data.kind==='question'?'回答任务问题':'核对本次决定',button=>[
  md(`**${esc(d.title)}**\n${esc(d.phaseLabel)} · 第 ${page+1}/${parts.length} 页${data.kind==='question'?` · 问题 ${data.index+1}/${questions.length}`:''}`),md(esc(parts[page])),
  ...(page?[button('上一页','workflow_remote_page',{...data,page:page-1})]:[]),
  ...(!last?[button('下一页','workflow_remote_page',{...data,page:page+1})]:data.kind==='question'?[
   cardForm('workflow_answer',[...(choices(questions[data.index]).length?[cardSelect('choice','选择方向',[...choices(questions[data.index]).map((_,i)=>[String(i),'选项 '+(i+1)]),['custom','自定义回答']])]:[]),cardInput('answer','自定义回答或补充说明','',{max:5000,multiline:true}),button(data.index+1<questions.length?'保存此题，下一题':'核对全部回答','workflow_remote_answer',data,{name:'answer_submit',submit:true,primary:true})]),
  ]:data.kind==='design'?[button('核对设计确认范围','workflow_remote_design_confirm',data,{primary:true})]:[
   md(data.mode==='approve'?`确认后开始开发。${approvalScope(d)}\n当前快照：${esc(d.snapshotId)}${d.sourcePinned?'\n本任务已明确沿用当前需求版本。':''}`:'提交后继续原任务，不批准新的开发或发布范围。'),
   button(data.native?'提交回答并继续原运行':data.mode==='approve'?'确认设计并开始开发':data.mode==='revise'?'保存意见并调整方案':'保存决定并继续','workflow_remote_submit',{...data,requestKey:randomUUID()},{primary:true}),
  ]),
  ...(data.kind==='design'?[button('填写修改意见','workflow_remote_begin',{id:d.id,mode:'revise'})]:[]),button('重新打开当前任务','workflow_detail',{id:d.id}),md('卡片过期或服务重启后，发送 /workbench 重新打开；未确认的表单不会推进任务。'),
 ],()=>signature(manager.g.workflow.view(d.id))===data.signature,{view:'workflow_decision'});
}
async function textForm(manager,scope,data){
 const d=current(manager,scope,data);
 return manager.send(scope,data.mode==='revise'?'修改设计意见':'补充任务决定',button=>[md(`**${esc(d.title)}**\n${esc(d.phaseLabel)}阶段`),cardForm('workflow_note',[cardInput('note',data.mode==='revise'?'修改意见':'你的决定与补充','',{max:12000,multiline:true,required:true}),button('核对提交内容','workflow_remote_text',data,{name:'note_submit',submit:true,primary:true})]),button('返回任务','workflow_detail',{id:d.id})],()=>signature(manager.g.workflow.view(d.id))===data.signature,{view:'workflow_decision'});
}
export async function workbenchDecision(manager,scope,operation,data,form){
 const d=current(manager,scope,data);
 if(operation==='workflow_remote_begin'){
  const action=d.availableActions?.[0]?.id;requireValue(['decide','answer_native'].includes(action),'stale_action','当前没有待回答事项，请查看最新任务状态。');
  const next={id:d.id,signature:signature(d),native:action==='answer_native',mode:data.mode==='revise'?'revise':'decide',answers:{}};
  if(d.approvalReady&&action==='decide'){requireValue(d.stage==='design','stale_action','设计阶段已变化。');return data.mode==='revise'?textForm(manager,scope,next):sendPage(manager,scope,{...next,kind:'design'});}
  requireValue(data.mode!=='revise','stale_action','当前并非设计确认。');const questions=next.native?d.nativeQuestion.questions:d.questions;
  return questions?.length?sendPage(manager,scope,{...next,kind:'question',index:0}):textForm(manager,scope,next);
 }
 if(operation==='workflow_remote_page')return sendPage(manager,scope,data);
 if(operation==='workflow_remote_design_confirm'){
  requireValue(data.kind==='design'&&d.approvalReady,'stale_action','设计确认已变化。');return sendPage(manager,scope,{...data,kind:'preview',mode:'approve',page:0,note:'确认当前方案范围，按该方案开始开发。'});
 }
 if(operation==='workflow_remote_text'){
  requireValue(typeof form.note==='string'&&form.note.trim()&&form.note.length<=12000,'answer_required','请填写决定或修改意见。');return sendPage(manager,scope,{...data,kind:'preview',page:0,note:form.note.trim()});
 }
 if(operation==='workflow_remote_answer'){
  const questions=data.native?d.nativeQuestion.questions:d.questions,q=questions[data.index],options=choices(q);requireValue(typeof(form.answer??'')==='string'&&(form.answer??'').length<=5000,'invalid_answer','回答格式无效。');const custom=(form.answer??'').trim();let answer;
  if(!options.length||form.choice==='custom'||!form.choice&&custom)answer=custom;
  else{requireValue(typeof form.choice==='string'&&/^\d+$/.test(form.choice)&&options[Number(form.choice)],'answer_required','请选择一个有效方向或填写自定义回答。');answer=options[Number(form.choice)].value+(custom?'\n补充：'+custom:'');}
  requireValue(answer,'answer_required','请填写自定义回答。');const answers={...data.answers,[q.id]:[answer]},next={...data,answers,page:0,index:data.index+1};
  if(next.index<questions.length)return sendPage(manager,scope,next);
  const note=questions.map(q=>`${title(q)}\n回答：${answers[q.id][0]}`).join('\n\n');requireValue(note.length<=20000,'answer_too_long','完整回答超过 20,000 字，请缩短后重新填写。');return sendPage(manager,scope,{...next,kind:'preview',note});
 }
 if(operation==='workflow_remote_submit'){
  requireValue(data.kind==='preview'&&typeof data.note==='string'&&data.note.trim()&&data.note.length<=20000,'invalid_answer','完整决定无效。');
  await manager.g.notice(scope.target,'已收到提交，正在核对原任务与来源版本。请勿重复提交；可稍后发送 /workbench 查看保存结果。');
  current(manager,scope,data);
  if(data.native)await manager.g.workflow.answerNative(d.id,d.revision,d.nativeQuestion.token,data.answers);
  else await manager.g.workflow.decide(d.id,{expectedRevision:d.revision,note:data.note,approveImplementation:data.mode==='approve',reviseDesign:data.mode==='revise',requestKey:data.requestKey});
  await manager.g.notice(scope.target,'决定已保存，原任务将核对来源后继续。');return;
 }
 throw Error('不支持的任务决定操作。');
}
