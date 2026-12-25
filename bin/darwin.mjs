#!/usr/bin/env node
import { workbenchURL, executionControl, recoverRun } from '../packages/god-core/client.mjs';
import { dirname, resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';

const codeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = typeof GOD_BUNDLED !== 'undefined' && GOD_BUNDLED;
const root = bundled ? resolve(process.env.DARWIN_DATA_DIR ?? process.env.GOD_DATA_DIR ?? join(homedir(), 'Library/Application Support/darwin')) : codeRoot;
const executable = bundled ? resolve(codeRoot, '../../MacOS/darwin') : undefined;
// The native terminal agent must not load gateway dependencies just to start.
async function gatewayService(){
  const { Service } = await import('../src/service.mjs');
  return new Service({root,codeRoot,executable});
}
const help = `Darwin（达尔文）— 本机研发 Agent 与飞书网关
用法：darwin [命令] [选项]
  darwin       打开 Agent，非终端时从 stdin 读取提示词
               --plain  使用纯文本界面
               --mode auto-edit|full-auto|plan  权限模式（默认 auto-edit，可在 config.json 配置 defaultMode）
               --yolo / --dangerously-skip-permissions  使用 full-auto 模式
               --model provider/id  选择模型
               --thinking off|minimal|low|medium|high|xhigh|max  思考深度
               --speed default|flex|fast|ultrafast|priority  速度档位
               -c / --continue  继续最近会话；--resume ID  恢复指定会话
               -p / --print PROMPT  运行一次并输出到 stdout
               --config PATH  指定配置
  setup        设置默认模型（也可用 darwin agent setup）
  tea QUESTION 双视角只读茶话
  alt          未发生的历史：list | add | reopen | adopt
  fix TARGET   快修 Issue 编号或描述
  rearview     脱敏执行轨迹：show | last | stats | filter | diff | freeze
  crystal      技能结晶草稿：list | contours | nuclei | drafts | show | confirm | dismiss
  postmortem-check  按 docs/postmortem 静态检查 Git diff（支持 --staged/--json/--strict）

网关：
  install      安装命令，启用 macOS 登录自启并立即启动
  start        启动网关；复用或启动 Codex 后端
  stop         停止网关，保留下次登录自启和 Codex 后端
  restart      正常停止并重启网关
  ui           打开本机工作台；--url 输出一次性地址，--delivery ID 直达交付
  status       查看运行和就绪状态；支持 --json
  logs         查看日志；--lines N（1～1000，默认100）
  check        校验项目配置和 Codex 连接，不调用模型
  doctor       检查依赖、目录、飞书认证和实时连接；支持 --json
  execution    原生执行回执：checkpoint|complete --delivery ID --attempt ID [--checkpoint ID]
  recover      本机操作者处置未确认聊天运行：--run ID --reason 说明 [--session ID] [--turn ID]
  uninstall    取消自启并移除命令，保留数据和 Codex 后端
  --help       显示帮助
  --version    显示版本`;

export function parse(args) {
  if (!args.length || (args.length === 1 && ['--help', 'help', '--plain'].includes(args[0]))) return { command: 'help' };
  if (args.length === 1 && args[0] === '--version') return { command: 'version' };
  const [command, ...options] = args;
  const uuid = value => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value??'');
  if (command === 'execution') {
    const [operation,...flags] = options, result = {command,operation};
    const names = {'--delivery':'deliveryId','--attempt':'attemptId','--checkpoint':'checkpointId'};
    for (let i=0;i<flags.length;i+=2) { const name=names[flags[i]]; if(!name||result[name]||!uuid(flags[i+1])) throw new Error('执行回执参数无效。'); result[name]=flags[i+1]; }
    if (!['checkpoint','complete'].includes(operation)||!result.deliveryId||!result.attemptId||(operation==='complete'?!result.checkpointId:!!result.checkpointId)) throw new Error('执行回执参数无效。');
    return result;
  }
  if (command === 'recover') {
    const result = { command };
    const names = { '--run': 'runId', '--reason': 'reason', '--session': 'sessionId', '--turn': 'turnId' };
    for (let i = 0; i < options.length; i += 2) {
      const name = names[options[i]], value = options[i + 1];
      if (!name || result[name] !== undefined || typeof value !== 'string' || !value.trim()) throw new Error('用法：darwin recover --run 运行ID --reason 核实说明 [--session 会话ID] [--turn 轮次ID]');
      result[name] = value.trim();
    }
    if (!uuid(result.runId) || !result.reason || result.reason.length > 500 || (result.turnId && !uuid(result.turnId))) throw new Error('用法：darwin recover --run 运行ID --reason 核实说明 [--session 会话ID] [--turn 轮次ID]');
    return result;
  }
  if(command==='ui'){let url=false,deliveryId;for(let i=0;i<options.length;i++){if(options[i]==='--url'&&!url)url=true;else if(options[i]==='--delivery'&&!deliveryId&&uuid(options[i+1]))deliveryId=options[++i];else throw new Error('用法：darwin ui [--url] [--delivery 交付ID]');}return{command,url,deliveryId};}
  if (!['install', 'start', 'stop', 'restart', 'status', 'logs', 'check', 'doctor', 'uninstall'].includes(command)) throw new Error('未知命令；使用 darwin --help 查看用法。');
  if (!options.length) return { command, lines: 100 };
  if (['status', 'doctor'].includes(command) && options.length === 1 && options[0] === '--json') return { command, json: true };
  if (command === 'logs' && options.length === 2 && options[0] === '--lines' && /^\d+$/.test(options[1]) && Number(options[1]) >= 1 && Number(options[1]) <= 1000) return { command, lines: Number(options[1]) };
  throw new Error('参数无效；使用 darwin --help 查看用法。');
}

export async function main(args = process.argv.slice(2), service) {
  if (bundled && args[0] === '--run-service') {
    if (args.length !== 3 || realpathSync(args[1]) !== realpathSync(root)) throw new Error('内部启动参数无效。');
    process.loadEnvFile(join(root, '.env'));
    const { runService } = await import('../src/service-runner.mjs');
    await runService(root, args[2]);
    return;
  }
  const [command, ...rest] = args;
  const configPath = join(root, 'config.json');
  if (command === 'setup' || command === 'agent' && rest[0] === 'setup') {
    const { runAgentSetup } = await import('../src/darwin-agent-setup.mjs');
    return runAgentSetup(command === 'setup' ? rest : rest.slice(1), configPath);
  }
  if (['rearview', 'crystal', 'postmortem-check'].includes(command)) {
    const { runEvolutionCli } = await import('../src/evolution-cli.mjs');
    const exitCode = await runEvolutionCli(command, rest, {
      defaultConfigPath: service?.root ? join(service.root, 'config.json') : configPath,
      cwd: process.cwd(),
    });
    if (exitCode) process.exitCode = exitCode;
    return;
  }
  if (['tea', 'alt', 'fix'].includes(command)) {
    const { fixPrompt, parseCliArgs, runDarwinCli, runStandaloneAltCli, runStandaloneTeaCli } = await import('../src/darwin-runtime.mjs');
    const index = rest.indexOf('--config');
    const config = index < 0 ? configPath : parseCliArgs(rest.splice(index, 2)).configPath;
    const cwd = process.cwd();
    if (command === 'tea') return runStandaloneTeaCli(rest, config, cwd);
    if (command === 'alt') return runStandaloneAltCli(rest, config, cwd);
    return runDarwinCli({ configPath: config, cwd, prompt: fixPrompt(rest.join(' ')) });
  }
  if (!command || (command.startsWith('-') && !['--help', '--version'].includes(command))) {
    const { parseCliArgs, runDarwinCli } = await import('../src/darwin-runtime.mjs');
    return runDarwinCli({ configPath, ...parseCliArgs(args) });
  }
  const options = parse(args);
  if (options.command === 'help') return console.log(help);
  if (options.command === 'version') return console.log(JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')).version);
  service ??= await gatewayService();
  if(options.command==='execution'){console.log(JSON.stringify(await executionControl(service.config().stateDir,options)));return;}
  if(options.command==='recover'){console.log(JSON.stringify(await recoverRun(service.config().stateDir,options)));return;}
  if(options.command==='ui'){const url=await workbenchURL(service.config().stateDir,{deliveryId:options.deliveryId});if(options.url)console.log(url);else {const result=spawnSync('/usr/bin/open',[url],{stdio:'ignore'});if(result.error||result.status!==0)throw new Error('无法打开浏览器，请从 Darwin 应用进入工作台。');}return;}
  if (options.command === 'logs') return process.stdout.write(service.logs(options.lines));
  if (['check', 'doctor'].includes(options.command)) {
    const result = spawnSync(process.execPath, [`--env-file-if-exists=${join(service.root, '.env')}`, service.cliEntry, options.command, '--config', join(service.root, 'config.json'), ...(options.json ? ['--json'] : [])], { stdio: 'inherit', timeout: 30000 });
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
