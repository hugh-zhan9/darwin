import React,{useEffect,useState} from 'react';
import {api} from './api.mjs';
import {DirectoryPicker,AgentPicker} from './repositories.jsx';
export function ProjectSettings({initialProject,projects,perform,reload}){
 const initial=projects.find(p=>p.id===initialProject)??projects[0];
 const[id,setId]=useState(initial?.id??''),[form,setForm]=useState(initial?{...initial,directory:initial.directory??initial.root}:null);const project=projects.find(p=>p.id===id);
 useEffect(()=>{if(!form&&project)setForm({...project,directory:project.directory??project.root});},[!!project]);
 if(!project||!form)return <div className="empty"><h2>没有配置本机工程项目</h2><p>请先在 Darwin 本机配置中添加允许访问的项目目录。</p></div>;
 const patch=value=>setForm(v=>({...v,...value}));
 const save=async()=>{const saved=await api('/projects',{...form,projectId:id,expectedRevision:form.revision,directoryMode:true});setForm({...saved,directory:saved.directory??project.root});reload();};
 return <><header className="page-head"><div><small>PROJECTS</small><h1>项目与连接</h1><p>选项目目录和 Agent，其他交给具体需求。</p></div><select aria-label="工程项目" value={id} onChange={e=>{const next=projects.find(p=>p.id===e.target.value);setId(next.id);setForm({...next,directory:next.directory??next.root});}}>{projects.map(p=><option key={p.id}>{p.id}</option>)}</select></header>
 {project.revision!==form.revision&&<p className="alert">此项目设置已更新。你的输入保留；保存时会核对版本。</p>}
 <section className="panel"><h2>项目目录与 Agent</h2><DirectoryPicker key={id} project={project} value={form.directory} onChange={directory=>patch({directory})}/><div className="toolbar"><AgentPicker value={form.executor} onChange={executor=>patch({executor,analyst:executor==='pi'?form.analyst:executor,reviewer:form.reviewer===executor?(executor==='codex'?'claude':'codex'):form.reviewer})}/></div><p className="subtle">目录可以包含多个仓库。需求分析后识别涉及的项目，各仓库在独立工作区使用同一个分支名。</p><p className="subtle">检查由 Agent 根据项目规则确定；发布目标在发布时选择。</p></section>
 <label className="check"><input type="checkbox" checked={form.notifyFeishu===true} onChange={e=>patch({notifyFeishu:e.target.checked})}/>需要决定、遇到阻塞或交付完成时，通知我的飞书</label><div className="actionbar"><span>保存配置不会启动开发或发布。</span><button className="primary" onClick={()=>perform(save)}>保存项目设置</button></div></>;
}
