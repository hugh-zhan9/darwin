import React,{useState,useEffect,useCallback,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {api,connect} from './api.mjs';
import {Requirements} from './requirements.jsx';
import {ProjectSettings} from './projects.jsx';
import {Delivery} from './delivery.jsx';
import {SessionsPage} from './sessions.jsx';
import {ChannelsPage} from './channels.jsx';
import './styles.css';
import {State,BusyNotice} from './components.jsx';
function App(){const [session,setSession]=useState(null),[error,setError]=useState(null),[busy,setBusy]=useState(false),[page,setPage]=useState('home'),[settingsProject,setSettingsProject]=useState(null),[selected,setSelected]=useState(new URLSearchParams(location.search).get('delivery')),[projects,setProjects]=useState([]),[sources,setSources]=useState([]),[deliveries,setDeliveries]=useState([]),[detail,setDetail]=useState(null),[epoch,setEpoch]=useState(0),[notifications,setNotifications]=useState(false),[loaded,setLoaded]=useState(false);const seq=useRef(0),notices=useRef(null),pending=useRef(false);const desktopBridge=globalThis.webkit?.messageHandlers?.godNotifications;
 const refresh=()=>setEpoch(v=>v+1);
 const perform=async (fn,label='正在处理，结果会保留在原任务中…')=>{if(pending.current)return;pending.current=true;setBusy(label);setError(null);try{return await fn();}catch(e){setError(e);}finally{pending.current=false;setBusy(false);refresh();}};
 useEffect(()=>{let live=true;connect().then(v=>{if(live)setSession(v);}).catch(e=>{if(live)setError(e);});return()=>{live=false;};},[]);
 useEffect(()=>{if(!session)return;let live=true;Promise.all([api('/projects'),api('/deliveries')]).then(([p,d])=>{if(live){setProjects(p.projects);setSources(p.sources);setDeliveries(d.deliveries);setLoaded(true);}}).catch(e=>{if(live)setError(e);});return()=>{live=false;};},[session,epoch]);
 useEffect(()=>{if(!session||!selected)return;const token=++seq.current;api('/deliveries/'+selected).then(d=>{if(token===seq.current)setDetail(d);}).catch(e=>{if(token===seq.current)setError(e);});return()=>{seq.current++;};},[session,selected,epoch]);
 useEffect(()=>{if(!session)return;const events=new EventSource('/api/events?after='+session.eventCursor);let timer;const changed=()=>{clearTimeout(timer);timer=setTimeout(refresh,100);};events.addEventListener('change',changed);events.addEventListener('reset',changed);events.onerror=()=>setError({code:'connection_lost',message:'实时连接中断；已保存的工作保留。可以只刷新查询，或通过本机入口重新连接。'});return()=>{clearTimeout(timer);events.close();};},[session]);
 useEffect(()=>{if(!desktopBridge)return;const listener=e=>setNotifications(e.detail===true);window.addEventListener('god-notifications',listener);desktopBridge.postMessage({kind:'status'});return()=>window.removeEventListener('god-notifications',listener);},[]);
 useEffect(()=>{if(!desktopBridge||!notifications||!loaded)return;const current=new Map(deliveries.map(d=>[d.id,JSON.stringify([d.stage,d.state,d.error,d.summary])]));if(notices.current)for(const d of deliveries)if(['needs_decision','waiting','blocked','unknown','completed'].includes(d.state)&&notices.current.get(d.id)!==current.get(d.id))desktopBridge.postMessage({kind:'notify',deliveryId:d.id,title:d.title,message:d.error??d.summary??'有一项交付需要你处理。'});notices.current=current;},[deliveries,notifications,loaded]);
 const open=id=>{setSelected(id);setPage('delivery');setDetail(null);history.replaceState(null,'','/?delivery='+encodeURIComponent(id));};
 useEffect(()=>{if(selected)setPage('delivery');},[]);
 const navigate=next=>{setPage(next);if(next!=='delivery'){setSelected(null);history.replaceState(null,'','/');}};
 const attention=deliveries.filter(d=>['waiting','needs_decision','blocked','unknown'].includes(d.state));
 return <div className="app"><header className="chrome"><span className="brand">Darwin</span><span>研发工作台</span><span className="connection">{session?'本机已连接':'等待本机连接'}</span><button className="text-button" onClick={refresh}>刷新状态</button>{desktopBridge&&!notifications&&<button className="text-button" onClick={()=>desktopBridge.postMessage({kind:'enable'})}>开启桌面通知</button>}</header><div className="shell"><nav className="rail"><button className={['home','delivery'].includes(page)?'selected':''} onClick={()=>navigate('home')}>工作台</button><button className={page==='requirements'?'selected':''} onClick={()=>navigate('requirements')}>飞书需求</button><button className={page==='projects'?'selected':''} onClick={()=>navigate('projects')}>项目与连接</button><button className={page==='channels'?'selected':''} aria-current={page==='channels'?'page':undefined} onClick={()=>navigate('channels')}>消息渠道</button><button className={page==='sessions'?'selected':''} onClick={()=>navigate('sessions')}>Agent 与会话</button><footer>任务在后台执行<br/>关闭窗口不会丢失工作</footer></nav><main>
 {error&&<div className="alert" role="alert"><strong>{error.message}</strong><div className="row"><button onClick={()=>{setError(null);refresh();}}>只刷新查询状态</button>{['pair_required','pair_expired','connection_lost'].includes(error.code)&&<a className="button" href={'darwin://workbench'+(selected?'?delivery='+encodeURIComponent(selected):'')}>重新打开 Darwin</a>}<button className="text-button" onClick={()=>setError(null)}>收起提示</button></div></div>}
 {!session?<div className="empty"><h1>连接本机 Darwin</h1><p>从 Darwin 应用打开工作台。原任务和历史保存在本机后台。</p><a className="button primary" href={'darwin://workbench'+(selected?'?delivery='+encodeURIComponent(selected):'')}>打开 Darwin 应用</a><details><summary>开发与浏览器入口</summary><p>在终端运行 <code>darwin ui</code>。配对链接只在本机使用，请勿转发。</p></details></div>:<fieldset className="work-content" disabled={busy}>
 {page==='home'&&<><header className="page-head"><div><small>WORKSPACE</small><h1>手上的工作</h1><p>先处理需要你决定的事，其余工作按已确认的范围推进。</p></div><button className="primary" onClick={()=>navigate('requirements')}>从飞书选需求</button></header>
 {!deliveries.length?<div className="empty"><h2>开始第一项交付</h2><p>连接飞书项目和代码仓库，再选一个需求开始。</p><button onClick={()=>navigate('projects')}>配置项目与连接</button></div>:<><section className="section"><h2>需要你处理</h2>{attention.length?attention.map(d=><div className="focus-card" key={d.id}><div className="row between"><State value={d.state}/><small>{d.project}</small></div><h2>{d.title}</h2><p>{d.error||d.summary||'查看当前任务与下一步。'}</p><button className="primary" onClick={()=>open(d.id)}>查看并处理</button></div>):<p className="subtle">当前没有需要你决定的事项。</p>}</section><section className="section"><h2>全部交付</h2>{deliveries.map(d=><div className="item-row" key={d.id}><div><h3>{d.title}</h3><small>{d.project} · {d.summary||d.phaseLabel||d.stage}</small></div><div className="row"><State value={d.state}/><button onClick={()=>open(d.id)}>打开</button></div></div>)}</section></>}
 </>}
 {<div hidden={page!=='requirements'}><Requirements active={page==='requirements'} error={error} projects={projects} open={open} perform={perform} goSettings={project=>{setSettingsProject(project||null);navigate('projects');}}/></div>}
 {page==='channels'&&<ChannelsPage refreshKey={epoch}/>}
 {page==='sessions'&&<SessionsPage projects={projects}/>}
 {page==='projects'&&<ProjectSettings initialProject={settingsProject} projects={projects} sources={sources} perform={perform} reload={refresh}/>}
 {page==='delivery'&&(detail?<Delivery busy={busy} error={error} delivery={detail} project={projects.find(p=>p.id===detail.project)} perform={perform} refresh={refresh} back={()=>navigate('home')}/>:<p>正在读取交付记录…</p>)}
 </fieldset>}
 {busy&&<BusyNotice label={busy} refresh={refresh}/>}
 </main></div></div>;
}
createRoot(document.getElementById('root')).render(<App/>);
