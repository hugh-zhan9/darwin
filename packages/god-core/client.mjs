import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireValue } from './errors.mjs';
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
export async function workbenchURL(stateDir,{deliveryId}={}){
  let descriptor;try{descriptor=JSON.parse(readFileSync(join(stateDir,'workbench.json'),'utf8'));}catch{throw new Error('本机工作台未就绪，请启动已更新的 Darwin 应用。');}
  const url=new URL(descriptor.origin);
  requireValue(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port&&url.pathname==='/'&&!url.username&&!url.password&&!url.search&&!url.hash&&typeof descriptor.bootstrap==='string'&&descriptor.bootstrap.length>=32&&Number.isSafeInteger(descriptor.pid),'invalid_local_endpoint','本机入口描述无效。');
  try{process.kill(descriptor.pid,0);}catch{throw new Error('原 Darwin 进程已结束，请重新启动应用。');}
  const response=await fetch(url.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+descriptor.bootstrap},signal:AbortSignal.timeout(5000)});
  requireValue(response.ok,'pair_failed','本机配对失败，请重新打开 Darwin。');const result=await response.json(),paired=new URL(result.url);
  requireValue(paired.origin===url.origin&&paired.pathname==='/'&&/^#ticket=[\w-]{40,}$/.test(paired.hash),'invalid_local_endpoint','配对回执目标无效。');
  if(deliveryId!==undefined){requireValue(uuid(deliveryId),'invalid_delivery','交付编号无效。');paired.searchParams.set('delivery',deliveryId);}
  return paired.href;
}

export async function executionControl(stateDir, {operation, deliveryId, attemptId, checkpointId}) {
  requireValue(['checkpoint','complete'].includes(operation) && uuid(deliveryId) && uuid(attemptId) && (operation === 'complete' ? uuid(checkpointId) : checkpointId === undefined), 'invalid_execution', '执行回执参数无效。', 400);
  const url = new URL(await workbenchURL(stateDir));
  const pair = await fetch(url.origin+'/api/pair', {method:'POST', redirect:'error', headers:{Origin:url.origin,'Content-Type':'application/json'}, body:JSON.stringify({ticket:url.hash.slice('#ticket='.length)}), signal:AbortSignal.timeout(5000)});
  requireValue(pair.ok, 'pair_failed', '本机执行配对失败。');
  const {csrf} = await pair.json(), cookie = pair.headers.get('set-cookie')?.split(';')[0];
  requireValue(typeof csrf === 'string' && /^[\w-]{40,}$/.test(csrf) && /^god_workbench=[\w-]{40,}$/.test(cookie??''), 'pair_failed', '本机执行配对回执无效。');
  let response, result;
  try { response = await fetch(`${url.origin}/api/deliveries/${deliveryId}/execution/${operation}`, {method:'POST', redirect:'error', headers:{Origin:url.origin,Cookie:cookie,'X-God-Csrf':csrf,'Content-Type':'application/json'}, body:JSON.stringify({attemptId,...(checkpointId?{checkpointId}:{})}), signal:AbortSignal.timeout(120000)}); result = await response.json(); }
  catch { throw new Error('执行回执请求结果未确认，请核实原操作；未自动重发。'); }
  requireValue(response.ok, result.error?.code??'execution_failed', result.error?.message??'执行回执未通过核对。', response.status);
  return result;
}

export async function recoverRun(stateDir, { runId, reason, sessionId, turnId }) {
  requireValue(uuid(runId) && typeof reason === 'string' && reason.trim() && reason.trim().length <= 500, 'invalid_request', '请提供有效的运行 ID 和 1–500 字核实说明。', 400);
  const url = new URL(await workbenchURL(stateDir));
  const pair = await fetch(url.origin + '/api/pair', { method: 'POST', redirect: 'error', headers: { Origin: url.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: url.hash.slice('#ticket='.length) }), signal: AbortSignal.timeout(5000) });
  requireValue(pair.ok, 'pair_failed', '本机恢复配对失败。');
  const { csrf } = await pair.json(), cookie = pair.headers.get('set-cookie')?.split(';')[0];
  requireValue(typeof csrf === 'string' && /^[\w-]{40,}$/.test(csrf) && /^god_workbench=[\w-]{40,}$/.test(cookie ?? ''), 'pair_failed', '本机恢复配对回执无效。');
  let response, result;
  try {
    response = await fetch(`${url.origin}/api/runs/${runId}/recover`, {
      method: 'POST', redirect: 'error',
      headers: { Origin: url.origin, Cookie: cookie, 'X-God-Csrf': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim(), ...(sessionId ? { sessionId } : {}), ...(turnId ? { turnId } : {}) }),
      signal: AbortSignal.timeout(30000),
    });
    result = await response.json();
  } catch {
    throw new Error('本机恢复请求结果未确认，请先核实原运行状态。');
  }
  requireValue(response.ok, result.error?.code ?? 'recovery_failed', result.error?.message ?? '本机恢复未通过核对。', response.status);
  return result;
}
