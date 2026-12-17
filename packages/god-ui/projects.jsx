import React,{useEffect,useState} from 'react';
import {api} from './api.mjs';
import {Dialog} from './components.jsx';
import {PolicyFields} from './continuity.jsx';
import {DirectoryPicker,AgentPicker} from './repositories.jsx';
export function ProjectSettings({initialProject,projects,defaultRoot,perform,reload}){
 const initial=projects.find(p=>p.id===initialProject)??projects[0];
 const[id,setId]=useState(initial?.id??''),[form,setForm]=useState(initial?{...initial,directory:initial.directory??initial.root}:null);
 const project=id?projects.find(p=>p.id===id):initial;
 const [dialog,setDialog]=useState(''),[draft,setDraft]=useState({id:'',root:''}),[dialogError,setDialogError]=useState(null),[busy,setBusy]=useState(false),[choosing,setChoosing]=useState(false);
 const bridge=globalThis.webkit?.messageHandlers?.godDirectories;
 useEffect(()=>{
  if(initialProject&&initialProject!==id){
   const next=projects.find(p=>p.id===initialProject);
   if(next){setId(next.id);setForm({...next,directory:next.directory??next.root});}
  }
 },[initialProject,projects]);
 useEffect(()=>{if(!form&&project)setForm({...project,directory:project.directory??project.root});},[form,project]);
 const patch=value=>setForm(v=>({...v,...value}));
 const override=(key,value)=>{const next={...(form.integrations??{}),[key]:{...(form.integrations?.[key]??{})}};if(value==='inherit')delete next[key].enabled;else next[key].enabled=value==='on';patch({integrations:next});};
 const save=async()=>{const saved=await api('/projects',{...form,projectId:project.id,expectedRevision:form.revision,directoryMode:true});setForm({...saved,directory:saved.directory??project.root});reload();};
 const addButton=<button className="primary" onClick={()=>{setDraft({id:'',root:''});setDialogError(null);setDialog('add');}}>添加本机项目</button>;
 const choose=async()=>{
  setChoosing(true);setDialogError(null);
  try{const root=await bridge.postMessage({root:defaultRoot||'/'});if(root)setDraft(v=>({root,id:v.id||root.split('/').at(-1)}));}
  catch(e){setDialogError(e);}finally{setChoosing(false);}
 };
 const changeProjects=async e=>{
  e.preventDefault();setBusy(true);setDialogError(null);
  try{
   if(dialog==='add'){
    const input={id:draft.id.trim(),root:draft.root.trim()};
    await api('/projects/register',input);setId(input.id);
   }else{
    await api('/projects/remove',{id:project.id});setId(projects.find(p=>p.id!==project.id).id);
   }
   setForm(null);setDialog('');reload();
  }catch(e){setDialogError(e);}finally{setBusy(false);}
 };
 return <><header className="page-head"><div><h1>项目与连接</h1><p>选项目目录和 Agent，其他交给具体需求。</p></div><div className="page-head-actions">{projects.length>0&&<select aria-label="工程项目" value={project?.id??''} onChange={e=>{const next=projects.find(p=>p.id===e.target.value);setId(next.id);setForm({...next,directory:next.directory??next.root});}}>{projects.map(p=><option key={p.id}>{p.id}</option>)}</select>}{addButton}</div></header>
 {!projects.length&&<div className="empty"><h2>没有配置本机工程项目</h2><p>添加允许 Darwin 访问的项目目录。</p>{addButton}</div>}
 {project&&form&&<>
 {project.revision!==form.revision&&<p className="alert">此项目设置已更新。你的输入保留；保存时会核对版本。</p>}
 <section className="panel"><h2>项目目录与 Agent</h2><DirectoryPicker key={project.id} project={project} value={form.directory} onChange={directory=>patch({directory})}/><div className="toolbar"><AgentPicker value={form.executor} onChange={executor=>patch({executor,analyst:['pi','agy'].includes(executor)?form.analyst:executor,reviewer:form.reviewer===executor?(executor==='codex'?'claude':'codex'):form.reviewer})}/></div><p className="subtle">目录可以包含多个仓库，各仓库在独立工作区使用统一分支名。</p>
 <label className="check"><input type="checkbox" checked={form.notifyFeishu===true} onChange={e=>patch({notifyFeishu:e.target.checked})}/>需要决定、遇到阻塞或交付完成时，通知我的飞书</label>
 <div className="actionbar"><button className="danger" disabled={projects.length<=1} onClick={()=>{setDialogError(null);setDialog('remove');}}>移除项目</button><button className="primary" onClick={()=>perform(save)}>保存项目设置</button></div>
 </section>
 <details className="subtle-details"><summary>高级设置：上下文续接、集成与发布目标</summary>
 <section className="settings-group"><h3>新任务上下文续接</h3><p className="subtle">仅影响新任务；历史任务须在会话详情显式启用。当前覆盖：{form.sessionContinuity?'已设置':'未设置（继承全局）'}</p>{form.sessionContinuity?<PolicyFields value={{mode:'auto',thresholdPercent:80,...form.sessionContinuity}} onChange={value=>patch({sessionContinuity:{schema:'darwin-continuity/v1',...value}})}/>:<button type="button" onClick={()=>patch({sessionContinuity:{schema:'darwin-continuity/v1',mode:'auto',thresholdPercent:80}})}>设置项目续接策略</button>}<small>未修改这里时保留原配置；默认 auto / 80%，实际新任务由原 owner 冻结有效策略。</small></section>
 <section className="settings-group"><h3>交付集成</h3><p className="subtle">仅影响新交付；在途任务保持启动时的选择。全局默认与发布入口在本机配置文件中管理。</p><div className="settings-select-grid">{['flux','loopx'].map(key=><label key={key}>{key==='flux'?'Flux 发布与工具':'loopx 开发方法'}<select aria-label={key+' 选择'} value={form.integrations?.[key]?.enabled===undefined?'inherit':form.integrations[key].enabled?'on':'off'} onChange={e=>override(key,e.target.value)}><option value="inherit">继承全局</option><option value="on">启用</option><option value="off">禁用</option></select><small>当前：{project.effectiveIntegrations?.[key]?.enabled?'启用':'禁用'} · 来源 {({project:'项目',global:'全局',legacy:'旧版默认'})[project.effectiveIntegrations?.[key]?.source??'legacy']} · {({disabled:'已禁用',ready:'可用',missing:'缺项'})[project.effectiveIntegrations?.[key]?.status]??'未核实'} {project.effectiveIntegrations?.[key]?.reason}</small></label>)}</div><div className="settings-rules-grid"><label>项目补充规则<textarea value={form.deliveryRules??''} onChange={e=>patch({deliveryRules:e.target.value})}/></label><label>loopx 补充规则<textarea placeholder="未编辑时继承，清空后保存使用空规则" value={form.integrations?.loopx?.rules??''} onChange={e=>patch({integrations:{...form.integrations,loopx:{...form.integrations?.loopx,rules:e.target.value}}})}/></label></div></section>
 <section className="settings-group"><h3>命令发布目标</h3><p className="subtle">引用本机已允许的 runner ID，不在这里设置可执行命令。没有目标时仍可分析和开发。</p>{(form.releaseTargets??[]).map((target,index)=><fieldset className="bug-form-group" key={index}><legend>目标 {index+1}</legend><div className="form-grid">{['id','repoPath','runnerId','targetName','environment','gitRemote','endpoint','rollback'].map(key=><label key={key}>{({id:'目标 ID',repoPath:'仓库相对路径',runnerId:'允许的 runner ID',targetName:'runner 目标名称',environment:'准确环境',gitRemote:'Git remote',endpoint:'服务 endpoint',rollback:'人工回滚说明'})[key]}<input value={target[key]??''} onChange={e=>patch({releaseTargets:form.releaseTargets.map((t,i)=>i===index?{...t,[key]:e.target.value}:t)})}/></label>)}{['authority','namespace','id'].map(key=><label key={key}>资源 {({authority:'管理域',namespace:'命名空间',id:'标识'})[key]}<input value={target.resource?.[key]??''} onChange={e=>patch({releaseTargets:form.releaseTargets.map((t,i)=>i===index?{...t,resource:{...t.resource,[key]:e.target.value}}:t)})}/></label>)}</div><div className="row" style={{marginTop:12}}><button type="button" onClick={()=>patch({releaseTargets:form.releaseTargets.filter((_,i)=>i!==index)})}>移除此目标</button></div></fieldset>)}<button type="button" disabled={(form.releaseTargets??[]).length>=40} onClick={()=>patch({releaseTargets:[...(form.releaseTargets??[]),{id:'',repoPath:'.',runnerId:'',targetName:'',environment:'test',resource:{authority:'',namespace:'',id:''},gitRemote:'',endpoint:'',rollback:''}]})}>添加命令目标</button></section>
 </details>
 </>}
 {dialog&&<Dialog title={dialog==='add'?'添加本机工程项目':'移除项目'} close={()=>setDialog('')} busy={busy}>
  {dialogError&&<p className="alert" role="alert">{dialogError.message}</p>}
  <form className="dialog-form" onSubmit={changeProjects}>
   {dialog==='add'?<>
    <label>项目名称<input name="id" required placeholder="例如 my-service" pattern="[A-Za-z0-9_\-]+" value={draft.id} onChange={e=>setDraft({...draft,id:e.target.value})}/><small>仅支持字母、数字、下划线、横线</small></label>
    <label htmlFor="project-root">项目根目录</label><div className="path-input-row"><input id="project-root" name="root" required placeholder="例如 ~/project/my-service" value={draft.root} onChange={e=>setDraft({...draft,root:e.target.value})}/>{bridge&&<button type="button" disabled={choosing} onClick={choose}>选择目录…</button>}</div>
    <footer><button className="primary">添加项目</button></footer>
   </>:<><p>确定移除项目 {project.id}？</p><footer><button className="danger">确认移除</button></footer></>}
  </form>
 </Dialog>}
 </>;
}
