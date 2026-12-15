import { integrationConfig } from '../packages/god-core/integrations.mjs';
import { accessSync, constants, existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { CodexRpc } from './rpc.mjs';
import { resolveAgyBin } from './agents/agy.mjs';
import { alive } from './instance.mjs';
import { Flux } from './flux.mjs';
import { createSourceProviders } from './sources/index.mjs';

export function readHealth(stateDir, { now = Date.now(), pid, isAlive = alive } = {}) {
  try {
    const row = JSON.parse(readFileSync(join(stateDir, '.health.json'), 'utf8'));
    if (!Number.isSafeInteger(row.pid) || !Number.isFinite(row.updatedAt) || now - row.updatedAt > 45000 || row.updatedAt > now + 1000 || (pid && pid !== row.pid) || !isAlive(row.pid)) return { state: 'unknown', reason: '运行快照已过期或进程不匹配' };
    return { ...row, state: 'current' };
  } catch { return { state: 'unknown', reason: '没有有效运行快照' }; }
}
export function writeHealth(config, gateway, feishu, scheduler, now = Date.now()) {
  const rows = gateway.store.runRecords();
  const tgAdapter = [...(gateway.channels?.adapters?.values() ?? [])].find(adapter => adapter.channel === 'telegram');
  const data = { pid: process.pid, updatedAt: now, feishu: feishu.connectionStatus(),
    ...(tgAdapter ? { telegram: tgAdapter.connectionStatus() } : {}),
    agents: Object.fromEntries([...gateway.agents].map(([id, agent]) => [id, { available: agent.available }])),
    runs: { active: gateway.runs.slots.size, queued: gateway.runs.queue.length, unknown: rows.filter(row => row.state === 'unknown').length },
    inputs: { awaitingResume: (gateway.store.inputs?.() ?? []).filter(row => row.phase === 'awaiting_resume').length },
    workitems: { actions: {pending:(gateway.store.externalDrafts?.()??[]).filter(d=>d.state==='draft').length,partiallyFailed:(gateway.store.externalDrafts?.()??[]).filter(d=>d.state==='partially_failed').length,unknown:(gateway.store.externalActions?.()??[]).filter(a=>['sending','unknown'].includes(a.state)).length}, sources:(gateway.store.sourceBindings?.()??[]).map(s=>({id:s.id,unavailable:!!s.scanUnavailable,backpressured:!!s.scanBackpressured,paused:!!s.config.operatorPaused})), awaitingResume:(gateway.store.workItemRecords?.()??[]).filter(r=>r.state==='awaiting_resume').length },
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
    if (name !== 'stateDir' && !existsSync(path)) {
      add(`目录 ${name}`, 'warning', '项目目录不存在，可在工作台移除或重新创建');
      continue;
    }
    try { let directory = path; while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory); accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK); add(`目录 ${name}`, 'ok', '可访问'); }
    catch { add(`目录 ${name}`, 'error', '不可读写，请检查权限'); }
  }
  for (const [name, dependency] of [['Claude', '@anthropic-ai/claude-agent-sdk'], ['pi', '@earendil-works/pi-coding-agent']]) {
    try { if (!existsSync(fileURLToPath(import.meta.resolve(dependency)))) throw new Error('missing entry'); add(`${name} 依赖`, 'ok', '已安装'); } catch { add(`${name} 依赖`, 'error', '未安装'); }
  }
  if (resolveAgyBin(config, env)) add('AGY CLI', 'ok', '可执行程序已找到，未调用模型验证');
  else add('AGY CLI', config.defaultAgent === 'agy' ? 'error' : 'unverified', '未找到 agy 可执行程序；安装或配置 agyBin 后可使用 AGY');
  const rpc = rpcFactory({ ...config, timeoutMs: 3000 });
  try { await rpc.initialize(); add('Codex 协议', 'ok', '共享后端已连接，未调用模型'); }
  catch { add('Codex 协议', 'error', '共享后端连接失败，请检查 socket 与后端进程'); }
  finally { rpc.close(); }
  try {
    if (probeFeishu) await probeFeishu();
    else {
      const { Transport } = await import('./feishu/transport.ts');
      const transport = new Transport(config);
      try { await transport.execute('health', {}, AbortSignal.timeout(15000)); } finally { transport.close(); }
    }
    add('飞书认证', 'ok', '应用凭据有效；未发送消息');
  } catch { add('飞书认证', 'error', '认证或网络检查失败，请检查应用凭据和网络'); }
  add('飞书消息/资源权限', 'unverified', '未通过真实发送、上传或下载验证');
  if (config.channels?.telegram?.enabled) {
    const missing = [!env.TELEGRAM_BOT_TOKEN && 'TELEGRAM_BOT_TOKEN', !config.channels.telegram.ownerChatId && 'ownerChatId'].filter(Boolean);
    add('Telegram', missing.length ? 'warning' : 'unverified', missing.length ? `缺少 ${missing.join('、')}。` : '已配置 Bot 凭据与所有者，未发起网络请求。');
  }
  const hindsight = config.memory?.hindsight;
  if (hindsight?.enabled !== false && (hindsight?.enabled === true || Boolean(hindsight?.apiUrl))) add('Hindsight 记忆', 'unverified', `端点 ${hindsight.apiUrl ?? '本机配置或 http://127.0.0.1:8888'}；未发起网络请求。`);
  add('Claude 认证', 'unverified', env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN ? '已配置凭据，未调用模型验证' : '原生登录是否有效需实际请求确认');
  let piCredential = false;
  try { const data = JSON.parse(readFileSync(join(env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? homedir(), '.pi', 'agent'), 'auth.json'), 'utf8')); piCredential = Boolean(config.piProvider && data[config.piProvider]); } catch {}
  add('pi 认证/模型', 'unverified', `${config.piProvider ?? '默认 provider'}/${config.piModel ?? '默认 model'}；${piCredential ? '存在本地凭据' : '凭据未确认'}，未调用模型验证`);
  const runtime = snapshot(config.stateDir);
  add('飞书长连接', runtime.state === 'current' && runtime.feishu === 'connected' ? 'ok' : 'unverified', runtime.state === 'current' ? runtime.feishu : runtime.reason);
  const integrations=integrationConfig(config,env);
  const flux = integrations.flux.enabled?new Flux({ env:{...env,FLUX_API_BASE:integrations.flux.apiBase},bin:integrations.flux.bin==='flux'?undefined:integrations.flux.bin,skillPath:integrations.flux.skillPath }).inspect():null;
  if(!flux)add('Flux 本机工具','disabled','已禁用；未探测外部依赖。');
  else add('Flux 本机工具', flux.available ? 'ok' : 'warning', flux.available ? 'CLI 和 skill 可访问；平台登录和权限未验证' : `可选 Flux 能力不可用：${flux.missing.join('、')}；安装工具与 skill，或在 .env 配置 FLUX_BIN、FLUX_SKILL_PATH 的绝对路径。普通聊天不受影响。`);
  if(!integrations.loopx.enabled)add('loopx 方法','disabled','已禁用；使用内置方法，未探测外部材料。');
  else add('loopx 方法',existsSync(integrations.loopx.skillRoot)?'unverified':'warning',existsSync(integrations.loopx.skillRoot)?'方法目录可访问；按执行组织核验所需材料。':'所选方法目录缺失。');
  if (runtime.state === 'current' && runtime.runs?.unknown) add('未确认运行', 'warning', `${runtime.runs.unknown} 条结果待核实；私聊 /tasks 查看定时任务，/tasks recover 任务ID 核实并恢复；聊天任务用 /status 或 /dashboard。`);
  if (runtime.state === 'current' && runtime.inputs?.awaitingResume) add('待恢复输入', 'warning', `${runtime.inputs.awaitingResume} 条输入等待本人确认；请打开 /dashboard 的待恢复输入，不会自动执行。`);
  if(runtime.state==='current'&&runtime.workitems?.actions?.unknown)add('平台回写未知','warning',`${runtime.workitems.actions.unknown} 个动作待核实；本人私聊 /dashboard → 工作项 → 查看回写／核实；不会自动重发。`);
  const providers=createSourceProviders();
  for(const source of config.sources??[]) {
    if(source.configError){add(`来源 ${source.id}`,'error','来源配置无效，未启用。');continue;}
    if(!source.enabled)continue;
    if (source.provider === 'local') add(`来源 ${source.id}`, 'unverified', '本地需求不依赖 CLI；未读取数据库。');
    else {
      let detail;
      try {accessSync(source.cliPath,constants.F_OK);accessSync(source.cliPath,constants.X_OK);}
      catch(error){detail=error.code==='ENOENT'?'CLI 程序不存在。':'CLI 缺少执行权限或不可访问。';}
      if(!detail&&!providers[source.provider])detail='此构建的来源业务适配器未就绪；CLI 存在不代表业务响应已验证。';
      add(`来源 ${source.id}`,detail?'warning':'unverified',detail?`${detail}普通聊天不受影响。`:'CLI 可执行；实际认证、类型与权限需来源预检，未发起业务请求。');
    }
    const observed=runtime.state==='current'&&runtime.workitems?.sources?.find(s=>s.id===source.id);
    if(observed?.unavailable)add(`来源运行态 ${source.id}`,'warning','最近来源预检或读取不可用，未推进扫描水位；请在本人面板检查。');
  }
  return { checks, runtime, ok: checks.every(check => check.state !== 'error'), degraded: checks.some(check => check.state === 'warning'), modelProbe: false };
}
export const formatDoctor = report => report.checks.map(check => `${check.name}：${check.state === 'ok' ? '正常' : check.state === 'error' ? '失败' : check.state === 'warning' ? '需处理' : check.state==='disabled'?'已禁用':'未验证'} · ${check.detail}`).join('\n');
