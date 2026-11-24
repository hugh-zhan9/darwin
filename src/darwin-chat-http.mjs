// Native Darwin provider transport. No provider tools, sessions, redirects, or ambient SDK profiles.
import {createHash} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {Readable} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {PRIVATE_INLINE_AUTH} from './darwin-native-config.mjs';
import {DARWIN_AGENT_INSTRUCTIONS} from './darwin-agent-instructions.mjs';

const DIRECT='darwin-direct/v1';
const transient=new Set(['ECONNRESET','ECONNREFUSED','EPIPE','ETIMEDOUT','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET']);
const BODY_LIMIT=128*1024, INPUT_LIMIT=128*1024, OUTPUT_LIMIT=9000;
const PROVIDER=/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const MODEL=/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,159}$/;
const KEY=/^[\x21-\x7e]{1,8192}$/;
const ENV=/^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const EFFORT=/^[a-z][a-z0-9_-]{0,23}$/;
const own=(x,k)=>Object.hasOwn(x,k);
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const meanings={
  config_error:'Darwin 模型配置无效或未授权凭据环境变量。',
  provider_auth:'模型服务拒绝身份验证或权限。',
  provider_rate_limit:'模型服务限制了请求频率。',
  provider_status:'模型服务没有返回成功状态。',
  provider_error:'模型服务连接失败。',
  model_format:'模型回复格式不是 Darwin 动作。',
  model_incomplete:'模型未返回完整动作。',
  model_timeout:'模型等待超时。',
  cancelled:'模型请求已取消。',
  rapport_changed:'会话授权已变化，没有发送模型请求。',
};
const error=code=>Object.assign(new Error(meanings[code]),{code});
function reject(code){throw error(code);}
function endpoint(raw,allowLocal) {
  if(typeof raw!=='string'||raw.length>2048||/[\s\\?#\u0000-\u001f\u007f]/.test(raw))reject('config_error');
  let url;
  try{url=new URL(raw);}catch{reject('config_error');}
  const literalLocal=/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/|$)/.test(raw);
  if(!url.hostname||url.username||url.password||
     !(raw.startsWith('https://')&&url.protocol==='https:'||literalLocal&&url.protocol==='http:'&&allowLocal===true))
    reject('config_error');
  url.pathname=url.pathname.replace(/\/+$/,'');
  if(!url.pathname.endsWith('/chat/completions'))url.pathname=url.pathname.replace(/\/$/,'')+'/chat/completions';
  return url;
}
function catalog(providers){
  if(!object(providers)||Object.keys(providers).length<1||Object.keys(providers).length>32)reject('config_error');
  const models=[];
  for(const [id,p] of Object.entries(providers)){
    if(!PROVIDER.test(id)||!object(p)||!Array.isArray(p.models)||!p.models.length||p.models.length>64)reject('config_error');
    const seen=new Set();
    for(const item of p.models){
      if(!object(item)||typeof item.id!=='string'||!MODEL.test(item.id)||seen.has(item.id))reject('config_error');
      seen.add(item.id);
      const levels=item.efforts??item.effort??[];
      if(!Array.isArray(levels)||levels.length>16||new Set(levels).size!==levels.length||levels.some(x=>typeof x!=='string'||!EFFORT.test(x)))
        reject('config_error');
      models.push({provider:id,id:item.id,levels:[...levels]});
    }
  }
  return models;
}
function resolveModel(config){
  if(!object(config))reject('config_error');
  const providers=config.modelProviders, models=catalog(providers), selected=config.selectedModel??config.defaultModel;
  if(!object(selected)||typeof selected.provider!=='string'||typeof selected.id!=='string')reject('config_error');
  const chosen=models.find(x=>x.provider===selected.provider&&x.id===selected.id);
  if(!chosen)reject('config_error');
  const provider=providers[chosen.provider], target=endpoint(provider.baseUrl,provider.allowLocal);
  const remote=target.protocol==='https:';
  const inline=own(provider,'apiKey'), envRef=own(provider,'apiKeyEnv');
  if(inline&&(envRef||config[PRIVATE_INLINE_AUTH]!==true||typeof provider.apiKey!=='string'||!KEY.test(provider.apiKey)||
    target.href.includes(provider.apiKey)||selectionContains(chosen,provider.apiKey))||
    !inline&&(remote||envRef)&&(typeof provider.apiKeyEnv!=='string'||!ENV.test(provider.apiKeyEnv)))
    reject('config_error');
  const selection=Object.freeze({provider:chosen.provider,id:chosen.id});
  const binding=createHash('sha256').update(JSON.stringify([DIRECT,target.href,selection.provider,selection.id])).digest('hex');
  return {provider,target,selection,binding,models,levels:chosen.levels};
}
export function describeDarwinModel(config){
  const {target,selection,binding}=resolveModel(config);
  return {selection,destination:target.href,binding};
}

// Core Node request deliberately avoids ambient proxy agents and never follows redirects.
// Use fetch-like injection only at the transport boundary for deterministic tests.
function nativeRequest(url,{method,headers,body,signal}){
  return new Promise((resolve,reject)=>{
    const parsed=new URL(url);
    const send=parsed.protocol==='https:'?httpsRequest:httpRequest;
    const req=send(parsed,{method,headers,agent:false,signal},res=>{
      try {
        const accepted=new Headers();
        for(const field of ['content-length','content-type','content-encoding','retry-after']){
          if(typeof res.headers[field]==='string')accepted.set(field,res.headers[field]);
        }
        resolve({status:res.statusCode,headers:accepted,
          body:Readable.toWeb(res,{strategy:{highWaterMark:32*1024,size:chunk=>chunk.byteLength}})});
      } catch(e) {res.destroy();reject(e);}
    });
    req.once('error',reject);
    req.end(body);
  });
}
function whenActive(promise,signal){
  const value=Promise.resolve(promise);
  if(signal.aborted){value.catch(()=>{});return Promise.reject(error('cancelled'));}
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(error('cancelled'));
    signal.addEventListener('abort',stop,{once:true});
    value.then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
  });
}
function discard(body){
  try{Promise.resolve(body?.cancel()).catch(()=>{});}catch{/* not a valid body */}
}
async function readBounded(res,signal){
  const length=res.headers?.get?.('content-length');
  const encoding=res.headers?.get?.('content-encoding');
  if((length&&(!/^\d+$/.test(length)||Number(length)>BODY_LIMIT))||(encoding&&encoding.toLowerCase()!=='identity')||
     !res.body||typeof res.body.getReader!=='function') {
    discard(res.body);reject('model_format');
  }
  const stream=res.body.getReader();
  const chunks=[];let size=0,complete=false;
  try{
    for(;;){
      const {done,value}=await whenActive(stream.read(),signal);
      if(done){complete=true;break;}
      if(!(value instanceof Uint8Array)||!value.byteLength||chunks.length>=16_384)reject('model_format');
      size+=value.byteLength;
      if(size>BODY_LIMIT)reject('model_format');
      chunks.push(Buffer.from(value));
    }
  } finally {
    if(!complete)try{Promise.resolve(stream.cancel()).catch(()=>{});}catch{/* do not mask original failure */}
    try{stream.releaseLock();}catch{/* abort may leave a pending read */}
  }
  let body;
  try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)));}
  catch{reject('model_format');}
  if(!object(body)||!Array.isArray(body.choices)||body.choices.length!==1||!object(body.choices[0]))reject('model_format');
  const choice=body.choices[0], message=choice.message;
  if(choice.finish_reason!=='stop')reject('model_incomplete');
  if(!object(message)||message.role!=='assistant'||typeof message.content!=='string'||
     !message.content.trim()||message.content.length>OUTPUT_LIMIT||message.function_call!=null||
     (message.tool_calls!=null&&(!Array.isArray(message.tool_calls)||message.tool_calls.length)))
    reject('model_format');
  try{if(!object(JSON.parse(message.content)))reject('model_format');}
  catch{reject('model_format');}
  return message.content;
}
const selectionContains=(model,key)=>model.provider.includes(key)||model.id.includes(key);
function containsKey(value,key) {
  if(!key)return false;
  const work=[value];
  while(work.length){
    const item=work.pop();
    if(typeof item==='string'){if(item.includes(key))return true;}
    else if(item&&typeof item==='object'){
      for(const [name,child] of Object.entries(item)){
        if(name.includes(key))return true;
        work.push(child);
      }
    }
  }
  return false;
}
function retryAfter(value){
  if(typeof value!=='string'||value.length>64)return null;
  if(/^\d{1,5}$/.test(value))return Number(value)*1000;
  if(!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value))return null;
  const date=Date.parse(value);
  return Number.isFinite(date)&&new Date(date).toUTCString()===value?Math.max(0,date-Date.now()):null;
}

export function createDarwinTransport(config,{fetchImpl=nativeRequest,timeoutMs=60_000,env=process.env}={}){
  const {provider,target,selection,binding,models,levels}=resolveModel(config);
  if(typeof fetchImpl!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>60_000)reject('config_error');
  const key=provider.apiKey??(provider.apiKeyEnv!==undefined&&object(env)&&own(env,provider.apiKeyEnv)?env[provider.apiKeyEnv]:undefined);
  if(provider.apiKeyEnv!==undefined&&(typeof key!=='string'||!KEY.test(key)))reject('config_error');
  const headers={'content-type':'application/json','accept':'application/json','accept-encoding':'identity',...(key?{authorization:'Bearer '+key}:{})};
  const shutdown=new AbortController();
  let effort;
  return {
    selection,binding,
    models:()=>models.map(({provider,id})=>({provider,id})),
    resetEffort(){effort=undefined;},
    async effort(level){
      const accepted=level===undefined||levels.includes(level);
      if(level!==undefined&&accepted)effort=level;
      return {levels:[...levels],current:effort??'provider-default',accepted};
    },
    async decide(input,signal=new AbortController().signal,beforeDispatch,{onRetry,deadlineMs,maxRetries=0,budgetMs=timeoutMs}={}){
      if(signal.aborted||shutdown.signal.aborted)reject('cancelled');
      let content;
      try{content=JSON.stringify(input);}catch{reject('model_format');}
      if(typeof content!=='string'||Buffer.byteLength(content)>INPUT_LIMIT)reject('model_format');
      const requestedEffort=effort;
      const body=JSON.stringify({model:selection.id,stream:false,n:1,
        messages:[{role:'system',content:DARWIN_AGENT_INSTRUCTIONS},{role:'user',content}],
        ...(requestedEffort!==undefined?{reasoning_effort:requestedEffort}:{})});
      const parent=AbortSignal.any([signal,shutdown.signal]);
      if(!Number.isSafeInteger(maxRetries)||maxRetries<0||maxRetries>10||!Number.isSafeInteger(budgetMs)||
         budgetMs<1||budgetMs>120_000||deadlineMs!==undefined&&!Number.isSafeInteger(deadlineMs))reject('config_error');
      const budget=deadlineMs===undefined?budgetMs:Math.min(budgetMs,deadlineMs-Date.now());
      if(budget<1)reject('model_timeout');
      const deadline=performance.now()+budget;
      const backoff=Math.min(250,Math.max(1,Math.floor(budget/20)));
      const retryFloor=budgetMs>=10_000?8_000:Math.max(2,Math.floor(budget/10));
      const attemptWeights=maxRetries>2?[0.375,1/3]:maxRetries===2?[0.40,0.34]:maxRetries===1?[0.55]:[];
      let previousFailure;
      for(let attempt=0;attempt<=maxRetries;attempt++){
        if(parent.aborted)reject('cancelled');
        const remaining=Math.floor(deadline-performance.now());
        if(remaining<1)reject(previousFailure??'model_timeout');
        const timer=new AbortController(), combined=AbortSignal.any([parent,timer.signal]);
        const weight=attemptWeights[attempt];
        const candidate=weight===undefined?Math.max(retryFloor,Math.ceil(remaining/2)):Math.ceil(budget*weight);
        const roomForRetry=attempt<maxRetries&&remaining-candidate>=retryFloor+backoff;
        const slice=budget>=10&&roomForRetry?candidate:remaining;
        const attemptDeadline=performance.now()+slice;
        const timeout=setTimeout(()=>timer.abort(),slice);
        let failure,retryDelay=null,dispatching=false;
        try {
          try{beforeDispatch?.();}catch(e){reject(e?.code==='rapport_changed'?'rapport_changed':'provider_error');}
          if(parent.aborted)reject('cancelled');
          if(combined.aborted||performance.now()>=attemptDeadline)reject('model_timeout');
          dispatching=true;
          let dispatch;
          try{dispatch=fetchImpl(target.href,{method:'POST',headers:{...headers},body,signal:combined,redirect:'error'});}
          finally{
            if(attempt>0)try{onRetry?.({attempt,maxRetries});}catch{/* presentation only */}
          }
          const res=await whenActive(dispatch,combined);
          if(!res||!Number.isSafeInteger(res.status))reject('provider_error');
          if(res.status!==200){
            discard(res.body);
            if(res.status===401||res.status===403)reject('provider_auth');
            if(res.status===429){
              const delay=retryAfter(res.headers?.get?.('retry-after'));
              if(delay!==null&&delay<=5000)retryDelay=Math.max(backoff,delay);
              reject('provider_rate_limit');
            }
            if(res.status>=502&&res.status<=504)retryDelay=backoff;
            reject('provider_status');
          }
          const output=await readBounded(res,combined);
          if(containsKey(JSON.parse(output),key))reject('model_format');
          return output;
        }catch(e){
          if(parent.aborted)reject('cancelled');
          if(timer.signal.aborted){failure='model_timeout';if(dispatching)retryDelay=backoff;}
          else {
            // Never retain raw exception text, status body, headers or cause in diagnostics.
            failure=e instanceof Error&&own(meanings,e.code)?e.code:'provider_error';
            if(dispatching&&failure==='provider_error'&&transient.has(e?.code??e?.cause?.code))retryDelay=backoff;
          }
        }finally{clearTimeout(timeout);}
        previousFailure=failure;
        if(attempt>=maxRetries||retryDelay===null||deadline-performance.now()-retryDelay<retryFloor)reject(failure);
        try{await wait(retryDelay,undefined,{signal:parent});}catch{reject('cancelled');}
      }
      reject(previousFailure??'provider_error');
    },
    async close(){shutdown.abort();},
  };
}

export function createDarwinHttpTransport({provider,model,fetchImpl,timeoutMs,env}={}){
  if(!object(provider)||typeof provider.id!=='string')reject('config_error');
  return createDarwinTransport({modelProviders:{[provider.id]:provider},defaultModel:{provider:provider.id,id:model}},
    {fetchImpl,timeoutMs,env});
}
