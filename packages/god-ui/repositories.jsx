import React,{useEffect,useRef,useState} from 'react';
import {api} from './api.mjs';
import {AgentSelect} from './agent-select.jsx';
export function RepositoryPicker({project,value,onChange}){
 const[rows,setRows]=useState([]),[loading,setLoading]=useState(true),[error,setError]=useState(null),[truncated,setTruncated]=useState(false),[choosing,setChoosing]=useState(false);
 const generation=useRef(0),change=useRef(onChange),current=useRef(value);change.current=onChange;current.current=value;
 const bridge=globalThis.webkit?.messageHandlers?.godDirectories;
 useEffect(()=>{const gen=++generation.current;setLoading(true);setError(null);setRows([]);setTruncated(false);setChoosing(false);
  api('/repositories',{projectId:project.id}).then(result=>{if(gen!==generation.current)return;setRows(result.repositories);setTruncated(result.truncated);if(!current.current.length&&result.repositories.length===1&&!result.truncated)change.current([result.repositories[0].path]);}).catch(e=>{if(gen===generation.current)setError(e);}).finally(()=>{if(gen===generation.current)setLoading(false);});
  return()=>{generation.current++;};
 },[project.id]);
 const choose=async()=>{const gen=generation.current;setChoosing(true);setError(null);try{const path=await bridge.postMessage({root:project.root});if(!path||gen!==generation.current)return;const result=await api('/repositories/validate',{projectId:project.id,path});if(gen!==generation.current)return;change.current([...new Set([...current.current,result.path])]);}catch(e){if(gen===generation.current)setError(e);}finally{if(gen===generation.current)setChoosing(false);}};
 const options=[...rows,...value.filter(path=>!rows.some(r=>r.path===path)).map(path=>({path,label:path}))];
 return <div className="repository-picker"><p className="subtle">项目目录：{project.root}</p>{loading?<p role="status">正在识别代码仓库…</p>:<>{options.map(r=><label className="check" key={r.path}><input type="checkbox" checked={value.includes(r.path)} onChange={e=>onChange(e.target.checked?[...value,r.path]:value.filter(p=>p!==r.path))}/><span>{r.label}<small className="repository-path">{r.path}</small></span></label>)}{!options.length&&<p>此目录内尚未识别到 Git 仓库。</p>}{truncated&&<p className="subtle">目录较大，仅列出浅层仓库；可用选择目录定位。</p>}</>}{bridge?<button type="button" disabled={choosing} onClick={choose}>{choosing?'正在选择…':'选择目录…'}</button>:<p className="subtle">在 Darwin 桌面应用中可打开 Finder 选择更深层的仓库目录。</p>}{error&&<p className="alert" role="alert">{error.message}</p>}</div>;
}
export function AgentPicker({value,onChange}){
 const formatLabel=item=>item.id==='pi'?'Pi（开发）':item.id==='agy'?'AGY（开发）':item.label;
 return <label>Agent<AgentSelect domain="project" value={value} onChange={onChange} labelFormatter={formatLabel}/></label>;
}

export function DirectoryPicker({project,value,onChange}){
 const[choosing,setChoosing]=useState(false),[error,setError]=useState(null),generation=useRef(0),bridge=globalThis.webkit?.messageHandlers?.godDirectories;
 useEffect(()=>{generation.current++;setChoosing(false);setError(null);return()=>{generation.current++;};},[project.id]);
 const choose=async()=>{const gen=generation.current;setChoosing(true);setError(null);try{const path=await bridge.postMessage({root:project.root});if(!path||gen!==generation.current)return;const result=await api('/directories/validate',{projectId:project.id,path});if(gen===generation.current)onChange(result.path);}catch(e){if(gen===generation.current)setError(e);}finally{if(gen===generation.current)setChoosing(false);}};
 return <div className="directory-picker"><label>项目目录</label><div className="directory-control"><code>{value??project.root}</code>{bridge&&<button type="button" disabled={choosing} onClick={choose}>{choosing?'正在选择…':'选择目录…'}</button>}</div><p className="subtle">支持包含多个 Git 仓库的父目录，无需逐个添加仓库。{!bridge&&'在 Darwin 桌面应用中可以打开 Finder 切换目录。'}</p>{error&&<p className="alert" role="alert">{error.message}</p>}</div>;
}
