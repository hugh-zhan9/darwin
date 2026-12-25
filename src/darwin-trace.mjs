import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRearviewLedger, mapToolToWaypoint } from './rearview.mjs';
import { createCrystalObserver, normalizeCandidateTerm } from './skill-crystal.mjs';

const UNSAFE_CRYSTAL_TAG_RE = /(?:[\\/@:=]|https?:|Bearer\b|\bsk-[\w.-]+|\bgh[pousr]_\w+|\bgithub_pat_\w+|\bxox[baprs]-[\w-]+|\beyJ[\w-]+\.|[\p{Cc}\u2028\u2029])/iu;
const MAX_WORKFLOW_STEPS = 4;
const MAX_EXPLICIT_CRYSTAL_TAGS = 8;

export function sanitizeCrystalTag(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48 || UNSAFE_CRYSTAL_TAG_RE.test(trimmed)) return null;
  return normalizeCandidateTerm(trimmed);
}

function normalizeCrystalToolStep(rawToolName) {
  const waypoint = mapToolToWaypoint(rawToolName);
  return waypoint.startsWith('tool_') ? waypoint.slice(5) : waypoint;
}

export function extractCrystalTermsFromTurn(rawTools = [], explicitTags = []) {
  const terms = [];
  const orderedSteps = [];
  if (Array.isArray(rawTools)) {
    for (const rawTool of rawTools) {
      if (typeof rawTool !== 'string' || !rawTool.trim()) continue;
      const step = normalizeCrystalToolStep(rawTool);
      if (step && !orderedSteps.includes(step)) {
        orderedSteps.push(step);
        if (orderedSteps.length >= MAX_WORKFLOW_STEPS) break;
      }
    }
  }
  if (orderedSteps.length >= 2) {
    const pattern = normalizeCandidateTerm(`flow:${orderedSteps.join('-')}`);
    if (pattern) terms.push(pattern);
  }
  if (Array.isArray(explicitTags)) {
    let added = 0;
    for (const tag of explicitTags) {
      const normalized = sanitizeCrystalTag(tag);
      if (!normalized) continue;
      terms.push(normalized);
      added += 1;
      if (added >= MAX_EXPLICIT_CRYSTAL_TAGS) break;
    }
  }
  return [...new Set(terms)];
}

export function traceLogPath(stateDir, sessionId) {
  return join(stateDir, 'cli-logs', `${sessionId}.jsonl`);
}

function createTraceRearviewBridge({ stateDir, sessionId, rearviewOptions }) {
  if (!stateDir || !sessionId) return null;
  const ledger = createRearviewLedger({ stateDir, ...rearviewOptions });
  const pendingByView = new Map();

  const viewState = view => {
    let state = pendingByView.get(view);
    if (!state) {
      state = { pendingProvider: false, pendingTools: new Map() };
      pendingByView.set(view, state);
    }
    return state;
  };

  const ensureChain = (chainKey, root, event) => {
    if (!ledger.hasOpenChain(chainKey)) {
      ledger.begin(chainKey, root, {
        sessionId,
        ...(typeof event?.runId === 'string' ? { runId: event.runId } : {}),
      });
    }
  };

  const flushPendingAsUnknown = (chainKey, view) => {
    const state = pendingByView.get(view);
    if (!state) return;
    if (state.pendingProvider) {
      ledger.visit(chainKey, 'provider', '?');
      state.pendingProvider = false;
    }
    for (const [waypoint, count] of state.pendingTools) {
      if (count > 0) ledger.visit(chainKey, waypoint, '?');
    }
    state.pendingTools.clear();
  };

  const recordEvent = event => {
    if (!event || typeof event !== 'object') return;
    const view = typeof event.view === 'string' && event.view && event.view !== 'main' ? event.view : 'main';
    const chainKey = `${sessionId}:${view}`;
    const root = view === 'main' ? 'turn' : 'agent';
    const state = viewState(view);

    switch (event.type) {
      case 'provider_request':
        ensureChain(chainKey, root, event);
        state.pendingProvider = true;
        break;
      case 'provider_response': {
        ensureChain(chainKey, root, event);
        state.pendingProvider = false;
        const status = Number(event.status);
        const mark = Number.isFinite(status) && status >= 200 && status < 300 ? '✓'
          : Number.isFinite(status) && status >= 400 ? '!' : '?';
        ledger.visit(chainKey, 'provider', mark);
        break;
      }
      case 'tool_guard':
        ensureChain(chainKey, root, event);
        ledger.visit(chainKey, 'guard', event.blocked ? '!' : '✓');
        break;
      case 'tool_start': {
        ensureChain(chainKey, root, event);
        const waypoint = mapToolToWaypoint(event.toolName);
        state.pendingTools.set(waypoint, (state.pendingTools.get(waypoint) ?? 0) + 1);
        break;
      }
      case 'tool_end': {
        ensureChain(chainKey, root, event);
        const waypoint = mapToolToWaypoint(event.toolName);
        const remaining = (state.pendingTools.get(waypoint) ?? 0) - 1;
        if (remaining > 0) state.pendingTools.set(waypoint, remaining);
        else state.pendingTools.delete(waypoint);
        ledger.visit(chainKey, waypoint, event.isError ? '!' : '✓');
        break;
      }
      case 'vision_proxy':
        ensureChain(chainKey, root, event);
        ledger.visit(chainKey, 'vision', event.isError ? '!' : '✓');
        break;
      case 'diagnostic':
        if (ledger.hasOpenChain(chainKey)) {
          ledger.visit(chainKey, 'diagnostic', event.level === 'error' ? '!' : '?');
        }
        break;
      case 'turn_aborted':
        if (ledger.hasOpenChain(chainKey)) {
          flushPendingAsUnknown(chainKey, view);
          pendingByView.delete(view);
          ledger.end(chainKey, '?');
        }
        break;
      case 'assistant_turn': {
        ensureChain(chainKey, root, event);
        if (event.stopReason === 'toolUse') {
          if (state.pendingProvider) {
            ledger.visit(chainKey, 'provider', '?');
            state.pendingProvider = false;
          }
          break;
        }
        flushPendingAsUnknown(chainKey, view);
        pendingByView.delete(view);
        const stop = event.stopReason;
        const hasError = Boolean(event.errorMessage) || stop === 'error';
        const finalMark = hasError ? '!'
          : (stop === 'stop' || stop === 'endTurn' || stop === 'end_turn') ? '✓' : '?';
        ledger.end(chainKey, finalMark);
        break;
      }
    }
  };

  return { ledger, recordEvent };
}

function createTraceCrystalBridge({ stateDir, sessionId, crystalOptions }) {
  if (!stateDir || !sessionId) return null;
  // Strictly passive observer-only handle: never creates drafts or installs skills.
  const observer = createCrystalObserver({ stateDir, ...crystalOptions });
  const views = new Map();

  const viewState = view => {
    let state = views.get(view);
    if (!state) {
      state = { seq: 0, tools: [] };
      views.set(view, state);
    }
    return state;
  };

  const recordEvent = event => {
    if (!event || typeof event !== 'object') return;
    const view = typeof event.view === 'string' && event.view && event.view !== 'main' ? event.view : 'main';
    const state = viewState(view);

    switch (event.type) {
      case 'tool_end':
        if (!event.isError && typeof event.toolName === 'string' && event.toolName.trim()) {
          state.tools.push(mapToolToWaypoint(event.toolName));
        }
        break;
      case 'vision_proxy':
        if (!event.isError) state.tools.push('vision');
        break;
      case 'turn_aborted':
        state.tools = [];
        break;
      case 'assistant_turn': {
        if (event.stopReason === 'toolUse') break;
        const tools = state.tools;
        state.tools = [];
        const stop = event.stopReason;
        const completed = !event.errorMessage && (stop === 'stop' || stop === 'endTurn' || stop === 'end_turn');
        if (!completed) break;
        const explicitTags = Array.isArray(event.crystalTags)
          ? event.crystalTags
          : (Array.isArray(event.candidateTerms) ? event.candidateTerms : []);
        const terms = extractCrystalTermsFromTurn(tools, explicitTags);
        if (!terms.length) break;
        const uniqueTools = [...new Set(tools.map(normalizeCrystalToolStep))].slice(0, 8);
        const turnId = typeof event.turnId === 'string' && event.turnId.trim()
          ? event.turnId.trim().slice(0, 64)
          : `${view}-turn-${++state.seq}`;
        observer.recordTurn(terms, { sessionId, turnId, tools: uniqueTools });
        break;
      }
    }
  };

  return { observer, recordEvent };
}

export function createTraceLogger({
  stateDir,
  sessionId,
  rearview: enableRearview = true,
  rearviewOptions,
  crystal: enableCrystal = true,
  crystalOptions,
} = {}) {
  const path = traceLogPath(stateDir, sessionId);
  const bridge = enableRearview ? createTraceRearviewBridge({ stateDir, sessionId, rearviewOptions }) : null;
  const crystalBridge = enableCrystal ? createTraceCrystalBridge({ stateDir, sessionId, crystalOptions }) : null;
  return {
    path,
    rearview: bridge?.ledger ?? null,
    crystal: crystalBridge?.observer ?? null,
    record(event) {
      try {
        const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        appendFileSync(path, line + '\n', { mode: 0o600 });
      } catch { /* Trace writes must not affect the conversation. */ }
      if (bridge) {
        try { bridge.recordEvent(event); }
        catch { /* Rearview writes must not affect the conversation. */ }
      }
      if (crystalBridge) {
        try { crystalBridge.recordEvent(event); }
        catch { /* Passive crystal observation must not affect the conversation. */ }
      }
    },
  };
}

export function clipTrace(value, max = 400, secrets = []) {
  const credential = /(?:api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|secret|token|authorization|cookie|credentials?)$/i;
  const redact = text => {
    for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
    return text
      .replace(/-----BEGIN [^\r\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n-]*PRIVATE KEY-----|$)/g, '[redacted]')
      .replace(/\b(?:Bearer|Basic)\s+[^\s,"';]+/gi, '[redacted]')
      .replace(/\b(?:sk-[\w.-]+|gh[pousr]_\w+|github_pat_\w+|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted]')
      .replace(/(\b[\w+.-]+:\/\/)[^/\s"']+@/g, '$1[redacted]@')
      .replace(/((?:set-cookie|cookie)["']?\s*[:=][ \t]*).*/gi, '$1[redacted]')
      .replace(/((?:[\w-]*(?:api[_ -]?key|access[_ -]?key(?:_id)?|private[_ -]?key|password|passwd|secret|token|authorization|credentials?))["']?\s*[:=]\s*|Incorrect API key provided:\s*|--(?:api[-_]key|password|token|user)\s+)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;&}\]]+)/gi, '$1[redacted]');
  };
  const text = typeof value === 'string' ? redact(value) : JSON.stringify(value, (key, item) => {
    if (credential.test(key)) return '[redacted]';
    return typeof item === 'string' ? redact(item) : item;
  });
  return (text ?? '').replace(/[\p{Cc}\u2028\u2029]/gu, ' ').slice(0, max);
}

export function formatTraceDisplay(path, { limit = 20 } = {}) {
  let log = '';
  try { log = readFileSync(path, 'utf8').trimEnd(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!log) return `当前会话尚未记录调用日志（日志路径：${path}）。`;

  const lines = [`日志路径：${path}`];
  for (const line of log.split('\n').slice(-limit)) {
    const event = JSON.parse(line);
    const time = new Date(event.ts).toTimeString().slice(0, 8);
    const view = event.view === 'main' ? '' : ` · ${event.view}`;
    switch (event.type) {
      case 'provider_request':
        lines.push(`${time}  [请求] ${event.provider}/${event.model} · tools=${event.toolCount}`
          + (event.serviceTier ? ` · tier=${event.serviceTier}` : '')
          + (event.thinkingLevel ? ` · thinking=${event.thinkingLevel}` : '') + view);
        break;
      case 'provider_response':
        lines.push(`${time}  [响应] ${event.provider}/${event.model} · HTTP ${event.status}`
          + (event.retryAfter ? ` · retry-after=${event.retryAfter}` : '') + view);
        break;
      case 'tool_guard':
        lines.push(`${time}  [拦截] ${event.toolName} · ${event.reason} · ${event.argsPreview}`);
        break;
      case 'tool_start':
        lines.push(`${time}  [调工具] ${event.toolName}  ${event.argsPreview}${view}`);
        break;
      case 'tool_end':
        lines.push(`${time}  [工具${event.isError ? '✗' : '✓'} ${event.durationMs}ms] ${event.toolName}  ${event.resultPreview}${view}`);
        break;
      case 'assistant_turn': {
        const stop = event.rawStopReason && event.rawStopReason !== event.stopReason ? `${event.stopReason} (${event.rawStopReason})` : event.stopReason;
        lines.push(`${time}  [回复] ${event.model} · stop=${stop} · 工具调用=${event.toolCallCount} 次（${event.toolNames.join(', ') || '无'}）· 正文=${event.textLength}字`
          + (event.errorMessage ? ` · 错误=${event.errorMessage}` : '')
          + (event.diagnostics?.length ? ` · 诊断=${event.diagnostics.join('; ')}` : '') + view);
        break;
      }
      case 'diagnostic':
        lines.push(`${time}  [诊断/${event.level}] ${event.message}${view}`);
        break;
      case 'vision_proxy':
        lines.push(`${time}  [视觉 ${event.durationMs}ms] ${event.visionModel} · ${event.imageCount}图 (${(event.names ?? []).join(', ') || 'image'}) · 输出=${event.outputChars}字${view}`);
        break;
      case 'turn_aborted':
        lines.push(`${time}  [中断] 本轮已中止${view}`);
        break;
    }
  }
  return lines.join('\n');
}

export function hasUnverifiedActionClaim(messages) {
  if (messages.some(message => message.role === 'toolResult'
    || (message.role === 'assistant' && message.content.some(block => block.type === 'toolCall')))) return false;
  const last = messages.findLast(message => message.role === 'assistant');
  if (last?.stopReason !== 'stop') return false;
  const text = last.content.filter(block => block.type === 'text').map(block => block.text).join('').replace(/```[\s\S]*?```/g, ' ');
  return /(?<![未没不无别勿否]|没有|无法|不能|不要|可以(?:直接)?)(?:已(?:调用|派发|派活|启动|执行|运行|修改|编辑|更新|写入|创建|删除|提交|推送|安装|部署|修复|读取|连接|挂载)|正在(?:调用|派发|执行|运行|修改|写入|获取|连接|启动)|(?:已直接让|我直接让|派活给)\s*(?:Codex|Claude|AGY|子代理)|结果已返回)/i.test(text)
    || /\bI(?:'ve| have)\s+(?:just\s+)?(?:run|executed|updated|modified|edited|written|created|deleted|dispatched|spawned|called|invoked|fixed|committed|pushed|installed|deployed)\b/i.test(text);
}
