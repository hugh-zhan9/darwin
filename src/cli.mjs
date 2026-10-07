#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { acquireInstance } from './instance.mjs';
import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';
import { CodexRpc } from './rpc.mjs';
import { Store } from './store.mjs';
import { Gateway } from './gateway.mjs';
import { CodexAgent } from './agents/codex.mjs';
import { ClaudeAgent } from './agents/claude.ts';
import { PiAgent } from './agents/pi.mjs';
import { Scheduler } from './scheduler.mjs';

const usage = `飞书 ↔ 本地 Codex / Claude / pi 网关
用法：node src/cli.mjs <start|check> [--config config.json]
  start       启动 agent 适配器和飞书长连接
  check       校验配置与 Codex 协议连接，不连接飞书、不调用模型
  --help      显示帮助
  --version   显示版本
密钥：FEISHU_APP_SECRET；配置见 config.example.json。
首次先运行：codex app-server daemon start
终端连接：codex --remote unix://
继续指定会话：codex resume --remote unix:// <会话ID>
退出网关不会关闭共享 Codex 后端。`;

let rpc, store, feishu, gateway, scheduler, instance;
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (gateway) gateway.stopped = true;
  feishu?.close();
  await scheduler?.close();
  await gateway?.close();
  rpc?.close();
  await gateway?.idle();
  store?.close();
  instance?.release();
  process.exitCode = code;
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  if (args.length === 1 && args[0] === '--version') { console.log('0.1.0'); return; }
  const command = args.shift();
  if (!['start', 'check'].includes(command)) throw new Error(usage);
  let path = 'config.json';
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--config' || !args[1]) throw new Error(usage);
    path = args[1];
  }
  const config = loadConfig(resolve(path), process.env, command === 'start');
  if (command === 'start') instance = acquireInstance(config.stateDir);
  rpc = new CodexRpc(config);
  rpc.on('disconnect', error => {
    if (!shuttingDown) {
      console.error(error.message);
      console.error('Codex 已不可用；Claude 保持服务，恢复 Codex 连接需重启网关。');
    }
  });
  const codex = new CodexAgent({ rpc, config });
  await codex.initialize({ strict: command === 'check' });
  if (command === 'check') {
    console.log('配置和 Codex 共享后端连接正常；未连接飞书，未执行模型任务。');
    await shutdown();
    return;
  }
  const { Feishu } = await import('./feishu.mjs');
  feishu = new Feishu(config);
  store = new Store(config.stateDir, config);
  scheduler = new Scheduler({ config, rpc, store, messenger: feishu, tasksDir: config.tasksDir });
  gateway = new Gateway({ config, agents: [codex, new ClaudeAgent({ config, store }), new PiAgent({ config, store })], store, messenger: feishu, scheduler });
  feishu.on('disconnect', error => {
    if (!shuttingDown) { console.error(error.message); void shutdown(1); }
  });
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  let release;
  gateway.ready = new Promise(resolve => { release = resolve; });
  try {
    await feishu.start(data => gateway.receive(data), data => gateway.receiveCard(data));
    await gateway.restore();
  } finally { release(); }
  if (shuttingDown) return;
  gateway.startReadTopicIdleTimer();
  await scheduler.load();
  if (scheduler.tasks.size) {
    scheduler.start();
    console.error(`定时任务已启动：${[...scheduler.tasks.values()].map(task => `${task.id}（${task.schedule}）`).join('、')}。`);
  }
  instance.ready();
  console.error('网关与飞书长连接已启动；连接结果请在飞书发送 /help 验证。终端需连接同一后端。');
}

export async function runGateway(args = process.argv.slice(2)) {
  try { await main([...args]); }
  catch (error) { console.error(error.message); await shutdown(1); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await runGateway();
