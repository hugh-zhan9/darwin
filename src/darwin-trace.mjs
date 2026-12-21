import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function traceLogPath(stateDir, sessionId) {
  return join(stateDir, 'cli-logs', `${sessionId}.jsonl`);
}

export function createTraceLogger({ stateDir, sessionId }) {
  const path = traceLogPath(stateDir, sessionId);
  return {
    path,
    record(event) {
      try {
        const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        appendFileSync(path, line + '\n', { mode: 0o600 });
      } catch { /* Trace writes must not affect the conversation. */ }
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
