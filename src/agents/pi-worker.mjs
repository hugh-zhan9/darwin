import {managedBashOperations} from './pi-execution.mjs';
import {randomUUID} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBashTool, SettingsManager, SessionManager, createAgentSessionServices, createAgentSessionFromServices, createAgentSessionRuntime, runRpcMode } from '@earendil-works/pi-coding-agent';
import { FLUX_TOOL, FLUX_SKILL_TOOL } from '../flux.mjs';
import toolsExtension from './pi-tools.mjs';
import { readInstructions, QUERY_TOOL } from '../readonly.mjs';

// Official SDK bootstraps the official RPC server in an isolated child. Never
// use set_auto_retry against the user's persistent SettingsManager.
const options = JSON.parse(process.argv[2]);
let currentRun, observeCommands=false;
const executionReceipts=new Map();
const recordExecution=(event,command)=>new Promise((resolve,reject)=>{
  const id=randomUUID(),runId=currentRun;
  if(!runId||!process.connected)return reject(new Error('受管执行身份未确认。'));
  const timer=setTimeout(()=>{executionReceipts.delete(id);reject(new Error('受管执行事实保存未确认。'));},15000);
  executionReceipts.set(id,{runId,resolve,reject,timer});
  process.send({type:'god_execution',id,runId,event,...(command && {command})});
});
process.on('message',message=>{
  if(message?.type!=='god_execution_receipt')return;
  const pending=executionReceipts.get(message.id);
  if(!pending||pending.runId!==message.runId)return;
  clearTimeout(pending.timer);executionReceipts.delete(message.id);
  if(message.success)pending.resolve();else pending.reject(new Error('受管执行事实被拒绝。'));
});
process.on('disconnect',()=>{for(const p of executionReceipts.values()){clearTimeout(p.timer);p.reject(new Error('受管执行连接已关闭。'));}executionReceipts.clear();});

process.env.PI_OFFLINE = '1';
let settings = {};
try { settings = JSON.parse(readFileSync(join(options.agentDir, 'settings.json'), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw new Error('pi settings.json 无法读取。'); }
const allowed = options.mode === 'read' ? (options.fluxEnabled===false?['project_query']:['project_query', 'flux_skill', 'flux']) : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', ...(options.mcpTools ?? []).map(t => t.name)];
const sessionManager = options.file ? SessionManager.open(options.file, options.sessionDir) : SessionManager.create(options.cwd, options.sessionDir, { id: options.id });
if (sessionManager.getSessionId() !== options.id || sessionManager.getCwd() !== options.cwd) throw new Error('pi 会话身份不匹配。');
const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
  // Bound silent network waits in chat, and disable retries at both SDK layers.
  const configuredTimeout = settings.retry?.provider?.timeoutMs ?? settings.httpIdleTimeoutMs;
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? Math.min(configuredTimeout, 120000) : 120000;
  const settingsManager = SettingsManager.inMemory({ ...settings, packages: [], extensions: [], skills: [], prompts: [], httpIdleTimeoutMs: timeoutMs,
    retry: { ...settings.retry, enabled: false, provider: { ...settings.retry?.provider, timeoutMs, maxRetries: 0 } },
  }, { projectTrusted: false });
  const services = await createAgentSessionServices({ cwd, agentDir, settingsManager,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: options.mode === 'read' ? [toolsExtension(() => currentRun,options.fluxEnabled===false?[QUERY_TOOL]:[QUERY_TOOL,FLUX_SKILL_TOOL,FLUX_TOOL])] : [toolsExtension(() => currentRun, options.mcpTools ?? [])],
      appendSystemPrompt: options.mode === 'read' ? [readInstructions(options.fluxEnabled!==false)] : [],
    },
  });
  let model;
  if (options.provider || options.model) {
    model = services.modelRuntime.getModel(options.provider ?? settings.defaultProvider, options.model ?? settings.defaultModel);
    if (!model) throw new Error('pi 模型配置无效。');
  }
  const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, tools: allowed, model, ...(options.managedExecution&&options.mode!=='read'?{customTools:[createBashTool(cwd,{operations:managedBashOperations(recordExecution,{shellPath:settings.shellPath,observeCommands:()=>observeCommands}),commandPrefix:settings.shellCommandPrefix})]}:{}) });
  return { ...created, services, diagnostics: services.diagnostics };
};
const runtime = await createAgentSessionRuntime(factory, { cwd: options.cwd, agentDir: options.agentDir, sessionManager });
runtime.session.subscribe(event => { if (event.type === 'agent_settled') currentRun = undefined; });
process.on('message', message => {
  if (!['god_begin', 'god_steer', 'god_release'].includes(message?.type)) return;
  let success = false;
  if (message.type === 'god_begin') {
    if (!currentRun && !runtime.session.isStreaming && !runtime.session.isCompacting && typeof message.runId === 'string') { currentRun = message.runId; observeCommands=message.observeCommands===true; success = true; }
  } else if (message.type === 'god_release') {
    if ((!currentRun || currentRun === message.runId) && !runtime.session.isStreaming) { currentRun = undefined; success = true; }
  } else if (currentRun === message.runId && runtime.session.agent.state.isStreaming) {
    // Atomic check + synchronous public Agent.steer: never starts a new run and
    // never queues a message after settling. Input is already normalized by Gateway.
    runtime.session.agent.steer({ role: 'user', content: [{ type: 'text', text: message.message }, ...(message.images ?? [])], timestamp: Date.now() });
    success = true;
  }
  process.send?.({ type: 'god_response', id: message.id, success });
});
const actual = runtime.session.getActiveToolNames();
if (actual.length !== allowed.length || actual.some(name => !allowed.includes(name))) throw new Error('pi 工具权限未生效。');
process.send?.({ type: 'god_ready', tools: actual });
await runRpcMode(runtime);
