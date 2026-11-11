import {Markdown} from './components.jsx';
import React from 'react';
const safeLink=value=>{try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password;}catch{return false;}};
const date=value=>{
 if(value===null||value===undefined||value==='')return '—';
 const d=new Date(typeof value==='string'&&/^\d+$/.test(value)?Number(value):value);
 return Number.isNaN(d.getTime())?'时间无效':d.toLocaleDateString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'});
};
const planned=s=>s.start!==null&&s.start!==undefined||s.end!==null&&s.end!==undefined;
function ScheduleTable({rows,onEditSchedule}) {
 const actions=!!onEditSchedule&&rows.some(s=>s.editable&&s.nodeId&&s.personId);
 return <div className="schedule-scroll"><table className="schedule-table"><thead><tr><th>阶段 / 工作项</th><th>负责人</th><th>计划开始</th><th>计划结束</th><th>状态</th>{actions&&<th>操作</th>}</tr></thead><tbody>{rows.map(s=><tr key={s.key}><td className="schedule-name">{s.name}</td><td>{s.people.map(p=>p.name).join('、')||<span className="muted-value">未指定</span>}</td><td>{date(s.start)}</td><td>{date(s.end)}</td><td><span className={'schedule-state '+(s.state==='doing'?'is-active':s.state==='finished'?'is-finished':'')}>{{doing:'进行中',finished:'已完成',not_started:'未开始'}[s.state]??(planned(s)?'已排期':'未排期')}</span></td>{actions&&<td>{s.editable&&s.nodeId&&s.personId?<button type="button" className="text-button" onClick={()=>onEditSchedule(s)}>{planned(s)?'修改排期':'排期'}</button>:<span className="muted-value">—</span>}</td>}</tr>)}</tbody></table></div>;
}
export function RequirementMaterial({context,body='',onEditSchedule,showDocumentSource=false,showSchedules=true}) {
 const documents=(context?.documents??[]).filter(d=>d.text||d.links.length),descriptions=(context?.descriptions??[]).filter(d=>d.text),schedules=context?.schedules??[];
 if(body&&!descriptions.some(d=>d.key==='description'||d.text===body))descriptions.unshift({key:'body',name:'工作项描述',text:body});
 const timed=schedules.filter(planned),visible=schedules.filter(s=>planned(s)||s.editable&&onEditSchedule),untimed=schedules.filter(s=>!planned(s)&&!(s.editable&&onEditSchedule));
 return <div className="requirement-material"><div className="material-overview"><span>{documents.length} 份文档</span><span>{descriptions.length?'已填写描述':'暂无描述'}</span>{showSchedules&&<span>{timed.length} 项已排期</span>}</div>
 {!documents.length&&!descriptions.length&&<div className="material-empty">此工作项尚未填写文档或描述。负责人、阶段状态和排期见下方。</div>}
 {!!documents.length&&<section className="material-card"><header><h3>需求与设计文档</h3><span className="subtle">{documents.length} 项资料</span></header><div className="document-links">{documents.map(d=>showDocumentSource?<div className="material-text" key={d.key}><h4>{d.name}</h4><pre className="document">{d.text}</pre>{d.links.filter(safeLink).map(link=><p key={link}><a href={link} target="_blank" rel="noopener noreferrer">{link}</a></p>)}</div>:d.links.filter(safeLink).length?d.links.filter(safeLink).map((link,i)=><a className="document-link" href={link} target="_blank" rel="noopener noreferrer" key={d.key+link}><span className="document-symbol" aria-hidden="true">▤</span><span><strong>{d.name}{d.links.length>1?' · '+(i+1):''}</strong><small>{new URL(link).hostname}</small></span><span aria-hidden="true">↗</span></a>):<div className="material-text" key={d.key}><h4>{d.name}</h4><pre className="document">{d.text}</pre></div>)}</div></section>}
 {!!descriptions.length&&<section className="material-card"><header><h3>需求 / Bug 描述</h3></header>{descriptions.map(d=><div className="material-text" key={d.key}>{d.name!=='工作项描述'&&<h4>{d.name}</h4>}<pre className="document material-prose">{d.text}</pre></div>)}</section>}
 {showSchedules&&<section className="material-card"><header><h3>开发与节点排期</h3><span className="subtle">{timed.length} 项已排期{schedules.length?' · '+schedules.filter(s=>!planned(s)).length+' 项未排期':''}</span></header>{visible.length?<ScheduleTable rows={visible} onEditSchedule={onEditSchedule}/>:<p className="schedule-empty">尚未设置计划时间。</p>}{!!untimed.length&&<details className="unscheduled"><summary>查看未排期节点（{untimed.length}）</summary><ScheduleTable rows={untimed} onEditSchedule={onEditSchedule}/></details>}</section>}
 </div>;
}


export function ReferenceDocuments({documents=[],hasLinks=false,busy=false,onRetry}){
 if(!documents?.length&&!hasLinks)return null;
 const labels={read:'正文已完整读取',partial:'仅部分正文',failed:'读取未成功',unsupported:'此链接暂不支持',skipped:'尚未读取'};
 return <section className="material-card"><header><h3>分析采用的文档正文</h3><span className="subtle">{documents?.filter(d=>d.status==='read').length??0} 份已读取</span></header><div className="material-text">
 {!documents?.length&&<p className="subtle">本任务尚未采用文档正文，链接不代表已经读取。</p>}
 {documents?.map((doc,index)=><div key={doc.url+index}><h4>{doc.title||doc.labels?.join(' / ')||'需求文档'} · {labels[doc.status]??'未确认'}</h4><p className="subtle">{doc.observedAt?new Date(doc.observedAt).toLocaleString():''}{doc.readLength!==undefined?' · '+doc.readLength+' 字符':''}</p>{doc.hasMediaReferences&&<p className="subtle">正文包含图片或画板引用，尚未读取其视觉内容。</p>}{safeLink(doc.url)&&<p><a href={doc.url} target="_blank" rel="noopener noreferrer">打开飞书原文 ↗</a></p>}{doc.error&&<p className="alert">{doc.error}</p>}{doc.markdown!==undefined&&<details><summary>查看采用的正文</summary><Markdown text={doc.markdown} format="lark"/></details>}</div>)}
 </div>{onRetry&&<footer><p className="subtle">后续阶段沿用此文档版本。重新读取会保留历史并回到分析，旧方案和自动发布授权需重新确认。</p><div className="row"><button type="button" disabled={busy} onClick={onRetry}>重新读取文档并分析</button></div></footer>}</section>;
}
