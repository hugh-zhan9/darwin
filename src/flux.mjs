import {randomUUID} from 'node:crypto';
import { spawn } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export class FluxError extends Error {}

export const FLUX_SKILL_TOOL = {
  name: 'flux_skill',
  description: 'Read the installed Flux SKILL.md before using Flux. This is the actual local skill, not a reduced copy. Use the flux tool for native CLI help and commands.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};
export const FLUX_TOOL = {
  name: 'flux',
  description: 'Execute the installed Flux CLI with native arguments. Read flux_skill first. All native commands and flags are available, including writes; act only within the user task and skill authorization. args excludes the executable name. cwd defaults to the conversation project. No shell expansion, piping or interactive terminal; optional stdin supplies text once. Prefer noninteractive CLI flags where supported. Returns stdout, stderr and exit status; output may be truncated. Timeout defaults to 60000 ms and is configurable. Cancellation or timeout does not undo remote effects: inspect status before any resubmission.',
  inputSchema: { type: 'object', properties: {
    args: { type: 'array', items: { type: 'string' } },
    stdin: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1, maximum: 2147483647 },
  }, required: ['args'], additionalProperties: false },
};
function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['args', 'stdin', 'timeout_ms'].includes(k))
    || !Array.isArray(input.args) || input.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || (input.stdin !== undefined && typeof input.stdin !== 'string')
    || (input.timeout_ms !== undefined && (!Number.isSafeInteger(input.timeout_ms) || input.timeout_ms < 1 || input.timeout_ms > 2147483647))) {
    throw new FluxError('需要原生 Flux 参数数组 args，可选 stdin 文本及正整数 timeout_ms。');
  }
  return input;
}
function executable(env) {
  for (const dir of (env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    try { const file = realpathSync(join(dir, 'flux')); accessSync(file, constants.X_OK); return file; } catch { /* next absolute PATH entry */ }
  }
  throw new FluxError('本机未找到 Flux 可执行程序，请本人安装后重试。');
}
function environment(env) {
  const names = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']);
  return Object.fromEntries(Object.entries(env).filter(([key]) => names.has(key) || key.startsWith('FLUX_')));
}
// Keep the existing compound credential matching; Flux ticket_id is a workflow ID.
const sensitive = key => !/^ticket_id$/i.test(key) && /password|passwd|secret|token|ticket|authorization|cookie|api[_-]?key/i.test(key);
function redactText(text) {
  return text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/((?:password|passwd|secret|token|ticket|authorization|cookie|api[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}\n]+)/gi, '$1[REDACTED]');
}
function redact(text) {
  // Preserve business identifiers such as ticket_id and valid JSON for the next call.
  try {
    return JSON.stringify(JSON.parse(text), (key, value) => {
      if (sensitive(key)) return '[REDACTED]';
      if (value && typeof value === 'object' && typeof value.key === 'string' && sensitive(value.key) && Object.hasOwn(value, 'value')) return { ...value, value: '[REDACTED]' };
      return typeof value === 'string' ? redactText(value) : value;
    });
  } catch { return redactText(text); }
}

export class Flux {
  constructor({ env = process.env, bin = env.FLUX_BIN, skillPath = env.FLUX_SKILL_PATH ?? join(env.HOME ?? homedir(), '.agents/skills/flux/SKILL.md'), timeoutMs = 60000, maxBytes = 4 * 1024 * 1024 } = {}) {
    Object.assign(this, { env, bin, skillPath, timeoutMs, maxBytes }); this.active = new Map(); this.closed = false;
  }
  inspect() {
    const missing = [];
    try {
      const path = this.bin ?? executable(this.env);
      if (!isAbsolute(path) || !statSync(path).isFile()) throw new Error('invalid executable');
      accessSync(path, constants.X_OK);
    } catch { missing.push('binary'); }
    try {
      if (!isAbsolute(this.skillPath) || !statSync(this.skillPath).isFile()) throw new Error('invalid skill');
      accessSync(this.skillPath, constants.R_OK);
    } catch { missing.push('skill'); }
    return { available: missing.length === 0, missing };
  }
  skill(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) throw new FluxError('flux_skill 不接受参数。');
    if (this.closed) throw new FluxError('Flux 已关闭。');
    try { return { path: this.skillPath, text: readFileSync(this.skillPath, 'utf8') }; }
    catch { throw new FluxError('本机 Flux skill 未安装或无法读取，请本人检查 ~/.agents/skills/flux/SKILL.md。'); }
  }
  cancel(sessionId, runId) {
    for (const [controller, task] of this.active) if (task.sessionId === sessionId && (runId === undefined || task.runId === runId)) controller.abort();
  }
  cancelRequest(requestId) {
    for (const [controller, task] of this.active) if (task.requestId === requestId) controller.abort();
  }
  cancelAll() { for (const controller of this.active.keys()) controller.abort(); }
  close() { this.closed = true; this.cancelAll(); }
  run(args, cwd, stdin, signal, record) {
    if (signal.aborted) return Promise.reject(new FluxError('Flux 已取消；执行结果未确认，请查询原操作状态，不要盲目重发。'));
    return new Promise((resolve, reject) => {
      const persist=event=>{if(!record)return;if(record.constructor?.name==='AsyncFunction')throw new FluxError('执行事实须同步持久化。');const result=record(event);if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new FluxError('执行事实须同步持久化。');}};
      const id=randomUUID();persist({id,state:'starting',processGroupId:null});
      const child = spawn(this.bin ?? executable(this.env), args, { cwd, env: environment(this.env), shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = { stdout: [], stderr: [] }; let bytes = 0, failure;
      try{persist({id,state:'running',processGroupId:child.pid??null});}catch{failure=new FluxError('执行事实保存未确认；仅核实原操作，不要重发。');}
      const stop = message => { failure ??= new FluxError(message + ' 执行结果未确认，请查询原操作状态，不要盲目重发。'); try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } };
      const abort = () => stop('Flux 已取消或超时。');
      signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
      for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => {
        bytes += chunk.length;
        if (bytes > this.maxBytes) stop('Flux 输出超过进程资源限制。');
        else if (!failure) chunks[name].push(chunk);
      });
      // A command may exit without consuming input. Its exit status remains authoritative.
      child.stdin.on('error', () => {});
      child.stdin.end(stdin ?? '');
      child.on('error', () => { failure ??= new FluxError('无法启动本机 Flux，请本人检查安装和项目目录。'); });
      child.on('close', (exitCode, exitSignal) => {
        signal.removeEventListener('abort', abort);
        try{persist({id,state:'exited',processGroupId:child.pid??null,exitCode,exitSignal});}catch{failure??=new FluxError('执行结束事实保存未确认；仅核实原操作，不要重发。');}
        if (failure) return reject(failure);
        const stdout = redact(Buffer.concat(chunks.stdout).toString('utf8'));
        const stderr = redact(Buffer.concat(chunks.stderr).toString('utf8'));
        resolve({ stdout: stdout.slice(0, 24000), stderr: stderr.slice(0, 24000), exitCode, signal: exitSignal, truncated: stdout.length > 24000 || stderr.length > 24000 });
      });
    });
  }
  async execute(cwd, input, sessionId, runId, requestId, record) {
    const { args, stdin, timeout_ms = this.timeoutMs } = validate(input);
    if (this.closed) throw new FluxError('Flux 已关闭。');
    if (this.active.size >= 2) throw new FluxError('Flux 正忙，请等待当前操作结束。');
    const controller = new AbortController(); this.active.set(controller, { sessionId, runId, requestId });
    const timer = setTimeout(() => controller.abort(), timeout_ms);
    try { return await this.run(args, cwd, stdin, controller.signal, record); }
    finally { clearTimeout(timer); this.active.delete(controller); }
  }
}
