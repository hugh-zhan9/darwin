import { existsSync, lstatSync, unlinkSync, openSync, closeSync, writeFileSync, readFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { CodexRpc } from './rpc.mjs';
import { mutex, alive } from './instance.mjs';

export async function socketAvailable(path) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(2000);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); reject(new Error('Codex socket 连接超时；未替换现有后端。')); });
    socket.once('error', error => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolve(false);
      else reject(new Error('Codex socket 无法检查；未替换现有后端。'));
    });
  });
}

export async function checkBackend(config) {
  const rpc = new CodexRpc({ ...config, timeoutMs: 3000 });
  try { await rpc.initialize(); } finally { rpc.close(); }
}

// Resolve directory aliases even before the control directory is created.
// Do not follow the socket itself: a dangling daemon link still belongs to the daemon.
function directoryIdentity(path) {
  try { return realpathSync(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(directoryIdentity(dirname(path)), basename(path));
  }
}

function socketIdentity(path) {
  const absolute = resolve(path);
  return join(directoryIdentity(dirname(absolute)), basename(absolute));
}

export async function ensureBackend(config, { root, codexBin, startupTimeoutMs = 15000, env = process.env }) {
  const release = mutex(join(config.stateDir, 'backend-start-mutex.sqlite'));
  try {
    if (await socketAvailable(config.socketPath)) { await checkBackend(config); return; }
    const pidFile = join(root, '.state/codex-app-server.pid');
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid <= 1 || alive(pid)) throw new Error('上次 Codex 启动仍在运行或结果未知；未重复启动，请检查后端日志和 PID。');
    }
    const defaultHome = join(env.HOME || homedir(), '.codex');
    const codexHome = resolve(env.CODEX_HOME || defaultHome);
    const managedSocket = socketIdentity(join(codexHome, 'app-server-control/app-server-control.sock'));
    const configuredSocket = socketIdentity(config.socketPath);
    const defaultSocket = socketIdentity(join(defaultHome, 'app-server-control/app-server-control.sock'));
    if (configuredSocket === defaultSocket && managedSocket !== defaultSocket) {
      throw new Error('socketPath 与 CODEX_HOME 的默认控制地址不一致；未启动后端，请核对配置。');
    }
    const { FEISHU_APP_SECRET: _secret, TELEGRAM_BOT_TOKEN: _telegram, HINDSIGHT_API_TOKEN: _hindsight, ...backendEnv } = env;
    if (configuredSocket === managedSocket) {
      // The daemon owns this endpoint, including a dangling symlink and its PID files.
      // Never replace it with an unmanaged listener or restart active shared tasks.
      try {
        await promisify(execFile)(codexBin, ['app-server', 'daemon', 'start'], {
          cwd: root, env: backendEnv, timeout: startupTimeoutMs, maxBuffer: 1024 * 1024,
        });
      } catch {
        throw new Error('Codex daemon 启动未确认；请检查 codex app-server daemon start 的结果。未回退创建后端或重启已有任务。');
      }
      await checkBackend(config);
      return;
    }
    if (existsSync(config.socketPath)) {
      if (!lstatSync(config.socketPath).isSocket()) throw new Error('socketPath 不是 socket，未删除。');
      unlinkSync(config.socketPath);
    }
    mkdirSync(dirname(config.socketPath), { recursive: true, mode: 0o700 });
    const fd = openSync(join(root, '.state/codex-app-server.log'), 'a', 0o600);
    let child;
    try {
      // A crash between spawn and recording its PID must not permit duplicate launch.
      writeFileSync(pidFile, 'starting', { mode: 0o600 });
      try {
        child = spawn(codexBin, ['app-server', '--listen', `unix://${config.socketPath}`], { cwd: root, env: backendEnv, detached: true, stdio: ['ignore', fd, fd] });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      } catch (error) { unlinkSync(pidFile); throw error; }
    } finally { closeSync(fd); }
    child.unref();
    writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
    const end = Date.now() + startupTimeoutMs;
    while (Date.now() < end) {
      if (child.exitCode !== null || child.signalCode) throw new Error('Codex 后端启动失败，请查看 .state/codex-app-server.log。');
      if (await socketAvailable(config.socketPath)) { await checkBackend(config); return; }
      await delay(100);
    }
    throw new Error('Codex 后端启动未确认；请查看日志，不会重复启动。');
  } finally { release(); }
}

export async function runService(root, codexBin) {
  const config = loadConfig(join(root, 'config.json'));
  try { await ensureBackend(config, { root, codexBin }); }
  catch (error) { console.error(error.message); } // Preserve Claude service when Codex is unavailable (D-015).
  writeFileSync(join(root, '.state/gateway.pid'), String(process.pid), { mode: 0o600 });
  const { runGateway } = await import('./cli.mjs');
  await runGateway(['start', '--config', join(root, 'config.json')]);
}

if (process.argv[1] && basename(fileURLToPath(import.meta.url)) === 'service-runner.mjs' && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { if (process.argv.length !== 4) throw new Error('内部启动参数无效。'); await runService(process.argv[2], process.argv[3]); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
