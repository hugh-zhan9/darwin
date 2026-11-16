import { requireValue } from '../god-core/errors.mjs';
import { integrationHash as hash } from '../god-core/integrations.mjs';
export function releaseTarget(t){
 requireValue(t&&['command','flux'].includes(t.provider)&&['targetId','environment','gitRemote'].every(k=>typeof t[k]==='string'&&t[k])&&t.resource&&['authority','namespace','id'].every(k=>typeof t.resource[k]==='string'&&t.resource[k])&&t.providerRef,'release_identity','发布目标身份不完整。',502);
 const keys=t.provider==='command'?['runnerId','targetName']:['host','tenant','job','serviceId','environment'];requireValue(keys.every(k=>typeof t.providerRef[k]==='string'&&t.providerRef[k]),'release_identity','目标原定位信息无效。',502);
 return {provider:t.provider,targetId:t.targetId,environment:t.environment,resource:{authority:t.resource.authority,namespace:t.resource.namespace,id:t.resource.id},gitRemote:t.gitRemote,...(t.endpoint?{endpoint:t.endpoint}:{}),providerRef:Object.fromEntries(keys.map(k=>[k,t.providerRef[k]]))};
}
export const targetDigest=t=>hash(releaseTarget(t));
export const resourceKey=t=>t.provider?JSON.stringify(['flux',t.resource.authority,t.resource.namespace,t.environment,t.resource.id]):JSON.stringify(['flux',t.host,t.tenant,t.environment,t.serviceId]);
export function fluxTarget(t,id=t.job){return releaseTarget({provider:'flux',targetId:id,environment:t.environment,resource:{authority:t.host,namespace:t.tenant,id:t.serviceId},gitRemote:t.gitRemote,endpoint:t.endpoint,providerRef:{host:t.host,tenant:t.tenant,job:t.job,serviceId:t.serviceId,environment:t.environment}});}
