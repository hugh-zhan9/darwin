import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { inspect, stripVTControlCharacters } from 'node:util';
import { createAgentSessionFromServices, createAgentSessionServices, ModelRegistry, SessionManager } from '@earendil-works/pi-coding-agent';
import { parse as splitArgs } from 'shell-quote';
import { HindsightMemory } from '../packages/god-integrations/hindsight.mjs';
import { inspectDarwinDiff } from './darwin-chat-diff.mjs';
import { defaultHistoryPath, findRelevantAlternatives, formatAlternativesMarkdown, listAlternatives, recordAlternative, updateAlternative } from './darwin-history.mjs';
import { PRIVATE_INLINE_AUTH, readDarwinNativeConfig } from './darwin-native-config.mjs';
import { SubagentManager } from './darwin-subagent.mjs';
import { createExternalAgentSession, EXTERNAL_AGENTS, resolveSubagentProfile } from './darwin-external-agent.mjs';
import { runTea } from './darwin-tea.mjs';
import { clipTrace, createTraceLogger, formatTraceDisplay, hasUnverifiedActionClaim } from './darwin-trace.mjs';
import { canUseDarwinTui, createDarwinTui } from './darwin-tui.mjs';
import { DEFAULT_LANGUAGE, DEFAULT_STATUS_LINE_ITEMS, LANGUAGES, normalizeLanguage, normalizeStatusLine, STATUS_LINE_ITEMS, uiText } from './darwin-i18n.mjs';
import { applyToolOutputsCleared, clearOldToolOutputs, TOOL_OUTPUTS_CLEARED_KEY, toolOutputProtectTokens } from './darwin-tool-clearing.mjs';
import {
  applyGoalDecision,
  buildGoalEvaluatorPrompt,
  buildGoalTranscript,
  clearGoal,
  createGoal,
  decideNextGoalAction,
  evalRetryDelayMs,
  goalStatus,
  isGoalActive,
  isGoalRunning,
  MAX_EVAL_RETRIES,
  MAX_GOAL_TURNS,
  pauseGoal,
  persistGoalEntry,
  restoreGoalFromSessionManager,
  resumeGoal,
} from './darwin-goal.mjs';
import { evaluateWithToolModel, isPreferredToolModel, normalizeToolModel, resolveEffectiveToolModel, runToolModelTask, TOOL_MODEL_OFF } from './darwin-tool-model.mjs';
import { DEFAULT_VISION_MODE, describeImagesWithVision, formatVisionContextBlock, isImageUnsupportedError, matchAvailableModel, normalizeNonVisionModels, normalizeVisionMode, normalizeVisionModel, shouldProxyVision, shortModelName, stripImageBlocksFromMessages } from './darwin-vision.mjs';
import { createDarwinTools, createWorkbenchClient, expandSkillPrompt, formatRoomMessage, formatRoomStatus, formatSkillsForDisplay, formatSkillsSystemPrompt, isRoomFailureMessage, loadDarwinSkills, mentionsRoomUser, openDarwinMcp, roomStateLabel } from './darwin-workflow-bridge.mjs';
import { clarifyPrompt, execPrompt, parsePlanSteps, planModeGuidance, resolveExecTarget, splitPrompt, specPrompt } from './darwin-workflows.mjs';

export const PERMISSIONS = ['plan', 'auto-edit', 'full-auto'];
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const SPEED_TIERS = ['default', 'flex', 'fast', 'ultrafast', 'priority'];
const readTools = ['read', 'grep', 'find', 'ls'];
const malformedSse = 'Error reading response: malformed server-sent event JSON.';
// Pi 1.7 classifies interrupted streams by message. Keep its retry budget, cancellation
// and history projection in charge, including when the user has disabled retries.
const interruptedSse = `OpenAI stream was interrupted. ${malformedSse}`;
const readActions = {
  darwin_history: ['list'], darwin_memory: ['recall', 'status'],
  darwin_issues: ['list', 'view'], darwin_delivery: ['list', 'status'],
  darwin_room: ['list', 'templates', 'playbooks', 'status'],
};
const commandSpecs = [
  { name: '/help', takesArg: false },
  { name: '/clarify', takesArg: true },
  { name: '/split', takesArg: true },
  { name: '/spec', takesArg: true },
  { name: '/plan', takesArg: false },
  { name: '/exec', takesArg: false },
  { name: '/tea', takesArg: true },
  { name: '/alt', takesArg: true },
  { name: '/deliver', takesArg: true },
  { name: '/room', takesArg: true },
  { name: '/fix', takesArg: true },
  { name: '/goal', takesArg: false },
  { name: '/agents', takesArg: false },
  { name: '/connect', takesArg: false },
  { name: '/skills', takesArg: false },
  { name: '/diff', takesArg: false },
  { name: '/mcp', takesArg: false },
  { name: '/trace', takesArg: false },
  { name: '/model', takesArg: false },
  { name: '/thinking', takesArg: false },
  { name: '/fast', takesArg: false },
  { name: '/ultrafast', takesArg: false },
  { name: '/speed', takesArg: false },
  { name: '/compact', takesArg: false },
  { name: '/session', takesArg: false },
  { name: '/setting', takesArg: false },
  { name: '/statusline', takesArg: false },
  { name: '/resume', takesArg: false },
  { name: '/clear', takesArg: false },
  { name: '/exit', takesArg: false },
];
export function localizedCommands(language = DEFAULT_LANGUAGE) {
  const desc = uiText(language).commands;
  return commandSpecs.map(item => ({ ...item, description: desc[item.name] ?? '' }));
}
export const commands = localizedCommands(DEFAULT_LANGUAGE);

export function cliSettingsPath(stateDir) {
  return join(stateDir, 'cli-settings.json');
}

export function loadCliSettings(stateDir, config = {}) {
  let saved = {};
  if (stateDir) {
    try {
      const parsed = JSON.parse(readFileSync(cliSettingsPath(stateDir), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed;
    } catch { /* Missing or unreadable settings file falls back to defaults. */ }
  }
  const language = normalizeLanguage(saved.language)
    ?? normalizeLanguage(config?.uiLanguage ?? config?.language)
    ?? DEFAULT_LANGUAGE;
  const visionModel = Object.hasOwn(saved, 'visionModel')
    ? (normalizeVisionModel(saved.visionModel) ?? null)
    : (normalizeVisionModel(config?.visionModel) ?? null);
  const visionMode = normalizeVisionMode(saved.visionMode)
    ?? normalizeVisionMode(config?.visionMode)
    ?? DEFAULT_VISION_MODE;
  const nonVisionModels = normalizeNonVisionModels([
    ...(Array.isArray(config?.nonVisionModels) ? config.nonVisionModels : []),
    ...(Array.isArray(saved.nonVisionModels) ? saved.nonVisionModels : []),
  ]);
  const toolModel = Object.hasOwn(saved, 'toolModel')
    ? (normalizeToolModel(saved.toolModel) ?? null)
    : (normalizeToolModel(config?.toolModel) ?? null);
  const statusLine = Object.hasOwn(saved, 'statusLine') && Array.isArray(saved.statusLine)
    ? normalizeStatusLine(saved.statusLine)
    : Array.isArray(config?.statusLine)
      ? normalizeStatusLine(config.statusLine)
      : [...DEFAULT_STATUS_LINE_ITEMS];
  return { ...saved, language, visionModel, visionMode, nonVisionModels, toolModel, statusLine };
}

export function saveCliSettings(stateDir, patch) {
  const path = cliSettingsPath(stateDir);
  let existing = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed;
  } catch { /* Create fresh settings file. */ }
  const next = { ...existing, ...patch };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return { path, settings: next };
}
const darwinVersion = (() => {
  try { return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8')).version ?? '0.1.0'; }
  catch { return '0.1.0'; }
})();
const noModels = '没有可用模型。请运行 darwin setup，或设置 ANTHROPIC_API_KEY / OPENAI_API_KEY 等模型环境变量。';

export function isSlashCommand(text) {
  return /^\/[\w.-]+(?=\s|$)/.test(String(text ?? '').trim());
}

function detectImageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

export function extractPromptImages(text, { cwd = process.cwd(), homeDir = homedir(), maxBytes = 10 * 1024 * 1024, maxImages = 5 } = {}) {
  const source = String(text ?? '');
  const images = [], names = [], attachments = [], warnings = [];
  const seen = new Set();
  const pattern = /'([^'\n]+\.(?:png|jpe?g|webp|gif))'|"([^"\n]+\.(?:png|jpe?g|webp|gif))"|(file:\/\/[^\s'"<>]+\.(?:png|jpe?g|webp|gif))|(?:^|[\s([{"'，。！？；：、])((?:~\/|\/|\.\.?\/)(?:\\.|[^\s'"<>，。！？；：、（）【】])+\.(?:png|jpe?g|webp|gif))/gi;
  for (const match of source.matchAll(pattern)) {
    let raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!raw) continue;
    let resolved;
    try {
      if (match[3]) resolved = fileURLToPath(raw);
      else {
        if (match[4]) raw = raw.replace(/\\(.)/g, '$1');
        if (raw.startsWith('~/')) resolved = join(homeDir, raw.slice(2));
        else resolved = resolve(cwd, raw);
      }
    } catch { continue; }
    if (seen.has(resolved)) continue;
    let info;
    try { info = statSync(resolved); } catch { continue; }
    if (!info.isFile()) continue;
    seen.add(resolved);
    const name = basename(resolved);
    if (images.length >= maxImages) {
      warnings.push(`单次最多附带 ${maxImages} 张图片，已忽略：${name}`);
      continue;
    }
    if (info.size > maxBytes) {
      warnings.push(`图片过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB），未作为多模态附件附带：${name}`);
      continue;
    }
    let bytes;
    try { bytes = readFileSync(resolved); } catch { continue; }
    const mimeType = detectImageMime(bytes);
    if (!mimeType) continue;
    images.push({ type: 'image', data: bytes.toString('base64'), mimeType });
    names.push(name);
    attachments.push({ name, path: resolved, mimeType, bytes: bytes.length });
  }
  return { images, names, attachments, warnings };
}

export function parseCliArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--plain': options.plain = true; break;
      case '--yolo':
      case '--dangerously-skip-permissions': options.mode = 'full-auto'; break;
      case '-c':
      case '--continue': options.continueLast = true; break;
      case '--mode':
      case '--model':
      case '--thinking':
      case '--speed':
      case '--resume':
      case '--config':
      case '-p':
      case '--print': {
        const key = { '--mode': 'mode', '--model': 'modelSpec', '--resume': 'resumeId',
          '--thinking': 'thinkingLevel', '--speed': 'speed',
          '--config': 'configPath', '-p': 'prompt', '--print': 'prompt' }[arg];
        const value = args[++i];
        if (value === undefined || key !== 'prompt' && (!value || value.startsWith('-'))) {
          throw new Error(`${arg} 缺少参数。`);
        }
        if (key === 'mode' && !PERMISSIONS.includes(value)) throw new Error(`权限模式须为 ${PERMISSIONS.join(' / ')}。`);
        if (key === 'modelSpec' && !/^[^/]+\/.+$/.test(value)) throw new Error('--model 需要 provider/id。');
        if (key === 'thinkingLevel' && !THINKING_LEVELS.includes(value)) throw new Error(`思考深度须为 ${THINKING_LEVELS.join(' / ')}。`);
        if (key === 'speed' && !SPEED_TIERS.includes(value)) throw new Error(`速度档位须为 ${SPEED_TIERS.join(' / ')}。`);
        options[key] = value;
        break;
      }
      default: throw new Error(`未知参数 ${arg}，请使用 darwin --help 查看用法。`);
    }
  }
  if (options.resumeId && options.continueLast) throw new Error('--resume 和 --continue 只能选一个。');
  return options;
}

function expandPath(path, base) {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(base, path);
}

const magpieLoopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d+)?(?:[/?#]|$)/;

function readMagpieOverlay(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
      throw new Error(`${basename(path)} 必须是普通文件且不超过 4 MiB。`);
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) break;
      offset += count;
    }
    const text = bytes.toString('utf8', 0, offset).trim();
    if (!text) return;
    try { return JSON.parse(text); }
    catch { throw new Error(`${basename(path)} 不是有效 JSON。`); }
  } finally { closeSync(fd); }
}

export function loadRuntimeConfig(configPath, cwd = process.cwd()) {
  let config = {};
  if (configPath) {
    configPath = expandPath(configPath, process.cwd());
    try { config = readDarwinNativeConfig(configPath); }
    catch (error) {
      // The native reader already accepts Git worktree configs without inline keys.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (config.defaultMode !== undefined && !PERMISSIONS.includes(config.defaultMode)) {
    throw new Error('defaultMode 必须为 auto-edit、full-auto 或 plan。');
  }
  const base = configPath ? dirname(configPath) : cwd;
  if (configPath) {
    const inlineAuth = Object.getOwnPropertyDescriptor(config, PRIVATE_INLINE_AUTH);
    config = { ...config };
    if (inlineAuth) Object.defineProperty(config, PRIVATE_INLINE_AUTH, inlineAuth);
    // These internal fields come only from the Magpie overlays.
    delete config.magpieProviders;
    delete config.magpieDefaultModel;

    const catalog = readMagpieOverlay(join(base, 'magpie-models.json'));
    const magpie = catalog?.providers?.magpie ?? catalog?.['providers.magpie'];
    if (magpie && typeof magpie === 'object' && !Array.isArray(magpie)
      && typeof magpie.baseUrl === 'string' && URL.canParse(magpie.baseUrl)
      && (magpie.baseUrl.startsWith('https://') || magpieLoopback.test(magpie.baseUrl))
      && Array.isArray(magpie.models) && magpie.models.length) {
      config.magpieProviders = { magpie };
    }
    const { defaultProvider, defaultModel } = readMagpieOverlay(join(base, 'magpie-startup.json')) ?? {};
    if (typeof defaultProvider === 'string' && defaultProvider.trim() && typeof defaultModel === 'string' && defaultModel.trim()) {
      config.magpieDefaultModel = { provider: defaultProvider, id: defaultModel };
    }
  }
  const stateDir = expandPath(config.stateDir ?? '~/.local/state/darwin', base);
  const projectId = Object.entries(config.projects ?? {}).find(([, path]) => expandPath(path, base) === resolve(cwd))?.[0]
    ?? basename(cwd);
  return { config, stateDir, projectId };
}

export function registerDarwinProviders(modelRegistry, config, env = process.env) {
  for (const [name, provider] of Object.entries(config.modelProviders ?? {})) {
    const { baseUrl, api, apiKeyEnv, models } = provider;
    if (Object.hasOwn(provider, 'apiKey') && (config[PRIVATE_INLINE_AUTH] !== true || apiKeyEnv !== undefined)) {
      throw new Error(`模型供应商 ${name} 的内联密钥须来自私有配置，且不能与 apiKeyEnv 同时使用。`);
    }
    const key = provider.apiKey ?? (apiKeyEnv !== undefined && Object.hasOwn(env, apiKeyEnv) ? env[apiKeyEnv] : undefined);
    modelRegistry.registerProvider(name, {
      baseUrl, api: api ?? 'openai-completions',
      // Pi interprets a leading ! and dollar references as config directives.
      apiKey: key?.replace(/\$|^!/g, char => '$' + char)
        ?? (apiKeyEnv === undefined && provider.allowLocal === true && /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/.test(baseUrl)
          ? 'darwin-local' : undefined),
      ...(provider.compat ? { compat: provider.compat } : {}),
      models: models.map(model => {
        const registered = {
          name: model.id, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000, maxTokens: 16_384, ...model, reasoning: model.reasoning !== false,
        };
        if (registered.reasoning && !Object.hasOwn(model, 'thinkingLevelMap')) {
          registered.thinkingLevelMap = Array.isArray(model.efforts) && model.efforts.length
            ? Object.fromEntries(THINKING_LEVELS.slice(1).map(level => [level, model.efforts.includes(level) ? level : null]))
            : { xhigh: 'xhigh', max: 'max' };
        }
        return registered;
      }),
    });
  }
  for (const [name, provider] of Object.entries(config.magpieProviders ?? {})) {
    const { baseUrl, api, apiKey, compat, models } = provider;
    modelRegistry.registerProvider(name, {
      baseUrl, api: api ?? 'openai-completions',
      apiKey: typeof apiKey === 'string' && apiKey.trim() ? apiKey.replace(/\$|^!/g, char => '$' + char)
        : magpieLoopback.test(baseUrl) ? 'darwin-local' : undefined,
      ...(compat ? { compat } : {}),
      models: models.map(model => ({
        name: model.id, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000, maxTokens: 16_384, ...model, reasoning: Boolean(model.reasoning),
      })),
    });
  }
}

export function resolveServiceTier({ speed, model, config }) {
  if (!speed || speed === 'default') return undefined;
  const provider = config?.modelProviders?.[model?.provider];
  const configuredModel = provider?.models?.find(item => item.id === model.id);
  for (const speedMap of [configuredModel?.speedMap, provider?.speedMap]) {
    const tier = speedMap?.[speed];
    if (typeof tier === 'string' && tier) return tier;
  }
  if (speed === 'fast' && ['openai', 'openai-codex'].includes(model?.provider)
    && !Object.hasOwn(config?.modelProviders ?? {}, model.provider)) return 'priority';
  return speed;
}

export function buildDarwinSystemPrompt({ cwd, stateDir, config, projectId = basename(cwd), skills = loadDarwinSkills({ cwd }) }) {
  const sections = [
    `你是 Darwin（达尔文），本机研发 Agent。当前工作目录：${cwd}。`,
    '你的职责是协助用户阅读与检索代码、定位修复问题、编辑文件、运行命令与测试，以及推进研发全流程。回复简洁直白，提及文件时标出准确路径。',
    '工具使用原则：优先用 read / grep / find / ls / edit / write / bash 完成探索、修改和验证；处理 3 步以上有序任务时可用 darwin_steps 展示并推进实时步骤清单；用 darwin_history 管理方案取舍，darwin_memory 查询项目记忆，darwin_delivery 发起或跟进交付，darwin_issues 查看和监控 Issue。重大方案取舍后，主动建议或记录「未发生的历史」，说明放弃原因与重开条件。',
    '真实性红线：只有在本轮真实调用了对应工具后，才能宣称已读取、已修改、已执行、已派发或已连接；后台派发（如 darwin_subagent）无需等待最终结果，但必须先真实调用工具拿到派发回执后再如实汇报。严禁纯文本模拟工具执行、编造会话 ID 或结果，也严禁用 bash echo 等空命令伪装成已调用其他工具；未调用工具或能力受限时直接如实说明。',
    '核心研发流支持 /clarify（分轮澄清）、/split（任务拆分）、/spec（技术方案）、/plan（垂直切片计划）与 /exec（按计划调度子代理执行）。',
    '多 Agent 协作有三档：darwin_tea 用两个只读视角碰撞观点；darwin_subagent 并行派发持久子代理调研或分治编码；darwin_room 为复杂需求发起多角色持久协作的小黑屋。',
    'darwin_subagent 支持 background: true 后台并发，使用 send 给指定子代理续聊、wait 汇总、list 查询。子代理可调用 notify_main 向主线程汇报，用户也可随时切换到子代理视图。',
    "darwin_subagent 可指定 agent: 'codex' | 'claude' | 'agy' 或 profile 启动外部子代理，通过 connect 或 spawn 传入 sessionId 可直接挂载并与已有外部会话通信。",
  ];
  const profiles = Object.entries(config?.subagentProfiles ?? {});
  if (profiles.length) {
    sections.push(`可用子代理预设：${profiles.map(([name, { agent = 'darwin', model, reasoningEffort, serviceTier, mode = 'read' }]) =>
      `${name} (${[agent, model, reasoningEffort, serviceTier, mode].filter(Boolean).join(' · ')})`).join('、')}`);
  }
  const budget = Buffer.alloc(16 * 1024);
  let used = 0;
  for (const name of ['DARWIN.md', 'AGENTS.md', 'CLAUDE.md']) {
    if (used === budget.length) break;
    let fd;
    try { fd = openSync(join(cwd, name), 'r'); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    try {
      const bytes = readSync(fd, budget, used, budget.length - used);
      const text = new TextDecoder().decode(budget.subarray(used, used + bytes), { stream: used + bytes === budget.length });
      if (text) sections.push(`## ${name}\n${text}`);
      used += bytes;
    } finally { closeSync(fd); }
  }
  sections.push(formatSkillsSystemPrompt(skills));
  const alternatives = findRelevantAlternatives({ storePath: defaultHistoryPath({ stateDir, cwd }), project: projectId, limit: 5 });
  if (alternatives.length) sections.push(`## 未发生的历史（当前项目暂搁）\n${formatAlternativesMarkdown(alternatives)}`);
  return sections.filter(Boolean).join('\n\n');
}

function isPlanFileTarget(toolName, input, planPath, cwd) {
  if ((toolName !== 'write' && toolName !== 'edit') || !planPath || typeof input?.path !== 'string' || !input.path.trim()) return false;
  // Pi rewrites these spellings before opening the file, so the checked path might differ.
  if (/^(?:@|file:\/\/)|[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(input.path)) return false;
  const target = expandPath(input.path, cwd);
  if (target !== resolve(planPath)) return false;
  const parent = lstatSync(dirname(target), { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) return false;
  const file = lstatSync(target, { throwIfNoEntry: false });
  return !file || (file.isFile() && file.nlink === 1);
}

export function createPermissionGuard({ getMode, confirm, config, getPlanPath, cwd = process.cwd() }) {
  const allowed = new Set();
  let approvals = Promise.resolve();
  return ({ toolName, input }) => {
    const actions = Object.hasOwn(readActions, toolName) ? readActions[toolName] : undefined;
    if (readTools.includes(toolName) || toolName === 'darwin_tea' || toolName === 'notify_main' || toolName === 'darwin_steps' || actions?.includes(input.action)) return;
    if (toolName === 'darwin_subagent') {
      if (['list', 'status', 'wait', 'abort', 'send'].includes(input.action)) return;
      const specs = input.action === 'connect' ? [input] : input.tasks?.map(spec => ({ ...input, ...spec })) ?? [input];
      if (!specs.some(spec => resolveSubagentProfile(spec, config).mode === 'write')) return;
    }
    const isEdit = toolName === 'write' || toolName === 'edit';
    const key = actions ? `${toolName}:${input.action}` : toolName;
    const check = async () => {
      const mode = getMode();
      if (mode === 'plan') {
        const planPath = getPlanPath?.();
        if (isPlanFileTarget(toolName, input, planPath, cwd)) {
          mkdirSync(dirname(planPath), { recursive: true, mode: 0o700 });
          return;
        }
        return { block: true, reason: planPath
          ? `当前为 Plan 规划模式，仅允许写入计划文件（${planPath}）；输入 /plan 或按 Shift+Tab 退出后再修改其他文件或执行命令。`
          : '当前为 Plan 只读规划模式，输入 /plan 或按 Shift+Tab 退出后再修改。' };
      }
      if (mode === 'full-auto' || mode === 'auto-edit' && isEdit || allowed.has(key)) return;
      switch ((await confirm({ toolName, input }))?.trim().toLowerCase()) {
        case 'y': return;
        case 'a':
          allowed.add(key);
          return;
        default: return { block: true, reason: '用户取消了该操作。' };
      }
    };
    // Pi can dispatch multiple tool calls before the first approval is answered.
    const decision = approvals.then(check);
    approvals = decision.then(() => {}, () => {});
    return decision;
  };
}

function selectModel(modelRegistry, spec) {
  const models = modelRegistry.getAvailable();
  if (!models.length) throw new Error(noModels);
  if (spec === undefined) return models[0];
  const label = typeof spec === 'string' ? spec : `${spec.provider}/${spec.id}`;
  const model = models.find(model => `${model.provider}/${model.id}` === label);
  if (!model) throw new Error(`模型 ${label} 不可用。请检查模型名称和凭据，或运行 darwin setup。`);
  return model;
}

async function runDarwinTea(options, { question, perspectives, signal, onProgress }) {
  const report = await runTea({
    question, cwd: options.cwd, signal, onProgress,
    perspectives: perspectives?.map(name => ({ name, focus: name })),
    async createSession({ systemPrompt }) {
      const { session, dispose } = await createDarwinSession({ ...options, readOnly: true, systemPrompt });
      return { prompt: text => session.prompt(text), getLastAssistantText: () => session.getLastAssistantText(), dispose };
    },
  });
  if (!signal?.aborted && report.perspectives.every(perspective => !perspective.round1)) {
    throw new Error([...new Set(report.perspectives.map(perspective => perspective.error))].join('\n') || '茶话未收到任何观点。');
  }
  return report;
}

function readSubagentManifest(path) {
  try {
    const records = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(records) ? records : [];
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
    throw error;
  }
}

function writeSubagentManifest(path, records) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(records), { mode: 0o600 });
}

export async function createDarwinSession({
  cwd, config, stateDir, projectId, mode, modelSpec, resumeId, continueLast, thinkingLevel, speed,
  sessionDir: customSessionDir, sessionFile,
  readOnly = false, allowSubagents = !readOnly, confirm = async () => 'n', onEvent, env = process.env, systemPrompt,
  notifyMain, onStepsUpdate, onSubagentEvent, onSubagentChange, onSubagentComplete, onSubagentNotifyMain, getSessionRooms,
  getAllowedRoomIds, onRoomStarted, getVisionConfig, getToolModel,
  externalAgentFactory = createExternalAgentSession,
}) {
  mode = mode ?? config?.defaultMode ?? 'auto-edit';
  if (!PERMISSIONS.includes(mode)) throw new Error(`权限模式须为 ${PERMISSIONS.join(' / ')}。`);
  const getMode = () => readOnly ? 'plan' : mode;
  const setMode = next => { mode = next; onEvent?.({ type: 'permission_mode_change' }); };
  let planPath;
  const guard = createPermissionGuard({ getMode, confirm, config, getPlanPath: () => planPath, cwd });
  const skills = loadDarwinSkills({ cwd });
  const basePrompt = buildDarwinSystemPrompt({ cwd, stateDir, config, projectId, skills });
  let session, sessionManager, trace, currentSpeed, disposing = false;
  let toolOutputsClearedThrough = null;
  let toolOutputsArchivePath = null;
  const traceSecrets = new Set();
  const toolStarts = new Map();
  function recordToolEvent(view, event) {
    if (!trace || !['tool_execution_start', 'tool_execution_end'].includes(event.type)) return;
    const key = `${view}:${event.toolCallId}`;
    const now = performance.now();
    const toolName = clipTrace(event.toolName, 400, traceSecrets);
    if (event.type === 'tool_execution_start') {
      toolStarts.set(key, now);
      trace.record({ type: 'tool_start', view, toolName, argsPreview: clipTrace(event.args, 240, traceSecrets) });
    } else {
      const durationMs = typeof event.durationMs === 'number' ? Math.round(event.durationMs) : Math.round(now - (toolStarts.get(key) ?? now));
      toolStarts.delete(key);
      trace.record({ type: 'tool_end', view, toolName, durationMs, isError: Boolean(event.isError),
        resultPreview: clipTrace(event.result, 240, traceSecrets) });
    }
  }
  const services = await createAgentSessionServices({
    cwd, resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true,
      systemPrompt: basePrompt,
      appendSystemPrompt: systemPrompt ? [systemPrompt] : [],
      extensionFactories: [pi => {
        pi.on('message_end', ({ message }) => {
          if (message.role !== 'assistant' || message.stopReason !== 'error' || message.errorMessage !== malformedSse
            || !['openai-responses', 'openai-completions'].includes(message.api)) return;
          return { message: { ...message, errorMessage: interruptedSse,
            content: message.content.filter(block => block.type !== 'toolCall') } };
        });
        pi.on('tool_call', async event => {
          const decision = await guard(event);
          if (decision?.block) trace?.record({ type: 'tool_guard', view: 'main',
            toolName: clipTrace(event.toolName, 400, traceSecrets), blocked: true, reason: decision.reason,
            argsPreview: clipTrace(event.input, 200, traceSecrets) });
          return decision;
        });
        pi.on('context', ({ messages }) => {
          let current = applyToolOutputsCleared(messages, toolOutputsClearedThrough);
          let changed = current !== messages;
          const visionCfg = getVisionConfig?.() ?? null;
          if (shouldProxyVision(session?.model, visionCfg)) {
            const stripped = stripImageBlocksFromMessages(current);
            if (stripped.changed) {
              current = stripped.messages;
              changed = true;
            }
          }
          return changed ? { messages: current } : undefined;
        });
        pi.on('session_compact', ({ compactionEntry }) => {
          const contextWindow = session?.model?.contextWindow;
          const reserveTokens = session?.settingsManager?.getCompactionSettings?.(session.model)?.reserveTokens ?? 0;
          const targetLimit = Number.isFinite(contextWindow) && contextWindow > reserveTokens
            ? contextWindow - reserveTokens
            : contextWindow;
          const protectTokens = toolOutputProtectTokens(targetLimit);
          const cleared = clearOldToolOutputs(session?.messages ?? [], protectTokens, {
            previousThrough: toolOutputsClearedThrough,
          });
          if (!cleared.through || cleared.through === toolOutputsClearedThrough) return;
          let archivePath = null;
          if (!readOnly && stateDir && session?.sessionId && cleared.originals.length) {
            const safeId = String(compactionEntry?.id || randomUUID()).replace(/[^a-zA-Z0-9._-]/g, '_');
            archivePath = join(stateDir, 'cli-tool-archives', session.sessionId, `${safeId}.json`);
            mkdirSync(dirname(archivePath), { recursive: true, mode: 0o700 });
            writeFileSync(archivePath, JSON.stringify({
              through: cleared.through,
              savedTokens: cleared.savedTokens,
              archivedAt: new Date().toISOString(),
              originals: cleared.originals,
            }, null, 2) + '\n', { mode: 0o600 });
          }
          toolOutputsClearedThrough = cleared.through;
          if (archivePath) toolOutputsArchivePath = archivePath;
          sessionManager?.appendCustomEntry?.(TOOL_OUTPUTS_CLEARED_KEY, {
            through: cleared.through,
            savedTokens: cleared.savedTokens,
            clearedCount: cleared.originals.length,
            ...(archivePath ? { archivePath } : {}),
          });
          trace?.record?.({
            type: 'tool_outputs_cleared',
            view: 'main',
            through: cleared.through,
            savedTokens: cleared.savedTokens,
            clearedCount: cleared.originals.length,
            ...(archivePath ? { archivePath } : {}),
          });
        });
        pi.on('tool_result', async (event, ctx) => {
          if (event.isError || !Array.isArray(event.content)) return;
          const imageBlocks = event.content.filter(part => part?.type === 'image' && part.data && part.mimeType);
          if (!imageBlocks.length) return;
          const visionCfg = getVisionConfig?.() ?? null;
          if (!shouldProxyVision(session?.model, visionCfg)) return;
          const visionSpec = visionCfg.visionModel;
          const textParts = event.content
            .filter(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())
            .map(part => part.text.trim())
            .join('\n');
          const name = typeof event.input?.path === 'string' && event.input.path.trim() ? basename(event.input.path.trim()) : 'image';
          try {
            const { description } = await describeImagesWithVision({
              modelRegistry,
              visionModelSpec: visionSpec,
              images: imageBlocks,
              names: [name],
              userPrompt: `Describe this image file (${name}) read by the assistant in full factual detail.`,
              signal: ctx?.signal,
              trace,
            });
            const block = formatVisionContextBlock({ visionModelSpec: visionSpec, names: [name], description });
            return { content: [{ type: 'text', text: [textParts, block].filter(Boolean).join('\n\n') }] };
          } catch (error) {
            if (error?.name === 'AbortError' || ctx?.signal?.aborted) throw error;
            return {
              content: [{ type: 'text', text: [textParts, `[Vision model ${visionSpec} failed: ${error.message}]`].filter(Boolean).join('\n\n') }],
              isError: true,
            };
          }
        });
        pi.on('before_provider_request', event => {
          const tier = resolveServiceTier({ speed: currentSpeed, model: session?.model, config });
          const payload = tier && event.payload && Object.getPrototypeOf(event.payload) === Object.prototype
            ? { ...event.payload, service_tier: tier } : undefined;
          trace?.record({ type: 'provider_request', view: 'main', provider: session?.model?.provider, model: session?.model?.id,
            thinkingLevel: session?.thinkingLevel, speed: currentSpeed, serviceTier: (payload ?? event.payload)?.service_tier,
            toolCount: Array.isArray(event.payload?.tools) ? event.payload.tools.length : 0 });
          return payload;
        });
        pi.on('after_provider_response', event => {
          const retryAfter = event.headers['retry-after'];
          trace?.record({ type: 'provider_response', view: 'main', provider: session?.model?.provider, model: session?.model?.id,
            status: event.status, retryAfter: retryAfter && clipTrace(retryAfter, 120, traceSecrets) });
        });
        pi.on('before_agent_start', () => {
          const activeModel = session?.model ? `${session.model.provider}/${session.model.id}` : '未指定';
          const current = getMode();
          const extra = [systemPrompt, `当前运行时：Darwin（达尔文） · 当前模型：${activeModel} · 权限模式：${current}`];
          if (planPath && current === 'plan') {
            extra.push(planModeGuidance(planPath));
          } else if (planPath && existsSync(planPath)) {
            extra.push(`本会话已有计划文件：${planPath}（可直接 read 核对或使用 /exec 按计划执行）。`);
          }
          const visionCfg = getVisionConfig?.() ?? null;
          if (shouldProxyVision(session?.model, visionCfg)) {
            extra.push(`视觉代理模型（眼睛）：${visionCfg.visionModel}（用户附带的图片或 read 工具读取的图片会自动交由该模型转为文字描述供你分析）。`);
          }
          const sessionRooms = getSessionRooms?.() ?? [];
          if (sessionRooms.length) {
            const lines = sessionRooms.map((room, i) => `- ${i === sessionRooms.length - 1 ? '[当前关联] ' : ''}deliveryId=${room.deliveryId} · 标题：「${room.title}」 · 状态：${roomStateLabel(room.state)}`);
            extra.push([
              '本 CLI 会话已关联的小黑屋：',
              ...lines,
              '当用户提到“小黑屋 / 房间 / 里面的内容或结论”且未明确指定其他房间时，必须优先直接调用 darwin_room(action="status", deliveryId="本会话当前关联的 deliveryId") 读取本会话关联的小黑屋，不要去读其他历史无关房间。',
            ].join('\n'));
          }
          return { systemPrompt: `${basePrompt}\n\n${extra.filter(Boolean).join('\n\n')}` };
        });
      }],
    },
  });
  const diagnostics = services.diagnostics ?? [];
  const modelRegistry = new ModelRegistry(services.modelRuntime);
  registerDarwinProviders(modelRegistry, config, env);
  await modelRegistry.refresh({ allowNetwork: false });
  const magpieDefault = config.magpieDefaultModel;
  const overlayModel = modelSpec === undefined && magpieDefault
    ? modelRegistry.getAvailable().find(item => item.provider === magpieDefault.provider && item.id === magpieDefault.id)
    : undefined;
  const model = overlayModel ?? selectModel(modelRegistry, modelSpec ?? config.defaultModel);
  const isMagpie = Object.hasOwn(config.magpieProviders ?? {}, model.provider);
  const configuredModel = isMagpie ? undefined : config.modelProviders?.[model.provider]?.models?.find(item => item.id === model.id);
  const configuredThinking = thinkingLevel ?? configuredModel?.defaultThinking ?? config?.defaultThinking;
  if (configuredThinking !== undefined && !THINKING_LEVELS.includes(configuredThinking)) {
    throw new Error(`思考深度须为 ${THINKING_LEVELS.join(' / ')}。`);
  }
  currentSpeed = speed ?? configuredModel?.defaultSpeed ?? configuredModel?.serviceTier ?? config?.defaultSpeed ?? 'default';
  if (!SPEED_TIERS.includes(currentSpeed)) throw new Error(`速度档位须为 ${SPEED_TIERS.join(' / ')}。`);
  const getSpeed = () => currentSpeed;
  const setSpeed = next => {
    if (!SPEED_TIERS.includes(next)) throw new Error(`速度档位须为 ${SPEED_TIERS.join(' / ')}。`);
    currentSpeed = next;
    onEvent?.({ type: 'speed_change' });
  };

  const sessionDir = join(stateDir, 'cli-sessions');
  let previous;
  if (resumeId || continueLast) {
    const sessions = await SessionManager.list(cwd, sessionDir);
    previous = resumeId ? resolveResumeSession(sessions, resumeId) : sessions[0];
  }
  const hasSessionFile = sessionFile && existsSync(sessionFile);
  const initialThinking = configuredThinking ?? (!previous && !hasSessionFile && !isMagpie && Object.hasOwn(config.modelProviders ?? {}, model.provider) ? 'off' : undefined);
  sessionManager = hasSessionFile ? SessionManager.open(sessionFile, customSessionDir ?? sessionDir)
    : customSessionDir ? SessionManager.create(cwd, customSessionDir)
      : readOnly ? SessionManager.inMemory(cwd) : previous
        ? SessionManager.open(previous.path, sessionDir) : SessionManager.create(cwd, sessionDir);
  for (const entry of sessionManager.getBranch?.() ?? []) {
    if (entry?.type === 'custom' && entry.customType === TOOL_OUTPUTS_CLEARED_KEY && typeof entry.data?.through === 'string') {
      toolOutputsClearedThrough = entry.data.through;
      toolOutputsArchivePath = typeof entry.data.archivePath === 'string' ? entry.data.archivePath : null;
    }
  }
  let currentGoal = restoreGoalFromSessionManager(sessionManager);
  const getGoal = () => currentGoal ? { ...currentGoal } : null;
  const setGoal = nextGoal => {
    currentGoal = nextGoal ? { ...nextGoal } : null;
    persistGoalEntry(sessionManager, currentGoal);
    onEvent?.({ type: 'goal_change', goal: currentGoal });
    return currentGoal ? { ...currentGoal } : null;
  };
  const runTea = readOnly ? undefined : args => runDarwinTea({ cwd, config, stateDir, projectId, env,
    modelSpec: `${session.model.provider}/${session.model.id}` }, args);
  const persistSubagents = () => {
    if (!disposing && allowSubagents && !readOnly && session?.sessionId) {
      writeSubagentManifest(join(stateDir, 'cli-subagents', `${session.sessionId}.json`), subagents.exportRecords());
    }
  };
  const subagents = allowSubagents ? new SubagentManager({
    cwd, onComplete: onSubagentComplete, onNotifyMain: onSubagentNotifyMain,
    onEvent(view, event) {
      recordToolEvent(view, event);
      onSubagentEvent?.(view, event);
    },
    onChange(...args) {
      persistSubagents();
      onSubagentChange?.(...args);
    },
    async createSession({ cwd, agent, mode, readOnly, modelSpec, reasoningEffort, serviceTier, sessionId, sessionFile, systemPrompt, onEvent, notifyMain }) {
      if (agent && agent !== 'darwin') {
        return externalAgentFactory({ agent, cwd, mode, model: modelSpec, reasoningEffort, serviceTier, sessionId,
          bin: config?.[`${agent}Bin`], env, onEvent });
      }
      const currentModel = `${session.model.provider}/${session.model.id}`;
      const child = await createDarwinSession({ cwd, config, stateDir, projectId, env, readOnly,
        mode: readOnly ? 'plan' : 'full-auto', modelSpec: modelSpec ?? currentModel, allowSubagents: false, systemPrompt,
        thinkingLevel: reasoningEffort ?? session.thinkingLevel, speed: serviceTier ?? currentSpeed, onEvent, notifyMain,
        getVisionConfig, getToolModel, sessionDir: join(stateDir, 'cli-subagents', session.sessionId), sessionFile });
      return {
        prompt: text => child.session.prompt(text, { expandPromptTemplates: false }),
        steer: text => child.session.prompt(text, { streamingBehavior: 'steer', expandPromptTemplates: false }),
        abort: () => child.session.abort(), getLastAssistantText: () => child.session.getLastAssistantText(),
        get sessionFile() { return child.session.sessionFile; },
        get isStreaming() { return child.session.isStreaming; }, dispose: () => child.dispose(),
      };
    },
  }) : undefined;
  const runSubagent = subagents ? async args => {
    const { agentId, message, background, signal, wait } = args;
    const action = args.action ?? (agentId && message ? 'send' : 'spawn');
    switch (action) {
      case 'spawn': {
        const { tasks, action: _a, background: _b, signal: _s, wait: _w, task: _t, ...shared } = args;
        const specs = tasks ? { tasks: tasks.map(spec => resolveSubagentProfile({ ...shared, ...spec }, config)) } : resolveSubagentProfile(args, config);
        const out = await subagents.spawn(specs, { background, signal });
        if (background) onSubagentChange?.(out.agents);
        return out;
      }
      case 'connect': {
        const resolved = resolveSubagentProfile(args, config);
        let agent = await subagents.attach(resolved, { cwd: args.cwd ?? cwd });
        if (args.task || message) agent = await subagents.send(agent.id, args.task || message, { wait: wait !== false });
        return { agent, markdown: [`已连接 ${agent.agent} 会话（${[agent.id, agent.externalSessionId].filter(Boolean).join(' · ')}）。`,
          agent.error || agent.lastOutput].filter(Boolean).join('\n\n') };
      }
      case 'send': {
        const agent = await subagents.send(agentId, message, { wait });
        return { agent, markdown: [`已向子代理 ${agent.role}（${agent.id}）发送消息。`,
          wait && agent.status !== 'running' ? agent.error || agent.lastOutput : ''].filter(Boolean).join('\n\n') };
      }
      case 'list': {
        const agents = subagents.list();
        return { agents, markdown: agents.map(a => '- ' + [a.id, a.role, a.agent, a.externalSessionId, a.status].filter(Boolean).join(' · ')).join('\n') || '当前没有子代理。' };
      }
      case 'wait': return subagents.wait(args.agentIds ?? (agentId ? [agentId] : undefined), { signal });
      case 'status':
      case 'abort': {
        const agent = subagents.get(agentId);
        if (!agent) throw new Error(`找不到唯一的子代理：${agentId}`);
        if (action === 'status') return { agent, markdown: `${[agent.id, agent.role, agent.agent, agent.externalSessionId, agent.status].filter(Boolean).join(' · ')}\n${agent.error || agent.lastOutput}` };
        await subagents.abort(agent.id);
        return { agent: subagents.get(agent.id), markdown: `已请求中止子代理 ${agent.role}（${agent.id}）。` };
      }
    }
  } : undefined;
  const hindsight = new HindsightMemory({ config, env });
  const workbenchClient = createWorkbenchClient(stateDir);
  const customTools = createDarwinTools({
    cwd, config, stateDir, projectId, hindsight, runTea, runSubagent, notifyMain, onStepsUpdate, workbenchClient,
    getDefaultRoomId: () => getSessionRooms?.().at(-1)?.deliveryId,
    getAllowedRoomIds: getAllowedRoomIds ?? (getSessionRooms ? () => new Set((getSessionRooms() ?? []).map(r => r.deliveryId)) : undefined),
    onRoomStarted,
  });
  const mcp = await openDarwinMcp(config);
  try {
    const darwinTools = [...customTools, ...mcp.tools];
    ({ session } = await createAgentSessionFromServices({
      services, sessionManager, model, thinkingLevel: initialThinking, customTools: darwinTools,
      tools: [...readTools, ...(readOnly ? [] : ['write', 'edit', 'bash']), ...darwinTools.map(tool => tool.name)],
      sessionStartEvent: { type: 'session_start', reason: previous || hasSessionFile ? 'resume' : 'startup' },
    }));
    await session.bindExtensions({});
    if (!readOnly && session.sessionId) {
      planPath = join(stateDir, 'cli-plans', `${session.sessionId}.md`);
      trace = createTraceLogger({ stateDir, sessionId: session.sessionId });
      for (const [name, value] of Object.entries(env)) {
        if (value && value.length >= 6 && /(?:^|_)(?:key|token|secret|password|passwd|credentials?|authorization|cookie)(?:_|$)/i.test(name)) {
          traceSecrets.add(value);
        }
      }
      for (const provider of [...Object.values(config.modelProviders ?? {}), ...Object.values(config.magpieProviders ?? {})]) {
        const key = provider.apiKey ?? env[provider.apiKeyEnv];
        if (key && key.length >= 6) traceSecrets.add(key);
      }
      for (const d of diagnostics) {
        if (d.type === 'warning' || d.type === 'error') trace.record({ type: 'diagnostic', view: 'main', level: d.type,
          message: clipTrace(d.message, 300, traceSecrets) });
      }
      session.subscribe(event => {
        recordToolEvent('main', event);
        if (event.type === 'agent_settled' && event.aborted) trace.record({ type: 'turn_aborted', view: 'main' });
        if (event.type !== 'message_end' || event.message?.role !== 'assistant') return;
        const { content = [], model, stopReason, rawStopReason, errorMessage, usage, diagnostics } = event.message;
        const toolNames = content.filter(block => block.type === 'toolCall').map(block => clipTrace(block.name, 400, traceSecrets));
        const textLength = content.reduce((length, block) => length + (block.type === 'text' ? block.text.length : 0), 0);
        const diagnosticMessages = Array.isArray(diagnostics) && diagnostics.length
          ? diagnostics.map(({ type, error }) => clipTrace(error?.message ? `${type}: ${error.message}` : type, 300, traceSecrets)) : undefined;
        trace.record({ type: 'assistant_turn', view: 'main', model, stopReason, usage, textLength,
          rawStopReason: rawStopReason && clipTrace(rawStopReason, 120, traceSecrets), diagnostics: diagnosticMessages,
          toolCallCount: toolNames.length, toolNames, errorMessage: errorMessage && clipTrace(errorMessage, 400, traceSecrets) });
      });
    }
    if (onEvent) session.subscribe(onEvent);
    if (previous && subagents) {
      const records = readSubagentManifest(join(stateDir, 'cli-subagents', `${session.sessionId}.json`));
      if (records.length) subagents.restore(records);
    }
    return {
      session, modelRegistry, mcp, subagents, workbenchClient, skillCount: skills.length, getMode, setMode, getSpeed, setSpeed, guard, runTea,
      tracePath: trace?.path, trace, planPath, diagnostics,
      describeImages: args => describeImagesWithVision({ modelRegistry, visionModelSpec: getVisionConfig?.()?.visionModel, trace, ...args }),
      resolveToolModel: () => resolveEffectiveToolModel(modelRegistry, getToolModel?.()),
      runToolTask: args => runToolModelTask({ modelRegistry, toolModelSpec: getToolModel?.(), trace, ...args }),
      evaluateToolVerdict: args => evaluateWithToolModel({ modelRegistry, toolModelSpec: getToolModel?.(), trace, ...args }),
      getToolClearingState: () => ({ through: toolOutputsClearedThrough, archivePath: toolOutputsArchivePath }),
      getGoal,
      setGoal,
      async dispose() {
        disposing = true;
        try { await subagents?.disposeAll(); }
        finally { try { session.dispose(); } finally { await mcp.close(); } }
      },
    };
  } catch (error) {
    session?.dispose();
    await mcp.close();
    throw error;
  }
}

const altUsage = '用法：alt [list [关键词] | add <主题> <未选方案> | reopen <id> [备注] | adopt <id> [备注]]';
function alt(args, { cwd, config, stateDir, projectId, env }) {
  const [action = 'list', ...values] = args;
  const store = { storePath: defaultHistoryPath({ stateDir, cwd }), project: projectId };
  let items;
  switch (action) {
    case 'list':
      items = listAlternatives({ ...store, query: values.join(' ') });
      break;
    case 'add':
      if (values.length !== 2) throw new Error(altUsage);
      items = [recordAlternative({ ...store, topic: values[0], alternative: values[1], hindsight: new HindsightMemory({ config, env }) })];
      break;
    case 'reopen':
    case 'adopt': {
      const [id, ...note] = values;
      if (!id) throw new Error(altUsage);
      if (!listAlternatives(store).some(item => item.id === id)) throw new Error(`当前项目找不到未发生的历史记录：${id}`);
      items = [updateAlternative({ storePath: store.storePath, id, status: action === 'reopen' ? 'reopened' : 'adopted',
        note: note.length ? note.join(' ') : undefined })];
      break;
    }
    default: throw new Error(altUsage);
  }
  return formatAlternativesMarkdown(items) || '没有匹配的未发生的历史记录。';
}

export function runStandaloneAltCli(args, configPath, cwd) {
  console.log(alt(args, { cwd, ...loadRuntimeConfig(configPath, cwd) }));
}

export async function runStandaloneTeaCli(args, configPath, cwd) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  try {
    const report = await runDarwinTea({ cwd, ...loadRuntimeConfig(configPath, cwd) }, {
      question: args.join(' '), signal: controller.signal,
    });
    console.log(report.markdown);
  } finally { process.off('SIGINT', interrupt); }
}

export function fixPrompt(target) {
  if (!target.trim()) throw new Error('用法：darwin fix <#编号或描述>');
  return `快修目标：${target}。若为 Issue 编号，先用 darwin_issues 查看详情。核对现状，做最小修复，运行相关验证并报告结果。不要提交、推送或修改 Issue。`;
}

export function formatSessionTime(value, now = new Date(), language = DEFAULT_LANGUAGE) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  const t = uiText(language);
  const year = date.getFullYear();
  const time = [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':');
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(year, date.getMonth(), date.getDate());
  const days = Math.round((today - day) / 86_400_000);
  if (days === 0) return t.resumeToday(time);
  if (days === 1) return t.resumeYesterday(time);
  const monthDay = [date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  return `${year === now.getFullYear() ? '' : String(year).padStart(4, '0') + '-'}${monthDay} ${time}`;
}

const uuidV7Re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function shortSessionId(id) {
  const value = String(id ?? '').trim();
  if (value.length <= 8) return value;
  return uuidV7Re.test(value) ? value.slice(-8) : value.slice(0, 8);
}

export function resolveResumeSession(sessions, query) {
  const target = String(query ?? '').trim();
  if (!target) throw new Error('请指定要恢复的会话 ID 或简写。');
  const exact = sessions.find(item => item.id === target);
  if (exact) return exact;
  const lower = target.toLowerCase();
  const matches = sessions.filter(item => typeof item?.id === 'string' &&
    (item.id.toLowerCase().startsWith(lower) || item.id.toLowerCase().endsWith(lower)));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const preview = matches.slice(0, 3).map(item => item.id).join('、');
    throw new Error(`会话简写 ${target} 匹配到多个会话（${preview}），请提供更长的 ID。`);
  }
  throw new Error(`当前目录找不到会话 ${target}。`);
}

export function formatResumeSession(info, { currentId, now = new Date(), language = DEFAULT_LANGUAGE } = {}) {
  const t = uiText(language);
  const id = info?.id ?? '';
  const shortId = shortSessionId(id);
  const title = String(info?.name || info?.firstMessage || '').replace(/\s+/g, ' ').trim() || shortId || t.resumeUntitled;
  const time = formatSessionTime(info?.modified ?? info?.created, now, language);
  const count = Number.isFinite(info?.messageCount) && info.messageCount > 0 ? t.resumeMsgs(info.messageCount) : '';
  const description = [time, count, shortId].filter(Boolean).join(' · ');
  const badge = currentId && id === currentId ? t.resumeCurrentBadge : undefined;
  return { value: id, label: title, description, badge, searchText: id };
}

export function listProjectFiles(cwd) {
  const git = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd, encoding: 'utf8', timeout: 1500 });
  if (git.status === 0) return git.stdout.split('\0', 2000).filter(Boolean);

  const paths = [];
  function walk(dir, depth) {
    for (const entry of readdirSync(join(cwd, dir), { withFileTypes: true })) {
      if (paths.length === 2000) return;
      if (['.git', 'node_modules', 'dist'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isFile()) paths.push(path);
      else if (entry.isDirectory() && depth < 4) walk(path, depth + 1);
    }
  }
  walk('', 1);
  return paths;
}

export function formatApprovalPreview(toolName, args, config) {
  const path = args.path ?? args.file_path;
  switch (toolName) {
    case 'bash': return `$ ${args.command}`;
    case 'edit': {
      const edits = args.edits ?? [args];
      const before = edits.flatMap(edit => edit.oldText.split(/\r?\n/));
      const after = edits.flatMap(edit => edit.newText.split(/\r?\n/));
      return [path, ...before.slice(0, 2).map(line => `- ${line}`), ...after.slice(0, 2).map(line => `+ ${line}`),
        ...(before.length > 2 || after.length > 2 ? ['…'] : [])].join('\n');
    }
    case 'write': {
      const lines = args.content ? args.content.replace(/\r?\n$/, '').split(/\r?\n/) : [];
      return [path, `${lines.length} 行`, ...lines.slice(0, 3), ...(lines.length > 3 ? ['…'] : [])].join('\n');
    }
    case 'darwin_subagent': {
      const action = args.action ?? (args.agentId && args.message ? 'send' : 'spawn');
      if (action === 'connect') {
        const spec = config ? resolveSubagentProfile(args, config) : args;
        return [action, spec.profile, spec.agent, spec.mode, spec.sessionId, args.task || args.message].filter(Boolean).join(' · ').slice(0, 500);
      }
      if (action !== 'spawn') return [action, args.agentId ?? args.agentIds?.join(', '), args.message].filter(Boolean).join(' · ').slice(0, 500);
      return (args.tasks?.map(spec => ({ ...args, ...spec })) ?? [args]).map((spec, index) => {
        const { role, profile, agent, mode = profile ? undefined : 'read', sessionId, task } = config ? resolveSubagentProfile(spec, config) : spec;
        const summary = (task ?? '').replace(/\s+/g, ' ').trim();
        return [`${role ?? `子代理 #${index + 1}`}${mode ? ` (${mode})` : ''}`, profile, agent === 'darwin' ? '' : agent, sessionId,
          summary.length > 80 ? summary.slice(0, 79) + '…' : summary].filter(Boolean).join(' · ');
      }).join('\n');
    }
    case 'darwin_room': {
      const preview = [args.action, args.title ?? args.deliveryId, args.playbookId, args.templateId, args.body, args.acceptance, args.text].filter(Boolean).join(' · ');
      return preview.length > 500 ? preview.slice(0, 499) + '…' : preview;
    }
    default: {
      const preview = Object.entries(args).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' · ');
      return preview.length > 500 ? preview.slice(0, 499) + '…' : preview;
    }
  }
}

const formatClock = time => new Date(time).toTimeString().slice(0, 8);

function clipInline(text, limit) {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
}

function summarizeToolArgs(toolName, args) {
  let value;
  switch (toolName) {
    case 'read':
    case 'write':
    case 'edit': value = args.path ?? args.file_path; break;
    case 'bash': value = args.command; break;
    case 'grep':
    case 'find': value = args.pattern; break;
    case 'darwin_subagent': {
      const action = args.action ?? (args.agentId && args.message ? 'send' : 'spawn');
      const tasks = args.tasks ?? [args];
      value = action === 'spawn' ? [args.background ? '后台' : '', `${tasks.length} 个子代理`,
        ...tasks.flatMap(({ role, profile, agent, sessionId }) => [role, profile, agent, sessionId])].filter(Boolean).join(' · ')
        : formatApprovalPreview(toolName, args);
      break;
    }
    case 'darwin_room': value = [args.action, args.title ?? args.deliveryId].filter(Boolean).join(' · '); break;
    default:
      if (toolName.startsWith('darwin_')) value = args.question ?? args.title ?? [args.action, args.number].join(' ');
  }
  return clipInline(String(value ?? ''), 60);
}

function formatToolCommand(toolName, args) {
  if (toolName === 'bash') return String(args.command ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240);
  if (['read', 'write', 'edit'].includes(toolName)) return String(args.path ?? args.file_path ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return summarizeToolArgs(toolName, args);
}

function extractToolResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  if (typeof result.text === 'string') return result.text;
  return inspect(result, { depth: 2 });
}

export function summarizeToolResult(toolName, result, isError, { language = DEFAULT_LANGUAGE } = {}) {
  const isZh = normalizeLanguage(language) === 'zh';
  const text = stripVTControlCharacters(extractToolResultText(result)).replace(/\r\n?/g, '\n').trimEnd();
  const lines = text.split('\n');
  const nonempty = lines.map(line => line.trim()).filter(Boolean);
  if (!nonempty.length) return { preview: isZh ? '（无输出）' : '(no output)', details: [] };
  let summary = nonempty[0], suffix = '';
  if (isError) {
    summary = nonempty.find(line => /\b(?:error|failed|fatal|denied|not found|timed out|aborted|exited with code)\b|错误|失败|拒绝|取消|超时/i.test(line)) ?? summary;
  } else if (toolName === 'bash') {
    if (nonempty.length > 2) {
      summary = nonempty.at(-1);
      suffix = isZh ? `（共 ${nonempty.length} 行）` : ` (${nonempty.length} lines)`;
    } else summary = nonempty.join(' · ');
  } else if (['grep', 'find', 'ls'].includes(toolName)) summary = isZh ? `${nonempty.length} 条 · ${summary}` : `${nonempty.length} items · ${summary}`;
  const chars = [...summary.replace(/\s+/g, ' ')];
  const max = 120 - suffix.length;
  const preview = (chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('')) + suffix;
  return { preview, details: [lines.slice(0, 24).join('\n')] };
}

function estimateReasoningTokens(text) {
  const source = String(text ?? '').trim();
  if (!source) return 0;
  let cjk = 0, other = 0;
  for (const ch of source) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80 && cp <= 0x9fff || cp >= 0xac00 && cp <= 0xd7a3 || cp >= 0xf900 && cp <= 0xfaff) cjk++;
    else if (!/\s/.test(ch)) other++;
  }
  return Math.max(1, Math.round(cjk + other / 4));
}

export function extractReplayEntries(messages = [], { language = DEFAULT_LANGUAGE } = {}) {
  const tr = uiText(language);
  const entries = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const parts = Array.isArray(message.content) ? message.content : null;
      const text = typeof message.content === 'string'
        ? message.content
        : (parts ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
      const cleaned = text.trim();
      if (!cleaned) continue;
      const skillMatch = /^请严格按照技能「([^」]+)」[\s\S]*?\n\n用户请求：([\s\S]*)$/.exec(cleaned);
      entries.push({ tone: 'user', text: skillMatch ? `/${skillMatch[1]} ${skillMatch[2].trim()}`.trim() : cleaned });
      const media = (parts ?? []).filter(part => part.type === 'image' || part.type === 'image_url');
      if (media.length) {
        entries.push({
          tone: 'attachment',
          attachments: media.map((part, i) => ({ name: tr.imageAttachment(i + 1), mimeType: part.mimeType || 'image' })),
          details: media.map((part, i) => `${i + 1}. ${tr.imageAttachment(i + 1)}${part.mimeType ? `  (${part.mimeType})` : ''}`),
        });
      }
    } else if (message.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: String(message.content ?? '') }];
      for (const part of blocks) {
        if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
          entries.push({
            tone: 'thinking',
            meta: { tokens: estimateReasoningTokens(part.thinking) },
            details: [part.thinking.trim()],
          });
        } else if (part.type === 'toolCall' && part.name && part.name !== 'darwin_steps') {
          const summary = summarizeToolArgs(part.name, part.arguments ?? {});
          entries.push({
            tone: 'tool',
            text: `✓ ${part.name}${summary ? '  ' + summary : ''}`,
            tool: { id: part.id ?? `${part.name}-${entries.length}`, status: 'done', label: part.name, summary, preview: '', startedAt: 0, finishedAt: 0 },
            details: [JSON.stringify(part.arguments ?? {}, null, 2)],
          });
        }
      }
      const reply = blocks.filter(part => part.type === 'text').map(part => part.text).join('').trim();
      if (reply) entries.push({ tone: 'assistant', text: reply });
    }
  }
  return entries;
}

export async function runDarwinCli({
  configPath, cwd = process.cwd(), mode, modelSpec, prompt, resumeId, continueLast, plain, thinkingLevel, speed,
  input = process.stdin, output = process.stdout, env = process.env, externalAgentFactory,
  goalEvalRetryDelay = evalRetryDelayMs,
} = {}) {
  const interactive = prompt === undefined && input.isTTY === true;
  if (!interactive && prompt === undefined) {
    const chunks = [];
    for await (const chunk of input) chunks.push(Buffer.from(chunk));
    prompt = Buffer.concat(chunks).toString('utf8');
  }
  if (!interactive && !prompt.trim()) throw new Error('请输入提示词，使用 -p <prompt> 或通过 stdin 传入。');

  const options = { cwd, env, modelSpec, externalAgentFactory, ...loadRuntimeConfig(configPath, cwd) };
  const sessionDir = join(options.stateDir, 'cli-sessions');
  const initialSettings = loadCliSettings(options.stateDir, options.config);
  let language = initialSettings.language;
  let visionModel = initialSettings.visionModel;
  let visionMode = initialSettings.visionMode;
  let nonVisionModels = initialSettings.nonVisionModels;
  let toolModel = initialSettings.toolModel;
  let statusLine = initialSettings.statusLine;
  let gitBranchCache = { value: '', expiresAt: 0 };
  const getVisionConfig = () => ({ visionModel, visionMode, nonVisionModels });
  const getToolModel = () => toolModel;
  const t = () => uiText(language);
  const inputEnded = new AbortController();
  const toolSummaries = new Map();
  const subToolSummaries = new Map();
  const commandRuns = new Map();
  const mountedRooms = new Map();
  const backgroundPending = new Set();
  const busyCommands = new Set();
  const queuedPrompts = [];
  const syncQueued = () => ui?.setHeader({ queued: queuedPrompts.map(item => item.display).filter(Boolean) });
  let active, ui, rl, turn, closed = false, wroteText = false;
  let activeView = 'main', wakeMain, roomSubscription = null;
  let sessionGen = 0, roomAbort = new AbortController();
  let pendingAfterTurn;
  let goalRetryTimer = null;
  let goalGeneration = 0;
  let thinkingTrack = null;
  const clearGoalRetryTimer = () => {
    if (goalRetryTimer) {
      clearTimeout(goalRetryTimer);
      goalRetryTimer = null;
    }
  };
  const formatRetryDelay = ms => {
    if (!Number.isFinite(ms) || ms <= 0) return '0s';
    if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
    if (ms >= 1000) return `${Math.round(ms / 1000)}s`;
    return `${Math.round(ms)}ms`;
  };
  const countTurnOutputTokens = messages => {
    let total = 0;
    for (const msg of messages ?? []) {
      if (msg?.role !== 'assistant' || !msg.usage) continue;
      const out = msg.usage.output ?? msg.usage.outputTokens ?? 0;
      if (Number.isFinite(out) && out > 0) total += out;
    }
    return total;
  };
  let currentSteps = [];
  let pickQueue = Promise.resolve();
  const pick = opts => (pickQueue = pickQueue.catch(() => {}).then(() => ui.pick(opts)));
  const show = (text, opts) => ui ? ui.append(text, { view: activeView, ...opts }) : output.write(text + '\n');
  const showError = error => ui ? show(error.message, { tone: 'error' }) : process.stderr.write(error.message + '\n');
  const applySteps = (steps, { view = 'main' } = {}) => {
    currentSteps = Array.isArray(steps) ? steps : [];
    ui?.setSteps(currentSteps, { view });
  };
  const syncStepsFromPlanFile = filePath => {
    if (!ui || !filePath || !existsSync(filePath)) return;
    try {
      const parsed = parsePlanSteps(readFileSync(filePath, 'utf8'));
      if (parsed.length) applySteps(parsed, { view: 'main' });
    } catch { /* Ignore unreadable plan file. */ }
  };
  const flushThinking = ({ content, usage } = {}) => {
    if (!thinkingTrack) return;
    const track = thinkingTrack;
    thinkingTrack = null;
    const durationMs = Math.max(0, Date.now() - track.startedAt);
    const body = typeof content === 'string' && content.trim() ? content.trim() : track.text.trim();
    const tokens = Number.isFinite(usage?.reasoningTokens) && usage.reasoningTokens > 0
      ? usage.reasoningTokens : estimateReasoningTokens(body);
    ui?.appendThinking({ durationMs, tokens, text: body, view: 'main' });
  };

  function hasAuxViews() {
    return Boolean(active?.subagents?.list().length || commandRuns.size || mountedRooms.size);
  }

  function formatCompactTokens(value) {
    if (!Number.isFinite(value) || value < 0) return '';
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
    return String(Math.round(value));
  }

  function currentGitBranch() {
    const now = Date.now();
    if (now < gitBranchCache.expiresAt) return gitBranchCache.value;
    let branch = '';
    try {
      const res = spawnSync('git', ['--no-optional-locks', '-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
        timeout: 500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (res.status === 0) branch = String(res.stdout ?? '').trim();
      if (branch === 'HEAD') {
        const sha = spawnSync('git', ['--no-optional-locks', '-C', cwd, 'rev-parse', '--short', 'HEAD'], {
          encoding: 'utf8',
          timeout: 500,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (sha.status === 0) branch = String(sha.stdout ?? '').trim();
      }
    } catch { /* Not a Git repo or git unavailable. */ }
    gitBranchCache = { value: branch, expiresAt: now + 5_000 };
    return branch;
  }

  function updateHeader() {
    if (!ui) return;
    const tr = t();
    const { session } = active;
    const { provider, id } = session.model;
    const usage = session.getContextUsage?.();
    const percent = usage?.percent;
    const stats = typeof session.getSessionStats === 'function' ? session.getSessionStats() : null;
    const tags = [session.thinkingLevel && session.thinkingLevel !== 'off' ? session.thinkingLevel : '',
      active.getSpeed() !== 'default' ? active.getSpeed() : ''].filter(Boolean);
    const contextUsed = Number.isFinite(usage?.tokens) && Number.isFinite(usage?.contextWindow) && usage.contextWindow > 0
      ? `${formatCompactTokens(usage.tokens)}/${formatCompactTokens(usage.contextWindow)}` : '';
    const totalInputTokens = stats?.tokens ? formatCompactTokens(stats.tokens.input ?? 0) : '0';
    const totalOutputTokens = stats?.tokens ? formatCompactTokens(stats.tokens.output ?? 0) : '0';
    ui.setHeader({
      version: darwinVersion, cwd, sessionId: session.sessionId, language, statusLine,
      model: `${provider}/${id}${tags.length ? ` (${tags.join(' · ')})` : ''}`, mode: tr.modes[active.getMode()],
      canCyclePermission: true, context: percent == null ? '' : tr.context(Math.round(percent)),
      gitBranch: statusLine.includes('git-branch') ? currentGitBranch() : '',
      visionModel: visionModel ? shortModelName(visionModel) : '',
      speedTier: active.getSpeed(),
      contextUsed,
      totalInputTokens,
      totalOutputTokens,
      metaSummary: tr.metaSummary(active.skillCount, active.mcp.tools.length),
    });
  }

  function syncAgents(background = []) {
    for (const agent of background) backgroundPending.add(agent.id);
    const list = active?.subagents?.list() ?? [];
    if (!list.length && !commandRuns.size && !mountedRooms.size) {
      activeView = 'main';
      ui?.setActiveView('main');
      ui?.setHeader({ agents: [], activeAgentId: 'main' });
      return;
    }
    const tr = t();
    const runs = [...commandRuns.values()];
    const orderedRuns = [...runs.filter(run => run.status === 'running'), ...runs.filter(run => run.status !== 'running')];
    const agents = [{ id: 'main', label: tr.mainLabel, status: turn ? 'running' : 'idle' }, ...list.map(agent => ({
      id: agent.id, label: agent.agent && agent.agent !== 'darwin' ? `[${agent.agent}] ${agent.role}` : agent.role,
      meta: `${agent.mode === 'write' ? tr.writable : tr.readOnly} · ${(agent.durationMs / 1000).toFixed(1)}s`,
      status: agent.status === 'idle' ? 'done' : agent.status, startedAt: agent.startedAt, finishedAt: agent.finishedAt,
    })), ...[...mountedRooms.values()].map(room => {
      const working = ['active', 'running'].includes(room.state) && room.members.some(m => ['working', 'queued'].includes(m.state));
      const activityLabel = working && room.members.filter(m => m.state === 'working' && m.activity?.label)
        .map(m => `${m.name} · ${m.activity.label}`).join(language === 'zh' ? '、' : ', ');
      const status = room.hasError ? 'error'
        : room.state === 'completed' ? 'done'
        : working ? 'running'
        : 'idle';
      const meta = room.hasError ? tr.roomError(room.lastError)
        : room.unreadUserMentions > 0 ? tr.roomMention(room.unreadUserMentions)
        : activityLabel || tr.roomMembers(tr.roomStates[room.state] ?? String(room.state ?? tr.roomStates.unknown), room.members.length);
      return {
        id: room.viewId, kind: 'room', label: `${tr.roomPrefix} ${clipInline(room.title, 36)}`,
        meta, status, attention: room.hasError || room.unreadUserMentions > 0,
        startedAt: room.startedAt, finishedAt: room.finishedAt,
      };
    }), ...orderedRuns.map(run => ({
      id: run.id, kind: 'command', label: `[${formatClock(run.startedAt)}] ${clipInline(run.command, 48)}`,
      meta: run.status === 'running' ? tr.runningLabel : run.preview || (run.status === 'error' ? tr.failedLabel : tr.doneLabel),
      status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt,
    }))];
    ui?.setHeader({ agents, activeAgentId: activeView });
  }

  function stopRoomSubscription() {
    sessionGen++;
    roomAbort.abort();
    roomAbort = new AbortController();
    roomSubscription?.stop();
    roomSubscription = null;
  }

  function ensureRoomSubscription() {
    if (roomSubscription || !ui || !active?.workbenchClient?.subscribe || inputEnded.signal.aborted) return;
    const gen = sessionGen;
    roomSubscription = active.workbenchClient.subscribe(({ event, data }) => {
      if (closed || gen !== sessionGen) return;
      if (event === 'room_activity') {
        const entry = mountedRooms.get(`room:${data?.roomId}`);
        entry?.pendingActivity?.set(data.member, data.activity);
        const member = entry?.members.find(m => m.name === data.member);
        if (member) {
          member.activity = data.activity;
          syncAgents();
        }
        return;
      }
      if (event === 'reset' || !data?.deliveryId) {
        for (const entry of mountedRooms.values()) void syncRoom(entry, { gen });
        return;
      }
      const entry = mountedRooms.get(`room:${data.deliveryId}`);
      if (entry) void syncRoom(entry, { gen });
    }, { signal: AbortSignal.any([inputEnded.signal, roomAbort.signal]) });
  }

  function roomMessageTone(message) {
    if (isRoomFailureMessage(message)) return 'error';
    if (message?.senderKind === 'user' || message?.author === 'user') return 'user';
    if (message?.senderKind === 'system') return mentionsRoomUser(message) ? 'warn' : 'notice';
    return 'assistant';
  }

  async function fetchRoomUpdate(entry, { signal } = {}) {
    const client = active?.workbenchClient;
    if (!client) return null;
    const reqOpts = signal ? { signal } : undefined;
    const deliveryPath = `/api/deliveries/${encodeURIComponent(entry.deliveryId)}`;
    let executionMode = entry.executionMode;
    let deliveryTitle = entry.title;
    let deliveryState = entry.state;
    if (!executionMode) {
      const delivery = await client.get(deliveryPath, reqOpts);
      executionMode = delivery?.executionMode ?? 'room/v2';
      if (delivery?.title) deliveryTitle = delivery.title;
      if (delivery?.state) deliveryState = delivery.state;
    }
    const basePath = `${deliveryPath}/${executionMode === 'room/v2' ? 'room2' : 'room'}`;
    const query = entry.lastSeq > 0 ? `?afterSeq=${entry.lastSeq}` : '';
    const [room, firstPage] = await Promise.all([
      client.get(basePath, reqOpts),
      client.get(`${basePath}/messages${query}`, reqOpts),
    ]);
    let messages = Array.isArray(firstPage?.messages) ? [...firstPage.messages] : [];
    for (let page = firstPage; page?.nextCursor;) {
      page = await client.get(`${basePath}/messages?afterSeq=${page.nextCursor}`, reqOpts);
      if (Array.isArray(page?.messages)) messages.push(...page.messages);
    }
    return { room, messages, executionMode, deliveryTitle, deliveryState };
  }

  async function syncRoom(entry, { initial = false, gen = sessionGen } = {}) {
    const isStale = () => closed || gen !== sessionGen || mountedRooms.get(entry?.viewId) !== entry;
    if (!entry || isStale()) return;
    if (entry.syncing) {
      entry.resyncNeeded = true;
      return entry.syncing;
    }
    const signal = roomAbort.signal;
    entry.syncing = (async () => {
      // Activity can arrive after the status snapshot, while board pages are still loading.
      entry.pendingActivity = new Map();
      try {
        const snapshot = await fetchRoomUpdate(entry, { signal });
        if (!snapshot || isStale()) return;
        const { room, messages, executionMode, deliveryTitle, deliveryState } = snapshot;
        if (executionMode) entry.executionMode = executionMode;
        if (deliveryTitle) entry.title = deliveryTitle;
        if (deliveryState) entry.state = deliveryState;
        if (room?.title) entry.title = room.title;
        if (room?.state) entry.state = room.state;
        if (Array.isArray(room?.members)) {
          entry.members = room.members;
          for (const member of entry.members) {
            if (entry.pendingActivity.has(member.name)) member.activity = entry.pendingActivity.get(member.name);
          }
        }
        if (['completed', 'cancelled', 'failed', 'interrupted'].includes(entry.state)) entry.finishedAt ??= Date.now();
        else entry.finishedAt = undefined;
        if (!entry.headerShown) {
          entry.headerShown = true;
          const summary = formatRoomStatus(room, [], { url: entry.url, deliveryId: entry.deliveryId })
            .replace(/\n\n暂无公开板消息。$/, '');
          show(`${summary}\n${t().roomHint}`, { view: entry.viewId });
        }
        const incoming = messages.filter(msg => (msg?.seq ?? 0) > entry.lastSeq).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        for (const msg of incoming) {
          if (isStale()) return;
          if (typeof msg.seq === 'number') entry.lastSeq = msg.seq;
          show(formatRoomMessage(msg, entry.members), { view: entry.viewId, tone: roomMessageTone(msg) });
          const failed = isRoomFailureMessage(msg);
          const bodyPreview = clipInline(msg.body ?? msg.text ?? '', 120);
          if (failed) {
            entry.hasError = true;
            entry.lastError = clipInline(msg.body ?? msg.text ?? '', 60);
            if (!initial && activeView !== entry.viewId) {
              show(t().roomErrorAlert(entry.title, bodyPreview), { view: 'main', tone: 'error' });
            }
          } else if (msg.senderKind === 'member') {
            entry.hasError = false;
            entry.lastError = '';
          } else if (mentionsRoomUser(msg) && msg.senderKind !== 'user') {
            if (activeView !== entry.viewId) {
              entry.unreadUserMentions++;
              if (!initial) {
                show(t().roomMentionAlert(entry.title, bodyPreview), { view: 'main', tone: 'warn' });
              }
            }
          }
        }
        if (!isStale()) syncAgents();
      } catch (error) {
        if (isStale() || error?.name === 'AbortError' || signal.aborted) return;
        if (initial) throw error;
      } finally {
        entry.pendingActivity = null;
        entry.syncing = null;
        if (entry.resyncNeeded && !isStale()) {
          entry.resyncNeeded = false;
          void syncRoom(entry, { gen });
        }
      }
    })();
    return entry.syncing;
  }

  function persistSessionRooms() {
    const sid = active?.session?.sessionId;
    if (!sid) return;
    try {
      const records = [...mountedRooms.values()].map(({ deliveryId, title, executionMode, state, url }) => ({
        deliveryId, title, executionMode, state, url,
      }));
      writeSubagentManifest(join(options.stateDir, 'cli-rooms', `${sid}.json`), records);
    } catch { /* Non-fatal persistence failure. */ }
  }

  function ensureRoomEntry({ deliveryId, title, executionMode, state, url }, { moveToTail = true } = {}) {
    const viewId = `room:${deliveryId}`;
    let entry = mountedRooms.get(viewId);
    if (!entry) {
      entry = {
        viewId, deliveryId, title: title || deliveryId, executionMode, state: state || 'active',
        members: [], lastSeq: 0, hasError: false, lastError: '', unreadUserMentions: 0,
        url: url || (active?.workbenchClient?.origin ? `${active.workbenchClient.origin}/?delivery=${encodeURIComponent(deliveryId)}` : ''),
        startedAt: Date.now(), finishedAt: undefined, headerShown: false, syncing: null, resyncNeeded: false,
      };
      mountedRooms.set(viewId, entry);
    } else {
      if (title) entry.title = title;
      if (executionMode) entry.executionMode = executionMode;
      if (state) entry.state = state;
      if (url) entry.url = url;
      if (moveToTail) {
        mountedRooms.delete(viewId);
        mountedRooms.set(viewId, entry);
      }
    }
    return entry;
  }

  async function mountRoom({ deliveryId, title, executionMode, state, url }, { switchTo = true, banner, persist = true, pruneOnMissing = false } = {}) {
    const gen = sessionGen;
    const viewId = `room:${deliveryId}`;
    const entry = ensureRoomEntry({ deliveryId, title, executionMode, state, url }, { moveToTail: true });
    if (banner && ui) show(banner, { view: viewId });
    ensureRoomSubscription();
    if (persist) persistSessionRooms();
    if (switchTo && ui) selectAgent(viewId, { sync: false });
    else syncAgents();
    try {
      await syncRoom(entry, { initial: true, gen });
    } catch (error) {
      if (pruneOnMissing && error?.status === 404 && !closed && gen === sessionGen && mountedRooms.get(viewId) === entry) {
        mountedRooms.delete(viewId);
        ui?.removeView(viewId);
        if (activeView === viewId) activeView = 'main';
        syncAgents();
        persistSessionRooms();
        return null;
      }
    }
    if (closed || gen !== sessionGen || mountedRooms.get(viewId) !== entry) return null;
    if (persist) persistSessionRooms();
    return entry;
  }

  async function sendRoomMessage(viewId, text) {
    const entry = mountedRooms.get(viewId);
    if (!entry) throw new Error(`找不到小黑屋视图：${viewId}`);
    entry.hasError = false;
    entry.lastError = '';
    entry.unreadUserMentions = 0;
    const client = active.workbenchClient;
    const deliveryPath = `/api/deliveries/${encodeURIComponent(entry.deliveryId)}`;
    if (!entry.executionMode) {
      const delivery = await client.get(deliveryPath);
      entry.executionMode = delivery?.executionMode ?? 'room/v2';
    }
    const roomV2 = entry.executionMode === 'room/v2';
    const path = `${deliveryPath}/${roomV2 ? 'room2' : 'room'}`;
    if (roomV2) {
      const mentions = /@\w/.test(text) ? undefined : ['coordinator'];
      await client.post(`${path}/messages`, {
        text, ...(mentions ? { mentions } : {}), requestKey: randomUUID(),
      });
    } else {
      const { revision } = await client.get(path);
      await client.post(`${path}/messages`, { text, expectedRevision: revision, requestKey: randomUUID() });
    }
    await syncRoom(entry);
  }

  function selectAgent(id, { sync = true } = {}) {
    activeView = id;
    const room = mountedRooms.get(id);
    if (room) {
      room.unreadUserMentions = 0;
      if (sync) void syncRoom(room);
    }
    ui?.setActiveView(id);
    syncAgents();
  }

  function streamCommandOutput(run, text) {
    const view = run.id;
    if (!text.startsWith(run.output)) {
      ui.clear({ view });
      ui.append(`$ ${run.command}`, { tone: 'user', view });
      run.output = '';
    }
    const delta = text.slice(run.output.length);
    if (delta) {
      if (!run.output) ui.streamStart({ tone: 'plain', view });
      ui.streamDelta(delta, { view });
    }
    run.output = text;
  }

  function setCommandActivity(run) {
    const { id, status, preview, startedAt, finishedAt } = run;
    ui.setActivity({ status, label: 'bash', command: formatToolCommand('bash', run), preview,
      ts: startedAt, startedAt, finishedAt, viewId: id }, { view: 'main' });
  }

  function updateTool(view, event, tools, key = event.toolCallId) {
    const { toolCallId, toolName } = event;
    const started = event.type === 'tool_execution_start';
    const now = Date.now();
    const args = event.args ?? {};
    if (toolName === 'darwin_steps') {
      if (started) tools.set(key, { summary: '', command: '', startedAt: now });
      else tools.delete(key);
      return '';
    }
    const tool = (!started && tools.get(key)) || {
      summary: summarizeToolArgs(toolName, args), command: formatToolCommand(toolName, args), startedAt: now,
    };
    if (started) tools.set(key, tool);
    else tools.delete(key);
    const { summary, command, startedAt } = tool;
    if (ui) {
      const tr = t();
      const status = started ? 'running' : event.isError ? 'error' : 'done';
      const { preview, details } = started ? { preview: '', details: [] } : summarizeToolResult(toolName, event.result, event.isError, { language });
      if (command) details.unshift(toolName === 'bash' ? `$ ${command}` : `${toolName} ${command}`);
      ui.upsertTool(toolCallId, { status, label: toolName, summary, preview, details, view });
      if (view === 'main') {
        if (started) ui.setStepsActivity(tr.toolActivity[toolName] ?? tr.toolActivity.generic(toolName), { view: 'main' });
        else if (tools.size === 0) ui.setStepsActivity('', { view: 'main' });
        if (!started && !event.isError && (toolName === 'write' || toolName === 'edit') && active?.planPath && isPlanFileTarget(toolName, args, active.planPath, cwd)) {
          syncStepsFromPlanFile(active.planPath);
        }
      }
      if (view === 'main' && toolName === 'bash') {
        const id = `cmd:${toolCallId}`;
        let run = commandRuns.get(id), evicted;
        if (started) {
          run = { id, command: String(args.command ?? ''), startedAt, status, output: '', preview };
          commandRuns.set(id, run);
          ui.append(`$ ${run.command}`, { tone: 'user', view: id });
        } else if (run) {
          const finalText = stripVTControlCharacters(extractToolResultText(event.result));
          if (!run.output && (!finalText || finalText === '(no output)')) streamCommandOutput(run, tr.noOutput);
          else if (finalText) streamCommandOutput(run, finalText);
          ui.streamEnd({ view: id });
          const sec = ((now - run.startedAt) / 1000).toFixed(1);
          ui.append(event.isError ? tr.commandFailed(sec) : tr.commandDone(sec), { tone: 'notice', view: id });
          Object.assign(run, { status, finishedAt: now, preview });
          const finished = [...commandRuns.values()].filter(item => item.status !== 'running');
          if (finished.length > 6) {
            [evicted] = finished.sort((a, b) => a.finishedAt - b.finishedAt);
            commandRuns.delete(evicted.id);
            if (activeView === evicted.id) activeView = 'main';
          }
        }
        if (run) {
          syncAgents();
          if (evicted) ui.removeView(evicted.id);
          setCommandActivity(run);
          return summary;
        }
      }
      ui.setActivity({ status, label: toolName, command, preview, ts: startedAt, startedAt, finishedAt: started ? undefined : now }, { view });
    }
    return summary;
  }

  function onSubagentEvent(view, event) {
    if (!ui) return;
    switch (event.type) {
      case 'user_message': ui.append(event.text, { tone: 'user', view }); break;
      case 'notify_main': ui.append(`${t().subagentReportTag} ${event.message}`, { tone: 'notice', view }); break;
      case 'message_update':
        if (event.assistantMessageEvent?.type === 'text_delta') ui.streamDelta(event.assistantMessageEvent.delta, { view });
        break;
      case 'message_end': ui.streamEnd({ view, redraw: event.message.errorMessage === interruptedSse }); break;
      case 'tool_execution_start':
      case 'tool_execution_end':
        updateTool(view, event, subToolSummaries, `${view}:${event.toolCallId}`);
        break;
    }
  }

  function notifyMainSession(prompt) {
    if (active.session.isStreaming) {
      void active.session.prompt(prompt, { streamingBehavior: 'steer', expandPromptTemplates: false }).catch(showError);
    } else {
      queuedPrompts.push({ display: '', prompt });
      syncQueued();
      wakeMain?.();
    }
  }

  function onSubagentNotifyMain({ agentId, role, message }) {
    show(t().subagentNotifyMain(role, agentId, message), { view: 'main' });
    if (active.session.isStreaming || wakeMain) notifyMainSession(`[来自子代理 ${role} (${agentId}) 的消息]\n${message}`);
  }

  function onSubagentComplete(snapshot) {
    syncAgents();
    const failed = snapshot.status === 'error';
    show(t().subagentComplete(snapshot.role, failed, (snapshot.durationMs / 1000).toFixed(1)), { view: 'main' });
    if (backgroundPending.delete(snapshot.id) || snapshot.background) {
      notifyMainSession(`[子代理 ${snapshot.role} (${snapshot.id}) 已${failed ? '失败' : '完成'}]\n${snapshot.lastOutput || snapshot.error || ''}`);
    }
  }

  function onEvent(event) {
    const tr = t();
    switch (event.type) {
      case 'turn_start':
        thinkingTrack = null;
        if (toolSummaries.size === 0) {
          ui?.setHeader({ modelPending: true, thinking: false, streaming: false, state: tr.stateWorking });
        }
        break;
      case 'message_update':
        if (event.assistantMessageEvent?.type === 'thinking_start' || event.assistantMessageEvent?.type === 'thinking_delta') {
          thinkingTrack ??= { startedAt: Date.now(), text: '' };
          if (event.assistantMessageEvent.type === 'thinking_delta' && event.assistantMessageEvent.delta && thinkingTrack.text.length < 32_768) {
            thinkingTrack.text += event.assistantMessageEvent.delta;
          }
          ui?.setHeader({ modelPending: false, thinking: true, state: tr.thinking });
          ui?.setStepsActivity(tr.toolActivity.thinking, { view: 'main' });
        } else if (event.assistantMessageEvent?.type === 'thinking_end') {
          flushThinking({ content: event.assistantMessageEvent.content });
          ui?.setHeader({ thinking: false });
        } else if (event.assistantMessageEvent?.type === 'text_delta') {
          flushThinking();
          const { delta } = event.assistantMessageEvent;
          if (ui) {
            ui.setHeader({ modelPending: false, thinking: false, streaming: true, state: tr.stateWorking });
            ui.setStepsActivity(tr.toolActivity.streaming, { view: 'main' });
            ui.streamDelta(delta);
          }
          else { output.write(delta); wroteText = interactive; }
        }
        break;
      case 'message_end':
        if (event.message.role === 'assistant') {
          const thinkingBlock = Array.isArray(event.message.content)
            ? event.message.content.filter(part => part.type === 'thinking' && part.thinking).map(part => part.thinking).join('\n')
            : undefined;
          flushThinking({ content: thinkingBlock, usage: event.message.usage });
          ui?.streamEnd({ redraw: event.message.errorMessage === interruptedSse });
          ui?.setHeader({ modelPending: false, thinking: false, streaming: false,
            state: event.message.stopReason === 'toolUse' ? tr.stateWorking : '' });
          if (event.message.stopReason !== 'toolUse') ui?.setStepsActivity('', { view: 'main' });
          if (wroteText) { output.write('\n'); wroteText = false; }
        }
        break;
      case 'auto_retry_start':
        if (event.errorMessage === interruptedSse) {
          const notice = tr.streamRetryNotice(event.delayMs / 1000, event.attempt, event.maxAttempts);
          if (ui) show(notice, { view: 'main', tone: 'notice' });
          else process.stderr.write(notice + '\n');
        }
        break;
      case 'tool_execution_update': {
        if (event.toolName !== 'bash') break;
        const run = commandRuns.get(`cmd:${event.toolCallId}`);
        if (!run) break;
        const nextText = stripVTControlCharacters(extractToolResultText(event.partialResult));
        streamCommandOutput(run, nextText);
        const preview = clipInline(nextText.trimEnd().split(/[\r\n]/).at(-1), 120);
        if (preview !== run.preview) {
          run.preview = preview;
          syncAgents();
        }
        setCommandActivity(run);
        break;
      }
      case 'tool_execution_start':
      case 'tool_execution_end': {
        const started = event.type === 'tool_execution_start';
        if (started) flushThinking();
        const summary = updateTool('main', event, toolSummaries);
        if (!ui && event.toolName !== 'darwin_steps') process.stderr.write(`${started ? '▶' : event.isError ? '✗' : '✓'} ${event.toolName}${summary ? '  ' + summary : ''}\n`);
        if (!started && !event.isError && ui && event.toolName === 'darwin_room' && event.result?.details?.deliveryId) {
          const { deliveryId, executionMode, state, url } = event.result.details;
          void mountRoom({ deliveryId, title: event.args?.title || deliveryId, executionMode, state, url }, { switchTo: false });
        }
        if (started || toolSummaries.size === 0) {
          ui?.setHeader({ modelPending: !started, thinking: false, streaming: false, state: tr.stateWorking });
        }
        break;
      }
      case 'compaction_start':
        if (interactive) show(tr.compacting, { view: 'main' });
        break;
      case 'compaction_end':
        if (interactive) show(event.errorMessage ?? (event.aborted ? tr.compactAborted : tr.compacted), { view: 'main' });
        updateHeader();
        break;
      case 'agent_settled':
        flushThinking();
        ui?.streamEnd();
        ui?.setHeader({ modelPending: false, thinking: false, streaming: false, state: '' });
        ui?.setStepsActivity('', { view: 'main' });
        updateHeader();
        break;
      case 'permission_mode_change':
      case 'speed_change':
        updateHeader();
        break;
    }
  }

  async function question(text, kind, signal = inputEnded.signal) {
    if (ui) return ui.question(text, { kind, signal });
    if (closed || !rl || signal?.aborted) return null;
    try { return await rl.question(text, { signal }); }
    catch (error) { if (closed || signal?.aborted) return null; throw error; }
  }

  const confirm = async ({ toolName, input: args }) => {
    if (!interactive) return 'n';
    const tr = t();
    if (ui) {
      return pick({ title: tr.approveTitle(toolName), searchable: false, preview: formatApprovalPreview(toolName, args, options.config),
        signal: turn.signal, items: [
          { value: 'y', key: 'y', label: tr.approveOnce, badge: 'y', description: tr.approveOnceDesc },
          { value: 'a', key: 'a', label: tr.approveSession, badge: 'a', description: tr.approveSessionDesc(toolName) },
          { value: 'n', key: 'n', label: tr.approveDecline, badge: 'n', description: tr.approveDeclineDesc },
        ] });
    }
    const detail = JSON.stringify(args);
    const title = `${tr.approveTitle(toolName)} [y/a/n]`;
    return question(`${toolName} ${detail}\n${title} `, 'approval', turn.signal);
  };
  const start = selection => createDarwinSession({ ...options, confirm, onEvent, onSubagentEvent,
    onSubagentChange: syncAgents, onSubagentComplete, onSubagentNotifyMain,
    getVisionConfig, getToolModel,
    onStepsUpdate: steps => applySteps(steps, { view: 'main' }),
    getSessionRooms: () => [...mountedRooms.values()].map(({ deliveryId, title, state }) => ({ deliveryId, title, state })),
    onRoomStarted: info => {
      if (!info?.deliveryId) return;
      ensureRoomEntry(info, { moveToTail: true });
      persistSessionRooms();
    },
    ...selection });
  active = await start({ mode, resumeId, continueLast, thinkingLevel, speed });
  let lastExecutionMode = active.getMode() !== 'plan' ? active.getMode()
    : options.config.defaultMode === 'full-auto' ? 'full-auto' : 'auto-edit';

  function showDiagnostics() {
    for (const d of active.diagnostics) {
      if (d.type === 'warning' || d.type === 'error') show(`⚠ ${d.message}`, { view: 'main' });
    }
  }

  async function switchSession(next) {
    const previousAgents = active.subagents?.list() ?? [];
    goalGeneration++;
    clearGoalRetryTimer();
    stopRoomSubscription();
    await active.dispose();
    active = next;
    if (active.getMode() !== 'plan') lastExecutionMode = active.getMode();
    activeView = 'main';
    thinkingTrack = null;
    currentSteps = [];
    backgroundPending.clear();
    subToolSummaries.clear();
    if (ui) {
      ui.setActiveView('main');
      for (const { id } of previousAgents) ui.removeView(id);
      for (const id of commandRuns.keys()) ui.removeView(id);
      for (const id of mountedRooms.keys()) ui.removeView(id);
      ui.clear();
    } else if (output.isTTY) output.write('\x1b[2J\x1b[H');
    commandRuns.clear();
    mountedRooms.clear();
    updateHeader();
    syncAgents();
    showDiagnostics();
  }

  function abortTurn() {
    turn?.abort();
    active?.session?.clearQueue?.();
    void active?.session?.abort().catch(showError);
  }

  function eof() {
    closed = true;
    clearGoalRetryTimer();
    inputEnded.abort();
    if (turn) abortTurn();
  }

  function interrupt() {
    clearGoalRetryTimer();
    if (turn) {
      if (pendingAfterTurn?.preserveQueue) pendingAfterTurn = undefined;
      abortTurn();
    } else { eof(); rl?.close(); }
  }

  async function proxyImagesToText({ rawText, images, names, attachments, signal }) {
    const tr = t();
    const shortVision = shortModelName(visionModel);
    const startedAt = Date.now();
    ui?.setHeader({ modelPending: false, thinking: false, streaming: false, state: tr.visionReading(shortVision) });
    ui?.setActivity({ status: 'running', label: 'vision', command: names.join(', '), preview: visionModel, ts: startedAt, startedAt }, { view: 'main' });
    let result;
    try {
      result = await active.describeImages({ images, names, userPrompt: rawText, signal });
    } finally {
      ui?.setActivity(null, { view: 'main' });
    }
    if (interactive) {
      if (ui) {
        ui.appendAttachments(attachments, {
          view: 'main',
          visionModel: shortVision,
          extraDetails: [`[${visionModel}]\n${result.description}`],
        });
      } else {
        show(tr.visionPlainDone(images.length, names, visionModel), { view: 'main' });
      }
    }
    return `${rawText}\n\n${formatVisionContextBlock({ visionModelSpec: visionModel, names, description: result.description })}`;
  }

  async function preparePromptPayload(rawText, { signal } = {}) {
    const tr = t();
    const { images, names, attachments, warnings } = extractPromptImages(rawText, { cwd, homeDir: env.HOME || homedir() });
    if (interactive) {
      for (const warning of warnings) show(warning, { view: 'main', tone: 'warn' });
    }
    if (!images.length) return { promptText: rawText, images: [], names: [], attachments: [] };

    if (shouldProxyVision(active.session.model, getVisionConfig())) {
      const promptText = await proxyImagesToText({ rawText, images, names, attachments, signal });
      return { promptText, images: [], names, attachments };
    }

    if (interactive) {
      if (ui) ui.appendAttachments(attachments, { view: 'main' });
      else show(tr.attachedPlain(images.length, names), { view: 'main' });
    }
    return { promptText: rawText, images, names, attachments };
  }

  async function sendPromptSingle(text) {
    const tr = t();
    const { promptText, images, names, attachments } = await preparePromptPayload(text, { signal: turn?.signal });
    if (currentSteps.length && currentSteps.every(step => step.status === 'done' || step.status === 'skipped')) {
      applySteps([], { view: 'main' });
    }
    const runTurn = async (body, attachImages) => {
      ui?.setActivity(null, { view: 'main' });
      ui?.setHeader({ modelPending: true, thinking: false, streaming: false, state: tr.stateWorking });
      const startCount = active.session.messages.length;
      await active.session.prompt(body, { expandPromptTemplates: false, ...(attachImages.length ? { images: attachImages } : {}) });
      const turnMessages = active.session.messages.slice(startCount);
      const last = turnMessages.findLast(message => message.role === 'assistant');
      return { turnMessages, last };
    };
    let turnMessages = [];
    let last;
    let promptError = null;
    try {
      ({ turnMessages, last } = await runTurn(promptText, images));
    } catch (error) {
      promptError = error;
    }

    const activeSpec = active.session.model ? `${active.session.model.provider}/${active.session.model.id}` : '';
    const errText = promptError ? promptError.message : (last?.stopReason === 'error' ? last.errorMessage : '');
    const canFallbackToVision = Boolean(
      images.length
      && !turn.signal.aborted
      && visionModel
      && activeSpec
      && activeSpec !== visionModel
      && isImageUnsupportedError(errText),
    );
    if (canFallbackToVision) {
      if (!nonVisionModels.includes(activeSpec)) {
        nonVisionModels = [...nonVisionModels, activeSpec];
        saveCliSettings(options.stateDir, { nonVisionModels });
      }
      if (interactive) show(tr.visionFallbackNotice(activeSpec, visionModel), { view: 'main', tone: 'notice' });
      const retryPromptText = await proxyImagesToText({ rawText: text, images, names, attachments, signal: turn?.signal });
      ({ turnMessages, last } = await runTurn(retryPromptText, []));
      promptError = null;
    }

    if (promptError) throw promptError;
    if (!turn.signal.aborted && last?.stopReason === 'error') {
      throw new Error(last.errorMessage === interruptedSse ? tr.streamInterruptedError : last.errorMessage);
    }
    if (interactive && !turn.signal.aborted && hasUnverifiedActionClaim(turnMessages)) {
      show(tr.noToolCalledWarning, { view: 'main' });
    }
    return { turnMessages, last, turnTokens: countTurnOutputTokens(turnMessages) };
  }

  function scheduleGoalRetry(delayMs) {
    clearGoalRetryTimer();
    const retrySessionId = active?.session?.sessionId;
    if (!retrySessionId || closed) return;
    const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : evalRetryDelayMs(1);
    goalRetryTimer = setTimeout(() => {
      goalRetryTimer = null;
      if (closed || turn || pendingAfterTurn || active?.session?.sessionId !== retrySessionId) return;
      if (!isGoalRunning(active.getGoal?.())) return;
      pendingAfterTurn = {
        preserveQueue: true,
        run: async () => {
          const decision = await evaluateGoalOnce({ tokensThisTurn: 0 });
          if (decision.action === 'continue' && !closed && !turn?.signal?.aborted && !pendingAfterTurn && queuedPrompts.length === 0) {
            await sendPrompt(decision.nextTurnGuidance);
          }
        },
      };
      wakeMain?.();
    }, waitMs);
    goalRetryTimer.unref?.();
  }

  async function evaluateGoalOnce({ tokensThisTurn = 0 } = {}) {
    const goal = active.getGoal?.();
    if (!isGoalRunning(goal) || closed || turn?.signal?.aborted) return { action: 'none' };
    const evalGoalGen = goalGeneration;
    clearGoalRetryTimer();
    const tr = t();
    const transcript = buildGoalTranscript(active.session.messages);
    const evalPrompt = buildGoalEvaluatorPrompt(goal, transcript);
    ui?.setHeader({ modelPending: true, thinking: false, streaming: false, state: tr.goalEvaluating });
    let verdict;
    try {
      verdict = await active.evaluateToolVerdict({
        prompt: evalPrompt,
        signal: turn.signal,
        taskName: 'goal_evaluate',
      });
    } catch (error) {
      if (error?.name === 'AbortError' || turn?.signal?.aborted || closed) return { action: 'none' };
      verdict = {
        met: false,
        unavailable: true,
        reason: error?.message || 'Tool model evaluator unavailable.',
      };
    }

    const latestGoal = active.getGoal?.();
    if (
      evalGoalGen !== goalGeneration
      || !isGoalRunning(latestGoal)
      || latestGoal.setAt !== goal.setAt
      || latestGoal.condition !== goal.condition
      || closed
      || turn?.signal?.aborted
      || pendingAfterTurn
      || queuedPrompts.length > 0
    ) {
      return { action: 'none' };
    }

    const decision = decideNextGoalAction(latestGoal, verdict);
    const updatedGoal = applyGoalDecision(latestGoal, decision, { tokensThisTurn });
    active.setGoal(updatedGoal);

    switch (decision.action) {
      case 'achieved':
        show(tr.goalAchieved(updatedGoal, decision.reason), { view: 'main', tone: 'notice' });
        break;
      case 'exhausted':
        show(tr.goalExhausted(updatedGoal, decision.reason), { view: 'main', tone: 'warn' });
        break;
      case 'paused':
        show(tr.goalAutoPaused(decision.reason), { view: 'main', tone: 'warn' });
        break;
      case 'retry': {
        const delayMs = goalEvalRetryDelay(decision.attempt);
        show(tr.goalEvalRetry(decision.attempt, MAX_EVAL_RETRIES, formatRetryDelay(delayMs), decision.reason), { view: 'main', tone: 'warn' });
        scheduleGoalRetry(delayMs);
        break;
      }
      case 'continue':
        show(tr.goalContinue(updatedGoal, MAX_GOAL_TURNS, decision.reason), { view: 'main', tone: 'notice' });
        break;
    }
    return decision;
  }

  async function sendPrompt(text) {
    let nextText = text;
    while (!closed && !turn?.signal?.aborted) {
      clearGoalRetryTimer();
      const { turnTokens } = await sendPromptSingle(nextText);
      if (!interactive || closed || turn?.signal?.aborted || pendingAfterTurn || queuedPrompts.length > 0) return;
      if (!isGoalRunning(active.getGoal?.())) return;
      const decision = await evaluateGoalOnce({ tokensThisTurn: turnTokens });
      if (decision.action !== 'continue') return;
      if (closed || turn?.signal?.aborted || pendingAfterTurn || queuedPrompts.length > 0) return;
      nextText = decision.nextTurnGuidance;
    }
  }

  try {
    const reservedCommands = new Set([...commands.map(c => c.name), '/settings', '/quit', '/skill']);
    const loadedSkills = loadDarwinSkills({ cwd });
    const buildTuiCommands = lang => {
      const tr = uiText(lang);
      const skillCommands = loadedSkills
        .filter(({ name }) => /^[\w.-]{1,40}$/.test(name) && !reservedCommands.has(`/${name}`))
        .map(({ name, description }) => {
          const short = [...String(description).replace(/\s+/g, ' ').trim()];
          return { name: `/${name}`, description: `${tr.skillTag} ${short.length > 36 ? short.slice(0, 35).join('') + '…' : short.join('')}`, takesArg: true };
        });
      return [
        ...localizedCommands(lang),
        { name: '/skill', description: tr.commands['/skill'], takesArg: true },
        { name: '/quit', description: tr.commands['/quit'], takesArg: false },
        ...skillCommands,
      ];
    };
    if (!interactive) {
      turn = new AbortController();
      process.once('SIGINT', abortTurn);
      const expanded = expandSkillPrompt(loadedSkills, prompt, reservedCommands);
      await sendPromptSingle(expanded ? expanded.prompt : prompt);
      return;
    }

    if (!plain && canUseDarwinTui({ input, output, env })) {
      let paths, expiresAt = 0;
      ui = createDarwinTui({ input, output, env, language, commands: buildTuiCommands(language), files: () => {
        if (Date.now() >= expiresAt) {
          paths = listProjectFiles(cwd);
          expiresAt = Date.now() + 10_000;
        }
        return paths;
      } });
      ui.onSteer(text => {
        const trimmed = text.trim();
        if (activeView !== 'main' && !isSlashCommand(trimmed)) {
          if (trimmed && activeView.startsWith('cmd:')) show(t().commandReadOnly, { view: activeView });
          else if (trimmed && activeView.startsWith('room:')) void sendRoomMessage(activeView, trimmed).catch(showError);
          else if (trimmed) void active.subagents.send(activeView, trimmed).catch(showError);
          return;
        }
        if (text === '') {
          if (!queuedPrompts.length || !turn) return;
          const items = queuedPrompts.splice(0);
          syncQueued();
          if (toolSummaries.size > 0 && active.session.isStreaming) {
            void (async () => {
              for (const item of items) {
                show(item.display, { tone: 'user', view: 'main' });
                if (item.notice) show(item.notice, { view: 'main' });
                const { promptText, images } = await preparePromptPayload(item.prompt, { signal: turn?.signal });
                await active.session.prompt(promptText, { streamingBehavior: 'steer', expandPromptTemplates: false, ...(images.length ? { images } : {}) });
              }
            })().catch(error => {
              if (error?.name !== 'AbortError' && !turn?.signal?.aborted) showError(error);
            });
            return;
          }
          if (pendingAfterTurn?.promotedItems) {
            pendingAfterTurn.promotedItems.push(...items);
          } else {
            const promotedItems = [...items];
            pendingAfterTurn = {
              preserveQueue: true,
              promotedItems,
              run: async () => {
                for (const item of promotedItems) {
                  if (item.display) show(item.display, { tone: 'user', view: 'main' });
                  if (item.notice) show(item.notice, { view: 'main' });
                }
                await sendPrompt(promotedItems.map(item => item.prompt).join('\n\n'));
              },
            };
          }
          abortTurn();
          return;
        }
        if (isSlashCommand(trimmed)) {
          const expanded = expandSkillPrompt(loadDarwinSkills({ cwd }), trimmed, reservedCommands);
          if (expanded) {
            queuedPrompts.push({ display: trimmed, prompt: expanded.prompt, notice: t().skillInvoked(expanded.skill.name) });
            syncQueued();
            return;
          }
          show(trimmed, { tone: 'user', view: activeView });
          const running = runCommand(trimmed, { busy: true }).catch(showError).finally(() => busyCommands.delete(running));
          busyCommands.add(running);
          return;
        }
        queuedPrompts.push({ display: trimmed, prompt: trimmed });
        syncQueued();
      }, { echo: false });
      ui.onInterrupt(interrupt);
      ui.onEof(eof);
      ui.onSelectAgent(selectAgent);
      ui.onCyclePermission(() => {
        const current = active.getMode();
        if (current !== 'plan') lastExecutionMode = current === 'auto-edit' ? 'full-auto' : 'auto-edit';
        active.setMode(lastExecutionMode);
      });
      updateHeader();
      syncAgents();
    } else {
      rl = createInterface({ input, output });
      rl.on('SIGINT', interrupt);
      rl.once('close', eof);
    }

    const replaySubagents = () => {
      if (!ui) return;
      for (const agent of active.subagents?.list() ?? []) {
        if (agent.sessionFile && existsSync(agent.sessionFile)) {
          const { messages } = SessionManager.open(agent.sessionFile).buildSessionContext();
          for (const { text, tone, details } of extractReplayEntries(messages, { language })) show(text, { tone, details, view: agent.id });
        } else if (agent.lastOutput || agent.error) {
          const label = [agent.agent, agent.externalSessionId].filter(Boolean).join(' · ');
          show(t().subagentRestored(label, agent.lastOutput || agent.error), { view: agent.id });
        }
      }
    };
    const replayRooms = () => {
      const sid = active?.session?.sessionId;
      if (!sid) return;
      const records = readSubagentManifest(join(options.stateDir, 'cli-rooms', `${sid}.json`));
      const seen = new Set();
      for (const rec of records) {
        const id = rec?.deliveryId;
        if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        if (seen.size > 20) break;
        void mountRoom({
          deliveryId: id,
          title: typeof rec.title === 'string' ? rec.title : id,
          executionMode: rec.executionMode === 'room/v1' || rec.executionMode === 'room/v2' ? rec.executionMode : undefined,
          state: typeof rec.state === 'string' ? rec.state : undefined,
          url: typeof rec.url === 'string' ? rec.url : undefined,
        }, { switchTo: false, persist: false, pruneOnMissing: true });
      }
    };
    const replayHistory = () => {
      const entries = extractReplayEntries(active.session.messages, { language });
      for (const entry of entries) {
        if (ui && entry.tone === 'thinking') ui.appendThinking({ tokens: entry.meta?.tokens, text: entry.details?.[0] ?? '', view: 'main' });
        else if (ui && entry.tone === 'attachment') ui.appendAttachments(entry.attachments, { view: 'main' });
        else if (ui && entry.tool) ui.upsertTool(entry.tool.id, { status: entry.tool.status, label: entry.tool.label, summary: entry.tool.summary, preview: entry.tool.preview, details: entry.details, view: 'main' });
        else if (entry.text) show(entry.text, { tone: entry.tone, details: entry.details });
      }
      replaySubagents();
      replayRooms();
      syncStepsFromPlanFile(active.planPath);
      const restoredGoal = active.getGoal?.();
      if (isGoalActive(restoredGoal)) {
        const statusKey = goalStatus(restoredGoal);
        show(t().goalRestored(t().goalStatusLabels[statusKey] ?? statusKey, restoredGoal), { view: 'main', tone: 'notice' });
      }
      return entries.length;
    };
    if (resumeId || continueLast) {
      replayHistory();
      if (active.session.messages.length || active.subagents?.list().length || active.getGoal?.()) show(t().resumedSession(active.session.sessionId));
    }
    showDiagnostics();

    async function runCommand(text, { busy = false } = {}) {
      const tr = t();
      const signal = busy ? inputEnded.signal : turn.signal;
      const [command, value = ''] = text.split(/\s+(.+)/s, 2);
      switch (command) {
        case '/help': {
          const lines = localizedCommands(language).map(({ name, description }) => `- ${name} — ${description}`);
          show([tr.helpCore, ...lines.slice(0, 12), '', tr.helpSystem, ...lines.slice(12), '', tr.helpKeys].join('\n'));
          break;
        }
        case '/clarify':
        case '/split':
        case '/spec': {
          const [buildPrompt, usage] = {
            '/clarify': [clarifyPrompt, tr.usageCmd['/clarify']],
            '/split': [splitPrompt, tr.usageCmd['/split']],
            '/spec': [specPrompt, tr.usageCmd['/spec']],
          }[command];
          if (!value) throw new Error(usage);
          const prompt = buildPrompt(value);
          if (busy) await active.session.prompt(prompt, { streamingBehavior: 'steer', expandPromptTemplates: false });
          else await sendPrompt(prompt);
          break;
        }
        case '/plan': {
          const { planPath } = active;
          if (value === 'path') {
            show(planPath ?? tr.planDisabled);
            break;
          }
          if (value === 'show') {
            show(planPath && existsSync(planPath) ? tr.planShowHeader(planPath, readFileSync(planPath, 'utf8').trim())
              : tr.planMissing(planPath));
            break;
          }
          const current = active.getMode();
          if (value === 'off' || !value && current === 'plan') {
            if (current === 'plan') {
              active.setMode(lastExecutionMode);
              show(tr.planExited(value === 'off', active.getMode(), planPath && existsSync(planPath) ? planPath : null));
            }
            break;
          }
          if (current !== 'plan') {
            lastExecutionMode = current;
            active.setMode('plan');
            show(tr.planEntered(planPath));
          }
          if (!value || value === 'on') break;
          if (busy) await active.session.prompt(value, { streamingBehavior: 'steer', expandPromptTemplates: false });
          else await sendPrompt(value);
          break;
        }
        case '/exec': {
          const { targetPath, note } = resolveExecTarget({ value, cwd, planPath: active.planPath });
          syncStepsFromPlanFile(targetPath);
          if (active.getMode() === 'plan') {
            active.setMode(lastExecutionMode);
            show(tr.execStarted(true, active.getMode(), targetPath));
          } else show(tr.execStarted(false, active.getMode(), targetPath));
          const prompt = execPrompt({ targetPath, note });
          if (busy) await active.session.prompt(prompt, { streamingBehavior: 'steer', expandPromptTemplates: false });
          else await sendPrompt(prompt);
          break;
        }
        case '/model': {
          let selected = value;
          if (!value) {
            const models = active.modelRegistry.getAvailable().map(({ provider, id }) => `${provider}/${id}`);
            if (ui) {
              const { provider, id } = active.session.model;
              const current = `${provider}/${id}`;
              selected = await pick({ title: tr.modelPickTitle, searchable: true, signal,
                items: models.map(model => ({ value: model, label: model, badge: model === current ? tr.settingCurrentBadge : undefined })) });
            } else show(models.join('\n'));
          }
          if (selected) { await active.session.setModel(selectModel(active.modelRegistry, selected)); updateHeader(); }
          break;
        }
        case '/thinking': {
          const levels = active.session.getAvailableThinkingLevels();
          const current = active.session.thinkingLevel;
          let selected = value;
          if (!value) {
            if (ui) selected = await pick({ title: tr.thinkingPickTitle, searchable: false, signal,
              items: levels.map(level => ({ value: level, label: level, description: tr.thinkingDesc[level],
                badge: level === current ? tr.settingCurrentBadge : undefined })) });
            else show(`${tr.thinkingSet(current)}\n${levels.join(' / ')}`);
          }
          if (selected) {
            if (!THINKING_LEVELS.includes(selected)) throw new Error(`Thinking level must be one of: ${THINKING_LEVELS.join(' / ')}.`);
            if (!levels.includes(selected)) throw new Error(`Supported thinking levels: ${levels.join(' / ')}`);
            active.session.setThinkingLevel(selected);
            updateHeader();
            show(tr.thinkingSet(active.session.thinkingLevel));
          }
          break;
        }
        case '/fast':
        case '/ultrafast': {
          if (value && value !== 'on' && value !== 'off') throw new Error(`Usage: ${command} [on|off]`);
          const target = command.slice(1);
          const next = value === 'off' || (!value && active.getSpeed() === target) ? 'default' : target;
          active.setSpeed(next);
          updateHeader();
          show(tr.speedSet(active.getSpeed()));
          break;
        }
        case '/speed': {
          const current = active.getSpeed();
          let selected = value;
          if (!value) {
            if (ui) selected = await pick({ title: tr.speedPickTitle, searchable: false, signal,
              items: SPEED_TIERS.map(tier => ({ value: tier, label: tier, description: tr.speedDesc[tier],
                badge: tier === current ? tr.settingCurrentBadge : undefined })) });
            else show(`${tr.speedSet(current)}\n${SPEED_TIERS.join(' / ')}`);
          }
          if (selected) {
            active.setSpeed(selected);
            updateHeader();
            show(tr.speedSet(active.getSpeed()));
          }
          break;
        }
        case '/compact': {
          const compact = async () => { await active.session.compact(); updateHeader(); };
          if (busy) {
            pendingAfterTurn = { run: compact };
            show(tr.compactQueued);
          } else await compact();
          break;
        }
        case '/diff': show(inspectDarwinDiff(cwd), { tone: 'diff' }); break;
        case '/tea':
          if (!busy) ui?.setHeader({ state: tr.stateWorking });
          show((await active.runTea({ question: value, signal,
            onProgress: ({ round }) => show(tr.teaProgress(round)),
          })).markdown);
          break;
        case '/alt': {
          const args = splitArgs(value);
          if (args.some(arg => typeof arg !== 'string')) throw new Error(altUsage);
          show(alt(args, options));
          break;
        }
        case '/deliver': {
          if (!value) throw new Error(tr.usageCmd['/deliver']);
          const toolName = 'darwin_delivery';
          const args = { action: 'start', title: value };
          const decision = await active.guard({ toolName, input: args });
          if (decision?.block) show(decision.reason);
          else {
            const tool = active.session.getToolDefinition(toolName);
            show((await tool.execute('/deliver', args, signal)).content[0].text);
          }
          break;
        }
        case '/room': {
          const toolName = 'darwin_room';
          const tool = active.session.getToolDefinition(toolName);
          if (value === 'playbooks') {
            const result = await tool.execute('/room', { action: 'playbooks' }, signal);
            show(result.content[0].text);
            break;
          }
          const controlMatch = /^(pause|resume|cancel|open|status)(?:\s+([\w-]+))?$/.exec(value);
          if (controlMatch) {
            const [, subAction, explicitId] = controlMatch;
            const deliveryId = explicitId || (activeView.startsWith('room:') ? activeView.slice(5) : [...mountedRooms.values()].at(-1)?.deliveryId || '');
            if (!deliveryId) throw new Error(tr.roomNotMounted(''));
            const entry = mountedRooms.get(`room:${deliveryId}`);
            if (!entry) throw new Error(tr.roomNotMounted(deliveryId));
            if (subAction === 'status') {
              await syncRoom(entry);
              const delivery = entry.executionMode === 'room/v2' && entry.state === 'completed'
                ? await active.workbenchClient.get(`/api/deliveries/${encodeURIComponent(deliveryId)}`) : undefined;
              show(formatRoomStatus({ title: entry.title, state: entry.state, members: entry.members }, [], { url: entry.url, deliveryId, delivery }).replace(/\n\n暂无公开板消息。$/, ''));
              break;
            }
            if (subAction === 'open') {
              const ticketUrl = await active.workbenchClient.ticketUrl(deliveryId);
              const opened = process.platform === 'darwin' ? spawnSync('/usr/bin/open', [ticketUrl], { stdio: 'ignore' }) : { status: 1 };
              show(tr.roomOpened(opened.status === 0, deliveryId, ticketUrl));
              break;
            }
            const deliveryPath = `/api/deliveries/${encodeURIComponent(deliveryId)}`;
            const executionMode = entry.executionMode ?? (await active.workbenchClient.get(deliveryPath))?.executionMode;
            if (executionMode === 'room/v2') {
              await active.workbenchClient.post(`${deliveryPath}/room2/actions`, { action: subAction });
            } else {
              const delivery = await active.workbenchClient.get(deliveryPath);
              const legacyAction = subAction === 'resume' ? 'continue' : subAction;
              await active.workbenchClient.post(`${deliveryPath}/actions`, { action: legacyAction, expectedRevision: delivery.revision, requestKey: randomUUID() });
            }
            entry.hasError = false;
            entry.lastError = '';
            await syncRoom(entry);
            show(tr.roomActionDone(subAction, deliveryId));
            break;
          }
          if (value) {
            const match = /^--playbook\s+(\S+)\s+(.+)$/s.exec(value);
            if (!match && /^--playbook(?:\s|$)/.test(value)) throw new Error(tr.usageCmd['/roomPlaybook']);
            const title = match ? match[2] : value;
            const args = { action: 'start', title, ...(match ? { playbookId: match[1] } : {}) };
            const decision = await active.guard({ toolName, input: args });
            if (decision?.block) show(decision.reason);
            else {
              const started = await tool.execute('/room', args, signal);
              const banner = started.content[0].text;
              if (started.details?.deliveryId) {
                if (ui) show(tr.roomStartedNotice(title, started.details.deliveryId.slice(0, 8)), { view: 'main' });
                await mountRoom({ ...started.details, title }, { switchTo: Boolean(ui), banner });
                if (!ui) show(banner);
              } else show(banner);
            }
            break;
          }
          const { deliveries = [] } = await active.workbenchClient.get('/api/deliveries');
          const rooms = deliveries
            .filter(row => ['room/v1', 'room/v2'].includes(row.executionMode))
            .map(({ id, roomId, executionMode, title, project, stage, state }) => ({
              id, roomId, executionMode, title, project, stage, state,
              url: `${active.workbenchClient.origin}/?delivery=${encodeURIComponent(id)}`,
              mounted: mountedRooms.has(`room:${id}`),
            }));
          const fmtRoomState = state => tr.roomStates[state] ?? String(state ?? tr.roomStates.unknown);
          show(rooms.length ? rooms.map(({ title, project, stage, state, url, mounted }) =>
            `- ${mounted ? `[${tr.roomMountedBadge}] ` : ''}${title} · ${project} · ${stage}/${fmtRoomState(state)} · ${url}`).join('\n') : tr.roomEmpty);
          const ongoing = rooms.filter(({ state }) => !['completed', 'failed', 'interrupted', 'cancelled'].includes(state));
          const choices = ongoing.length ? ongoing : rooms.slice(0, 20);
          if (ui && choices.length) {
            const deliveryId = await pick({ title: tr.roomPickTitle(ongoing.length > 0), searchable: true, signal,
              items: choices.map(({ id, title, project, stage, state, mounted }) => ({
                value: id, label: title, badge: mounted ? tr.roomMountedBadge : undefined,
                description: `${project} · ${stage}/${fmtRoomState(state)}`,
              })) });
            if (deliveryId !== null) {
              const chosen = choices.find(r => r.id === deliveryId);
              await mountRoom({ deliveryId, title: chosen?.title, executionMode: chosen?.executionMode, state: chosen?.state, url: chosen?.url }, { switchTo: true });
            }
          }
          break;
        }
        case '/agents': {
          const list = active.subagents?.list() ?? [];
          const fmtRoomState = state => tr.roomStates[state] ?? String(state ?? tr.roomStates.unknown);
          const items = [{ value: 'main', label: tr.mainLabel }, ...list.map(agent => ({
            value: agent.id, label: agent.role, description: [agent.id, agent.agent, agent.externalSessionId?.slice(0, 8),
              agent.mode === 'write' ? tr.writable : tr.readOnly, tr.agentStatus[agent.status] ?? agent.status].filter(Boolean).join(' · '),
          })), ...[...mountedRooms.values()].map(room => ({
            value: room.viewId, label: `${tr.roomPrefix} ${room.title}`,
            description: [room.deliveryId.slice(0, 8), room.hasError ? tr.roomError(room.lastError) : fmtRoomState(room.state)].join(' · '),
          }))];
          if (value) {
            if (!items.some(item => item.value === value)) throw new Error(`Agent not found: ${value}`);
            selectAgent(value);
          } else if (items.length <= 1) show(tr.agentsEmpty);
          else if (ui) {
            const id = await pick({ title: tr.agentsPickTitle, searchable: true, signal,
              items: items.map(item => ({ ...item, badge: item.value === activeView ? tr.settingCurrentBadge : undefined })) });
            if (id !== null) selectAgent(id);
          } else show(items.map(({ label, description }) => [label, description].filter(Boolean).join(' · ')).join('\n'));
          break;
        }
        case '/connect': {
          const usage = tr.usageCmd['/connect'];
          const profiles = options.config?.subagentProfiles ?? {};
          let [target, sid, extra] = value.split(/\s+/);
          if (extra) throw new Error(usage);
          if (!target) {
            if (!ui) { show(usage); break; }
            target = await pick({ title: tr.connectPickTitle, searchable: true, signal, items: [
              ...Object.entries(profiles).map(([name, { agent = 'darwin', model, reasoningEffort, mode = 'read' }]) => ({
                value: name, label: name, description: [agent, model, reasoningEffort, mode].filter(Boolean).join(' · '),
              })),
              ...EXTERNAL_AGENTS.map(agent => ({ value: agent, label: agent, description: tr.connectDirectDesc })),
            ] });
            if (target === null) break;
          }
          const role = sid ? `${target} (${sid.slice(0, 8)})` : target;
          const hasProfile = Object.hasOwn(profiles, target);
          if (!hasProfile && !EXTERNAL_AGENTS.includes(target)) throw new Error(tr.connectNotFound(target));
          const spec = hasProfile
            ? resolveSubagentProfile({ profile: target, sessionId: sid, role }, options.config)
            : { agent: target, sessionId: sid, mode: active.getMode() === 'plan' ? 'read' : 'write', role };
          const snap = await active.subagents.attach(spec, { cwd });
          selectAgent(snap.id);
          show(tr.connectAttached(snap.agent, snap.id, snap.externalSessionId), { view: snap.id });
          break;
        }
        case '/fix':
          if (busy) await active.session.prompt(fixPrompt(value), { streamingBehavior: 'steer', expandPromptTemplates: false });
          else await sendPrompt(fixPrompt(value));
          break;
        case '/goal': {
          const trimmed = value.trim();
          const lower = trimmed.toLowerCase();
          if (!trimmed || lower === 'status' || trimmed === '状态') {
            const current = active.getGoal?.();
            if (!current) {
              show(tr.goalNone);
            } else {
              const statusKey = goalStatus(current);
              show(tr.goalStatus({
                status: tr.goalStatusLabels[statusKey] ?? statusKey,
                goal: current,
                maxTurns: MAX_GOAL_TURNS,
                maxRetries: MAX_EVAL_RETRIES,
                resolvedTool: active.resolveToolModel?.(),
              }));
            }
            break;
          }
          if (lower === 'pause' || trimmed === '暂停') {
            clearGoalRetryTimer();
            const current = active.getGoal?.();
            if (!current) { show(tr.goalNone); break; }
            if (!isGoalActive(current)) {
              const statusKey = goalStatus(current);
              show(tr.goalAlreadyEnded(tr.goalStatusLabels[statusKey] ?? statusKey));
              break;
            }
            if (current.pausedAt) { show(tr.goalAlreadyPaused(current)); break; }
            const paused = active.setGoal(pauseGoal(current));
            show(tr.goalPaused(paused));
            break;
          }
          if (lower === 'resume' || trimmed === '继续' || trimmed === '恢复') {
            clearGoalRetryTimer();
            const current = active.getGoal?.();
            if (!current) { show(tr.goalNone); break; }
            if (!isGoalActive(current)) {
              const statusKey = goalStatus(current);
              show(tr.goalAlreadyEnded(tr.goalStatusLabels[statusKey] ?? statusKey));
              break;
            }
            if (!current.pausedAt) { show(tr.goalAlreadyRunning(current)); break; }
            const resumed = active.setGoal(resumeGoal(current));
            show(tr.goalResumed(resumed));
            break;
          }
          if (lower === 'clear' || trimmed === '清除') {
            goalGeneration++;
            clearGoalRetryTimer();
            const current = active.getGoal?.();
            active.setGoal(clearGoal());
            show(current ? tr.goalCleared : tr.goalNone);
            break;
          }
          goalGeneration++;
          clearGoalRetryTimer();
          const created = active.setGoal(createGoal(trimmed));
          show(tr.goalSet(created));
          const resolvedTool = active.resolveToolModel?.();
          if (resolvedTool && resolvedTool.status !== 'ready') {
            show(tr.goalToolModelWarning(resolvedTool.reason), { tone: 'warn' });
          }
          break;
        }
        case '/skills': {
          const skills = loadDarwinSkills({ cwd });
          if (ui && !value && skills.length) {
            const picked = await pick({ title: tr.skillsPickTitle(skills.length), searchable: true,
              signal, items: skills.map(({ name, description, scope }) => ({
                value: name, label: name, description, badge: scope === 'project' ? tr.projectBadge : undefined,
              })) });
            if (picked !== null) show(formatSkillsForDisplay(skills, picked));
          } else show(formatSkillsForDisplay(skills, value));
          break;
        }
        case '/mcp': {
          const { serverNames, tools, error } = active.mcp;
          if (!serverNames.length) show(tr.mcpUnconfigured);
          else if (error) show(tr.mcpConnectFailed);
          else show([tr.mcpConnected(serverNames.length, tools.length),
            ...tools.map(tool => `- ${tool.name}`)].join('\n'));
          break;
        }
        case '/trace': {
          const { tracePath } = active;
          if (value === 'path') {
            show(tracePath ?? tr.traceDisabled);
            break;
          }
          const limit = value ? Number(value) : 20;
          if (value && (!/^\d+$/.test(value) || limit < 1 || limit > 100)) throw new Error(tr.traceUsage);
          show(tracePath ? formatTraceDisplay(tracePath, { limit }) : tr.traceDisabled);
          break;
        }
        case '/session': {
          const { session, planPath, tracePath } = active;
          const resolvedTool = active.resolveToolModel?.();
          show(tr.sessionInfo({
            id: session.sessionId,
            shortId: shortSessionId(session.sessionId),
            file: session.sessionFile,
            cwd,
            visionModel,
            visionMode,
            toolModel,
            resolvedToolModel: resolvedTool?.status === 'ready' ? resolvedTool.spec : null,
            goal: active.getGoal?.(),
            planPath,
            tracePath,
          }));
          break;
        }
        case '/setting':
        case '/settings': {
          const parts = value.trim() ? value.trim().split(/\s+/) : [];
          let nextLang = null;
          let updateVision = false;
          let nextVision = null;
          let nextVisionMode = null;
          let updateToolModel = false;
          let nextToolModel = null;
          const autoToolSpec = () => {
            const resolved = resolveEffectiveToolModel(active.modelRegistry, null);
            return resolved.status === 'ready' ? resolved.spec : null;
          };

          const pickLanguage = async () => pick({
            title: tr.settingPickLanguage,
            searchable: false,
            signal,
            items: LANGUAGES.map(code => ({
              value: code,
              label: uiText(code).langName,
              description: code === 'en' ? 'English UI (default)' : '中文界面',
              badge: code === language ? tr.settingCurrentBadge : undefined,
            })),
          });

          const pickVisionModel = async () => {
            const available = active.modelRegistry.getAvailable();
            const activeSpec = active.session.model ? `${active.session.model.provider}/${active.session.model.id}` : '';
            const sorted = [...available].sort((a, b) => {
              const aCur = Number(`${a.provider}/${a.id}` === visionModel);
              const bCur = Number(`${b.provider}/${b.id}` === visionModel);
              if (aCur !== bCur) return bCur - aCur;
              return Number(Boolean(b.input?.includes('image'))) - Number(Boolean(a.input?.includes('image')));
            });
            const picked = await pick({
              title: tr.settingPickVision,
              searchable: true,
              signal,
              items: [
                {
                  value: '__off__',
                  label: tr.settingVisionOff,
                  description: tr.settingVisionOffDesc,
                  badge: !visionModel ? tr.settingCurrentBadge : undefined,
                },
                ...sorted.map(model => {
                  const spec = `${model.provider}/${model.id}`;
                  return {
                    value: spec,
                    label: spec,
                    description: model.input?.includes('image') ? 'image' : undefined,
                    badge: spec === visionModel ? tr.settingCurrentBadge : spec === activeSpec ? tr.settingActiveBadge : undefined,
                  };
                }),
              ],
            });
            if (picked === null) return undefined;
            return picked === '__off__' ? null : picked;
          };

          const pickVisionMode = async () => pick({
            title: tr.settingPickVisionMode,
            searchable: false,
            signal,
            items: [
              { value: 'auto', label: tr.settingVisionModeAuto, description: tr.settingVisionModeAutoDesc, badge: visionMode === 'auto' ? tr.settingCurrentBadge : undefined },
              { value: 'always', label: tr.settingVisionModeAlways, description: tr.settingVisionModeAlwaysDesc, badge: visionMode === 'always' ? tr.settingCurrentBadge : undefined },
            ],
          });

          const pickToolModel = async () => {
            const available = active.modelRegistry.getAvailable();
            const activeSpec = active.session.model ? `${active.session.model.provider}/${active.session.model.id}` : '';
            const detected = autoToolSpec();
            const sorted = [...available].sort((a, b) => {
              const aCur = Number(`${a.provider}/${a.id}` === toolModel);
              const bCur = Number(`${b.provider}/${b.id}` === toolModel);
              if (aCur !== bCur) return bCur - aCur;
              return Number(isPreferredToolModel(b)) - Number(isPreferredToolModel(a));
            });
            const picked = await pick({
              title: tr.settingPickToolModel,
              searchable: true,
              signal,
              items: [
                {
                  value: '__auto__',
                  label: tr.settingToolModelAuto,
                  description: tr.settingToolModelAutoDesc(detected),
                  badge: toolModel === null ? tr.settingCurrentBadge : undefined,
                },
                {
                  value: '__off__',
                  label: tr.settingToolModelOff,
                  description: tr.settingToolModelOffDesc,
                  badge: toolModel === TOOL_MODEL_OFF ? tr.settingCurrentBadge : undefined,
                },
                ...sorted.map(model => {
                  const spec = `${model.provider}/${model.id}`;
                  return {
                    value: spec,
                    label: spec,
                    description: isPreferredToolModel(model) ? 'fast' : undefined,
                    badge: spec === toolModel ? tr.settingCurrentBadge : spec === activeSpec ? tr.settingActiveBadge : undefined,
                  };
                }),
              ],
            });
            if (picked === null) return undefined;
            if (picked === '__auto__') return null;
            if (picked === '__off__') return TOOL_MODEL_OFF;
            return picked;
          };

          const formatToolModelValue = () => {
            if (toolModel === TOOL_MODEL_OFF) return tr.settingToolModelOff;
            if (toolModel) return toolModel;
            const detected = autoToolSpec();
            return detected ? `auto (${detected})` : 'auto';
          };

          if (!parts.length) {
            if (!ui) {
              show([
                `${tr.settingLanguageLabel}: ${tr.langName}`,
                `${tr.settingVisionLabel}: ${visionModel ? `${visionModel} (${visionMode})` : tr.settingVisionOff}`,
                `${tr.settingToolModelLabel}: ${formatToolModelValue()}`,
                tr.settingUsage,
              ].join('\n'));
              break;
            }
            const settingKey = await pick({
              title: tr.settingTitle,
              searchable: false,
              signal,
              items: [
                { value: 'language', label: tr.settingLanguageLabel, description: tr.settingLanguageDesc(tr.langName) },
                { value: 'vision', label: tr.settingVisionLabel, description: tr.settingVisionDesc(visionModel, visionMode) },
                ...(visionModel ? [{ value: 'vision-mode', label: tr.settingVisionModeLabel, description: tr.settingVisionModeDesc(visionMode) }] : []),
                { value: 'tool', label: tr.settingToolModelLabel, description: tr.settingToolModelDesc(toolModel, autoToolSpec()) },
                { value: 'statusline', label: tr.settingStatusLineLabel, description: tr.settingStatusLineDesc(statusLine.length) },
              ],
            });
            if (settingKey === 'language') {
              nextLang = await pickLanguage();
              if (nextLang === null) break;
            } else if (settingKey === 'vision') {
              const picked = await pickVisionModel();
              if (picked === undefined) break;
              updateVision = true;
              nextVision = picked;
            } else if (settingKey === 'vision-mode') {
              nextVisionMode = await pickVisionMode();
              if (nextVisionMode === null) break;
            } else if (settingKey === 'tool') {
              const picked = await pickToolModel();
              if (picked === undefined) break;
              updateToolModel = true;
              nextToolModel = picked;
            } else if (settingKey === 'statusline') {
              await runCommand('/statusline', { busy });
              break;
            } else break;
          } else {
            const [first, second, extra] = parts;
            if (extra) throw new Error(tr.settingUsage);
            const key = first.toLowerCase();
            if (['lang', 'language', '语言'].includes(key)) {
              if (!second) {
                if (!ui) {
                  show(`${tr.settingLanguageLabel}: ${tr.langName}\n${tr.settingUsage}`);
                  break;
                }
                nextLang = await pickLanguage();
                if (nextLang === null) break;
              } else {
                nextLang = normalizeLanguage(second);
                if (!nextLang) throw new Error(tr.settingUnknownLang(second));
              }
            } else if (['vision', 'eye', 'eyes', '视觉', '视觉模型', '眼睛'].includes(key)) {
              if (!second) {
                if (!ui) {
                  show(`${tr.settingVisionLabel}: ${visionModel ? `${visionModel} (${visionMode})` : tr.settingVisionOff}\n${tr.settingUsage}`);
                  break;
                }
                const picked = await pickVisionModel();
                if (picked === undefined) break;
                updateVision = true;
                nextVision = picked;
              } else if (normalizeVisionMode(second)) {
                nextVisionMode = normalizeVisionMode(second);
              } else if (normalizeVisionModel(second) === null) {
                updateVision = true;
                nextVision = null;
              } else {
                const available = active.modelRegistry.getAvailable();
                const { model: matched, matches } = matchAvailableModel(available, second);
                if (matched) {
                  updateVision = true;
                  nextVision = `${matched.provider}/${matched.id}`;
                } else if (matches.length > 1) {
                  throw new Error(tr.settingVisionAmbiguous(second, matches.slice(0, 5).map(m => `${m.provider}/${m.id}`)));
                } else {
                  throw new Error(tr.settingVisionNotFound(second));
                }
              }
            } else if (['tool', 'tool-model', 'toolmodel', '工具', '工具模型'].includes(key)) {
              if (!second) {
                if (!ui) {
                  show(`${tr.settingToolModelLabel}: ${formatToolModelValue()}\n${tr.settingUsage}`);
                  break;
                }
                const picked = await pickToolModel();
                if (picked === undefined) break;
                updateToolModel = true;
                nextToolModel = picked;
              } else {
                const normalized = normalizeToolModel(second);
                if (normalized === null || normalized === TOOL_MODEL_OFF) {
                  updateToolModel = true;
                  nextToolModel = normalized;
                } else {
                  const available = active.modelRegistry.getAvailable();
                  const { model: matched, matches } = matchAvailableModel(available, second);
                  if (matched) {
                    updateToolModel = true;
                    nextToolModel = `${matched.provider}/${matched.id}`;
                  } else if (matches.length > 1) {
                    throw new Error(tr.settingToolModelAmbiguous(second, matches.slice(0, 5).map(m => `${m.provider}/${m.id}`)));
                  } else {
                    throw new Error(tr.settingToolModelNotFound(second));
                  }
                }
              }
            } else if (!second) {
              nextLang = normalizeLanguage(first);
              if (!nextLang) throw new Error(tr.settingUsage);
            } else {
              throw new Error(tr.settingUsage);
            }
          }
          if (nextLang) {
            const { path: settingsPath } = saveCliSettings(options.stateDir, { language: nextLang });
            language = nextLang;
            ui?.setLanguage(language, buildTuiCommands(language));
            updateHeader();
            syncAgents();
            const updated = t();
            show(updated.settingSaved(updated.langName, settingsPath));
          }
          if (updateVision) {
            const { path: settingsPath } = saveCliSettings(options.stateDir, { visionModel: nextVision });
            visionModel = nextVision;
            updateHeader();
            show(t().settingVisionSaved(visionModel, visionMode, settingsPath));
          }
          if (nextVisionMode) {
            const { path: settingsPath } = saveCliSettings(options.stateDir, { visionMode: nextVisionMode });
            visionMode = nextVisionMode;
            show(t().settingVisionModeSaved(visionMode, settingsPath));
          }
          if (updateToolModel) {
            const { path: settingsPath } = saveCliSettings(options.stateDir, { toolModel: nextToolModel });
            toolModel = nextToolModel;
            show(t().settingToolModelSaved(toolModel, autoToolSpec(), settingsPath));
          }
          break;
        }
        case '/statusline': {
          const arg = value.trim();
          let nextItems = null;
          if (!arg) {
            if (!ui) {
              show([
                `${tr.settingStatusLineLabel}: ${statusLine.join(', ') || '(none)'}`,
                `Available: ${STATUS_LINE_ITEMS.join(', ')}`,
                tr.statusLineUsage,
              ].join('\n'));
              break;
            }
            const previous = [...statusLine];
            const picked = await pick({
              title: tr.statusLineTitle,
              subtitle: tr.statusLineSubtitle,
              searchable: true,
              multi: true,
              selectedValues: statusLine,
              signal,
              items: STATUS_LINE_ITEMS.map(id => ({
                value: id,
                label: id,
                description: tr.statusLineItems[id] ?? '',
              })),
              onChange: previewItems => {
                statusLine = previewItems;
                updateHeader();
              },
            });
            if (picked === null) {
              statusLine = previous;
              updateHeader();
              break;
            }
            nextItems = picked;
          } else if (['reset', 'default', '默认', '重置'].includes(arg.toLowerCase())) {
            nextItems = [...DEFAULT_STATUS_LINE_ITEMS];
          } else if (['none', 'off', 'clear', '清空', '关闭'].includes(arg.toLowerCase())) {
            nextItems = [];
          } else {
            const tokens = arg.split(/[\s,]+/).filter(Boolean);
            const incremental = tokens.every(tok => tok.startsWith('+') || tok.startsWith('-'));
            if (incremental) {
              const set = new Set(statusLine);
              const bad = [];
              for (const tok of tokens) {
                const op = tok[0];
                const id = tok.slice(1).toLowerCase();
                if (!STATUS_LINE_ITEMS.includes(id)) bad.push(tok);
                else if (op === '+') set.add(id);
                else set.delete(id);
              }
              if (bad.length) throw new Error(tr.statusLineUnknown(bad));
              nextItems = STATUS_LINE_ITEMS.filter(id => set.has(id));
            } else {
              const normalized = tokens.map(tok => tok.toLowerCase());
              const bad = normalized.filter(id => !STATUS_LINE_ITEMS.includes(id));
              if (bad.length) throw new Error(tr.statusLineUnknown(bad));
              nextItems = normalizeStatusLine(normalized);
            }
          }
          if (nextItems !== null) {
            const { path: settingsPath } = saveCliSettings(options.stateDir, { statusLine: nextItems });
            statusLine = nextItems;
            updateHeader();
            show(t().statusLineSaved(statusLine, settingsPath));
          }
          break;
        }
        case '/resume': {
          let selected = value;
          const sessions = await SessionManager.list(cwd, sessionDir);
          if (!value) {
            if (ui && sessions.length) selected = await pick({ title: tr.resumeTitle(sessions.length), searchable: true,
              signal, items: sessions.map(info => formatResumeSession(info, { currentId: active.session.sessionId, language })) });
            else show(sessions.map(info => {
              const item = formatResumeSession(info, { currentId: active.session.sessionId, language });
              return `${item.description}  ${item.label}${item.badge ? ` [${item.badge}]` : ''}`;
            }).join('\n') || tr.resumeEmpty);
          } else {
            const candidates = sessions.some(item => item.id === active.session.sessionId)
              ? sessions : [...sessions, { id: active.session.sessionId }];
            selected = resolveResumeSession(candidates, value).id;
          }
          if (selected && selected !== active.session.sessionId) {
            const resume = async () => {
              const next = await start({ mode: active.getMode(), resumeId: selected, speed: active.getSpeed() });
              await switchSession(next);
              replayHistory();
              show(t().resumedSession(active.session.sessionId));
            };
            if (busy) {
              pendingAfterTurn = { run: resume, switchesSession: true };
              abortTurn();
            } else await resume();
          } else if (selected && selected === active.session.sessionId) {
            show(tr.alreadyInSession(active.session.sessionId));
          }
          break;
        }
        case '/clear': {
          const clear = async () => {
            const next = await start({ mode: active.getMode(), thinkingLevel: active.session.thinkingLevel, speed: active.getSpeed() });
            await switchSession(next);
            show(t().newSession(active.session.sessionId));
          };
          if (busy) {
            pendingAfterTurn = { run: clear, switchesSession: true };
            abortTurn();
          } else await clear();
          break;
        }
        case '/exit':
        case '/quit':
          if (busy) { eof(); break; }
          return 'exit';
        default: {
          const expanded = busy ? null : expandSkillPrompt(loadDarwinSkills({ cwd }), text, reservedCommands);
          if (expanded) {
            show(tr.skillInvoked(expanded.skill.name));
            await sendPrompt(expanded.prompt);
          } else if (command === '/skill') {
            show(tr.skillUsage);
          } else show(tr.unknownCommand);
        }
      }
    }

    while (!closed) {
      const afterTurn = pendingAfterTurn;
      pendingAfterTurn = undefined;
      const queued = afterTurn ? undefined : queuedPrompts.shift();
      let text = '';
      if (!afterTurn && !queued) {
        const wake = new AbortController();
        wakeMain = () => wake.abort();
        try { text = (await question('darwin> ', 'compose', AbortSignal.any([inputEnded.signal, wake.signal])))?.trim(); }
        finally { wakeMain = undefined; }
        if (text === undefined && wake.signal.aborted && !closed) continue;
      }
      if (text === undefined) break;
      if (!text && !afterTurn && !queued) continue;
      turn = new AbortController();
      if (hasAuxViews()) syncAgents();
      try {
        if (afterTurn) {
          if (!afterTurn.preserveQueue) {
            queuedPrompts.length = 0;
            syncQueued();
          }
          await afterTurn.run();
        } else if (queued) {
          syncQueued();
          if (queued.display) show(queued.display, { tone: 'user', view: 'main' });
          if (queued.notice) show(queued.notice, { view: 'main' });
          await sendPrompt(queued.prompt);
        } else if (!isSlashCommand(text)) {
          if (activeView.startsWith('cmd:')) show(t().commandReadOnly, { view: activeView });
          else if (activeView.startsWith('room:')) await sendRoomMessage(activeView, text);
          else if (activeView !== 'main') void active.subagents.send(activeView, text).catch(showError);
          else await sendPrompt(text);
        } else if (await runCommand(text) === 'exit') break;
      } catch (error) {
        if (!turn.signal.aborted) showError(error);
      } finally {
        // Busy commands can still be waiting for a picker when the model finishes.
        while (busyCommands.size) await Promise.all(busyCommands);
        if (turn.signal.aborted && !pendingAfterTurn?.switchesSession && !pendingAfterTurn?.preserveQueue && queuedPrompts.length) {
          const dropped = queuedPrompts.length;
          queuedPrompts.length = 0;
          syncQueued();
          show(t().droppedQueued(dropped), { view: 'main' });
        }
        turn = undefined;
        ui?.setHeader({ modelPending: false, thinking: false, streaming: false, state: '' });
        if (hasAuxViews()) syncAgents();
      }
    }
  } finally {
    clearGoalRetryTimer();
    stopRoomSubscription();
    process.off('SIGINT', abortTurn);
    rl?.close();
    ui?.close();
    await active.dispose();
  }
}
