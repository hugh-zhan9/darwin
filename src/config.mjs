import {continuityPolicy} from '../packages/god-core/continuity.mjs';
import { integrationConfig, loadedIntegrations } from '../packages/god-core/integrations.mjs';
import { workbenchCwdAllowed } from '../packages/god-core/workspaces.mjs';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { evolutionSettings, evolutionCwdAllowed } from './evolution-policy.mjs';

export function expandPath(value) {
  return value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : value;
}

function configObject(value, path, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} 必须是对象。`);
  for (const key of Object.keys(value)) {
    if (['token', 'secret', 'apiToken'].includes(key)) throw new Error(`${path}.${key} 请放入 .env，不要写入 JSON 配置。`);
    if (!allowed.includes(key)) throw new Error(`${path} 含未知配置字段 ${key}。`);
  }
}

function httpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && URL.canParse(value);
}

export function loadConfig(path, env = process.env, requireSecret = true) {
  const text = readFileSync(path, 'utf8');
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error('Darwin 本机配置不是有效的 JSON。'); }
  // The gateway does not own native model authentication and must not carry it to other backends.
  const { modelProviders: _nativeProviders, ...gateway } = raw;
  const config = { ...gateway, appSecret: env.FEISHU_APP_SECRET };
  if (Object.hasOwn(raw,'sessionContinuity')) continuityPolicy(raw.sessionContinuity);
  config.configPath = realpathSync(path);
  config.allowedGroupIds ??= []; // Legacy migration scope; new groups are authorized by /bind.
  for (const key of ['appId', 'ownerOpenId', 'botOpenId']) {
    if (typeof config[key] !== 'string' || !config[key].trim() || config[key].includes('replace')) {
      throw new Error(`配置 ${key} 尚未填写。`);
    }
  }
  if (requireSecret && !config.appSecret) throw new Error('请通过 FEISHU_APP_SECRET 环境变量提供应用密钥。');
  if (!Array.isArray(config.allowedGroupIds) || config.allowedGroupIds.some(id => typeof id !== 'string' || !id.startsWith('oc_') || id.includes('replace'))) {
    throw new Error('allowedGroupIds 必须是允许的群 ID 数组；只用私聊时填 []。');
  }
  if (config.channels !== undefined) {
    configObject(config.channels, 'channels', ['telegram', 'qq', 'wechat']);
    for (const [id, settings] of Object.entries(config.channels)) {
      const path = `channels.${id}`;
      configObject(settings, path, id === 'telegram' ? ['enabled', 'accountId', 'ownerChatId', 'allowedGroupIds', 'apiBase'] : ['enabled']);
      if (settings.enabled !== undefined && typeof settings.enabled !== 'boolean') throw new Error(`${path}.enabled 必须是布尔值。`);
      if (id !== 'telegram') continue;
      const { accountId, ownerChatId, allowedGroupIds, apiBase } = settings;
      const chatId = value => (typeof value === 'string' && value.trim()) || Number.isSafeInteger(value);
      if ((accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) ||
          (ownerChatId !== undefined && !chatId(ownerChatId)) ||
          (allowedGroupIds !== undefined && (!Array.isArray(allowedGroupIds) || !allowedGroupIds.every(chatId))) ||
          (apiBase !== undefined && !httpUrl(apiBase))) throw new Error(`${path} 配置无效。`);
    }
  }
  if (config.memory !== undefined) {
    configObject(config.memory, 'memory', ['hindsight']);
    if (config.memory.hindsight !== undefined) {
      const settings = config.memory.hindsight;
      configObject(settings, 'memory.hindsight', ['enabled', 'apiUrl', 'bankId', 'autoRecall', 'autoRetain', 'timeoutMs']);
      const { apiUrl, bankId, timeoutMs } = settings;
      if (['enabled', 'autoRecall', 'autoRetain'].some(key => settings[key] !== undefined && typeof settings[key] !== 'boolean') ||
          (apiUrl !== undefined && !httpUrl(apiUrl)) ||
          (bankId !== undefined && (typeof bankId !== 'string' || !bankId.trim())) ||
          (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60000))) throw new Error('memory.hindsight 配置无效。');
    }
  }
  if (!config.projects || typeof config.projects !== 'object' || Array.isArray(config.projects) || !Object.keys(config.projects).length) {
    throw new Error('至少配置一个 projects 项目目录。');
  }
  config.projects = Object.fromEntries(Object.entries(config.projects).map(([name, path]) => {
    if (!/^[\w-]+$/.test(name) || typeof path !== 'string' || !isAbsolute(expandPath(path))) throw new Error('项目名只能包含字母、数字、下划线、横线，目录须为绝对路径。');
    const expanded = resolve(expandPath(path));
    let cwd;
    try { cwd = realpathSync(expanded); }
    catch (error) {
      if (error?.code === 'ENOENT') return [name, expanded];
      throw error;
    }
    if (!statSync(cwd).isDirectory()) throw new Error(`项目 ${name} 不是目录。`);
    return [name, cwd];
  }));
  for (const [key, fallback] of Object.entries({ socketPath: '~/.codex/app-server-control/app-server-control.sock', stateDir: '~/.local/state/darwin' })) {
    config[key] = expandPath(config[key] ?? fallback);
    if (!isAbsolute(config[key])) throw new Error(`${key} 必须是绝对路径。`);
  }
  if (config.tasksDir !== undefined && (typeof config.tasksDir !== 'string' || !config.tasksDir.trim() || config.tasksDir.includes('replace'))) throw new Error('tasksDir 必须是非空目录路径。');
  config.tasksDir = config.tasksDir === undefined ? join(dirname(path), 'tasks') : resolve(dirname(path), expandPath(config.tasksDir));
  if (!isAbsolute(config.tasksDir)) throw new Error('tasksDir 必须是绝对路径。');
  if (config.claudeBin !== undefined) {
    if (typeof config.claudeBin !== 'string' || !isAbsolute(expandPath(config.claudeBin))) throw new Error('claudeBin 必须是 Claude 可执行程序的绝对路径。');
    config.claudeBin = realpathSync(expandPath(config.claudeBin));
    if (!statSync(config.claudeBin).isFile()) throw new Error('claudeBin 必须是可执行文件。');
  }
  if (config.agyBin !== undefined) {
    if (typeof config.agyBin !== 'string' || !isAbsolute(expandPath(config.agyBin))) throw new Error('agyBin 必须是 AGY 可执行程序的绝对路径。');
    config.agyBin = realpathSync(expandPath(config.agyBin));
    if (!statSync(config.agyBin).isFile()) throw new Error('agyBin 必须是可执行文件。');
  }
  for (const key of ['piProvider', 'piModel', 'agyModel']) {
    if (config[key] !== undefined && (typeof config[key] !== 'string' || !config[key].trim())) throw new Error(`${key} 必须是非空字符串。`);
  }
  if (config.defaultAgent !== undefined && !['codex', 'claude', 'pi', 'agy'].includes(config.defaultAgent)) {
    throw new Error('defaultAgent 必须为 codex、claude、pi 或 agy。');
  }
  if (config.room2Backends !== undefined) {
    if (!Array.isArray(config.room2Backends) || !config.room2Backends.length ||
        config.room2Backends.some(b => !['codex', 'claude', 'agy'].includes(b))) {
      throw new Error('room2Backends 必须是由 codex、claude、agy 组成的非空数组。');
    }
    config.room2Backends = [...new Set(config.room2Backends)];
  }
  if (config.defaultMode !== undefined && !['auto-edit', 'full-auto', 'plan'].includes(config.defaultMode)) {
    throw new Error('defaultMode 必须为 auto-edit、full-auto 或 plan。');
  }
  for (const [key, fallback] of Object.entries({ retentionDays: 7, cacheMaxBytes: 1073741824, maxConcurrentRuns: 2, maxQueuedRuns: 20 })) {
    config[key] ??= fallback;
    if (!Number.isSafeInteger(config[key]) || config[key] < (key === 'maxQueuedRuns' ? 0 : 1)) throw new Error(`${key} 必须是有效整数。`);
  }
  config.maxConcurrentPerAgent ??= config.maxConcurrentRuns;
  if(!Number.isSafeInteger(config.maxConcurrentPerAgent)||config.maxConcurrentPerAgent<1)throw new Error('maxConcurrentPerAgent 必须是有效整数。');
  config.taskMissedPolicy ??= 'skip';
  if (!['skip', 'once'].includes(config.taskMissedPolicy)) throw new Error('taskMissedPolicy 必须为 skip 或 once。');
  config.sources ??= [];
  if (!Array.isArray(config.sources)) throw new Error('sources 必须是数组。');
  const ids=new Set();
  config.sources=config.sources.map(source=>{
    if (!source?.id || ids.has(source.id)) throw new Error('来源 ID 必须唯一且非空。');
    ids.add(source.id);
    try { return sourceConfig(source,config.projects); }
    catch (error) { return {id:source.id,enabled:false,configError:error.message}; }
  });
  if(config.workbench!==undefined){const value=config.workbench;if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['enabled','port','skillRoot','reviewSkillPath'].includes(k))||(value.enabled!==undefined&&typeof value.enabled!=='boolean')||(value.port!==undefined&&(!Number.isInteger(value.port)||value.port<0||value.port>65535))||(value.reviewSkillPath!==undefined&&(typeof value.reviewSkillPath!=='string'||!isAbsolute(value.reviewSkillPath)))||(value.skillRoot!==undefined&&(typeof value.skillRoot!=='string'||!isAbsolute(value.skillRoot))))throw new Error('workbench 配置无效。');}
  Object.defineProperty(config,loadedIntegrations,{value:integrationConfig(config,env)});
  evolutionSettings(config);
  return config;
}

export function isAllowedCwd(config, cwd) {
  try { return Object.values(config.projects).includes(realpathSync(cwd)) || evolutionCwdAllowed(config, cwd) || workbenchCwdAllowed(config, realpathSync(cwd)); } catch { return false; }
}

export function sourceConfig(source, projects) {
  const keys=['id','provider','enabled','manualOnly','operatorPaused','host','account','profile','cliPath','container','types','project','agent','mode','initialSync','trustedActors','filters','pollIntervalSeconds','maxPages','maxItems'];
  if (!source || typeof source!=='object' || Array.isArray(source) || Object.keys(source).some(key=>!keys.includes(key))) throw new Error('来源含未知配置字段。');
  for (const key of ['id','host','account','profile','cliPath','container','project']) if (typeof source[key]!=='string' || !source[key].trim()) throw new Error(`来源缺少 ${key}。`);
  if (!/^[\w-]+$/.test(source.id) || !['github','meegle','local'].includes(source.provider) || typeof source.enabled!=='boolean' || (source.manualOnly!==undefined&&typeof source.manualOnly!=='boolean') || (source.operatorPaused!==undefined && typeof source.operatorPaused!=='boolean')) throw new Error('来源身份或启用策略无效。');
  if (!isAbsolute(source.cliPath) || !projects[source.project] || !['codex','claude','pi','agy'].includes(source.agent) || !['write','inspect'].includes(source.mode) || (source.mode==='inspect' && ['pi','agy'].includes(source.agent))) throw new Error('来源项目、程序路径或 Agent 权限无效。');
  if (source.provider==='github' && (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(source.host) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.container) || source.container.split('/').some(v=>v==='.'||v==='..') || source.types?.some(v=>!['issue','pr'].includes(v)) || source.trustedActors?.includes('github:unattributed'))) throw new Error('GitHub host、repo、类型或信任主体无效。');
  if (source.provider==='meegle' && source.trustedActors?.includes('meegle:unattributed')) throw new Error('Meegle 信任主体无效。');
  if (!['baseline','enqueue'].includes(source.initialSync)) throw new Error('来源必须明确 initialSync。');
  for (const key of ['trustedActors','types']) if (!Array.isArray(source[key]) || !source[key].length || source[key].some(v=>typeof v!=='string' || !v.trim())) throw new Error(`来源 ${key} 必须明确。`);
  if (source.provider==='local' && (source.cliPath!=='/local' || source.host!=='local' || source.account!=='owner' || source.types.length!==1 || source.types[0]!=='requirement')) throw new Error('本地来源身份、路径或需求类型无效。');
  if (!source.filters || Array.isArray(source.filters) || Object.keys(source.filters).some(k=>!['states','labels','assignees'].includes(k)) || !Array.isArray(source.filters.states) || !source.filters.states.length || Object.values(source.filters).some(v=>!Array.isArray(v) || v.some(x=>typeof x!=='string' || !x))) throw new Error('来源 filters 无效。');
  for (const key of ['pollIntervalSeconds','maxPages','maxItems']) if (!Number.isSafeInteger(source[key]) || source[key]<1 || source[key]>100000) throw new Error(`来源 ${key} 必须为有界正整数。`);
  return {...source,operatorPaused:source.operatorPaused??false};
}

// A renamed project may retain its old path as a symlink for native sessions.
export function sameProjectDirectory(left,right){
  if(typeof left!=='string'||typeof right!=='string'||!left||!right)return false;
  if(left===right)return true;
  try{return realpathSync(left)===realpathSync(right);}catch{return false;}
}
