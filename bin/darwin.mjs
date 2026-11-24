#!/usr/bin/env node
import { workbenchURL, executionControl } from '../packages/god-core/client.mjs';
import { dirname, resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';

const codeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = typeof GOD_BUNDLED !== 'undefined' && GOD_BUNDLED;
const root = bundled ? resolve(process.env.GOD_DATA_DIR ?? join(homedir(), 'Library/Application Support/darwin')) : codeRoot;
const executable = bundled ? resolve(codeRoot, '../../MacOS/darwin') : undefined;
// The native terminal agent must not load gateway dependencies just to start.
async function gatewayService(){
  const { Service } = await import('../src/service.mjs');
  return new Service({root,codeRoot,executable});
}
const help = `Darwin（达尔文）— 飞书 Agent 网关（命令：darwin / .darwin）
用法：darwin [命令] [选项]
  darwin        在交互式终端打开 Agent；--plain 使用纯文本模式（不启动网关）
                --dangerously-skip-permissions 在 Git 目录显式启用本次会话的工作区编辑 bypass
  install      安装到 ~/.local/bin，启用 macOS 登录自启并立即启动
  start        启动已安装的网关；复用或启动 Codex 后端
  stop         停止网关，保留下次登录自启和 Codex 后端
  restart      正常停止并重启网关；Codex 任务不受影响
  ui           打开本机研发工作台；--url 仅供桌面启动器取得一次性地址
  agent        本机交互 Agent：chat --project NAME [--plain] [--resume ID] [--write-worktree] [--allow-worker] [--allow-objection] [--rapport ID] [--allow-peer-read [--allow-peer-propose] [--peer-input REQUEST | --peer-reply REQUEST]] [--config PATH]
               交互式模型配置：setup [--config PATH] [--allow-local]
               可选本机验收：--assert-json PATH --json-pointer PTR --json-equals SCALAR
               查看会话回执：chat --project NAME --status ID [--config PATH]
               主 Agent 同侪通信：peer help（同一用户、同一项目，本机）
               本机只读目标：verify-head --project NAME --commit SHA [--config PATH]
               查验回执：status RUN_ID [--config PATH]
               茶话：chat --project NAME --tea [--config PATH]
               决策、偏好、离席、异议：records --help
               着落及约定：continuity --help
               Check delivery: delivery check --repo OWNER/REPO --pr NUMBER [--head SHA]
               Preview tracked JS syntax locally: syntax-preview PATH
  execution    原生执行回执：checkpoint|complete --delivery ID --attempt ID [--checkpoint ID]
  status       查看安装、运行及启动就绪状态；支持 --json
  logs         查看最近日志；--lines N（1～1000，默认100）
  check        校验项目配置和 Codex 连接，不调用模型
  doctor       检查依赖、目录、飞书认证和实时连接；支持 --json，不调用模型
  uninstall    取消自启并移除命令；保留配置、会话、日志及 Codex 后端
  agent logs   查看本机终端 Agent 诊断（--session ID / --lines N）
               Observe a local run: --run UUID [--after CURSOR] [--lines N] [--follow]
  --help       显示帮助
  --version    显示版本
配置：应用版位于 ~/Library/Application Support/darwin；开发版位于项目目录。可在任意目录执行。
自动启动指当前 macOS 用户登录后启动；不要求 sudo。
重启/停止会终止网关拥有的 Claude 任务；Codex 共享后端保持运行。`;

export function parse(args) {
  if (!args.length || (args.length === 1 && ['--help', 'help', '--plain'].includes(args[0]))) return { command: 'help' };
  if (args.length === 1 && args[0] === '--version') return { command: 'version' };
  const [command, ...options] = args;
  if (command === 'execution') {
    const [operation,...flags] = options, result = {command,operation};
    const names = {'--delivery':'deliveryId','--attempt':'attemptId','--checkpoint':'checkpointId'};
    const uuid = value => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value??'');
    for (let i=0;i<flags.length;i+=2) { const name=names[flags[i]]; if(!name||result[name]||!uuid(flags[i+1])) throw new Error('执行回执参数无效。'); result[name]=flags[i+1]; }
    if (!['checkpoint','complete'].includes(operation)||!result.deliveryId||!result.attemptId||(operation==='complete'?!result.checkpointId:!!result.checkpointId)) throw new Error('执行回执参数无效。');
    return result;
  }
  if(command==='ui'){let url=false,deliveryId;for(let i=0;i<options.length;i++){if(options[i]==='--url'&&!url)url=true;else if(options[i]==='--delivery'&&!deliveryId&&/^[a-f0-9-]{36}$/i.test(options[i+1]??''))deliveryId=options[++i];else throw new Error('用法：darwin ui [--url] [--delivery 交付ID]');}return{command,url,deliveryId};}
  if (!['install', 'start', 'stop', 'restart', 'status', 'logs', 'check', 'doctor', 'uninstall'].includes(command)) throw new Error('未知命令；使用 darwin --help 查看用法。');
  if (!options.length) return { command, lines: 100 };
  if (['status', 'doctor'].includes(command) && options.length === 1 && options[0] === '--json') return { command, json: true };
  if (command === 'logs' && options.length === 2 && options[0] === '--lines' && /^\d+$/.test(options[1]) && Number(options[1]) >= 1 && Number(options[1]) <= 1000) return { command, lines: Number(options[1]) };
  throw new Error('参数无效；使用 darwin --help 查看用法。');
}

export async function main(args = process.argv.slice(2), service) {
  const chatFlags=['--plain','--dangerously-skip-permissions'];
  const bareChat=args.every(arg=>chatFlags.includes(arg))&&new Set(args).size===args.length;
  if(bareChat&&process.stdin.isTTY&&process.stdout.isTTY) {
    const {runBareChatCli}=await import('../src/darwin-chat.mjs');
    return runBareChatCli(join(root,'config.json'),process.cwd(),{
      plain:args.includes('--plain'),bypass:args.includes('--dangerously-skip-permissions'),
    });
  }
  if(args.includes('--dangerously-skip-permissions'))
    throw new Error('Permission bypass is only available in a bare interactive Darwin session.');
  if (bundled && args[0] === '--run-service') {
    if (args.length !== 3 || realpathSync(args[1]) !== realpathSync(root)) throw new Error('内部启动参数无效。');
    process.loadEnvFile(join(root, '.env'));
    const { runService } = await import('../src/service-runner.mjs');
    await runService(root, args[2]);
    return;
  }
  if (args[0] === 'agent' && args[1] === 'setup') {
    const { runAgentSetup } = await import('../src/darwin-agent-setup.mjs');
    return runAgentSetup(args.slice(2),join(root,'config.json'));
  }
  if (args[0] === 'agent' && args[1] === 'peer') {
    const { runPeerCli } = await import('../src/darwin-peer-cli.mjs');
    return runPeerCli(args.slice(2), join(root, 'config.json'));
  }
  if (args[0] === 'agent' && args[1] === 'logs') {
    if(args.slice(2).some(arg=>['--run','--after','--follow'].includes(arg))){
      const {runChatObserveCli}=await import('../src/darwin-chat-log.mjs');
      return runChatObserveCli(args.slice(2));
    }
    const {runChatLogsCli}=await import('../src/darwin-chat.mjs');
    return runChatLogsCli(args.slice(2));
  }
  if (args[0] === 'agent' && args[1] === 'delivery') {
    const {runDeliveryCheckCli}=await import('../src/darwin-delivery-check.mjs');
    process.exitCode=await runDeliveryCheckCli(args.slice(2));
    return;
  }
  if (args[0] === 'agent' && args[1] === 'syntax-preview') {
    const {runCachedSyntaxCli}=await import('../src/darwin-verification-cache.mjs');
    const result=await runCachedSyntaxCli(args.slice(2));
    if(result.outcome!=='pass')process.exitCode=1;
    return;
  }
  if (args[0] === 'agent' && args[1] === 'chat') {
    const { runChatCli } = await import('../src/darwin-chat.mjs');
    return runChatCli(args.slice(2), join(root, 'config.json'));
  }
  if (args[0] === 'agent' && args[1] === 'records') {
    const { runDarwinRecordsCli } = await import('../src/darwin-records-cli.mjs');
    const { loadChatConfig, inspectChatReceipt } = await import('../src/darwin-chat.mjs');
    return runDarwinRecordsCli(args.slice(2),{
      loadConfig:(path,project)=>loadChatConfig(resolve(path??join(root,'config.json')),project),
      inspectSession:inspectChatReceipt,
    });
  }
  if (args[0] === 'agent' && args[1] === 'continuity') {
    const { runContinuityCli } = await import('../src/darwin-continuity-cli.mjs');
    return runContinuityCli(args.slice(2),join(root,'config.json'));
  }
  if (args[0] === 'agent') {
    const { parseAgentGoal, readAgentGoal, verifyAgentHead } = await import('../src/agent-goal.mjs');
    const goal = parseAgentGoal(args.slice(1));
    const config = goal.configPath
      ? (await import('../src/config.mjs')).loadConfig(resolve(goal.configPath), {}, false)
      : (service ?? await gatewayService()).config();
    const receipt = goal.operation === 'status'
      ? readAgentGoal(config.stateDir, goal.id)
      : verifyAgentHead(config, goal, id => console.error(`目标运行 ID: ${id}`));
    console.log(JSON.stringify(receipt));
    if (goal.operation !== 'status' && receipt.state !== 'verified') process.exitCode = 2;
    return;
  }
  const options = parse(args);
  if (options.command === 'help') return console.log(help);
  if (options.command === 'version') return console.log(JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')).version);
  service ??= await gatewayService();
  if(options.command==='execution'){console.log(JSON.stringify(await executionControl(service.config().stateDir,options)));return;}
  if(options.command==='ui'){const url=await workbenchURL(service.config().stateDir,{deliveryId:options.deliveryId});if(options.url)console.log(url);else {const result=spawnSync('/usr/bin/open',[url],{stdio:'ignore'});if(result.error||result.status!==0)throw new Error('无法打开浏览器，请从 Darwin 应用进入工作台。');}return;}
  if (options.command === 'logs') return process.stdout.write(service.logs(options.lines));
  if (['check', 'doctor'].includes(options.command)) {
    const result = spawnSync(process.execPath, [`--env-file=${join(service.root, '.env')}`, service.cliEntry, options.command, '--config', join(service.root, 'config.json'), ...(options.json ? ['--json'] : [])], { stdio: 'inherit', timeout: 30000 });
    process.exitCode = result.status ?? 1; return;
  }
  const status = options.command === 'status' ? service.status() : await service.mutate(options.command);
  if (options.json) return console.log(JSON.stringify(status));
  console.log(`安装：${status.installed ? '已安装，登录后自动启动' : '未安装'}\n网关：${status.ready ? '进程已启动' : status.state}${status.pid ? `（PID ${status.pid}）` : ''}\n飞书连接：${status.health?.state === 'current' ? status.health.feishu : '未确认，可运行 darwin doctor'}\n日志：${status.log}`);
  if (options.command === 'install') console.log('命令：darwin / .darwin；若 shell 尚未包含 ~/.local/bin，请将它加入 PATH。');
}

if (process.argv[1] && basename(fileURLToPath(import.meta.url)) === 'darwin.mjs' && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
