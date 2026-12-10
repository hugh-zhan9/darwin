import React,{useEffect,useState} from 'react';
import {createPortal} from 'react-dom';
const labels={ready:'准备中',queued:'排队中',running:'执行中',waiting:'需要回答',needs_decision:'需要决定',blocked:'需要处理',paused:'已暂停',unknown:'结果待核实',verified:'已核实',completed:'已完成',published:'已发布，待业务验收',cancelled:'已取消',prepared:'待确认',submitting:'提交中',approval_required:'等待平台审批',deployed:'已部署，待验收',verifying:'验收中',finalizing:'正在收拢结果',failed:'失败',delivered:'已回写',partially_failed:'部分完成',state_satisfied:'目标状态已满足',committed:'已提交',pushed:'已推送'};
export function State({value,stage}){const phase={analyze:'分析',design:'设计',develop:'开发',verify:'代码审查',release:'发布',acceptance:'业务验证'}[stage];const label=phase?(value==='running'?phase+'中':phase+' · '+(labels[value]??value)):(labels[value]??value);const tone=['unknown','blocked','needs_decision','waiting','failed','partially_failed'].includes(value)?'attention':value==='cancelled'?'neutral':'';return <span className={'status'+(tone?' '+tone:'')}>{label}</span>;}
export {Markdown} from './markdown.jsx';
export function BusyNotice({label,refresh}){
 const[seconds,setSeconds]=useState(0);useEffect(()=>{const started=Date.now(),timer=setInterval(()=>setSeconds(Math.floor((Date.now()-started)/1000)),1000);return()=>clearInterval(timer);},[]);
 return <div className="busy" role="status"><div>{label} · 已等待 {seconds} 秒</div>{seconds>=8&&<div className="row"><span>等待期间请勿重复提交，可只读查询保存结果。</span><button type="button" onClick={refresh}>查询任务状态</button></div>}</div>;
}
export function Dialog({title,close,children,busy=false}){
 const content=<div className="dialog-backdrop"><section className="dialog" role="dialog" aria-modal="true" aria-label={title} aria-busy={!!busy}><header><h2>{title}</h2><button onClick={close}>关闭</button></header>{busy&&<p className="subtle">提交仍在处理。关闭窗口不会取消已发送的请求，请勿重复提交。</p>}<fieldset className="dialog-content" disabled={!!busy}>{children}</fieldset></section></div>;
 return typeof document==='undefined'?content:createPortal(content,document.body);
}
