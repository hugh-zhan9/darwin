import { agentLabel } from './agents/registry.mjs';

// Diagnostics deliberately receive identifiers and errors, never input/tool payloads.
export function safeError(error, secrets = []) {
  let text = String(typeof error === 'string' ? error : error?.message ?? '操作失败');
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  text = text.replace(/https?:\/\/[^\s<>"']+/g, value => {
    try { const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.href; }
    catch { return '[redacted-url]'; }
  });
  return text
    .replace(/((?:set-cookie|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)/gi, '$1[redacted]')
    .replace(/\bsk-[\w*.-]+/gi, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+[^\s,"';]+/gi, '$1 [redacted]')
    .replace(/((?:[\w-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password)|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/(Incorrect API key provided:\s*)[^\s,]+/gi, '$1[redacted]')
    .slice(0, 1800);
}

export function agentError(error, backend, secrets = []) {
  const detail = safeError(error, secrets);
  const name = agentLabel(backend);
  if (backend === 'codex' && /access token could not be refreshed|refresh_token_(?:expired|reused|invalidated)|token_revoked/i.test(detail)) return 'Codex 后台登录失效，或尚未接上重新登录后的身份。新建会话和解绑无法修复登录；任务与历史已保留。若已重新登录，需要检查后台是否已接入当前登录。';
  if (backend === 'codex' && /failed to read session metadata .+: rollout at .+ is empty/.test(detail)) return 'Codex 新会话记录尚未写入，结果订阅暂未建立。';
  if (/invalid_api_key|incorrect api key|401\b|authentication[_ ]error/i.test(detail)) {
    return `${name} 认证失败（${/invalid_api_key/i.test(detail) ? '401 / invalid_api_key' : '401'}）。请在本机检查网关后端的登录或凭据；当前终端登录正常不代表该后台进程已更新。`;
  }
  return detail;
}

export function logEvent(log, event, context = {}, error, secrets = []) {
  const fields = {};
  for (const key of ['backend', 'project', 'runId', 'sessionId', 'turnId', 'collaborationId', 'stage', 'label', 'state', 'method', 'messageId', 'status', 'version', 'authMode']) {
    if (context[key] !== undefined && context[key] !== null) fields[key] = safeError(String(context[key]), secrets);
  }
  if (error) {
    fields.error = safeError(error, secrets);
    if (error.cause?.message) fields.cause = safeError(error.cause, secrets);
    const code = error.code ?? error.cause?.code;
    if (typeof code === 'number' || typeof code === 'string') fields.code = typeof code === 'string' ? safeError(code, secrets) : code;
  }
  log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}
