import { accessSync, constants, existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { CodexRpc } from './rpc.mjs';
import { alive } from './instance.mjs';
import { Flux } from './flux.mjs';

export function readHealth(stateDir, { now = Date.now(), pid, isAlive = alive } = {}) {
  try {
    const row = JSON.parse(readFileSync(join(stateDir, '.health.json'), 'utf8'));
    if (!Number.isSafeInteger(row.pid) || !Number.isFinite(row.updatedAt) || now - row.updatedAt > 45000 || row.updatedAt > now + 1000 || (pid && pid !== row.pid) || !isAlive(row.pid)) return { state: 'unknown', reason: '运行快照已过期或进程不匹配' };
    return { ...row, state: 'current' };
  } catch { return { state: 'unknown', reason: '没有有效运行快照' }; }
}
export function writeHealth(config, gateway, feishu, scheduler, now = Date.now()) {
  const rows = gateway.store.runRecords();
  const data = { pid: process.pid, updatedAt: now, feishu: feishu.connectionStatus(),
    agents: Object.fromEntries([...gateway.agents].map(([id, agent]) => [id, { available: agent.available }])),
    runs: { active: gateway.runs.slots.size, queued: gateway.runs.queue.length, unknown: rows.filter(row => row.state === 'unknown').length },
    tasks: { loaded: scheduler.tasks.size, running: scheduler.running.size } };
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const temporary = join(config.stateDir, `.health-${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, join(config.stateDir, '.health.json'));
  return data;
}
export async function doctor(config, { rpcFactory = config => new CodexRpc(config), probeFeishu, env = process.env, snapshot = readHealth } = {}) {
  const checks = [];
  const add = (name, state, detail) => checks.push({ name, state, detail });
  add('配置', 'ok', '身份及项目配置已通过校验');
  for (const [name, path] of Object.entries({ ...config.projects, stateDir: config.stateDir })) {
    try { let directory = path; while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory); accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK); add(`目录 ${name}`, 'ok', '可访问'); }
    catch { add(`目录 ${name}`, 'error', '不可读写，请检查权限'); }
  }
  for (const [name, dependency] of [['Claude', '@anthropic-ai/claude-agent-sdk'], ['pi', '@earendil-works/pi-coding-agent']]) {
    try { if (!existsSync(fileURLToPath(import.meta.resolve(dependency)))) throw new Error('missing entry'); add(`${name} 依赖`, 'ok', '已安装'); } catch { add(`${name} 依赖`, 'error', '未安装'); }
  }
  const rpc = rpcFactory({ ...config, timeoutMs: 3000 });
  try { await rpc.initialize(); add('Codex 协议', 'ok', '共享后端已连接，未调用模型'); }
  catch { add('Codex 协议', 'error', '共享后端连接失败，请检查 socket 与后端进程'); }
  finally { rpc.close(); }
  try {
    if (probeFeishu) await probeFeishu();
    else {
      const { Transport } = await import('./feishu/transport.ts');
      const transport = new Transport(config);
      try { await transport.execute('health', {}, AbortSignal.timeout(5000)); } finally { transport.close(); }
    }
    add('飞书认证', 'ok', '应用凭据有效；未发送消息');
  } catch { add('飞书认证', 'error', '认证或网络检查失败，请检查应用凭据和网络'); }
  add('飞书消息/资源权限', 'unverified', '未通过真实发送、上传或下载验证');
  add('Claude 认证', 'unverified', env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN ? '已配置凭据，未调用模型验证' : '原生登录是否有效需实际请求确认');
  let piCredential = false;
  try { const data = JSON.parse(readFileSync(join(env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? homedir(), '.pi', 'agent'), 'auth.json'), 'utf8')); piCredential = Boolean(config.piProvider && data[config.piProvider]); } catch {}
  add('pi 认证/模型', 'unverified', `${config.piProvider ?? '默认 provider'}/${config.piModel ?? '默认 model'}；${piCredential ? '存在本地凭据' : '凭据未确认'}，未调用模型验证`);
  const runtime = snapshot(config.stateDir);
  add('飞书长连接', runtime.state === 'current' && runtime.feishu === 'connected' ? 'ok' : 'unverified', runtime.state === 'current' ? runtime.feishu : runtime.reason);
  const flux = new Flux({ env }).inspect();
  add('Flux 本机工具', flux.available ? 'ok' : 'warning', flux.available ? 'CLI 和 skill 可访问；平台登录和权限未验证' : `可选 Flux 能力不可用：${flux.missing.join('、')}；安装工具与 skill，或在 .env 配置 FLUX_BIN、FLUX_SKILL_PATH 的绝对路径。普通聊天不受影响。`);
  if (runtime.state === 'current' && runtime.runs?.unknown) add('未确认运行', 'warning', `${runtime.runs.unknown} 条结果待核实；私聊 /tasks 查看定时任务，/tasks recover 任务ID 核实并恢复；聊天任务用 /status 或 /dashboard。`);
  return { checks, runtime, ok: checks.every(check => check.state !== 'error'), degraded: checks.some(check => check.state === 'warning'), modelProbe: false };
}
export const formatDoctor = report => report.checks.map(check => `${check.name}：${check.state === 'ok' ? '正常' : check.state === 'error' ? '失败' : check.state === 'warning' ? '需处理' : '未验证'} · ${check.detail}`).join('\n');
