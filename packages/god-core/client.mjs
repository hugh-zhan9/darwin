import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireValue } from './errors.mjs';
export async function workbenchURL(stateDir,{deliveryId}={}){
  let descriptor;try{descriptor=JSON.parse(readFileSync(join(stateDir,'workbench.json'),'utf8'));}catch{throw new Error('本机工作台未就绪，请启动已更新的 God 应用。');}
  const url=new URL(descriptor.origin);
  requireValue(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port&&url.pathname==='/'&&!url.username&&!url.password&&!url.search&&!url.hash&&typeof descriptor.bootstrap==='string'&&descriptor.bootstrap.length>=32&&Number.isSafeInteger(descriptor.pid),'invalid_local_endpoint','本机入口描述无效。');
  try{process.kill(descriptor.pid,0);}catch{throw new Error('原 God 进程已结束，请重新启动应用。');}
  const response=await fetch(url.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+descriptor.bootstrap},signal:AbortSignal.timeout(5000)});
  requireValue(response.ok,'pair_failed','本机配对失败，请重新打开 God。');const result=await response.json(),paired=new URL(result.url);
  requireValue(paired.origin===url.origin&&paired.pathname==='/'&&/^#ticket=[\w-]{40,}$/.test(paired.hash),'invalid_local_endpoint','配对回执目标无效。');
  if(deliveryId){requireValue(/^[a-f0-9-]{36}$/i.test(deliveryId),'invalid_delivery','交付编号无效。');paired.searchParams.set('delivery',deliveryId);}
  return paired.href;
}
