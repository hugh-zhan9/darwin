import { spawn } from 'node:child_process';
import { setPriority, homedir } from 'node:os';
import { safeError } from '../../src/diagnostics.mjs';
import { dirname, basename, isAbsolute, delimiter } from 'node:path';

export function runCommand(argv, { cwd, values = {}, timeoutMs = 600000, signal, maxBytes = 262144, env = process.env, grouped = false, interpolate = true, onSpawn } = {}) {
  const args = interpolate ? argv.map(arg => arg.replace(/\{(workspace|commit|project|release|home)\}/g, (_match, key) => key === 'home' ? homedir() : values[key] ?? '')) : [...argv];
  if (args.some(arg => !arg || arg.includes('\0'))) throw new Error('自迭代命令参数无效。');
  const allowed = new Set(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'npm_config_prefix', 'NPM_CONFIG_PREFIX', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']);
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key)));
  const nodeDir = isAbsolute(args[0]) && /^node(?:\.exe)?$/i.test(basename(args[0])) ? dirname(args[0]) : dirname(process.execPath);
  childEnv.PATH = [nodeDir, env.PATH ?? ''].filter(Boolean).join(delimiter);
  Object.assign(childEnv, { GOMAXPROCS: '2', UV_THREADPOOL_SIZE: '2', GOD_EVOLUTION_COMMIT: values.commit ?? '', GOD_EVOLUTION_WORKSPACE: cwd });
  if (signal?.aborted) return Promise.reject(new Error('自迭代已停止，未启动命令。'));
  return new Promise((resolve, reject) => {
    const started = Date.now(), child = spawn(args[0], args.slice(1), { cwd, env: childEnv, shell: false, detached: !grouped && process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, failure, kill, spawnFailed = false;
    const stop = reason => {
      failure ??= reason;
      const target = grouped || process.platform === 'win32' ? child.pid : -child.pid;
      try { process.kill(target, 'SIGTERM'); } catch { /* Already exited. */ }
      kill ??= setTimeout(() => { try { process.kill(target, 'SIGKILL'); } catch { /* Already exited. */ } }, 2000);
      kill.unref();
    };
    const abort = () => stop('自迭代命令已取消。');
    const timer = setTimeout(() => stop('自迭代命令超时。'), timeoutMs); timer.unref();
    signal?.addEventListener('abort', abort, { once: true });
    child.once('spawn', () => { try { onSpawn?.(child.pid); setPriority(child.pid, 10); } catch (error) { if (error.code !== 'ESRCH') stop('无法记录命令身份或限制优先级。'); } if (signal?.aborted) abort(); });
    for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) { stop('自迭代命令输出超过限制。'); return; }
      if (name === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString();
    });
    const cleanup = () => { clearTimeout(timer); clearTimeout(kill); signal?.removeEventListener('abort', abort); };
    child.once('error', error => { spawnFailed = true; cleanup(); reject(error); });
    child.once('close', async (code, terminated) => {
      if (spawnFailed) return;
      // Build services may close just after their parent (for example esbuild).
      // Await the whole owned group within the same command budget, not a new retry.
      let descendant = false;
      if (!grouped && process.platform !== 'win32') {
        while (true) {
          try { process.kill(-child.pid, 0); descendant = true; } catch (error) { descendant = error.code !== 'ESRCH'; }
          if (!descendant || Date.now() > started + timeoutMs + 2500) break;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
      cleanup();
      const evidence = { argv: args.map(arg => safeError(arg)), code, signal: terminated, durationMs: Date.now() - started,
        stdout: safeError(stdout), stderr: safeError(stderr) };
      if (descendant) reject(Object.assign(new Error('命令后代仍存活或结束未确认。'), { evidence, uncertain: true }));
      else if (failure || code !== 0) reject(Object.assign(new Error(failure ?? `自迭代检查失败：${args[0]}（${code}）。`), { evidence }));
      else resolve(evidence);
    });
  });
}
