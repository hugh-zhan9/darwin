import { mkdirSync, readFileSync, writeFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, realpathSync, unlinkSync, openSync, closeSync, statSync, readSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { alive, mutex } from './instance.mjs';
import { readHealth } from './health.mjs';

export const LABEL = 'dev.god.gateway';
const xml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export function plist({ root, nodeBin, codexBin, env, label = LABEL }) {
  const args = [nodeBin, `--env-file=${join(root, '.env')}`, join(root, 'src/service-runner.mjs'), root, codexBin];
  const environment = { HOME: env.HOME, PATH: env.PATH, GOD_PROJECT_ROOT: root };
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
  constructor({ root, home = homedir(), uid = process.getuid?.(), platform = process.platform, run = spawnSync, timeoutMs = 30000, env = process.env, label = LABEL } = {}) {
    Object.assign(this, { root: realpathSync(root), home, uid, platform, run, timeoutMs, env, label });
    this.domain = `gui/${uid}`; this.target = `${this.domain}/${label}`;
    this.path = join(home, 'Library/LaunchAgents', `${label}.plist`);
    this.links = ['god', '.god'].map(name => join(home, '.local/bin', name));
    this.entry = join(this.root, 'bin/god.mjs');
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
    if (data.Label !== this.label || data.EnvironmentVariables?.GOD_PROJECT_ROOT !== this.root || data.ProgramArguments?.[2] !== join(this.root, 'src/service-runner.mjs')) throw new Error('已有 god 服务属于其他安装或已修改启动入口，未覆盖。');
    return data;
  }
  config() { return loadConfig(join(this.root, 'config.json'), {}, false); }
  loaded() {
    const result = this.launch(['print', this.target], false);
    if (result.status !== 0) {
      if (!/could not find service|could not find specified service/i.test(result.stderr)) throw new Error(`无法确认服务状态：${result.stderr.trim()}`);
      return null;
    }
    if (/^\s*GOD_PROJECT_ROOT => (.+)$/m.exec(result.stdout)?.[1] !== this.root) throw new Error('正在运行的 god 服务不属于本项目，未操作。');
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
  assertLinks() {
    for (const link of this.links) {
      let stat; try { stat = lstatSync(link); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isSymbolicLink() || resolve(dirname(link), readlinkSync(link)) !== this.entry) throw new Error(`命令入口已被其他文件占用，未覆盖：${link}`);
    }
  }
  binary(name) {
    for (const dir of (this.env.PATH ?? '').split(':').filter(Boolean)) {
      const path = join(dir, name);
      try { if (statSync(path).isFile()) return path; } catch { /* Continue PATH search. */ }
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
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('旧实例 PID 无效，未停止任何进程。');
    if (!alive(pid)) return;
    const ps = this.command('/bin/ps', ['-p', String(pid), '-o', 'command=']).stdout.trim();
    const cwd = this.command('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).stdout.split('\n').find(line => line.startsWith('n'))?.slice(1);
    const accepted = new Set();
    for (const node of new Set([process.execPath, this.binary('node')])) {
      for (const env of ['', '--env-file=.env ', `--env-file=${join(this.root, '.env')} `]) {
        for (const entry of ['src/cli.mjs', join(this.root, 'src/cli.mjs')]) {
          for (const config of ['', ' --config config.json', ` --config ${join(this.root, 'config.json')}`]) accepted.add(`${node} ${env}${entry} start${config}`);
        }
      }
    }
    const expected = accepted.has(ps) && cwd === this.root;
    if (!expected) throw new Error('旧 PID 不属于本项目的网关，未发送停止信号。');
    process.kill(pid, 'SIGTERM');
    await this.until(() => !alive(pid), '旧网关停止超时；未强杀或启动第二个实例。');
  }
  async startLoaded() {
    if (!this.descriptor()) throw new Error('尚未安装，请先 god install。');
    if (!this.loaded()) {
      await this.stopLegacy();
      this.launch(['enable', this.target]);
      this.launch(['bootstrap', this.domain, this.path]);
    }
    await this.until(() => this.status().ready, '网关启动未确认；请运行 god status 和 god logs 查看原因。');
    return this.status();
  }
  async mutate(command) {
    this.mac();
    const release = mutex(join(this.home, '.local/state/god-service-control.sqlite'));
    try {
      this.descriptor(); this.assertLinks();
      if (command === 'install') {
        this.config();
        if (!existsSync(join(this.root, '.env'))) throw new Error('缺少项目 .env，请先配置 FEISHU_APP_SECRET。');
        const contents = plist({ root: this.root, nodeBin: this.binary('node'), codexBin: this.binary('codex'), label: this.label, env: { ...this.env, HOME: this.home } });
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        mkdirSync(dirname(this.links[0]), { recursive: true, mode: 0o755 });
        mkdirSync(join(this.root, '.state'), { recursive: true, mode: 0o700 });
        closeSync(openSync(this.log, 'a', 0o600));
        if (!existsSync(this.path)) writeFileSync(this.path, contents, { mode: 0o600, flag: 'wx' });
        for (const link of this.links) { try { lstatSync(link); } catch (error) { if (error.code !== 'ENOENT') throw error; symlinkSync(this.entry, link); } }
        return await this.startLoaded();
      }
      if (command === 'start') return await this.startLoaded();
      if (command === 'stop' || command === 'restart' || command === 'uninstall') {
        if (command === 'restart' && !this.descriptor()) throw new Error('尚未安装，请先 god install。');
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
