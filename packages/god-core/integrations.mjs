import { existsSync, realpathSync } from 'node:fs';
import { repository } from './workspaces.mjs';
import { isAbsolute, resolve, relative } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { requireValue } from './errors.mjs';
export const loadedIntegrations = Symbol('loadedIntegrations');
const schema = 'darwin-integrations/v1';
export const integrationHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const has = (o,k) => Object.hasOwn(o,k);
function object(v, keys, code='invalid_integrations') { requireValue(v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).every(k=>keys.includes(k)),code,'集成配置含未知字段或无效对象。',400); }
function text(v,max=32768) { return typeof v==='string' && !v.includes('\0') && Buffer.byteLength(v)<=max; }
function path(v) { return text(v,4096) && isAbsolute(v); }
function url(v) { if(typeof v!=='string')return false;try { const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash; } catch { return false; } }
function plugin(v,keys) { object(v,keys);for(const [k,x] of Object.entries(v)) requireValue(k==='enabled'?typeof x==='boolean':k==='rules'?text(x):k==='apiBase'?url(x):path(x),'invalid_integrations',`集成字段 ${k} 无效。`,400); }
export function validateIntegrations(value,{project=false}={}) {
  object(value,project?['flux','loopx']:['schema','flux','loopx']);
  if(!project)requireValue(value.schema===schema,'invalid_integrations','集成 schema 无效。',400);
  if(has(value,'flux'))plugin(value.flux,project?['enabled']:['enabled','bin','skillPath','apiBase']);
  if(has(value,'loopx'))plugin(value.loopx,project?['enabled','rules']:['enabled','rules','skillRoot','reviewSkillPath']);
  return structuredClone(value);
}
export function validateRunners(value=[]) {
  requireValue(Array.isArray(value)&&value.length<=32,'invalid_runner','发布入口列表无效。',400);const ids=new Set();
  return value.map(v=>{object(v,['id','command','timeoutMs','supportsApproval'],'invalid_runner');requireValue(typeof v.id==='string'&&/^[\w-]{1,80}$/.test(v.id)&&!ids.has(v.id)&&Array.isArray(v.command)&&v.command.length>=1&&v.command.length<=64&&v.command.every(x=>text(x,16384)&&x.length<=4096&&x.length>0)&&path(v.command[0])&&(v.timeoutMs===undefined||Number.isSafeInteger(v.timeoutMs)&&v.timeoutMs>=1000&&v.timeoutMs<=1800000)&&(v.supportsApproval===undefined||typeof v.supportsApproval==='boolean'),'invalid_runner','发布入口参数无效。',400);if(/^(?:node|nodejs|python(?:[0-9.]+)?|ruby|bash|sh|zsh|perl)$/.test(v.command[0].split('/').at(-1)))requireValue(v.command.length>=2&&path(v.command[1]),'invalid_runner','解释器脚本须为固定绝对路径。',400);ids.add(v.id);return {...v,command:[...v.command],timeoutMs:v.timeoutMs??600000,supportsApproval:v.supportsApproval??false};});
}
export function validateProjectIntegrations(input,old,config,id) {
  const result={};for(const key of ['integrations','deliveryRules','releaseTargets'])if(has(input,key))result[key]=structuredClone(input[key]);else if(has(old,key))result[key]=structuredClone(old[key]);
  if(has(result,'integrations'))validateIntegrations(result.integrations,{project:true});
  if(has(result,'deliveryRules'))requireValue(text(result.deliveryRules),'invalid_integrations','补充规则超过 32 KiB 或格式无效。',400);
  if(has(result,'releaseTargets')){
    const targets=result.releaseTargets,ids=new Set(),resources=new Set(),runners=validateRunners(config.releaseRunners);
    requireValue(Array.isArray(targets)&&targets.length<=40,'invalid_runner','发布目标列表无效。',400);
    for(const t of targets){object(t,['id','repoPath','runnerId','targetName','environment','resource','gitRemote','endpoint','rollback'],'invalid_runner');object(t.resource,['authority','namespace','id'],'invalid_runner');
      const rel=typeof t.repoPath==='string'?relative(config.projects[id],resolve(config.projects[id],t.repoPath)):'..';
      requireValue(['id','repoPath','runnerId','targetName','environment','gitRemote','endpoint','rollback'].every(k=>text(t[k],4096)&&t[k].length>0)&&!isAbsolute(t.repoPath)&&rel!=='..'&&!rel.startsWith('../')&&Object.values(t.resource).length===3&&Object.values(t.resource).every(x=>text(x,4096)&&x.length>0)&&runners.some(r=>r.id===t.runnerId)&&!ids.has(t.id),'invalid_runner','发布目标身份、仓库路径或入口无效。',400);
      let root;try{root=repository(config,id,resolve(config.projects[id],t.repoPath));}catch{requireValue(false,'invalid_runner','发布仓库须为项目内存在的 Git 根目录。',400);}
      t.repoPath=relative(realpathSync(config.projects[id]),root)||'.';
      const key=JSON.stringify([root,t.resource.authority,t.resource.namespace,t.resource.id,t.environment]);requireValue(!resources.has(key),'invalid_runner','发布目标重复。',400);ids.add(t.id);resources.add(key);
    }
  }return result;
}
// New snapshots validate the selected values, including legacy configuration
// sources. This is syntax-only; disabled integrations never probe dependencies.
function validateResolved(value){
 const {bin,...flux}=value.flux;
 plugin(flux,['enabled','skillPath','apiBase']);
 requireValue(value.fluxBinFromPath&&bin==='flux'||path(bin),'invalid_integrations','集成字段 bin 无效。',400);
 const {reviewSkillCandidates,...loopx}=value.loopx;
 plugin(loopx,['enabled','skillRoot','reviewSkillPath','rules']);
 requireValue(Array.isArray(reviewSkillCandidates)&&reviewSkillCandidates.every(path),'invalid_integrations','审查材料路径无效。',400);
}
function freeze(v){if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
export function integrationConfig(config,env=process.env) {
  if(config[loadedIntegrations])return config[loadedIntegrations];
  const explicit=has(config,'integrations');const v=explicit?validateIntegrations(config.integrations):null;
  const home=env.HOME??homedir();
  const skillRoot=v?.loopx?.skillRoot??config.workbench?.skillRoot??resolve(home,'.agents/skills');
  const explicitReview=v?.loopx?.reviewSkillPath??config.workbench?.reviewSkillPath;
  const reviewSkillCandidates=explicitReview?[explicitReview]:[resolve(skillRoot,'code-review/SKILL.md'),resolve(home,'.codex/skills/code-review/SKILL.md')];
  const resolved={explicit,fluxBinFromPath:v?.flux?.bin===undefined&&env.FLUX_BIN===undefined,flux:{enabled:explicit?(v.flux?.enabled??false):true,bin:v?.flux?.bin??env.FLUX_BIN??'flux',skillPath:v?.flux?.skillPath??env.FLUX_SKILL_PATH??resolve(home,'.agents/skills/flux/SKILL.md'),apiBase:v?.flux?.apiBase??env.FLUX_API_BASE??'https://console.nexita.net/deploy-api/'},loopx:{enabled:explicit?(v.loopx?.enabled??false):true,skillRoot,reviewSkillPath:reviewSkillCandidates[0],reviewSkillCandidates,rules:v?.loopx?.rules??''},releaseRunners:validateRunners(config.releaseRunners)};
  if(explicit)validateResolved(resolved);
  return freeze(resolved);
}
export function resolveIntegrations(global,project) {
  const p=project.integrations??{};validateIntegrations(p,{project:true});
  if(!global.explicit&&!has(project,'integrations')&&!has(project,'deliveryRules')&&!has(project,'releaseTargets'))return {origin:'legacy',integrationDigest:integrationHash({origin:'legacy',global})};
  validateResolved(global);
  const snapshot={schema,origin:'explicit-v1',flux:{...global.flux,...p.flux},loopx:{...global.loopx,...p.loopx},deliveryRules:project.deliveryRules??''};
  if(snapshot.loopx.enabled)snapshot.loopx.reviewSkillPath=snapshot.loopx.reviewSkillCandidates.find(existsSync)??snapshot.loopx.reviewSkillCandidates[0];
  const releaseBinding={providerId:snapshot.flux.enabled?'flux':'command',targets:snapshot.flux.enabled?[]:structuredClone(project.releaseTargets??[]),runners:snapshot.flux.enabled?[]:structuredClone(global.releaseRunners)};
  return {origin:'explicit-v1',integrationSnapshot:snapshot,integrationDigest:integrationHash(snapshot),releaseBinding};
}
// P-001 persists the contract before later slices implement its consumers.
export function assertIntegrationConsumer(row,capability) { requireValue(capability==='methods'||!row.integrationSnapshot,'integration_dependency_missing','此版本尚未接通新集成执行路径；未调用旧集成。',503); }
