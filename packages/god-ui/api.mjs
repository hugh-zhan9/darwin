let csrf=null;
export class ApiError extends Error { constructor(code,message){super(message);this.code=code;} }
export async function connect(){
  const params=new URLSearchParams(location.hash.slice(1)),ticket=params.get('ticket');
  if(ticket){history.replaceState(null,'',location.pathname+location.search);const r=await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})});const data=await r.json();if(!r.ok)throw new ApiError(data.error.code,data.error.message);csrf=data.csrf;}
  const response=await fetch('/api/session');const value=await response.json();if(!response.ok)throw new ApiError(value.error.code,value.error.message);csrf=value.csrf;return value;
}
export async function api(path,body){
  let response;try{response=await fetch('/api'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-God-Csrf':csrf},body:JSON.stringify(body)});}catch{throw new ApiError('connection_lost','本机连接中断。原操作可能已经受理；请重新打开工作台核实，不要重复提交。');}
  let result;try{result=await response.json();}catch{throw new ApiError('invalid_response','本机返回结果未确认，请刷新查询原记录。');}
  if(!response.ok)throw new ApiError(result.error?.code??'operation_failed',result.error?.message??'操作未完成');return result;
}
export const requestKey=()=>crypto.randomUUID();
