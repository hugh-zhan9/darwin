import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export function expandPath(value) {
  return value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : value;
}

export function loadConfig(path, env = process.env, requireSecret = true) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const config = { ...raw, appSecret: env.FEISHU_APP_SECRET };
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
  if (!config.projects || typeof config.projects !== 'object' || Array.isArray(config.projects) || !Object.keys(config.projects).length) {
    throw new Error('至少配置一个 projects 项目目录。');
  }
  config.projects = Object.fromEntries(Object.entries(config.projects).map(([name, path]) => {
    if (!/^[\w-]+$/.test(name) || typeof path !== 'string' || !isAbsolute(expandPath(path))) throw new Error('项目名只能包含字母、数字、下划线、横线，目录须为绝对路径。');
    const cwd = realpathSync(expandPath(path));
    if (!statSync(cwd).isDirectory()) throw new Error(`项目 ${name} 不是目录。`);
    return [name, cwd];
  }));
  for (const [key, fallback] of Object.entries({ socketPath: '~/.codex/app-server-control/app-server-control.sock', stateDir: '~/.local/state/feishu-codex-gateway' })) {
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
  for (const key of ['piProvider', 'piModel']) {
    if (config[key] !== undefined && (typeof config[key] !== 'string' || !config[key].trim())) throw new Error(`${key} 必须是非空字符串。`);
  }
  for (const [key, fallback] of Object.entries({ retentionDays: 7, cacheMaxBytes: 1073741824, maxConcurrentRuns: 2, maxConcurrentPerAgent: 1, maxQueuedRuns: 20 })) {
    config[key] ??= fallback;
    if (!Number.isSafeInteger(config[key]) || config[key] < (key === 'maxQueuedRuns' ? 0 : 1)) throw new Error(`${key} 必须是有效整数。`);
  }
  config.taskMissedPolicy ??= 'skip';
  if (!['skip', 'once'].includes(config.taskMissedPolicy)) throw new Error('taskMissedPolicy 必须为 skip 或 once。');
  return config;
}

export function isAllowedCwd(config, cwd) {
  try { return Object.values(config.projects).includes(realpathSync(cwd)); } catch { return false; }
}
