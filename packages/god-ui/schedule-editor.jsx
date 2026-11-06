import React,{useEffect,useRef,useState} from 'react';
import {api,requestKey} from './api.mjs';
const inputDate=time=>{if(time==null)return '';const d=new Date(time+8*3600000);return Number.isNaN(d.getTime())?'':d.toISOString().slice(0,10);};
export function ScheduleEditor({selectionId,objectId,nodeId,title,close,onSaved}){
 const [original,setOriginal]=useState(null),[start,setStart]=useState(''),[end,setEnd]=useState(''),[operation,setOperation]=useState(null),[error,setError]=useState(null),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false);
 const generation=useRef(0),key=useRef(requestKey());
 const load=async()=>{
  const gen=++generation.current;setBusy(true);setError(null);
  try{const p=await api('/catalog/schedule/prepare',{selectionId,objectId,nodeId});if(gen!==generation.current)return;setOriginal(p);setOperation(p.operation);setUncertain(false);key.current=requestKey();setStart(inputDate(p.operation?.desired?.start??p.start));setEnd(inputDate(p.operation?.desired?.end??p.end));}
  catch(e){if(gen===generation.current)setError(e);}finally{if(gen===generation.current)setBusy(false);}
 };
 useEffect(()=>{void load();return()=>{generation.current++;};},[]);
 const accept=result=>{setOperation(result);if(result.state==='saved')onSaved(result);};
 const save=async e=>{
  e.preventDefault();const gen=generation.current;setBusy(true);setError(null);
  try{const r=await api('/catalog/schedule/save',{selectionId,objectId,nodeId,expectedVersion:original.version,startDate:start,endDate:end,requestKey:key.current});if(gen===generation.current)accept(r);}
  catch(e){if(gen===generation.current){setError(e);setUncertain(true);}}finally{if(gen===generation.current)setBusy(false);}
 };
 const inspect=async()=>{
  const gen=generation.current;setBusy(true);setError(null);
  try{const r=await api('/catalog/schedule/inspect',{selectionId,operationId:operation.id});if(gen===generation.current)accept(r);}catch(e){if(gen===generation.current)setError(e);}finally{if(gen===generation.current)setBusy(false);}
 };
 const pending=['sending','unknown'].includes(operation?.state),failed=operation?.state==='failed';
 return <div className="dialog-backdrop schedule-backdrop"><section className="dialog schedule-dialog" role="dialog" aria-modal="true" aria-label="编辑我的排期"><header><div><h2>编辑我的排期</h2><p className="subtle">{title}</p></div><button disabled={busy} onClick={close}>关闭</button></header><p className="subtle">仅同步本人在此节点的个人排期，不修改其他负责人或节点总体安排。</p>{error&&<div className="alert">{error.message}</div>}{operation?.error&&<div className="alert">{operation.error}</div>}
 {!original?<><p role="status">{busy?'正在核对本人排期…':'排期尚未读取。'}</p>{!busy&&<button onClick={load}>重新读取</button>}</>:<form onSubmit={save}><p>负责人：<strong>{original.personName}</strong></p><div className="schedule-date-fields"><label>开始日期<input type="date" required value={start} disabled={busy||pending||failed||uncertain} onChange={e=>setStart(e.target.value)}/></label><label>结束日期<input type="date" required min={start||undefined} value={end} disabled={busy||pending||failed||uncertain} onChange={e=>setEnd(e.target.value)}/></label></div><p className="subtle">北京时间，按整日保存。保存前会再次核对平台上的原值。</p><footer className="schedule-actions">{pending?<button type="button" className="primary" disabled={busy} onClick={inspect}>{busy?'正在核实…':'核实原保存结果'}</button>:failed||uncertain?<button type="button" disabled={busy} onClick={load}>重新核对原操作</button>:<button className="primary" disabled={busy||!start||!end}>{busy?'正在同步飞书…':'保存到飞书'}</button>}</footer></form>}
 </section></div>;
}
