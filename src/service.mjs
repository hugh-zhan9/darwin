import { assertStateReadable, packageCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { mkdirSync, readFileSync, writeFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, realpathSync, unlinkSync, openSync, closeSync, statSync, readSync, accessSync, constants } from 'node:fs';
import { join, dirname, resolve, isAbsolute, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { alive, mutex } from './instance.mjs';
import { readHealth } from './health.mjs';

export const LABEL = 'dev.darwin.gateway';
export const LEGACY_LABEL = 'dev.god.gateway';
export function serviceEnvironment(current, previous, home = current.HOME ?? homedir()) {
  const env = { ...current, ...previous, PATH: current.PATH ?? previous?.PATH, HOME: home };
  // An unset installed identity means the default HOME directory, not the upgrader's identity.
  if (previous) for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) if (!Object.hasOwn(previous, key)) delete env[key];
  return env;
}
export function servicePath(env, home = env.HOME ?? homedir()) {
  const paths = [...(env.PATH ?? '').split(delimiter), join(home, '.local/bin'), join(home, 'go/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set(paths.filter(path => isAbsolute(path) && !/(?:^\/(?:private\/)?tmp(?:\/|$)|^\/(?:private\/)?var\/folders\/|\/\.codex\/tmp(?:\/|$))/.test(path)))].join(delimiter);
}
const xml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export function plist({ root, nodeBin, codexBin, executable, env, label = LABEL }) {
  const args = executable ? [executable, '--run-service', root, codexBin] : [nodeBin, `--env-file=${join(root, '.env')}`, join(root, 'src/service-runner.mjs'), root, codexBin];
  const environment = { HOME: env.HOME, PATH: servicePath(env), DARWIN_PROJECT_ROOT: root };
  if (executable) environment.DARWIN_DATA_DIR = root;
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'LANG']) if (env[key]) environment[key] = env[key];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${key}</key><string>${xml(value ?? '')}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer><key>ExitTimeOut</key><integer>30</integer>
<key>StandardOutPath</key><string>${xml(join(root, '.state/gateway.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(root, '.state/gateway.log'))}</string>
</dict></plist>
`;
}

export function parseStatus(text) {
  return { state: /^\s*state = (.+)$/m.exec(text)?.[1] ?? 'unknown', pid: Number(/^\s*pid = (\d+)$/m.exec(text)?.[1]) || null,
    lastExitCode: /^\s*last exit code = (.+)$/m.exec(text)?.[1] ?? null };
}

export class Service {
  constructor({ root, codeRoot = root, executable, home = homedir(), uid = process.getuid?.(), platform = process.platform, run = spawnSync, timeoutMs = 30000, env = process.env, label = LABEL } = {}) {
    try { this.root = realpathSync(root); }
    catch (error) { if (error.code !== 'ENOENT') throw error; this.root = resolve(root); }
    Object.assign(this, { home, uid, platform, run, timeoutMs, env, label });
    this.codeRoot = codeRoot === root ? this.root : realpathSync(codeRoot);
    this.executable = executable;
    this.domain = `gui/${uid}`; this.target = `${this.domain}/${label}`;
    this.path = join(home, 'Library/LaunchAgents', `${label}.plist`);
    this.links = ['darwin', '.darwin'].map(name => join(home, '.local/bin', name));
    this.entry = executable ?? join(this.codeRoot, 'bin/darwin.mjs');
    this.cliEntry = join(this.codeRoot, executable ? 'bin/cli.mjs' : 'src/cli.mjs');
    this.log = join(this.root, '.state/gateway.log');
  }
  mac() { if (this.platform !== 'darwin') throw new Error('服务管理目前支持 macOS；其他平台可用 node src/cli.mjs start。'); }
  command(bin, args) {
    const result = this.run(bin, args, { encoding: 'utf8', timeout: this.timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error) throw new Error(`${bin} 执行失败或超时。`);
    return result;
  }
  launch(args, required = true) {
    const result = this.command('/bin/launchctl', args);
    if (required && result.status !== 0) throw new Error(`launchctl ${args[0]} 失败：${(result.stderr || result.stdout).trim().slice(0, 800)}`);
    return result;
  }
  descriptor() {
    if (!existsSync(this.path)) return null;
    if (!lstatSync(this.path).isFile() || lstatSync(this.path).nlink !== 1) throw new Error('已有 LaunchAgent 不是独立普通文件，未修改。');
    const result = this.command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', this.path]);
    if (result.status !== 0) throw new Error('已有 LaunchAgent 无法读取，未覆盖。');
    const data = JSON.parse(result.stdout);
    const args = data.ProgramArguments;
    const env = data.EnvironmentVariables, legacy = this.label === LEGACY_LABEL;
    const dataDir = env?.DARWIN_DATA_DIR ?? (legacy ? env?.GOD_DATA_DIR : undefined);
    const projectRoot = env?.DARWIN_PROJECT_ROOT ?? (legacy ? env?.GOD_PROJECT_ROOT : undefined);
    const ownEntry = this.executable
      ? args?.length === 4 && args[0] === this.executable && args[1] === '--run-service' && args[2] === this.root && dataDir === this.root
      : args?.[2] === join(this.root, 'src/service-runner.mjs');
    if (data.Label !== this.label || projectRoot !== this.root || !ownEntry) throw new Error('已有 Darwin 服务属于其他安装或已修改启动入口，未覆盖。');
    return data;
  }
  config() { return loadConfig(join(this.root, 'config.json'), {}, false); }
  loaded() {
    const result = this.launch(['print', this.target], false);
    if (result.status !== 0) {
      if (!/could not find service|could not find specified service/i.test(result.stderr)) throw new Error(`无法确认服务状态：${result.stderr.trim()}`);
      return null;
    }
    const projectRoot = /^\s*DARWIN_PROJECT_ROOT => (.+)$/m.exec(result.stdout)?.[1]
      ?? (this.label === LEGACY_LABEL ? /^\s*GOD_PROJECT_ROOT => (.+)$/m.exec(result.stdout)?.[1] : undefined);
    if (projectRoot !== this.root) throw new Error('正在运行的 Darwin 服务不属于本项目，未操作。');
    return parseStatus(result.stdout);
  }
  status() {
    this.mac(); const installed = Boolean(this.descriptor()); const state = this.loaded();
    let ready = false;
    if (state?.pid) {
      try { const marker = JSON.parse(readFileSync(join(this.config().stateDir, 'instance.lock/ready.json'), 'utf8')); ready = marker.pid === state.pid && alive(state.pid); } catch { /* Not ready yet; never report startup solely from bootstrap. */ }
    }
    let health = { state: 'unknown' };
    if (state?.pid) health = readHealth(this.config().stateDir, { pid: state.pid });
    return { installed, autoStart: installed, state: state?.state ?? 'stopped', pid: state?.pid ?? null, ready, health, lastExitCode: state?.lastExitCode ?? null, log: this.log };
  }
  ownsEntry(entry){return entry===this.entry||(!this.executable&&entry===join(this.codeRoot,'bin/god.mjs'));}
  assertLinks() {
    for (const link of this.links) {
      let stat; try { stat = lstatSync(link); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isSymbolicLink() || !this.ownsEntry(resolve(dirname(link), readlinkSync(link)))) throw new Error(`命令入口已被其他文件占用，未覆盖：${link}`);
    }
  }
  binary(name) {
    for (const dir of servicePath(this.env, this.home).split(delimiter)) {
      const path = join(dir, name);
      try { if (statSync(path).isFile()) { accessSync(path, constants.X_OK); return path; } } catch { /* Continue PATH search. */ }
    }
    throw new Error(`找不到 ${name} 可执行程序，请先安装并加入 PATH。`);
  }
  async until(check, message) {
    const end = Date.now() + this.timeoutMs;
    do { if (await check()) return; await delay(100); } while (Date.now() < end);
    throw new Error(message);
  }
  async stopLoaded() {
    const state = this.loaded(); if (!state) return;
    this.launch(['bootout', this.target]);
    await this.until(() => !this.loaded() && (!state.pid || !alive(state.pid)), '服务停止未确认；未启动第二个网关，请查看系统服务状态。');
  }
  async stopLegacy() {
    const config = this.config(); const file = join(config.stateDir, 'instance.lock/pid');
    if (!existsSync(file)) return;
    const pid = Number(readFileSync(file, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) throw new Error('旧实例 PID 无效，未停止任何进程。');
    if (!alive(pid)) return;
    const accepted = [];
    for (const node of new Set([process.execPath, this.binary('node')])) {
      for (const env of [[], ['--env-file=.env'], [`--env-file=${join(this.root, '.env')}`]]) {
        for (const entry of ['src/cli.mjs', join(this.root, 'src/cli.mjs')]) {
          for (const config of [[], ['--config', 'config.json'], ['--config', join(this.root, 'config.json')]])
            accepted.push([node, ...env, entry, 'start', ...config]);
        }
      }
    }
    const refused = () => new Error('旧 PID 不属于本项目的网关，或无法核实其身份，未发送停止信号。');
    if (process.platform === 'linux') {
      try {
        const proc = `/proc/${pid}`;
        const start = () => {
          const row = readFileSync(join(proc, 'stat'), 'utf8');
          // The comm field can contain spaces and parentheses. Field 22 (starttime)
          // is twentieth in the suffix starting at field 3 (process state).
          const tick = row.slice(row.lastIndexOf(')') + 2).split(' ')[19];
          return /^\d+$/.test(tick ?? '') ? tick : null;
        };
        const original = start();
        if (!original || statSync(proc).uid !== process.getuid()) throw refused();
        const fd = openSync(join(proc, 'cmdline'), constants.O_RDONLY | constants.O_NOFOLLOW);
        const buffer = Buffer.alloc(8192);
        let count = 0;
        try {
          while (count < buffer.length) {
            const n = readSync(fd, buffer, count, buffer.length - count, null);
            if (!n) break;
            count += n;
          }
        } finally { closeSync(fd); }
        if (count === buffer.length || !count || buffer[count - 1] !== 0) throw refused();
        const command = buffer.subarray(0, count).toString('utf8').split('\0').slice(0, -1);
        const exact = accepted.find(args => args.length === command.length && args.every((arg,i) => arg === command[i]));
        if (!exact || readlinkSync(join(proc, 'cwd')) !== this.root ||
          readlinkSync(join(proc, 'exe')) !== realpathSync(exact[0]) || start() !== original)
          throw refused();
      } catch { throw refused(); }
    } else if (process.platform === 'darwin') {
      const ps = this.command('/bin/ps', ['-p', String(pid), '-o', 'command=']);
      const lsof = this.command('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
      const cwd = lsof.stdout.split('\n').find(line => line.startsWith('n'))?.slice(1);
      if (ps.status !== 0 || lsof.status !== 0 || cwd !== this.root ||
        !accepted.some(args => args.join(' ') === ps.stdout.trim())) throw refused();
    } else throw refused();
    process.kill(pid, 'SIGTERM');
    await this.until(() => !alive(pid), '旧网关停止超时；未强杀或启动第二个实例。');
  }
  async startLoaded() {
    assertStateReadable(this.config().stateDir, packageCompatibility(this.codeRoot) ?? {readerVersion:0,executionModes:[]});
    if (!this.descriptor()) throw new Error('尚未安装，请先 darwin install。');
    if (!this.loaded()) {
      await this.stopLegacy();
      this.launch(['enable', this.target]);
      this.launch(['bootstrap', this.domain, this.path]);
    }
    await this.until(() => this.status().ready, '网关启动未确认；请运行 darwin status 和 darwin logs 查看原因。');
    return this.status();
  }
  async mutate(command) {
    this.mac();
    realpathSync(this.root);
    const release = mutex(join(this.home, '.local/state/darwin-service-control.sqlite'));
    try {
      const descriptor = this.descriptor(); this.assertLinks();
      if (command === 'install') {
        this.config();
        if (!existsSync(join(this.root, '.env'))) throw new Error('缺少项目 .env，请先配置 FEISHU_APP_SECRET。');
        const contents = plist({ root: this.root, nodeBin: process.execPath, codexBin: this.binary('codex'), executable: this.executable, label: this.label, env: serviceEnvironment(this.env, descriptor?.EnvironmentVariables, this.home) });
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        mkdirSync(dirname(this.links[0]), { recursive: true, mode: 0o755 });
        mkdirSync(join(this.root, '.state'), { recursive: true, mode: 0o700 });
        closeSync(openSync(this.log, 'a', 0o600));
        for (const link of this.links) { try { lstatSync(link); } catch (error) { if (error.code !== 'ENOENT') throw error; symlinkSync(this.entry, link); } }
        const previous = existsSync(this.path) ? readFileSync(this.path, 'utf8') : null;
        if (previous !== null && previous !== contents) {
          const wasRunning = Boolean(this.loaded());
          await this.stopLoaded();
          try {
            writeFileSync(this.path, contents, { mode: 0o600 });
            return await this.startLoaded();
          } catch (error) {
            await this.stopLoaded();
            writeFileSync(this.path, previous, { mode: 0o600 });
            if (wasRunning) await this.startLoaded();
            throw error;
          }
        }
        if (previous === null) writeFileSync(this.path, contents, { mode: 0o600, flag: 'wx' });
        return await this.startLoaded();
      }
      if (command === 'start') return await this.startLoaded();
      if (command === 'stop' || command === 'restart' || command === 'uninstall') {
        if (command === 'restart' && !this.descriptor()) throw new Error('尚未安装，请先 darwin install。');
        await this.stopLoaded();
        if (command === 'restart') return await this.startLoaded();
        if (command === 'uninstall') {
          if (existsSync(this.path)) unlinkSync(this.path);
          for (const link of this.links) { try { lstatSync(link); unlinkSync(link); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
        }
        return this.status();
      }
      throw new Error('未知服务操作。');
    } finally { release(); }
  }
  logs(lines = 100) {
    if (!existsSync(this.log)) return '暂无日志。\n';
    const fd = openSync(this.log, 'r');
    try {
      const size = statSync(this.log).size;
      const buffer = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
      const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      return buffer.subarray(0, bytes).toString('utf8').trimEnd().split('\n').slice(-lines).join('\n') + '\n';
    } finally { closeSync(fd); }
  }
}
