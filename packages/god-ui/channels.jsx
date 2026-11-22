import React,{useEffect,useMemo,useRef,useState} from 'react';
import qrcode from './vendor/qrcode.mjs';
import {api} from './api.mjs';

const pending = status=>['connecting','waiting_for_scan','waiting_for_owner'].includes(status);
const statusLabels = {
  connected:'已连接',disconnected:'未连接',connecting:'连接中',waiting_for_scan:'待扫码',waiting_for_owner:'待本人确认',error:'连接异常',
};
const telegramCode = value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(value)?value:null;
export function telegramStartUrl(value,code){
  if(!telegramCode(code)||typeof value!=='string')return null;
  try{
    const url=new URL(value);
    if(url.origin!=='https://t.me'||url.username||url.password||url.hash||!/^\/[A-Za-z][A-Za-z0-9_]{4,31}$/.test(url.pathname)||
      url.searchParams.get('start')!==code||[...url.searchParams].length!==1)return null;
    return url.href;
  }catch{return null;}
}

function wechatQr(value){
  if(typeof value!=='string'||value.length>1024)return null;
  try{
    const url=new URL(value);
    const official=url.hostname==='weixin.qq.com'||url.hostname.endsWith('.weixin.qq.com');
    return url.protocol==='https:'&&official&&!url.username&&!url.password&&!url.port?url.href:null;
  }catch{return null;}
}

function PairQr({value}){
  const payload=wechatQr(value);
  const drawing=useMemo(()=>{
    if(!payload)return null;
    try{
      const qr=qrcode(0,'M');
      qr.addData(payload,'Byte');qr.make();
      const modules=qr.getModuleCount(), path=[];
      for(let row=0;row<modules;row++)for(let column=0;column<modules;column++){
        if(qr.isDark(row,column))path.push(`M${column+4} ${row+4}h1v1h-1z`);
      }
      return {size:modules+8,path:path.join('')};
    }catch{return null;}
  },[payload]);
  if(!drawing)return <p role="status">暂时无法生成二维码，请取消后重新连接。</p>;
  return <svg className="channel-qr" width="232" height="232" viewBox={`0 0 ${drawing.size} ${drawing.size}`}
    role="img" aria-label="微信连接二维码，请用微信扫一扫" shapeRendering="crispEdges">
    <path fill="#fff" d={`M0 0h${drawing.size}v${drawing.size}H0z`}/>
    <path fill="#000" d={drawing.path}/>
  </svg>;
}

function ChannelCard({id,name,stamp,description,entry,children}){
  const status=entry?.status;
  const label=statusLabels[status]||'状态未知';
  return <section className="channel-card" aria-labelledby={'channel-'+id}>
    <div className="channel-card-head">
      <div className={'channel-stamp channel-'+id} aria-hidden="true">{stamp}</div>
      <div><h2 id={'channel-'+id}>{name}</h2><small>{description}</small></div>
      <span className="channel-status" data-state={status??'unknown'} role="status">{label}</span>
    </div>
    {status==='error'&&typeof entry.message==='string'&&entry.message&&<p className="channel-alert" role="alert">{entry.message.slice(0,260)}</p>}
    {status==='connected'&&typeof entry.label==='string'&&entry.label&&<p className="subtle">连接账号：{entry.label.slice(0,100)}</p>}
    {children}
  </section>;
}

export function ChannelsPage({refreshKey}){
  const [connections,setConnections]=useState(null);
  const [failed,setFailed]=useState(false);
  const [checking,setChecking]=useState(false);
  const [busy,setBusy]=useState(null);
  const [error,setError]=useState(null);
  const [token,setToken]=useState('');
  const [disconnect,setDisconnect]=useState(null);
  const [refresh,setRefresh]=useState(0);
  const active=useRef(true), operation=useRef(null);
  useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  useEffect(()=>{
    let live=true,timer;
    async function load(){
      if(operation.current)return;
      try{
        const data=await api('/channels',undefined,{timeoutMs:6000});
        if(!live||operation.current)return;
        setChecking(false);setFailed(false);setConnections(data);
        if(pending(data.telegram?.status)||pending(data.wechat?.status))timer=setTimeout(load,1500);
      }catch{
        if(live&&!operation.current){setChecking(false);setFailed(true);timer=setTimeout(load,5000);}
      }
    }
    void load();
    return()=>{live=false;clearTimeout(timer);};
  },[refreshKey,refresh]);

  async function act(id,action,body={}){
    if(operation.current)return;
    operation.current=id;
    setBusy(id);setChecking(false);setError(null);setFailed(false);
    // Hide a canceled challenge before any network wait and invalidate old polling.
    setRefresh(value=>value+1);
    if(action==='disconnect'){
      setConnections(state=>state?{...state,[id]:null}:state);
      setDisconnect(null);
    }
    try{await api('/channels/'+id+'/'+action,body,{timeoutMs:18000});}
    catch(e){
      if(active.current)setError({id,text:['operation_unconfirmed','connection_lost'].includes(e.code)?
        '未能确认操作结果。请刷新连接状态，再决定是否重试。':'未能完成操作。请检查输入或连接状态后重试。'});
    }finally{
      operation.current=null;
      if(active.current){setBusy(null);setRefresh(value=>value+1);}
    }
  }

  const disabled=Boolean(busy||failed||!connections);
  const entry=id=>busy===id||failed?null:connections?.[id];
  const telegram=entry('telegram'),wechat=entry('wechat');
  const tgCode=telegramCode(telegram?.pairCode);
  const tgLink=telegramStartUrl(telegram?.startUrl,tgCode);
  const actions=(id,service)=>{
    if(!service||(!pending(service.status)&&!['connected','error'].includes(service.status)))return null;
    if(pending(service.status))return <button type="button" disabled={disabled} onClick={()=>void act(id,'disconnect')}>取消连接</button>;
    return disconnect===id?<div className="channel-disconnect">
      <p>断开后这个渠道不再接收或发送新消息。不会删除聊天、会话或工作台交付记录。</p>
      <div className="row"><button type="button" disabled={disabled} onClick={()=>void act(id,'disconnect')}>确认断开</button>
        <button type="button" onClick={()=>setDisconnect(null)}>保持连接</button></div>
    </div>:<button type="button" disabled={disabled} onClick={()=>setDisconnect(id)}>{service.status==='error'?'重置连接':'断开连接'}</button>;
  };
  return <div className="channels-page">
    <header className="page-head"><div><small>MESSAGING</small><h1>消息渠道</h1>
      <p>把常用聊天接到这台 Mac 上的 Darwin。任务仍由本机 Agent 执行，渠道各自保留会话。</p></div>
      <button type="button" disabled={Boolean(busy||checking)} onClick={()=>{setChecking(true);setRefresh(value=>value+1);}}>{checking?'正在刷新…':'刷新渠道状态'}</button>
    </header>
    {!connections&&!failed&&<p role="status">正在读取渠道状态…</p>}
    {failed&&<p className="channel-alert" role="alert">暂时无法读取渠道状态。旧配对信息已隐藏。</p>}
    {error&&<p className="channel-alert" role="alert">{error.id==='telegram'?'Telegram':'微信'}：{error.text}</p>}
    <div className="channel-grid">
      <ChannelCard id="telegram" name="Telegram" stamp="T" description="本人私聊 · Bot" entry={telegram}>
        <p>连接后可在 Telegram 私聊向本机 Agent 发任务。群组消息不会接入。</p>
        {['disconnected','error'].includes(telegram?.status)&&<form onSubmit={e=>{
          e.preventDefault();const secret=token.trim();if(!secret||operation.current)return;
          setToken('');void act('telegram','start',{token:secret});
        }}>
          <label htmlFor="telegram-bot-token">BotFather 颁发的 Bot Token</label>
          <input id="telegram-bot-token" type="password" value={token} onChange={e=>setToken(e.target.value)}
            autoComplete="off" spellCheck={false} maxLength={300} required disabled={disabled}/>
          <p className="subtle">请用 BotFather 新建一个 Darwin 专用 Bot，不要和其他服务共用。Token 不会在连接结果中显示。</p>
          <button type="submit" className="primary" disabled={disabled||!token.trim()}>开始连接</button>
        </form>}
        {telegram?.status==='waiting_for_owner'&&<div className="channel-step">
          <h3>在 Telegram 私聊确认身份</h3>
          {tgCode?<><p>用将来要控制 Darwin 的 Telegram 账号打开 Bot，然后点「开始」或手动发送：</p>
            <p><code>/start {tgCode}</code></p>
            {tgLink&&<a className="button primary" href={tgLink} target="_blank" rel="noopener noreferrer">打开 Telegram Bot</a>}</>:
            <p>连接仍在等待确认。请刷新查看配对指令。</p>}
        </div>}
        {telegram?.status==='connecting'&&<p role="status">正在验证 Bot，请稍等。</p>}
        {busy==='telegram'&&<p role="status">正在处理 Telegram 请求…</p>}
        {actions('telegram',telegram)}
      </ChannelCard>
      <ChannelCard id="wechat" name="个人微信" stamp="微" description="本人私聊 · 扫码连接" entry={wechat}>
        <p>用手机微信扫码并确认登录，再按提示绑定你的私聊。不会自动接入微信群。</p>
        {['disconnected','error'].includes(wechat?.status)&&<button type="button" className="primary" disabled={disabled} onClick={()=>void act('wechat','start')}>生成连接二维码</button>}
        {wechat?.status==='waiting_for_scan'&&<div className="channel-step">
          <h3>用微信扫一扫</h3>
          <PairQr value={wechat.qrContent}/>
          <p className="subtle">只在你的手机上确认。不要分享二维码。</p>
        </div>}
        {wechat?.status==='waiting_for_owner'&&<div className="channel-step">
          <h3>在微信私聊确认</h3>
          {telegramCode(wechat.pairCode)?<p>在刚连接的私聊发送配对码：<code>{wechat.pairCode}</code></p>:<p>正在等待本人确认，请按手机提示操作。</p>}
        </div>}
        {wechat?.status==='connecting'&&<p role="status">正在准备微信连接，请稍等。</p>}
        {busy==='wechat'&&<p role="status">正在处理微信请求…</p>}
        {actions('wechat',wechat)}
      </ChannelCard>
      <ChannelCard id="feishu" name="飞书" stamp="飞" description="现有渠道 · 保留原配置" entry={entry('feishu')}>
        <p>继续使用现有飞书私聊和已绑定的项目群。此处只显示状态，不修改原应用或会话配置。</p>
        <details><summary>手动配置说明</summary><p>在飞书开放平台创建或打开自建机器人，配置消息长连接。按照 Darwin 安装指南在本机配置应用 ID、本人和机器人 Open ID，并在本机环境中保存应用密钥。完成后重启 Darwin。</p></details>
      </ChannelCard>
    </div>
    <aside className="channel-foot"><h2>连接后怎么用</h2>
      <p>新渠道不会沿用飞书的会话。等这里显示「已连接」后，再在私聊发送 <code>/help</code> 查看该渠道可用的命令。</p></aside>
  </div>;
}
