let csrf=null;
const cache=new Map();
export class ApiError extends Error { constructor(code,message){super(message);this.code=code;} }
export function peekCache(path){return cache.get(path)?.data;}
export function peekCacheMeta(path){return cache.get(path);}
export function invalidateCache(prefix=''){
 if(!prefix){cache.clear();return;}
 for(const key of cache.keys())if(key.startsWith(prefix))cache.delete(key);
}
export async function connect(){
  const params=new URLSearchParams(location.hash.slice(1)),ticket=params.get('ticket');
  if(ticket){history.replaceState(null,'',location.pathname+location.search);const r=await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})});const data=await r.json();if(!r.ok)throw new ApiError(data.error.code,data.error.message);csrf=data.csrf;}
  const response=await fetch('/api/session');const value=await response.json();if(!response.ok)throw new ApiError(value.error.code,value.error.message);csrf=value.csrf;return value;
}
export async function api(path,body,{timeoutMs=0}={}){
 const requestedAt=Date.now();
 const controller=timeoutMs?new AbortController():null;let expired=false;
 const timer=timeoutMs?setTimeout(()=>{expired=true;controller.abort();},timeoutMs):null;
 const unknown=()=>new ApiError('operation_unconfirmed','等待提交结果超时，服务端可能仍在处理。请先刷新查询原任务，勿重复提交；关闭窗口不代表取消操作。');
 try{
  let response;try{response=await fetch('/api'+path,{...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-God-Csrf':csrf},body:JSON.stringify(body)}),...(controller?{signal:controller.signal}:{})});}catch{if(expired)throw unknown();throw new ApiError('connection_lost','本机连接中断。原操作可能已经受理；请重新打开工作台核实，不要重复提交。');}
  let result;try{result=await response.json();}catch{if(expired)throw unknown();throw new ApiError('invalid_response','本机返回结果未确认，请刷新查询原记录。');}
  if(!response.ok)throw new ApiError(result.error?.code??'operation_failed',result.error?.message??'操作未完成');
  if(body===undefined){
   const existing=cache.get(path);
   if(!existing||requestedAt>=existing.requestedAt)cache.set(path,{data:result,requestedAt,fetchedAt:Date.now()});
  }else{const prefix=String(path).split('?')[0].match(/^\/[^/]+/)?.[0];if(prefix)invalidateCache(prefix);}
  return result;
 }finally{if(timer)clearTimeout(timer);}
}
export async function apiWithMeta(path,body,options){
 const requestedAt=Date.now();
 const data=await api(path,body,options);
 return {data,requestedAt};
}
export const requestKey=()=>crypto.randomUUID();
