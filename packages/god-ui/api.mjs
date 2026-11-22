import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';

// A refresh invalidates a snapshot, not the identity of its read. Publish the
// in-flight result, then read once more if changes arrived while it was pending.
export function useRefreshRead(owner, target, epoch, read, receive, fail) {
  const trigger = useRef(null);
  const run = useEffectEvent(async isCurrent => {
    try { const value = await read(); if (isCurrent()) receive(value); }
    catch (error) { if (isCurrent()) fail(error); }
  });
  useLayoutEffect(() => {
    if (owner == null || target == null) return;
    let current = true, running = false, queued = false;
    const isCurrent = () => current;
    trigger.current = async () => {
      if (running) { queued = true; return; }
      running = true;
      do { queued = false; await run(isCurrent); } while (current && queued);
      running = false;
    };
    // Retire the old target at commit, before any late completion can paint it.
    return () => { current = false; trigger.current = null; };
  }, [owner, target]);
  useEffect(() => { void trigger.current?.(); }, [owner, target, epoch]);
}

let csrf=null;
export class ApiError extends Error { constructor(code,message){super(message);this.code=code;} }
export async function connect(){
  const params=new URLSearchParams(location.hash.slice(1)),ticket=params.get('ticket');
  if(ticket){history.replaceState(null,'',location.pathname+location.search);const r=await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})});const data=await r.json();if(!r.ok)throw new ApiError(data.error.code,data.error.message);csrf=data.csrf;}
  const response=await fetch('/api/session');const value=await response.json();if(!response.ok)throw new ApiError(value.error.code,value.error.message);csrf=value.csrf;return value;
}
export async function api(path,body,{timeoutMs=0}={}){
 const controller=timeoutMs?new AbortController():null;let expired=false;
 const timer=timeoutMs?setTimeout(()=>{expired=true;controller.abort();},timeoutMs):null;
 const unknown=()=>new ApiError('operation_unconfirmed','等待提交结果超时，服务端可能仍在处理。请先刷新查询原任务，勿重复提交；关闭窗口不代表取消操作。');
 try{
  let response;try{response=await fetch('/api'+path,{...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-God-Csrf':csrf},body:JSON.stringify(body)}),...(controller?{signal:controller.signal}:{})});}catch{if(expired)throw unknown();throw new ApiError('connection_lost','本机连接中断。原操作可能已经受理；请重新打开工作台核实，不要重复提交。');}
  let result;try{result=await response.json();}catch{if(expired)throw unknown();throw new ApiError('invalid_response','本机返回结果未确认，请刷新查询原记录。');}
  if(!response.ok)throw new ApiError(result.error?.code??'operation_failed',result.error?.message??'操作未完成');return result;
 }finally{if(timer)clearTimeout(timer);}
}
export const requestKey=()=>crypto.randomUUID();
