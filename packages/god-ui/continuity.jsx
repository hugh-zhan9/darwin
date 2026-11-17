import React,{useEffect,useRef,useState} from 'react';
import {api,requestKey} from './api.mjs';
const labels={configure:'保存续接策略',prepare:'准备续接',continue:'继续原续接',inspect:'核实原操作',cancel:'取消未发送续接'};
export function PolicyFields({value,onChange}){return <div className="toolbar"><label>续接策略<select aria-label="续接策略" value={value.mode} onChange={e=>onChange({...value,mode:e.target.value})}><option value="auto">自动</option><option value="notify">仅提示</option><option value="off">关闭后续触发</option></select></label><label>阈值（50–95%）<input aria-label="续接阈值" type="number" min="50" max="95" value={value.thresholdPercent} onChange={e=>onChange({...value,thresholdPercent:Number(e.target.value)})}/></label></div>;}
export function ContextHealth({value}){const known=value&&['exact','backend_estimate','heuristic'].includes(value.quality)&&Number.isFinite(value.ratio);return <p>当前窗口：{known?(value.ratio*100).toFixed(1)+'%':'未知'} · {value?.usedTokens??'未知'} / {value?.limitTokens??'未知'} tokens · 可信度 {value?.quality??'unknown'} · 来源 {value?.source??'未报告'}<br/><small>当前窗口与累计用量不同；未知不代表 0%。</small></p>;}
export function ContinuityDetail({entry,onChange=()=>{}}){
 const [row,setRow]=useState(entry),[policy,setPolicy]=useState(entry.policy??{mode:'auto',thresholdPercent:80}),[error,setError]=useState(null),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false);const pending=useRef(null),working=useRef(false),epoch=useRef(0);
 useEffect(()=>{epoch.current++;setRow(entry);setPolicy(entry.policy??{mode:'auto',thresholdPercent:80});setError(null);},[entry]);
 const query=async()=>{if(!row.logicalId)return;const version=epoch.current;try{const value=await api('/continuity/'+encodeURIComponent(row.logicalId));if(version===epoch.current){setRow(value);setError(null);}}catch(e){if(version===epoch.current)setError(e);}};
 const send=async(action,reconcile=false)=>{
  if(working.current)return;working.current=true;setBusy(true);setError(null);const version=epoch.current;
  if(!reconcile){const path=action==='enable'?'/continuity/enable':'/continuity/'+encodeURIComponent(row.logicalId)+'/actions',body={expectedRevision:row.revision,...(action==='enable'?{ownerRef:row.ownerRef,policy}:{action,...(action==='configure'?{policy}:{})})};const signature=JSON.stringify([path,body]);if(pending.current?.signature!==signature)pending.current={path,body:{...body,requestKey:requestKey()},signature};}
  const request=pending.current;
  try{const value=await api(request.path,request.body);if(version===epoch.current){setRow({...value,...(!value.logicalId?{ownerRef:row.ownerRef}:{})});setUncertain(false);pending.current=null;onChange(value);}}
  catch(e){if(version===epoch.current){setError(e);setUncertain(['connection_lost','operation_unconfirmed','invalid_response'].includes(e.code));}}
  finally{working.current=false;setBusy(false);}
 };
 const allowed=row.allowedActions??[];
 return <section className="continuity-detail" aria-label="连续性详情"><h3>{row.owner?.kind} · {row.owner?.stage??row.owner?.project} {row.owner?.memberId??''}</h3><p>{row.owner?.backend} · 模型 {row.owner?.model??'未知'} · 权限 {row.owner?.mode??'未知'}</p><p>逻辑会话：{row.logicalId??'历史任务尚未启用'} · 策略 {row.policy?.mode??'notify'} / {row.policy?.thresholdPercent??80}%</p><ContextHealth value={row.contextHealth}/><p>接棒状态：{row.operation?.state??row.state??'无进行中的接棒'} · 原因 {row.operation?.reason??row.reason??'无'} {row.deferred&&'（待原 owner 安全边界核实）'}</p><p className="subtle">续接是新原生段，不是恢复原段或完成任务。取消只停止尚未发送的续接动作；不回滚已确认创建，也不暂停整个任务。</p>
 {error&&<p role="alert">{error.message} · {error.code}</p>}
 {uncertain&&<div className="alert">原请求结果未确认。只查询或使用同一请求键核实，不创建另一意图。<button disabled={busy} onClick={()=>send(null,true)}>核实同一请求</button></div>}
 <fieldset disabled={busy||uncertain}>{(allowed.includes('configure')||allowed.includes('enable'))&&<><PolicyFields value={policy} onChange={setPolicy}/><button onClick={()=>send(allowed.includes('enable')?'enable':'configure')}>{allowed.includes('enable')?'显式启用此历史任务':labels.configure}</button></>}
 <div className="row">{allowed.filter(a=>labels[a]&&a!=='configure').map(a=><button key={a} onClick={()=>send(a)}>{labels[a]}</button>)}</div></fieldset>
 {row.logicalId&&<button disabled={busy} onClick={query}>只刷新连续性状态</button>}
 <details><summary>原生分段历史与诊断（{row.segments?.length??0}）</summary>{(row.segments??[]).map(s=><div key={s.epoch}><p>段 {s.epoch} · {s.state} · 前段 {s.previousEpoch??'无'} · 首次材料 {s.materialState??'无'}</p><code>{s.nativeSessionId}</code><p>{s.model??'模型未知'} · {s.mode??'权限未知'}</p></div>)}</details></section>;
}
export function ContinuityPanel({deliveryId,revision}){
 const [rows,setRows]=useState([]),[selected,setSelected]=useState(null),[error,setError]=useState(null),[loading,setLoading]=useState(true),[version,setVersion]=useState(0);const epoch=useRef(0);
 const path=deliveryId?'/deliveries/'+encodeURIComponent(deliveryId)+'/continuity':'/sessions/continuity';
 useEffect(()=>{let live=true;const e=++epoch.current;setLoading(true);api(path).then(v=>{if(live&&e===epoch.current){setRows(v.entries);setError(null);}}).catch(e=>{if(live)setError(e);}).finally(()=>{if(live)setLoading(false);});return()=>{live=false;epoch.current++;};},[path,revision,version]);
 useEffect(()=>setSelected(null),[path]);
 const open=async row=>{const e=++epoch.current;try{const value=row.logicalId?await api('/continuity/'+encodeURIComponent(row.logicalId)):row;if(e===epoch.current){setSelected(value);setError(null);}}catch(error){if(e===epoch.current)setError(error);}};
 return <section className="panel continuity-panel"><div className="row between"><h2>上下文与会话续接</h2><button onClick={()=>setVersion(v=>v+1)}>刷新续接列表</button></div>{error&&<p role="alert">{error.message} · {error.code}</p>}{loading?<p>读取原 owner 状态…</p>:!rows.length?<p>没有可管理的会话。</p>:rows.map((row,i)=><div className="item-row" key={row.logicalId??row.ownerRef??i}><div><strong>{row.owner?.kind} · {row.owner?.stage??row.owner?.project} {row.owner?.memberId??''}</strong><p>{row.owner?.backend} · {row.policy?.mode??'notify'} · {row.operation?.state??row.reason??(row.logicalId?'当前段':'历史未启用')}</p></div><button onClick={()=>open(row)}>查看策略与分段</button></div>)}{selected&&<ContinuityDetail key={selected.logicalId??selected.ownerRef} entry={selected}/>}</section>;
}
