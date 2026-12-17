import {AutoReleaseChoice} from './release-targets.jsx';
import {RoomSetup} from './room-setup.jsx';
import {DirectoryPicker,AgentPicker} from './repositories.jsx';
import {ScheduleEditor} from './schedule-editor.jsx';
import React,{useEffect,useRef,useState} from 'react';
import {RequirementMaterial} from './requirement-material.jsx';
import {api,requestKey} from './api.mjs';
import {readCatalogGroups,preferenceWriter,identityFailure} from './catalog.mjs';

const VISIBLE_MEEGLE_TYPE_IDS=new Set(['story','issue']);
const VISIBLE_MEEGLE_TYPE_NAMES=new Set(['需求','缺陷']);
const KNOWN_MEEGLE_TYPE_LABELS={story:'需求',issue:'缺陷'};
const PAGE_SIZE_OPTIONS=[10,20,50];
const POST_DEV_STATE_PATTERN=/已提测|待测试|测试中|测试通过|测试完成|待验收|验收中|已验收|待发布|待上线|待生产|预发|灰度|发布中|已发布|已上线|已修复|已解决|已完成|已关闭|已终止|\b(?:testing|in\s*qa|qa|staging|ready\s+for\s+release|released|deployed|verified|done|closed|resolved)\b/i;
const isPostDevState=state=>typeof state==='string'&&POST_DEV_STATE_PATTERN.test(state.trim());
const visibleMeegleTypes=list=>{const filtered=list.filter(t=>VISIBLE_MEEGLE_TYPE_IDS.has(t.id)||VISIBLE_MEEGLE_TYPE_NAMES.has(t.name));return filtered.length?filtered:list;};

function pageNumbers(current,total) {
 if(total<=7)return Array.from({length:total},(_,i)=>i+1);
 const pages=[1];
 const start=Math.max(2,current-1),end=Math.min(total-1,current+1);
 if(start>2)pages.push('ellipsis-start');
 for(let p=start;p<=end;p++)pages.push(p);
 if(end<total-1)pages.push('ellipsis-end');
 pages.push(total);
 return pages;
}

export function RequirementRowActions({row,ignored=false,busy=false,onIgnore,onView,onDevelop}) {
 if(ignored){
  return <div className="requirement-row-actions">
   <button type="button" onClick={()=>onView(row)}>查看需求</button>
   <button type="button" disabled={busy} onClick={()=>onIgnore?.(row,false)}>{busy?'处理中…':'恢复'}</button>
  </div>;
 }
 const showDevelop=Boolean(row.deliveryId)||!isPostDevState(row.platformState);
 return <div className="requirement-row-actions">
  {onIgnore&&<button type="button" className="text-button" disabled={busy} onClick={()=>onIgnore(row,true)}>{busy?'处理中…':'忽略'}</button>}
  <button type="button" onClick={()=>onView(row)}>查看需求</button>
  {showDevelop&&<button type="button" className="primary" onClick={()=>onDevelop(row)}>{row.deliveryId?'继续开发':'转开发'}</button>}
 </div>;
}

export function Requirements({projects,open,perform,goSettings,error,active=true}) {
 const [scope,setScope]=useState(null),[profileDraft,setProfileDraft]=useState('default'),[catalog,setCatalog]=useState(null),[types,setTypes]=useState([]),[editing,setEditing]=useState(false);
 const [query,setQuery]=useState(''),[groups,setGroups]=useState(null),[preview,setPreview]=useState(null),[project,setProject]=useState(''),[directory,setDirectory]=useState(''),[agent,setAgent]=useState('codex'),[notifyFeishu,setNotifyFeishu]=useState(true),[autoRelease,setAutoRelease]=useState({enabled:false,mode:'test_pipeline',environments:['test']}),[prepared,setPrepared]=useState(null),[loading,setLoading]=useState(false),[localError,setLocalError]=useState(null),[refresh,setRefresh]=useState(0),[saveError,setSaveError]=useState(null),[metadataRefresh,setMetadataRefresh]=useState(0),[scheduleEdit,setScheduleEdit]=useState(null);
 const [metadataLoading,setMetadataLoading]=useState(true),[collaboration,setCollaboration]=useState('single');
 const [pageSize,setPageSize]=useState(10),[pagesByType,setPagesByType]=useState({}),[viewModeByType,setViewModeByType]=useState({}),[stateFilterByType,setStateFilterByType]=useState({}),[ignoringKeys,setIgnoringKeys]=useState(()=>new Set());
 const forcedRefresh=useRef(false);
 const loadedScopeKey=useRef('');
 const loadedGroupsKey=useRef('');
 const lastRefresh=useRef(0);
 const metadataReady=useRef(false);
 const generation=useRef(0),metadataGeneration=useRef(0),writer=useRef(null),detailGeneration=useRef(0);
 const projectRevision=projects.find(p=>p.id===prepared?.projectId)?.revision;
 useEffect(()=>{if(prepared&&projectRevision>prepared.mappingRevision)setPrepared(null);},[projectRevision,prepared]);
 useEffect(()=>()=>{generation.current++;metadataGeneration.current++;detailGeneration.current++;},[]);
 useEffect(()=>{if(!active||scope)return;let live=true;api('/catalog/preferences').then(p=>{if(live){writer.current=preferenceWriter(api,p);setScope(p);setProfileDraft(p.profile);}}).catch(e=>{if(live){setLocalError(e);setMetadataLoading(false);}});return()=>{live=false;};},[active,scope]);
 const saveScope=next=>{
  generation.current++;detailGeneration.current++;loadedGroupsKey.current='';setScheduleEdit(null);setGroups(null);setPagesByType({});setPreview(null);setPrepared(null);setScope(next);
  setSaveError(null);
  writer.current.save(next).catch(e=>{setSaveError(e);setScope(writer.current.current);setProfileDraft(writer.current.current.profile);});
 };
 useEffect(()=>{
  if(!active||!scope)return;const gen=++metadataGeneration.current;let live=true;
  const scopeKey=`${scope.profile}:${scope.space}`;
  const isManualRefresh=forcedRefresh.current;
  const alreadyLoaded=scopeKey===loadedScopeKey.current&&metadataReady.current&&!isManualRefresh;
  if(scopeKey!==loadedScopeKey.current){setTypes([]);setGroups(null);loadedGroupsKey.current='';}
  if(!alreadyLoaded){metadataReady.current=false;setMetadataLoading(true);}
  setLocalError(null);
  (async()=>{
   const spacesRequest=api('/catalog/spaces',{profile:scope.profile,cached:true,refresh:isManualRefresh});
   const [spaces,found]=scope.space?await Promise.all([spacesRequest,api('/catalog/types',{profile:scope.profile,space:scope.space,cached:true,refresh:isManualRefresh})]):[await spacesRequest];
   if(!live||gen!==metadataGeneration.current)return;setCatalog(spaces);
   if(!scope.space){setEditing(true);return;}
   if(!spaces.spaces.some(s=>s.id===scope.space))throw Error('已保存的飞书空间当前不可访问，请手动切换。');
   const visible=visibleMeegleTypes(found);loadedScopeKey.current=scopeKey;
   if(!alreadyLoaded||JSON.stringify(visible)!==JSON.stringify(types))setTypes(visible);
   if(scope.types.some(t=>!found.some(v=>v.id===t)))throw Error('已保存的工作项类型当前不可访问，请手动切换。');
   metadataReady.current=true;
   const kept=scope.types.filter(t=>visible.some(v=>v.id===t));
   if(kept.length!==scope.types.length){saveScope({...scope,types:kept});return;}
   if(isManualRefresh)setRefresh(v=>v+1);
  })().catch(e=>{if(live&&gen===metadataGeneration.current){setLocalError(e);setEditing(true);if(identityFailure(e)){detailGeneration.current++;loadedGroupsKey.current='';metadataReady.current=false;setScheduleEdit(null);setGroups(null);setPreview(null);setPrepared(null);}}}).finally(()=>{if(live&&gen===metadataGeneration.current)setMetadataLoading(false);});
  return()=>{live=false;};
 },[active,scope?.profile,scope?.space,metadataRefresh]);
 useEffect(()=>{
  if(!active||!metadataReady.current||!scope?.space||!scope.types.length||!types.length||scope.types.some(t=>!types.some(v=>v.id===t)))return;
  const groupsKey=`${scope.profile}:${scope.space}:${scope.types.join(',')}:${query}`;
  const force=forcedRefresh.current;
  if(!force&&groupsKey===loadedGroupsKey.current&&refresh===lastRefresh.current)return;
  forcedRefresh.current=false;
  lastRefresh.current=refresh;
  const gen=++generation.current;setLoading(true);setLocalError(null);
  if(!force&&groupsKey!==loadedGroupsKey.current)setGroups(null);
  const timer=setTimeout(async()=>{try{
   const publish=rows=>{if(gen!==generation.current)return;loadedGroupsKey.current=groupsKey;setGroups(rows);if(rows.some(g=>identityFailure(g.error))){detailGeneration.current++;loadedGroupsKey.current='';setScheduleEdit(null);setPreview(null);setPrepared(null);}};
   await readCatalogGroups(api,{...scope,account:catalog?.account,host:catalog?.host},query,()=>gen===generation.current,publish,force,{backgroundRefresh:false});
  }catch(e){if(gen===generation.current)setLocalError(e);}finally{if(gen===generation.current)setLoading(false);}},query?400:0);
  return()=>{clearTimeout(timer);generation.current++;setLoading(false);};
 },[active,scope,types,query,refresh]);
 useEffect(()=>{setPagesByType({});},[query,pageSize]);
 const more=async (group,advanceToPage)=>{
  const gen=generation.current;setLoading(true);
  try{
   const page=await api('/catalog/requirements',{selectionId:group.selectionId,query:group.query,cursor:group.nextCursor});
   if(gen===generation.current){
    setGroups(old=>old.map(g=>{
     if(g!==group)return g;
     const seen=new Set(g.items.map(item=>item.sourceKey));
     const appended=page.items.filter(item=>!seen.has(item.sourceKey));
     return {...g,...page,items:[...g.items,...appended]};
    }));
    if(advanceToPage)setPagesByType(prev=>({...prev,[group.type]:advanceToPage}));
   }
  }
  catch(e){if(gen===generation.current)setLocalError(e);}finally{if(gen===generation.current)setLoading(false);}
 };
 const toggleIgnore=async (group,row,shouldIgnore)=>{
  if(!row?.sourceKey||ignoringKeys.has(row.sourceKey))return;
  setIgnoringKeys(prev=>{const next=new Set(prev);next.add(row.sourceKey);return next;});
  setLocalError(null);
  try{
   const result=shouldIgnore
    ? await api('/catalog/ignore',{sourceKey:row.sourceKey,profile:scope.profile,space:scope.space,type:row.type??group.type,id:row.id,title:String(row.title??'').trim().slice(0,500),platformState:String(row.platformState??'').trim().slice(0,200)})
    : await api('/catalog/unignore',{sourceKey:row.sourceKey});
   setGroups(old=>old?.map(g=>g.type!==group.type?g:{
    ...g,items:g.items.map(item=>item.sourceKey===row.sourceKey?{...item,ignored:shouldIgnore,ignoredAt:shouldIgnore?(result.ignoredAt??Date.now()):null}:item)
   })??old);
  }catch(e){setLocalError(e);}
  finally{setIgnoringKeys(prev=>{const next=new Set(prev);next.delete(row.sourceKey);return next;});}
 };
 const updateDetail=async (detail,gen)=>{
  setPreview(old=>old?{...old,refreshing:true,updateError:null}:old);
  try{
   const latest=await api('/catalog/requirement',{selectionId:detail.selectionId,objectId:detail.objectId,refresh:true});
   if(gen!==detailGeneration.current)return;
   if(JSON.stringify(latest.requirement)!==JSON.stringify(detail.requirement))setPrepared(null);
   setPreview({...latest,developmentFocus:detail.developmentFocus});
  }catch(error){
   if(gen!==detailGeneration.current)return;
   if(['identity_changed','identity_unverified','auth_required'].includes(error.code)){setPrepared(null);setPreview(old=>({...old,requirement:{title:old.requirement.title,body:''},error,refreshing:false}));}
   else setPreview(old=>({...old,refreshing:false,updateError:error}));
  }
 };
 const choose=async (row,selectionId,intent='view')=>{
  const developmentFocus=intent==='develop';
  if(developmentFocus&&row.deliveryId)return open(row.deliveryId);
  const gen=++detailGeneration.current;setPrepared(null);setProject('');setCollaboration('single');setAutoRelease({enabled:false,mode:'test_pipeline',environments:['test']});
  setPreview({objectId:row.id,type:row.type,selectionId,requirement:{title:row.title,body:''},loading:true,developmentFocus});
  try{
   const detail=await api('/catalog/requirement',{selectionId,objectId:row.id});if(gen!==detailGeneration.current)return;
   if(developmentFocus&&detail.existingDeliveryId){setPreview(null);return open(detail.existingDeliveryId);}
   const shown={...detail,developmentFocus};setPreview(shown);if(detail.cache?.hit&&Date.now()-detail.cache.syncedAt>=60000)void updateDetail(shown,gen);
  }catch(error){if(gen===detailGeneration.current)setPreview(old=>({...old,loading:false,error}));}
 };
 const prepare=async()=>{
  const gen=++detailGeneration.current;setPreview(old=>old?{...old,refreshing:false}:old);
  const result=await api('/requirements/prepare',{projectId:project,objectId:preview.objectId,type:preview.type,selectionId:preview.selectionId,directoryMode:true,directory});
  if(gen!==detailGeneration.current)return;
  if(result.existingDeliveryId){setPreview(null);return open(result.existingDeliveryId);}
  setPrepared(result);setPreview(old=>({...old,requirement:result.requirement,cache:null,checked:true}));return result;
 };
 const editSchedule=row=>{
  detailGeneration.current++;setPrepared(null);setPreview(old=>({...old,refreshing:false}));
  setScheduleEdit({selectionId:preview.selectionId,objectId:preview.objectId,nodeId:row.nodeId,title:row.name});
 };
 const scheduleSaved=result=>{
  const row=result.schedule,gen=++detailGeneration.current;setScheduleEdit(null);setPrepared(null);
  if(!row||row.objectId!==preview.objectId)return;
  const patched={...preview,cache:null,checked:false,refreshing:false,scheduleConfirmedAt:result.verifiedAt,requirement:{...preview.requirement,requirementContext:{...preview.requirement.requirementContext,schedules:preview.requirement.requirementContext.schedules.map(s=>s.key==='person:'+row.nodeId+':'+row.personId?{...s,start:row.start,end:row.end}:s)}}};
  setPreview(patched);void updateDetail(patched,gen);
 };
 const start=async()=>{
  const chosenAgent=agent,prepared=await prepare();if(!prepared)return;
  const result=await api('/deliveries',{projectId:prepared.projectId,sourceId:prepared.sourceId,objectId:preview.objectId,type:preview.type,snapshotId:prepared.snapshotId,mappingRevision:prepared.mappingRevision,integrationDigest:prepared.integrationDigest,prepareHash:prepared.prepareHash,directoryMode:true,directory:prepared.directory,agent:chosenAgent,autoRelease,notifyFeishu,requestKey:requestKey()});
  setPreview(null);open(result.id);
 };
 const developmentEntry=preview&&(<section className="development-entry">
 {prepared?.integrations&&<p className="subtle">本次选择：Flux {prepared.integrations.flux?.enabled?'启用':'禁用'} / loopx {prepared.integrations.loopx?.enabled?'启用':'禁用'} · 启动后冻结</p>}<h3>{preview.existingDeliveryId?'继续现有开发':'转入 Darwin 开发'}</h3><p>选择项目与 Agent，即可开始需求分析。确认方案后再修改代码。</p>{preview.existingDeliveryId?<footer><button className="primary" onClick={()=>open(preview.existingDeliveryId)}>继续开发</button></footer>:<><div className="development-project-controls"><label>工程项目<select autoFocus={preview.developmentFocus} value={project} onChange={e=>{const selected=projects.find(p=>p.id===e.target.value);setProject(e.target.value);setDirectory(selected?.directory??selected?.root??'');setAgent(selected?.executor??'codex');setPrepared(null);}}><option value="">选择工程项目</option>{projects.map(p=><option key={p.id} value={p.id}>{p.id}</option>)}</select></label>{collaboration==='single'&&<AgentPicker value={agent} onChange={setAgent}/>}</div><label className="development-collab-field">协作方式<select value={collaboration} onChange={e=>setCollaboration(e.target.value)}><option value="single">普通交付</option><option value="room">小黑屋团队协作</option></select></label>
 {project&&<DirectoryPicker key={project} project={projects.find(p=>p.id===project)} value={directory} onChange={value=>{setDirectory(value);setPrepared(null);}}/>}
 <label className="check"><input type="checkbox" checked={notifyFeishu} onChange={e=>setNotifyFeishu(e.target.checked)}/>需要我确认、回答或处理时，发飞书提醒</label>
 <AutoReleaseChoice value={autoRelease} onChange={setAutoRelease}/>
 {collaboration==='single'&&['pi','agy'].includes(agent)&&<p className="subtle">{agent==='agy'?'AGY':'Pi'} 负责开发；分析与设计使用项目设置中的 Agent。</p>}
 {collaboration==='room'&&project&&directory&&!preview.loading&&!preview.error&&<RoomSetup key={preview.objectId+':'+project+':'+directory} projectId={project} directory={directory} requirement={preview} notifyFeishu={notifyFeishu} autoRelease={autoRelease} open={id=>{setPreview(null);open(id);}}/>}
 <footer><button className="text-button" onClick={()=>goSettings(project)}>项目设置</button>{collaboration==='single'&&<button className="primary" disabled={!project||!directory||(autoRelease.enabled&&!autoRelease.environments.length)||preview.loading||!!preview.error} onClick={()=>perform(start,'正在核对需求并启动分析…')}>开始分析</button>}</footer>
 </>}</section>);
 const displayedTypes=types.length>0?types:(scope?.space&&scope?.types?.length?scope.types.filter(id=>KNOWN_MEEGLE_TYPE_LABELS[id]).map(id=>({id,name:KNOWN_MEEGLE_TYPE_LABELS[id]})):[]);
 const spaceName=scope?.space?(catalog?.spaces.find(s=>s.id===scope.space)?.name??scope.space):'';
 const scopeParts=[scope?.profile&&scope.profile!=='default'?scope.profile:'',spaceName].filter(Boolean);
 const setGroupPage=(type,nextPage)=>setPagesByType(prev=>({...prev,[type]:nextPage}));
 const setGroupViewMode=(type,mode)=>{setViewModeByType(prev=>({...prev,[type]:mode}));setGroupPage(type,1);};
 const setGroupStateFilter=(type,value)=>{setStateFilterByType(prev=>({...prev,[type]:value}));setGroupPage(type,1);};
 return <>{saveError&&<p className="alert" role="alert">选择未能保存：{saveError.message}</p>}
 {localError&&<p className="alert" role="alert">{localError.message}</p>}
 <section className="panel">
 <div className="toolbar hub-toolbar"><label className="grow">需求名称或编号<input value={query} onChange={e=>setQuery(e.target.value)} placeholder="输入后自动搜索"/></label><button disabled={loading||metadataLoading} onClick={()=>{forcedRefresh.current=true;setMetadataRefresh(v=>v+1);}}>{loading||metadataLoading?'正在同步…':'同步最新'}</button></div>
 {displayedTypes.length>0&&<fieldset className="requirement-types" disabled={metadataLoading&&!types.length}><legend>工作项类型</legend><div className="row">{displayedTypes.map(t=><label className="check" key={t.id}><input type="checkbox" checked={scope.types.includes(t.id)} onChange={e=>saveScope({...scope,types:e.target.checked?[...scope.types,t.id]:scope.types.filter(v=>v!==t.id)})}/>{t.name}</label>)}</div></fieldset>}
 <p className="subtle">已存入本地数据库 · 与我相关的未完成项{scopeParts.length?` · ${scopeParts.join(' / ')}`:''}（点「同步最新」从飞书更新）</p>
 <details className="subtle-details" open={editing} onToggle={e=>setEditing(e.currentTarget.open)}><summary>来源设置</summary>
 {catalog&&<label>飞书空间<select value={scope?.space??''} onChange={e=>saveScope({...scope,space:e.target.value,types:[]})}><option value="">选择空间</option>{catalog.spaces.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
 <details className="subtle-details"><summary>多账号配置（默认无需修改）</summary>
 <div className="toolbar"><label>本机 Meegle 配置<input value={profileDraft} onChange={e=>setProfileDraft(e.target.value)}/></label><button disabled={!scope||!profileDraft.trim()||profileDraft.trim()===scope.profile} onClick={()=>{setCatalog(null);saveScope({...scope,profile:profileDraft.trim(),space:'',types:[]});}}>使用此配置</button></div>
 </details>
 </details></section>
 {(metadataLoading||loading)&&<p role="status">{metadataLoading?'正在读取飞书空间和工作项类型…':groups?.length?'正在向飞书同步最新需求…':'正在读取需求列表…'}</p>}
 {!groups&&!loading&&!metadataLoading&&!localError&&<div className="empty"><h2>从实际需求开始</h2><p>选择飞书空间和工作项类型后自动同步并存入本地数据库，无需关联工程项目。</p></div>}
 {groups&&<>{groups.some(g=>g.error)&&<p className="alert">部分类型读取失败，当前结果不完整。</p>}{groups.map(group=>{
  const typeName=types.find(t=>t.id===group.type)?.name??group.type;
  const viewMode=viewModeByType[group.type]??'active';
  const stateFilter=stateFilterByType[group.type]??'all';
  const activeItems=group.items.filter(r=>!r.ignored);
  const ignoredItems=group.items.filter(r=>r.ignored);
  const availableStates=[...new Set(activeItems.map(r=>r.platformState).filter(Boolean))];
  const filteredByView=viewMode==='ignored'?ignoredItems:activeItems;
  const filtered=viewMode==='ignored'||stateFilter==='all'
   ? filteredByView
   : stateFilter==='dev_only'
    ? filteredByView.filter(r=>!isPostDevState(r.platformState))
    : filteredByView.filter(r=>r.platformState===stateFilter);
  const totalPages=Math.max(1,Math.ceil(filtered.length/pageSize));
  const currentPage=Math.min(pagesByType[group.type]??1,totalPages);
  const startIdx=(currentPage-1)*pageSize;
  const pageItems=filtered.slice(startIdx,startIdx+pageSize);
  const canLoadMore=viewMode==='active'&&!!group.nextCursor&&currentPage>=totalPages;
  return <section className="section" key={group.type}>
   <div className="catalog-group-head">
    <div>
     <h2>{typeName}</h2>
     {!group.error&&group.cache&&<p className="subtle">{group.cache.hit?'本地缓存':'已同步'} · {new Date(group.cache.syncedAt).toLocaleString('zh-CN')}{group.refreshing?' · 正在更新…':''}</p>}
    </div>
    {!group.error&&<div className="catalog-group-filters">
     {viewMode==='active'&&availableStates.length>0&&<select className="catalog-state-filter" aria-label={`${typeName}状态筛选`} value={stateFilter} onChange={e=>setGroupStateFilter(group.type,e.target.value)}>
      <option value="all">全部状态</option>
      <option value="dev_only">仅看待开发 / 开发中</option>
      {availableStates.map(s=><option key={s} value={s}>{s}</option>)}
     </select>}
     <div className="segmented" role="group" aria-label={`${typeName}显示筛选`}>
      <button type="button" aria-pressed={viewMode==='active'} onClick={()=>setGroupViewMode(group.type,'active')}>待处理 ({activeItems.length})</button>
      <button type="button" aria-pressed={viewMode==='ignored'} onClick={()=>setGroupViewMode(group.type,'ignored')}>已忽略 ({ignoredItems.length})</button>
     </div>
    </div>}
   </div>
   {group.error?<p className="alert">{group.error.message}</p>:<>
    {group.updateError&&<p className="alert">更新失败，当前显示上次同步结果：{group.updateError.message}</p>}
    {!filtered.length?<div className="section-empty"><p>{viewMode==='ignored'?'当前没有已忽略的工作项。':stateFilter!=='all'&&activeItems.length?'当前状态筛选下没有匹配的工作项。':ignoredItems.length?'待处理列表已清空，可在「已忽略」中查看或恢复。':'没有匹配的未完成工作项。'}</p></div>:<>
     <div className="list-surface">
      {pageItems.map(r=><div className="item-row" key={r.sourceKey}>
       <div><h3>{r.title}</h3><small>{r.id} · 状态：{r.platformState||'平台未提供状态'}</small></div>
       <RequirementRowActions row={r} ignored={!!r.ignored} busy={ignoringKeys.has(r.sourceKey)} onIgnore={(row,nextIgnored)=>toggleIgnore(group,row,nextIgnored)} onView={row=>choose(row,group.selectionId,'view')} onDevelop={row=>choose(row,group.selectionId,'develop')}/>
      </div>)}
     </div>
     <div className="pagination-bar" aria-label={`${typeName}分页`}>
      <span className="subtle pagination-summary">
       第 {currentPage} / {totalPages} 页 · 第 {startIdx+1}–{startIdx+pageItems.length} 项 / 共 {filtered.length} 项
       {viewMode==='active'&&group.nextCursor&&group.total>group.items.length?`（远端共 ${group.total} 项）`:''}
      </span>
      <div className="pagination-controls">
       <select aria-label="每页条数" value={pageSize} onChange={e=>setPageSize(Number(e.target.value))}>
        {PAGE_SIZE_OPTIONS.map(n=><option key={n} value={n}>{n} 条/页</option>)}
       </select>
       <button type="button" disabled={currentPage<=1||loading} onClick={()=>setGroupPage(group.type,currentPage-1)}>上一页</button>
       <div className="pagination-pages">
        {pageNumbers(currentPage,totalPages).map(entry=>typeof entry==='number'
         ? <button key={entry} type="button" className={entry===currentPage?'is-current':''} aria-current={entry===currentPage?'page':undefined} disabled={loading} onClick={()=>setGroupPage(group.type,entry)}>{entry}</button>
         : <span key={entry} className="pagination-ellipsis" aria-hidden="true">…</span>)}
       </div>
       {canLoadMore
        ? <button type="button" disabled={loading} onClick={()=>more(group,currentPage+1)}>加载下一页</button>
        : <button type="button" disabled={currentPage>=totalPages||loading} onClick={()=>setGroupPage(group.type,currentPage+1)}>下一页</button>}
      </div>
     </div>
    </>}
   </>}
  </section>;
 })}</>}
 {preview&&<div className="dialog-backdrop"><section className="dialog requirement-dialog" role="dialog" aria-modal="true" aria-label="需求详情"><header><h2>{preview.requirement.title}</h2><button onClick={()=>{detailGeneration.current++;setScheduleEdit(null);setPreview(null);}}>关闭</button></header>{error&&<p className="alert">{error.message}</p>}{preview.error&&<div className="alert"><p>{preview.error.message}</p><button onClick={()=>{detailGeneration.current++;setPreview(null);forcedRefresh.current=true;setRefresh(v=>v+1);}}>重新同步需求列表</button></div>}<div className="requirement-meta">{preview.loading?<p role="status">首次同步详情，请稍候…</p>:preview.scheduleConfirmedAt?<p>本人排期已同步飞书</p>:preview.checked?<p>已核对本次交付的最新来源</p>:preview.cache&&<p>{preview.cache.hit?'本机副本':'已同步'} · {new Date(preview.cache.syncedAt).toLocaleString('zh-CN')}</p>}{preview.refreshing&&<span className="sync-note" role="status">正在更新最新内容…</span>}{!preview.loading&&!preview.error&&<button className="text-button" disabled={preview.refreshing} onClick={()=>updateDetail(preview,detailGeneration.current)}>更新详情</button>}{preview.sourceUrl&&/^https:\/\/(project\.feishu\.cn|meegle\.com|project\.larksuite\.com)\//i.test(preview.sourceUrl)&&<a className="button source-link" href={preview.sourceUrl} target="_blank" rel="noopener noreferrer">在飞书打开 ↗</a>}{preview.sourceUrlError&&<span className="subtle">{preview.sourceUrlError}</span>}<details className="version-detail"><summary>来源与版本</summary><span>工作项 {preview.objectId}</span><code>{String(preview.requirement.version??'内容快照')}</code></details></div>
 {preview.updateError&&<div className="alert">更新失败，当前显示上次同步内容：{preview.updateError.message}</div>}
 {preview.developmentFocus&&developmentEntry}
 {!preview.loading&&!preview.error&&(preview.developmentFocus?<details className="development-material"><summary>查看需求资料与排期</summary><RequirementMaterial context={preview.requirement.requirementContext} body={preview.requirement.body} onEditSchedule={editSchedule}/></details>:<RequirementMaterial context={preview.requirement.requirementContext} body={preview.requirement.body} onEditSchedule={editSchedule}/>)}
 {!preview.developmentFocus&&developmentEntry}
</section></div>}
 {scheduleEdit&&<ScheduleEditor {...scheduleEdit} close={()=>setScheduleEdit(null)} onSaved={scheduleSaved}/>}
 </>;
}
