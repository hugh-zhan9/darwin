#!/usr/bin/env node
import { assertStateReadable } from '../packages/god-core/runtime-compat.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { dirname } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { acquireInstance } from './instance.mjs';
import { resolve, basename } from 'node:path';
import { loadConfig } from './config.mjs';
import { CodexRpc } from './rpc.mjs';
import { Store } from './store.mjs';
import { Gateway } from './gateway.mjs';
import { CodexAgent } from './agents/codex.mjs';
import { Scheduler } from './scheduler.mjs';
import { Runs } from './runs.mjs';
import { doctor, formatDoctor, writeHealth } from './health.mjs';
import { Channels } from './channels/index.mjs';
import { ChannelConnections } from './channels/connections.mjs';
import { createSourceProviders } from './sources/index.mjs';
import { logEvent } from './diagnostics.mjs';

const usage = `飞书 ↔ 本地 Codex / Claude / pi / AGY 网关
用法：node src/cli.mjs <start|check|doctor|rearview|crystal|postmortem-check> [--config config.json] [--json]
  start             启动 agent 适配器和飞书长连接
  check             校验配置与 Codex 协议连接，不连接飞书、不调用模型
  doctor            检查依赖、目录、后端及飞书认证，支持 --json，不调用模型
  rearview          查看或冻结脱敏执行轨迹（show|last|stats|filter|diff|freeze）
  crystal           查看或人工确认技能结晶草稿（list|contours|nuclei|drafts|show|confirm|dismiss）
  postmortem-check  按 docs/postmortem 静态检查 Git diff（支持 --staged/--json/--strict）
  --help            显示帮助
  --version         显示版本
密钥：FEISHU_APP_SECRET；配置见 config.example.json。
首次先运行：codex app-server daemon start
终端连接：codex --remote unix://
继续指定会话：codex resume --remote unix:// <会话ID>
退出网关不会关闭共享 Codex 后端。`;

let rpc, store, feishu, telegram, gateway, scheduler, instance, healthTimer, workbench, channelConnections;
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(healthTimer);
  rpc?.stopReconnecting?.();
  try {
    if (gateway) gateway.stopped = true;
    gateway?.runs.close();
    gateway?.workitems.close();
    telegram?.close();
    for (const adapter of gateway?.channels?.adapters?.values() ?? []) {
      if (adapter.channel !== 'feishu' && adapter !== telegram && typeof adapter.close === 'function') await adapter.close();
    }
    await Promise.all([workbench?.close(), channelConnections?.close()]);
    feishu?.close();
    await scheduler?.close();
    await gateway?.close();
    rpc?.close();
    await gateway?.idle();
  } finally {
    try { store?.close(); } finally { instance?.release(); }
  }
  process.exitCode = code;
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  if (args.length === 1 && args[0] === '--version') { console.log('0.1.0'); return; }
  const command = args.shift();
  if (['rearview', 'crystal', 'postmortem-check'].includes(command)) {
    try {
      const { runEvolutionCli } = await import('./evolution-cli.mjs');
      const exitCode = await runEvolutionCli(command, args, {
        defaultConfigPath: resolve('config.json'),
        cwd: process.cwd(),
      });
      if (exitCode) process.exitCode = exitCode;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
    return;
  }
  if (!['start', 'check', 'doctor'].includes(command)) throw new Error(usage);
  const json = command === 'doctor' && args.includes('--json');
  if (json) args.splice(args.indexOf('--json'), 1);
  let path = 'config.json';
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--config' || !args[1]) throw new Error(usage);
    path = args[1];
  }
  const config = loadConfig(resolve(path), process.env, command !== 'check');
  if (command === 'doctor') {
    const report = await doctor(config);
    console.log(json ? JSON.stringify(report) : formatDoctor(report));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  assertStateReadable(config.stateDir);
  if (command === 'start') instance = acquireInstance(config.stateDir);
  rpc = new CodexRpc(config);
  rpc.on('disconnect', error => {
    if (!shuttingDown) {
      logEvent(console.error, 'gateway.codex_disconnected', {}, error, [config.appSecret]);
      if (command === 'start') console.error('Codex 连接中断，网关将自动重连，其他后端继续服务。');
    }
  });
  const codex = new CodexAgent({ rpc, config });
  await codex.initialize({ strict: command === 'check' });
  if (command === 'check') {
    const badSources = (config.sources ?? []).filter(s => s.configError);
    if (badSources.length) {
      for (const source of badSources) console.error(`来源 ${source.id}：${source.configError}`);
      await shutdown(1);
      return;
    }
    console.log('配置和 Codex 共享后端连接正常；未连接飞书，未执行模型任务。');
    await shutdown();
    return;
  }
  if (codex.available) {
    try { const account = await rpc.request('account/read', { refreshToken: false }); logEvent(console.error, 'codex.auth_state', { backend: 'codex', authMode: account.account?.type ?? 'none' }); }
    catch (error) { logEvent(console.error, 'codex.auth_state_failed', {}, error, [config.appSecret]); }
  }
  const [{ Feishu }, { ClaudeAgent }, { PiAgent }, { AgyAgent }] = await Promise.all([import('./feishu.mjs'), import('./agents/claude.ts'), import('./agents/pi.mjs'), import('./agents/agy.mjs')]);
  feishu = new Feishu(config);
  store = new Store(config.stateDir, config);
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
  if (config.channels?.telegram?.enabled && telegramToken) {
    const { TelegramChannel } = await import('./channels/telegram.mjs');
    telegram = new TelegramChannel({ config: config.channels.telegram, token: telegramToken });
  }
  const channels = new Channels([feishu, ...(telegram ? [telegram] : [])],store.identity);
  const runs = new Runs({ store, config, messenger: channels });
  runs.recover();
  scheduler = new Scheduler({ config, rpc, store, messenger: channels, tasksDir: config.tasksDir, runs });
  gateway = new Gateway({ config, agents: [codex, new ClaudeAgent({ config, store }), new PiAgent({ config, store }), new AgyAgent({ config, store })], store, messenger: channels, channels, scheduler, runs, sourceProviders: createSourceProviders({ store, ownFact:(source,fact)=>gateway.workitems.ownFact(source,fact) }) });
  channelConnections = new ChannelConnections({ config, channels, onMessage: message => gateway.receive(message), log: console.error });
  gateway.channelConnections = channelConnections;
  feishu.on('disconnect', error => {
    if (!shuttingDown) { logEvent(console.error, 'gateway.feishu_disconnected', {}, error, [config.appSecret]); void shutdown(1); }
  });
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  let release;
  gateway.ready = new Promise(resolve => { release = resolve; });
  try {
    await feishu.start(data => gateway.receive(data), data => gateway.receiveCard(data));
    if (telegram) {
      try { await telegram.start(data => gateway.receive(data), data => gateway.receiveCard(data)); }
      catch (error) { logEvent(console.error, 'gateway.telegram_start_failed', {}, error, [telegramToken]); }
    }
    await gateway.restore();
  } finally { release(); }
  if (shuttingDown) return;
  rpc.startReconnecting();
  channelConnections.start();
  if(config.workbench?.enabled!==false){
    const bundled=typeof GOD_BUNDLED!=='undefined'&&GOD_BUNDLED;
    const assets=resolve(dirname(fileURLToPath(import.meta.url)),bundled?'../ui':'../dist/workbench');
    workbench=new WorkbenchServer({gateway,assets,port:config.workbench?.port??0});await workbench.start();gateway.workbenchOrigin=workbench.origin;
  }
  gateway.startReadTopicIdleTimer();
  await scheduler.load();
  scheduler.start();
  if (scheduler.tasks.size) {
    console.error(`定时任务已启动：${[...scheduler.tasks.values()].map(task => `${task.id}（${task.schedule}）`).join('、')}。`);
  }
  const refreshHealth = () => { try { runs.prune(); writeHealth(config, gateway, feishu, scheduler); } catch (error) { logEvent(console.error, 'gateway.health_failed', {}, error, [config.appSecret]); } };
  refreshHealth(); healthTimer = setInterval(refreshHealth, 15000); healthTimer.unref();
  instance.ready();
  logEvent(console.error, 'gateway.started');
}

export async function runGateway(args = process.argv.slice(2)) {
  try { await main([...args]); }
  catch (error) { logEvent(console.error, 'gateway.start_failed', {}, error, [process.env.FEISHU_APP_SECRET, process.env.TELEGRAM_BOT_TOKEN]); await shutdown(1); }
}

if (process.argv[1] && basename(fileURLToPath(import.meta.url)) === 'cli.mjs' && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await runGateway();
