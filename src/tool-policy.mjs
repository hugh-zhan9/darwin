import { integrationHash } from '../packages/god-core/integrations.mjs';
import { Flux } from './flux.mjs';
import { requireValue } from '../packages/god-core/errors.mjs';
export function policyFor(workflow,{project,cwd,access='read',workflowId}={}) {
 const owner=workflowId?workflow.readable(workflowId):null;
 const projectId=owner?.project??project??Object.keys(workflow.config.projects).find(id=>workflow.config.projects[id]===cwd)??null;
 const selection=owner?(owner.integrationSnapshot?{integrationSnapshot:owner.integrationSnapshot}:{}):workflow.effectiveIntegrations(projectId?workflow.project(projectId):{});
 const flux=selection.integrationSnapshot?.flux??null;
 const value={schema:'darwin-tool-policy/v1',project:projectId,access,fluxEnabled:access==='read'&&(flux?.enabled??true),flux};
 return {...value,digest:integrationHash(value)};
}
// Historical accepted chat rows have no new reader requirement or policy. This
// authorizes their original legacy route, not a reconstruction of old parameters.
export function legacyToolPolicy(run) {
 if(!run||run.source!=='chat'||run.access!=='read'||Object.hasOwn(run,'toolPolicy')||run.integrationDigest!==undefined||!(run.minReader===undefined||run.minReader===0||run.minReader===1)||typeof run.sessionId!=='string'||!run.sessionId||typeof run.turnId!=='string'||!run.turnId||run.executionEnded||!['starting','running','waiting'].includes(run.state))return null;
 return {origin:'legacy',project:run.project??null,access:'read',fluxEnabled:true,flux:null};
}
export function assertPolicyRun(run,sessionId,turnId,cwd,mode) {
 const historical=legacyToolPolicy(run),p=run?.toolPolicy??historical;
 requireValue(run&&!run.executionEnded&&['starting','running','waiting'].includes(run.state)&&run.sessionId===sessionId&&run.turnId===turnId&&run.cwd===cwd&&mode==='read'&&p?.access==='read'&&p.fluxEnabled&&p.project===(run.project??null)&&(historical||p.digest===integrationHash(Object.fromEntries(Object.entries(p).filter(([k])=>k!=='digest')))),'integration_disabled','本轮未授权此工具调用。');
 return p;
}
// Own separate configured clients; cancellation/close fan out without changing shared defaults.
export function policyFlux(defaultFlux) {
 const clients=new Map();
 return {forPolicy(p){if(!p?.flux)return defaultFlux;const key=integrationHash(p.flux);if(!clients.has(key))clients.set(key,new Flux({env:{...defaultFlux.env,FLUX_API_BASE:p.flux.apiBase},bin:p.flux.bin==='flux'?undefined:p.flux.bin,skillPath:p.flux.skillPath}));return clients.get(key);},
 cancel(...a){defaultFlux.cancel(...a);for(const c of clients.values())c.cancel(...a);},cancelRequest(...a){defaultFlux.cancelRequest(...a);for(const c of clients.values())c.cancelRequest(...a);},
 cancelAll(){defaultFlux.cancelAll();for(const c of clients.values())c.cancelAll();},
 close(){defaultFlux.close();for(const c of clients.values())c.close();}};
}
